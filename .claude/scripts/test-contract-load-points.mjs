#!/usr/bin/env node
// test-contract-load-points.mjs — 시점 로드로 나눈 계약을 부르는 자리가 남아 있다.
//
// 나눈 계약은 앞 계약의 포인터로만 읽힌다(protected-core §4 「시점 로드 분리」). 포인터가 사라지면 그 계약은
// 아무도 읽지 않는 문서가 되고, 문서 위생 검사(경로가 실재하는가)는 그것을 잡지 못한다. 여기서 부르는 자리를 고정한다:
//   - change 레인 스팩 승인: Iterate 1-A(`execution-contract.md`)·레인 표(`request-type-contract.md`)·`/wh` 레인 표·재진입 맵
//   - 큰 빌더 스폰 규칙: 스폰 전 핵심 계약(`execution-budget-contract.md`)·Phase 3 구현 스폰·재진입 맵
// 파일 어딘가의 언급이 아니라 **부르는 문장**을 본다 — 같은 파일의 다른 언급(예: 규칙 4의 "규칙 2와 짝") 때문에
// 부르는 문장이 사라져도 통과하면 이 검사는 공허하다.
import assert from 'node:assert/strict'
import test from 'node:test'
import {existsSync, readFileSync} from 'node:fs'

const read = path => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8')
const REFERENCES = 'skills/web-orchestrator/references'

const LOAD_POINTS = [
  ['iterate-lane-card.md', [
    ['skills/wh/SKILL.md', /`\.\.\/web-orchestrator\/references\/iterate-lane-card\.md`로 시작/],
    [`${REFERENCES}/reentry-map.md`, /\| `iterate-lane-card\.md` \| 라운드의 순서/],
  ]],
  ['change-lane-checkpoint.md', [
    [`${REFERENCES}/execution-contract.md`, /^1-A\. .*`change-lane-checkpoint\.md`/m],
    [`${REFERENCES}/request-type-contract.md`, /상세는 .*`change-lane-checkpoint\.md`/],
    ['skills/wh/SKILL.md', /\*\*1-A ✋스팩 승인\*\*\(`change-lane-checkpoint\.md`\)/],
    [`${REFERENCES}/reentry-map.md`, /체크포인트를 제시할 때 .*`change-lane-checkpoint\.md`/],
  ]],
  ['spawn-decomposition-contract.md', [
    [`${REFERENCES}/execution-budget-contract.md`, /규칙 1~3은 `spawn-decomposition-contract\.md`에 있다/],
    [`${REFERENCES}/phase-3-development.md`, /스폰 계획[^\n]*`spawn-decomposition-contract\.md`를 따른다/],
    [`${REFERENCES}/reentry-map.md`, /빌더 스폰을 계획할 때 \| `spawn-decomposition-contract\.md`/],
  ]],
]

test('나눈 계약은 실재하고, 부르는 자리의 문장이 그 계약을 가리킨다', () => {
  for (const [contract, callers] of LOAD_POINTS) {
    assert.ok(existsSync(new URL(`../${REFERENCES}/${contract}`, import.meta.url)), `${contract}가 없다`)
    for (const [caller, sentence] of callers) {
      assert.match(read(caller), sentence, `${caller}의 부르는 문장이 ${contract}를 가리키지 않는다 — 그 계약은 아무도 읽지 않게 된다`)
    }
  }
})

test('옛 자리는 새 계약을 가리키는 포인터만 남긴다 — 본문이 두 곳에 갈라지지 않는다', () => {
  const checkpoints = read(`${REFERENCES}/approval-checkpoints.md`)
  const changeSection = checkpoints.slice(checkpoints.indexOf('## change 레인 → 개발'), checkpoints.indexOf('## 질문 규칙'))
  assert.match(changeSection, /change-lane-checkpoint\.md/)
  assert.doesNotMatch(changeSection, /### ①/, 'change 레인 절차 본문이 옛 자리에 남았다')
  const budget = read(`${REFERENCES}/execution-budget-contract.md`)
  assert.doesNotMatch(budget, /^1\. \*\*출력 단위를 계층이 아니라/m, '큰 빌더 스폰 규칙 본문이 핵심 계약에 남았다')
  assert.match(budget, /marker:immediate-write-contract/, '즉시-쓰기 규칙(모든 산출 스폰)은 핵심 계약에 남아야 한다')
})

// 카드는 계약의 미러다(protected-core §4 「Iterate 레인 카드」) — 원본이 바뀌면 여기서 갈라짐을 잡는다.
test('Iterate 카드는 정본과 같은 필드·✋ 항목·단계·명령을 싣는다', () => {
  const card = read(`${REFERENCES}/iterate-lane-card.md`)
  const fieldsOf = block => [...block.matchAll(/^([A-Z_]+):/gm)].map(match => match[1]).sort()
  const template = read(`${REFERENCES}/minimal-change-contract.md`).match(/```markdown\n# Change Scope\n([\s\S]*?)```/)[1]
  const cardBrief = card.match(/## change brief 양식\n\n```markdown\n([\s\S]*?)```/)[1]
  assert.deepEqual(fieldsOf(cardBrief), fieldsOf(template), 'change brief 필드가 minimal-change-contract 템플릿과 갈라졌다')

  const checkpoint = read(`${REFERENCES}/change-lane-checkpoint.md`)
  const approval = checkpoint.slice(checkpoint.indexOf('## ✋ 승인 체크포인트'), checkpoint.indexOf('수정 요청이 있으면'))
  const cardApproval = card.slice(card.indexOf('## ✋에 싣는 것'), card.indexOf('## change brief 양식'))
  for (const token of new Set([...approval.matchAll(/`([^`]+)`/g)].flatMap(match => match[1].split(/\s*\|\s*/)))) {
    assert.ok(cardApproval.includes(token), `✋ 항목 ${token}이 카드에 없다`)
  }

  // 확인 전 결정은 모았다가 한 번에 반영한다 — 결정마다 판정서를 다시 쓰는 왕복을 막는다(실사용: 판정서 수정 20회+).
  assert.match(read('skills/team-flow/SKILL.md'), /확인 전 논의의 결정은 모았다가 한 번에 반영한다/, 'team-flow pickup에 결정 일괄 반영 규칙이 없다')
  assert.match(read(`${REFERENCES}/change-lane-checkpoint.md`), /결정 목록으로 모았다가 사용자가 목록을 승인하면 한 번에 반영한다/, '✋ 수정 요청의 일괄 반영 규칙이 없다')
  // 코드 작성자는 developer다 — 정본(retry-policy)과 티켓 개발 절(team-flow)에서 이 문장이 빠지면 메인이 직접(셸로도) 구현한다.
  assert.match(read(`${REFERENCES}/retry-policy.md`), /메인은 source를 쓰지 않는다\(셸로 쓰는 것도 같다\)/, 'retry-policy에서 메인 source 금지(셸 포함)가 빠졌다')
  assert.match(read('skills/team-flow/SKILL.md'), /구현·수정은 developer 스폰이 하고 메인은 셸로도 source를 쓰지 않는다/, 'team-flow 개발 절에 코드 작성자가 없다')
  // 큰 작업 분할의 정본은 retry-policy다 — 카드 미러만 고정하면 정본에서 규칙이 지워져도 아무것도 실패하지 않는다.
  assert.match(read(`${REFERENCES}/retry-policy.md`), /15개 또는 쓰기 경로\(`ALLOWED_PATHS` 항목\)가 8곳을 넘으면 모듈/, 'retry-policy에서 큰 작업 분할 규칙이 빠졌다')
  // Iterate 루프의 단계 가운데 카드가 빠뜨리면 조용히 사라지는 것들
  for (const anchor of ['Gate 0', 'Runtime verifiability', 'Iterate evidence', 'CAPABILITY_ESCALATION', 'DOCS_TO_UPDATE', 'request-type-contract.md',
    'developer` **1회**', 'TT 15·경로 8 초과면 모듈별로', '--failure-summary', '커밋 전 리뷰', 'retry-policy.md` Iterate 라운드', '재검증 금지']) {
    assert.ok(card.includes(anchor), `카드에 ${anchor} 단계가 없다`)
  }

  // 카드 행의 명령은 그 행이 가리키는 정본에도 있다 — 명령이 바뀌면 카드도 바뀐다.
  for (const row of card.split('\n').filter(line => line.startsWith('| ') && line.includes('.claude/scripts/'))) {
    const owners = [...row.matchAll(/`([a-z-]+\.md)`/g)].map(match => match[1])
    for (const [, script] of row.matchAll(/node \.claude\/scripts\/([a-z-]+)\.mjs/g)) {
      assert.ok(owners.some(owner => read(`${REFERENCES}/${owner}`).includes(`${script}.mjs`)), `카드 명령 ${script}.mjs가 정본(${owners.join(', ')})에 없다`)
    }
  }
})

// 카드는 라운드마다 통째로 읽힌다 — 상한은 ratchet이다(늘리려면 다른 줄을 걷어내거나, 의식적으로 올리고 JUDGMENT에 이유를 적는다).
test('Iterate 카드는 등록 크기 안이다', () => {
  const bytes = Buffer.byteLength(read(`${REFERENCES}/iterate-lane-card.md`), 'utf8')
  assert.ok(bytes <= 9541, `카드가 ${bytes}B — 9,541B 상한을 넘었다`)
})

// 카드의 「첫 판단」은 계약의 요약이다 — 계약의 항목이 바뀌면 카드도 따라와야 한다.
test('카드 첫 판단: fix 승격 5항목·CAPABILITY_ESCALATION 4신호가 계약과 같다', () => {
  const card = read(`${REFERENCES}/iterate-lane-card.md`)
  const first = card.slice(card.indexOf('## 첫 판단'), card.indexOf('## 순서'))
  const requestType = read(`${REFERENCES}/request-type-contract.md`)
  for (const item of ['새 route·화면', '새 데이터 계약', '새 권한·인증', '새 외부 의존', '기존 공개 계약']) {
    assert.ok(requestType.includes(item), `request-type-contract에서 ${item}이 사라졌다 — 카드 첫 판단을 갱신하라`)
    assert.ok(first.includes(item), `카드 첫 판단에 ${item}이 없다`)
  }
  const minimal = read(`${REFERENCES}/minimal-change-contract.md`)
  for (const [inContract, inCard] of [['서버 실행 경로 신규 생성', '서버 실행 경로 신규'], ['인증·세션·DB·서버 SDK 의존성 추가', '인증·세션·DB·서버 SDK 의존 추가'],
    ['자체 서버 엔드포인트로의 fetch/mutation', '자체 서버'], ['외부 API 키를 소비하는 코드', '외부 API 키 소비 코드']]) {
    assert.ok(minimal.includes(inContract), `minimal-change-contract에서 「${inContract}」가 사라졌다 — 카드 첫 판단을 갱신하라`)
    assert.ok(first.includes(inCard), `카드 첫 판단에 「${inCard}」가 없다`)
  }
})

// 카드의 재검증 금지는 정본(qa-evidence-contract)의 미러다 — 카드에만 있는 규칙이 되지 않게.
test('재검증 금지·diff-stat 대조는 qa-evidence-contract가 정본이다', () => {
  const evidence = read(`${REFERENCES}/qa-evidence-contract.md`)
  assert.match(evidence, /게이트 PASS 뒤 메인은 테스트를 다시 돌리거나 diff를 통독하지 않는다/)
  assert.match(evidence, /--operation diff-stat/)
})
