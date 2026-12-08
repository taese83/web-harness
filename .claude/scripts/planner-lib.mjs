// planner-lib.mjs — 기획자 모드의 공용 판정: 기획 저장소 표지, 제품 주소, 화면 목록, 화면 문서 검사.
//
// 기획 저장소는 루트의 `source.json`(`kind: "web-harness-plan"`)으로 알아본다 — 훅이 이 표지가 없는 세션에는 관여하지 않게.
// 화면 목록은 모델이 코드를 훑어 정하지 않고 이 라이브러리가 라우트 규약에서 결정적으로 뽑는다 — AI는 설명만 채운다
// (docs/planner-mode-design.md §5). 화면 문서 검사는 **근거 문자열이 있고 그 파일이 있는지**까지만 본다 — 근거가 그 주장을
// 실제로 뒷받침하는지는 모른다(protected-core §4).
import {lstatSync, readFileSync, readdirSync} from 'node:fs'
import {spawnSync} from 'node:child_process'
import {basename, isAbsolute, join, relative, sep} from 'node:path'

export const PLANNER_MARKER = 'source.json'
export const PLANNER_KIND = 'web-harness-plan'
export const PRODUCT_DIR = 'product'
export const DEFAULT_BASE_BRANCH = 'develop'

/** 기획 저장소의 `source.json` — 표지가 아니면 null. */
export const readPlannerSource = root => {
  try {
    const path = join(root, PLANNER_MARKER)
    if (!lstatSync(path).isFile()) return null
    const source = JSON.parse(readFileSync(path, 'utf8'))
    return source?.kind === PLANNER_KIND ? source : null
  } catch {
    return null
  }
}

/** `https://host/owner/repo(.git)`·`git@host:owner/repo(.git)`·`ssh://git@host/owner/repo` → {host, owner, repo}. */
export const parseProductUrl = value => {
  const text = String(value ?? '').trim().replace(/\/+$/, '')
  const patterns = [
    /^https?:\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/([^/]+)\/([^/]+?)(?:\.git)?$/,
    /^ssh:\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/([^/]+)\/([^/]+?)(?:\.git)?$/,
    /^[^@/\s]+@([^:/]+):([^/]+)\/([^/]+?)(?:\.git)?$/,
  ]
  for (const pattern of patterns) {
    const match = text.match(pattern)
    if (match && /^[\w.-]+$/.test(match[2]) && /^[\w.-]+$/.test(match[3])) return {host: match[1], owner: match[2], repo: match[3]}
  }
  return null
}

export const planRepoName = repo => `${repo}-plan`

// ---------------------------------------------------------------- 화면 목록

const PAGE_EXT = /\.(?:tsx|ts|jsx|js|mdx)$/
const SOURCE_EXT = /\.(?:tsx|ts|jsx|js)$/
const SKIP_DIRS = new Set(['node_modules', '.git', '.next', 'dist', 'build', 'out', 'coverage', '.turbo'])
const toPosix = path => path.split(sep).join('/')
const isDir = path => { try { return lstatSync(path).isDirectory() } catch { return false } }
const isFile = path => { try { return lstatSync(path).isFile() } catch { return false } }
const readJson = path => { try { return JSON.parse(readFileSync(path, 'utf8')) } catch { return null } }
const dependencyNames = pkg => new Set(Object.keys({...pkg?.dependencies, ...pkg?.devDependencies, ...pkg?.peerDependencies}))
const firstFile = (dir, base) => ['tsx', 'ts', 'jsx', 'js'].map(ext => join(dir, `${base}.${ext}`)).find(isFile) ?? null

/** 앱이 있는 디렉터리 후보 — 루트, 그리고 모노레포의 `apps/*`. 라우터 의존성이 보이는 곳만. */
const appRoots = productRoot => {
  const candidates = [productRoot]
  const apps = join(productRoot, 'apps')
  if (isDir(apps)) for (const name of readdirSync(apps).sort()) if (isDir(join(apps, name))) candidates.push(join(apps, name))
  return candidates.flatMap(dir => {
    const deps = dependencyNames(readJson(join(dir, 'package.json')))
    const kinds = []
    if (deps.has('next')) kinds.push('next')
    if (deps.has('react-router') || deps.has('react-router-dom')) kinds.push('react-router')
    return kinds.length > 0 ? [{dir, kinds}] : []
  })
}

const nextSegment = name => {
  if (/^\(.*\)$/.test(name)) return ''                                   // (group) — 주소에 안 나온다
  let match = name.match(/^\[\[\.\.\.(.+)\]\]$/)
  if (match) return `*${match[1]}?`
  match = name.match(/^\[\.\.\.(.+)\]$/)
  if (match) return `*${match[1]}`
  match = name.match(/^\[(.+)\]$/)
  return match ? `:${match[1]}` : name
}
const joinRoute = segments => `/${segments.filter(Boolean).join('/')}`

/** Next app router — `page.*`가 있는 디렉터리가 화면이다. 레이아웃 사슬·같은 자리의 loading·error·not-found를 근거로 붙인다. */
const scanNextApp = (appDir, middleware) => {
  const screens = []
  const walk = (dir, segments, layouts) => {
    const layout = firstFile(dir, 'layout')
    const chain = layout ? [...layouts, layout] : layouts
    const page = readdirSync(dir).sort().find(name => /^page\.(?:tsx|ts|jsx|js|mdx)$/.test(name))
    if (page) {
      const extras = ['loading', 'error', 'not-found'].map(base => firstFile(dir, base)).filter(Boolean)
      screens.push({route: joinRoute(segments), files: [join(dir, page), ...chain, ...extras, ...(middleware ? [middleware] : [])]})
    }
    for (const name of readdirSync(dir).sort()) {
      const child = join(dir, name)
      if (!isDir(child) || SKIP_DIRS.has(name)) continue
      if (name.startsWith('_') || name.startsWith('@') || /^\(\.+\)/.test(name)) continue  // 비공개·병렬 슬롯·가로채기
      walk(child, [...segments, nextSegment(name)], chain)
    }
  }
  walk(appDir, [], [])
  return screens
}

/** Next pages router — `pages/` 아래 파일 하나가 화면이다(`_app`·`_document`·`_error`·`api/` 제외). */
const scanNextPages = (pagesDir, middleware) => {
  const screens = []
  const app = firstFile(pagesDir, '_app')
  const walk = (dir, segments) => {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name)
      if (isDir(path)) {
        if (SKIP_DIRS.has(name) || (segments.length === 0 && name === 'api') || name.startsWith('_')) continue
        walk(path, [...segments, nextSegment(name)])
        continue
      }
      if (!PAGE_EXT.test(name) || name.startsWith('_')) continue
      const base = name.replace(PAGE_EXT, '')
      const route = joinRoute(base === 'index' ? segments : [...segments, nextSegment(base)])
      screens.push({route, files: [path, ...(app ? [app] : []), ...(middleware ? [middleware] : [])]})
    }
  }
  walk(pagesDir, [])
  return screens
}

const sourceFiles = dir => {
  const files = []
  const walk = current => {
    for (const name of readdirSync(current).sort()) {
      const path = join(current, name)
      if (isDir(path)) { if (!SKIP_DIRS.has(name)) walk(path) } else if (SOURCE_EXT.test(name) && !/\.(?:test|spec|stories)\./.test(name)) files.push(path)
    }
  }
  if (isDir(dir)) walk(dir)
  return files
}

/**
 * React Router — 라우트 객체의 `path: '…'`와 `<Route path="…">`를 문자열로 찾는다. 중첩 라우트의 상대 경로는 부모를
 * 모르므로 주소를 확정하지 않고 `unresolved`로 표시한다(화면 문서에서 「확인 필요」가 된다). 정규식이라 변수로 만든 경로는 놓친다.
 */
const scanReactRouter = appDir => {
  const screens = []
  const pattern = /(?:<Route\b[^>]*?\bpath\s*=\s*\{?\s*|\bpath\s*:\s*)(['"`])([^'"`$]*)\1/g
  for (const file of sourceFiles(join(appDir, 'src'))) {
    const text = readFileSync(file, 'utf8')
    if (!/react-router/.test(text)) continue
    for (const match of text.matchAll(pattern)) {
      const path = match[2]
      if (path === '*' || path === '') continue
      screens.push({route: path.startsWith('/') ? path : `…/${path}`, files: [file], unresolved: !path.startsWith('/')})
    }
  }
  return screens
}

/** 경로 → 폴더 이름. `/`는 `root`, `/orders/:id`는 `orders-id`, `web:/login`은 `web-login`. 겹치면 `-2`·`-3`. */
export const screenKey = route => {
  const key = String(route).replace(/^…\//, '').replace(/^\/+/, '').replace(/[:*?]/g, '').replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '').toLowerCase()
  return key || 'root'
}

/**
 * 제품 저장소에서 화면 목록을 뽑는다. 각 화면: {route, key, router, files(제품 루트 기준 상대 경로), unresolved?}.
 * 라우터를 하나도 알아보지 못하면 screens는 비고 `routers`도 빈다 — 통과가 아니라 미적용이다.
 */
export const scanScreens = productRoot => {
  const screens = []
  const routers = []
  const apps = appRoots(productRoot)
  for (const {dir, kinds} of apps) {
    const app = apps.length > 1 ? (dir === productRoot ? 'root' : basename(dir)) : null
    const at = screen => ({...screen, app})
    if (kinds.includes('next')) {
      const middleware = firstFile(dir, 'middleware') ?? firstFile(join(dir, 'src'), 'middleware')
      for (const appDir of [join(dir, 'app'), join(dir, 'src', 'app')].filter(isDir)) {
        routers.push({router: 'next-app', dir: toPosix(relative(productRoot, appDir)) || '.'})
        screens.push(...scanNextApp(appDir, middleware).map(screen => at({...screen, router: 'next-app'})))
      }
      for (const pagesDir of [join(dir, 'pages'), join(dir, 'src', 'pages')].filter(isDir)) {
        routers.push({router: 'next-pages', dir: toPosix(relative(productRoot, pagesDir)) || '.'})
        screens.push(...scanNextPages(pagesDir, middleware).map(screen => at({...screen, router: 'next-pages'})))
      }
    }
    if (kinds.includes('react-router')) {
      routers.push({router: 'react-router', dir: toPosix(relative(productRoot, dir)) || '.'})
      screens.push(...scanReactRouter(dir).map(screen => at({...screen, router: 'react-router'})))
    }
  }
  const seenRoutes = new Map()
  const usedKeys = new Set()
  const result = []
  for (const screen of screens) {
    const files = [...new Set(screen.files.map(file => toPosix(relative(productRoot, file))))]
    // 앱이 여럿이면 경로 앞에 앱 이름을 붙인다(두 앱의 `/login`은 다른 화면이다). 미확정 상대 경로는 파일이 다르면 합치지 않는다.
    const route = screen.app ? `${screen.app}:${screen.route}` : screen.route
    const identity = screen.unresolved ? `${route}\u0000${files[0]}` : route
    const existing = seenRoutes.get(identity)
    if (existing) { existing.files = [...new Set([...existing.files, ...files])]; continue }
    let key = screenKey(route.replace(':/', '/'))
    for (let n = 2; usedKeys.has(key); n += 1) key = `${screenKey(route.replace(':/', '/'))}-${n}`
    usedKeys.add(key)
    const entry = {route, key, router: screen.router, files, ...(screen.unresolved ? {unresolved: true} : {})}
    seenRoutes.set(identity, entry)
    result.push(entry)
  }
  result.sort((a, b) => a.route.localeCompare(b.route))
  return {routers, screens: result}
}

// ---------------------------------------------------------------- 지도 문서

const MAP_HEADER = '| 화면 | 묶음 | 경로 | 상태 |'

/** `current/map.md`의 표 → 경로별 {name, group, status}. 기획자가 고친 이름·묶음을 다시 만들 때 지킨다. */
export const parseMap = text => {
  const rows = new Map()
  for (const line of String(text ?? '').split('\n')) {
    if (!line.startsWith('|') || line.startsWith(MAP_HEADER) || /^\|\s*-/.test(line)) continue
    const cells = line.slice(1, line.endsWith('|') ? -1 : undefined).split('|').map(cell => cell.trim())
    if (cells.length < 4) continue
    const route = cells[2].replace(/^`|`$/g, '')
    if (/^(?:\/|…\/|[\w.-]+:(?:\/|…\/))/.test(route)) rows.set(route, {name: cells[0], group: cells[1], status: cells[3]})
  }
  return rows
}

export const renderMap = (base, rows, baseBranch = DEFAULT_BASE_BRANCH) => [
  '# 화면 지도',
  '',
  `기준: ${baseBranch}@${base} — 이름과 묶음은 고쳐도 됩니다. 다시 만들어도 유지됩니다.`,
  '',
  MAP_HEADER,
  '|---|---|---|---|',
  ...rows.map(row => `| ${row.name} | ${row.group} | \`${row.route}\` | ${row.status} |`),
  '',
].join('\n')

/** 화면 문서 frontmatter — `files`는 한 줄 배열(`[a, b]`)만 읽는다. */
export const parseFrontmatter = text => {
  const match = String(text).match(/^---\n([\s\S]*?)\n---\n?/)
  if (!match) return null
  const fields = {}
  for (const line of match[1].split('\n')) {
    const field = line.match(/^([A-Za-z]+):\s*(.*?)\s*(?:#.*)?$/)
    if (!field) continue
    const value = field[2]
    fields[field[1]] = /^\[.*\]$/.test(value) ? value.slice(1, -1).split(',').map(item => item.trim()).filter(Boolean) : value
  }
  return {fields, body: String(text).slice(match[0].length)}
}

export const SCREEN_SECTIONS = {
  '이 화면은': ['누가 들어오나', '어디서 들어오나', '3초 안에 보이는 것'],
  '조건별로 보이는 것': ['아무것도 없을 때', '잘못됐을 때', '권한이 없는 사람에게', '불러오는 중'],
  '기능': [],
  '이동': [],
  '확인 필요': [],
}

export const renderScreenSkeleton = ({route, files, base, name = '', unresolved = false}) => [
  '---',
  `route: ${route}`,
  `files: [${files.join(', ')}]`,
  `base: ${base}`,
  'render: pending',
  ...(unresolved ? ['unresolved: true'] : []),
  '---',
  `# ${name}`,
  '',
  '## 이 화면은',
  ...SCREEN_SECTIONS['이 화면은'].map(item => `- ${item}:`),
  '',
  '## 조건별로 보이는 것',
  ...SCREEN_SECTIONS['조건별로 보이는 것'].map(item => `- ${item}:`),
  '',
  '## 기능',
  '| 기능 | 어떻게 동작하나 | 근거 |',
  '|---|---|---|',
  '',
  '## 이동',
  '',
  '## 확인 필요',
  ...(unresolved ? [`- 이 화면의 전체 주소: 중첩 라우트의 상대 경로(\`${route}\`)라 부모 경로를 코드에서 정하지 못했다 (근거: ${files[0]})`] : []),
  '',
].join('\n')

const sectionsOf = body => {
  const sections = new Map()
  let current = null
  for (const line of body.split('\n')) {
    const heading = line.match(/^##\s+(.+?)\s*$/)
    if (heading) { current = heading[1]; sections.set(current, []); continue }
    if (current) sections.get(current).push(line)
  }
  return sections
}

const lineCount = path => readFileSync(path, 'utf8').split('\n').length

/** 화면 문서의 기계 칸만 바꾼다(본문은 그대로). */
export const restampScreenDoc = (text, {files, base}) => {
  const parsed = parseFrontmatter(text)
  if (!parsed) return null
  const lines = String(text).match(/^---\n([\s\S]*?)\n---\n?/)[1].split('\n').map(line => {
    if (/^files:/.test(line)) return `files: [${files.join(', ')}]`
    if (/^base:/.test(line)) return `base: ${base}`
    return line
  })
  return `---\n${lines.join('\n')}\n---\n${parsed.body}`
}

/**
 * 제품 클론에서 바뀐 것 — 커밋되지 않은 변경·새 파일, 그리고 원격 어느 브랜치에도 없는 HEAD(클론 안에서 만든 커밋).
 * 읽기 전용이어야 하므로 비어 있어야 한다. git이 무시하는 파일은 세지 않는다(protected-core §4).
 */
export const productChanges = productRoot => {
  const result = spawnSync('git', ['status', '--porcelain'], {cwd: productRoot, encoding: 'utf8'})
  if (result.status !== 0) return ['(git status 실패)']
  const changes = result.stdout.split('\n').filter(Boolean)
  const remote = spawnSync('git', ['branch', '-r', '--contains', 'HEAD'], {cwd: productRoot, encoding: 'utf8'})
  if (remote.status !== 0 || !remote.stdout.trim()) changes.push('(HEAD가 원격 브랜치에 없음 — 클론 안에서 만든 커밋)')
  return changes
}

/** 화면 문서의 base 이후 develop에서 내용이 바뀐 근거 파일 — base를 모르면 null(낡음으로 본다). */
export const changedSince = (productRoot, base, files) => {
  if (!/^[0-9a-f]{7,40}$/.test(String(base))) return null
  const result = spawnSync('git', ['diff', '--name-only', base, 'HEAD', '--', ...files], {cwd: productRoot, encoding: 'utf8'})
  if (result.status !== 0) return null
  return result.stdout.split('\n').filter(Boolean)
}

/** `근거: a/b.tsx:12, c.ts:3-9` 또는 표의 근거 칸에서 파일 참조를 뽑는다. */
const evidenceRefs = text => [...String(text).matchAll(/((?:~|\.{1,2})?[\w@.()[\]\-/]*[\w)\]]\.[A-Za-z]{1,5})(?::(\d+)(?:-(\d+))?)?/g)]
  .map(match => ({path: match[1], start: match[2] ? Number(match[2]) : null, end: match[3] ? Number(match[3]) : null}))

const UNSURE = /확인 필요/

/**
 * 한 줄의 근거 판정 — `확인 필요`가 있거나, 제품 루트 기준으로 실재하는 파일(줄 번호가 있으면 그 범위 안)을 하나 이상 가리켜야 한다.
 * 가리킨 파일이 없거나 줄이 넘치면 근거가 아니라 오류다(지어낸 근거).
 */
const judgeEvidence = (productRoot, text) => {
  if (UNSURE.test(text)) return null
  // 슬래시가 없는 이름(`middleware.ts`)은 제품 루트에 실재할 때만 근거로 센다 — 문장 속 「e.g.」 같은 것을 근거로 읽지 않게.
  const refs = evidenceRefs(text).filter(ref => ref.path.includes('/') || isFile(join(productRoot, ref.path)))
  if (refs.length === 0) return 'NO_EVIDENCE'
  for (const ref of refs) {
    if (isAbsolute(ref.path) || ref.path.startsWith('~') || ref.path.split('/').includes('..')) return `BAD_EVIDENCE:${ref.path}(제품 밖)`
    const path = join(productRoot, ref.path)
    if (!isFile(path)) return `BAD_EVIDENCE:${ref.path}`
    const total = ref.start === null ? 0 : lineCount(path)
    for (const line of [ref.start, ref.end]) if (line !== null && (line < 1 || line > total)) return `BAD_EVIDENCE:${ref.path}:${line}`
    if (ref.end !== null && ref.end < ref.start) return `BAD_EVIDENCE:${ref.path}:${ref.start}-${ref.end}`
  }
  return null
}

/**
 * 화면 문서 하나를 검사한다 → 위반 목록 [{code, detail}]. 빈 목록이면 통과.
 * - 기계 칸(route·files·base·render)과 제목(지도의 이름과 같아야 한다)
 * - 다섯 절과 정해진 항목, 빈 항목
 * - 「이 화면은」·「조건별로」·「이동」의 모든 항목, 「기능」 표의 모든 행에 근거 또는 「확인 필요」
 */
export const checkScreenDoc = ({text, productRoot, expectedName = null}) => {
  const issues = []
  const add = (code, detail) => issues.push({code, detail})
  const parsed = parseFrontmatter(text)
  if (!parsed) return [{code: 'MISSING_FRONTMATTER', detail: '맨 위의 --- 칸이 없다'}]
  const {fields, body} = parsed
  for (const field of ['route', 'files', 'base', 'render']) if (!fields[field] || (Array.isArray(fields[field]) && fields[field].length === 0)) add('MISSING_FIELD', field)
  for (const file of Array.isArray(fields.files) ? fields.files : []) if (!isFile(join(productRoot, file))) add('MISSING_FILE', file)
  if (fields.render && !/^(?:pending|ok|failed\(.+\))$/.test(fields.render)) add('BAD_RENDER', fields.render)
  const title = body.match(/^#(?!#)[ \t]*(.*?)[ \t]*$/m)?.[1] ?? ''
  if (!title) add('MISSING_TITLE', '화면 이름(# 제목)이 비었다')
  else if (expectedName && title !== expectedName) add('TITLE_MISMATCH', `지도 「${expectedName}」 ≠ 제목 「${title}」`)
  const sections = sectionsOf(body)
  // 정해진 절 밖의 글은 판정할 수 없다 — 제목 앞뒤 서술, 다른 이름의 절.
  const preamble = body.split(/^##\s/m)[0].split('\n').filter(line => line.trim() && !/^#(?!#)/.test(line))
  for (const line of preamble) add('UNCHECKED_TEXT', `제목 아래 › ${line.trim().slice(0, 40)}`)
  for (const section of sections.keys()) if (!(section in SCREEN_SECTIONS)) add('UNKNOWN_SECTION', section)
  for (const [section, items] of Object.entries(SCREEN_SECTIONS)) {
    const lines = sections.get(section)
    if (!lines) { add('MISSING_SECTION', section); continue }
    for (const item of items) {
      const line = lines.find(candidate => candidate.startsWith(`- ${item}:`))
      if (!line) add('MISSING_ITEM', `${section} › ${item}`)
      else if (!line.slice(`- ${item}:`.length).trim()) add('EMPTY_ITEM', `${section} › ${item}`)
    }
    if (section === '확인 필요') continue
    const report = (verdict, label) => add(verdict.split(':')[0], `${section} › ${label}${verdict.includes(':') ? ` (${verdict.slice(verdict.indexOf(':') + 1)})` : ''}`)
    const isTableLine = line => section === '기능' && /^\s*\|/.test(line)
    const rows = section === '기능' ? lines.filter(line => isTableLine(line) && !/^\|\s*기능\s*\|/.test(line) && !/^\|\s*:?-/.test(line)) : []
    for (const row of rows) {
      const cells = row.trim().slice(1, row.trim().endsWith('|') ? -1 : undefined).split('|').map(cell => cell.trim())
      const verdict = judgeEvidence(productRoot, cells.at(-1) ?? '')
      if (verdict) report(verdict, cells[0])
    }
    // 들여쓴 하위 항목도 항목이다. 표·항목이 아닌 서술 줄은 근거를 판정할 수 없어 위반이다.
    const bullets = lines.filter(line => /^\s*[-*] /.test(line))
    for (const line of bullets) {
      const content = line.replace(/^\s*[-*] /, '')
      const label = content.split(':')[0]
      if (items.includes(label) && !content.slice(content.indexOf(':') + 1).trim()) continue  // 빈 항목은 위에서 셌다
      const verdict = judgeEvidence(productRoot, content)
      if (verdict) report(verdict, label.slice(0, 40))
    }
    for (const line of lines.filter(line => line.trim() && !/^\s*[-*] /.test(line) && !isTableLine(line))) add('UNCHECKED_TEXT', `${section} › ${line.trim().slice(0, 40)}`)
    // 「기능」·「이동」이 비어 있으면 「없다」인지 「안 봤다」인지 모른다 — 해당 없음·확인 필요라도 한 줄을 요구한다.
    if (['기능', '이동'].includes(section) && rows.length === 0 && bullets.length === 0) add('EMPTY_SECTION', section)
  }
  return issues
}

export const isPlannerScriptInvocation = command => /^\s*(?:node\s+(?:"[^"]*|\S*)planner-(?:setup|map)\.mjs"?|(?:\S*\/)?web-harness-script\s+planner-(?:setup|map))(?:\s+[^;&|<>`$()\n]*)?$/.test(String(command))
