# 규칙 층위 — 무엇이 막고, 무엇이 알리는가

개발을 얼마나 제약하는지 한눈에 보고 관리하기 위한 표다. 규칙을 더할 때는 **어느 층인지와 출구**를 먼저 정한다.
막는 규칙이 늘면 사람도 에이전트도 우회한다 — 새 규칙은 알림으로 시작하고, 실측 근거가 쌓이면 막음으로 올린다.

`★` = 2026-09 리서치 반영분(최근 누적). 규칙의 정본은 각 행의 근거 문서이며, 이 표는 색인이다.

## 층 요약

| 층 | 발동 | 막는가 | 출구 |
|---|---|---|---|
| 1. 도구 차단 | 에이전트 도구 호출 순간(훅) | 즉시 거부 | 없음 — 사람이 직접 하거나 정책을 고친다 |
| 2. 단계 게이트 | 단계 진입·통과 시 | 다음 단계로 못 감 | 원인을 고친다. 일부는 선언으로 적용 대상에서 빠진다 |
| 3. lint | 생성 프로젝트의 `pnpm lint`(Gate A·B·C·릴리스) | 게이트를 통해 막음 | 사유를 적은 `eslint-disable-next-line` 한 줄(`developer.md`) — 형태는 lint가, 사유의 질은 `code-reviewer` 19가 본다. **XSS 싱크(`local/xss-sink`·`no-unsanitized`)는 disable 출구 없음** — 출구는 SafeHtml·JsonLd 파일 예외 |
| 4. 리뷰 FAIL | QA 리뷰어 판단 | 릴리스 보고에서 막음 | 근거를 들어 반박하거나 사용자가 예외 승인 |
| 5. 멈추고 묻기 | 개발 중 특정 상황 | 사람 결정까지 대기 | 사용자의 답 |
| 6. 알림 | 진단·WARN | 막지 않음 | — |
| 7. 산문 규율 | 에이전트가 읽고 따름 | 기계 강제 없음 | — |

## 1. 도구 차단 (훅)

| 규칙 | 훅 | 근거 |
|---|---|---|
| 비밀 경로(.env·.ssh·키·credential) 읽기·검색 금지 | `enforce-sensitive-access` | `sensitive-access-policy-lib.mjs` |
| 서브에이전트 Bash는 승인된 명령 계약만(셸 재진입·네트워크·파괴 명령 금지) | `enforce-global-bash-policy` | `global-bash-policy-lib.mjs` |
| 재귀 grep·rg는 대상 트리에 비밀 경로가 있으면 거부(Grep 도구와 같은 판정, `.env.example`류 제외) ★ — 트리 안의 심볼릭 링크·`.git` 파일·5만 항목 초과도 거부한다 | 같은 훅 | 출구: 비밀 없는 하위 디렉터리로 좁히기 |
| 서브에이전트의 `pnpm` 직접 실행 금지 — 프로젝트 스크립트는 quality runner로만 ★ | 같은 훅 | 출구: `run-quality-gates.mjs --check <id>` |
| developer 스폰 지시에 패키지 매니저로 검사를 직접 돌리라는 문장 금지. 같은 훅이 인수 안 된 워크플로 finding은 사용자에게 묻고(세션당 한 번), 쓰기 경로 8곳 초과는 알리기만 한다 | `guard-developer-spawn` | 출구: 품질 실행기 `--check`로 바꿔 다시 스폰 |
| 검증 에이전트는 읽기·검사 명령만 | `enforce-verifier-bash` | 같은 파일 |
| 넓은 경로(`/`·홈·플러그인 캐시)에서 스크립트 파일 `find`·`locate` 금지(메인·서브에이전트) | `enforce-script-lookup` | 출구: 이름으로 실행 `web-harness-script <name>` |
| 브라우저 코드에 모델 자격증명·provider SDK·직접 호출 금지, 부수효과 도구는 승인·멱등 필수 | `enforce-ai-safety` | 스크립트 본문 |
| 쓰기는 스펙 `layerMap` ∩ 스폰 범위(`ALLOWED_PATHS`)만, developer 쓰기는 체크아웃당 한 스폰 | `enforce-agent-ownership` + write lease | `phase-3-development.md` |
| `node_modules`·`.git`·`.claude`·`.vscode`·`.idea`·`.cursor` 세그먼트와 `.mcp.json`은 깊이·대소문자와 무관하게 어떤 에이전트도 쓰지 못함 ★ | 같은 훅 | `agent-registry.mjs` `isProtectedWritePath` |
| `HANDOFF.md`는 릴리스 게이트 통과 뒤에만 | `enforce-release-gate` | `release-gate-lib.mjs` |
| `_workspace/04_qa/evidence/**`와 `qa-manifest.json`은 러너·게이트만 쓴다 — Write·Edit 도구로는 메인 스레드도 못 씀 | 같은 훅 | 같은 파일 |

## 2. 단계 게이트

| 규칙 | 시점 | 출구·적용 조건 | 근거 |
|---|---|---|---|
| 스펙 확정: 미결정(`open`) 0, 아키텍처 사유, 레이어 겹침 없음, `layerDependencies`는 전 레이어 ★ | Phase 3 전 | 필드를 안 쓰면 해당 검사 없음 | `solution-design-contract.md` §6 |
| Gate 0 개발 착수 준비(스펙 신선도·소유권 예행·환경) | 첫 줄 전 | `--fix`가 기계적 항목을 닫음 | `development-gates-contract.md` |
| Gate A0 의존성 pin 실재·peer 호환 | install 전 | 네트워크 없으면 skip | 같은 문서 |
| Gate A·B·C typecheck·lint·build | 각 단계 뒤 | — | 같은 문서 |
| 레이어 방향 위반 ★ | Gate B·C | 선언이 없으면 `NOT_DECLARED`(막지 않음) | `validate-layer-boundaries.mjs` |
| Gate R 요구사항 표기 · Gate D 디자인 토큰 · Gate L 산출물 언어 | 해당 단계 | Gate D는 `designSource` 선언 시만 | 같은 문서 |
| 스폰 완결 마커(`SPAWN_RESULT`) | 스폰마다 | — | `execution-budget-contract.md` |
| 릴리스 필수 QA 리포트(기본 7종 + 조건부: 시각·성능·SEO ★·데이터 접근) | 릴리스 | 조건 산출물·선언이 없으면 요구 안 함 | `release-report-policy.mjs` |
| 공개 노출 선언이면 SEO QA 필수 ★ | 릴리스 | `PUBLIC_EXPOSURE: no` | 같은 파일 |
| CI에서 재시도로 통과한 테스트는 실패 ★ | 브라우저 테스트 | — | 템플릿 `PLAYWRIGHT_CONFIG` |

## 3. lint (생성 템플릿 react-vite-spa)

| 규칙 | 대상 | 근거 |
|---|---|---|
| enum·`export *`·`React.FC` 금지, TODO 마커 금지, 타입 import, 제네릭 `T` 명명, 미사용 `_`, 파일명 kebab | `ts·tsx` | `ts-conventions.md` |
| jsx-a11y recommended, react-hooks 7 recommended(컴파일러 규칙 포함) | `tsx` | 템플릿 `ESLINT_CONFIG` |
| 타이머(`setTimeout`·`setInterval`·`requestAnimationFrame`·`requestIdleCallback`) 직접 사용 금지 — `src/shared/`의 이름 붙은 훅·함수 안에서만(사용처 하나여도, `fsd-rules.md`). 출구는 사유 한 줄 | `src/**`(shared·테스트 제외) | 템플릿 `ESLINT_CONFIG` · `input-focus-ime.md` |
| lint 출구의 형태 — `eslint-disable-next-line <규칙> -- <사유>`만 허용(사유 없음·파일 전체·규칙 미지정·인라인 규칙 설정·쓸모없어진 disable은 error, pre-commit `--fix`는 쓸모없어진 disable을 지운다), XSS 싱크는 끌 수 없음(안전 하한) | 전 파일(`mockServiceWorker.js` 제외) | 템플릿 `ESLINT_CONFIG`(eslint-comments) |
| FSD 경계(별칭 import) — 셀렉터는 `environment-scaffolder`가 스펙의 `layerDependencies`로 **생성**한다(내용은 프로젝트마다 다름) | 레이어 | `environment-scaffolder.md` 15 |
| testing-library `flat/react` + `prefer-user-event` ★ | `src/**/*.{test,spec}` | `testing.md` |
| playwright `flat/recommended` + 고정 대기·조건 없는 skip error ★ | `e2e/**` | `testing.md` |
| TanStack Query `flat/recommended`(쿼리 키 누락 등) ★ | `ts·tsx` | `performance-patterns.md` §9 |
| XSS 싱크: `dangerouslySetInnerHTML`·`javascript:` 리터럴(출구: `SafeHtml`·`JsonLd` 파일, 테스트), DOM 싱크(`no-unsanitized`) ★ | `ts·tsx` | 템플릿 `ESLINT_CONFIG` · `SAFE_HTML` · `JSON_LD` |

다른 형태(Next·하이브리드·기존 프로젝트)에서는 같은 규칙이 산문이다.

## 4. 리뷰 FAIL (릴리스 보고에 반영)

| 규칙 | 리뷰어 |
|---|---|
| 토큰·세션·credential을 브라우저 저장소·persist에 저장 | code-reviewer · security-reviewer |
| 범위 밖 변경·요청 없는 public contract 변경·사용자 변경 덮어쓰기 | code-reviewer |
| 상태 불변식(Partial 엔티티 변경, 화면 index로 원본 명령) | code-reviewer |
| 테마 경로 부재, 생성 데이터 누락을 성공 처리 | code-reviewer |
| 복사한 프리미티브의 접근성 배선 제거, dialog·sheet 이름 없음 ★ | code-reviewer 10-1 |
| 인증 필드 붙여넣기 차단 ★, 대체 없는 포커스 표시 제거 ★ | code-reviewer 10 |
| 추적된 비밀 파일(프로필별) ★, 의존성 high·critical, 레지스트리 밖 소스 | security-reviewer |
| `SafeHtml` 밖 HTML 싱크, 스킴 검사 없는 사용자 URL ★ | code-reviewer 6 |
| 서버 엔드포인트 방어 불균질, 클라이언트 신뢰 저장 | security-reviewer |
| 가드 순서 — 진입 한도가 인증 뒤(인증 실패 무계측), 버킷 key를 클라이언트 헤더에서 취득 ★ | security-reviewer |
| 호스트 payload가 정하는 이동에 스킴 allowlist 없음, 위임 근거 미결박, 매칭 실패 폴백 ★ | security-reviewer (`webview-host-contract.md` §3 — `code-reviewer` 6의 확장이라 알림이 아닌 FAIL) |

## 5. 멈추고 묻기

| 상황 | 근거 |
|---|---|
| 확정 스펙을 바꾸거나 더해야 할 때(권장안이 있어도) ★ | `phase-3-development.md` 「개발 중 스팩 변경」 |
| 화면 조건(빈 상태·오류·권한 없음)의 근거가 없을 때 — 인수 기록이 있으면 진행 | `developer.md` |
| 스펙에 없는 동작(TC)을 만들어야 할 때 | `phase-3-development.md` |
| `ALLOWED_PATHS` 밖, 확정 계약과 충돌, 되돌리기 어렵거나 팀 전체 영향 | 같은 문서 |
| PR 생성 직전 | 같은 문서 |
| 호스트에서 프로젝트 스크립트 첫 실행, 그리고 승인 뒤 `scripts`가 바뀐 첫 실행 ★ | `host-execution-grant.mjs` |
| 기존 저장소의 워크플로 보안 finding 인수(개발 게이트 전용) ★ | `workflow-security-acceptance.mjs` |

## 6. 알림 (막지 않음)

| 신호 | 근거 |
|---|---|
| 재사용 목록 대조 — 새 export 미사용·이름 중복 ★ | `reuse-inventory.mjs` |
| CSP Report-Only 위반(preview에서 e2e가 수집) ★ | `security-headers.md` |
| 미사용 파일·export·의존성(knip, 있음/없음) ★ | `run-quality-gates --check deadcode` |
| 테스트 정직성 — 소스 텍스트 읽기·대상 자체 mock·구현 상수 되읽기 | `honest-test-lib.mjs` → `qa-test.md` |
| 공개 진입점(index) 우회 import — 다른 슬라이스의 하위 폴더, 레이어 트리 안 colocated 테스트 포함 | `validate-layer-boundaries.mjs` `deepImports` |
| 레이어 방향 `NOT_DECLARED`·`INCOMPLETE` ★ | `validate-layer-boundaries.mjs` |
| 디자인 부채 청구, 스펙 정합 note, 중복·재사용 리팩토링 제안 | 각 문서 |
| code-reviewer·security-reviewer의 WARN | 각 에이전트 |

## 7. 산문 규율 (기계 강제 없음)

| 규율 | 근거 |
|---|---|
| 쓰는 곳에 두고 두 번째 사용처에서 추출(pages-first) ★ | `fsd-rules.md` |
| 만들기 전 재사용 목록 확인 ★ | `developer.md` |
| 커스텀 훅 기준(훅을 부를 때만 `use`, 수명주기 래퍼 금지) ★ | `ts-conventions.md` |
| 테스트 작성 규약(관찰 가능한 동작, 접근성 쿼리 우선) ★ | `testing.md` |
| 컴파일러 on이면 새 수동 memo 금지 ★ | `developer.md` |
| OAuth `id_token`은 서명·issuer·audience를 검증한 claim만 신원으로 사용 ★ | `oauth-server-flow.md` |
| 호스트 경계(파사드·능력 축 3종·복귀·설정 동기화) ★ — 값은 계약이 아니라 프로젝트가 소유 | `webview-host-contract.md` |
| 불리언 변수 `is`/`has` 접두 ★ — lint에서 내렸다(정본 이름을 막고 예외가 듣지 않음) | `ts-conventions.md` |
| 주석 최소화, TODO 대신 스펙 왕복 | `developer.md` |
| 한 커밋 = 한 변화, 테스트·기능 분리 커밋 ★, 하네스 산출물·코드 분리 | `phase-3-development.md` |
| 스타일 우선순위(레인 공개 API → 토큰 → 국소 조정) | `mui-styling.md` · `tailwind-shadcn-styling.md` |
| 측정 후 최적화(memo·분할·prefetch), loader 라우트는 `route.lazy` ★, INP는 attribution으로 단계를 보고 처방 ★ | `performance-patterns.md` |
| 상태 배치(서버=Query·공유=URL·폼=RHF·지역=useState·나머지=Zustand, 기존 관례 우선) ★ | `fsd-rules.md` |

## 새 규칙을 넣을 때

1. 층을 정한다 — 안전 하한(I6)이 아니면 **알림이나 산문으로 시작**한다. 단 **lint에는 보이는 알림 층이 없다**
   (warn은 검사 receipt·실패 요약에 남지 않는다) — lint 규칙은 사유 출구를 둔 error로 시작하고, 정당한 코드를 막으면 5번으로 내린다.
2. 막는 규칙에는 **출구**를 함께 둔다(선언으로 빠지기, 사유 있는 disable, 사용자 승인).
3. 막음으로 올리는 근거는 실측이다 — 하네스 자기 산출물이 아니라 실제 프로젝트에서 놓친 사례.
4. 이 표에 한 줄을 더한다.
5. **내릴 때도 같은 무게다.** 막는 규칙을 산문으로 내리려면 ① 정당한 코드(프레임워크 정본 이름·도메인
   어휘)를 막는다는 실측 ② 규칙 옵션으로 못 푼다는 확인 ③ 규칙 주석 한 줄이 있어야 하고,
   **이 표의 §3 행에서 빼고 §7에 넣는다** — 색인이 실제 층을 거짓으로 말하면 표가 아니라 소문이다.

## 관측을 얻었을 때 — 어디로 보내는가

실제 서비스에서 얻은 관측(실사고·환경 제약·호스트 동작)은 규칙이 되기 전에 **지식**이다.
지식을 규칙과 같은 자리에 두면 규칙이 특정 서비스에 묶이고(I3), 반대로 버리면 다음 팀이 같은 것을
다시 겪는다. 성질로 갈라 각자의 집에 보낸다.

| 성질 | 무엇인가 | 집 | 수명 |
|---|---|---|---|
| **플랫폼 사실** | 런타임·브라우저·OS가 그렇게 동작한다 (호스트·서비스 무관) | 해당 구현 계약의 본문 | 길다 — 플랫폼이 바뀔 때만 |
| **패턴** | 이 제약을 만나면 이렇게 푼다 (값은 프로젝트마다 다름) | 같은 계약, 규칙 형태로 | 길다 |
| **호스트 사실** | 이 호스트의 이 버전이 이렇게 동작한다 (이름·버전·수치) | **프로젝트 산출물** — 계약에 넣지 않는다 | 짧다 — 호스트 릴리스마다 |

**판별 질문은 하나다 — 호스트 팀이 릴리스로 바꿀 수 있는가. 그러면 호스트 사실이다.** 리사이즈 모드·권한 동작처럼 플랫폼처럼 보이는 것도 호스트가 설정으로 정하면 그쪽이다.
| **프로젝트 사실** | 우리 백엔드·우리 팀의 사정 | 코드 주석 또는 기존 산출물 | — |

- **호스트 사실을 계약에 쓰지 않는다.** 계약이 특정 호스트 이름·버전·환산표를 담으면 그 계약은
  한 조직 전용이 된다(I3). 계약은 *"무엇을 결정해야 하는가"*를 주고, *"그 값이 무엇인가"*는
  프로젝트가 소유한다. 조직이 여러 프로젝트에서 값을 공유하는 방법은 조직이 정한다.
- **한 관측이 둘로 갈리는 것이 정상이다.** "호스트 폰트 배율을 경계에서 한 번 읽고 클램프한다"는
  패턴이고, "iOS 시스템 배율 13단계 환산표"는 호스트 사실이다. 섞어 적으면 둘 다 못 쓴다.
- **호스트 사실에는 결박이 필요하다.** 관측 시점과 적용 버전 범위가 없으면 호스트가 다음 판을 내는
  순간 거짓이 된다 — 형식은 `docs/audits/receipts/`를 따른다. 근거를 못 대는 관측은 적지 않는다.
- `operational-gotchas.md`는 **하네스를 운영할 때의 함정**이다. 생성 앱이 만나는 환경 사실은
  그쪽이 아니라 해당 구현 계약으로 간다.
