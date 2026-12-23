// interaction-check-lib.mjs — 조작 방식이 바뀐 변경을 찾고(감지), 실제 화면에서 확인했는지를 PR 단위로 대조한다.
//
// 왜: 커밋 전 리뷰는 코드만 읽는다 — 키보드로 닿는가·포커스가 보이는가·닫으면 돌아오는가는 화면에서만 알 수 있다. 확인하지 않은 채
// 넘어가면 아무도 그 사실을 모르므로, 확인하지 못한 것은 PR 본문에 「사람이 확인할 항목」으로 남긴다. **막지 않는다.**
// 감지는 바뀐 줄의 패턴이다(프록시 — protected-core §4). 확인 기록은 메인의 자기보고이고, 확인한 파일 내용(blob)에 결박된다 —
// 확인 뒤 그 파일이 바뀌면 다시 확인해야 한다.
import {execFileSync} from 'node:child_process'
import {appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'

export const INTERACTION_RECORD_RELATIVE = '_workspace/04_qa/review-packet/interaction-checks.jsonl'
export const CHECK_METHODS = Object.freeze(['e2e', 'browser', 'none'])
const MARKUP = /\.(?:tsx|jsx|vue|svelte|astro|html)$/i
const STYLE = /\.(?:css|scss|less)$/i
const SCRIPT = /\.[cm]?[jt]s$/i
const NOT_PRODUCT = /(?:\.(?:test|spec|stories)\.[^/]+|\.d\.ts)$|(?:^|\/)(?:e2e|__tests__|__mocks__)\/|^(?:_workspace|docs)\//i
const COMMENT_OR_IMPORT = /^[+-]\s*(?:import\b|\/\/|\/?\*|<!--)/

// 어휘는 HTML 요소·이벤트와 흔한 부품 이름이다 — JSX·Vue(`@click`)·Svelte(`on:click`·`onclick`)·Angular(`(click)`)·웹 컴포넌트(`x-button`).
// `WindowFocus`는 창 포커스 때 다시 조회하는 옵션 이름이라 뺀다(요소 포커스가 아니다).
const CONTROL = /<(?:button|a|input|select|textarea|dialog|details|summary)\b|<[A-Z][\w.]*(?:Button|Link|Input|Select|Checkbox|Radio|Switch|Slider|Tabs?|Menu|Dialog|Modal|Popup|Popover|Sheet|Drawer|Combobox)\b|<[a-z][a-z0-9]*-(?:[a-z0-9-]*-)?(?:button|link|input|select|checkbox|radio|switch|slider|tabs?|menu|dialog|modal|popup|popover|sheet|drawer)\b|(?:\bon[Cc]lick|\bonPress|\bonPointerDown|\bon:click|@click|\(click\))\s*=/
const FOCUS = /\bon(?:Key(?:Down|Up|Press)|Focus|Blur)\b|['"]key(?:down|up|press)['"]|\.(?:focus|blur)\(|\btab[Ii]ndex\b|\bauto[Ff]ocus\b|(?<!Window)Focus\b|\binert\b/
const FOCUS_STYLE = /:focus(?:-visible|-within)?\b|\boutline(?:-[a-z]+)?\s*:/
const SEMANTICS = /\baria-[a-z]+\b|\brole\s*=/

/** @param {string} patch git diff @returns {{path: string, kinds: string[]}[]} 조작이 바뀐 제품 파일. */
export function detectInteractionChanges(patch) {
  const found = new Map()
  let path = null
  let inHunk = false
  for (const line of String(patch ?? '').split('\n')) {
    if (line.startsWith('diff --git ')) { path = null; inHunk = false; continue }
    if (line.startsWith('@@')) { inHunk = true; continue }
    const header = inHunk ? null : /^(?:\+\+\+ b|--- a)\/(.+?)\t?$/.exec(line)
    if (header) { path = header[1]; continue }
    if (!inHunk || !path || !/^[+-]/.test(line) || NOT_PRODUCT.test(path) || COMMENT_OR_IMPORT.test(line)) continue
    const markup = MARKUP.test(path)
    const kinds = [
      markup && line.startsWith('+') && CONTROL.test(line) && 'control',
      (markup || SCRIPT.test(path)) && FOCUS.test(line) && 'focus',
      (markup || STYLE.test(path)) && FOCUS_STYLE.test(line) && 'focus',
      markup && SEMANTICS.test(line) && 'semantics',
    ].filter(Boolean)
    for (const kind of kinds) found.set(path, (found.get(path) ?? new Set()).add(kind))
  }
  return [...found].map(([file, kinds]) => ({path: file, kinds: [...kinds].sort()})).sort((left, right) => left.path.localeCompare(right.path))
}

const gitIn = root => args => execFileSync('git', ['-C', root, '-c', 'core.quotePath=false', ...args], {encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 32 * 1024 * 1024})
/** base 이후 커밋된 변경에서 조작이 바뀐 파일과 HEAD 내용(blob, 지운 파일은 null). 못 읽으면 reason. */
export function changedInteractions(root, base) {
  if (!base) return {reason: '기대 base를 모른다'}
  const git = gitIn(root)
  const ref = [`origin/${base}`, base].find(candidate => { try { git(['rev-parse', '--verify', '--quiet', candidate]); return true } catch { return false } })
  if (!ref) return {reason: `base ${base}를 찾지 못했다`}
  try {
    const files = detectInteractionChanges(git(['diff', '-U0', '--no-renames', '--no-ext-diff', '--no-color', '--src-prefix=a/', '--dst-prefix=b/', `${ref}...HEAD`])).map(item => {
      let blob = null
      try { blob = git(['rev-parse', '--verify', '--quiet', `HEAD:${item.path}`]).trim() } catch { /* 지운 파일 */ }
      return {...item, blob}
    })
    return {files}
  } catch { return {reason: 'git diff를 읽지 못했다'} }
}

/** 확인 기록 한 줄을 남긴다. 커밋되지 않게 묶음 폴더의 git 제외를 보장한다. */
export function appendInteractionCheck(root, record) {
  const directory = join(root, '_workspace/04_qa/review-packet')
  mkdirSync(directory, {recursive: true})
  if (!existsSync(join(directory, '.gitignore'))) writeFileSync(join(directory, '.gitignore'), '*\n')
  appendFileSync(join(root, INTERACTION_RECORD_RELATIVE), `${JSON.stringify(record)}\n`)
}
const list = value => (Array.isArray(value) ? value : [])
const readRecords = root => {
  try {
    return readFileSync(join(root, INTERACTION_RECORD_RELATIVE), 'utf8').split('\n').filter(Boolean)
      .map(line => { try { return JSON.parse(line) } catch { return null } }).filter(record => record && typeof record === 'object')
  } catch { return [] }
}

/**
 * 조작이 바뀐 파일마다 **지금 내용 그대로** 확인한 기록이 있는가. 한 파일에 기록이 여럿이면 마지막 것이다.
 * 기록은 통째로만 유효하다 — 어느 항목이 어느 파일 것인지 모르므로, 덮은 파일 하나라도 달라졌으면 그 기록의 확인을 쓰지 않는다.
 * @returns {{checked: false, reason: string, guidance: string} | {checked: true, needed: false} | {checked: true, needed: true, state: 'verified'|'partial'|'failed'|'missing',
 *   files: object[], uncovered: string[], verified: {method: string, items: string[]}[], unverified: string[], failed: string[], guidance?: string}}
 */
export function interactionCheck(root, {base = null} = {}) {
  const {files, reason} = changedInteractions(root, base)
  if (!files) return {checked: false, reason, guidance: `조작 변경 여부를 판정하지 못했다(${reason}) — base를 fetch하고 다시 보거나, 화면을 바꿨으면 사람이 확인할 항목으로 적는다`}
  if (files.length === 0) return {checked: true, needed: false}
  const current = new Map(files.map(file => [file.path, file.blob]))
  const records = readRecords(root).filter(record => {
    const entries = Object.entries(record.files ?? {})
    return CHECK_METHODS.includes(record.method) && entries.length > 0 && entries.every(([path, blob]) => current.has(path) && current.get(path) === (blob ?? null))
      && [record.verified, record.unverified, record.failed].some(items => list(items).length > 0)
  })
  const uncovered = []
  const used = new Set()
  for (const file of files) {
    const record = records.findLast(item => Object.hasOwn(item.files, file.path))
    if (record) used.add(record)
    else uncovered.push(file.path)
  }
  const verified = [...used].filter(record => ['e2e', 'browser'].includes(record.method) && list(record.verified).length > 0)
    .map(record => ({method: record.method, items: list(record.verified)}))
  const unverified = [...new Set([...used].flatMap(record => list(record.unverified)))]
  const failed = [...new Set([...used].flatMap(record => list(record.failed)))]
  const state = failed.length > 0 ? 'failed' : used.size === 0 ? 'missing' : uncovered.length > 0 || unverified.length > 0 ? 'partial' : 'verified'
  return {checked: true, needed: true, state, files, uncovered, verified, unverified, failed,
    ...(state === 'failed' ? {guidance: `화면 확인에서 실패한 항목이 있다(${failed.join(' · ')}) — developer 수정 스폰으로 고치고 다시 확인한다`}
      : uncovered.length > 0 ? {guidance: `조작이 바뀐 파일 ${uncovered.length}개를 지금 내용으로 확인한 기록이 없다 — PR 전에 바뀐 화면만 확인하고 record-interaction-check로 남긴다(qa-evidence-contract.md 「조작 변경 확인」)`} : {})}
}

const SHOWN = 8
// 본문에서 사람을 부르거나(`@이름`) 줄을 나누지 못하게 한다. 경로는 코드로 감싼다(`app/@modal/…`).
const oneLine = value => String(value).replace(/\s+/g, ' ').trim().slice(0, 200).replace(/(^|[^\w`])@(?=\w)/g, '$1@\u200b')
const code = path => `\`${String(path).replace(/[`\r\n]/g, '')}\``
/** PR 본문 문단 — 확인한 것은 방법과 함께, 확인하지 못한 것은 사람이 볼 목록으로. 조작 변경이 없으면 빈 배열이다. */
export function renderInteractionCheck(check, {lang = 'ko'} = {}) {
  const en = lang === 'en'
  if (!check?.checked) return check ? [en ? '- Interaction check: could not tell whether interactions changed' : '- 조작 확인: 조작이 바뀌었는지 판정하지 못했다'] : []
  if (!check.needed) return []
  const method = {e2e: en ? 'e2e tests' : 'e2e 테스트', browser: en ? 'operated in a browser by the author' : '작성자가 브라우저에서 직접 조작'}
  const human = [
    ...check.failed.map(item => `${en ? 'FAILED' : '실패'}: ${oneLine(item)}`),
    ...check.unverified.map(oneLine),
    ...(check.uncovered.length ? [`${en ? 'Keyboard and focus behaviour not checked' : '키보드·포커스 동작을 확인하지 않았다'}: ${check.uncovered.slice(0, SHOWN).map(code).join(', ')}${check.uncovered.length > SHOWN ? (en ? ` and ${check.uncovered.length - SHOWN} more` : ` 외 ${check.uncovered.length - SHOWN}개`) : ''}`] : []),
  ]
  return [
    ...check.verified.map(item => `- ${en ? 'Interaction checked' : '조작 확인'}(${method[item.method]}): ${item.items.map(oneLine).join(' · ')}`),
    ...(human.length ? [en ? '- For a person to check:' : '- 사람이 확인할 항목:', ...human.map(item => `  - [ ] ${item}`)] : []),
  ]
}
