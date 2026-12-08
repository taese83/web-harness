#!/usr/bin/env node
// enforce-planner-readonly.mjs — 기획 저장소에서 제품 클론(`product/`)은 읽기 전용이고, 기획 저장소 표지는 지킨다.
//
// 대상: 루트에 기획 저장소 표지(`source.json`, kind web-harness-plan)가 있는 세션의 Write·Edit·Bash. 메인이든 서브에이전트든
// 같다 — 제품 코드를 고쳐 지도·화면이 실제 코드와 달라지는 것을 막는다(docs/planner-mode-design.md §8). Edit·Write만 막으면
// 쓰기가 셸로 옮겨가므로 Bash도 본다. 예외는 기획자 모드 스크립트(planner-setup·planner-map) **단독** 호출뿐이다 — develop
// 당겨오기가 그 길이다. 표지가 없는 세션에는 관여하지 않는다(플러그인 훅은 모든 세션에 돈다).
// Bash 판정: 명령이 `product`나 표지를 가리키거나 셸 위치가 `product/` 안이면 **읽기 전용으로 알아본 형태만** 통과시킨다
// (모르면 막는다) — 모든 단계가 읽기 명령이고, 파일로 가는 리다이렉트·heredoc·명령 치환이 없어야 한다. 따옴표 안의 `|`·`>`는
// 셸 연산자가 아니라 검색어라 단계·리다이렉트 판정에서 뺀다.
// 이 훅은 추정이다 — 확정 판정은 따로 있다: 제품 클론의 push 주소는 막혀 있고, sync·scaffold·check는 클론이 바뀌어 있으면 멈춘다.
// 한계(문자열 일치): 변수·glob으로 경로를 만들거나 스크립트 파일 안에서 쓰는 것은 못 막는다(protected-core §4).
import {existsSync, realpathSync} from 'node:fs'
import {dirname, join, relative, resolve, sep} from 'node:path'
import {PLANNER_MARKER, PRODUCT_DIR, isPlannerScriptInvocation, readPlannerSource} from './planner-lib.mjs'

const readInput = async () => {
  let source = ''
  for await (const chunk of process.stdin) source += chunk
  return JSON.parse(source)
}

const READ_ONLY = new Set(['cat', 'head', 'tail', 'less', 'more', 'jq', 'grep', 'egrep', 'fgrep', 'rg', 'ls', 'wc', 'stat', 'file',
  'diff', 'cmp', 'md5', 'md5sum', 'shasum', 'sha256sum', 'test', '[', 'echo', 'printf', 'cut', 'tr', 'column',
  'pwd', 'cd', 'basename', 'dirname', 'realpath', 'readlink', 'du', 'true', 'nl'])
const GIT_READ = /^git\s+(?:-C\s+\S+\s+)?(?:status|diff|log|show|ls-files|ls-tree|blame|grep|rev-parse|cat-file|describe|shortlog|show-ref)(?:\s|$)/
const FIND_WRITE = /(?:^|\s)-(?:delete|exec|execdir|ok|okdir|fprint|fprint0|fprintf|fls)(?:\s|$)/
const SED_INPLACE = /(?:^|\s)(?:--in-place\S*|-[a-zA-Z]*i\S*)/

const head = stage => {
  const words = stage.trim().split(/\s+/).filter(word => word && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(word))
  return {word: (words[0] ?? '').split('/').at(-1), words, text: words.join(' ')}
}
const readOnlyStage = stage => {
  const {word, words, text} = head(stage)
  if (!word) return true
  // 경로로 부른 실행 파일은 시스템 위치일 때만 이름으로 판정한다 — `product/scripts/test`는 `test`가 아니다.
  if (words[0].includes('/') && !/^\/(?:usr\/)?s?bin\//.test(words[0])) return false
  if (word === 'git') return GIT_READ.test(text) && !/(?:^|\s)--output(?:=|\s|$)/.test(text)
  if (word === 'find') return !FIND_WRITE.test(text)
  if (word === 'sed') return !SED_INPLACE.test(words.slice(1).join(' '))
  if (word === 'sort' || word === 'tree') return !/(?:^|\s)(?:-o\S*|--output\S*)(?:\s|$)/.test(text)
  if (word === 'uniq') return words.slice(1).filter(arg => !arg.startsWith('-')).length <= 1
  return READ_ONLY.has(word)
}

// 따옴표 안을 자리표시로 바꾼다 — 단계 나누기·리다이렉트 판정용(경로 언급 판정은 원문으로 한다).
const maskQuotes = text => text.replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, 'Q')
const STAGE_SPLIT = /\n|;|&&|\|\||\||(?<![>&])&(?![>&\d])/

// `product`를 경로로 가리키는가 — `product/…`(따옴표 안·중간 경로 포함), 따옴표로 감싼 낱말 `"product"`, 따옴표 밖의 낱말
// `product`·`./product`·`../product`. 대소문자는 가리지 않는다(macOS·Windows 파일시스템). 따옴표 안 문장 속 낱말은 경로로 보지 않는다.
const mentionsPath = (command, name, root) => {
  const text = String(command)
  if (text.toLowerCase().includes(`${root}/${name}`.toLowerCase())) return true
  const word = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  if (new RegExp(`(?:^|[\\s'"=:(/])${word}/`, 'i').test(text)) return true
  if (new RegExp(`(['"])${word}/?\\1`, 'i').test(text)) return true
  return new RegExp(`(?:^|[\\s=:(/])${word}(?=[\\s;|&)]|$)`, 'i').test(maskQuotes(text))
}

const shellMayWrite = (command, {root, insideProduct}) => {
  const text = String(command)
  const touches = insideProduct || mentionsPath(text, PRODUCT_DIR, root) || mentionsPath(text, PLANNER_MARKER, root)
  if (!touches) return false
  if (isPlannerScriptInvocation(text)) return false
  const masked = maskQuotes(text)
  if (/<<-?\s*\w+/.test(masked) || /<<-?\s*Q/.test(masked)) return true
  for (const match of masked.matchAll(/(?:\d|&)?>{1,2}[|&]?\s*([^\s;|&<>]+)/g)) {
    const target = match[1]
    if (target !== '/dev/null' && !/^&?\d$/.test(target)) return true
  }
  if (/`|\$\(/.test(masked)) return true
  // sed의 w 명령·플래그는 따옴표 안에서 파일을 쓴다(`sed -n 'w product/x'`, `s/a/b/w x`).
  if (/(?:^|[\s;|&])sed\s/.test(masked) && /(?:^|[\s;'"{}/])[wW]\s+\S/.test(text)) return true
  return masked.split(STAGE_SPLIT).some(stage => !readOnlyStage(stage))
}

// 실재하는 가장 깊은 조상의 실제 경로 + 나머지 — 심링크로 들어가거나 루트가 심링크여도 같은 자리를 비교한다.
const realish = path => {
  let current = resolve(path)
  const rest = []
  while (!existsSync(current) && dirname(current) !== current) { rest.unshift(current.slice(dirname(current).length + 1)); current = dirname(current) }
  try { return join(realpathSync(current), ...rest) } catch { return resolve(path) }
}
const within = (base, target) => {
  const rel = relative(base.toLowerCase(), target.toLowerCase()).split(sep).join('/')
  return rel === '' || (!rel.startsWith('..') && !rel.startsWith('/'))
}

const REASON = `기획 저장소의 ${PRODUCT_DIR}/는 제품의 읽기 전용 복사본이고 ${PLANNER_MARKER}는 기획 저장소 표지입니다 — 고치지 않습니다. 코드를 읽을 때는 Read·Grep 도구나 cat·grep·rg처럼 쓰지 않는 명령을 쓰고, 최신화는 planner-setup sync로 합니다.`

const deny = async (input, subject, code) => {
  process.stderr.write(`${subject}: ${REASON}\n`)
  try {
    const {recordHookDenial} = await import('./hook-denial-log-lib.mjs')
    recordHookDenial(input, {hook: 'enforce-planner-readonly', code})
  } catch { /* 기록 실패로 막는 결정을 흔들지 않는다 */ }
  process.exit(2)
}

let input = null
try {
  input = await readInput()
} catch (error) {
  // 표지가 있는 세션에서 입력을 못 읽으면 막는다 — 표지 판정 전 실패는 관여 대상인지 모르므로 통과다.
  const fallbackRoot = resolve(process.env.CLAUDE_PROJECT_DIR ?? '.')
  if (readPlannerSource(fallbackRoot)) await deny(null, `훅 입력 오류(${error instanceof Error ? error.message : String(error)})`, 'INPUT_ERROR')
  process.exit(0)
}

const root = resolve(process.env.CLAUDE_PROJECT_DIR ?? input?.cwd ?? '.')
if (!readPlannerSource(root)) process.exit(0)
const realRoot = realish(root)
const productReal = join(realRoot, PRODUCT_DIR)
if (['Write', 'Edit'].includes(input.tool_name)) {
  const filePath = input.tool_input?.file_path
  if (typeof filePath === 'string') {
    const target = realish(resolve(root, filePath))
    if (within(productReal, target)) await deny(input, `${input.tool_name} ${filePath}`, 'PRODUCT_WRITE')
    if (target.toLowerCase() === join(realRoot, PLANNER_MARKER).toLowerCase()) await deny(input, `${input.tool_name} ${filePath}`, 'MARKER_WRITE')
  }
} else if (input.tool_name === 'Bash') {
  const command = String(input.tool_input?.command ?? '')
  const insideProduct = typeof input.cwd === 'string' && within(productReal, realish(input.cwd))
  if (shellMayWrite(command, {root, insideProduct})) await deny(input, insideProduct ? `제품 클론 안(${input.cwd})에서 쓸 수 있는 명령` : '제품 클론·표지를 바꿀 수 있는 명령', 'PRODUCT_SHELL_WRITE')
}
process.exit(0)
