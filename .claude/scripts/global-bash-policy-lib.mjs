import {readdirSync, realpathSync, statSync} from 'node:fs'
import {extname, join, relative, resolve, sep} from 'node:path'
import {scanDirectoryForSensitiveEntries, SKIP_SCAN_DIRECTORIES} from './sensitive-access-policy-lib.mjs'
import {attachedWorktreeRoots} from './worktree-roots-lib.mjs'

const MAX_COMMAND_LENGTH = 8192
const MAX_TOKENS = 128
const SIMPLE_ID = /^[a-z0-9][a-z0-9-]*$/
const CAPABILITY_ID = /^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)+$/
const POSITIVE_INTEGER = /^[1-9]\d{0,5}$/

const QUALITY_CHECKS = new Set([
  'build', 'typecheck', 'lint', 'test', 'coverage', 'browser', 'audit', 'deadcode',
  'quality.lint', 'quality.typecheck', 'quality.unit',
  'vite.build', 'vite.browser', 'vite.production-mock-boundary', 'api.unit', 'api.guards',
])
const BUILT_IN_ADAPTERS = new Set(['react-vite-spa', 'vite-serverless-hybrid'])
const NETWORK_COMMANDS = new Set([
  'curl', 'wget', 'nc', 'ncat', 'netcat', 'ssh', 'scp', 'sftp', 'ftp', 'telnet',
  'rsync', 'gh', 'hub', 'npm', 'npx', 'yarn', 'bun', 'git',
])

// pnpm: 네트워크/변경 작업은 차단하고 스크립트 실행만 허용
const PNPM_NETWORK_SUBCOMMANDS = new Set([
  'install', 'i', 'add', 'remove', 'uninstall', 'un', 'update', 'up', 'upgrade',
  'publish', 'pack', 'audit', 'outdated', 'dedupe', 'prune', 'fetch', 'patch',
  'patch-commit', 'store', 'link', 'unlink', 'rebuild', 'dlx', 'create', 'init',
  'exec', 'deploy',
])

const DESTRUCTIVE_COMMANDS = new Set([
  'rm', 'mv', 'cp', 'dd', 'chmod', 'chown', 'truncate', 'tee', 'touch', 'mkdir',
  'rmdir', 'install', 'ln', 'kill', 'pkill', 'killall', 'shutdown', 'reboot',
])
// grep은 rg의 대체가 아니라 **동급 1순위**다. rg는 별도 설치가 필요한 비표준 바이너리라
// 아키텍처 불일치·미설치 환경에서 exit 127로 조용히 죽고, 그러면 verifier의 전수 검사가
// 통째로 무력화된다(실사고: x86_64 rg + arm64 호스트에서 모든 subagent content 검색 불가).
// POSIX grep은 어디에나 있으므로 검색 능력이 단일 바이너리에 의존하지 않게 한다.
const READ_COMMANDS = new Set(['pwd', 'ls', 'cat', 'head', 'tail', 'wc', 'rg', 'grep'])
const SECRET_SEGMENTS = new Set([
  'secret', 'secrets', '.secret', '.secrets', 'credential', 'credentials',
  '.credentials', '.git', '.ssh', '.aws', '.azure', '.docker', '.gnupg', '.kube',
])
const SECRET_BASENAMES = new Set([
  '.dev.vars', '.npmrc', '.netrc', '.pypirc', '.git-credentials', 'credentials.json',
  'service-account.json', 'id_rsa', 'id_ed25519', 'id_ecdsa', 'id_dsa',
])
const SAFE_ENV_TEMPLATES = new Set(['.env.example', '.env.sample', '.env.template'])
const SECRET_EXTENSIONS = new Set(['.pem', '.key', '.p12', '.pfx', '.jks', '.keystore'])

class PolicyError extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
  }
}

const allow = (code, reason) => ({allowed: true, code, reason})
const deny = (code, reason) => ({allowed: false, code, reason})
const fail = (code, message) => { throw new PolicyError(code, message) }

const isInside = (root, target) => {
  const path = relative(root, target)
  return path === '' || (path !== '..' && !path.startsWith(`..${sep}`))
}

const hasSecretSegment = relativePath => {
  const segments = relativePath.split(/[\\/]+/).filter(Boolean).map(part => part.toLowerCase())
  return segments.some((segment, index) => {
    if (SECRET_SEGMENTS.has(segment) || SECRET_BASENAMES.has(segment)) return true
    if (segment === '.env') return true
    if (segment.startsWith('.env.') && !SAFE_ENV_TEMPLATES.has(segment)) return true
    if (index === segments.length - 1 && SECRET_EXTENSIONS.has(extname(segment))) return true
    return false
  })
}

const realDirectory = (candidate, label) => {
  let real
  try {
    real = realpathSync(candidate)
  } catch {
    fail('DENY_CONTEXT', `${label} does not exist.`)
  }
  if (!statSync(real).isDirectory()) fail('DENY_CONTEXT', `${label} must be a directory.`)
  return real
}

// 같은 저장소의 git worktree는 같은 신뢰 경계다 — cwd가 worktree 안이면 그 체크아웃이 프로젝트 root이고, 읽기는 세션 root·다른 worktree에도 열린다.
const createContext = (input, environment, processCwd) => {
  const projectCandidate = resolve(environment.CLAUDE_PROJECT_DIR ?? input.cwd ?? processCwd)
  const sessionRoot = realDirectory(projectCandidate, 'Project root')
  const cwdCandidate = resolve(input.tool_input?.cwd ?? input.cwd ?? sessionRoot)
  const cwd = realDirectory(cwdCandidate, 'Bash working directory')
  const worktrees = attachedWorktreeRoots(sessionRoot)
  const projectRoot = worktrees.filter(root => isInside(root, cwd)).sort((a, b) => b.length - a.length)[0] ?? sessionRoot
  if (!isInside(projectRoot, cwd)) fail('DENY_PATH_OUTSIDE', 'Bash working directory is outside the project root.')
  return {projectRoot, cwd, roots: [...new Set([projectRoot, sessionRoot, ...worktrees])]}
}
const containingRoot = (context, target) =>
  (context.roots ?? [context.projectRoot]).filter(root => isInside(root, target)).sort((a, b) => b.length - a.length)[0] ?? null

const readablePath = (value, context, kind = 'any') => {
  if (typeof value !== 'string' || value.length === 0 || value === '-') {
    fail('DENY_ARGUMENTS', 'Read commands require an explicit filesystem path and may not read stdin.')
  }
  const absolute = resolve(context.cwd, value)
  const lexicalRoot = containingRoot(context, absolute)
  if (!lexicalRoot) fail('DENY_PATH_OUTSIDE', `Path is outside the project root: ${value}`)
  const lexicalRelative = relative(lexicalRoot, absolute)
  if (hasSecretSegment(lexicalRelative)) fail('DENY_SECRET_PATH', `Secret-bearing path is blocked: ${value}`)

  let real
  try {
    real = realpathSync(absolute)
  } catch {
    fail('DENY_PATH_MISSING', `Read target does not exist: ${value}`)
  }
  const realRoot = containingRoot(context, real)
  if (!realRoot) fail('DENY_PATH_OUTSIDE', `Path resolves outside the project root: ${value}`)
  const realRelative = relative(realRoot, real)
  if (hasSecretSegment(realRelative)) fail('DENY_SECRET_PATH', `Secret-bearing path is blocked: ${value}`)
  const stat = statSync(real)
  if (stat.isFile() && stat.size > 5 * 1024 * 1024) fail('DENY_FILE_TOO_LARGE', `Read target exceeds 5 MiB: ${value}`)
  if (kind === 'file' && !stat.isFile()) fail('DENY_ARGUMENTS', `Expected a regular file: ${value}`)
  if (kind === 'directory' && !stat.isDirectory()) fail('DENY_ARGUMENTS', `Expected a directory: ${value}`)
  return real
}

export const tokenizeSimpleCommand = command => {
  if (typeof command !== 'string' || command.trim() === '') fail('DENY_INPUT', 'Bash requires a non-empty command string.')
  if (command.length > MAX_COMMAND_LENGTH) fail('DENY_INPUT', 'Bash command exceeds the policy length limit.')

  const tokens = []
  let token = ''
  let tokenActive = false
  let quote = null
  const finishToken = () => {
    if (!tokenActive) return
    tokens.push(token)
    if (tokens.length > MAX_TOKENS) fail('DENY_INPUT', 'Bash command has too many arguments.')
    token = ''
    tokenActive = false
  }

  for (let index = 0; index < command.length; index += 1) {
    const character = command[index]
    const code = character.charCodeAt(0)
    if (character === '\n' || character === '\r' || character === '\0' || (code < 32 && character !== '\t')) {
      fail('DENY_COMPOUND_SYNTAX', 'Control characters and multiline commands are blocked.')
    }
    if (quote === "'") {
      if (character === "'") quote = null
      else token += character
      tokenActive = true
      continue
    }
    if (quote === '"') {
      if (character === '"') quote = null
      // 큰따옴표 안 `\`는 뒤 글자가 `$` `` ` `` `"` `\` 일 때만 이스케이프다 — 그 밖(`"a\|b"`·`"it\("`)은 bash가 `\`를 글자 그대로 넘기므로 같은 토큰을 만든다.
      else if (character === '\\' && command.charCodeAt(index + 1) > 32 && !'$`"\\'.includes(command[index + 1])) {
        token += character + command[index + 1]
        index += 1
      } else if (character === '$' || character === '`' || character === '\\') {
        fail('DENY_SHELL_EXPANSION', 'Expansion and escape syntax inside double quotes is blocked.')
      } else token += character
      tokenActive = true
      continue
    }
    if (character === "'" || character === '"') {
      quote = character
      tokenActive = true
    } else if (character === ' ' || character === '\t') {
      finishToken()
    } else if (';&|<>'.includes(character)) {
      fail('DENY_COMPOUND_SYNTAX', 'Pipelines, redirections, and compound shell commands are blocked.')
    } else if ('$`\\'.includes(character)) {
      fail('DENY_SHELL_EXPANSION', 'Shell expansion and escape syntax is blocked.')
    } else if ('(){}*?[]~#!'.includes(character)) {
      fail('DENY_AMBIGUOUS_SYNTAX', 'Globbing, subshell, brace, comment, and history syntax is blocked; quote literal data.')
    } else {
      token += character
      tokenActive = true
    }
  }
  if (quote) fail('DENY_AMBIGUOUS_SYNTAX', 'Unterminated shell quote is blocked.')
  finishToken()
  if (tokens.length === 0) fail('DENY_INPUT', 'Bash requires a command.')
  return tokens
}

const requireNoUnexpectedToolInput = toolInput => {
  const allowedKeys = new Set(['command', 'description', 'timeout', 'cwd'])
  for (const key of Object.keys(toolInput)) {
    if (!allowedKeys.has(key)) fail('DENY_INPUT', `Unsupported Bash tool input field: ${key}`)
  }
  if (
    toolInput.timeout !== undefined &&
    (!Number.isInteger(toolInput.timeout) || toolInput.timeout < 1 || toolInput.timeout > 600_000)
  ) fail('DENY_INPUT', 'Bash timeout must be an integer from 1 to 600000 milliseconds.')
}

const validateLs = (args, context) => {
  const allowedFlags = new Set(['-a', '-A', '-l', '-1', '-d', '-la', '-al'])
  let optionsEnded = false
  const paths = []
  for (const arg of args) {
    if (!optionsEnded && arg === '--') optionsEnded = true
    else if (!optionsEnded && arg.startsWith('-')) {
      if (!allowedFlags.has(arg)) fail('DENY_ARGUMENTS', `Unsupported ls option: ${arg}`)
    } else paths.push(arg)
  }
  if (paths.length > 16) fail('DENY_ARGUMENTS', 'ls path count exceeds the policy limit.')
  for (const path of paths) readablePath(path, context)
}

const validateFileReader = (command, args, context) => {
  let optionsEnded = false
  const paths = []
  for (const arg of args) {
    if (!optionsEnded && arg === '--') optionsEnded = true
    else if (!optionsEnded && arg.startsWith('-')) fail('DENY_ARGUMENTS', `${command} options are not allowed.`)
    else paths.push(arg)
  }
  if (paths.length === 0 || paths.length > 16) fail('DENY_ARGUMENTS', `${command} requires 1-16 regular files.`)
  for (const path of paths) readablePath(path, context, 'file')
}

const validateHeadOrTail = (command, args, context) => {
  const paths = []
  let index = 0
  let optionsEnded = false
  while (index < args.length) {
    const arg = args[index]
    if (!optionsEnded && arg === '--') {
      optionsEnded = true
      index += 1
    } else if (!optionsEnded && (arg === '-n' || arg === '--lines')) {
      const value = args[index + 1]
      if (!POSITIVE_INTEGER.test(value ?? '') || Number(value) > 1000) fail('DENY_ARGUMENTS', `${command} line count must be 1-1000.`)
      index += 2
    } else if (!optionsEnded && arg.startsWith('--lines=')) {
      const value = arg.slice('--lines='.length)
      if (!POSITIVE_INTEGER.test(value) || Number(value) > 1000) fail('DENY_ARGUMENTS', `${command} line count must be 1-1000.`)
      index += 1
    } else if (!optionsEnded && arg.startsWith('-')) {
      fail('DENY_ARGUMENTS', `Unsupported ${command} option: ${arg}`)
    } else {
      paths.push(arg)
      index += 1
    }
  }
  if (paths.length === 0 || paths.length > 16) fail('DENY_ARGUMENTS', `${command} requires 1-16 regular files.`)
  for (const path of paths) readablePath(path, context, 'file')
}

const validateWc = (args, context) => {
  const allowedFlags = new Set(['-l', '-w', '-c', '-m', '-lw', '-wl', '--lines', '--words', '--bytes', '--chars'])
  let optionsEnded = false
  const paths = []
  for (const arg of args) {
    if (!optionsEnded && arg === '--') optionsEnded = true
    else if (!optionsEnded && arg.startsWith('-')) {
      if (!allowedFlags.has(arg)) fail('DENY_ARGUMENTS', `Unsupported wc option: ${arg}`)
    } else paths.push(arg)
  }
  if (paths.length === 0 || paths.length > 16) fail('DENY_ARGUMENTS', 'wc requires 1-16 regular files.')
  for (const path of paths) readablePath(path, context, 'file')
}

// 맥락 줄 플래그(-A/-B/-C N, 붙인 형태 -A3)는 이미 읽기로 고른 파일의 출력 줄만 늘린다 — 읽는 파일 집합은 그대로다.
const CONTEXT_FLAGS = new Set(['-A', '-B', '-C'])
const ATTACHED_CONTEXT_FLAG = /^-[ABC][1-9][0-9]*$/

// 재귀 검색의 보호 제외는 **마지막 포함 패턴보다 뒤에** 있어야 효력이 있다 — rg·GNU grep은 뒤에 온 패턴이 이긴다
// (`-g '!**/*secret*' -g '*.md'`는 secret-rotation.md를 다시 연다). 빠졌거나 앞에 있으면 막지 않고 명령 끝에 붙여 연다:
// 붙인 명령을 정책이 처음부터 다시 판정하고, 훅은 그 명령으로 바꿔 실행한다(updatedInput). `--` 뒤에는 붙일 수 없어 막는다.
const ineffectiveExclusions = (required, ordered, isInclude) => {
  const lastInclude = ordered.reduce((last, value, index) => (isInclude(value) ? index : last), -1)
  return required.filter(value => ordered.lastIndexOf(value) <= lastInclude)
}
const failExclusions = (label, ineffective, exclusions, optionsEnded) => {
  const message = `Recursive ${label} needs these protective exclusions after any include pattern: ${ineffective.join(' ')}`
  if (optionsEnded) fail('DENY_ARGUMENTS', `${message} (place them before \`--\`)`)
  const error = new PolicyError('DENY_ARGUMENTS', message)
  error.exclusions = exclusions
  throw error
}

// 보호 제외 6종의 파일 이름 부분 — 이 이름이 트리에 하나도 없으면 제외를 붙여도 검색 결과가 같다.
const PROTECTED_NAME = /^\.env|\.(?:pem|key)$|^id_|secret|credential/i
/**
 * 보호 제외가 실제로 가릴 것이 있는가. 명령을 바꾸면(updatedInput) 자동 모드가 같은 응답의 다른 Bash 호출을 거부하므로 필요할 때만 붙인다.
 * 모르면 true다(붙인다): 걸러야 할 이름, 비밀 트리 검사가 들여다보지 않는 하위 폴더, 읽기 오류, 상한 초과. 적은 경로(심볼릭 링크 이름·파일 대상 포함)와 실제 경로의 이름도 본다.
 */
export const exclusionsMatter = (projectRoot, directories, {limit = 50_000, typed = [], cwd = projectRoot} = {}) => {
  let visited = 0
  const named = path => relative(projectRoot, path).split(sep).some(segment => PROTECTED_NAME.test(segment))
  try {
    if (typed.some(path => named(resolve(cwd, path)))) return true
    for (const start of directories) {
      if (named(start)) return true
      const pending = [start]
      while (pending.length) {
        const directory = pending.pop()
        for (const entry of readdirSync(directory, {withFileTypes: true})) {
          if (PROTECTED_NAME.test(entry.name) || SKIP_SCAN_DIRECTORIES.has(entry.name) || entry.isSymbolicLink()) return true
          if (entry.isDirectory()) pending.push(join(directory, entry.name))
          visited += 1
          if (visited > limit) return true
        }
      }
    }
  } catch { return true }
  return false
}

// 재귀 rg 검색의 보호 glob — 대상 트리 비밀 검사(denySensitiveTree)가 이름 목록으로 못 잡는 파일(*secret*·*.pem 등)의 방어
const RG_RECURSIVE_EXCLUDE_GLOBS = [
  '!**/.env*', '!**/*.pem', '!**/*.key', '!**/id_*', '!**/*secret*', '!**/*credential*',
]

// 재귀 grep이 반드시 동반해야 하는 보호 exclude.
// rg보다 요구가 **강하다**: rg는 기본적으로 hidden 파일과 .gitignore 대상을 건너뛰지만
// grep -r은 `.env`·`.git/`·`node_modules/`까지 그대로 내려간다. 따라서 파일 패턴 6종에
// 디렉터리 2종(.git — 오브젝트에 전체 히스토리와 자격증명 캐시, node_modules — 서드파티 코드)을 더한다.
const GREP_RECURSIVE_EXCLUDES = [
  '--exclude=.env*', '--exclude=*.pem', '--exclude=*.key', '--exclude=id_*',
  '--exclude=*secret*', '--exclude=*credential*',
  '--exclude-dir=.git', '--exclude-dir=node_modules',
]

// 재귀 검색 대상 트리에 비밀 경로가 있으면 막는다 — Grep 도구(sensitive-access 훅)와 **같은 판정**이다.
// exclude 패턴은 비밀 이름 전부를 덮지 못한다(.npmrc·.netrc·service-account.json 등). 출구는 비밀이 없는
// 하위 디렉터리로 대상을 좁히는 것이다.
const denySensitiveTree = (real, context) => {
  if (scanDirectoryForSensitiveEntries(context.projectRoot, real)) {
    fail('DENY_SENSITIVE_TREE_GREP', 'Recursive search target contains secret-bearing paths or symlinks; narrow it to a subdirectory without them.')
  }
}

const validateGrep = (args, context) => {
  const booleanOptions = new Set([
    '-n', '--line-number', '-i', '--ignore-case', '-l', '--files-with-matches',
    '-L', '--files-without-match', '-c', '--count', '-o', '--only-matching',
    '-E', '--extended-regexp', '-F', '--fixed-strings', '-w', '--word-regexp',
    '-v', '--invert-match', '-s', '--no-messages', '-H', '--with-filename',
    '-h', '--no-filename', '-r', '-R', '--recursive', '--dereference-recursive',
  ])
  const valueOptions = new Set(['-e', '--regexp', '-m', '--max-count', '-A', '-B', '-C'])
  // 결합 단축 플래그(-rn, -ril 등)는 실사용 기본형이다. 문자 단위로 분해해 전부 허용 집합에
  // 속할 때만 통과시킨다 — 조합을 일일이 열거하면 정당한 사용이 조용히 막힌다.
  const shortBooleanLetters = new Set(['n', 'i', 'l', 'L', 'c', 'o', 'E', 'F', 'w', 'v', 's', 'H', 'h', 'r', 'R'])
  let recursive = false
  let expressionCount = 0
  let optionsEnded = false
  const ordered = []
  const positional = []
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    if (!optionsEnded && arg === '--') {
      optionsEnded = true
    } else if (!optionsEnded && booleanOptions.has(arg)) {
      if (['-r', '-R', '--recursive', '--dereference-recursive'].includes(arg)) recursive = true
    } else if (
      !optionsEnded && /^-[a-zA-Z]{2,}$/.test(arg) &&
      [...arg.slice(1)].every(letter => shortBooleanLetters.has(letter))
    ) {
      if (arg.includes('r') || arg.includes('R')) recursive = true
    } else if (!optionsEnded && valueOptions.has(arg)) {
      const value = args[index + 1]
      if (value === undefined) fail('DENY_ARGUMENTS', `Missing value for grep option: ${arg}`)
      if (arg === '-e' || arg === '--regexp') expressionCount += 1
      if (['-m', '--max-count', '-A', '-B', '-C'].includes(arg) && !POSITIVE_INTEGER.test(value)) {
        fail('DENY_ARGUMENTS', `grep ${arg} requires a positive integer.`)
      }
      index += 1
    } else if (!optionsEnded && ATTACHED_CONTEXT_FLAG.test(arg)) {
      // 맥락 줄 수만 정한다
    } else if (!optionsEnded && (arg.startsWith('--exclude=') || arg.startsWith('--exclude-dir=') || arg.startsWith('--include='))) {
      ordered.push(arg)
    } else if (!optionsEnded && arg.startsWith('-') && arg !== '-') {
      fail('DENY_ARGUMENTS', `Unsupported grep option: ${arg}`)
    } else positional.push(arg)
  }
  if (expressionCount === 0 && positional.length === 0) fail('DENY_ARGUMENTS', 'grep requires a search expression.')
  const paths = expressionCount > 0 ? positional : positional.slice(1)
  if (paths.length === 0 || paths.length > 32) {
    fail('DENY_ARGUMENTS', 'grep requires 1-32 explicit paths; stdin search is blocked.')
  }
  const directories = []
  for (const path of paths) {
    const real = readablePath(path, context)
    if (statSync(real).isDirectory()) {
      denySensitiveTree(real, context)
      directories.push(real)
    }
  }
  const hasDirectoryTarget = directories.length > 0
  if (!recursive && hasDirectoryTarget) {
    fail('DENY_ARGUMENTS', 'grep on a directory requires -r; otherwise pass regular files.')
  }
  // exclude가 방어하는 것은 **트리를 걸어 들어가며 만나는 파일**이다. 대상이 정규 파일뿐이면
  // `readablePath`가 이미 비밀 경로·루트 밖·크기를 전부 검증했으므로 exclude가 막을 것이 없다.
  // rg 쪽은 이미 `hasDirectoryTarget`으로 좁혀 있었다 — 두 검색기를 같은 판정으로 맞춘다.
  if (recursive && hasDirectoryTarget) {
    const ineffective = ineffectiveExclusions(GREP_RECURSIVE_EXCLUDES, ordered, value => value.startsWith('--include='))
    if (ineffective.length > 0 && exclusionsMatter(context.projectRoot, directories, {typed: paths, cwd: context.cwd})) failExclusions('grep', ineffective, ineffective, optionsEnded)
  }
}

const validateRg = (args, context) => {
  const booleanOptions = new Set([
    '--files', '-F', '--fixed-strings', '-n', '--line-number', '--no-heading',
    '-i', '--ignore-case', '-s', '--case-sensitive', '-S', '--smart-case',
    '-w', '--word-regexp', '-v', '--invert-match', '--no-messages',
    '-l', '--files-with-matches', '-c', '--count', '-o', '--only-matching',
  ])
  const valueOptions = new Set(['-e', '--regexp', '-g', '--glob', '-t', '--type', '-T', '--type-not', '-m', '--max-count', ...CONTEXT_FLAGS])
  let filesMode = false
  let expressionCount = 0
  let optionsEnded = false
  const globValues = []
  const expressions = []
  let fixedStrings = false
  const positional = []
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    if (!optionsEnded && arg === '--') optionsEnded = true
    else if (!optionsEnded && booleanOptions.has(arg)) {
      if (arg === '--files') filesMode = true
      if (arg === '-F' || arg === '--fixed-strings') fixedStrings = true
    } else if (!optionsEnded && valueOptions.has(arg)) {
      const value = args[index + 1]
      if (value === undefined) fail('DENY_ARGUMENTS', `Missing value for rg option: ${arg}`)
      if (arg === '-e' || arg === '--regexp') { expressionCount += 1; expressions.push(value) }
      if (arg === '-g' || arg === '--glob') globValues.push(value)
      if ((arg === '-m' || arg === '--max-count') && !POSITIVE_INTEGER.test(value)) fail('DENY_ARGUMENTS', 'rg max-count must be a positive integer.')
      if (CONTEXT_FLAGS.has(arg) && !POSITIVE_INTEGER.test(value)) fail('DENY_ARGUMENTS', `rg ${arg} requires a positive integer.`)
      index += 1
    } else if (!optionsEnded && ATTACHED_CONTEXT_FLAG.test(arg)) {
      // 맥락 줄 수만 정한다
    } else if (!optionsEnded && arg.startsWith('-')) {
      fail('DENY_ARGUMENTS', `Unsupported rg option: ${arg}`)
    } else positional.push(arg)
  }
  if (filesMode) {
    if (expressionCount > 0) fail('DENY_ARGUMENTS', 'rg --files may not include search expressions.')
    for (const path of positional) readablePath(path, context)
    return
  }
  const paths = expressionCount > 0 ? positional : positional.slice(1)
  if (expressionCount === 0 && positional.length === 0) fail('DENY_ARGUMENTS', 'rg requires a search expression.')
  if (expressionCount === 0) expressions.push(positional[0])
  if (paths.length === 0 || paths.length > 32) {
    fail('DENY_ARGUMENTS', 'rg content search requires 1-32 explicit paths.')
  }
  // rg 정규식의 대체는 `|`다 — `\|`는 글자 `|`라 조용히 0건이 된다(GNU grep BRE 습관). 빈 결과를 "없음"으로 읽지 않게 막는다.
  if (!fixedStrings && expressions.some(pattern => pattern.includes('\\|'))) {
    fail('DENY_ARGUMENTS', "rg alternation is a bare | — \\| matches a literal pipe; write 'a|b' or repeat -e (use -F to search a literal pipe).")
  }
  // 디렉터리 대상(재귀 검색)은 가릴 것이 있으면 보호 glob이 효력 있게(마지막 포함 glob 뒤) 붙어야 연다. hidden·ignore 해제 옵션은 allowlist 밖이다.
  const directories = []
  for (const path of paths) {
    const real = readablePath(path, context)
    if (statSync(real).isDirectory()) {
      denySensitiveTree(real, context)
      directories.push(real)
    }
  }
  if (directories.length > 0) {
    const ineffective = ineffectiveExclusions(RG_RECURSIVE_EXCLUDE_GLOBS, globValues, glob => !RG_RECURSIVE_EXCLUDE_GLOBS.includes(glob))
    if (ineffective.length > 0 && exclusionsMatter(context.projectRoot, directories, {typed: paths, cwd: context.cwd})) {
      failExclusions('rg search', ineffective.map(glob => `-g '${glob}'`), ineffective.flatMap(glob => ['-g', glob]), optionsEnded)
    }
  }
}

const validateReadCommand = (command, args, context) => {
  if (command === 'pwd') {
    if (args.length > 0) fail('DENY_ARGUMENTS', 'pwd does not accept arguments under this policy.')
  } else if (command === 'ls') validateLs(args, context)
  else if (command === 'cat') validateFileReader(command, args, context)
  else if (command === 'head' || command === 'tail') validateHeadOrTail(command, args, context)
  else if (command === 'wc') validateWc(args, context)
  else if (command === 'rg') validateRg(args, context)
  else if (command === 'grep') validateGrep(args, context)
}

const validateWorkspaceMkdir = (args, context) => {
  const allowed = new Set([
    '_workspace/00_source',
    '_workspace/01_plan',
    '_workspace/02_design',
    '_workspace/03_dev',
    '_workspace/04_qa',
    '_workspace/RELEASE',
  ])
  if (args[0] !== '-p' || args.length !== allowed.size + 1) {
    fail('DENY_ARGUMENTS', 'mkdir is limited to the complete Web Harness workspace initialization contract.')
  }
  const requested = new Set(args.slice(1).map(value => value.split('\\').join('/').replace(/^\.\//, '')))
  if (requested.size !== allowed.size || [...allowed].some(path => !requested.has(path))) {
    fail('DENY_ARGUMENTS', 'mkdir paths do not match the Web Harness workspace initialization contract.')
  }
  for (const value of args.slice(1)) {
    const absolute = resolve(context.cwd, value)
    if (!isInside(context.projectRoot, absolute)) fail('DENY_PATH_OUTSIDE', `Workspace path is outside the project root: ${value}`)
  }
}

const exactPair = (args, option, values) =>
  args.length === 2 && args[0] === option && values.has(args[1])

const withoutDirectoryOption = (args, option, context) => {
  const indexes = args.flatMap((value, index) => value === option ? [index] : [])
  if (indexes.length === 0) return [...args]
  if (indexes.length !== 1) fail('DENY_ARGUMENTS', `${option} may be supplied once.`)
  const index = indexes[0]
  const value = args[index + 1]
  if (!value || value.startsWith('--')) fail('DENY_ARGUMENTS', `${option} requires a directory.`)
  readablePath(value, context, 'directory')
  return [...args.slice(0, index), ...args.slice(index + 2)]
}

const qualityRunnerContract = (args, context) => {
  // 사용법은 부작용 없이 답한다 — 서브에이전트가 소스를 읽어 옵션을 알아내지 않게.
  if (args.length === 1 && ['--help', '-h'].includes(args[0])) return true
  let commandArgs = withoutDirectoryOption(args, '--project', context)
  const approvalIndexes = commandArgs.flatMap((value, index) => value === '--allow-host-execution' ? [index] : [])
  if (approvalIndexes.length > 1) return false
  if (approvalIndexes.length === 1) {
    const index = approvalIndexes[0]
    commandArgs = [...commandArgs.slice(0, index), ...commandArgs.slice(index + 1)]
  }
  // 실패 위치 목록(--failure-summary)은 --check 하나에만 붙는다 — 수정할 곳을 실행기 출력에서 받는다.
  if (commandArgs.length === 3 && commandArgs[2] === '--failure-summary') commandArgs = commandArgs.slice(0, 2)
  return commandArgs.length === 0 ||
    (commandArgs.length === 1 && commandArgs[0] === '--all') ||
    exactPair(commandArgs, '--check', QUALITY_CHECKS)
}

const releaseGateContract = (args, context) => {
  const commandArgs = withoutDirectoryOption(args, '--project', context)
  return commandArgs.length === 0 ||
    (commandArgs.length === 1 && commandArgs[0] === '--write-manifest')
}

const attestationRequestContract = (args, context) => {
  if (!args.includes('--project')) return false
  const commandArgs = withoutDirectoryOption(args, '--project', context)
  return commandArgs.length === 2 &&
    commandArgs[0] === '--issuer-run-id' &&
    /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/.test(commandArgs[1])
}

const harnessDeploymentContract = (args, context) => {
  if (args.length !== 2 || args[0] !== '--target') return false
  const target = readablePath(args[1], context, 'directory')
  const offset = relative(context.projectRoot, target)
  return target !== context.projectRoot && !['.claude', '.git', '_workspace'].includes(offset.split(sep)[0])
}

const packageOperationContract = (args, context) => {
  if (!args.includes('--project')) return false
  const commandArgs = withoutDirectoryOption(args, '--project', context)
  return commandArgs.length === 2 && commandArgs[0] === '--operation' &&
    ['lockfile', 'install', 'msw-init', 'husky-init', 'git-init'].includes(commandArgs[1])
}

const gitInspectionContract = (args, context) => {
  if (!args.includes('--project') || !args.includes('--operation')) return false
  let commandArgs = withoutDirectoryOption(args, '--project', context)
  const operationIndex = commandArgs.indexOf('--operation')
  if (operationIndex === -1 || !['status', 'diff-stat', 'diff-names', 'diff', 'log', 'ls-files'].includes(commandArgs[operationIndex + 1])) return false
  const operation = commandArgs[operationIndex + 1]
  commandArgs = [...commandArgs.slice(0, operationIndex), ...commandArgs.slice(operationIndex + 2)]
  if (commandArgs.length === 0) return operation === 'status' || operation.startsWith('diff') || operation === 'log' || operation === 'ls-files'
  if (operation === 'status' || operation === 'ls-files' || commandArgs.length !== 2 || commandArgs[0] !== '--base') return false
  return /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/.test(commandArgs[1]) &&
    !commandArgs[1].includes('..') && !commandArgs[1].includes('//')
}

const previewServerContract = (args, context) => {
  if (!args.includes('--project')) return false
  const commandArgs = withoutDirectoryOption(args, '--project', context)
  if (commandArgs.length % 2 !== 0) return false
  const seen = new Set()
  for (let index = 0; index < commandArgs.length; index += 2) {
    const option = commandArgs[index]
    const value = commandArgs[index + 1]
    if (!['--port', '--idle-minutes'].includes(option) || seen.has(option)) return false
    seen.add(option)
    if (!POSITIVE_INTEGER.test(value ?? '')) return false
  }
  return true
}

// run-eval-executor.mjs — `--run|--grade|--full`은 중첩 `claude -p`(일부는 bypassPermissions)를
// 기동한다. subagent에 그 권한을 주지 않기 위해 실행하지 않는 모드만 허용한다.
const evalExecutorContract = args => {
  if (args.length === 1 && args[0] === '--list-runs') return true
  if (args.length === 2 || args.length === 3) {
    if (args[0] !== '--scenario' || !SIMPLE_ID.test(args[1] ?? '')) return false
    return args.length === 2 || args[2] === '--dry-run'
  }
  return false
}

const skillSectionContract = args => {
  if (args.length !== 3 && args.length !== 4) return false
  const catalogIndex = args.indexOf('--catalog')
  if (catalogIndex === -1 || !['project-templates', 'library-setup', 'library-catalog'].includes(args[catalogIndex + 1])) return false
  const remaining = [...args.slice(0, catalogIndex), ...args.slice(catalogIndex + 2)]
  if (remaining.length === 1) return remaining[0] === '--list'
  return remaining.length === 2 && remaining[0] === '--section' && /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(remaining[1])
}

// lock-spec은 --project-root 하나만 받는다. 경로는 읽기 가능한 디렉토리여야 한다.
// spec conformance는 --project-root + 선택적 --json.
const specConformanceContract = (args, context) => {
  const rest = args[0] === '--project-root' && args.length >= 2 ? args.slice(2) : null
  if (rest === null) return false
  readablePath(args[1], context, 'directory')
  return rest.length === 0 || (rest.length === 1 && rest[0] === '--json')
}

// 재사용 목록: --project-root 필수, --since <이전 목록 파일>과 --json은 선택. 출력은 stdout뿐이다.
const reuseInventoryContract = (args, context) => {
  if (args[0] !== '--project-root' || args.length < 2) return false
  readablePath(args[1], context, 'directory')
  const rest = args.slice(2)
  const sinceIndex = rest.indexOf('--since')
  if (sinceIndex !== -1) {
    if (!rest[sinceIndex + 1]) return false
    readablePath(rest[sinceIndex + 1], context, 'file')
    rest.splice(sinceIndex, 2)
  }
  return rest.length === 0 || (rest.length === 1 && rest[0] === '--json')
}

// 리뷰 묶음은 --project-root 하나와 선택 --base <ref>·--handoff design|development·--allow-host-execution(한 번)만 받는다.
// 쓰기는 스크립트가 고정 경로로 한정하고, 승인 flag는 승인 훅이 사람에게 묻는다.
const reviewPacketContract = (args, context) => {
  if (args[0] !== '--project-root' || args.length < 2) return false
  readablePath(args[1], context, 'directory')
  if (args.slice(2).filter(value => value === '--allow-host-execution').length > 1) return false
  const rest = args.slice(2).filter(value => value !== '--allow-host-execution')
  const seen = new Set()
  for (let index = 0; index < rest.length; index += 2) {
    const [option, value] = [rest[index], rest[index + 1]]
    if (seen.has(option) || value === undefined) return false
    seen.add(option)
    if (option === '--base') { if (!/^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/.test(value) || value.includes('..')) return false }
    else if (option === '--handoff') { if (!['design', 'development'].includes(value)) return false }
    else return false
  }
  return true
}

// Codex 교차 리뷰: --project-root와 --base <브랜치 이름>만.
const codexCrossReviewContract = (args, context) => {
  if (args.length === 3 && args[0] === '--project-root' && args[2] === '--install') { readablePath(args[1], context, 'directory'); return true }
  if (args.length !== 4 || args[0] !== '--project-root' || args[2] !== '--base') return false
  readablePath(args[1], context, 'directory')
  return /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/.test(args[3]) && !args[3].includes('..')
}

// 사용자 파일 들이기: --project-root, --from <절대 경로>(프로젝트 밖일 수 있다 — 승인 훅이 사람에게 묻는다), 선택 --as <이름>.
const importSourceContract = (args, context) => {
  if (args[0] !== '--project-root' || args.length < 4) return false
  readablePath(args[1], context, 'directory')
  const rest = args.slice(2)
  const seen = new Set()
  for (let index = 0; index < rest.length; index += 2) {
    const [option, value] = [rest[index], rest[index + 1]]
    if (seen.has(option) || value === undefined) return false
    seen.add(option)
    if (option === '--from') { if (!value.startsWith('/') || value.split('/').includes('..')) return false }
    else if (option === '--as') { if (!/^[^/\\]+$/.test(value) || value.startsWith('.')) return false }
    else return false
  }
  return seen.has('--from')
}

// 범위 넓히기: --project-root, 하나 이상의 --add <상대 경로>, --reason <한 줄>, 선택 --apply(승인 훅이 확인한다).
const widenScopeContract = (args, context) => {
  if (args[0] !== '--project-root' || args.length < 2) return false
  readablePath(args[1], context, 'directory')
  let adds = 0
  for (let index = 2; index < args.length; index += 1) {
    const option = args[index]
    if (option === '--apply') continue
    const value = args[index + 1]
    if (value === undefined) return false
    if (option === '--add') {
      if (!/^(?:\.\/)?[A-Za-z0-9_@][A-Za-z0-9_./@-]*$/.test(value) || value.split('/').includes('..')) return false
      adds += 1
    } else if (option !== '--reason') return false
    index += 1
  }
  return adds > 0
}

// shape checks는 --project-root와 --shapes(쉼표 구분)를 요구한다.
const shapeChecksContract = (args, context) => {
  if (args.length !== 4) return false
  if (args[0] !== '--project-root' || args[2] !== '--shapes') return false
  readablePath(args[1], context, 'directory')
  return /^[a-z0-9-]+(?:,[a-z0-9-]+)*$/.test(args[3])
}

const lockSpecContract = (args, context) => {
  if (args.length !== 2 || args[0] !== '--project-root') return false
  readablePath(args[1], context, 'directory')
  return true
}

const resolveProfileContract = (args, context) => {
  if (!args.includes('--project-root')) return false
  const commandArgs = withoutDirectoryOption(args, '--project-root', context)
  if (commandArgs.length % 2 !== 0) return false
  const seen = new Set()
  for (let index = 0; index < commandArgs.length; index += 2) {
    const option = commandArgs[index]
    const value = commandArgs[index + 1]
    if (!['--requested', '--provider', '--deployment', '--capability'].includes(option)) return false
    if (option !== '--capability' && seen.has(option)) return false
    seen.add(option)
    if (option === '--requested' && value !== 'auto' && !BUILT_IN_ADAPTERS.has(value)) return false
    if (option !== '--requested' && !SIMPLE_ID.test(value)) return false
  }
  return true
}

const executionPlanContract = (args, context) => {
  let remaining = [...args]
  const profileIndex = args.indexOf('--profile')
  if (profileIndex !== -1) {
    if (!BUILT_IN_ADAPTERS.has(args[profileIndex + 1])) return false
    remaining = [...remaining.slice(0, profileIndex), ...remaining.slice(profileIndex + 2)]
  }
  const profileFileIndex = remaining.indexOf('--profile-file')
  if (profileFileIndex !== -1) {
    const value = remaining[profileFileIndex + 1]
    if (!value || !value.toLowerCase().endsWith('.json')) return false
    readablePath(value, context, 'file')
    remaining = [...remaining.slice(0, profileFileIndex), ...remaining.slice(profileFileIndex + 2)]
  }
  if (profileIndex === -1 && profileFileIndex === -1) return false
  if (remaining.length === 0) return true
  if (remaining.length % 2 !== 0) return false
  for (let index = 0; index < remaining.length; index += 2) {
    if (remaining[index] !== '--target' || !CAPABILITY_ID.test(remaining[index + 1])) return false
  }
  return true
}

const designPreviewValidationContract = (args, context) => {
  const commandArgs = withoutDirectoryOption(args, '--project', context)
  if (!args.includes('--project')) return false
  if (commandArgs.length === 0) return true
  const flags = new Set(commandArgs)
  if (flags.has('--write-source-snapshot')) {
    return commandArgs.length === 1
  }
  if (flags.has('--record-approval')) {
    if (commandArgs.length !== 3 || commandArgs[0] !== '--record-approval' || commandArgs[1] !== '--approval-text') return false
    const text = commandArgs[2]
    return typeof text === 'string' && text.length > 0 && text.length <= 500 && !/[\r\n\0]/.test(text)
  }
  return commandArgs.every(argument => argument === '--json' || argument === '--allow-unapproved')
    && commandArgs.length === new Set(commandArgs).size
}

const validationScriptContract = (script, args, context) => {
  if (script === '.claude/scripts/validate-harness.mjs') return args.length === 0
  if (script === '.claude/scripts/run-quality-gates.mjs') return qualityRunnerContract(args, context)
  if (script === '.claude/scripts/deploy-harness.mjs') return harnessDeploymentContract(args, context)
  if (script === '.claude/scripts/run-package-operation.mjs') return packageOperationContract(args, context)
  if (script === '.claude/scripts/run-git-inspection.mjs') return gitInspectionContract(args, context)
  if (script === '.claude/scripts/read-skill-section.mjs') return skillSectionContract(args)
  if (script === '.claude/scripts/preview-server.mjs') return previewServerContract(args, context)
  if (script === '.claude/scripts/validate-design-preview.mjs') return designPreviewValidationContract(args, context)
  if (script === '.claude/scripts/run-eval-executor.mjs') return evalExecutorContract(args)
  if (script === '.claude/scripts/validate-release-gate.mjs') return releaseGateContract(args, context)
  if (script === '.claude/scripts/prepare-quality-attestation.mjs') return attestationRequestContract(args, context)
  if (script === '.claude/scripts/validate-toolchain.mjs') return args.length === 0 || (args.length === 1 && args[0] === '--json')
  if (script === '.claude/scripts/validate-artifact-sharding.mjs') {
    const commandArgs = withoutDirectoryOption(args, '--project', context)
    return args.includes('--project') && (commandArgs.length === 0 || (commandArgs.length === 1 && commandArgs[0] === '--json'))
  }
  if (script === '.claude/scripts/validate-dependency-pins.mjs') {
    const commandArgs = withoutDirectoryOption(args, '--project', context)
    return args.includes('--project') && (commandArgs.length === 0 || (commandArgs.length === 1 && commandArgs[0] === '--json'))
  }
  if (script === '.claude/scripts/validate-ui-lane.mjs') {
    const commandArgs = withoutDirectoryOption(args, '--project', context)
    return args.includes('--project') && (commandArgs.length === 0 || (commandArgs.length === 1 && commandArgs[0] === '--json'))
  }
  if (script === '.claude/scripts/validate-design-tokens.mjs') {
    const commandArgs = withoutDirectoryOption(args, '--project', context)
    return args.includes('--project') && (commandArgs.length === 0 || (commandArgs.length === 1 && commandArgs[0] === '--json'))
  }
  if (script === '.claude/scripts/validate-plan-delta.mjs') {
    if (!args.includes('--project') || !args.includes('--change')) return false
    let rest = withoutDirectoryOption(args, '--project', context)
    const ci = rest.indexOf('--change')
    if (ci === -1 || !/^PC-\d+$/.test(rest[ci + 1] ?? '')) return false
    rest = [...rest.slice(0, ci), ...rest.slice(ci + 2)]
    const modes = rest.filter(a => a === '--snapshot' || a === '--verify')
    if (modes.length !== 1) return false
    const extra = rest.filter(a => a !== '--snapshot' && a !== '--verify')
    const allowed = new Set(['--json', '--allow-no-ids'])
    return extra.every(a => allowed.has(a)) && extra.length === new Set(extra).size
  }
  // 아래 셋은 **읽기 전용**이다(쓰기·프로세스 실행 호출 0건 확인). 문서가 실행을 지시하는데
  // 등록이 없어 에이전트 경로에서 DENY_VALIDATION_COMMAND로 막혀 있었다 — 저자는 메인
  // 스레드라 안 보였다(2026-08-30 배선 감사).
  //
  // **2026-09-08: `init-workspace.mjs`를 열었다.** 위 감사에서 "인자 계약 설계가 필요해
  // 등록하지 않는다"로 유보했는데, 그 사이 `web-orchestrator/SKILL.md`가 **Phase 0의 첫
  // 명령**으로 이것을 지시하게 됐다 — 실행으로 확인했다(`DENY_VALIDATION_COMMAND`).
  // 유보의 대가가 「파이프라인 시작 자체가 에이전트 경로에서 막힘」이 됐으므로 계약을 좁게
  // 설계해 열었다(아래). 나머지 둘(`run-golden-profile` · `ticket/cli`)은 그대로 유보한다 —
  // 전자는 호스트 실행·evidence 기록이라 I6 판단이 따로 필요하고, 후자는 티켓 상태를 바꾼다.
  if (script === '.claude/scripts/ticket/cli.mjs') {
    // **2026-09-09 등록.** 2026-08-30 배선 감사가 "인자 계약 설계가 필요해 등록하지 않는다"로
    // 유보한 마지막 하나다. 그 사이 `team-flow`가 이 CLI를 **플러그인 런타임 전용 실행부**로
    // 삼아 유보의 대가가 「팀 흐름 전체가 에이전트 경로에서 막힘」이 됐다. (FEAT 개발 티켓의
    // `bind`·`adopt`는 2026-09-14 WORK 모델로 대체되며 제거됐다.)
    //
    // 계약을 **명령별로** 좁힌다. 이 스크립트는 티켓을 만들고 원장을 쓰고 이슈 본문을 고치므로
    // 「어떤 인자든 통과」는 위험하다.
    //
    // **게이트를 끄는 탈출 플래그는 열지 않는다** — `--accept-unverified-scope`,
    // `--replace-scope`, `--replace`, `--accept-incomplete`, `--foundation-complete`는
    // 전부 「사람이 판단해 우회한다」는 뜻이고, 에이전트가 스스로 켜면 그 게이트는 없는 것과 같다.
    const [mode, ...rest] = args
    const COMMANDS = new Set(['claim', 'pickup', 'link', 'board', 'intake', 'configure', 'create', 'pilot-report'])
    if (!COMMANDS.has(mode)) return false
    // 값을 받는 플래그(그 다음 토큰이 값이다)와 스위치를 가른다.
    const VALUED = new Set(['--repo', '--root', '--units', '--developer',
      '--ticket-provider', '--as', '--set',
      // `--features`는 WORK 준비 범위(쉼표 FEAT 목록)다 — 스크립트가 계획의 FEAT와 대조한다.
      '--features', '--work-ids', '--parent', '--base', '--resolve', '--ticket', '--assessment', '--digest', '--keys'])
    // `--work`는 이제 기본 모델이라 붙여도 같다 — 그 자체로는 외부 쓰기가 없다. `--publish`는
    // 발행 입구이며 `--confirm`이 함께 와야 실제로 쓴다 — 확인 없이는 미리보기라 여기서 막지 않는다.
    const SWITCHES = new Set(['--confirm', '--dry-run', '--json', '--no-fetch', '--no-tracker', '--work', '--publish', '--aggregate', '--by-feature'])
    // `--provider`는 configure에서만 받는다 — 다른 명령에서는 `--ticket-provider`가 정본이다.
    if (mode === 'configure') VALUED.add('--provider')
    let commandArgs = withoutDirectoryOption(rest, '--root', context)
    // `--units`·`--draft`(create의 개발 티켓 초안)는 파일이다. 프로젝트 루트 안이어야 하고 실재해야 한다.
    for (const fileFlag of ['--units', '--draft']) {
      const at = commandArgs.indexOf(fileFlag)
      if (at < 0) continue
      const value = commandArgs[at + 1]
      if (!value || value.startsWith('--')) return false
      readablePath(value, context, 'file')
      commandArgs = [...commandArgs.slice(0, at), ...commandArgs.slice(at + 2)]
    }
    for (let index = 0; index < commandArgs.length; index++) {
      const arg = commandArgs[index]
      if (!arg.startsWith('--')) continue // 위치 인자(FEAT-ID·티켓키·PR URL)는 스크립트가 검증한다
      if (SWITCHES.has(arg)) continue
      if (!VALUED.has(arg)) return false
      const value = commandArgs[index + 1]
      if (value === undefined || value.startsWith('--')) return false
      // `--repo`는 형태를 여기서 고정한다 — 임의 문자열이 gh 인자로 흘러가지 않게.
      if (arg === '--repo' && !/^[\w.-]+\/[\w.-]+$/.test(value)) return false
      index += 1
    }
    return true
  }
  if (script === '.claude/scripts/init-workspace.mjs') {
    // **쓰기가 있는 첫 등록이다.** 쓰는 범위는 `<project-root>/_workspace/` 안으로 닫혀 있다 —
    // 디렉터리 6개와 마커(`_workspace/web-harness.md`)뿐이고, `--project-root`는
    // `withoutDirectoryOption`이 프로젝트 루트 안으로 강제한다.
    // **`--force`는 받지 않는다.** 그것은 이미 있는 마커를 덮어쓰는데, 스크립트 자신이
    // "사람이 손으로 적은 내용이 있을 수 있다"고 적어뒀다. 덮어쓰기는 사람이 직접 한다 —
    // 에이전트에게 여는 것은 **없으면 만든다**까지다.
    // `--project-root`를 **요구한다.** 문서(`web-orchestrator/SKILL.md`·`provenance-contract.md`)는
    // 항상 붙이고, 생략형은 cwd(=컨트롤 플레인 저장소일 수 있다)에 `_workspace/`를 만든다 —
    // 문서가 부르지 않는 형태를 여는 것은 계약보다 넓다.
    const commandArgs = withoutDirectoryOption(args, '--project-root', context)
    return args.includes('--project-root') && commandArgs.length === 0
  }
  if (script === '.claude/scripts/validate-wiring-coverage.mjs') {
    // 저장소 자신을 훑는 읽기 전용 감사 — 인자는 --json뿐이다.
    return args.length === 0 || (args.length === 1 && args[0] === '--json')
  }
  // 읽기 전용 ID 조회 — `--project <dir> --id <ID,...> [--context <0-20>] [--all]` 또는 단독 --help.
  if (script === '.claude/scripts/plan-lookup.mjs') {
    if (args.length === 1 && ['--help', '-h'].includes(args[0])) return true
    const rest = withoutDirectoryOption(args, '--project', context)
    if (rest.length !== args.length - 2) return false
    const idIndex = rest.indexOf('--id')
    if (idIndex !== 0 || !/^[A-Z][A-Z0-9_]*(?:-[A-Z0-9]+)+(?:,[A-Z][A-Z0-9_]*(?:-[A-Z0-9]+)+)*$/.test(rest[1] ?? '')) return false
    const tail = rest.slice(2)
    const allIndex = tail.indexOf('--all')
    if (allIndex !== -1) tail.splice(allIndex, 1)
    return tail.length === 0 || (tail.length === 2 && tail[0] === '--context' && /^(?:[0-9]|1[0-9]|20)$/.test(tail[1]))
  }
  // 읽기 전용 PR 완료 기준 문단 — `--project-root <dir> [--lang ko|en]` 또는 단독 --help.
  if (script === '.claude/scripts/pr-criteria.mjs') {
    if (args.length === 1 && ['--help', '-h'].includes(args[0])) return true
    const withRoot = withoutDirectoryOption(args, '--project-root', context)
    const baseAt = withRoot.indexOf('--base')
    if (baseAt >= 0 && !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/.test(withRoot[baseAt + 1] ?? '')) return false
    const commandArgs = baseAt >= 0 ? withRoot.toSpliced(baseAt, 2) : withRoot
    return args.includes('--project-root') && (commandArgs.length === 0
      || (commandArgs.length === 2 && commandArgs[0] === '--lang' && ['ko', 'en'].includes(commandArgs[1])))
  }
  // 읽기 전용 업그레이드 점검 — `--project-root <dir> [--json] [--fast]` 또는 단독 --help.
  if (script === '.claude/scripts/upgrade-check.mjs') {
    if (args.length === 1 && ['--help', '-h'].includes(args[0])) return true
    const commandArgs = withoutDirectoryOption(args, '--project-root', context)
    const allowed = new Set(['--json', '--fast'])
    return args.includes('--project-root') && commandArgs.every(arg => allowed.has(arg))
      && commandArgs.length === new Set(commandArgs).size
  }
  if (script === '.claude/scripts/report-execution-telemetry.mjs') {
    const commandArgs = withoutDirectoryOption(args, '--project', context)
    return args.includes('--project') && commandArgs.length === 0
  }
  if (script === '.claude/scripts/validate-environment-closure.mjs') {
    const commandArgs = withoutDirectoryOption(args, '--project', context)
    const allowed = new Set(['--json', '--no-web-app'])
    return args.includes('--project') && commandArgs.every(arg => allowed.has(arg))
      && commandArgs.length === new Set(commandArgs).size
  }
  if (script === '.claude/scripts/verify-spawn-completion.mjs') {
    // `--expect`·`--paths`는 값을 받고 `--`는 그 뒤를 통째로 넘긴다 — 값 검증은 스크립트 몫이고
    // 여기서는 **읽기 전용 플래그 집합**만 고정한다(쓰기 옵션이 늘면 이 목록이 막는다).
    const commandArgs = withoutDirectoryOption(args, '--root', context)
    const allowed = new Set(['--json', '--return', '--allow-empty', '--allow-no-output', '--expect', '--paths', '--'])
    return commandArgs.every((arg, index) =>
      !arg.startsWith('--') || allowed.has(arg) || commandArgs[index - 1] === '--expect' || commandArgs[index - 1] === '--paths')
  }
  if (script === '.claude/scripts/validate-handoff-readiness.mjs') {
    // 사용법 출력만(읽기 전용) — 검증 에이전트가 인자를 확인하려다 막히면 기계 판정이 빠진다.
    if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) return true
    // `--project-root`는 스크립트가 `--project`로 읽는 별칭이다 — 같은 경계 검사를 받는다.
    args = args.map(arg => (arg === '--project-root' ? '--project' : arg))
    const commandArgs = withoutDirectoryOption(args, '--project', context)
    if (!args.includes('--project')) return false
    // `--design-debt`는 판정이 아니라 **읽기 전용 보고**다(exit 0 고정). 등록하지 않으면
    // 오케스트레이터 경로에서 DENY로 막히고, 저자는 메인 스레드라 그것을 못 본다 —
    // 이 저장소가 이미 두 번 물린 클래스(wiring-coverage의 `unregistered`).
    if (commandArgs.includes('--design-debt')) {
      const rest = commandArgs.filter(arg => arg !== '--design-debt' && arg !== '--json')
      return rest.length === 0
    }
    // `--motion-role`도 판정이 아니라 읽기 전용 보고다(exit 0 고정). 계약에 적기 전에
    // 등록한다 — 순서를 뒤집으면 세 번 물린 그 자리로 돌아간다.
    if (commandArgs.includes('--motion-role')) {
      const rest = commandArgs.filter(arg => arg !== '--motion-role' && arg !== '--json')
      return rest.length === 0
    }
    if (!args.includes('--to')) return false
    const toIndex = commandArgs.indexOf('--to')
    // `design`은 Phase 1 → 2 체크포인트가 부른다(`approval-checkpoints.md`). 계약에 명령을
    // 적고 정책에 등록하지 않으면 에이전트 경로에서 DENY로 막히는데 **저자는 메인 스레드라
    // 그것이 안 보인다** — 이 저장소가 세 번째로 물린 클래스다(2026-09-08 자체 실측).
    if (toIndex === -1 || !['development', 'design'].includes(commandArgs[toIndex + 1] ?? '')) return false
    const rest = [...commandArgs.slice(0, toIndex), ...commandArgs.slice(toIndex + 2)]
    return rest.every(arg => arg === '--json') && rest.length === new Set(rest).size
  }
  if (script === '.claude/scripts/validate-development-readiness.mjs') {
    // `--fix`는 `.github/` 아래에 티켓 자동 닫기 자산을 놓는 **쓰기**다. 인자 계약을 좁게
    // 고정해 그 밖의 어떤 것도 넘어가지 않게 한다.
    const commandArgs = withoutDirectoryOption(args, '--project', context)
    if (!args.includes('--project')) return false
    const allowed = new Set(['--json', '--fix'])
    return commandArgs.every(arg => allowed.has(arg)) && commandArgs.length === new Set(commandArgs).size
  }
  if (script === '.claude/scripts/validate-requirements-notation.mjs') {
    const commandArgs = withoutDirectoryOption(args, '--project', context)
    return args.includes('--project') && (commandArgs.length === 0 || (commandArgs.length === 1 && commandArgs[0] === '--json'))
  }
  if (script === '.claude/scripts/validate-output-language.mjs') {
    const commandArgs = withoutDirectoryOption(args, '--project', context)
    return args.includes('--project') && (commandArgs.length === 0 || (commandArgs.length === 1 && commandArgs[0] === '--json'))
  }
  if (script === '.claude/scripts/validate-spawn-plan.mjs') {
    if (!args.includes('--project') || !args.includes('--plan')) return false
    let rest = withoutDirectoryOption(args, '--project', context)
    const pi = rest.indexOf('--plan')
    if (pi === -1 || !rest[pi + 1]) return false
    readablePath(rest[pi + 1], context, 'file')
    rest = [...rest.slice(0, pi), ...rest.slice(pi + 2)]
    // 남은 것은 --json 과 수치 임계 옵션뿐이어야 한다(각각 최대 1회, 값은 양의 정수).
    // 임계 완화에는 **상한**이 있다 — 상한이 없으면 `--max-outputs 9999999`로 게이트를
    // 스스로 무력화할 수 있고, 그러면 산문 규칙으로 되돌아간 것과 같다(I2). 상한 근거:
    // 산출물 32개면 이미 "계층 전체" 스폰이고, read 200k tokens는 컨텍스트 창 전체라
    // 그 위의 값은 판정 자체가 무의미하다.
    const OVERRIDE_CEILING = {'--max-outputs': 32, '--max-read-tokens': 200_000}
    const seen = new Set()
    for (let i = 0; i < rest.length; i++) {
      const token = rest[i]
      if (token === '--json' || token === '--lock') { if (seen.has(token)) return false; seen.add(token); continue }
      if (token === '--max-outputs' || token === '--max-read-tokens') {
        if (seen.has(token)) return false
        seen.add(token)
        const value = rest[++i]
        if (typeof value !== 'string' || !/^[1-9][0-9]{0,6}$/.test(value)) return false
        if (Number(value) > OVERRIDE_CEILING[token]) return false
        continue
      }
      return false
    }
    return true
  }
  if (script === '.claude/scripts/resume-manifest.mjs') {
    if (!args.includes('--project') || !args.includes('--manifest')) return false
    let rest = withoutDirectoryOption(args, '--project', context)
    const mi = rest.indexOf('--manifest')
    if (mi === -1 || !rest[mi + 1]) return false
    readablePath(rest[mi + 1], context, 'file')
    rest = [...rest.slice(0, mi), ...rest.slice(mi + 2)]
    // --owned <prefix...> 는 읽기 전용 스캔 범위다. 각 prefix는 읽기 가능 경로여야 한다.
    const oi = rest.indexOf('--owned')
    if (oi !== -1) {
      const prefixes = []
      let end = oi + 1
      while (rest[end] && !rest[end].startsWith('--')) { prefixes.push(rest[end]); end++ }
      if (prefixes.length === 0) return false
      for (const prefix of prefixes) readablePath(prefix, context, 'directory')
      rest = [...rest.slice(0, oi), ...rest.slice(end)]
    }
    return rest.length === 0 || (rest.length === 1 && rest[0] === '--json')
  }
  if (script === '.claude/scripts/validators/validate-global-bash-policy.mjs') return args.length === 0
  if (script === '.claude/scripts/web-core/validate-adapters.mjs') return args.length === 0
  if (script === '.claude/scripts/web-core/test-web-core.mjs') return args.length === 0
  if (script === '.claude/scripts/spec.mjs') return lockSpecContract(args, context)
  if (script === '.claude/scripts/validate-spec-conformance.mjs') return specConformanceContract(args, context)
  if (script === '.claude/scripts/reuse-inventory.mjs') return reuseInventoryContract(args, context)
  if (script === '.claude/scripts/prepare-review-packet.mjs') return reviewPacketContract(args, context)
  if (script === '.claude/scripts/widen-change-scope.mjs') return widenScopeContract(args, context)
  if (script === '.claude/scripts/import-source.mjs') return importSourceContract(args, context)
  if (script === '.claude/scripts/codex-cross-review.mjs') return codexCrossReviewContract(args, context)
  if (script === '.claude/scripts/validate-layer-boundaries.mjs') return specConformanceContract(args, context)
  if (script === '.claude/scripts/validate-shape-checks.mjs') return shapeChecksContract(args, context)
  if (script === '.claude/scripts/web-core/resolve-profile.mjs') return resolveProfileContract(args, context)
  if (script === '.claude/scripts/web-core/compile-execution-plan.mjs') return executionPlanContract(args, context)
  return false
}

const validateNodeCommand = (args, context) => {
  if (context.cwd !== context.projectRoot) fail('DENY_CONTEXT', 'Trusted validation commands must run from the project root.')
  if (args.length === 0) fail('DENY_ARGUMENTS', 'node requires an approved validation script.')
  if (args[0] === '--check') {
    if (args.length !== 2 || !['.js', '.mjs', '.cjs'].includes(extname(args[1]))) {
      fail('DENY_ARGUMENTS', 'node --check requires one JavaScript file.')
    }
    readablePath(args[1], context, 'file')
    return
  }
  if (args[0].startsWith('-')) fail('DENY_ARGUMENTS', 'Node runtime options are blocked; use an approved script contract.')
  const script = relative(context.projectRoot, resolve(context.cwd, args[0])).split(sep).join('/')
  if (script.startsWith('../') || script === '..') fail('DENY_PATH_OUTSIDE', 'Validation script is outside the project root.')
  readablePath(args[0], context, 'file')
  if (!validationScriptContract(script, args.slice(1), context)) {
    fail('DENY_VALIDATION_COMMAND', `Node command is not an approved validation contract: ${script}`)
  }
}

// 쓰는 에이전트(RESTRICTED_BASH_WRITERS)의 의존성 설치 — 프로젝트 안에서 `pnpm install --ignore-scripts`[`--frozen-lockfile`]만.
// 프로젝트 .npmrc(사내 레지스트리)와 범위 버전을 그대로 따르고(공개 레지스트리 브로커가 못 받는 저장소), 설치 스크립트는 돌리지 않는다.
// package.json 편집은 Edit(소유권 훅)으로만 — `pnpm add`는 셸로 package.json을 바꾸므로 받지 않는다. 판정은 훅이 에이전트를 가린 뒤 부른다.
export const isWriterInstallCommand = (input, options = {}) => {
  try {
    // 입력 형태 검사는 정책과 같다 — 백그라운드 설치(끝나기 전에 검사를 돌려 통과로 보고하는 경로)도 받지 않는다.
    if (!input?.tool_input || typeof input.tool_input !== 'object' || input.tool_input.run_in_background === true) return false
    requireNoUnexpectedToolInput(input.tool_input)
    // 프로젝트 안 어느 위치에서든 받는다(서브에이전트는 메인의 하위 폴더를 물려받는다 — pnpm은 가장 가까운 워크스페이스 루트를 찾는다).
    createContext(input, options.environment ?? process.env, options.processCwd ?? process.cwd())
    const [command, subcommand, ...flags] = tokenizeSimpleCommand(String(input?.tool_input?.command ?? ''))
    return command === 'pnpm' && subcommand === 'install' && flags.includes('--ignore-scripts') &&
      new Set(flags).size === flags.length && flags.every(flag => flag === '--ignore-scripts' || flag === '--frozen-lockfile')
  } catch {
    return false
  }
}

export const evaluateGlobalBashPolicy = (input, options = {}) => {
  try {
    if (!input || typeof input !== 'object') fail('DENY_INPUT', 'Hook input must be a JSON object.')
    if (input.tool_name !== 'Bash') return allow('ALLOW_NOT_BASH', 'Policy does not apply to this tool.')
    if (!input.tool_input || typeof input.tool_input !== 'object') fail('DENY_INPUT', 'Bash tool_input must be an object.')
    requireNoUnexpectedToolInput(input.tool_input)
    if (input.tool_input.run_in_background === true) fail('DENY_INPUT', 'Background Bash execution is blocked.')
    const context = createContext(input, options.environment ?? process.env, options.processCwd ?? process.cwd())
    const tokens = tokenizeSimpleCommand(input.tool_input.command)
    const [command, ...args] = tokens

    if (command === 'pnpm') {
      if (args.some(arg => PNPM_NETWORK_SUBCOMMANDS.has(arg))) fail('DENY_NETWORK', 'pnpm install/add/publish and similar are blocked; use the typed package broker.')
      // 프로젝트 스크립트는 프로젝트 코드(설정·테스트)를 실행한다 — 서브에이전트는 env allowlist·격리 HOME을 갖춘
      // quality runner로만 돌린다. 직접 `pnpm run`은 세션 env를 그대로 넘긴다.
      fail('DENY_PNPM_DIRECT', 'Subagents run project scripts only through node .claude/scripts/run-quality-gates.mjs --check <id>.')
    }
    if (NETWORK_COMMANDS.has(command)) fail('DENY_NETWORK', `Network, remote, package-manager, and VCS command is blocked: ${command}`)
    if (command === 'mkdir') {
      validateWorkspaceMkdir(args, context)
      return allow('ALLOW_WORKSPACE_INIT', 'Deterministic workspace directory initialization allowed.')
    }
    if (DESTRUCTIVE_COMMANDS.has(command)) fail('DENY_DESTRUCTIVE', `Mutating or destructive command is blocked: ${command}`)
    if (READ_COMMANDS.has(command)) {
      validateReadCommand(command, args, context)
      return allow('ALLOW_BOUNDED_READ', `Bounded read command allowed: ${command}`)
    }
    if (command === 'node') {
      validateNodeCommand(args, context)
      return allow('ALLOW_VALIDATION', 'Approved deterministic validation command allowed.')
    }
    if (command === 'web-harness-script') {
      // 플러그인 배포판 dispatcher — `node .claude/scripts/<name>.mjs`와 같은 인자 계약을
      // 적용한다. 스크립트 존재는 dispatcher가 payload 안에서 자체 검증하므로 여기서는
      // 이름 형식과 validation contract만 판정한다.
      const [scriptName, ...scriptArgs] = args
      // 서브에이전트는 메인의 위치(하위 폴더)를 물려받고 `cd`는 막힌다 — 루트를 인자(--project·--project-root)로 명시하면 하위 폴더에서도 받는다.
      const namesRoot = scriptArgs.some((arg, index) => (arg === '--project' || arg === '--project-root') && scriptArgs[index + 1] && !scriptArgs[index + 1].startsWith('--'))
      if (context.cwd !== context.projectRoot && !namesRoot) {
        fail('DENY_CONTEXT', 'Trusted validation commands must run from the project root, or name it with --project <project root>.')
      }
      if (!scriptName || scriptName.includes('..') || !/^[a-z0-9][a-z0-9/-]*$/.test(scriptName)) {
        fail('DENY_ARGUMENTS', 'web-harness-script requires a valid script name.')
      }
      if (!validationScriptContract(`.claude/scripts/${scriptName}.mjs`, scriptArgs, context)) {
        fail('DENY_VALIDATION_COMMAND', `web-harness-script target is not an approved validation contract: ${scriptName}`)
      }
      return allow('ALLOW_VALIDATION', 'Approved plugin dispatcher validation command allowed.')
    }
    if (command === 'web-harness-read') {
      if (args.length !== 1 || typeof args[0] !== 'string' || args[0].includes('..') || !/^[A-Za-z0-9._/-]+$/.test(args[0])) {
        fail('DENY_ARGUMENTS', 'web-harness-read requires a single bounded plugin-relative path.')
      }
      return allow('ALLOW_BOUNDED_READ', 'Bounded plugin document read allowed.')
    }
    fail('DENY_COMMAND', `Command is not allowlisted: ${command}`)
  } catch (error) {
    if (error instanceof PolicyError && error.exclusions && !options.exclusionsAdded) return withExclusions(input, options, error)
    if (error instanceof PolicyError) return deny(error.code, error.message)
    return deny('DENY_POLICY_ERROR', `Policy evaluation failed closed: ${error instanceof Error ? error.message : String(error)}`)
  }
}

// 효력 없는 보호 제외를 명령 **끝**에 붙인다 — 모든 포함 패턴보다 뒤여야 이긴다(`--`가 있으면 validator가 이미 막았다).
// 붙인 명령을 처음부터 다시 판정해 통과할 때만 연다. 값은 작은따옴표로 감싼다(`*`·`!`가 셸 글롭이 되지 않게).
const withExclusions = (input, options, error) => {
  const command = String(input.tool_input.command).trimEnd()
  // 사람 확인(ask) 훅이 걸리는 명령은 바꾸지 않는다 — ask와 다른 훅의 updatedInput이 겹칠 때 어느 입력이 실행되는지 정의돼 있지 않다.
  if (APPROVAL_HOOK_TERMS.test(command)) return deny(error.code, `${error.message} (add them yourself: this command also needs user confirmation)`)
  const added = error.exclusions.map(value => (/^[A-Za-z0-9_./=-]+$/.test(value) ? value : `'${value}'`)).join(' ')
  const updatedInput = {...input.tool_input, command: `${command} ${added}`}
  const decision = evaluateGlobalBashPolicy({...input, tool_input: updatedInput}, {...options, exclusionsAdded: true})
  if (!decision.allowed) return decision
  return {allowed: true, code: 'ALLOW_EXCLUSIONS_ADDED', reason: `Protective exclusions added: ${error.exclusions.join(' ')}`, updatedInput}
}

// 훅 출력: 바꾼 입력은 permissionDecision allow + updatedInput으로만 적용된다(Grep 도구의 비밀 제외와 같은 방식).
// allow의 reason은 모델에 가지 않는다 — 결과가 좁혀졌다는 사실은 additionalContext로 알린다(빈 결과를 "없음"으로 읽지 않게).
export const exclusionsOutput = decision => ({hookSpecificOutput: {hookEventName: 'PreToolUse', permissionDecision: 'allow',
  permissionDecisionReason: decision.reason, updatedInput: decision.updatedInput,
  additionalContext: `web-harness ran this Bash search as: ${decision.updatedInput.command} — protective exclusions were added, so files whose names match them `
    + '(.env*, *.pem, *.key, id_*, *secret*, *credential*) were not searched. Name such a file directly if you need it and it is not a secret.'}})

// 거부 뒤 갈 곳 — 판정 이유(reason) 뒤에 붙이는 허용 형태 예시. 판정은 바꾸지 않는다(문구만).
// 예시 명령은 이 정책이 실제로 통과시키는 형태만 적는다(test-deny-remedies.mjs가 예시를 다시 판정해 고정한다).
const READ_FORMS = "`cat FILE`, `head -n 200 FILE`, `rg -n 'PATTERN' FILE`, `rg -n 'PATTERN' DIR`, `rg --files DIR`, `ls DIR`"
// Bash를 받은 서브에이전트에는 Grep·Glob 도구가 없는 세션이 있다 — 도구만 가리키면 막다른 길이라 통과하는 셸 형태를 함께 준다.
// 읽기·검색 거부는 도구를 먼저 가리킨다 — Grep 도구는 경로만 주면 비밀 제외를 스스로 붙이고, 맥락 줄(-A/-B/-C)·glob을 받으며 셸 인용 규칙이 없다.
const READ_WITH_TOOLS = 'For reading and searching use the Read/Grep/Glob tools instead of Bash — Grep needs only a path (secret exclusions are added for you) and supports context lines and globs. If Grep or Glob is not available in your session, use `rg` in Bash as below.'
const BASH_POLICY_REMEDY = {
  DENY_COMPOUND_SYNTAX: `${READ_WITH_TOOLS} Otherwise run one command per Bash call`
    + " — no pipes, redirects, `&&`, `;` or newlines. Limit output with the command's own flags, e.g. `rg -n -m 20 'PATTERN' FILE` or `head -n 200 FILE`.",
  DENY_SHELL_EXPANSION: `${READ_WITH_TOOLS} In Bash: no \`$VAR\`, \`$(…)\`, backticks or backslash escapes — write literal paths and single-quote patterns, e.g. \`rg -n 'PATTERN' FILE\`.`,
  DENY_AMBIGUOUS_SYNTAX: `${READ_WITH_TOOLS} In Bash: no unquoted \`*\`, \`?\`, braces, parentheses or \`#\` — single-quote the pattern and name paths explicitly, e.g. \`rg -n 'PATTERN' FILE\` or \`ls DIR\`.`,
  DENY_ARGUMENTS: `${READ_WITH_TOOLS} In Bash, fix the argument the reason names. Read forms that pass: ${READ_FORMS}; directory searches get missing exclusions added for you when the tree needs them, unless the reason says to add them yourself.`,
  DENY_COMMAND: 'Allowed: pwd, ls, cat, head, tail, wc, rg, grep, `web-harness-read PATH` (plugin docs), and the approved `node .claude/scripts/<validator>.mjs` / `web-harness-script <name>` checks. '
    + 'For anything else use the Read/Grep/Glob tools — instead of find or ls -R use Glob (if Glob is unavailable: `rg --files DIR`), instead of sed -n use Read with offset/limit.',
  DENY_NETWORK: 'Raw git/network/package commands are not available to subagents. For git use the typed runner: '
    + '`node .claude/scripts/run-git-inspection.mjs --project . --operation diff-stat` (operations: status, diff-stat, diff-names, diff, log, ls-files; optional --base <ref>; '
    + 'plugin form `web-harness-script run-git-inspection …`). Installs go through `run-package-operation.mjs` where your role allows it, else the main thread.',
  DENY_DESTRUCTIVE: 'Not available to subagents — change files with the Edit/Write tools if your role allows it; otherwise leave it to the main thread and say so in your report.',
  DENY_PNPM_DIRECT: 'If your spawn prompt names no quality check id, report the check as not run instead of retrying another form.',
  DENY_PATH_OUTSIDE: 'Bash reads only inside the project, run from the project root. Harness contracts are under _workspace/.contracts/, plugin docs via `web-harness-read PATH`.',
  DENY_SECRET_PATH: 'Secret files are never readable by any tool — do not retry. Read the template beside it (.env.example, .env.sample, .env.template) if one exists.',
  DENY_PATH_MISSING: 'The path does not exist — list the parent first (`ls DIR`) and use the exact path.',
  DENY_FILE_TOO_LARGE: 'Bash will not read files over 5 MiB — use the Grep tool on that file to get just the matching lines (if Grep is unavailable, say so in your report).',
  DENY_SENSITIVE_TREE_GREP: 'Search a narrower directory (e.g. src/ rather than the app root) or name the specific files.',
  DENY_VALIDATION_COMMAND: 'Run only the validator commands your spawn prompt or skill names, with exactly those arguments.',
  DENY_CONTEXT: 'The project root is CLAUDE_PROJECT_DIR. From a subfolder, plugin runners work when the command names the root with --project (absolute path); read and search with the Read/Grep/Glob tools.',
  DENY_INPUT: 'Send one plain foreground command (no run_in_background; timeout up to 600000 ms — quality runner checks can take that long).',
  DENY_POLICY_ERROR: 'The policy failed closed on this input — simplify to one command with quoted literals; report it if it repeats.',
}
export const bashPolicyRemedy = code => BASH_POLICY_REMEDY[code] ?? null

// 사람의 승인을 대신하는 flag — 프로젝트 코드를 이 머신에서 실행하거나 보안 finding을 인수한다. 이 flag가 붙은
// Bash는 에이전트 종류와 무관하게 사용자 확인을 거친다(`enforce-human-approval.mjs`).
export const HUMAN_APPROVAL_FLAGS = ['--allow-host-execution', '--accept-workflow-findings']
// enforce-human-approval.mjs가 확인(ask)을 띄우는 명령 문자열의 단서 — 보호 제외 자동 추가는 이 단서가 보이면 하지 않는다.
export const APPROVAL_HOOK_TERMS = /planner-setup|--allow-host-execution|--accept-workflow-findings|migrate-profile-lock|codex-cross-review|import-source|widen-change-scope|host-execution-grant|workflow-security-acceptance/
export const humanApprovalFlagsIn = command => HUMAN_APPROVAL_FLAGS.filter(flag => String(command ?? '').includes(flag))
