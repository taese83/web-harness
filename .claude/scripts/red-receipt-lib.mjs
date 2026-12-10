// red-receipt-lib.mjs — bug-fix의 「고치기 전에 실패했다」를 receipt로 남기고, 고친 뒤 판정과 짝을 짓는다.
//
// green receipt는 「고친 뒤 통과한다」만 증명한다. 처음부터 통과하던 테스트도 green을 만든다.
// 이 모듈이 더하는 질문은 하나다 — **이 재현 테스트가 수정 전 코드에서 실패했고, 그 테스트 파일을 바꾸지 않은 채
// 테스트 밖 파일을 바꾼 뒤 통과했는가.** 판정은 알림이다(rule-tiers 6): receipt의 status를 바꾸지 않는다.
//
// 대상은 테스트 이름에 인용한 ID(`TT-R1-1`·`TC-007-1`)다. 실패 위치는 quality-output-summary-lib의
// 파서를 그대로 쓴다 — 그 파서가 모르는 러너 형식이면 추측하지 않고 NOT_MEASURED다.
// red는 라운드에 묶인다: red 때의 change brief(`_workspace/03_dev/change-scope.md`) digest가 지금과 다르면 다른 라운드다.
// root cause(`--root-cause 경로:줄`)는 고치는 사람이 수정 전에 선언한다 — 수정 전 코드에 그 줄이 실재하는지 보고,
// 짝을 지을 때 그 파일이 실제로 바뀌었는지 알린다. 그 줄이 원인인지는 모른다(protected-core §4).
import {createHash} from 'node:crypto'
import {existsSync, lstatSync, readFileSync} from 'node:fs'
import {join, posix} from 'node:path'
import {fileLineRefProblem} from './file-line-ref-lib.mjs'

export const MAX_RED_TARGETS = 10
export const RED_MAX_AGE_MS = 24 * 60 * 60 * 1000
export const RED_TARGET_SHAPE = '[A-Z][A-Z0-9]*(?:-[A-Za-z0-9]+)+'
export const CHANGE_SCOPE = '_workspace/03_dev/change-scope.md'
// 실행기·짝 판정·평가 사후 검사가 같은 자리와 같은 표지를 쓴다.
export const RED_RECEIPT_DIRECTORY = '_workspace/04_qa/evidence/red'
export const QUALITY_RUNNER_ID = 'web-harness-quality-gate'
export const MAX_ROOT_CAUSE_REFS = 5
// 정책 훅과 실행기가 같은 모양을 쓴다 — `경로:줄` 또는 `경로:줄-줄`. 경로 안의 확인은 실행기가 한다.
export const ROOT_CAUSE_REF_SHAPE = '[^\\s,:]+:[1-9][0-9]*(?:-[1-9][0-9]*)?'
const ROOT_CAUSE_REF = new RegExp(`^${ROOT_CAUSE_REF_SHAPE}$`)
const TARGET = new RegExp(`^${RED_TARGET_SHAPE}$`)
const sha256 = source => createHash('sha256').update(source).digest('hex')
const escape = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
// `TT-R1-1`이 `TT-R1-10` 안에서 맞지 않게 앞뒤가 ID 문자가 아니어야 한다.
const mentions = (text, target) => new RegExp(`(?:^|[^A-Za-z0-9-])${escape(target)}(?![A-Za-z0-9-])`).test(String(text ?? ''))
// jest가 스위트를 불러오지도 못했을 때의 줄 — 이름 붙은 테스트 실패가 아니다.
const SUITE_LEVEL = /^Test suite failed to run\b/

/** `--red` 값(쉼표 구분 ID) → 대상 목록. */
export const parseRedTargets = value => {
  const targets = [...new Set(String(value ?? '').split(',').map(part => part.trim()).filter(Boolean))]
  if (targets.length === 0) return {ok: false, error: '--red needs at least one test ID (e.g. TT-R1-1)'}
  if (targets.length > MAX_RED_TARGETS) return {ok: false, error: `--red takes at most ${MAX_RED_TARGETS} test IDs`}
  const malformed = targets.filter(target => !TARGET.test(target))
  if (malformed.length) return {ok: false, error: `--red test IDs must look like TT-R1-1: ${malformed.join(', ')}`}
  return {ok: true, targets}
}

/** `--root-cause` 값(쉼표 구분 `경로:줄[-줄]`) → 참조 목록. */
export const parseRootCause = value => {
  const parts = [...new Set(String(value ?? '').split(',').map(part => part.trim()).filter(Boolean))]
  if (parts.length === 0) return {ok: false, error: '--root-cause needs at least one path:line (e.g. src/cart/total.ts:42)'}
  if (parts.length > MAX_ROOT_CAUSE_REFS) return {ok: false, error: `--root-cause takes at most ${MAX_ROOT_CAUSE_REFS} path:line references`}
  const malformed = parts.filter(part => !ROOT_CAUSE_REF.test(part))
  if (malformed.length) return {ok: false, error: `--root-cause references must look like src/a.ts:42 or src/a.ts:40-44: ${malformed.join(', ')}`}
  return {ok: true, refs: parts.map(part => {
    const [, path, start, end] = part.match(/^(.+):(\d+)(?:-(\d+))?$/)
    return {path, start: Number(start), end: end ? Number(end) : null}
  })}
}

/** 실행기 테스트 탐색의 정본 — 'browser' | 'unit' | null. */
export const testPathKind = relativePath => {
  if (/(?:^|\/)e2e\/.*\.spec\.[jt]sx?$/.test(relativePath)) return 'browser'
  if (/(?:^|\/)(?:__tests__\/.*|[^/]+\.(?:test|spec)\.[jt]sx?)$/.test(relativePath)) return 'unit'
  return null
}
/** 짝 판정에서 「테스트 쪽」으로 묶는 파일 — 테스트 파일과 스냅샷. 그 밖은 「테스트 밖 파일」이다. */
export const isTestSidePath = relativePath => testPathKind(relativePath) !== null || /(?:^|\/)__snapshots__\//.test(relativePath)

/**
 * 수정 전 실행 판정.
 * RED_CONFIRMED — 대상 전부가 실패했고 그 밖의 실패가 없다.
 * RED_NOT_OBSERVED — 대상 중 실패하지 않은 것이 있다(수정 없이도 통과하거나 이름에 ID가 없다).
 * RED_NOISY — 대상 밖 실패가 있다. 시작 상태가 깨끗하지 않아 이 실패가 재현인지 가를 수 없다.
 * NOT_MEASURED — 실행이 막혔거나 이름 붙은 테스트 실패를 읽지 못했다(모르는 러너 형식·스위트 수준 오류).
 */
export const classifyRed = ({targets, runStatus, locations}) => {
  if (runStatus === 'PASS') return {status: 'RED_NOT_OBSERVED', missing: [...targets], otherFailures: 0}
  if (runStatus !== 'FAIL') return {status: 'NOT_MEASURED', missing: [...targets], otherFailures: 0}
  const failures = (locations ?? []).filter(location => location.kind === 'test' && !SUITE_LEVEL.test(location.name ?? ''))
  if (failures.length === 0) return {status: 'NOT_MEASURED', missing: [...targets], otherFailures: 0}
  const missing = targets.filter(target => !failures.some(location => mentions(location.name, target)))
  const otherFailures = (locations ?? []).filter(location => !failures.includes(location) ||
    !targets.some(target => mentions(location.name, target))).length
  const status = missing.length ? 'RED_NOT_OBSERVED' : otherFailures ? 'RED_NOISY' : 'RED_CONFIRMED'
  return {status, missing, otherFailures}
}

/** 대상 ID를 담은 테스트 쪽 파일과 그 내용 digest. 수정 뒤 같은 파일이 그대로인지 대조하는 기준이다. */
export const targetTestDigests = (projectRoot, testFiles, targets) => {
  const digests = {}
  for (const relativePath of testFiles) {
    const source = readFileSync(join(projectRoot, relativePath), 'utf8')
    if (targets.some(target => mentions(source, target))) digests[relativePath] = sha256(source)
  }
  return digests
}

// receipt에서 온 경로는 일반 파일일 때만 읽는다 — 디렉터리·심볼릭 링크는 「바뀜」(null)이다.
export const currentDigests = (projectRoot, paths) => Object.fromEntries(paths.map(relativePath => {
  const absolutePath = join(projectRoot, relativePath)
  if (relativePath.split(/[\\/]/).includes('..') || !existsSync(absolutePath) || !lstatSync(absolutePath).isFile()) return [relativePath, null]
  return [relativePath, sha256(readFileSync(absolutePath, 'utf8'))]
}))

export const changeScopeDigest = projectRoot => {
  const absolutePath = join(projectRoot, CHANGE_SCOPE)
  return existsSync(absolutePath) && lstatSync(absolutePath).isFile() ? sha256(readFileSync(absolutePath)) : null
}

/** 인용 경로의 정규형 — 역슬래시·`./`·중복 슬래시를 접어 실행기 소스 목록과 같은 모양으로 비교한다. */
const canonicalRefPath = path => posix.normalize(path.replaceAll('\\', '/')).replace(/^(?:\.\/)+/, '')

/**
 * 선언된 root cause를 수정 전 코드에서 본다 → null(선언 없음) 또는 {status, refs, fileDigests}.
 * 「제품 코드」는 짝 판정과 같은 집합이다 — 실행기 소스 목록(비밀·빌드 산출물·node_modules 제외)에서 테스트 쪽·`_workspace`·
 * 프로필 산출물을 뺀 것(`productionFiles`). 그 밖은 **읽기 전에** NOT_PRODUCTION이다(비밀 파일을 읽거나 digest하지 않는다).
 * CITED — 모든 참조가 그 집합의 파일·실재 줄이다. INVALID — 하나라도 아니다(참조마다 problem).
 * fileDigests는 수정 전 그 파일의 내용이다 — 짝 판정이 「선언한 파일을 실제로 고쳤는가」를 대조한다.
 */
export const checkRootCause = (projectRoot, refs, {productionFiles = []} = {}) => {
  if (!refs) return null
  const production = new Set(productionFiles)
  const checked = refs.map(ref => {
    const path = canonicalRefPath(ref.path)
    let problem
    if (ref.path.startsWith('/') || ref.path.startsWith('~') || path.split('/')[0] === '..') problem = 'OUTSIDE'
    else if (!production.has(path)) problem = 'NOT_PRODUCTION'
    else {
      try {
        problem = fileLineRefProblem(projectRoot, {...ref, path})?.code ?? null
      } catch {
        problem = 'UNREADABLE'
      }
    }
    return {ref: `${path}:${ref.start}${ref.end === null ? '' : `-${ref.end}`}`, path, ...(problem ? {problem} : {})}
  })
  const cited = checked.every(entry => !entry.problem)
  let fileDigests = {}
  try {
    if (cited) fileDigests = currentDigests(projectRoot, [...new Set(checked.map(entry => entry.path))])
  } catch {
    return {status: 'INVALID', refs: checked.map(({path, ...entry}) => ({...entry, problem: 'UNREADABLE'})), fileDigests: {}}
  }
  return {status: cited ? 'CITED' : 'INVALID', refs: checked.map(({path, ...entry}) => entry), fileDigests}
}

/**
 * 짝 판정 때의 root cause 알림 — NOT_DECLARED · INVALID · TOUCHED(선언한 파일 **전부**가 red 뒤 바뀜) · UNTOUCHED(하나라도 그대로).
 * 전부를 보는 것은 후보를 여럿 선언하고 하나만 고쳐 TOUCHED를 얻는 길을 닫기 위해서다.
 */
export const rootCauseTouch = (rootCause, digestsNow) => {
  if (!rootCause) return 'NOT_DECLARED'
  if (rootCause.status !== 'CITED' || Object.keys(rootCause.fileDigests ?? {}).length === 0) return 'INVALID'
  return Object.entries(rootCause.fileDigests).every(([path, digest]) => digestsNow?.[path] !== digest) ? 'TOUCHED' : 'UNTOUCHED'
}

/** red receipt 본문(실행기 receipt의 `red` 필드). */
export const buildRedRecord = ({projectRoot, targets, runStatus, locations, testFiles, productionFingerprint, rootCause = null}) => {
  const verdict = classifyRed({targets, runStatus, locations})
  const testFileDigests = targetTestDigests(projectRoot, testFiles, targets)
  // 대상이 든 테스트 파일이 없으면 짝을 지을 기준이 없다 — 확인됐어도 확인이 아니다.
  const unlocated = Object.keys(testFileDigests).length === 0 && verdict.status === 'RED_CONFIRMED'
  return {
    targets,
    ...verdict,
    status: unlocated ? 'NOT_MEASURED' : verdict.status,
    ...(unlocated ? {reason: 'TARGET_NOT_IN_TEST_FILES'} : {}),
    testFileDigests,
    productionFingerprint,
    changeScopeDigest: changeScopeDigest(projectRoot),
    rootCause,
    paired: null,
  }
}

/**
 * 수정 뒤 실행과 red receipt의 짝.
 * red 때와 change brief가 다르면 OTHER_ROUND다(다른 라운드의 red). 같은 라운드면 PAIRED는 다섯이 모두 성립할 때다:
 * red 확인 · red가 24시간 안 · 이번 실행 PASS · 대상이 든 테스트 쪽 파일이 red 때와 같다 · 테스트 밖 파일이 red 때와 다르다.
 * 한 번 PAIRED면 그 증명은 사실로 남는다(`red.paired`) — 같은 라운드의 리뷰 수정이 테스트 파일에 케이스를 더해도
 * 다시 UNPAIRED로 뒤집지 않는다. 그 뒤에도 PASS와 같은 라운드는 계속 본다.
 */
export const pairRed = ({receipt, greenStatus, digestsNow, productionFingerprintNow, changeScopeNow, rootCauseDigestsNow = {}, now = Date.now()}) => {
  const red = receipt?.red
  const summary = {targets: red?.targets ?? [], redCompletedAt: receipt?.completedAt ?? null, pairedAt: red?.paired?.at ?? null}
  // 다른 라운드의 red는 이번 판정의 증거도 반증도 아니다 — 짝을 짓지 않고 그렇게만 알린다.
  if ((red?.changeScopeDigest ?? null) !== changeScopeNow) return {status: 'OTHER_ROUND', reasons: [], ...summary, rootCause: null}
  const reasons = []
  const wellFormed = receipt?.runner === QUALITY_RUNNER_ID && red && Object.keys(red.testFileDigests ?? {}).length > 0
  if (!wellFormed || red.status !== 'RED_CONFIRMED') reasons.push(`RED_NOT_CONFIRMED:${wellFormed ? red.status : 'malformed'}`)
  if (greenStatus !== 'PASS') reasons.push('GREEN_NOT_PASS')
  if (!red?.paired) {
    const age = now - Date.parse(receipt?.completedAt ?? '')
    if (!(age >= 0 && age <= RED_MAX_AGE_MS)) reasons.push('RED_STALE')
    const before = red?.testFileDigests ?? {}
    if (Object.keys(before).some(path => digestsNow[path] !== before[path])) reasons.push('TEST_FILE_CHANGED')
    if (!red?.productionFingerprint || red.productionFingerprint === productionFingerprintNow) reasons.push('NON_TEST_UNCHANGED')
  }
  // root cause는 짝의 이유가 아니다 — 따로 알린다(짝이 성립해도 선언한 파일을 고치지 않았으면 증상 우회일 수 있다).
  return {status: reasons.length ? 'UNPAIRED' : 'PAIRED', reasons, ...summary, rootCause: rootCauseTouch(red?.rootCause ?? null, rootCauseDigestsNow)}
}
