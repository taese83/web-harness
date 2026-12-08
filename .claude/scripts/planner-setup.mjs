#!/usr/bin/env node
// planner-setup.mjs — 기획자 모드의 준비: PC 점검, 기획 저장소 연결(찾기·만들기·초기화), 제품 기준 브랜치 당겨오기.
//
// 기획자는 빈 폴더를 열고 제품 저장소 주소만 준다. 기획 저장소는 제품과 같은 owner의 `<제품>-plan`이다 — 있으면 받아오고
// (기획자 여럿이 같은 저장소를 쓰게), 없으면 `--create`가 있을 때만 만든다. 이미 있는데 기획 저장소 표지가 없으면 `--init`이
// 있을 때만 초기화해 main에 올린다. 두 flag는 기획자 확인을 뜻하므로 승인 훅(enforce-human-approval)이 사용자 확인을 거치게 한다.
// 만들 권한이 없으면 **개인 계정으로 우회하지 않고** 개발 리드에게 보낼 요청 문구를 내고 멈춘다(docs/planner-mode-design.md §3).
// 기준 브랜치는 아무것도 만들기 전에 제품 저장소에 있는지 확인한다. 제품 클론 `product/`는 push 주소를 막아 둔다(읽기 전용 —
// 훅이 쓰기를 막고, sync는 클론이 바뀌어 있으면 멈춘다).
//
// 사용법:
//   node .claude/scripts/planner-setup.mjs doctor  [--project-root <dir>] [--product <url>] [--base-branch <name>] [--json]
//   node .claude/scripts/planner-setup.mjs connect --product <url> [--base-branch <name>] [--create] [--init] [--project-root <dir>] [--json]
//   node .claude/scripts/planner-setup.mjs sync    [--project-root <dir>] [--json]
// 종료 코드: 0 = 완료, 1 = 준비물 부족·실패, 2 = 사용법 오류,
//            3 = 기획 저장소가 없다(만들지 물어야 한다 — `--create`로 다시),
//            4 = 만들거나 볼 권한이 없다(요청 문구를 전한다),
//            5 = 기획 저장소는 있는데 초기화되지 않았다(초기화할지 물어야 한다 — `--init`으로 다시).
import {spawnSync} from 'node:child_process'
import {existsSync, readFileSync, readdirSync, writeFileSync} from 'node:fs'
import {join, resolve} from 'node:path'
import {answerHelp} from './cli-help-lib.mjs'
import {DEFAULT_BASE_BRANCH, PLANNER_KIND, PLANNER_MARKER, PRODUCT_DIR, parseProductUrl, planRepoName, productChanges, readPlannerSource} from './planner-lib.mjs'

answerHelp(import.meta.url)

const argv = process.argv.slice(2)
const command = argv[0]
const option = name => { const at = argv.indexOf(name); return at === -1 ? null : argv[at + 1] ?? null }
const flag = name => argv.includes(name)
const json = flag('--json')
const root = resolve(option('--project-root') ?? '.')
const PUSH_DISABLED = 'DISABLED — 기획 저장소의 제품 클론은 읽기 전용입니다'

const finish = (code, result, lines) => {
  process.stdout.write(json ? `${JSON.stringify(result, null, 2)}\n` : `${lines.join('\n')}\n`)
  process.exit(code)
}
const usage = message => { process.stderr.write(`${message}\n사용법: planner-setup.mjs doctor|connect|sync … (--help)\n`); process.exit(2) }
const lastLine = text => String(text).trim().split('\n').at(-1)

const run = (cmd, args, options = {}) => {
  const result = spawnSync(cmd, args, {encoding: 'utf8', ...options, env: {...process.env, GIT_TERMINAL_PROMPT: '0', ...options.env}})
  return {ok: result.status === 0 && !result.error, status: result.status, stdout: result.stdout ?? '', stderr: (result.stderr ?? '') + (result.error ? String(result.error.message) : '')}
}
const git = (args, cwd = root) => run('git', args, {cwd})
const ghStatus = stderr => (/HTTP 404|Not Found/i.test(stderr) ? 404 : /HTTP 403|forbidden|must be an? (?:admin|owner)/i.test(stderr) ? 403 : /HTTP 422|already exists|name already/i.test(stderr) ? 422 : null)
const ghJson = args => {
  const result = run('gh', args)
  if (!result.ok) return {ok: false, status: ghStatus(result.stderr), stderr: result.stderr}
  try { return {ok: true, data: JSON.parse(result.stdout)} } catch { return {ok: false, status: null, stderr: 'gh 응답을 읽지 못했다'} }
}
const repoApi = (product, owner, repo) => ghJson(['api', '--hostname', product.host, `repos/${owner}/${repo}`])
const branchExists = (product, branch) => ghJson(['api', '--hostname', product.host, `repos/${product.owner}/${product.repo}/branches/${encodeURIComponent(branch)}`])

// ---------------------------------------------------------------- doctor

const doctor = () => {
  const source = readPlannerSource(root)
  const product = option('--product') ? parseProductUrl(option('--product')) : source?.product ?? null
  const baseBranch = option('--base-branch') ?? source?.baseBranch ?? DEFAULT_BASE_BRANCH
  const checks = []
  const add = (item, ok, detail, guide) => checks.push({item, ok, detail, ...(ok ? {} : {guide})})
  const gitVersion = run('git', ['--version'])
  add('git', gitVersion.ok, gitVersion.stdout.trim() || '없음', 'git을 설치하세요 — macOS는 터미널에서 `xcode-select --install`, Windows는 https://git-scm.com 에서 받습니다.')
  const major = Number(process.versions.node.split('.')[0])
  add('node', major >= 20, `v${process.versions.node}`, 'node 20 이상이 필요합니다 — https://nodejs.org 에서 LTS를 설치하세요.')
  const ghVersion = run('gh', ['--version'])
  add('gh', ghVersion.ok, ghVersion.ok ? ghVersion.stdout.split('\n')[0] : '없음', 'GitHub CLI(gh)를 설치하세요 — https://cli.github.com (macOS: `brew install gh`).')
  if (ghVersion.ok && product) {
    const auth = run('gh', ['auth', 'status', '--hostname', product.host])
    add(`회사 GitHub 로그인(${product.host})`, auth.ok, auth.ok ? '로그인됨' : '로그인 안 됨', `터미널에서 \`gh auth login --hostname ${product.host}\`을 실행하세요.`)
    if (auth.ok && gitVersion.ok) {
      // gh 로그인과 git 자격 증명은 따로다 — 실제로 제품 저장소의 기준 브랜치를 git으로 읽어 본다.
      const info = repoApi(product, product.owner, product.repo)
      const url = info.ok ? info.data.clone_url : `https://${product.host}/${product.owner}/${product.repo}.git`
      const remote = run('git', ['ls-remote', '--exit-code', '--heads', url, baseBranch])
      add(`git으로 제품 저장소 읽기(${baseBranch})`, remote.ok, remote.ok ? '읽힘' : remote.status === 2 ? `${baseBranch} 브랜치가 없음` : '읽지 못함',
        remote.status === 2
          ? `제품 저장소에 ${baseBranch} 브랜치가 없습니다 — 기준 브랜치 이름을 개발 리드에게 확인하고 --base-branch로 알려 주세요.`
          : `터미널에서 \`gh auth setup-git --hostname ${product.host}\`을 실행해 git이 같은 로그인을 쓰게 하세요. 그래도 안 되면 제품 저장소 읽기 권한을 확인하세요.`)
    }
  }
  const missing = checks.filter(check => !check.ok)
  const lines = checks.map(check => `${check.ok ? '✓' : '✗'} ${check.item} — ${check.detail}${check.ok ? '' : `\n    → ${check.guide}`}`)
  if (!product) lines.push('· 제품 저장소 주소를 아직 모릅니다 — 회사 GitHub 로그인은 주소를 받은 뒤 확인합니다.')
  finish(missing.length === 0 ? 0 : 1, {ok: missing.length === 0, checks, productKnown: Boolean(product)}, lines)
}

// ---------------------------------------------------------------- connect

const IGNORE_LINES = [`/${PRODUCT_DIR}/`, '/.claude/settings.local.json']

const writeInitialFiles = (product, productInfo, planInfo, baseBranch) => {
  const source = {
    kind: PLANNER_KIND,
    product: {host: product.host, owner: product.owner, repo: product.repo, url: productInfo.html_url ?? `https://${product.host}/${product.owner}/${product.repo}`},
    planRepo: {owner: product.owner, repo: planRepoName(product.repo), url: planInfo.html_url ?? null},
    baseBranch,
  }
  writeFileSync(join(root, PLANNER_MARKER), `${JSON.stringify(source, null, 2)}\n`)
  // 있는 .gitignore는 지우지 않고 빠진 줄만 덧붙인다.
  const ignorePath = join(root, '.gitignore')
  const current = existsSync(ignorePath) ? readFileSync(ignorePath, 'utf8') : ''
  const missing = IGNORE_LINES.filter(line => !current.split('\n').map(text => text.trim()).includes(line))
  if (missing.length > 0) {
    const prefix = current && !current.endsWith('\n') ? '\n' : ''
    writeFileSync(ignorePath, `${current}${prefix}# 기획자 모드 — 제품 클론(읽기 전용)과 개인 설정은 커밋하지 않는다\n${missing.join('\n')}\n`)
  }
  return source
}

const cloneProduct = (source, productInfo) => {
  const productRoot = join(root, PRODUCT_DIR)
  if (!existsSync(join(productRoot, '.git'))) {
    const url = productInfo?.clone_url ?? `https://${source.product.host}/${source.product.owner}/${source.product.repo}.git`
    const result = run('git', ['clone', '--quiet', '--branch', source.baseBranch, '--single-branch', url, PRODUCT_DIR], {cwd: root})
    if (!result.ok && /Remote branch .* not found|not found in upstream/i.test(result.stderr)) return {ok: false, code: 'NO_BASE_BRANCH', detail: `제품 저장소에 ${source.baseBranch} 브랜치가 없습니다.`}
    if (!result.ok) return {ok: false, code: 'CLONE_FAILED', detail: lastLine(result.stderr)}
  }
  // push 주소를 막아 둔다 — 문자열로 판정하는 훅과 별개로, 제품 원격에는 이 클론에서 아무것도 올라가지 않는다.
  git(['remote', 'set-url', '--push', 'origin', PUSH_DISABLED], productRoot)
  return {ok: true}
}

// `.claude/` 같은 설정 폴더가 있어도 받을 수 있게 clone 대신 init + fetch로 받는다.
const fetchPlanRepo = (cloneUrl, defaultBranch) => {
  for (const step of [['init', '-q'], ['remote', 'add', 'origin', cloneUrl], ['fetch', '-q', 'origin']]) {
    const result = git(step)
    if (!result.ok) return {ok: false, detail: lastLine(result.stderr)}
  }
  const branches = git(['for-each-ref', '--format=%(refname:strip=3)', 'refs/remotes/origin']).stdout.split('\n').filter(Boolean)
  if (branches.length === 0) {
    git(['checkout', '-q', '-b', 'main'])
    return {ok: true, empty: true, branch: 'main'}
  }
  const branch = [defaultBranch, 'main'].find(name => name && branches.includes(name)) ?? branches[0]
  const checkout = git(['checkout', '-q', '-b', branch, '--track', `origin/${branch}`])
  return checkout.ok ? {ok: true, empty: false, branch} : {ok: false, detail: lastLine(checkout.stderr)}
}

// 이미 받아 둔 기획 저장소에서 이어 한다 — origin이 다르면 다른 저장소가 있는 폴더라 손대지 않는다.
const resumePlanRepo = cloneUrl => {
  const origin = git(['remote', 'get-url', 'origin']).stdout.trim()
  if (origin !== cloneUrl) finish(1, {ok: false, code: 'NOT_EMPTY', origin}, ['이 폴더에는 다른 git 저장소가 있습니다 — 새 빈 폴더를 열고 다시 실행하세요.'])
  const fetched = git(['fetch', '-q', 'origin'])
  if (!fetched.ok) return {ok: false, detail: lastLine(fetched.stderr)}
  // 앞선 실행이 받아 오기 전에 멈췄으면 HEAD가 비어 있다 — 원격에 브랜치가 있으면 처음 받을 때처럼 체크아웃한다.
  const remotes = git(['for-each-ref', '--format=%(refname:strip=3)', 'refs/remotes/origin']).stdout.split('\n').filter(name => name && name !== 'HEAD')
  if (!git(['rev-parse', '--verify', '-q', 'HEAD']).ok && remotes.length > 0) {
    const pick = remotes.includes('main') ? 'main' : remotes[0]
    const checkout = git(['checkout', '-q', '-B', pick, '--track', `origin/${pick}`])
    if (!checkout.ok) return {ok: false, detail: lastLine(checkout.stderr)}
  }
  const branch = git(['symbolic-ref', '--short', 'HEAD']).stdout.trim()
  return {ok: true, empty: !git(['rev-parse', '--verify', '-q', 'HEAD']).ok, branch}
}

const requestText = (product, planName, kind) => kind === 'access'
  ? `${product.host}의 ${product.owner}에 있는 기획 저장소 「${planName}」에 저를 쓰기 권한으로 추가해 주세요. 제품 저장소 ${product.repo}의 기획 문서를 관리하는 저장소입니다(web-harness 기획자 모드).`
  : `${product.host}의 ${product.owner} 조직에 비공개 저장소 「${planName}」을 만들어 주시고, 저에게 쓰기 권한을 주세요. 제품 저장소 ${product.repo}의 기획 문서를 관리하는 저장소입니다(web-harness 기획자 모드).`

const connect = () => {
  const product = parseProductUrl(option('--product'))
  if (!product) usage('--product <제품 저장소 주소>가 필요하다 (예: https://github.example.com/org/shop)')
  const planName = planRepoName(product.repo)
  const planFull = `${product.host}/${product.owner}/${planName}`
  const existing = readPlannerSource(root)
  if (existing) {
    if (existing.product?.owner !== product.owner || existing.product?.repo !== product.repo || existing.product?.host !== product.host) {
      finish(1, {ok: false, code: 'OTHER_PRODUCT', connected: existing.product}, [`이 폴더는 이미 다른 제품(${existing.product?.host}/${existing.product?.owner}/${existing.product?.repo})의 기획 저장소입니다.`])
    }
    const productInfo = repoApi(product, product.owner, product.repo)
    const cloned = cloneProduct(existing, productInfo.ok ? productInfo.data : null)
    if (!cloned.ok) finish(1, {ok: false, ...cloned}, [cloned.detail])
    finish(0, {ok: true, status: 'ALREADY_CONNECTED', planRepo: planFull}, [`이미 연결된 기획 저장소입니다(${planFull}). 제품 클론: ${PRODUCT_DIR}/`])
  }
  // 앞선 connect가 기획 저장소를 받아 놓고 초기화 확인(exit 5)에서 멈췄으면 이어서 한다 — origin이 같은 저장소일 때만(아래).
  const resuming = existsSync(join(root, '.git'))
  const visible = readdirSync(root).filter(name => !['.DS_Store', '.claude'].includes(name))
  if (visible.length > 0 && !resuming) finish(1, {ok: false, code: 'NOT_EMPTY', entries: visible.slice(0, 10)}, ['빈 폴더에서 시작해야 합니다 — 기획 저장소를 이 폴더에 받습니다. 새 빈 폴더를 열고 다시 실행하세요.'])

  const productInfo = repoApi(product, product.owner, product.repo)
  if (!productInfo.ok) {
    finish(1, {ok: false, code: 'PRODUCT_UNREACHABLE', status: productInfo.status}, [`제품 저장소 ${product.host}/${product.owner}/${product.repo}를 열 수 없습니다 — 주소와 읽기 권한, \`gh auth status --hostname ${product.host}\`을 확인하세요.`])
  }
  // 아무것도 만들기 전에 기준 브랜치를 확인한다 — 없는 브랜치로 기획 저장소를 만들면 연결할 수 없는 저장소가 남는다.
  const baseBranch = option('--base-branch') ?? DEFAULT_BASE_BRANCH
  if (!branchExists(product, baseBranch).ok) {
    const fallback = productInfo.data.default_branch
    finish(1, {ok: false, code: 'NO_BASE_BRANCH', baseBranch, defaultBranch: fallback ?? null}, [
      `제품 저장소에 ${baseBranch} 브랜치가 없습니다.${fallback ? ` 기본 브랜치는 ${fallback}입니다.` : ''}`,
      '기획의 기준으로 삼을 브랜치를 개발 리드에게 확인하고 --base-branch로 다시 실행하세요.',
    ])
  }

  let planInfo = repoApi(product, product.owner, planName)
  let created = false
  if (!planInfo.ok && planInfo.status === 404) {
    if (!flag('--create')) {
      finish(3, {ok: false, code: 'PLAN_REPO_ABSENT', planRepo: planFull}, [`기획 저장소 ${planFull}가 없거나 볼 권한이 없습니다. 비공개로 새로 만들지 기획자에게 확인한 뒤 --create로 다시 실행하세요.`])
    }
    const ownerType = productInfo.data.owner?.type
    const endpoint = ownerType === 'Organization' ? `orgs/${product.owner}/repos` : 'user/repos'
    const me = ownerType === 'Organization' ? null : ghJson(['api', '--hostname', product.host, 'user'])
    const allowed = ownerType === 'Organization' || (me?.ok && me.data.login === product.owner)
    const made = allowed
      ? ghJson(['api', '--hostname', product.host, '-X', 'POST', endpoint, '-f', `name=${planName}`, '-F', 'private=true', '-f', `description=${product.repo} 기획 저장소 (web-harness 기획자 모드)`])
      : {ok: false, status: 403, stderr: ''}
    if (!made.ok && made.status === 422) {
      // 이름이 이미 있다 — 404는 「볼 권한이 없음」이었다.
      const request = requestText(product, planName, 'access')
      finish(4, {ok: false, code: 'EXISTS_NO_ACCESS', planRepo: planFull, request}, ['기획 저장소가 이미 있지만 볼 권한이 없습니다.', '개발 리드에게 아래 문구를 보내 주세요:', '', request])
    }
    if (!made.ok && made.status === 403) {
      const request = requestText(product, planName, 'create')
      finish(4, {ok: false, code: 'NO_PERMISSION', planRepo: planFull, request}, ['기획 저장소를 만들 권한이 없습니다. 개인 계정에는 만들지 않습니다.', '개발 리드에게 아래 문구를 보내 주세요:', '', request])
    }
    if (!made.ok) finish(1, {ok: false, code: 'CREATE_FAILED', detail: lastLine(made.stderr)}, [`기획 저장소를 만들지 못했습니다: ${lastLine(made.stderr)}`])
    planInfo = made
    created = true
  } else if (!planInfo.ok && planInfo.status === 403) {
    const request = requestText(product, planName, 'access')
    finish(4, {ok: false, code: 'NO_ACCESS', planRepo: planFull, request}, ['기획 저장소를 볼 권한이 없습니다.', '개발 리드에게 아래 문구를 보내 주세요:', '', request])
  } else if (!planInfo.ok) {
    finish(1, {ok: false, code: 'PLAN_REPO_UNREADABLE', status: planInfo.status}, [`기획 저장소 ${planFull}를 확인하지 못했습니다: ${lastLine(planInfo.stderr)}`])
  }

  const cloneUrl = planInfo.data.clone_url ?? `https://${product.host}/${product.owner}/${planName}.git`
  const fetched = resuming ? resumePlanRepo(cloneUrl) : fetchPlanRepo(cloneUrl, planInfo.data.default_branch)
  if (!fetched.ok) finish(1, {ok: false, code: 'CLONE_FAILED', detail: fetched.detail}, [`기획 저장소를 받지 못했습니다: ${fetched.detail}`])

  let source = readPlannerSource(root)
  let initialized = false
  if (!source) {
    // 우리가 방금 만든 빈 저장소가 아니면 초기화는 기획자 확인 뒤에만 한다 — 같은 이름의 다른 저장소일 수 있다.
    if (!created && !flag('--init')) {
      finish(5, {ok: false, code: 'NOT_INITIALIZED', planRepo: planFull, branch: fetched.branch, empty: fetched.empty}, [
        `기획 저장소 ${planFull}는 있지만 기획자 모드로 초기화되지 않았습니다${fetched.empty ? '(빈 저장소)' : `(${fetched.branch} 브랜치에 다른 내용이 있음)`}.`,
        '이 저장소를 기획 저장소로 써도 되는지 기획자에게 확인한 뒤 --init으로 다시 실행하세요.',
      ])
    }
    if (fetched.branch !== 'main') {
      finish(1, {ok: false, code: 'BRANCH_NOT_MAIN', branch: fetched.branch}, [`기획 저장소의 기본 브랜치가 main이 아니라 ${fetched.branch}입니다 — 초기화하지 않습니다. 개발 리드에게 확인하세요.`])
    }
    source = writeInitialFiles(product, productInfo.data, planInfo.data, baseBranch)
    const steps = [
      ['add', PLANNER_MARKER, '.gitignore'],
      ['commit', '-q', '-m', `기획 저장소 초기화 — ${product.owner}/${product.repo} (${baseBranch})`],
      ['push', '-q', '-u', 'origin', 'main'],
    ]
    for (const step of steps) {
      const result = git(step)
      if (!result.ok) finish(1, {ok: false, code: 'INIT_FAILED', step: step[0], detail: result.stderr.trim()}, [`초기화 중 git ${step[0]}이 실패했습니다: ${lastLine(result.stderr)}`])
    }
    initialized = true
  }
  const cloned = cloneProduct(source, productInfo.data)
  if (!cloned.ok) finish(1, {ok: false, ...cloned}, [cloned.detail])
  const head = git(['rev-parse', 'HEAD'], join(root, PRODUCT_DIR)).stdout.trim()
  finish(0, {ok: true, status: created ? 'CREATED' : 'CLONED', initialized, planRepo: planFull, productHead: head}, [
    created ? `기획 저장소 ${planFull}를 비공개로 만들었습니다.` : `기획 저장소 ${planFull}를 받았습니다.`,
    ...(initialized ? ['source.json·.gitignore를 만들어 main에 올렸습니다.'] : []),
    `제품 ${source.baseBranch}를 ${PRODUCT_DIR}/에 받았습니다 (${head.slice(0, 7)}).`,
  ])
}

// ---------------------------------------------------------------- sync

const sync = () => {
  const source = readPlannerSource(root)
  if (!source) finish(1, {ok: false, code: 'NOT_PLANNER_REPO'}, ['기획 저장소가 아닙니다 — 먼저 connect를 실행하세요.'])
  const productRoot = join(root, PRODUCT_DIR)
  if (!existsSync(join(productRoot, '.git'))) finish(1, {ok: false, code: 'NO_PRODUCT_CLONE'}, ['제품 클론이 없습니다 — connect를 다시 실행하세요.'])
  const changes = productChanges(productRoot)
  if (changes.length > 0) {
    finish(1, {ok: false, code: 'PRODUCT_MODIFIED', changes: changes.slice(0, 20)}, [`제품 클론(${PRODUCT_DIR}/)이 바뀌어 있습니다 — 읽기 전용이어야 합니다. 최신화하지 않습니다:`, ...changes.slice(0, 20).map(line => `  ${line}`)])
  }
  const before = git(['rev-parse', 'HEAD'], productRoot).stdout.trim()
  const fetched = git(['fetch', '--quiet', 'origin', source.baseBranch], productRoot)
  if (!fetched.ok) finish(1, {ok: false, code: 'FETCH_FAILED', detail: fetched.stderr.trim()}, [`${source.baseBranch}를 받아오지 못했습니다: ${lastLine(fetched.stderr)}`])
  const moved = git(['checkout', '--quiet', '--detach', 'FETCH_HEAD'], productRoot)
  if (!moved.ok) finish(1, {ok: false, code: 'CHECKOUT_FAILED', detail: moved.stderr.trim()}, [`제품 클론을 최신으로 옮기지 못했습니다: ${lastLine(moved.stderr)}`])
  git(['remote', 'set-url', '--push', 'origin', PUSH_DISABLED], productRoot)
  const after = git(['rev-parse', 'HEAD'], productRoot).stdout.trim()
  finish(0, {ok: true, before, after, changed: before !== after}, [before === after ? `제품 ${source.baseBranch}는 그대로입니다 (${after.slice(0, 7)}).` : `제품 ${source.baseBranch}: ${before.slice(0, 7)} → ${after.slice(0, 7)}`])
}

if (command === 'doctor') doctor()
else if (command === 'connect') connect()
else if (command === 'sync') sync()
else usage(command ? `알 수 없는 명령: ${command}` : '명령이 필요하다: doctor | connect | sync')
