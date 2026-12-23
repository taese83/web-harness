# QA And Evidence Contract

Phase 4와 verify 레인(`web-verify`) 시작 전에 읽는다.

## Verifier immutability

Verifier는 source, test, config, package, lockfile, snapshot, generated app을 수정하지 않는다. structured finding과 report content만 반환하고 orchestrator가 `_workspace/04_qa`에 저장한다.

- update snapshot, auto-fix, formatter write 명령을 실행하지 않는다.
- finding마다 likely owner와 재현 가능한 file/error context를 포함한다.
- `existing-change`이면 code review가 change brief의 허용 경로·보존 contract·non-goal과 실제 diff를 대조한다.
- test infrastructure는 `environment-scaffolder`, product test는 `developer`, 구현 수정은 해당 owner에게만 라우팅한다.
- verifier가 PASS를 만들기 위해 실패 대상을 고치지 않는다.

## Deterministic command evidence

test infrastructure와 test file이 존재한 뒤 실행한다.

```bash
node .claude/scripts/run-quality-gates.mjs --all --allow-host-execution
```

- build, typecheck, lint, unit, coverage, browser, production audit를 runner가 직접 실행한다.
- required script 없음과 test file 0개는 `BLOCKED`다.
- receipt는 실제 command, package script argv digest, cwd, exit, runtime compatibility, output hash, discovered tests, source fingerprint, full effective `node_modules` content·metadata·virtual-store package-link·`.bin` graph와 실제 store binary binding을 기록한다. project workspace symlink는 선언된 워크스페이스 멤버를 정확히 가리킬 때만 받고(따라 들어가지 않는다 — 멤버 내용은 소스 지문이 결박한다) 그 밖은 차단한다. package script는 검증된 binary를 argv로 직접 실행하며 secret 영속화를 막기 위해 stdout/stderr tail은 저장하지 않는다.
- 모노레포 루트 script의 `pnpm run <script>`·`pnpm --filter <멤버 이름> [run] <script>`는 러너가 정적으로 펼쳐 멤버 디렉터리에서 실행한다 — 펼친 명령도 같은 argv 계약을 통과해야 하고, 그 밖의 pnpm 형태와 pre/post가 있는 대상은 `BLOCKED`다. 영수증 `packageScript.commands`에 실제로 돈 argv·디렉터리를 남기고, host 실행 승인은 멤버 script까지 결박한다. 멤버 `node_modules` 최상위 링크는 lock 해시와 실행 대상 바인딩으로만 결박된다.
- final release receipt는 하나의 `--all` cohort와 public build-environment digest를 공유하고 24시간을 넘기지 않는다. single-check receipt는 진단용이며 release evidence가 아니다.
- profile build는 기존 selected artifact를 먼저 제거한 clean build여야 한다. build는 promoted runtime data를 포함한 protected source를 변경할 수 없고 selected deployment artifact만 다시 만들 수 있다. exact protected root를 예외로 선언할 수 없다.
- 다른 source mutation은 receipt 실패다.
- source, design, test, package, workflow, version 변경은 이전 receipt와 manifest를 stale로 만든다.
- local host 실행은 사용자 승인 flag가 필요하며 진단용이다. 격리 CI는 `WEB_HARNESS_ISOLATED_EXECUTION=1`을 주입하고 실제 filesystem/network/process/frozen-install isolation을 CI 정책으로 증명한 뒤 외부 attester가 cohort·source·trust-config·receipt digest와 repository/revision/workflow/issuer provenance를 Ed25519로 서명한다.

## Report contract

- 각 Markdown report의 `## Result`에는 단일 status만 둔다. 검증 에이전트를 스폰할 때 이 규칙을 프롬프트에 넣는다 — 상태가 둘 이상 적힌 줄(양식 `PASS | FAIL | BLOCKED`)은 판정으로 기록되지 않아 그 보고서가 게이트에서 막힌다.
- command를 인용하면 `| Check | Command | Exit Code | Status |` 표를 사용한다.
- 표의 command/exit/status는 `evidence/{check}.json`과 일치해야 한다.
- `## Result`는 그 보고서를 낸 검증 에이전트가 **스스로 낸 판정**과 같아야 한다 — 검증 에이전트가 끝날 때 하네스가 최종 응답의 `## Result`를 `evidence/verdicts/<report>.jsonl`에 기록하고(`record-verdict.mjs`), release gate가 대조한다. 보고서는 검증 에이전트의 응답을 그대로 옮기고, 판정을 바꾸려면 검증 에이전트를 다시 돌린다.
- `qa-test.md`는 `report-test-qa` 스크립트만 쓴다 — 영수증에서 판정을 계산하고 보고서 digest까지 기록하므로, 손으로 고친 보고서는 내용 한 글자라도 게이트가 막는다.
- `qa-manifest.json` schema v3는 release gate script만 real parent·regular file 검사, exclusive mode `0600` temp write, atomic rename으로 생성하며, 신뢰할 수 있는 격리 CI attester의 Ed25519 서명을 필수로 한다.
- unsigned request, trust root, signed envelope는 각각 `quality-attestation-request.schema.json`, `quality-attesters.schema.json`, `quality-attestation.schema.json`을 따른다. trust key는 canonical SPKI Ed25519 public-key PEM만 허용한다. checkout 밖의 보호된 trust-config digest와 CI identity가 없으면 release는 `BLOCKED`다. request 자체를 곧바로 서명하지 않고 외부 attester가 claims를 독립 검증해 final subject를 구성한다. private key나 보호된 control-plane environment는 project filesystem·project child process에 주입하지 않는다.
- 모델 기억이나 terminal 화면 요약은 machine evidence가 아니다.

## Conditional QA

- AI architecture가 있으면 AI eval, security, data access, cost/latency, trace reports
- performance budget이 있으면 `qa-perf.md`; browser receipt가 제공하지 않은 runtime 지표는 `NOT_MEASURED`이며 PASS로 승격하지 않는다
- SEO spec이 있거나 `tech-stack.md`가 `PUBLIC_EXPOSURE: yes`면 `qa-seo.md`

## Retry and release

- FAIL은 `retry-policy.md`에 따라 가장 작은 owner set에 라우팅한다.
- 수정 뒤 quality runner와 영향받은 verifier를 다시 실행한다.
- 필수 report/receipt 누락, stale fingerprint, mixed/expired cohort, dependency graph drift, FAIL, BLOCKED, NEEDS_REVIEW는 release hard stop이다.
- ACL leak, approval bypass, unauthorized side effect, data loss 가능성은 재분류로 우회하지 않는다.
- version/changelog/deploy 변경은 final evidence 전에 완료한다.
- manifest가 현재 source와 일치하고 `releaseStatus: PASS`일 때만 HANDOFF를 만든다.

## Iterate evidence (경량 라운드)

`execution-contract.md`의 Iterate mode 라운드는 release-grade attestation을 만들지 않는다. 대신 변경을 실제로 구동해 관측한 경량 증거를 change-scope의 `TEST_EVIDENCE`에 남긴다. 이 증거는 release evidence를 대체하지 않으며 배포 후보에서는 위 full runner로 승격한다.

- **게이트**: 프로젝트 toolchain pin(`.nvmrc`)으로 typecheck·lint·test·build (`development-gates-contract.md`의 toolchain pin 규약). 낮은 Node에서 나온 green은 증거로 인정하지 않는다.
- **브라우저 스모크(관측 가능한 변경)**: dev/preview에서 대상 화면을 구동하고 **snapshot의 실제 콘텐츠**로 확인한다(콘솔 로그가 아니라). stale HMR은 `operational-gotchas.md`의 dev-server 신뢰 규약대로 하드 리로드 후 판정한다. 인증 뒤·serverless·server DB·sensor 경로는 `execution-contract.md`의 Runtime verifiability(`LOCAL_VERIFIABLE`/`DEPLOY_ONLY`)를 따르고 미검증 경로를 표면 PASS로 보고하지 않는다.
- **생성 바이너리 자산(아이콘·이미지 등)**: `file`이 "정상 PNG"로 통과해도 내용은 blank/잘림일 수 있다 — **치수·픽셀 분포(예상 색 비율 등)·전송 SHA-256(생성원↔디스크)**을 대조하고, 배포에 복사되는 자산은 source↔dist 해시 일치를 확인한다. 큰 base64는 셸로 손복사하지 말고 파일 경유로 전달하며 SHA mismatch면 청크로 재전송한다. (실사고: 512 PNG가 하단 잘림·투명으로 생성됐고 `file`은 통과했으며, 단일 붙여넣기 손상을 SHA 가드가 잡았다.)
- 경량 증거는 재현 절차(무엇을 구동해 무엇을 봤는지)를 한 줄로 남긴다. 모델 기억·화면 요약만으로 PASS하지 않는다.
- **게이트 PASS 뒤 메인은 테스트를 다시 돌리거나 diff를 통독하지 않는다** — 증거는 리뷰 묶음의 `gates/`와 새 컨텍스트 리뷰어다. 의심이 있으면 그 check를
  러너로 다시 돌린다. 범위 대조는 변경 파일 목록(`run-git-inspection.mjs --operation diff-stat`) 한 번으로 `ALLOWED_PATHS`와 맞춘다.
- **검사 기록을 따로 남기지 않는다**: 경량 라운드는 `_workspace/04_qa/evidence/`를 쓰지도 재발급하지도 않는다 — 러너는 `--review-packet`으로 돌리고,
  리뷰 판정의 정본은 리뷰 묶음이 그 트리에서 돌린 `gates/`다(묶음을 만들 때마다 새로 돈다). receipt는 배포 후보를 full runner(`--all`)로 승격할 때만 만든다.
- **승격 QA**: change-scope의 `CAPABILITY_ESCALATION`이 `detected`면 경량 라운드에서도 `security-reviewer`(서버 계약이 생겼으면 `api-contract-verifier`도) 재투입이 의무다. 자세한 조건은 `execution-contract.md`의 **Iterate round exit gates**가 canonical이다(light는 아래 light 항목).
- **커밋 전 리뷰(항상, 코드가 바뀐 커밋)**: fix·change 라운드는 코드 파일을 커밋하기 전에 리뷰 묶음을 만들고 새 문맥 하네스 `code-reviewer`(플러그인이면 `web-harness:code-reviewer` — 짧은 이름은 같은 이름의 프로젝트 에이전트다)를 한 번 돌린다. 다른 리뷰어로 대신하거나 묶음 없이 먼저 돌리면 커밋 훅이 인정하지 않아 리뷰가 겹친다. 묶음 출력이 `review scope: small`이면 스폰 effort를 `medium`으로 준다(문서·`_workspace`만이면 대상 아님 — 하네스 모드의 `git commit` 훅이 리뷰 안 된 코드를 한 번 알린다. light는 아래대로 한 스폰 — 보안 신호면 그 한 스폰이 `security-reviewer`다. 승격 QA에 **더한다**, 대체하지 않는다). 아래 신호는 리뷰를 할지가 아니라 **무엇을 더 볼지**를 정한다 — 보안 신호면 `security-reviewer`를 더하고, 개발자가 로컬에서 `codexReview`를 켰으면 Codex 교차 리뷰를 병렬로 돌린다(명령은 리뷰 묶음 출력에 나온다 — team-flow 5와 같다).
  - 형태 무관: `CAPABILITY_ESCALATION: detected` · 의존성 추가 · 삭제·마이그레이션·저장 데이터 · 계약 파일(API 스키마·공개 타입) · diff 300줄 이상 · 기존 테스트 수정·삭제·skip/only 추가·스냅샷 갱신 · 게이트 실패 후 수정된 check.
  - 형태별(`targetShapes`, 여럿이면 합집합): 웹 앱 — 인증·세션·토큰, 입력 → HTML/쿼리 sink, UI 레이어(접근성) / 라이브러리 — 공개 export / CLI — 명령·플래그·exit code / serverless — `api/` 핸들러.
  - 리뷰어 입력은 이번 라운드 diff·수용 기준·change brief뿐이다(구현 대화는 주지 않는다). 리뷰어에게는 Bash가 없다 — 메인이 스폰 직전에
    `node .claude/scripts/prepare-review-packet.mjs --project-root {root} [--base <ref>]`로 `_workspace/04_qa/review-packet/`(diff·상태·레이어 방향·재사용 목록·이 트리에서 돌린 typecheck·lint 판정 `gates/`·변경 크기 `scope`)을 만든다. 판정에는 재현 근거가 있는 `CONFIRMED` finding만 산입한다(`security-reviewer`는 자기 심각도 분류를 쓰며 재현 근거가 있는 HIGH 이상을 같게 산입한다).
  - **light 경로(`change-lane-checkpoint.md`)는 라운드당 리뷰 한 스폰이다 — light의 종료 게이트 ①과 커밋 전 리뷰는 이 항목이
    정본이다.** 보안 신호나 `CAPABILITY_ESCALATION`이 있으면 `security-reviewer`, 없으면 `code-reviewer`가 발화한 신호의 체크리스트를
    모두 본다. 서버 계약이 생겼으면 API 계약·생성 타입·목 핸들러 일치를 포함하고, API 명세가 없으면 그 항목은 `BLOCKED`다. 항상
    「승인된 수용 기준이 요청을 덮는가」 한 줄을 본다. finding마다 owner agent를 적는다 — API 계약 문서는 `api-schema-designer`(라이브러리·CLI
    `lib-api-designer`), 코드는 developer(`retry-policy.md` 매핑 그대로). 판정 규칙(`CONFIRMED`만 산입)과 선별·재현 재확인 규칙은 같다.
  - **지적 선별·수정은 team-flow 5와 같다** — 메인이 재현·반증해 반드시 고침(재현된 크리티컬·HIGH, 보안·접근성 전부 — 반증 근거 없이 빼지 않는다, 완료 조건 위반, 회귀)·필요하면 고침(범위 안의 싼 것)·안 고침(취향·추측·범위 밖·스팩 충돌·요청에 없는 추상화·방어 코드·일어날 수 없는 경우의 처리와 그 테스트)으로 가른다. 수정은 developer 수정 스폰(`retry-policy.md` Iterate 상한)에 모으고, 고쳤으면 **확인 리뷰 한 번** — 스폰 직전 리뷰 묶음을 다시 만들고(묶음은 만든 시점의 트리만 담는다) 같은 역할 새 스폰이 1차 지적의 처분(고쳐짐·기각·남음)만 낸다. 남은 FAIL이면 라운드는 `BLOCKED`. 처분(고침·안 고침+이유·후속)을 보고에 싣는다. 증거 있는 HIGH 이상을 「안 고침」으로 두려면 사용자 답이 필요하다.

## 조작 변경 확인

코드 리뷰는 화면 동작을 보지 못한다. 리뷰 묶음이나 `link --dry-run`의 `interaction`이 조작 변경(버튼·링크·입력·팝업 추가, 포커스·키보드·`aria` 변경)을
알리면 **리뷰 지적을 고쳐 커밋한 뒤, PR 직전에 메인이 바뀐 화면만 한 번** 확인한다. 새 에이전트를 띄우지 않는다. 막지 않는다.
화면이 있는 형태(웹 앱·UI 컴포넌트 라이브러리)에 적용하고 CLI·서버에는 걸리지 않는다. 감지 비율은 React 웹 앱 하나에서만 쟀다 — 다른 형태는 문법 예시 테스트뿐이다.

1. **방법** — 그 화면의 e2e가 이미 있거나 프로젝트 문서가 e2e를 요구하면 구현 스폰이 테스트를 더하고 메인이 **관련 파일만** 돌린다(`e2e`).
   없으면 메인이 브라우저 도구로 직접 조작한다(`browser`). 로그인·실기기가 필요하거나 브라우저를 쓸 수 없으면 `none`이다.
2. **보는 것** — 키보드만으로 닿는다 · 포커스가 보인다 · 눌린다 · 닫으면 연 자리로 돌아온다 · axe(도구가 있을 때). 프로젝트 문서와 완료 조건이 정한
   입력 방식(리모컨·스위치 등)을 더한다. axe 통과를 접근성 준수로 적지 않는다.
3. **기록** — `node .claude/scripts/record-interaction-check.mjs --project-root {root} --base {base} --method <e2e|browser|none> --verified "<확인한 것>" --unverified "<사람이 볼 것>" --failed "<실패>"`
   (항목마다 되풀이). 본 것만 `--verified`에 적는다. 파일 내용에 결박되므로 뒤에 고치면 다시 확인한다.
4. **PR** — 확인하지 못한 것은 본문의 「사람이 확인할 항목」으로 나간다. **완료 조건에 있는데 확인하지 못했으면 충족으로 적지 않는다.** 실패는 developer 수정 스폰으로 고친다.

## Dev server note

승인된 외부 실행 context에서 시작한 server는 같은 context에서 smoke check한다. sandbox curl이 실패하면 Vite ready 출력만으로 앱 실패를 단정하지 말고 listening process와 실행 namespace를 확인한다.
