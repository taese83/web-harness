#!/usr/bin/env node
// planner-map.mjs — 현재 제품 지도(`current/`)의 뼈대를 코드에서 만들고, 화면 문서를 검사한다.
//
// 뼈대는 코드가, 설명은 AI가(docs/planner-mode-design.md §5): 이 스크립트가 라우트 규약에서 화면 목록·근거 파일을 뽑아
// `current/map.md`와 `current/screens/<키>/screen.md` 골격을 만든다. 화면 문서의 내용은 스킬의 지시로 모델이 채우고,
// `check`가 모든 항목에 실재하는 코드 근거나 「확인 필요」가 붙었는지 본다.
//
//   scan      화면 목록만 보인다(쓰지 않는다)
//   scaffold  BASE·map.md를 갱신하고 없는 화면 문서의 골격만 만든다 — 있는 화면 문서의 본문은 건드리지 않는다.
//             map.md의 이름·묶음은 기획자의 것이라 지킨다. 상태: 작성 필요 · 작성됨(검사 통과) · 낡음(문서의 base 이후
//             기준 브랜치에서 근거 파일 내용이 바뀌었거나 근거 파일 목록·경로가 달라짐) · 코드에서 사라짐(지우지 않고 표시만).
//   restamp   낡은 화면 문서를 다시 쓴 뒤, 기계 칸(files·base)을 지금 코드 기준으로 고친다 — 본문은 그대로다.
//             본문을 정말 고쳤는지는 보지 않는다(자기 신고 — protected-core §4).
//   check     지도의 화면마다 문서를 검사한다 — 낡음·기계 칸·제목(지도의 이름)·다섯 절·항목·근거. **근거 문자열이 제품 안의
//             실재 파일·줄을 가리키는지까지만** 본다 — 그 코드가 주장을 뒷받침하는지는 모른다(protected-core §4).
// 제품 클론(product/)이 바뀌어 있으면 아무것도 하지 않는다 — 읽기 전용이어야 지도가 기준 브랜치와 맞다.
//
// 사용법:
//   node .claude/scripts/planner-map.mjs scan     [--project-root <dir>] [--json]
//   node .claude/scripts/planner-map.mjs scaffold [--project-root <dir>] [--json]
//   node .claude/scripts/planner-map.mjs restamp  --screen <키> [--project-root <dir>] [--json]
//   node .claude/scripts/planner-map.mjs check    [--project-root <dir>] [--screen <키>] [--json]
// 종료 코드: 0 = 완료·통과, 1 = 위반·작성 필요·화면 없음·준비 안 됨, 2 = 사용법 오류.
import {spawnSync} from 'node:child_process'
import {existsSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs'
import {join, resolve} from 'node:path'
import {answerHelp} from './cli-help-lib.mjs'
import {
  DEFAULT_BASE_BRANCH, PRODUCT_DIR, SCREEN_SECTIONS, changedSince, checkScreenDoc, parseFrontmatter, parseMap, productChanges, readPlannerSource,
  renderMap, renderScreenSkeleton, restampScreenDoc, scanScreens,
} from './planner-lib.mjs'

answerHelp(import.meta.url)

const argv = process.argv.slice(2)
const command = argv[0]
const option = name => { const at = argv.indexOf(name); return at === -1 ? null : argv[at + 1] ?? null }
const json = argv.includes('--json')
const root = resolve(option('--project-root') ?? '.')
const productRoot = join(root, PRODUCT_DIR)
const currentDir = join(root, 'current')
const mapPath = join(currentDir, 'map.md')
const docPathOf = key => join(currentDir, 'screens', key, 'screen.md')

const finish = (code, result, lines) => {
  process.stdout.write(json ? `${JSON.stringify(result, null, 2)}\n` : `${lines.join('\n')}\n`)
  process.exit(code)
}
const usage = message => { process.stderr.write(`${message}\n사용법: planner-map.mjs scan|scaffold|restamp|check … (--help)\n`); process.exit(2) }

const requireReady = () => {
  if (!readPlannerSource(root)) finish(1, {ok: false, code: 'NOT_PLANNER_REPO'}, ['기획 저장소가 아닙니다 — 먼저 planner-setup connect를 실행하세요.'])
  if (!existsSync(join(productRoot, '.git'))) finish(1, {ok: false, code: 'NO_PRODUCT_CLONE'}, [`제품 클론(${PRODUCT_DIR}/)이 없습니다 — planner-setup connect를 다시 실행하세요.`])
  const changes = productChanges(productRoot)
  if (changes.length > 0) {
    finish(1, {ok: false, code: 'PRODUCT_MODIFIED', changes: changes.slice(0, 20)}, [`제품 클론(${PRODUCT_DIR}/)이 바뀌어 있습니다 — 읽기 전용이어야 지도가 코드와 맞습니다:`, ...changes.slice(0, 20).map(line => `  ${line}`)])
  }
}

const scanOrStop = () => {
  const result = scanScreens(productRoot)
  if (result.routers.length === 0) {
    finish(1, {ok: false, code: 'NO_ROUTER', screens: []}, ['라우터를 알아보지 못했습니다(Next app·pages router, React Router만 압니다). 화면 목록을 코드에서 뽑을 수 없어 지도를 만들지 않습니다.'])
  }
  if (result.screens.length === 0) {
    finish(1, {ok: false, code: 'NO_SCREENS', routers: result.routers}, ['라우터는 보이지만 화면을 하나도 찾지 못했습니다 — 경로를 변수로 만드는 코드일 수 있습니다. 지도를 만들지 않습니다.'])
  }
  return result
}

const branchOf = () => readPlannerSource(root)?.baseBranch ?? DEFAULT_BASE_BRANCH
const headOf = () => spawnSync('git', ['rev-parse', 'HEAD'], {cwd: productRoot, encoding: 'utf8'}).stdout.trim()
const sameFiles = (a, b) => Array.isArray(a) && a.length === b.length && b.every(file => a.includes(file))

/** 있는 화면 문서의 낡음 판정 — 경로·근거 파일 목록이 달라졌거나, 문서의 base 이후 근거 파일 내용이 바뀌었다. */
const staleReason = (fields, screen) => {
  if (fields.route !== screen.route) return `경로가 다름(${fields.route} → ${screen.route})`
  if (!sameFiles(fields.files, screen.files)) return '근거 파일 목록이 바뀜'
  const changed = changedSince(productRoot, fields.base, screen.files)
  if (changed === null) return `문서의 기준(${fields.base ?? '?'})을 제품 이력에서 찾지 못함`
  return changed.length > 0 ? `바뀐 파일: ${changed.join(', ')}` : null
}

const scan = () => {
  requireReady()
  const {routers, screens} = scanOrStop()
  finish(0, {ok: true, routers, screens}, [
    `라우터: ${routers.map(router => `${router.router}(${router.dir})`).join(', ')}`,
    `화면 ${screens.length}개`,
    ...screens.map(screen => `- ${screen.route}  →  ${screen.key}${screen.unresolved ? '  (상대 경로 — 부모를 모름)' : ''}`),
  ])
}

const scaffold = () => {
  requireReady()
  const {routers, screens} = scanOrStop()
  const base = headOf()
  mkdirSync(join(currentDir, 'screens'), {recursive: true})
  const previous = existsSync(mapPath) ? parseMap(readFileSync(mapPath, 'utf8')) : new Map()
  const rows = []
  const created = []
  const stale = []
  for (const screen of screens) {
    const kept = previous.get(screen.route)
    const docPath = docPathOf(screen.key)
    let status
    if (!existsSync(docPath)) {
      mkdirSync(join(currentDir, 'screens', screen.key), {recursive: true})
      writeFileSync(docPath, renderScreenSkeleton({route: screen.route, files: screen.files, base, name: kept?.name ?? '', unresolved: screen.unresolved}))
      created.push(screen.key)
      status = '작성 필요'
    } else {
      const text = readFileSync(docPath, 'utf8')
      const fields = parseFrontmatter(text)?.fields ?? {}
      const reason = staleReason(fields, screen)
      if (reason) { status = '낡음'; stale.push({screen: screen.key, reason}) } else {
        const passes = Boolean(kept?.name) && checkScreenDoc({text, productRoot, expectedName: kept.name}).length === 0
        status = passes ? '작성됨' : '작성 필요'
      }
    }
    rows.push({name: kept?.name ?? '', group: kept?.group ?? '', route: screen.route, status})
  }
  const routes = new Set(screens.map(screen => screen.route))
  const gone = [...previous.entries()].filter(([route]) => !routes.has(route)).map(([route, row]) => ({...row, route, status: '코드에서 사라짐'}))
  rows.push(...gone)
  writeFileSync(join(currentDir, 'BASE'), `${base}\n`)
  writeFileSync(mapPath, renderMap(base, rows, branchOf()))
  finish(0, {ok: true, base, routers, created, stale, gone: gone.map(row => row.route), screens: rows}, [
    `기준 ${branchOf()}@${base.slice(0, 7)} · 화면 ${screens.length}개`,
    `새 화면 문서 골격 ${created.length}개${stale.length ? ` · 낡은 화면 ${stale.length}개` : ''}${gone.length ? ` · 코드에서 사라진 화면 ${gone.length}개` : ''}`,
    ...stale.map(item => `  낡음 ${item.screen} — ${item.reason}`),
    '다음: map.md의 이름·묶음을 채우고, 화면 문서를 근거와 함께 채우거나 다시 쓴 뒤(낡은 화면은 restamp) check를 실행하세요.',
  ])
}

const restamp = () => {
  requireReady()
  const key = option('--screen')
  if (!key) usage('--screen <키>가 필요하다')
  const {screens} = scanOrStop()
  const screen = screens.find(candidate => candidate.key === key)
  const docPath = docPathOf(key)
  if (!screen || !existsSync(docPath)) finish(1, {ok: false, code: 'NO_SUCH_SCREEN', screen: key}, [`화면 「${key}」이 지금 코드에 없거나 문서가 없습니다.`])
  const text = readFileSync(docPath, 'utf8')
  if (parseFrontmatter(text)?.fields.route !== screen.route) finish(1, {ok: false, code: 'ROUTE_MISMATCH', screen: key}, [`화면 문서의 경로가 지금 코드의 「${screen.route}」와 다릅니다 — 문서를 지우고 scaffold로 다시 만드세요.`])
  const base = headOf()
  writeFileSync(docPath, restampScreenDoc(text, {files: screen.files, base}))
  finish(0, {ok: true, screen: key, base, files: screen.files}, [`「${key}」의 기준을 ${branchOf()}@${base.slice(0, 7)}로 고쳤습니다 — 이어서 check를 실행하세요.`])
}

const isUntouched = text => {
  const body = parseFrontmatter(text)?.body ?? ''
  const items = Object.values(SCREEN_SECTIONS).flat()
  return items.every(item => new RegExp(`^- ${item}:\\s*$`, 'm').test(body)) && !/^\|(?!\s*기능\s*\|)(?!\s*-)/m.test(body)
}

const check = () => {
  requireReady()
  if (!existsSync(mapPath)) finish(1, {ok: false, code: 'NO_MAP'}, ['current/map.md가 없습니다 — 먼저 scaffold를 실행하세요.'])
  const names = new Map([...parseMap(readFileSync(mapPath, 'utf8')).entries()].map(([route, row]) => [route, row.name]))
  const {screens} = scanOrStop()
  const only = option('--screen')
  const targets = screens.filter(screen => !only || screen.key === only)
  if (only && targets.length === 0) finish(1, {ok: false, code: 'NO_SUCH_SCREEN', screen: only}, [`화면 「${only}」이 지금 코드에 없습니다.`])
  const results = []
  for (const screen of targets) {
    const docPath = docPathOf(screen.key)
    if (!existsSync(docPath)) { results.push({screen: screen.key, route: screen.route, state: 'missing', issues: [{code: 'MISSING_DOC', detail: 'scaffold를 실행하세요'}]}); continue }
    const text = readFileSync(docPath, 'utf8')
    if (isUntouched(text)) { results.push({screen: screen.key, route: screen.route, state: 'todo', issues: []}); continue }
    const expected = names.get(screen.route) || null
    const issues = checkScreenDoc({text, productRoot, expectedName: expected})
    if (!expected) issues.unshift({code: 'UNNAMED', detail: `map.md에 이 화면(${screen.route})의 이름이 없다`})
    // 낡은 문서는 근거가 실재해도 통과가 아니다 — 바뀐 파일을 다시 읽고 고친 뒤 restamp한다.
    const stale = staleReason(parseFrontmatter(text)?.fields ?? {}, screen)
    if (stale) issues.unshift({code: 'STALE', detail: `${stale} — 다시 읽고 고친 뒤 restamp`})
    results.push({screen: screen.key, route: screen.route, state: issues.length === 0 ? 'pass' : 'fail', issues})
  }
  const count = state => results.filter(result => result.state === state).length
  const ok = results.every(result => result.state === 'pass')
  finish(ok ? 0 : 1, {ok, checked: results.length, pass: count('pass'), todo: count('todo'), fail: count('fail'), missing: count('missing'), results}, [
    `화면 ${results.length}개 — 통과 ${count('pass')} · 작성 필요 ${count('todo')} · 위반 ${count('fail')}${count('missing') ? ` · 문서 없음 ${count('missing')}` : ''}`,
    ...results.filter(result => ['fail', 'missing'].includes(result.state)).flatMap(result => [`✗ ${result.screen} (${result.route})`, ...result.issues.map(issue => `    ${issue.code} — ${issue.detail}`)]),
  ])
}

if (command === 'scan') scan()
else if (command === 'scaffold') scaffold()
else if (command === 'restamp') restamp()
else if (command === 'check') check()
else usage(command ? `알 수 없는 명령: ${command}` : '명령이 필요하다: scan | scaffold | restamp | check')
