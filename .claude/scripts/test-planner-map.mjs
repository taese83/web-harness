#!/usr/bin/env node
// test-planner-map.mjs — 현재 제품 지도: 라우트에서 화면 목록을 뽑고, 골격을 만들고, 화면 문서의 근거를 검사한다.
//
// 형태 셋(Next app router·Next pages router·React Router)에서 화면 목록이 코드 규약대로 나오는지, 기획자가 고친
// 이름·묶음이 다시 만들어도 남는지, 근거 없는 줄·없는 파일을 가리키는 근거가 위반으로 잡히는지 본다.
import assert from 'node:assert/strict'
import test from 'node:test'
import {spawnSync} from 'node:child_process'
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {dirname, join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {checkScreenDoc, parseProductUrl, scanScreens, screenKey} from './planner-lib.mjs'

const script = fileURLToPath(new URL('./planner-map.mjs', import.meta.url))
const gitEnv = {...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com'}
const write = (root, path, text) => { mkdirSync(dirname(join(root, path)), {recursive: true}); writeFileSync(join(root, path), text) }
const lines = n => Array.from({length: n}, (_, i) => `// ${i + 1}`).join('\n')

// 실제 제품 클론처럼 HEAD가 원격 기준 브랜치에 있게 한다(sync가 받아 온 상태).
const trackUpstream = root => spawnSync('git', ['update-ref', 'refs/remotes/origin/develop', 'HEAD'], {cwd: join(root, 'product'), env: gitEnv})
const plannerRepo = files => {
  const root = mkdtempSync(join(tmpdir(), 'planner-map-'))
  write(root, 'source.json', JSON.stringify({kind: 'web-harness-plan', product: {host: 'h', owner: 'o', repo: 'shop'}, baseBranch: 'develop'}))
  for (const [path, text] of Object.entries(files)) write(root, join('product', path), text)
  spawnSync('git', ['init', '-q'], {cwd: join(root, 'product'), env: gitEnv})
  spawnSync('git', ['add', '-A'], {cwd: join(root, 'product'), env: gitEnv})
  spawnSync('git', ['commit', '-q', '-m', 'init'], {cwd: join(root, 'product'), env: gitEnv})
  trackUpstream(root)
  return root
}
const run = (root, ...args) => {
  const result = spawnSync(process.execPath, [script, ...args, '--project-root', root, '--json'], {encoding: 'utf8', env: gitEnv})
  return {status: result.status, out: result.stdout ? JSON.parse(result.stdout) : null, stderr: result.stderr}
}

const NEXT_APP = {
  'package.json': JSON.stringify({dependencies: {next: '15.0.0', react: '19.0.0'}}),
  'src/middleware.ts': lines(20),
  'src/app/layout.tsx': lines(10),
  'src/app/page.tsx': lines(10),
  'src/app/(shop)/orders/page.tsx': lines(30),
  'src/app/(shop)/orders/[id]/page.tsx': lines(40),
  'src/app/(shop)/orders/[id]/loading.tsx': lines(5),
  'src/app/docs/[...slug]/page.tsx': lines(5),
  'src/app/_private/page.tsx': lines(5),
  'src/app/@modal/page.tsx': lines(5),
  'src/app/api/health/route.ts': lines(5),
}

test('Next app router: page가 있는 폴더가 화면이고, 묶음·비공개·병렬 슬롯·API 라우트는 화면이 아니다', () => {
  const root = plannerRepo(NEXT_APP)
  try {
    const {routers, screens} = scanScreens(join(root, 'product'))
    assert.deepEqual(routers, [{router: 'next-app', dir: 'src/app'}])
    assert.deepEqual(screens.map(screen => screen.route), ['/', '/docs/*slug', '/orders', '/orders/:id'])
    const detail = screens.find(screen => screen.route === '/orders/:id')
    assert.equal(detail.key, 'orders-id')
    assert.deepEqual(detail.files, ['src/app/(shop)/orders/[id]/page.tsx', 'src/app/layout.tsx', 'src/app/(shop)/orders/[id]/loading.tsx', 'src/middleware.ts'])
  } finally { rmSync(root, {recursive: true, force: true}) }
})

test('Next pages router와 React Router도 화면 목록을 낸다 — 중첩 상대 경로는 확정하지 않고 표시한다', () => {
  const pages = plannerRepo({
    'package.json': JSON.stringify({dependencies: {next: '14.0.0'}}),
    'pages/_app.tsx': lines(3), 'pages/index.tsx': lines(3), 'pages/users/[id].tsx': lines(3), 'pages/api/x.ts': lines(3),
  })
  const spa = plannerRepo({
    'package.json': JSON.stringify({dependencies: {'react-router-dom': '6.0.0'}}),
    'src/routes.tsx': "import {createBrowserRouter} from 'react-router-dom'\nexport const router = createBrowserRouter([\n  {path: '/', element: null, children: [{path: 'settings', element: null}]},\n  {path: '/login', element: null},\n])\n",
  })
  try {
    assert.deepEqual(scanScreens(join(pages, 'product')).screens.map(screen => [screen.route, screen.files[0]]), [['/', 'pages/index.tsx'], ['/users/:id', 'pages/users/[id].tsx']])
    const routes = scanScreens(join(spa, 'product')).screens
    assert.deepEqual(routes.map(screen => [screen.route, Boolean(screen.unresolved)]), [['…/settings', true], ['/', false], ['/login', false]])
  } finally { rmSync(pages, {recursive: true, force: true}); rmSync(spa, {recursive: true, force: true}) }
})

test('라우터를 알아보지 못하면 지도를 만들지 않는다(미적용이지 통과가 아니다)', () => {
  const root = plannerRepo({'package.json': JSON.stringify({dependencies: {express: '4'}}), 'index.js': lines(3)})
  try {
    const result = run(root, 'scaffold')
    assert.equal(result.status, 1)
    assert.equal(result.out.code, 'NO_ROUTER')
  } finally { rmSync(root, {recursive: true, force: true}) }
})

test('기획 저장소가 아니면 아무것도 하지 않는다', () => {
  const root = mkdtempSync(join(tmpdir(), 'planner-map-'))
  try {
    const result = run(root, 'scan')
    assert.equal(result.status, 1)
    assert.equal(result.out.code, 'NOT_PLANNER_REPO')
  } finally { rmSync(root, {recursive: true, force: true}) }
})

const filled = (name, base = 'abc') => `---
route: /orders/:id
files: [src/app/(shop)/orders/[id]/page.tsx, src/app/layout.tsx, src/app/(shop)/orders/[id]/loading.tsx, src/middleware.ts]
base: ${base}
render: pending
---
# ${name}

## 이 화면은
- 누가 들어오나: 로그인한 구매자 (근거: src/middleware.ts:12)
- 어디서 들어오나: 확인 필요 — 주문 목록에서 링크를 찾지 못함
- 3초 안에 보이는 것: ① 주문 상태 ② 금액 ③ 배송지 (근거: src/app/(shop)/orders/[id]/page.tsx:10-30)

## 조건별로 보이는 것
- 아무것도 없을 때: 해당 없음 — 없는 주문이면 404 (근거: src/app/(shop)/orders/[id]/page.tsx:21)
- 잘못됐을 때: 확인 필요 — 오류 처리를 찾지 못함
- 권한이 없는 사람에게: 로그인 화면으로 이동 (근거: src/middleware.ts:12)
- 불러오는 중: 회색 자리 표시 (근거: src/app/(shop)/orders/[id]/loading.tsx:1)

## 기능
| 기능 | 어떻게 동작하나 | 근거 |
|---|---|---|
| 주문 취소 | 결제완료에서만 버튼이 보인다 | src/app/(shop)/orders/[id]/page.tsx:33 |

## 이동
- 상품을 누르면 상품 상세 (근거: src/app/(shop)/orders/[id]/page.tsx:35)

## 확인 필요
- 배송 중 취소가 정책인지 미구현인지
`

test('scaffold → 골격은 검사에 걸리고, 근거를 채우면 통과하며, 기획자의 이름·묶음은 다시 만들어도 남는다', () => {
  const root = plannerRepo(NEXT_APP)
  try {
    const first = run(root, 'scaffold')
    assert.equal(first.status, 0, first.stderr)
    assert.match(readFileSync(join(root, 'current/map.md'), 'utf8'), /^기준: develop@/m)
    assert.deepEqual(first.out.created.sort(), ['docs-slug', 'orders', 'orders-id', 'root'])
    assert.match(readFileSync(join(root, 'current/BASE'), 'utf8'), /^[0-9a-f]{40}\n$/)
    const skeleton = run(root, 'check', '--screen', 'orders-id')
    assert.equal(skeleton.status, 1)
    assert.deepEqual([skeleton.out.results[0].state, skeleton.out.todo], ['todo', 1], '손대지 않은 골격은 작성 필요다')

    const head = first.out.base
    writeFileSync(join(root, 'current/screens/orders-id/screen.md'), filled('주문 상세', head))
    const unnamed = run(root, 'check', '--screen', 'orders-id')
    assert.deepEqual(unnamed.out.results[0].issues.map(issue => issue.code), ['UNNAMED'])

    const mapPath = join(root, 'current/map.md')
    writeFileSync(mapPath, readFileSync(mapPath, 'utf8').replace('|  |  | `/orders/:id` |', '| 주문 상세 | 주문 | `/orders/:id` |'))
    const pass = run(root, 'check', '--screen', 'orders-id')
    assert.equal(pass.status, 0, JSON.stringify(pass.out))

    const again = run(root, 'scaffold')
    assert.deepEqual(again.out.created, [])
    const row = again.out.screens.find(screen => screen.route === '/orders/:id')
    assert.deepEqual([row.name, row.group, row.status], ['주문 상세', '주문', '작성됨'])
  } finally { rmSync(root, {recursive: true, force: true}) }
})

const commitProduct = root => {
  spawnSync('git', ['add', '-A'], {cwd: join(root, 'product'), env: gitEnv})
  spawnSync('git', ['commit', '-q', '-m', 'change'], {cwd: join(root, 'product'), env: gitEnv})
  trackUpstream(root)
}
const nameInMap = (root, route, name) => {
  const mapPath = join(root, 'current/map.md')
  writeFileSync(mapPath, readFileSync(mapPath, 'utf8').replace(`|  |  | \`${route}\` |`, `| ${name} |  | \`${route}\` |`))
}

test('근거 파일 내용이 develop에서 바뀌면 낡음 — 다시 쓴 뒤 restamp하면 작성됨으로 돌아온다', () => {
  const root = plannerRepo(NEXT_APP)
  try {
    const first = run(root, 'scaffold')
    nameInMap(root, '/orders/:id', '주문 상세')
    writeFileSync(join(root, 'current/screens/orders-id/screen.md'), filled('주문 상세', first.out.base))
    assert.equal(run(root, 'scaffold').out.screens.find(row => row.route === '/orders/:id').status, '작성됨')

    write(root, 'product/src/app/(shop)/orders/[id]/page.tsx', `${lines(40)}\n// 취소 버튼 조건 바뀜`)
    commitProduct(root)
    const moved = run(root, 'scaffold')
    assert.equal(moved.out.screens.find(row => row.route === '/orders/:id').status, '낡음')
    const staleCheck = run(root, 'check', '--screen', 'orders-id')
    assert.deepEqual([staleCheck.status, staleCheck.out.results[0].issues[0].code], [1, 'STALE'], '낡은 문서는 check도 통과가 아니다')
    assert.match(moved.out.stale.find(item => item.screen === 'orders-id').reason, /orders\/\[id\]\/page\.tsx/)
    // 다른 화면(근거 파일이 안 바뀜)은 낡지 않는다.
    assert.equal(moved.out.stale.some(item => item.screen === 'orders'), false)

    const stamped = run(root, 'restamp', '--screen', 'orders-id')
    assert.equal(stamped.status, 0, stamped.stderr)
    assert.equal(stamped.out.base, moved.out.base)
    assert.match(readFileSync(join(root, 'current/screens/orders-id/screen.md'), 'utf8'), new RegExp(`^base: ${moved.out.base}$`, 'm'))
    assert.equal(run(root, 'scaffold').out.screens.find(row => row.route === '/orders/:id').status, '작성됨')
  } finally { rmSync(root, {recursive: true, force: true}) }
})

test('지도의 기준 표시는 기획 저장소의 기준 브랜치를 쓴다', () => {
  const root = plannerRepo(NEXT_APP)
  try {
    const sourcePath = join(root, 'source.json')
    writeFileSync(sourcePath, JSON.stringify({...JSON.parse(readFileSync(sourcePath, 'utf8')), baseBranch: 'main'}))
    const made = run(root, 'scaffold')
    assert.equal(made.status, 0, made.stderr)
    assert.match(readFileSync(join(root, 'current/map.md'), 'utf8'), /^기준: main@/m)
  } finally { rmSync(root, {recursive: true, force: true}) }
})

test('코드에서 사라진 화면은 지우지 않고 표시하고, 문서가 없는 화면은 missing이다', () => {
  const root = plannerRepo(NEXT_APP)
  try {
    run(root, 'scaffold')
    nameInMap(root, '/docs/*slug', '문서')
    rmSync(join(root, 'product/src/app/docs'), {recursive: true, force: true})
    commitProduct(root)
    const again = run(root, 'scaffold')
    assert.deepEqual(again.out.gone, ['/docs/*slug'])
    const row = again.out.screens.find(screen => screen.route === '/docs/*slug')
    assert.deepEqual([row.name, row.status], ['문서', '코드에서 사라짐'])
    assert.ok(existsSync(join(root, 'current/screens/docs-slug/screen.md')), '문서는 지우지 않는다')

    rmSync(join(root, 'current/screens/orders/screen.md'))
    const checked = run(root, 'check')
    assert.equal(checked.status, 1)
    assert.equal(checked.out.results.find(result => result.screen === 'orders').state, 'missing')
    assert.equal(checked.out.missing, 1)
  } finally { rmSync(root, {recursive: true, force: true}) }
})

test('제품 클론이 바뀌어 있거나 화면이 하나도 없으면 지도를 만들지 않는다', () => {
  const root = plannerRepo(NEXT_APP)
  const empty = plannerRepo({'package.json': JSON.stringify({dependencies: {next: '15.0.0'}}), 'app/layout.tsx': lines(3)})
  try {
    write(root, 'product/src/app/page.tsx', 'local edit')
    const modified = run(root, 'scaffold')
    assert.deepEqual([modified.status, modified.out.code], [1, 'PRODUCT_MODIFIED'])
    assert.equal(existsSync(join(root, 'current/map.md')), false)
    const none = run(empty, 'scaffold')
    assert.deepEqual([none.status, none.out.code], [1, 'NO_SCREENS'])
  } finally { rmSync(root, {recursive: true, force: true}); rmSync(empty, {recursive: true, force: true}) }
})

test('중첩 상대 경로 화면은 골격에 unresolved와 확인 필요가 실리고, 앱이 여럿이면 경로·키에 앱 이름이 붙는다', () => {
  const spa = plannerRepo({
    'package.json': JSON.stringify({dependencies: {'react-router-dom': '6.0.0'}}),
    'src/routes.tsx': "import {createBrowserRouter} from 'react-router-dom'\nexport const routes = createBrowserRouter([{path: '/', children: [{path: 'settings'}]}])\n",
  })
  const mono = plannerRepo({
    'package.json': JSON.stringify({private: true}),
    'apps/web/package.json': JSON.stringify({dependencies: {next: '15.0.0'}}),
    'apps/web/app/page.tsx': lines(3),
    'apps/admin/package.json': JSON.stringify({dependencies: {next: '15.0.0'}}),
    'apps/admin/app/page.tsx': lines(3),
  })
  try {
    const made = run(spa, 'scaffold')
    assert.equal(made.status, 0, made.stderr)
    const key = made.out.created.find(name => name !== 'root')
    const doc = readFileSync(join(spa, `current/screens/${key}/screen.md`), 'utf8')
    assert.match(doc, /^unresolved: true$/m)
    assert.match(doc, /중첩 라우트의 상대 경로.*근거: src\/routes\.tsx/)

    const {screens} = scanScreens(join(mono, 'product'))
    assert.deepEqual(screens.map(screen => screen.route).sort(), ['admin:/', 'web:/'])
    assert.equal(new Set(screens.map(screen => screen.key)).size, 2, '앱마다 키가 달라야 한다')
  } finally { rmSync(spa, {recursive: true, force: true}); rmSync(mono, {recursive: true, force: true}) }
})

test('check: 근거는 제품 안의 실재 파일이어야 하고, 기능·이동은 비울 수 없으며, 검사 밖 문장은 위반이다', () => {
  const root = plannerRepo(NEXT_APP)
  try {
    const productRoot = join(root, 'product')
    const codes = text => checkScreenDoc({text, productRoot, expectedName: '주문 상세'}).map(issue => issue.code)
    const base = filled('주문 상세')
    const evidence = path => base.replace('(근거: src/middleware.ts:12)\n- 어디서', `(근거: ${path})\n- 어디서`)
    assert.deepEqual(codes(evidence('package.json:1')), [], '제품 루트의 파일은 근거가 된다')
    for (const outside of ['src/README.md:1', '../source.json:1', '/etc/app.conf:1', '~/x.ts:1']) assert.deepEqual(codes(evidence(outside)), ['BAD_EVIDENCE'], outside)
    // 슬래시 없는 이름은 제품 루트에 있을 때만 근거로 읽는다 — 없으면 근거가 없는 줄이다(위반은 같다).
    assert.deepEqual(codes(evidence('README.md:1')), ['NO_EVIDENCE'])
    const noRows = base.replace('| 주문 취소 | 결제완료에서만 버튼이 보인다 | src/app/(shop)/orders/[id]/page.tsx:33 |\n', '').replace('- 상품을 누르면 상품 상세 (근거: src/app/(shop)/orders/[id]/page.tsx:35)\n', '')
    assert.deepEqual(codes(noRows), ['EMPTY_SECTION', 'EMPTY_SECTION'])
    assert.deepEqual(codes(base.replace('## 이 화면은\n', '## 이 화면은\n결제 후 바로 보는 화면이다.\n')), ['UNCHECKED_TEXT'])
    // 정해진 절 밖의 글도 판정 대상이다 — 제목 아래 서술, 다른 이름의 절, 「기능」 밖의 표.
    assert.deepEqual(codes(base.replace('# 주문 상세\n', '# 주문 상세\n배송 추적을 지원한다.\n')), ['UNCHECKED_TEXT'])
    assert.deepEqual(codes(`${base}\n## 메모\n- 아무 말\n`), ['UNKNOWN_SECTION'])
    assert.deepEqual(codes(base.replace('## 이동\n', '## 이동\n| 어디로 | 근거 없음 |\n')), ['UNCHECKED_TEXT'])
    assert.deepEqual(codes(base.replace('- 배송 중 취소가', '  - 하위 항목 근거 없음\n- 배송 중 취소가').replace('## 이동\n- 상품을 누르면 상품 상세 (근거: src/app/(shop)/orders/[id]/page.tsx:35)', '## 이동\n- 상품을 누르면 상품 상세 (근거: src/app/(shop)/orders/[id]/page.tsx:35)\n  - 하위 항목 근거 없음')), ['NO_EVIDENCE'])
  } finally { rmSync(root, {recursive: true, force: true}) }
})

test('check: 근거 없는 줄·없는 파일·넘치는 줄·지도와 다른 제목은 위반이다', () => {
  const root = plannerRepo(NEXT_APP)
  try {
    const productRoot = join(root, 'product')
    const codes = text => checkScreenDoc({text, productRoot, expectedName: '주문 상세'}).map(issue => issue.code)
    assert.deepEqual(codes(filled('주문 상세')), [])
    assert.deepEqual(codes(filled('주문 상세').replace(' (근거: src/middleware.ts:12)\n- 어디서', '\n- 어디서')), ['NO_EVIDENCE'])
    assert.deepEqual(codes(filled('주문 상세').replace('src/middleware.ts:12)\n- 어디서', 'src/auth/guard.ts:12)\n- 어디서')), ['BAD_EVIDENCE'])
    assert.deepEqual(codes(filled('주문 상세').replace('loading.tsx:1)', 'loading.tsx:99)')), ['BAD_EVIDENCE'])
    assert.deepEqual(codes(filled('주문 상세').replace('| 주문 취소 | 결제완료에서만 버튼이 보인다 | src/app/(shop)/orders/[id]/page.tsx:33 |', '| 주문 취소 | 결제완료에서만 버튼이 보인다 | 코드 |')), ['NO_EVIDENCE'])
    assert.deepEqual(codes(filled('주문 정보')), ['TITLE_MISMATCH'])
    assert.deepEqual(codes(filled('주문 상세').replace('## 이동\n', '## 이동하기\n')), ['UNKNOWN_SECTION', 'MISSING_SECTION'])
  } finally { rmSync(root, {recursive: true, force: true}) }
})

test('제품 주소 해석과 화면 키', () => {
  assert.deepEqual(parseProductUrl('https://github.example.com/org/shop.git'), {host: 'github.example.com', owner: 'org', repo: 'shop'})
  assert.deepEqual(parseProductUrl('git@github.example.com:org/shop.git'), {host: 'github.example.com', owner: 'org', repo: 'shop'})
  assert.deepEqual(parseProductUrl('https://github.example.com/org/shop/'), {host: 'github.example.com', owner: 'org', repo: 'shop'})
  assert.equal(parseProductUrl('https://github.example.com/org'), null)
  assert.equal(screenKey('/'), 'root')
  assert.equal(screenKey('/orders/:id'), 'orders-id')
})

test('--help는 사용법을 보이고 아무것도 쓰지 않는다', () => {
  const result = spawnSync(process.execPath, [script, '--help'], {encoding: 'utf8'})
  assert.equal(result.status, 0)
  assert.match(result.stdout, /사용법/)
})
