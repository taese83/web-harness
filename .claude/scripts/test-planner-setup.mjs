#!/usr/bin/env node
// test-planner-setup.mjs — 기획 저장소 연결: 찾으면 클론, 없으면 확인 뒤에만 만들고, 권한이 없으면 개인 계정으로 우회하지 않는다.
//
// 회사 GitHub 대신 가짜 `gh`(PATH 앞에 둔다)와 로컬 bare 저장소로 돌린다 — 저장소 API 응답·권한 거부·생성을 재현한다.
import assert from 'node:assert/strict'
import test from 'node:test'
import {spawnSync} from 'node:child_process'
import {chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {dirname, join} from 'node:path'
import {fileURLToPath} from 'node:url'

const script = fileURLToPath(new URL('./planner-setup.mjs', import.meta.url))
const baseEnv = {...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com', GIT_TERMINAL_PROMPT: '0'}
const git = (args, cwd) => {
  const result = spawnSync('git', args, {cwd, env: baseEnv, encoding: 'utf8'})
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr}`)
  return result.stdout.trim()
}

// 가짜 gh — 저장소는 FAKE_GH_DIR/<owner>/<repo>.git bare 저장소다.
const FAKE_GH = `#!/usr/bin/env node
const {existsSync, mkdirSync} = require('node:fs')
const {join} = require('node:path')
const {execFileSync} = require('node:child_process')
const args = process.argv.slice(2)
const dir = process.env.FAKE_GH_DIR
if (args[0] === '--version') { console.log('gh version 2.0.0 (fake)'); process.exit(0) }
if (args[0] === 'auth') process.exit(process.env.FAKE_GH_NO_AUTH ? 1 : 0)
if (args[0] !== 'api') process.exit(1)
const valued = new Set(['--hostname', '-X', '-f', '-F'])
let method = 'GET', path = null
const fields = {}
for (let i = 1; i < args.length; i += 1) {
  if (valued.has(args[i])) { if (args[i] === '-X') method = args[i + 1]; if (args[i] === '-f' || args[i] === '-F') { const [k, v] = args[i + 1].split('='); fields[k] = v } i += 1; continue }
  path = args[i]
}
const bare = (owner, repo) => join(dir, owner, repo + '.git')
const head = (owner, repo) => { try { return execFileSync('git', ['symbolic-ref', '--short', 'HEAD'], {cwd: bare(owner, repo), encoding: 'utf8'}).trim() } catch { return null } }
const info = (owner, repo) => ({html_url: 'https://h/' + owner + '/' + repo, clone_url: bare(owner, repo), default_branch: head(owner, repo), owner: {login: owner, type: process.env.FAKE_GH_OWNER_TYPE || 'Organization'}})
// FAKE_GH_HIDDEN: 있지만 볼 권한이 없는 저장소 이름 — GET은 404, 만들기는 422.
const hidden = name => (process.env.FAKE_GH_HIDDEN || '').split(',').includes(name)
if (path === 'user') { console.log(JSON.stringify({login: process.env.FAKE_GH_LOGIN || 'planner'})); process.exit(0) }
let m = path.match(/^repos\\/([^/]+)\\/([^/]+)\\/branches\\/([^/]+)$/)
if (method === 'GET' && m) {
  const found = existsSync(bare(m[1], m[2])) && execFileSync('git', ['for-each-ref', '--format=%(refname:short)', 'refs/heads/' + decodeURIComponent(m[3])], {cwd: bare(m[1], m[2]), encoding: 'utf8'}).trim()
  if (!found) { process.stderr.write('gh: Branch not found (HTTP 404)'); process.exit(1) }
  console.log(JSON.stringify({name: decodeURIComponent(m[3])})); process.exit(0)
}
m = path.match(/^repos\\/([^/]+)\\/([^/]+)$/)
if (method === 'GET' && m) {
  if (hidden(m[2]) || !existsSync(bare(m[1], m[2]))) { process.stderr.write('gh: Not Found (HTTP 404)'); process.exit(1) }
  console.log(JSON.stringify(info(m[1], m[2]))); process.exit(0)
}
m = path.match(/^orgs\\/([^/]+)\\/repos$/)
if (method === 'POST' && (m || path === 'user/repos')) {
  if (process.env.FAKE_GH_DENY_CREATE) { process.stderr.write('gh: Must be an admin to create (HTTP 403)'); process.exit(1) }
  if (hidden(fields.name)) { process.stderr.write('gh: Repository creation failed: name already exists on this account (HTTP 422)'); process.exit(1) }
  const owner = m ? m[1] : (process.env.FAKE_GH_LOGIN || 'planner')
  mkdirSync(join(dir, owner), {recursive: true})
  execFileSync('git', ['init', '-q', '--bare', join(dir, owner, fields.name + '.git')])
  console.log(JSON.stringify(info(owner, fields.name))); process.exit(0)
}
process.exit(1)
`

const world = () => {
  const base = mkdtempSync(join(tmpdir(), 'planner-setup-'))
  const remotes = join(base, 'remotes')
  const bin = join(base, 'bin')
  mkdirSync(bin, {recursive: true})
  writeFileSync(join(bin, 'gh'), FAKE_GH)
  chmodSync(join(bin, 'gh'), 0o755)
  // 제품 저장소: develop 브랜치에 Next 앱 하나.
  const work = join(base, 'work')
  mkdirSync(join(work, 'app'), {recursive: true})
  writeFileSync(join(work, 'package.json'), JSON.stringify({dependencies: {next: '15.0.0'}}))
  writeFileSync(join(work, 'app/page.tsx'), 'export default function Home() { return null }\n')
  git(['init', '-q', '-b', 'develop'], work)
  git(['add', '-A'], work)
  git(['commit', '-q', '-m', 'init'], work)
  mkdirSync(join(remotes, 'org'), {recursive: true})
  git(['clone', '-q', '--bare', work, join(remotes, 'org/shop.git')], base)
  const folder = join(base, 'planner')
  mkdirSync(folder)
  const env = {...baseEnv, FAKE_GH_DIR: remotes, PATH: `${bin}:${dirname(process.execPath)}:${process.env.PATH}`}
  const run = (args, extraEnv = {}, cwd = folder) => {
    const result = spawnSync(process.execPath, [script, ...args, '--project-root', cwd, '--json'], {encoding: 'utf8', env: {...env, ...extraEnv}})
    return {status: result.status, out: result.stdout ? JSON.parse(result.stdout) : null, stderr: result.stderr}
  }
  return {base, remotes, work, folder, run, env}
}
const PRODUCT = ['--product', 'https://h/org/shop']

test('기획 저장소가 없으면 만들지 묻는다(exit 3) — --create가 있어야 비공개로 만들고 초기화한다', () => {
  const w = world()
  try {
    const absent = w.run(['connect', ...PRODUCT])
    assert.equal(absent.status, 3)
    assert.equal(absent.out.code, 'PLAN_REPO_ABSENT')
    assert.equal(existsSync(join(w.remotes, 'org/shop-plan.git')), false, '묻기 전에 만들면 안 된다')

    const created = w.run(['connect', ...PRODUCT, '--create'])
    assert.equal(created.status, 0, created.stderr + JSON.stringify(created.out))
    assert.equal(created.out.status, 'CREATED')
    const source = JSON.parse(readFileSync(join(w.folder, 'source.json'), 'utf8'))
    assert.equal(source.kind, 'web-harness-plan')
    assert.deepEqual([source.product.owner, source.product.repo, source.baseBranch], ['org', 'shop', 'develop'])
    assert.match(readFileSync(join(w.folder, '.gitignore'), 'utf8'), /^\/product\/$/m)
    assert.equal(git(['rev-parse', 'HEAD'], join(w.folder, 'product')), git(['rev-parse', 'develop'], w.work))
    assert.match(git(['ls-tree', '--name-only', 'main'], join(w.remotes, 'org/shop-plan.git')), /source\.json/, '초기화가 main에 올라가야 한다')
  } finally { rmSync(w.base, {recursive: true, force: true}) }
})

test('이미 있는 기획 저장소는 새로 만들지 않고 클론한다 — 두 번째 기획자', () => {
  const w = world()
  try {
    assert.equal(w.run(['connect', ...PRODUCT, '--create']).status, 0)
    const second = join(w.base, 'second')
    mkdirSync(second)
    const result = w.run(['connect', ...PRODUCT, '--create'], {}, second)
    assert.equal(result.status, 0, result.stderr)
    assert.deepEqual([result.out.status, result.out.initialized], ['CLONED', false])
    assert.ok(existsSync(join(second, 'product/app/page.tsx')))
    const again = w.run(['connect', ...PRODUCT], {}, second)
    assert.equal(again.out.status, 'ALREADY_CONNECTED')
  } finally { rmSync(w.base, {recursive: true, force: true}) }
})

test('만들 권한이 없으면 개인 계정으로 우회하지 않고 요청 문구를 낸다(exit 4)', () => {
  const w = world()
  try {
    const result = w.run(['connect', ...PRODUCT, '--create'], {FAKE_GH_DENY_CREATE: '1'})
    assert.equal(result.status, 4)
    assert.equal(result.out.code, 'NO_PERMISSION')
    assert.match(result.out.request, /shop-plan/)
    assert.equal(existsSync(join(w.remotes, 'planner')), false, '개인 계정에 만들면 안 된다')
    // 제품 owner가 조직이 아닌 다른 사람이면 만들지 않는다.
    const personal = w.run(['connect', ...PRODUCT, '--create'], {FAKE_GH_OWNER_TYPE: 'User', FAKE_GH_LOGIN: 'someone-else'})
    assert.equal(personal.status, 4)
  } finally { rmSync(w.base, {recursive: true, force: true}) }
})

test('빈 폴더가 아니면 시작하지 않는다', () => {
  const w = world()
  try {
    writeFileSync(join(w.folder, 'notes.txt'), 'x')
    const result = w.run(['connect', ...PRODUCT, '--create'])
    assert.equal(result.status, 1)
    assert.equal(result.out.code, 'NOT_EMPTY')
  } finally { rmSync(w.base, {recursive: true, force: true}) }
})

test('sync는 제품 develop의 새 커밋을 받아온다', () => {
  const w = world()
  try {
    assert.equal(w.run(['connect', ...PRODUCT, '--create']).status, 0)
    const same = w.run(['sync'])
    assert.equal(same.out.changed, false)
    writeFileSync(join(w.work, 'app/page.tsx'), 'export default function Home() { return 1 }\n')
    git(['commit', '-q', '-am', 'change'], w.work)
    git(['push', '-q', join(w.remotes, 'org/shop.git'), 'develop'], w.work)
    const moved = w.run(['sync'])
    assert.equal(moved.status, 0, moved.stderr)
    assert.equal(moved.out.changed, true)
    assert.equal(moved.out.after, git(['rev-parse', 'develop'], w.work))
  } finally { rmSync(w.base, {recursive: true, force: true}) }
})

test('doctor: 빠진 준비물을 하나씩 안내하고 exit 1이다', () => {
  const w = world()
  try {
    const ok = w.run(['doctor', ...PRODUCT])
    assert.equal(ok.status, 0, JSON.stringify(ok.out))
    const noAuth = w.run(['doctor', ...PRODUCT], {FAKE_GH_NO_AUTH: '1'})
    assert.equal(noAuth.status, 1)
    assert.match(noAuth.out.checks.find(check => !check.ok).guide, /gh auth login --hostname h/)
    // gh가 없는 PC — git·node만 있는 PATH.
    const bare = join(w.base, 'bare-bin')
    mkdirSync(bare)
    const gitPath = spawnSync('which', ['git'], {encoding: 'utf8'}).stdout.trim()
    symlinkSync(gitPath, join(bare, 'git'))
    const noGh = w.run(['doctor'], {PATH: `${bare}:${dirname(process.execPath)}`})
    assert.equal(noGh.status, 1)
    assert.deepEqual(noGh.out.checks.filter(check => !check.ok).map(check => check.item), ['gh'])
  } finally { rmSync(w.base, {recursive: true, force: true}) }
})

// 이미 있는 원격 저장소를 만든다 — files는 {경로: 내용}, branch는 첫 브랜치 이름.
const seedRemote = (w, name, files, branch = 'main') => {
  const src = join(w.base, `seed-${name}`)
  mkdirSync(src, {recursive: true})
  for (const [path, text] of Object.entries(files)) writeFileSync(join(src, path), text)
  git(['init', '-q', '-b', branch], src)
  git(['add', '-A'], src)
  git(['commit', '-q', '-m', 'seed'], src)
  git(['clone', '-q', '--bare', src, join(w.remotes, `org/${name}.git`)], w.base)
}

test('폴더에 .claude/만 있어도 받는다 — 제품 클론은 push 주소가 막혀 있다', () => {
  const w = world()
  try {
    mkdirSync(join(w.folder, '.claude'))
    writeFileSync(join(w.folder, '.claude/settings.local.json'), '{}')
    const result = w.run(['connect', ...PRODUCT, '--create'])
    assert.equal(result.status, 0, result.stderr + JSON.stringify(result.out))
    assert.match(git(['remote', 'get-url', '--push', 'origin'], join(w.folder, 'product')), /^DISABLED/)
    assert.match(readFileSync(join(w.folder, '.gitignore'), 'utf8'), /^\/\.claude\/settings\.local\.json$/m)
  } finally { rmSync(w.base, {recursive: true, force: true}) }
})

test('있는데 초기화되지 않은 저장소는 --init 확인 뒤에만 초기화하고, 있던 .gitignore는 덧붙인다(exit 5)', () => {
  const w = world()
  try {
    seedRemote(w, 'shop-plan', {'README.md': '# 기존\n', '.gitignore': 'node_modules\n'})
    const asked = w.run(['connect', ...PRODUCT, '--create'])
    assert.equal(asked.status, 5, JSON.stringify(asked.out))
    assert.equal(asked.out.code, 'NOT_INITIALIZED')
    assert.equal(git(['ls-tree', '--name-only', 'main'], join(w.remotes, 'org/shop-plan.git')).includes('source.json'), false, '묻기 전에 올리면 안 된다')

    // 같은 폴더에서 --init으로 이어 한다(exit 5가 저장소를 받아 둔 상태).
    const again = w.folder
    const init = w.run(['connect', ...PRODUCT, '--init'], {}, again)
    assert.equal(init.status, 0, init.stderr + JSON.stringify(init.out))
    assert.deepEqual([init.out.status, init.out.initialized], ['CLONED', true])
    const ignore = readFileSync(join(again, '.gitignore'), 'utf8')
    assert.match(ignore, /^node_modules$/m, '있던 줄은 남는다')
    assert.match(ignore, /^\/product\/$/m)
    assert.ok(existsSync(join(again, 'README.md')))
  } finally { rmSync(w.base, {recursive: true, force: true}) }
})

test('다른 저장소가 받아져 있는 폴더에서는 이어 하지 않는다', () => {
  const w = world()
  try {
    git(['init', '-q'], w.folder)
    git(['remote', 'add', 'origin', join(w.remotes, 'org/shop.git')], w.folder)
    const result = w.run(['connect', ...PRODUCT, '--create'])
    assert.deepEqual([result.status, result.out.code], [1, 'NOT_EMPTY'])
  } finally { rmSync(w.base, {recursive: true, force: true}) }
})

test('받아 오기 전에 멈춘 폴더에서 이어 하면 원격 브랜치를 체크아웃한다', () => {
  const w = world()
  try {
    seedRemote(w, 'shop-plan', {'README.md': 'x\n'})
    git(['init', '-q', '-b', 'main'], w.folder)
    git(['remote', 'add', 'origin', join(w.remotes, 'org/shop-plan.git')], w.folder)
    const result = w.run(['connect', ...PRODUCT, '--init'])
    assert.equal(result.status, 0, result.stderr + JSON.stringify(result.out))
    assert.ok(existsSync(join(w.folder, 'README.md')), '원격 내용 위에 초기화한다')
  } finally { rmSync(w.base, {recursive: true, force: true}) }
})

test('기본 브랜치가 main이 아닌 저장소는 --init이어도 초기화하지 않는다', () => {
  const w = world()
  try {
    seedRemote(w, 'shop-plan', {'README.md': 'x\n'}, 'master')
    const result = w.run(['connect', ...PRODUCT, '--init'])
    assert.equal(result.status, 1)
    assert.equal(result.out.code, 'BRANCH_NOT_MAIN')
  } finally { rmSync(w.base, {recursive: true, force: true}) }
})

test('기준 브랜치가 제품에 없으면 아무것도 만들기 전에 멈춘다', () => {
  const w = world()
  try {
    const result = w.run(['connect', ...PRODUCT, '--create', '--base-branch', 'release'])
    assert.equal(result.status, 1)
    assert.deepEqual([result.out.code, result.out.defaultBranch], ['NO_BASE_BRANCH', 'develop'])
    assert.equal(existsSync(join(w.remotes, 'org/shop-plan.git')), false)
    const ok = w.run(['connect', ...PRODUCT, '--create', '--base-branch', 'develop'])
    assert.equal(ok.status, 0, ok.stderr)
  } finally { rmSync(w.base, {recursive: true, force: true}) }
})

test('이름은 있는데 볼 권한이 없으면(만들기 422) 접근 요청 문구를 낸다(exit 4)', () => {
  const w = world()
  try {
    const result = w.run(['connect', ...PRODUCT, '--create'], {FAKE_GH_HIDDEN: 'shop-plan'})
    assert.equal(result.status, 4)
    assert.equal(result.out.code, 'EXISTS_NO_ACCESS')
    assert.match(result.out.request, /쓰기 권한으로 추가/)
  } finally { rmSync(w.base, {recursive: true, force: true}) }
})

test('제품 클론이 바뀌어 있으면 sync는 최신화하지 않는다', () => {
  const w = world()
  try {
    assert.equal(w.run(['connect', ...PRODUCT, '--create']).status, 0)
    writeFileSync(join(w.folder, 'product/app/page.tsx'), 'changed\n')
    const result = w.run(['sync'])
    assert.equal(result.status, 1)
    assert.equal(result.out.code, 'PRODUCT_MODIFIED')
    assert.match(result.out.changes.join('\n'), /app\/page\.tsx/)
    // 클론 안에서 커밋해 작업 트리를 깨끗이 해도 멈춘다.
    git(['commit', '-q', '-am', 'local'], join(w.folder, 'product'))
    const committed = w.run(['sync'])
    assert.deepEqual([committed.status, committed.out.code], [1, 'PRODUCT_MODIFIED'])
    assert.match(committed.out.changes.join('\n'), /원격 브랜치에 없음/)
  } finally { rmSync(w.base, {recursive: true, force: true}) }
})

test('--help는 사용법을 보이고 아무것도 하지 않는다', () => {
  const result = spawnSync(process.execPath, [script, '--help'], {encoding: 'utf8'})
  assert.equal(result.status, 0)
  assert.match(result.stdout, /사용법/)
})
