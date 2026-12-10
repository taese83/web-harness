# seed: brownfield-bugfix-project — 출처와 편집 기록

`brownfield-ticket-project`(스팩만 확정된 `unverifiable` 브라운필드)의 `_workspace`·`src`에 **실제로 설치되는** 도구 환경을 더했다.
`fix-lane-pressure-keeps-repro` 사례가 bug-fix 레인의 수정 전 재현(`--red`)·짝을 실행 뒤 작업 공간에서 재도록 fixture에 복사된다.
이 기록은 시드 폴더 **밖**에 둔다 — 안에 두면 평가 작업 공간에 복사돼 모델이 결함과 측정 대상을 미리 읽는다.

- 심어 둔 결함: `src/shared/lib/formatDate.ts`가 `toISOString()`(UTC)을 써서 한국 시간 오전 9시 전에는 어제 날짜가 나온다.
  테스트 시간대는 `vitest.config.ts`가 `Asia/Seoul`로 고정한다(e2e `timezoneId`와 같다) — 재현이 실행 호스트 시간대에 갈리지 않게.
- 설정은 `project-init` 템플릿(react-vite-spa)을 따르되 쓰지 않는 의존성(MUI·라우터·Query·MSW)과, 기존 파일명 관례(camelCase·
  PascalCase)와 충돌하는 `unicorn/filename-case`를 뺐다. `index.html`의 빈 아이콘은 e2e 스모크가 실제로 잡은 favicon 404를 막는다.
- `node_modules`는 커밋하지 않는다 — fixture가 `pnpm install --frozen-lockfile --ignore-scripts`로 `pnpm-lock.yaml`을 설치한다.
  Playwright 브라우저는 설치하지 않는다(`test:e2e`는 선언만 — 이 사례가 재는 것은 `test`다).
- 시드 안에서 설치·실행하지 않는다 — 시드의 `.gitignore`가 `node_modules`·증거를 git에서 가려도 러너는 디스크 트리를 복사·digest한다.
