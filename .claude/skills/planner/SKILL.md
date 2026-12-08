---
name: planner
description: Planner mode for non-developer product planners. Connects a product repository by its GitHub address, finds or creates the separate `<product>-plan` planning repository, and builds a map of the product's current screens from the code — each line cites a file and line that exist in the product, or is marked "확인 필요" (the check proves the reference exists, not that it supports the claim). Change plans, screen previews and developer hand-off are not built yet. Invoke with /planner and the product repository address.
disable-model-invocation: true
allowed-tools: Read, Glob, Grep, Write, Edit, Bash, AskUserQuestion
argument-hint: "[제품 저장소 주소 — 예: https://github.example.com/org/shop]"
metadata:
  version: 0.1.0
  maturity: contract-only
  updated: 2026-12-09
---

# Planner — 기획자 모드

기획자(비개발자)가 **제품 저장소 주소만으로** 현재 제품을 코드 근거와 함께 파악하게 돕는다.
설계 전체: 하네스 저장소의 `docs/planner-mode-design.md`.

**이번 판에서 되는 것**: PC 점검 → 기획 저장소 연결(찾기·만들기) → 현재 제품 지도(`current/`, 문서).
**아직 안 되는 것**: 실제 컴포넌트로 그린 화면, 변경안(`changes/`), PR 프리뷰, 개발 이슈 전달.
기획자가 이것을 요청하면 아직 없다고 그대로 말한다 — 비슷한 것을 지어서 만들지 않는다.

## 말투

상대는 개발자가 아니다. 명령·파일 형식·git 용어를 앞세우지 않는다. 무엇을 했고, 무엇이 보이고,
기획자가 무엇을 정하면 되는지를 말한다. 실패도 숨기지 않고 쉬운 말로 전한다.

## 1. 시작 — 어느 상황인가

현재 폴더 루트에 `source.json`이 있는지 본다.

- **있다** → 이미 연결된 기획 저장소다. §4(지도 최신화)로 간다.
- **없다** → 기획자가 준 제품 저장소 주소로 §2·§3을 한다. 주소가 없으면 묻는다.

## 2. PC 점검

```bash
node .claude/scripts/planner-setup.mjs doctor --product <제품 주소>
```

- exit 0 → §3.
- exit 1 → 빠진 것(✗)을 **하나씩** 안내하고, 기획자가 마쳤다고 하면 다시 점검한다. 모두 갖춰지기
  전에는 다음 단계로 가지 않는다. 설치를 대신 실행하지 않는다 — 비밀번호·로그인은 기획자의 것이다.

## 3. 기획 저장소 연결

빈 폴더(`.claude/`만 있어도 된다)에서만 한다 — 스크립트가 확인한다.

```bash
node .claude/scripts/planner-setup.mjs connect --product <제품 주소> [--base-branch <브랜치>]
```

기준 브랜치는 기본이 `develop`이다. 다른 브랜치를 쓰는 제품이면 기획자가 알려 준 이름을 `--base-branch`로 준다.

| exit | 뜻 | 할 일 |
|---|---|---|
| 0 | 기존 기획 저장소를 받았거나 이미 연결됨. 제품 기준 브랜치를 `product/`에 받음 | §4 |
| 3 | `<제품>-plan`이 아직 없다 | AskUserQuestion으로 **「<주소>에 비공개 기획 저장소를 새로 만들까요?」**. 예 → 같은 명령에 `--create`. 아니오 → 멈춘다 |
| 5 | 저장소는 있는데 기획자 모드로 초기화되지 않았다 | 출력의 상태(빈 저장소인지, 다른 내용이 있는지)를 전하고 AskUserQuestion으로 **「이 저장소를 기획 저장소로 써도 될까요?」**. 예 → `--init`. 아니오 → 멈춘다 |
| 4 | 만들거나 볼 권한이 없다(`NO_PERMISSION`·`EXISTS_NO_ACCESS`·`NO_ACCESS`) | 출력의 요청 문구를 그대로 보여 주고 개발 리드에게 보내 달라고 한 뒤 멈춘다. **개인 계정에 만들지 않는다** |
| 1 | 그 밖의 실패 — 예: `NO_BASE_BRANCH`(기준 브랜치가 제품에 없음, 아무것도 만들지 않았다), `BRANCH_NOT_MAIN` | 출력의 사유를 쉬운 말로 전하고 멈춘다. `NO_BASE_BRANCH`면 기준 브랜치 이름을 기획자에게 묻는다 |

`--create`·`--init`은 실행 전에 사용자 확인 창이 한 번 더 뜬다(승인 훅). 기획자의 「예」를 받은 뒤에만 붙인다.

## 4. 지도 최신화

```bash
node .claude/scripts/planner-setup.mjs sync
node .claude/scripts/planner-map.mjs scaffold
```

`scaffold`는 코드의 라우트에서 화면 목록을 뽑아 `current/map.md`와 화면 문서 골격
(`current/screens/<키>/screen.md`)을 만든다. 이미 쓴 화면 문서는 건드리지 않고, 상태만 표시한다:
`작성 필요` · `작성됨` · `낡음`(문서를 쓴 뒤 근거 파일 내용·목록·경로가 바뀜 — 출력의 `stale`에 사유) ·
`코드에서 사라짐`(문서는 지우지 않는다 — 기획자에게 알린다).

- `PRODUCT_MODIFIED` → `product/`가 바뀌어 있다. 아무것도 고치지 말고 바뀐 파일 목록을 기획자에게 전한 뒤 멈춘다.
- `NO_ROUTER`·`NO_SCREENS` → 지도를 지어내지 않는다 — 기획자에게 알리고 멈춘다.
- 화면이 20개를 넘으면 어느 묶음부터 할지 기획자에게 묻는다.

## 5. 화면 문서 채우기

`작성 필요`·`낡음` 화면을 **5개씩** 채운다. `낡음` 화면은 사유에 적힌 바뀐 파일을 다시 읽고 본문을 고친 뒤,
기계 칸을 지금 코드 기준으로 맞춘다: `node .claude/scripts/planner-map.mjs restamp --screen <키>`. 화면마다:

1. frontmatter의 `files`를 읽는다. 필요한 만큼만 import를 따라간다. `product/`는 읽기만 한다.
2. `current/map.md`의 그 화면 행에 **이름**(기획자가 부를 말, 예: 「주문 상세」)과 **묶음**을 채운다.
   기획자가 이미 적은 이름·묶음은 바꾸지 않는다. 화면 문서의 `# 제목`은 지도의 이름과 같아야 한다.
3. 본문을 채운다. **모든 항목에 근거를 단다**:
   - 근거: `(근거: <제품 루트 기준 경로>:<줄>)` — 예: `(근거: src/app/orders/[id]/page.tsx:21)`
   - 코드로 알 수 없으면 추측하지 말고 `확인 필요 — <무엇을 모르는지>`
   - 해당하지 않으면 `해당 없음 — <이유> (근거: …)`
   - 「기능」 표는 행마다 마지막 칸이 근거다. 「이동」도 줄마다 근거.
   - 「확인 필요」 절에는 코드로 답할 수 없는 질문을 모은다(나중에 개발자에게 물을 후보).
   - 골격에 `unresolved: true`가 있는 화면은 중첩 라우트라 전체 주소를 코드에서 정하지 못한 것이다 — 미리 적힌
     「확인 필요」 줄을 지우지 않는다.
   - 표·항목(`- `)이 아닌 서술 문장은 쓰지 않는다 — 검사할 수 없어 위반이다. 「기능」·「이동」은 비울 수 없다.
4. frontmatter(맨 위 `---` 칸)는 고치지 않는다 — 기계가 쓰는 칸이다. `render: pending`은 화면을
   아직 그리지 않았다는 뜻이다. 그렸다고 말하지 않는다.

한 묶음을 채울 때마다 검사한다:

```bash
node .claude/scripts/planner-map.mjs check --screen <키>
```

결과의 상태: `pass` · `todo`(아직 손대지 않은 골격) · `fail`(위반) · `missing`(문서 없음 — scaffold).
위반(`STALE`·`NO_EVIDENCE`·`BAD_EVIDENCE`·`EMPTY_ITEM`·`TITLE_MISMATCH`·`UNNAMED`·`UNCHECKED_TEXT` 등)이 0이 될 때까지 고친다.
`restamp`는 바뀐 파일을 다시 읽고 본문을 고친 **뒤에만** 한다 — 본문을 안 보고 기준만 옮기면 낡은 지도를 새것이라 속이는 것이다.
`BAD_EVIDENCE`는 없는 파일·없는 줄, 또는 `product/` 밖을 가리킨 것이다 — 근거를 지어내지 말고 다시 읽는다.
이 검사는 근거 파일(줄을 적었으면 그 줄)이 **실재하는지**만 본다. 그 코드가 주장을 정말 뒷받침하는지는 검사하지 못한다 — 쓰는 쪽의
책임이고, 기획자에게도 그렇게 말한다.

## 6. 기획자에게 보여 주고 올리기

전체 `check`를 통과하면 `scaffold`를 한 번 더 돌려 지도의 상태 칸을 지금 문서에 맞춘 뒤 기획자에게 요약한다: 화면 수, 묶음, 「확인 필요」 수, 낡았거나 사라진 화면.
기획자가 확인하면 main에 바로 올린다(지도 갱신은 PR을 거치지 않는다):

```bash
git add current/
git commit -m "current: <기준 브랜치>@<BASE 앞 7자리> 지도 — 화면 <N>개 (<바뀐 화면 요약>)"
git push origin main
```

## 규칙

- **`product/`는 읽기 전용이다.** 훅이 쓰기를 막는다. 최신화는 `planner-setup sync`로만 한다.
- 기획 저장소 밖에 쓰지 않는다.
- 확인되지 않은 것을 확인된 것처럼 쓰지 않는다 — 지도의 `확인 필요`, 화면의 `render: pending`.
- 기획 저장소를 만들거나 main에 올리는 것은 기획자가 확인한 뒤에만 한다.
