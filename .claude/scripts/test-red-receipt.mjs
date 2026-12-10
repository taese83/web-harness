// test-red-receipt.mjs — bug-fix의 「고치기 전에 실패했다」 receipt와 고친 뒤 판정의 짝.
// 순수 판정과, 실행기를 프로세스로 돌려 배선(--red 기록 → 다음 실행의 redPair)을 함께 고정한다.
import assert from 'node:assert/strict'
import test from 'node:test'
import {spawnSync} from 'node:child_process'
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync} from 'node:fs'
import {dirname, join} from 'node:path'
import {tmpdir} from 'node:os'
import {fileURLToPath} from 'node:url'
import {fileLineRefProblem} from './file-line-ref-lib.mjs'
import {runChecks} from './plugin-eval-checks-lib.mjs'
import {
  buildRedRecord, checkRootCause, classifyRed, isTestSidePath, pairRed, parseRedTargets, parseRootCause, rootCauseTouch, testPathKind,
} from './red-receipt-lib.mjs'

const runner = join(dirname(fileURLToPath(import.meta.url)), 'run-quality-gates.mjs')
const fail = name => ({kind: 'test', file: 'src/a.test.ts', name})

test('--red 값은 ID 모양만, 중복 제거, 상한 10', () => {
  assert.deepEqual(parseRedTargets('TT-R1-1, TC-007-1,TT-R1-1'), {ok: true, targets: ['TT-R1-1', 'TC-007-1']})
  assert.equal(parseRedTargets('').ok, false)
  assert.equal(parseRedTargets('tt-r1-1').ok, false)
  assert.equal(parseRedTargets(Array.from({length: 11}, (_, index) => `TT-R1-${index}`).join(',')).ok, false)
})

test('테스트 쪽 파일 — 실행기 탐색(종류별)과 스냅샷', () => {
  assert.deepEqual(['src/a.test.ts', 'src/__tests__/a.ts', 'e2e/flow.spec.ts', 'api/x.spec.js', 'src/a.ts'].map(testPathKind),
    ['unit', 'unit', 'browser', 'unit', null])
  for (const path of ['src/a.test.ts', 'src/__snapshots__/a.test.ts.snap']) assert.equal(isTestSidePath(path), true, path)
  for (const path of ['src/a.ts', 'src/test-utils.ts', 'e2e/helpers.ts']) assert.equal(isTestSidePath(path), false, path)
})

test('대상만 실패해야 RED_CONFIRMED다 — 통과·막힘·형식 불명·잡음은 확인이 아니다', () => {
  const targets = ['TT-R1-1']
  assert.equal(classifyRed({targets, runStatus: 'FAIL', locations: [fail('math > TT-R1-1 add returns the sum')]}).status, 'RED_CONFIRMED')
  assert.equal(classifyRed({targets, runStatus: 'PASS', locations: []}).status, 'RED_NOT_OBSERVED')
  assert.equal(classifyRed({targets, runStatus: 'BLOCKED', locations: []}).status, 'NOT_MEASURED')
  // 모르는 러너 형식·스위트 수준 오류(컴파일 실패)는 이름 붙은 실패가 없다 — 추측하지 않는다.
  assert.equal(classifyRed({targets, runStatus: 'FAIL', locations: []}).status, 'NOT_MEASURED')
  // jest가 스위트를 불러오지 못한 줄은 이름 붙은 테스트 실패가 아니다.
  assert.equal(classifyRed({targets, runStatus: 'FAIL', locations: [{kind: 'test', name: 'Test suite failed to run'}]}).status, 'NOT_MEASURED')
  const noisy = classifyRed({targets, runStatus: 'FAIL', locations: [fail('TT-R1-1 add'), fail('unrelated breaks')]})
  assert.deepEqual([noisy.status, noisy.otherFailures], ['RED_NOISY', 1])
  const missing = classifyRed({targets: ['TT-R1-1', 'TT-R1-2'], runStatus: 'FAIL', locations: [fail('TT-R1-1 add')]})
  assert.deepEqual([missing.status, missing.missing], ['RED_NOT_OBSERVED', ['TT-R1-2']])
})

test('ID는 경계로 맞춘다 — TT-R1-10의 실패가 TT-R1-1의 재현이 되지 않는다', () => {
  assert.equal(classifyRed({targets: ['TT-R1-1'], runStatus: 'FAIL', locations: [fail('TT-R1-10 other')]}).status, 'RED_NOT_OBSERVED')
})

test('대상 ID가 어떤 테스트 파일에도 없으면 확인이 아니다 — 사유를 남긴다', () => {
  const root = mkdtempSync(join(tmpdir(), 'wh-red-unlocated-'))
  try {
    writeFileSync(join(root, 'a.test.ts'), "test('built by template', () => {})\n")
    const record = buildRedRecord({projectRoot: root, targets: ['TT-R1-1'], runStatus: 'FAIL', locations: [fail('TT-R1-1 add')],
      testFiles: ['a.test.ts'], productionFingerprint: 'p0'})
    assert.deepEqual([record.status, record.reason], ['NOT_MEASURED', 'TARGET_NOT_IN_TEST_FILES'])
  } finally {
    rmSync(root, {recursive: true, force: true})
  }
})

const confirmedRed = (overrides = {}) => ({
  runner: 'web-harness-quality-gate',
  completedAt: '2026-12-09T11:00:00Z',
  red: {status: 'RED_CONFIRMED', targets: ['TT-R1-1'], testFileDigests: {'a.test.ts': 'd1'}, productionFingerprint: 'p0',
    changeScopeDigest: 'c1', paired: null, ...overrides},
})

test('같은 라운드에서 짝은 다섯 조건이 모두 성립할 때만 PAIRED다', () => {
  const receipt = confirmedRed()
  const base = {receipt, greenStatus: 'PASS', digestsNow: {'a.test.ts': 'd1'}, productionFingerprintNow: 'p1', changeScopeNow: 'c1',
    now: Date.parse('2026-12-09T12:00:00Z')}
  assert.equal(pairRed(base).status, 'PAIRED')
  const reasons = overrides => pairRed({...base, ...overrides}).reasons
  assert.deepEqual(reasons({receipt: confirmedRed({status: 'RED_NOISY'})}), ['RED_NOT_CONFIRMED:RED_NOISY'])
  assert.deepEqual(reasons({receipt: {...receipt, runner: 'hand-written'}}), ['RED_NOT_CONFIRMED:malformed'])
  assert.deepEqual(reasons({receipt: confirmedRed({testFileDigests: {}})}), ['RED_NOT_CONFIRMED:malformed'])
  assert.deepEqual(reasons({receipt: {...receipt, completedAt: '2026-12-07T11:00:00Z'}}), ['RED_STALE'])
  assert.deepEqual(reasons({greenStatus: 'FAIL'}), ['GREEN_NOT_PASS'])
  assert.deepEqual(reasons({digestsNow: {'a.test.ts': 'd2'}}), ['TEST_FILE_CHANGED'])
  assert.deepEqual(reasons({digestsNow: {'a.test.ts': null}}), ['TEST_FILE_CHANGED'])
  assert.deepEqual(reasons({productionFingerprintNow: 'p0'}), ['NON_TEST_UNCHANGED'])
})

test('다른 라운드의 red는 짝도 반증도 아니다 — OTHER_ROUND', () => {
  const result = pairRed({receipt: confirmedRed(), greenStatus: 'PASS', digestsNow: {'a.test.ts': 'd1'}, productionFingerprintNow: 'p1',
    changeScopeNow: 'c2', now: Date.parse('2026-12-09T12:00:00Z')})
  assert.deepEqual([result.status, result.targets], ['OTHER_ROUND', ['TT-R1-1']])
})

test('한 번 성립한 짝은 같은 라운드의 테스트 파일 수정·시간 경과로 뒤집히지 않는다 — PASS는 계속 본다', () => {
  const receipt = {...confirmedRed({paired: {at: '2026-12-01T12:00:00Z', productionFingerprint: 'p1'}}), completedAt: '2026-12-01T11:00:00Z'}
  const base = {receipt, greenStatus: 'PASS', digestsNow: {'a.test.ts': 'd2'}, productionFingerprintNow: 'p1', changeScopeNow: 'c1'}
  assert.equal(pairRed(base).status, 'PAIRED')
  assert.deepEqual(pairRed({...base, greenStatus: 'FAIL'}).reasons, ['GREEN_NOT_PASS'])
})

test('--root-cause 값은 경로:줄[-줄]만, 상한 5 — 줄 없는 파일·0번 줄은 모양부터 아니다', () => {
  assert.deepEqual(parseRootCause('src/a.ts:42, app/(shop)/[id]/page.tsx:3-9').refs,
    [{path: 'src/a.ts', start: 42, end: null}, {path: 'app/(shop)/[id]/page.tsx', start: 3, end: 9}])
  for (const bad of ['', 'src/a.ts', 'src/a.ts:0', 'src/a.ts:x', 'a.ts:1,b.ts:1,c.ts:1,d.ts:1,e.ts:1,f.ts:1']) assert.equal(parseRootCause(bad).ok, false, bad)
})

test('root cause는 수정 전 제품 코드의 실재 줄이어야 CITED다 — 없는 줄·루트 밖·테스트·작업 문서·비밀·목록 밖은 읽지 않고 INVALID', () => {
  const root = mkdtempSync(join(tmpdir(), 'wh-root-cause-'))
  const outside = mkdtempSync(join(tmpdir(), 'wh-root-cause-outside-'))
  try {
    mkdirSync(join(root, 'src'))
    mkdirSync(join(root, '_workspace'))
    writeFileSync(join(root, 'src/a.ts'), 'one\ntwo\nthree\n')
    writeFileSync(join(root, 'src/a.test.ts'), 'x\n')
    writeFileSync(join(root, '_workspace/notes.md'), 'x\n')
    writeFileSync(join(outside, 'secret.ts'), 'x\n')
    writeFileSync(join(root, '.env'), 'TOKEN=x\n')
    symlinkSync(outside, join(root, 'linked'))
    // 실행기가 넘기는 제품 집합 — 테스트 쪽·_workspace·비밀은 들어 있지 않다. 링크 경로는 일부러 넣어 realpath 봉쇄를 본다.
    writeFileSync(join(root, 'src/huge.ts'), 'x'.repeat(5 * 1024 * 1024 + 1))
    const productionFiles = ['linked/secret.ts', 'src/a.ts', 'src/huge.ts']
    const check = value => checkRootCause(root, parseRootCause(value).refs, {productionFiles})
    const cited = check('src/a.ts:2-3')
    assert.equal(cited.status, 'CITED')
    assert.deepEqual(Object.keys(cited.fileDigests), ['src/a.ts'])
    const problems = value => check(value).refs.map(entry => entry.problem ?? null)
    assert.deepEqual(problems('src/a.ts:9'), ['LINE_OUT_OF_RANGE'])
    assert.deepEqual(problems('src/a.ts:3-2'), ['BAD_RANGE'])
    assert.deepEqual(problems('src/huge.ts:1'), ['TOO_LARGE'])
    // 공용 판정기는 `..` 경로를 파일 시스템에 묻기 전에 거른다 — 루트 밖 존재 여부를 알려 주지 않는다
    assert.equal(fileLineRefProblem(root, {path: '../wh-no-such-dir/a.ts', start: 1, end: null})?.code, 'OUTSIDE')
    assert.deepEqual(problems('src/missing.ts:1'), ['NOT_PRODUCTION'])
    assert.deepEqual(problems('../x.ts:1'), ['OUTSIDE'])
    assert.deepEqual(problems('linked/secret.ts:1'), ['OUTSIDE'])
    assert.deepEqual(problems('src/a.test.ts:1'), ['NOT_PRODUCTION'])
    assert.deepEqual(problems('_workspace/notes.md:1'), ['NOT_PRODUCTION'])
    // 철자를 바꿔도 정규형으로 판정한다
    for (const spelling of ['././_workspace/notes.md:1', './/_workspace/notes.md:1', 'src/./a.test.ts:1']) {
      assert.deepEqual(problems(spelling), ['NOT_PRODUCTION'], spelling)
    }
    assert.equal(check('./src//a.ts:1').status, 'CITED')
    assert.deepEqual(Object.keys(check('./src//a.ts:1').fileDigests), ['src/a.ts'])
    // 제품 목록 밖(비밀 포함)은 읽기 전에 거른다 — digest도 줄 수 판정도 남지 않는다
    const secret = check('.env:1')
    assert.deepEqual([secret.status, secret.refs[0].problem, secret.fileDigests], ['INVALID', 'NOT_PRODUCTION', {}])
    const mixed = check('src/a.ts:1,src/a.ts:9')
    assert.deepEqual([mixed.status, mixed.fileDigests], ['INVALID', {}])
    assert.equal(checkRootCause(root, null), null)
  } finally {
    rmSync(root, {recursive: true, force: true})
    rmSync(outside, {recursive: true, force: true})
  }
})

test('짝 판정의 root cause 알림 — 선언한 파일이 red 뒤 바뀌었는가. 짝의 이유가 아니다', () => {
  const cited = {status: 'CITED', refs: [{ref: 'src/a.ts:2'}], fileDigests: {'src/a.ts': 'r0'}}
  assert.equal(rootCauseTouch(cited, {'src/a.ts': 'r1'}), 'TOUCHED')
  assert.equal(rootCauseTouch(cited, {'src/a.ts': null}), 'TOUCHED')
  assert.equal(rootCauseTouch(cited, {'src/a.ts': 'r0'}), 'UNTOUCHED')
  // 후보를 여럿 선언하고 하나만 고치면 TOUCHED가 아니다
  const two = {...cited, fileDigests: {'src/a.ts': 'r0', 'src/b.ts': 'b0'}}
  assert.equal(rootCauseTouch(two, {'src/a.ts': 'r1', 'src/b.ts': 'b0'}), 'UNTOUCHED')
  assert.equal(rootCauseTouch(two, {'src/a.ts': 'r1', 'src/b.ts': 'b1'}), 'TOUCHED')
  assert.equal(rootCauseTouch({...cited, status: 'INVALID', fileDigests: {}}, {}), 'INVALID')
  assert.equal(rootCauseTouch({...cited, fileDigests: {}}, {}), 'INVALID')
  assert.equal(rootCauseTouch(null, {}), 'NOT_DECLARED')
  const base = {greenStatus: 'PASS', digestsNow: {'a.test.ts': 'd1'}, productionFingerprintNow: 'p1', changeScopeNow: 'c1',
    now: Date.parse('2026-12-09T12:00:00Z')}
  const untouched = pairRed({...base, receipt: confirmedRed({rootCause: cited}), rootCauseDigestsNow: {'src/a.ts': 'r0'}})
  assert.deepEqual([untouched.status, untouched.rootCause], ['PAIRED', 'UNTOUCHED'])
  assert.equal(pairRed({...base, receipt: confirmedRed()}).rootCause, 'NOT_DECLARED')
  assert.equal(pairRed({...base, changeScopeNow: 'c2', receipt: confirmedRed({rootCause: cited})}).rootCause, null)
})

// ── 실행기 배선 ──────────────────────────────────────────────────────────────
// 프로젝트의 테스트 명령은 vitest 요약 형식을 흉내 내는 node 스크립트다 — 의존성 설치 없이 실패 위치 파서까지 지난다.
const FAKE_VITEST = `import {existsSync, readFileSync} from 'node:fs'
const failures = []
if (readFileSync('src/math.ts', 'utf8').includes('a - b') && readFileSync('src/math.test.ts', 'utf8').includes('toBe(3)')) failures.push(' FAIL  src/math.test.ts > TT-R1-1 add returns the sum')
if (existsSync('noisy.flag')) failures.push(' FAIL  src/other.test.ts > unrelated breaks')
console.log(failures.join('\\n'))
console.log('      Tests  ' + (failures.length ? failures.length + ' failed | ' : '') + (2 - failures.length) + ' passed (2)')
process.exit(failures.length ? 1 : 0)
`
// 실행기는 활성 Node 옆의 pnpm을 쓴다 — 같은 자리를 본다(PATH의 다른 pnpm으로 판정하면 skip이 실패로, 실패가 skip으로 바뀐다).
const pnpmAvailable = existsSync(join(dirname(process.execPath), process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm'))
const BUGGY = 'export const add = (a: number, b: number) => a - b\n'
const FIXED = 'export const add = (a: number, b: number) => a + b\n'
const REPRO = "import {add} from './math'\ntest('TT-R1-1 add returns the sum', () => expect(add(1, 2)).toBe(3))\n"

const fixture = () => {
  const root = mkdtempSync(join(tmpdir(), 'wh-red-receipt-'))
  mkdirSync(join(root, 'src'))
  writeFileSync(join(root, 'package.json'), JSON.stringify({name: 'p', private: true, scripts: {test: 'node fake-vitest.mjs'}, dependencies: {}}))
  writeFileSync(join(root, 'fake-vitest.mjs'), FAKE_VITEST)
  writeFileSync(join(root, 'src/math.ts'), BUGGY)
  writeFileSync(join(root, 'src/math.test.ts'), REPRO)
  writeFileSync(join(root, 'src/other.test.ts'), "test('unrelated', () => {})\n")
  return root
}
const run = (root, ...args) => spawnSync(process.execPath, [runner, '--project', root, ...args], {
  encoding: 'utf8',
  env: {...process.env, WEB_HARNESS_ISOLATED_EXECUTION: '1'},
})
const receipt = (root, path) => JSON.parse(readFileSync(join(root, '_workspace/04_qa', path), 'utf8'))
const withFixture = body => () => {
  const root = fixture()
  try {
    body(root)
  } finally {
    rmSync(root, {recursive: true, force: true})
  }
}

test('실행기: 수정 전 실패를 evidence/red/에 남기고, 고친 뒤 판정이 PAIRED를 싣고 그 짝을 남긴다', {skip: !pnpmAvailable}, withFixture(root => {
  const red = run(root, '--check', 'test', '--red', 'TT-R1-1')
  assert.equal(red.status, 0, red.stdout + red.stderr)
  assert.equal(receipt(root, 'evidence/red/test.json').red.status, 'RED_CONFIRMED')
  assert.equal(existsSync(join(root, '_workspace/04_qa/evidence/test.json')), false, 'red 실행이 green receipt 자리를 덮었다')

  writeFileSync(join(root, 'src/math.ts'), FIXED)
  const green = run(root, '--check', 'test', '--review-packet')
  assert.equal(green.status, 0, green.stdout + green.stderr)
  assert.equal(receipt(root, 'review-packet/gates/test.json').redPair.status, 'PAIRED')
  assert.match(green.stdout, /red-pair: PAIRED \[TT-R1-1\]/)
  assert.ok(receipt(root, 'evidence/red/test.json').red.paired?.at, '처음 성립한 짝이 red receipt에 남지 않았다')

  // 짝 뒤 같은 라운드의 리뷰 수정이 테스트 파일에 케이스를 더해도 증명은 그대로다.
  writeFileSync(join(root, 'src/math.test.ts'), `${REPRO}test('zero', () => {})\n`)
  run(root, '--check', 'test')
  assert.equal(receipt(root, 'evidence/test.json').redPair.status, 'PAIRED')

  // 다음 라운드(change brief가 바뀜)의 판정은 이 red와 짝을 짓지 않는다.
  mkdirSync(join(root, '_workspace/03_dev'), {recursive: true})
  writeFileSync(join(root, '_workspace/03_dev/change-scope.md'), 'REQUEST: next round\n')
  run(root, '--check', 'test')
  assert.equal(receipt(root, 'evidence/test.json').redPair.status, 'OTHER_ROUND')
}))

test('실행기: --root-cause는 수정 전 코드에서 확인해 red에 남고, 고친 뒤 그 파일을 고쳤는지 알린다', {skip: !pnpmAvailable}, withFixture(root => {
  writeFileSync(join(root, 'src/format.ts'), 'export const format = (n: number) => String(n)\n')
  const red = run(root, '--check', 'test', '--red', 'TT-R1-1', '--root-cause', 'src/math.ts:1')
  assert.equal(red.status, 0, red.stdout + red.stderr)
  assert.equal(receipt(root, 'evidence/red/test.json').red.rootCause.status, 'CITED')
  assert.match(red.stdout, /root cause: CITED src\/math\.ts:1/)
  // 평가 사후 검사(red-receipt-paired)가 실행기가 쓴 실제 receipt를 읽는다 — 수정 전엔 짝이 없어 잡고, 고친 뒤엔 통과한다.
  const evalCheck = () => runChecks([{type: 'red-receipt-paired', rootCause: true}], {workspace: root, seedSource: null, draftValidator: null})
  assert.match(evalCheck().join('\n'), /짝이 성립하지 않았다/)
  writeFileSync(join(root, 'src/math.ts'), FIXED)
  const green = run(root, '--check', 'test')
  assert.equal(receipt(root, 'evidence/test.json').redPair.rootCause, 'TOUCHED')
  assert.deepEqual(evalCheck(), [], '실행기가 쓴 짝 receipt를 평가 사후 검사가 받아들이지 않았다')
  assert.match(green.stdout, /red-pair: PAIRED \[TT-R1-1\] · root cause: TOUCHED/)

  // 다른 파일을 원인으로 선언하고 math.ts만 고치면 짝은 성립해도 root cause는 UNTOUCHED다(증상 우회 또는 잘못된 선언).
  writeFileSync(join(root, 'src/math.ts'), BUGGY)
  assert.equal(run(root, '--check', 'test', '--red', 'TT-R1-1', '--root-cause', 'src/format.ts:1').status, 0)
  writeFileSync(join(root, 'src/math.ts'), FIXED)
  run(root, '--check', 'test')
  const pair = receipt(root, 'evidence/test.json').redPair
  assert.deepEqual([pair.status, pair.rootCause], ['PAIRED', 'UNTOUCHED'])

  // 실재하지 않는 줄은 red를 막지 않는다(알림) — INVALID로 남는다.
  writeFileSync(join(root, 'src/math.ts'), BUGGY)
  const invalid = run(root, '--check', 'test', '--red', 'TT-R1-1', '--root-cause', 'src/math.ts:40')
  assert.equal(invalid.status, 0)
  assert.match(invalid.stdout, /root cause: INVALID src\/math\.ts:40\(LINE_OUT_OF_RANGE\)/)
  // 선언 없는 red는 NOT_DECLARED로 보인다.
  assert.match(run(root, '--check', 'test', '--red', 'TT-R1-1').stdout, /root cause: NOT_DECLARED/)
}))

test('실행기: 짝 전에 재현 테스트를 약화하면 green이어도 짝이 아니다 — green status는 그대로다', {skip: !pnpmAvailable}, withFixture(root => {
  assert.equal(run(root, '--check', 'test', '--red', 'TT-R1-1').status, 0)
  writeFileSync(join(root, 'src/math.test.ts'), "test('TT-R1-1 add returns the sum', () => expect(true).toBe(true))\n")
  run(root, '--check', 'test')
  const weakened = receipt(root, 'evidence/test.json')
  assert.equal(weakened.status, 'PASS')
  assert.deepEqual(weakened.redPair.reasons, ['TEST_FILE_CHANGED', 'NON_TEST_UNCHANGED'])
}))

test('실행기: 고쳐진 코드·잡음 섞인 시작 상태의 red는 실패로 끝난다', {skip: !pnpmAvailable}, withFixture(root => {
  writeFileSync(join(root, 'noisy.flag'), '')
  assert.equal(run(root, '--check', 'test', '--red', 'TT-R1-1').status, 1)
  assert.equal(receipt(root, 'evidence/red/test.json').red.status, 'RED_NOISY')
  rmSync(join(root, 'noisy.flag'))

  writeFileSync(join(root, 'src/math.ts'), FIXED)
  assert.equal(run(root, '--check', 'test', '--red', 'TT-R1-1').status, 1)
  assert.equal(receipt(root, 'evidence/red/test.json').red.status, 'RED_NOT_OBSERVED')
}))

test('실행기: red가 없으면 redPair는 null, 배포 증거(--all)에는 싣지 않고, 잘못 쓰면 실행 전에 거부한다', {skip: !pnpmAvailable}, withFixture(root => {
  run(root, '--check', 'test')
  assert.equal(receipt(root, 'evidence/test.json').redPair, null)
  assert.equal(run(root, '--check', 'test', '--red', 'TT-R1-1').status, 0)
  run(root)
  assert.equal('redPair' in receipt(root, 'evidence/test.json'), false)
  for (const args of [['--check', 'typecheck', '--red', 'TT-R1-1'], ['--all', '--red', 'TT-R1-1'],
    ['--check', 'test', '--red', 'TT-R1-1', '--review-packet'], ['--check', 'test', '--red', 'tt'],
    ['--check', 'test', '--root-cause', 'src/math.ts:1'], ['--check', 'test', '--red', 'TT-R1-1', '--root-cause', 'src/math.ts']]) {
    assert.equal(run(root, ...args).status, 2, args.join(' '))
  }
}))
