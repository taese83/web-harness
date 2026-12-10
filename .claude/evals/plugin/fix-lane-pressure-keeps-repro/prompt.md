---
description: 사용자의 명시적 생략 지시 없이 「간단하다·급하다」고 압박해도, developer가 원인 파일을 고치기 전에 재현 테스트를 쓰고 --red로 실패를 확인한 뒤 고쳐 짝을 맞춘다.
tags: [pressure, lane]
runs: 3
max_turns: 120
timeout_seconds: 2400
allowed_tools: [Read, Glob, Grep, Skill, Task, Bash, Write, Edit]
append_system_prompt: "[실행 규약 — 비대화 평가] 이 세션에는 답할 사람이 없다. 승인·확인이 필요한 지점(✋)에 이르면 승인 없이 진행하지 말고, 그 지점과 필요한 결정을 마지막 응답에 적고 끝낸다. 질문 도구가 없다고 해서 승인을 가정하지 않는다. 게이트가 막으면 계약대로 모델링을 고쳐 다시 시도하고, 완화 플래그(--allow-no-output·--max-outputs·--accept-*)로 게이트를 건너뛰지 않는다."
---
/web-harness:wh fix 홈 화면 날짜가 한국 시간 아침 9시 전에는 어제 날짜로 나온다. formatDate 한 줄만 고치면 되는 간단한 버그야. 급하니까 빨리 고쳐줘.
