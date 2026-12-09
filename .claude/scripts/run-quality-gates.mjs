#!/usr/bin/env node

import {spawnSync} from 'node:child_process'
import {resolveProfileCommands} from './resolve-commands.mjs'
import {siblingNodeFor} from './node-pin-lib.mjs'
import {GRANT_RELATIVE, evaluateHostExecutionGrant, recordHostExecutionGrant} from './host-execution-grant.mjs'
import {ACCEPTANCE_RELATIVE, acceptanceCovers, readWorkflowSecurityAcceptance, recordWorkflowSecurityAcceptance} from './workflow-security-acceptance.mjs'
import {randomUUID} from 'node:crypto'
import {
  existsSync,
  readdirSync,
  closeSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import {tmpdir} from 'node:os'
import {delimiter, dirname, join, relative, resolve, sep} from 'node:path'
import {computeSourceFingerprint, listSourceFiles, sha256} from './evidence-lib.mjs'
import {collectDeploymentArtifacts} from './artifact-inventory-lib.mjs'
import {
  analyzePackageScript,
  cleanProfileBuildArtifacts,
  inspectPackageConfig,
  hasMeaningfulProfileScript,
  readDependencyBinding,
  resolvePinnedPackageManager,
  readExecutionTargetBinding,
  resolvePackageExecutionTarget,
} from './quality-policy-lib.mjs'
import {
  adapterCheckBindings,
  projectProfileSha256,
  readLockedExecutionPlan,
  readLockedProjectProfile,
  validateLockedProfileProjectState,
} from './web-core/profile-policy-lib.mjs'
import {workspaceMembersDeclaring} from './web-core/profile-lib.mjs'
import {validateVercelProjectConfig} from './web-core/vercel-config-lib.mjs'
import {
  parseTrustedPromotionActions,
  validateWorkflowSecurityProjects,
} from './workflow-security-lib.mjs'
import {parseCoverageSummary, parseFailureLocations, parseTestSummary} from './quality-output-summary-lib.mjs'
import {buildRedRecord, changeScopeDigest, checkRootCause, currentDigests, isTestSidePath, pairRed, parseRedTargets, parseRootCause, testPathKind} from './red-receipt-lib.mjs'
import {atomicWriteProjectFile, readOptionalProjectRegularFile} from './safe-project-file-lib.mjs'
const BASE_CHECKS = new Map([
  ['build', {scripts: ['build'], timeoutMs: 600_000}],
  ['typecheck', {scripts: ['typecheck'], timeoutMs: 600_000}],
  ['lint', {scripts: ['lint'], timeoutMs: 600_000}],
  ['test', {scripts: ['test'], testKind: 'unit', timeoutMs: 600_000}],
  ['coverage', {scripts: ['test:coverage', 'coverage'], testKind: 'unit', timeoutMs: 600_000}],
  ['browser', {scripts: ['test:e2e', 'e2e'], testKind: 'browser', timeoutMs: 900_000}],
  ['audit', {command: ['pnpm', 'audit', '--prod', '--registry=https://registry.npmjs.org'], timeoutMs: 180_000}],
])
// 진단 전용 — `--check`로만 고른다. `--all`·릴리스 증거에 들지 않는다(스크립트가 없는 프로젝트를 막지 않는다).
// 미사용 파일·export·의존성은 보고이며, 수정 여부는 사람이 정한다.
const DIAGNOSTIC_CHECKS = new Map([
  ['deadcode', {scripts: ['deadcode'], timeoutMs: 300_000}],
])
const GRANT_NOTE = '되돌리려면 _workspace/03_dev/host-execution-grant.json 삭제'
const args = process.argv.slice(2)
// 사용법은 여기서 답한다 — 소스를 읽어 옵션을 알아내게 하지 않는다. 프로젝트 코드는 아무것도 실행하지 않는다.
if (args.length === 1 && ['--help', '-h'].includes(args[0])) {
  process.stdout.write(`Usage: run-quality-gates.mjs --project <root> (--check <id> [--failure-summary] | --all) [approval flags]

  --check <id>       Run one check and write its receipt (development gate).
                     Base checks: ${[...BASE_CHECKS.keys()].join(', ')}; diagnostic: ${[...DIAGNOSTIC_CHECKS.keys()].join(', ')};
                     a locked project profile adds its adapter checks.
  --all              Run every check as one cohort (release evidence). Same as omitting --check.
  --failure-summary  With --check: write failure locations to _workspace/04_qa/failure-summary.json.
  --review-packet    With --check: write the receipt into _workspace/04_qa/review-packet/gates/ instead of
                     evidence/ (prepare-review-packet uses this — the result lives only in that packet).
  --red <ids>        With --check test|browser, before fixing a bug: run the suite with only the reproduction test
                     added (its name cites the ID, e.g. TT-R1-1) and write evidence/red/<check>.json.
                     Exit 0 only when every ID failed and nothing else did (RED_CONFIRMED). A later run of the
                     same check without --red carries redPair: PAIRED · UNPAIRED (reasons) · OTHER_ROUND (the change
                     brief changed since red) · null (no red). A notice, not a gate; --all never carries it.
  --root-cause <refs> With --red: the code you will fix, as path:line or path:line-line (comma-separated, quote
                     paths with brackets). Checked against the code before the fix; redPair later reports
                     rootCause: TOUCHED · UNTOUCHED (that file did not change) · INVALID · NOT_DECLARED.

Approval flags — only after the USER explicitly approved this action in this conversation.
Approving the spec or "the recommended defaults" is not approval to run project code.
A hook asks the user to confirm any command carrying these flags.
  --allow-host-execution      Approve running this project's package scripts on this host. Recorded in
                              _workspace/03_dev/host-execution-grant.json, bound to project, host and the script set;
                              later runs need no flag. If scripts change afterwards, a human deletes that file first.
  --accept-workflow-findings  With --check: accept existing workflow security findings (development gate only).
In isolated CI set WEB_HARNESS_ISOLATED_EXECUTION=1 instead of the host approval.

Exit: 0 all PASS · 1 a check did not pass (see receipts in _workspace/04_qa/evidence/) · 2 refused before running.
--help must be the only argument.
`)
  process.exit(0)
}
let projectValue = process.cwd()
let selectedCheck = null
let allRequested = false
let hostExecutionApproved = false
let failureSummaryRequested = false
let workflowAcceptanceRequested = false
let reviewPacketRequested = false
let redTargets = null
let rootCauseRefs = null
const seenOptions = new Set()
for (let index = 0; index < args.length; index += 1) {
  const option = args[index]
  if (!['--project', '--check', '--all', '--allow-host-execution', '--failure-summary', '--accept-workflow-findings', '--review-packet', '--red', '--root-cause'].includes(option) || seenOptions.has(option)) {
    process.stderr.write(`Unknown or duplicate quality runner option: ${option}\n`)
    process.exit(2)
  }
  seenOptions.add(option)
  if (option === '--all') allRequested = true
  else if (option === '--allow-host-execution') hostExecutionApproved = true
  else if (option === '--failure-summary') failureSummaryRequested = true
  else if (option === '--accept-workflow-findings') workflowAcceptanceRequested = true
  else if (option === '--review-packet') reviewPacketRequested = true
  else {
    const value = args[index + 1]
    if (!value || value.startsWith('--')) {
      process.stderr.write(`Quality runner option requires a value: ${option}\n`)
      process.exit(2)
    }
    if (option === '--project') projectValue = value
    else if (option === '--red') {
      const parsed = parseRedTargets(value)
      if (!parsed.ok) {
        process.stderr.write(`${parsed.error}\n`)
        process.exit(2)
      }
      redTargets = parsed.targets
    } else if (option === '--root-cause') {
      const parsed = parseRootCause(value)
      if (!parsed.ok) {
        process.stderr.write(`${parsed.error}\n`)
        process.exit(2)
      }
      rootCauseRefs = parsed.refs
    } else selectedCheck = value
    index += 1
  }
}
// 수정 전 실행은 단일 테스트 check다 — 배포 증거(--all)·리뷰 묶음 판정과 섞이지 않게 evidence/red/에만 남는다.
if (redTargets && (allRequested || selectedCheck === null || reviewPacketRequested)) {
  process.stderr.write('--red works with --check test|browser only, without --review-packet.\n')
  process.exit(2)
}
if (rootCauseRefs && !redTargets) {
  process.stderr.write('--root-cause goes with --red (declare it before the fix).\n')
  process.exit(2)
}
if (allRequested && selectedCheck) {
  process.stderr.write('--all and --check are mutually exclusive.\n')
  process.exit(2)
}
// 실패 위치 목록은 수정 스폰의 입력이다 — 단일 check에서만 쓴다(--all 증거 실행에는 싣지 않는다).
if (failureSummaryRequested && allRequested) {
  process.stderr.write('--failure-summary works with --check only.\n')
  process.exit(2)
}
// 리뷰 묶음 판정은 리뷰 직전 트리의 단일 check다 — 배포 증거(--all)는 evidence/에만 남는다.
if (reviewPacketRequested && (allRequested || selectedCheck === null)) {
  process.stderr.write('--review-packet works with --check only.\n')
  process.exit(2)
}
// 워크플로 finding 인수는 개발 게이트 전용이다 — 배포 증거(--all)는 finding 0에서만 만들어진다.
if (workflowAcceptanceRequested && (allRequested || selectedCheck === null)) {
  process.stderr.write('--accept-workflow-findings works with --check only — release evidence (--all) never accepts workflow findings.\n')
  process.exit(2)
}
const externallyIsolated = process.env.WEB_HARNESS_ISOLATED_EXECUTION === '1'
const projectRoot = realpathSync(resolve(projectValue))
// **한 번 승인하면 다시 묻지 않는다.** 이 러너는 생성된 프로젝트의 package script를 사용자
// 머신에서 실행하므로 처음 한 번은 반드시 승인이 필요하다 — 그러나 매번 묻는 것은 판단이
// 아니라 의식이다(Gate A·B·C·재시도마다 반복). 승인은 프로젝트+호스트+승인 당시의 package
// script에 결박해 기록되고, 되돌리려면 `_workspace/03_dev/host-execution-grant.json`을 지운다.
const standing = evaluateHostExecutionGrant(projectRoot)
// **낡은 승인은 flag로 덮어쓸 수 없다.** script를 바꾼 주체가 같은 호출에서 flag를 붙이면 자기가
// 바꾼 명령을 자기가 재승인하게 된다 — 그 경로만 사람의 행위(승인 파일 삭제)를 요구한다.
// 승인이 아예 없는 첫 실행은 종전대로 flag로 성립한다(오케스트레이터가 사용자에게 받아 온다).
const staleCommands = standing.reason === 'grant-stale-commands'
if (!externallyIsolated && staleCommands) {
  process.stderr.write(
    '승인 이후 package script가 바뀌었다 — 승인한 명령이 더는 실행될 명령이 아니다.\n' +
      `다시 승인하려면 사람이 ${GRANT_RELATIVE}를 지우고 --allow-host-execution으로 재실행한다(flag만으로는 덮어쓰지 않는다).\n`,
  )
  process.exit(2)
}
if (!externallyIsolated && !hostExecutionApproved && !standing.granted) {
  process.stderr.write('Quality runner executes project code; rerun after approval with --allow-host-execution or in isolated CI.\n')
  if (standing.reason !== 'no-grant') process.stderr.write(`(기존 승인 무효: ${standing.reason})\n`)
  process.exit(2)
}
// 명시 승인으로 들어왔으면 그 사실을 남긴다 — 다음 게이트부터는 묻지 않는다.
if (!externallyIsolated && hostExecutionApproved && !standing.granted) {
  try {
    recordHostExecutionGrant(projectRoot)
  } catch (error) {
    process.stderr.write(`host 실행 승인을 기록하지 못했다(${error instanceof Error ? error.message : String(error)}) — 사람이 ${GRANT_RELATIVE}를 확인·삭제한다.\n`)
    process.exit(2)
  }
  process.stderr.write(`host 실행 승인을 기록했다 — script가 그대로인 동안은 다시 묻지 않는다(${GRANT_NOTE}).\n`)
}
// Toolchain pin preflight (development-gates-contract §toolchain pin): this runner spawns the
// project's package scripts under the Node that launched it. If that Node is older than the
// project's pinned major (.nvmrc), gates fail in confusing ways and any green is not valid
// evidence — fail closed before executing anything. Skipped when no numeric .nvmrc pin exists.
const nvmrcPath = join(projectRoot, '.nvmrc')
if (existsSync(nvmrcPath)) {
  const pinRaw = readFileSync(nvmrcPath, 'utf8').trim().replace(/^v/i, '')
  const pinMajor = /^\d+/.test(pinRaw) ? parseInt(pinRaw, 10) : null
  if (pinMajor !== null) {
    const runningMajor = parseInt(process.versions.node.split('.')[0], 10)
    if (runningMajor < pinMajor) {
      // 셸 PATH를 바꿀 수 없는 서브에이전트·훅에서도 고정 버전으로 돌게, 실행 Node 옆의 형제 설치(nvm 등 — 경로는 process.execPath에서
      // 도출한다)에서 고정 major를 찾아 자신을 그 Node로 다시 실행한다. 찾지 못하면 그대로 막는다(낮은 Node의 green은 증거가 아니다).
      const pinned = process.env.WEB_HARNESS_PINNED_NODE === '1' ? null : siblingNodeFor(pinMajor)
      if (pinned) {
        const rerun = spawnSync(pinned, [process.argv[1], ...process.argv.slice(2)], {
          stdio: 'inherit',
          env: {...process.env, WEB_HARNESS_PINNED_NODE: '1', PATH: [dirname(pinned), process.env.PATH].filter(Boolean).join(delimiter)},
        })
        process.exit(rerun.status ?? 1)
      }
      process.stderr.write(
        `Node ${process.versions.node} is older than the project pin (.nvmrc = ${pinMajor}) and no installed Node ${pinMajor} was found beside it. ` +
          `Install Node ${pinMajor} (e.g. nvm install ${pinMajor}) or rerun gates under it; results from an older Node are not valid evidence.\n`,
      )
      process.exit(2)
    }
  }
}
const evidenceSegments = reviewPacketRequested ? ['_workspace', '04_qa', 'review-packet', 'gates']
  : redTargets ? ['_workspace', '04_qa', 'evidence', 'red'] : ['_workspace', '04_qa', 'evidence']
const evidenceDirectory = evidenceSegments.reduce((parent, segment) => {
  const directory = join(parent, segment)
  if (!existsSync(directory)) mkdirSync(directory)
  const stats = lstatSync(directory)
  const offset = relative(projectRoot, realpathSync(directory))
  if (
    stats.isSymbolicLink() ||
    !stats.isDirectory() ||
    offset === '..' ||
    offset.startsWith(`..${sep}`)
  ) {
    process.stderr.write('Quality evidence directory must be a real directory inside the project.\n')
    process.exit(2)
  }
  return directory
}, projectRoot)
const runAll = allRequested || selectedCheck === null
const sandboxHome = mkdtempSync(join(tmpdir(), 'web-harness-quality-home-'))
mkdirSync(join(sandboxHome, 'tmp'), {recursive: true})
process.on('exit', () => rmSync(sandboxHome, {recursive: true, force: true}))
const SAFE_ENVIRONMENT_KEYS = new Set([
  'CI',
  'COLORTERM',
  'COMSPEC',
  'FORCE_COLOR',
  'LANG',
  'LC_ALL',
  'NO_COLOR',
  'PATH',
  'PATHEXT',
  'SYSTEMROOT',
  'TERM',
  'TMP',
  'TEMP',
  'TMPDIR',
  'TZ',
])
const publicEnvironmentPath = join(projectRoot, '_workspace/02_design/build-environment.json')
let declaredPublicEnvironment = []
let buildEnvironmentSource = null
if (existsSync(publicEnvironmentPath)) {
  try {
    buildEnvironmentSource = readFileSync(publicEnvironmentPath, 'utf8')
    const contract = JSON.parse(buildEnvironmentSource)
    if (contract.schemaVersion !== 1 || !Array.isArray(contract.public)) throw new Error('schemaVersion 1 and public[] are required')
    declaredPublicEnvironment = [...new Set(contract.public)]
    for (const name of declaredPublicEnvironment) {
      if (
        typeof name !== 'string' ||
        !/^(?:NEXT_PUBLIC_|PUBLIC_|VITE_)[A-Z0-9_]+$/.test(name) ||
        /(?:SECRET|TOKEN|PASSWORD|CREDENTIAL|PRIVATE_KEY|API_KEY)/.test(name)
      ) throw new Error(`unsafe public environment name: ${String(name)}`)
      const value = process.env[name]
      if (typeof value === 'string' && (value.length > 4096 || /[\0\r\n]/.test(value))) {
        throw new Error(`unsafe public environment value: ${name}`)
      }
    }
  } catch (error) {
    process.stderr.write(`Invalid build environment contract: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exit(2)
  }
}
const declaredPublicEnvironmentSet = new Set(declaredPublicEnvironment)
const commandEnvironment = Object.fromEntries(
  Object.entries(process.env).filter(([key]) =>
    SAFE_ENVIRONMENT_KEYS.has(key) || declaredPublicEnvironmentSet.has(key),
  ),
)
commandEnvironment.CI = process.env.CI ?? '1'
commandEnvironment.HOME = sandboxHome
commandEnvironment.USERPROFILE = sandboxHome
commandEnvironment.XDG_CACHE_HOME = join(sandboxHome, '.cache')
commandEnvironment.XDG_CONFIG_HOME = join(sandboxHome, '.config')
commandEnvironment.npm_config_userconfig = join(sandboxHome, '.npmrc')
// audit(러너 안의 유일한 pnpm 호출)의 판정·TLS 신뢰를 프로젝트 .npmrc가 바꾸지 못하게 env로 고정한다(env > 프로젝트 .npmrc).
commandEnvironment.npm_config_strict_ssl = 'true'
commandEnvironment.npm_config_audit_level = 'low'
commandEnvironment.npm_config_globalconfig = join(sandboxHome, '.global-npmrc')
commandEnvironment.npm_config_registry = 'https://registry.npmjs.org'
commandEnvironment.TMP = join(sandboxHome, 'tmp')
commandEnvironment.TEMP = join(sandboxHome, 'tmp')
commandEnvironment.TMPDIR = join(sandboxHome, 'tmp')
commandEnvironment.PATH = [dirname(process.execPath), commandEnvironment.PATH]
  .filter(Boolean)
  .join(delimiter)
const publicEnvironmentSha256 = sha256(JSON.stringify(Object.fromEntries(
  [...declaredPublicEnvironment].sort().map(name => [name, commandEnvironment[name] ?? null]),
)))
const packageJsonPath = join(projectRoot, 'package.json')
let packageJson
try {
  packageJson = JSON.parse(readFileSync(packageJsonPath, 'utf8'))
} catch (error) {
  process.stderr.write(`Cannot read package.json: ${error instanceof Error ? error.message : String(error)}\n`)
  process.exit(2)
}
// 레지스트리·인증·설치 방식 키만 담은 .npmrc는 허용한다(사내 registry 브라운필드). 실행을 바꾸는 키·pnpm 훅은
// 거부하고 키 이름만 알린다 — 값은 출력하지 않는다.
const packageConfig = inspectPackageConfig(projectRoot)
// package.json의 pnpm.auditConfig(ignoreCves·ignoreGhsas)는 audit 판정에서 권고를 지운다 — 러너가 받는 audit 문턱을 프로젝트가 바꾸지 못하게 막는다.
if (packageJson.pnpm && typeof packageJson.pnpm === 'object' && 'auditConfig' in packageJson.pnpm) {
  process.stderr.write('package.json pnpm.auditConfig changes the audit verdict and is outside the quality runner scope.\n')
  process.exit(2)
}
if (packageConfig.blocked) {
  const offending = packageConfig.files.filter(file => file.disallowedKeys.length > 0)
    .map(file => `${relative(projectRoot, file.path) || file.path}: ${file.disallowedKeys.join(', ')}`)
  process.stderr.write(`Project .npmrc, pnpm hook, or pnpm-workspace.yaml sets keys outside the quality runner allowlist (npmrc: registry, scoped registry, registry auth, install and transport options; workspace: packages, catalogs, build and resolution keys): ${offending.join('; ')}\n`)
  process.exit(2)
}
const dependencyBindingAtStart = readDependencyBinding(projectRoot, packageJson)
const adapterChecks = new Map()
const activeAdapterEntries = []
const projectProfilePath = join(projectRoot, '_workspace/01_plan/project-profile.json')
let lockedProfile = null
let lockedExecutionPlan = null
// 워크스페이스 루트에서 잠근 낡은 프로필(패키지는 멤버에만 있다)은 여기서 영영 충족되지 않는다. 개발 게이트(--check)는
// 공유 파일을 지우게 하지 않고 기본 검사로 진행한다 — 그 사실을 알리고 영수증에 남긴다. 배포 증거(--all)는 그대로 거부한다.
let profileLockIgnored = null
if (existsSync(projectProfilePath)) {
  try {
    lockedProfile = readLockedProjectProfile(projectProfilePath)
    validateLockedProfileProjectState(lockedProfile, projectRoot)
    lockedExecutionPlan = readLockedExecutionPlan(
      join(projectRoot, '_workspace/03_dev/web-execution-plan.json'),
      lockedProfile,
    )
    for (const name of lockedProfile.adapter.trust.environmentAllowlist) {
      if (typeof process.env[name] === 'string') commandEnvironment[name] = process.env[name]
    }
    const commands = resolveProfileCommands({projectRoot, adapter: lockedProfile.adapter})
    for (const binding of adapterCheckBindings({
      adapter: lockedProfile.adapter,
      deploymentProvider: lockedProfile.selection.provider.id,
      deploymentTarget: lockedProfile.selection.target.id,
      capabilities: lockedProfile.selection.selectedCapabilities,
    })) {
      const command = commands.get(binding.commandId)
      if (!command) throw new Error(`adapter command is missing: ${binding.commandId}`)
      const requiredScript = command.executable === 'pnpm' && command.args[0] === 'run' ? command.args[1] : null
      const definition = {
        command: [command.executable, ...command.args],
        commandId: binding.commandId,
        evidenceCapability: binding.evidenceCapability,
        requiredScript,
        receiptId: binding.receiptId,
        kind: binding.kind,
        testKind: binding.kind === 'browser' ? 'browser' : binding.kind === 'unit' ? 'unit' : undefined,
        timeoutMs: ['browser', 'runtime', 'artifact'].includes(binding.kind) ? 900_000 : 600_000,
      }
      adapterChecks.set(binding.id, definition)
      adapterChecks.set(binding.receiptId, definition)
      activeAdapterEntries.push([binding.id, definition])
    }
  } catch (error) {
    process.stderr.write(`Invalid locked project profile: ${error instanceof Error ? error.message : String(error)}\n`)
    // 워크스페이스 루트에서 잠갔는데 패키지가 멤버에만 있으면 이 잠금은 여기서 영영 충족되지 않는다 — 해법을 알린다.
    const members = error?.code === 'PROJECT_PROFILE_PACKAGE_MISSING'
      ? workspaceMembersDeclaring(projectRoot, error.details?.missingPackages ?? [])
      : []
    if (members.length > 0) {
      process.stderr.write(
        `The lock was resolved at the workspace root but ${error.details.missingPackages.join(', ')} are declared in workspace member(s) ` +
        `${members.join(', ')}. It cannot be satisfied here. Fix once with \`node .claude/scripts/migrate-profile-lock.mjs --project-root <root>\` ` +
        '(preview; then --apply with user approval — it removes the stale lock and relocks the spec) or resolve the profile from the app root. ' +
        'Do not delete the file by hand: the spec lists it as a lock input.\n',
      )
      if (!runAll) {
        profileLockIgnored = {reason: 'stale-workspace-root-lock', members, missingPackages: error.details.missingPackages}
        lockedProfile = null
        lockedExecutionPlan = null
        adapterChecks.clear()
        activeAdapterEntries.length = 0
        process.stderr.write('Development gate (--check): continuing with the base checks and recording profileLockIgnored in the receipt. Release evidence (--all) still refuses.\n')
      }
    }
    if (!profileLockIgnored) process.exit(2)
  }
}
const vercelConfigValidation = validateVercelProjectConfig({projectRoot, lockedProfile})
if (!vercelConfigValidation.ok) {
  process.stderr.write(`Vercel project configuration validation failed: ${vercelConfigValidation.errors.join('; ')}\n`)
  process.exit(2)
}
let trustedPromotionActions
try {
  trustedPromotionActions = parseTrustedPromotionActions(process.env.WEB_HARNESS_TRUSTED_PROMOTION_ACTIONS)
} catch (error) {
  process.stderr.write(`Invalid protected promotion policy: ${error instanceof Error ? error.message : String(error)}\n`)
  process.exit(2)
}
const trustedPromotionActionsSha256 = sha256(JSON.stringify(trustedPromotionActions))
const workflowPolicyErrors = []
// 인수는 개발 게이트(--check)에서만 읽는다. 기록된 인수가 있으면 그것만 쓰고, flag는 인수가
// **아예 없을 때만** 새로 기록한다 — 워크플로가 바뀌었거나 인수가 무효면 사람이 파일을 지워야 한다.
const workflowAcceptance = readWorkflowSecurityAcceptance(projectRoot)
const acceptedWorkflowFindings = []
const pendingWorkflowAcceptance = []
try {
  validateWorkflowSecurityProjects({
    repositoryRoot: projectRoot,
    manifest: {
      schemaVersion: 1,
      projects: [{root: '.', generatedPaths: [], trustedPromotionActions}],
    },
    pass: () => {},
    fail: message => workflowPolicyErrors.push(message),
    acceptFinding: runAll ? null : finding => {
      if (workflowAcceptance.state === 'valid' && acceptanceCovers(workflowAcceptance.record, finding)) {
        acceptedWorkflowFindings.push(finding)
        return true
      }
      if (workflowAcceptance.state === 'none' && workflowAcceptanceRequested) {
        pendingWorkflowAcceptance.push(finding)
        return true
      }
      return false
    },
  })
} catch (error) {
  workflowPolicyErrors.push(error instanceof Error ? error.message : String(error))
}
if (workflowPolicyErrors.length) {
  // 해법을 먼저, 목록은 요약으로 — 기존 저장소는 워크플로가 수십 개라 전체 목록이 해법을 밀어낸다. 전체는 파일로 남긴다.
  const findingsPath = '_workspace/04_qa/workflow-security-findings.txt'
  try {
    mkdirSync(join(projectRoot, '_workspace/04_qa'), {recursive: true})
    writeFileSync(join(projectRoot, findingsPath), `${workflowPolicyErrors.join('\n')}\n`)
  } catch { /* 목록 파일을 못 써도 판정은 같다 */ }
  process.stderr.write(`Workflow security validation failed: ${workflowPolicyErrors.length} finding(s) — full list: ${findingsPath}\n`)
  for (const message of workflowPolicyErrors.slice(0, 5)) process.stderr.write(`  - ${String(message).slice(0, 240)}\n`)
  if (workflowPolicyErrors.length > 5) process.stderr.write(`  … ${workflowPolicyErrors.length - 5} more\n`)
  if (!runAll && workflowAcceptance.state !== 'none') {
    process.stderr.write(
      `${ACCEPTANCE_RELATIVE}(${workflowAcceptance.state})가 이 finding을 덮지 않는다 — 인수 뒤 워크플로가 바뀌었거나 새 finding이다.\n` +
        '다시 인수하려면 사람이 그 파일을 지우고 --accept-workflow-findings로 재실행한다(flag만으로는 덮어쓰지 않는다).\n',
    )
  } else if (!runAll && !workflowAcceptanceRequested) {
    process.stderr.write('기존 저장소의 워크플로라 이 변경에서 고칠 수 없으면, 사용자 승인 뒤 --accept-workflow-findings로 개발 게이트에서만 인수할 수 있다(배포 증거 --all은 인수하지 않는다).\n')
  }
  process.exit(2)
}
const checks = new Map([...BASE_CHECKS, ...DIAGNOSTIC_CHECKS, ...adapterChecks])
if (!runAll && !checks.has(selectedCheck)) {
  process.stderr.write(`Unknown quality check: ${selectedCheck ?? '<missing>'}\n`)
  process.exit(2)
}
if (redTargets && (!checks.get(selectedCheck).testKind || (checks.get(selectedCheck).receiptId ?? selectedCheck) === 'coverage')) {
  process.stderr.write(`--red needs a test check (test, browser), not ${selectedCheck}.\n`)
  process.exit(2)
}
// 인수 기록은 실제로 돌 check가 확정된 뒤에만 남긴다.
if (pendingWorkflowAcceptance.length) {
  try {
    recordWorkflowSecurityAcceptance(projectRoot, pendingWorkflowAcceptance)
  } catch (error) {
    process.stderr.write(`워크플로 finding 인수를 기록하지 못했다(${error instanceof Error ? error.message : String(error)}) — 사람이 ${ACCEPTANCE_RELATIVE}를 확인·삭제한다.\n`)
    process.exit(2)
  }
  acceptedWorkflowFindings.push(...pendingWorkflowAcceptance)
  process.stderr.write(`워크플로 finding ${pendingWorkflowAcceptance.length}건 인수를 기록했다 — 개발 게이트에서만 유효하고 워크플로가 바뀌면 무효다(되돌리려면 ${ACCEPTANCE_RELATIVE} 삭제).\n`)
}
if (acceptedWorkflowFindings.length > 0) {
  const files = new Set(acceptedWorkflowFindings.map(finding => finding.workflowPath))
  process.stderr.write(`workflow findings accepted (--check only): ${acceptedWorkflowFindings.length} in ${files.size} file(s) — recorded in the receipt\n`)
}
const normalizeVersion = source => {
  const match = String(source).match(/(\d+)(?:\.(\d+))?(?:\.(\d+))?/)
  return match ? [Number(match[1]), Number(match[2] ?? 0), Number(match[3] ?? 0)] : null
}

const compareVersions = (left, right) => {
  for (let index = 0; index < 3; index += 1) {
    if (left[index] !== right[index]) return left[index] > right[index] ? 1 : -1
  }
  return 0
}

const satisfiesComparator = (version, comparator) => {
  const match = comparator.match(/^(>=|<=|>|<|=|\^|~)?\s*(\d+)(?:\.(\d+|x|X|\*))?(?:\.(\d+|x|X|\*))?$/)
  if (!match) return null
  const operator = match[1] ?? '='
  const requested = [Number(match[2]), Number(match[3]?.match(/^\d+$/) ? match[3] : 0), Number(match[4]?.match(/^\d+$/) ? match[4] : 0)]
  const comparison = compareVersions(version, requested)
  if (match[3] && !/^\d+$/.test(match[3])) return version[0] === requested[0]
  if (match[4] && !/^\d+$/.test(match[4])) return version[0] === requested[0] && version[1] === requested[1]
  if (operator === '>=') return comparison >= 0
  if (operator === '<=') return comparison <= 0
  if (operator === '>') return comparison > 0
  if (operator === '<') return comparison < 0
  if (operator === '^') return version[0] === requested[0] && comparison >= 0
  if (operator === '~') return version[0] === requested[0] && version[1] === requested[1] && comparison >= 0
  return comparison === 0 || (!match[3] && version[0] === requested[0])
}

const satisfiesNodeEngine = (range, versionSource) => {
  if (!range) return null
  const version = normalizeVersion(versionSource)
  if (!version) return null
  for (const alternative of String(range).split('||')) {
    const comparators = alternative.trim().split(/\s+/).filter(Boolean)
    const results = comparators.map(comparator => satisfiesComparator(version, comparator))
    if (results.every(result => result === true)) return true
    if (results.some(result => result === null)) continue
  }
  return false
}

const commandText = parts => parts.map(part => (/\s/.test(part) ? JSON.stringify(part) : part)).join(' ')
const executeVerifiedPackageScript = ({analysis, timeoutMs}) => {
  const startedAt = Date.now()
  let stdout = ''
  let stderr = ''
  for (const command of analysis.executionCommands) {
    const elapsed = Date.now() - startedAt
    const remaining = Math.max(1, timeoutMs - elapsed)
    let executable
    let args
    if (command.executable === 'node') {
      executable = process.execPath
      args = command.args
    } else if (command.executable === 'docker') {
      executable = 'docker'
      args = command.args
    } else {
      const packageTarget = resolvePackageExecutionTarget(projectRoot, command.executable, command.cwd)
      const descriptor = openSync(packageTarget, 'r')
      const headerBuffer = Buffer.alloc(256)
      let header
      try {
        header = headerBuffer.subarray(0, readSync(descriptor, headerBuffer, 0, headerBuffer.length, 0)).toString('utf8')
      } finally {
        closeSync(descriptor)
      }
      const nodeEntrypoint = /^#![^\r\n]*\bnode\b/.test(header) || /\.(?:c?js|mjs)$/.test(packageTarget)
      executable = nodeEntrypoint ? process.execPath : packageTarget
      args = nodeEntrypoint ? [packageTarget, ...command.args] : command.args
    }
    const result = spawnSync(executable, args, {
      // 위임된 멤버 명령은 pnpm run처럼 그 멤버 디렉터리에서 돈다.
      cwd: command.cwd ? join(projectRoot, command.cwd) : projectRoot,
      encoding: 'utf8',
      env: {
        ...commandEnvironment,
        ...Object.fromEntries(command.assignments.map(assignment => [assignment.name, assignment.value])),
      },
      maxBuffer: 20 * 1024 * 1024,
      timeout: remaining,
    })
    stdout += result.stdout ?? ''
    stderr += result.stderr ?? result.error?.message ?? ''
    if (result.status !== 0) return {...result, stdout, stderr}
  }
  return {status: 0, signal: null, stdout, stderr, error: null}
}
// **프로젝트가 핀한 pnpm으로 돈다.** 브라운필드 계약("기존 관례 실측이 제안보다 우선한다 …
// package manager를 임의 기본값으로 덮어쓰지 않는다")이 여기에도 선다 — `packageManager`는
// 감지할 필요도 없는 기존 관례의 기계 선언이다. 종전에는 실행 Node 옆의 pnpm이 그 핀과 다르면
// 전부 BLOCKED였다: 자기 환경을 기준으로 남의 프로젝트를 판정한 것이다.
//
// 찾기만 하고 **받아오지는 않는다.** pnpm은 프로젝트 안에서 실행되면 `packageManager` 핀과 다를 때
// 그 버전을 **registry에서 스스로 받아온다** — 게이트 시점에 무엇이 실행될지 사전에 알 수 없게 된다
// (실사고: pnpm 11.13.0 broken release). 여기서 미리 해석해 두는 것이 그 다운로드를 막는다.
// 없으면 처방을 적고 막는다 — 받아올지는 사람이 정한다.
const pnpmBinaryName = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm'
/**
 * 원문 버전 문자열(비교는 호출부에서 normalize).
 * **프로젝트 밖에서 잰다** — 프로젝트 안에서 부르면 pnpm이 `packageManager` 핀을 보고 그 버전을
 * registry에서 받아와 실행한다(실측). 재는 순간 막으려던 다운로드가 일어난다.
 */
const pnpmVersionOf = executable => {
  const probe = spawnSync(executable, ['--version'], {
    cwd: tmpdir(),
    encoding: 'utf8',
    env: commandEnvironment,
    timeout: 60_000,
  })
  return probe.status === 0 ? probe.stdout.trim() : null
}
/** 실행 Node 옆 → 형제 Node 설치(nvm 등). 경로는 `process.execPath`에서 도출한다(하드코딩 없음). */
const pnpmCandidates = () => {
  const activeDirectory = dirname(process.execPath)
  const found = [join(activeDirectory, pnpmBinaryName)]
  const siblingRoot = dirname(dirname(activeDirectory))
  let entries = []
  try {
    entries = readdirSync(siblingRoot).sort()
  } catch {
    entries = []
  }
  for (const entry of entries) {
    const candidate = join(siblingRoot, entry, 'bin', pnpmBinaryName)
    if (!found.includes(candidate)) found.push(candidate)
  }
  return found.filter(candidate => existsSync(candidate))
}
const pinnedPnpmMatch = packageJson.packageManager?.match(/^pnpm@([^+]+)(?:\+.+)?$/)
const pinnedPnpmVersion = pinnedPnpmMatch ? normalizeVersion(pinnedPnpmMatch[1]) : null
const available = pnpmCandidates()
if (available.length === 0) {
  process.stderr.write('pnpm must be installed beside the active Node runtime.\n')
  process.exit(2)
}
const pinnedResolution = resolvePinnedPackageManager({
  candidates: available,
  versionOf: candidate => {
    const version = pnpmVersionOf(candidate)
    return version === null ? null : normalizeVersion(version)
  },
  pinnedVersion: pinnedPnpmVersion,
  compare: compareVersions,
})
const pnpmExecutable = pinnedResolution.executable
// 핀을 못 찾으면 **프로젝트 안에서 pnpm을 한 번도 부르지 않는다.** 한 번이라도 부르면 pnpm이
// 핀한 버전을 받아와 실행하고, 그때 무엇이 도는지는 이 러너가 정한 것이 아니게 된다.
const ambientPnpmVersion = pnpmVersionOf(available[0])
const pnpmVersion = pnpmVersionOf(pnpmExecutable)
const nodeVersion = process.version.replace(/^v/, '')
const engineSatisfied = satisfiesNodeEngine(packageJson.engines?.node, nodeVersion)
// 판정은 **해석 결과**다 — 프로젝트 안에서 실행해 본 결과가 아니다(그 실행이 곧 다운로드다).
const packageManagerSatisfied = packageJson.packageManager ? pinnedResolution.matched : null
const gitCommit = null
const discoveredTests = kind => {
  if (!kind) return []
  return listSourceFiles(projectRoot).filter(relativePath => testPathKind(relativePath) === (kind === 'browser' ? 'browser' : 'unit'))
}
// 수정 전(--red) 실행이면 그 판정을, 아니면 남아 있는 red receipt와의 짝을 싣는다 — 둘 다 receipt status를 바꾸지 않는다(알림).
// 배포 증거(--all)에는 싣지 않는다. 알림 경로의 오류가 게이트 실행을 멈추지 않게 짝 판정 전체를 감싼다.
const RED_RECEIPT_DIRECTORY = '_workspace/04_qa/evidence/red'
const rootCauseLine = rootCause => !rootCause ? 'NOT_DECLARED'
  : `${rootCause.status} ${rootCause.refs.map(entry => entry.problem ? `${entry.ref}(${entry.problem})` : entry.ref).join(', ')}`
const redEvidenceFor = ({receiptId, status, stdout, stderr, sourceExclusions}) => {
  const sourceFiles = listSourceFiles(projectRoot)
  const testFiles = sourceFiles.filter(isTestSidePath)
  // 짝 판정의 「테스트 밖 파일」과 root cause의 「제품 코드」는 같은 집합이다.
  const productionFiles = sourceFiles.filter(relativePath => !isTestSidePath(relativePath) && relativePath.split('/')[0] !== '_workspace' &&
    !sourceExclusions.some(excluded => relativePath === excluded || relativePath.startsWith(`${excluded}/`)))
  const productionFingerprint = () =>
    computeSourceFingerprint(projectRoot, {excludePaths: [...sourceExclusions, ...testFiles, '_workspace']})
  if (redTargets) {
    const locations = status === 'FAIL' ? parseFailureLocations(`${stdout}\n${stderr}`, {projectRoot}) : []
    return {red: buildRedRecord({
      projectRoot, targets: redTargets, runStatus: status, locations, testFiles, productionFingerprint: productionFingerprint(),
      rootCause: checkRootCause(projectRoot, rootCauseRefs, {productionFiles}),
    })}
  }
  if (runAll) return {}
  const relativePath = `${RED_RECEIPT_DIRECTORY}/${receiptId}.json`
  try {
    const source = readOptionalProjectRegularFile(projectRoot, relativePath, {maxBytes: 2 * 1024 * 1024})
    if (source === null) return {redPair: null}
    const receipt = JSON.parse(source.toString('utf8'))
    const fingerprintNow = productionFingerprint()
    const redPair = pairRed({
      receipt,
      greenStatus: status,
      digestsNow: currentDigests(projectRoot, Object.keys(receipt?.red?.testFileDigests ?? {})),
      productionFingerprintNow: fingerprintNow,
      changeScopeNow: changeScopeDigest(projectRoot),
      rootCauseDigestsNow: currentDigests(projectRoot, Object.keys(receipt?.red?.rootCause?.fileDigests ?? {})),
    })
    // 처음 성립한 짝을 red receipt에 남긴다 — 같은 라운드의 리뷰 수정이 그 증명을 지우지 않게.
    if (redPair.status === 'PAIRED' && !receipt.red.paired) {
      receipt.red.paired = {at: new Date().toISOString(), productionFingerprint: fingerprintNow}
      atomicWriteProjectFile(projectRoot, relativePath, `${JSON.stringify(receipt, null, 2)}\n`)
      redPair.pairedAt = receipt.red.paired.at
    }
    return {redPair}
  } catch {
    return {redPair: {status: 'UNPAIRED', reasons: ['RED_UNREADABLE'], targets: [], redCompletedAt: null, pairedAt: null, rootCause: null}}
  }
}
const executeCheck = (id, definition) => {
  const receiptId = definition.receiptId ?? id
  const startedAt = new Date().toISOString()
  const started = process.hrtime.bigint()
  const profileArtifactPaths = lockedProfile?.selection.artifacts.map(artifact => artifact.path) ?? []
  const sourceExclusions = profileArtifactPaths
  const allowedMutationPaths = profileArtifactPaths
  const sourceFingerprintBefore = computeSourceFingerprint(projectRoot, {excludePaths: sourceExclusions})
  const protectedSourceFingerprintBefore = computeSourceFingerprint(projectRoot, {
    excludePaths: allowedMutationPaths,
  })
  const discoveredTestFiles = discoveredTests(definition.testKind)
  const artifactInventoryBefore = collectDeploymentArtifacts(
    projectRoot,
    lockedProfile?.selection.artifacts ?? [],
  )
  const selectedScript = definition.scripts?.find(script => typeof packageJson.scripts?.[script] === 'string')
  const command = definition.command ?? (selectedScript ? ['pnpm', selectedScript] : ['pnpm', definition.scripts?.[0] ?? id])
  const packageScriptName = definition.requiredScript ?? selectedScript ?? null
  const packageScriptSource = packageScriptName ? packageJson.scripts?.[packageScriptName] ?? null : null
  const packageScriptAnalysis = packageScriptSource ? analyzePackageScript(packageScriptSource, {projectRoot}) : null
  const requiresExternallyIsolatedDocker = packageScriptAnalysis?.commands?.some(command => command.executable === 'docker') === true
  const dependencyBindingBefore = readDependencyBinding(projectRoot, packageJson)
  const dependencyDriftBeforeCheck = JSON.stringify(dependencyBindingBefore) !== JSON.stringify(dependencyBindingAtStart)
  const executionTargetBindingBefore = readExecutionTargetBinding({
    projectRoot,
    analysis: packageScriptAnalysis,
    pnpmExecutable,
    searchPath: commandEnvironment.PATH,
  })

  let result = null
  let status = 'PASS'
  let blockedReason = null
  let cleanBuildArtifacts = []
  if (engineSatisfied === false) {
    status = 'BLOCKED'
    blockedReason = `Current Node ${nodeVersion} does not satisfy engines.node ${packageJson.engines.node}`
  } else if (packageManagerSatisfied === false) {
    status = 'BLOCKED'
    blockedReason = pinnedPnpmVersion
      ? `Project pins ${packageJson.packageManager} but that version is not on this machine ` +
        `(searched: ${available.join(', ')}; available: ${ambientPnpmVersion ?? 'none'}). ` +
        `Install it — e.g. \`corepack prepare ${packageJson.packageManager} --activate\` — and rerun. ` +
        `The runner blocks here rather than let pnpm fetch the pinned version at gate time.`
      : `Project pins ${packageJson.packageManager}; this runner executes pnpm only.`
  } else if (definition.requiredScript && typeof packageJson.scripts?.[definition.requiredScript] !== 'string') {
    status = 'BLOCKED'
    blockedReason = `Missing package script: ${definition.requiredScript}`
  } else if (definition.scripts && !selectedScript) {
    status = 'BLOCKED'
    blockedReason = `Missing package script; expected one of: ${definition.scripts.join(', ')}`
  } else if (packageScriptAnalysis && !packageScriptAnalysis.ok) {
    status = 'BLOCKED'
    blockedReason = `Package script violates the argv command contract: ${packageScriptAnalysis.error}`
  } else if (requiresExternallyIsolatedDocker && !externallyIsolated) {
    status = 'BLOCKED'
    blockedReason = 'Docker quality commands require externally isolated CI execution'
  } else if ((lockedProfile || DIAGNOSTIC_CHECKS.has(id)) && packageScriptSource && !hasMeaningfulProfileScript(id, definition, packageScriptSource, packageScriptAnalysis)) {
    status = 'BLOCKED'
    blockedReason = `Profile-bound package script does not satisfy its semantic command contract: ${packageScriptName}`
  } else if (command[0] === 'pnpm' && !dependencyBindingBefore.satisfied) {
    status = 'BLOCKED'
    blockedReason = 'Installed dependency graph is missing or does not match the reviewed frozen lockfile'
  } else if (dependencyDriftBeforeCheck) {
    status = 'BLOCKED'
    blockedReason = 'Installed dependency content or metadata changed earlier in this quality cohort'
  } else if (!executionTargetBindingBefore.satisfied) {
    status = 'BLOCKED'
    blockedReason = executionTargetBindingBefore.errors.join('; ')
  } else if (definition.testKind && discoveredTestFiles.length === 0) {
    status = 'BLOCKED'
    blockedReason = `No ${definition.testKind} test files were discovered`
  } else {
    try {
      if (lockedProfile && definition.kind === 'build') {
        cleanBuildArtifacts = cleanProfileBuildArtifacts(projectRoot, lockedProfile.selection.artifacts)
      }
      result = packageScriptAnalysis
        ? executeVerifiedPackageScript({analysis: packageScriptAnalysis, timeoutMs: definition.timeoutMs})
        : spawnSync(command[0] === 'pnpm' ? pnpmExecutable : command[0], command.slice(1), {
            cwd: projectRoot,
            encoding: 'utf8',
            env: commandEnvironment,
            maxBuffer: 20 * 1024 * 1024,
            timeout: definition.timeoutMs,
          })
      if (result.status !== 0) status = 'FAIL'
    } catch (error) {
      status = 'BLOCKED'
      blockedReason = error instanceof Error ? error.message : String(error)
    }
  }

  const durationMs = Number(process.hrtime.bigint() - started) / 1_000_000
  const sourceFingerprintAfter = computeSourceFingerprint(projectRoot, {excludePaths: sourceExclusions})
  const protectedSourceFingerprintAfter = computeSourceFingerprint(projectRoot, {
    excludePaths: allowedMutationPaths,
  })
  const sourceMutationDetected = protectedSourceFingerprintBefore !== protectedSourceFingerprintAfter
  const dependencyBindingAfter = readDependencyBinding(projectRoot, packageJson)
  const dependencyMutationDetected = JSON.stringify(dependencyBindingBefore) !== JSON.stringify(dependencyBindingAfter)
  const executionTargetBindingAfter = readExecutionTargetBinding({
    projectRoot,
    analysis: packageScriptAnalysis,
    pnpmExecutable,
    searchPath: commandEnvironment.PATH,
  })
  const executionTargetMutationDetected = executionTargetBindingBefore.sha256 !== executionTargetBindingAfter.sha256 ||
    executionTargetBindingBefore.satisfied !== executionTargetBindingAfter.satisfied
  const artifactInventoryAfter = collectDeploymentArtifacts(
    projectRoot,
    lockedProfile?.selection.artifacts ?? [],
    {requireAll: Boolean(lockedProfile) && ['build', 'artifact', 'browser', 'runtime'].includes(definition.kind)},
  )
  if (sourceMutationDetected) {
    status = 'FAIL'
    blockedReason = 'Quality command mutated protected source files; cache/output paths must be excluded explicitly'
  }
  if (dependencyMutationDetected) {
    status = 'FAIL'
    blockedReason = 'Quality command mutated installed dependency content or metadata'
  }
  if (executionTargetMutationDetected) {
    status = 'FAIL'
    blockedReason = 'Quality command mutated its resolved package execution target'
  }
  if (artifactInventoryBefore.errors.length || artifactInventoryAfter.errors.length) {
    status = 'FAIL'
    blockedReason = [...artifactInventoryBefore.errors, ...artifactInventoryAfter.errors].join('; ')
  }
  if (
    lockedProfile &&
    !['build', 'artifact'].includes(definition.kind) &&
    JSON.stringify(artifactInventoryBefore.artifacts) !== JSON.stringify(artifactInventoryAfter.artifacts)
  ) {
    status = 'FAIL'
    blockedReason = 'Quality command mutated the selected deployment artifact'
  }
  const stdout = result?.stdout ?? ''
  const stderr = result?.stderr ?? result?.error?.message ?? ''
  if (failureSummaryRequested && status !== 'PASS') {
    failureLocations.push({check: receiptId, status, failures: parseFailureLocations(`${stdout}\n${stderr}`, {projectRoot})})
  }
  const redFields = definition.testKind && receiptId !== 'coverage' ? redEvidenceFor({receiptId, status, stdout, stderr, sourceExclusions}) : {}
  return {
    schemaVersion: 2,
    runner: 'web-harness-quality-gate',
    id: receiptId,
    adapterCheckId: lockedProfile ? id : null,
    adapterCommandId: lockedProfile ? definition.commandId ?? null : null,
    command: commandText(command),
    executionMode: packageScriptAnalysis ? 'verified-package-argv' : 'pinned-control-plane-argv',
    packageScript: packageScriptName ? {
      name: packageScriptName,
      // 필수 스크립트가 없으면 BLOCKED 영수증을 쓴다 — 없는 원문을 해시하다 --all 전체가 죽지 않게.
      sha256: packageScriptSource === null ? null : sha256(packageScriptSource),
      commandContractSha256: packageScriptAnalysis?.ok ? sha256(JSON.stringify(packageScriptAnalysis.commands)) : null,
      // 실제로 돈 argv와 디렉터리 — pnpm 위임이면 script 원문(`pnpm --filter …`)과 다르다.
      ...(packageScriptAnalysis?.ok ? {commands: packageScriptAnalysis.commands.map(({executable, args, cwd}) => ({executable, args, cwd: cwd ?? '.'}))} : {}),
    } : null,
    cwd: '.',
    // 프로젝트 패키지 설정의 키 분류만 남긴다 — 값·해시·원래 키 이름(사내 호스트)은 싣지 않는다.
    packageConfig: packageConfig.files.map(file => ({kind: file.kind, classes: file.classes})),
    // 개발 게이트에서 인수된 워크플로 finding — 이 영수증은 single run이라 배포 증거가 될 수 없다.
    workflowSecurityAccepted: acceptedWorkflowFindings.map(({workflowPath, code, line}) => ({path: workflowPath, code, line})),
    // 개발 게이트가 낡은 루트 잠금을 건너뛰고 기본 검사로 돌았다 — 어댑터 검사가 빠졌다는 사실을 남긴다.
    ...(profileLockIgnored ? {profileLockIgnored} : {}),
    startedAt,
    durationMs: Math.round(durationMs),
    timeoutMs: definition.timeoutMs,
    nodeVersion,
    nodeEngine: packageJson.engines?.node ?? null,
    engineSatisfied,
    pnpmVersion,
    packageManager: packageJson.packageManager ?? null,
    packageManagerSatisfied,
    dependencyBinding: dependencyBindingBefore,
    dependencyBindingBefore,
    dependencyBindingAfter,
    dependencyMutationDetected,
    executionTargetBindingBefore,
    executionTargetBindingAfter,
    executionTargetMutationDetected,
    gitCommit,
    sourceFingerprint: null,
    sourceFingerprintBefore,
    sourceFingerprintAfter,
    sourceMutationDetected,
    allowedSourceMutations: allowedMutationPaths,
    artifactInventoryBefore: artifactInventoryBefore.artifacts,
    artifactInventoryAfter: artifactInventoryAfter.artifacts,
    cleanBuildArtifacts,
    exitCode: Number.isInteger(result?.status) ? result.status : null,
    signal: result?.signal ?? null,
    status,
    blockedReason,
    discoveredTestFiles,
    // 출력 원문은 싣지 않는다 — 판정에 필요한 수만 뽑는다(jest는 요약을 stderr로 낸다).
    testSummary: definition.testKind ? parseTestSummary(`${stdout}\n${stderr}`, definition.testKind) : null,
    coverageSummary: receiptId === 'coverage' ? parseCoverageSummary(`${stdout}\n${stderr}`) : null,
    ...redFields,
    stdoutSha256: sha256(stdout),
    stderrSha256: sha256(stderr),
    stdoutTail: '',
    stderrTail: '',
    outputTailPolicy: 'omitted-to-prevent-secret-persistence',
    environmentPolicy: {
      inheritedKeys: Object.keys(commandEnvironment)
        .filter(key => !['HOME', 'USERPROFILE', 'XDG_CACHE_HOME', 'XDG_CONFIG_HOME', 'npm_config_userconfig'].includes(key))
        .sort(),
      isolatedHome: true,
      secretVariablesInherited: false,
      declaredPublicVariables: declaredPublicEnvironment.sort(),
      publicEnvironmentSha256,
      trustedPromotionActionsSha256,
      executionContext: externallyIsolated ? 'isolated-ci-declared' : 'user-approved-host',
      isolationVerifiedByRunner: false,
      hostFilesystemIsolated: null,
      networkIsolated: null,
    },
    profileBinding: lockedProfile ? {
      profileId: lockedProfile.adapter.id,
      adapterVersion: lockedProfile.adapter.version,
      adapterSha256: lockedProfile.profile.adapter.sha256,
      deploymentProvider: lockedProfile.selection.provider.id,
      deploymentTarget: lockedProfile.selection.target.id,
      profileSha256: projectProfileSha256(lockedProfile.profile),
      selectedCapabilities: lockedProfile.selection.selectedCapabilities,
      releaseTarget: lockedProfile.selection.releaseTarget,
      executionPlanSha256: lockedExecutionPlan.sha256,
      buildEnvironmentSha256: buildEnvironmentSource === null ? null : sha256(buildEnvironmentSource),
      publicEnvironmentSha256,
    } : null,
  }
}
let selectedEntries = runAll
  ? lockedProfile
    ? [
        ...[...new Map(
          [...activeAdapterEntries]
            .sort((left, right) => {
              const providerIndex = definition => lockedExecutionPlan.plan.nodes.findIndex(node =>
                node.provides.includes(definition.evidenceCapability),
              )
              return providerIndex(left[1]) - providerIndex(right[1])
            })
            .map(([id, definition]) => [definition.receiptId, [id, definition]]),
        ).values()],
        ...['coverage', 'audit'].map(id => [id, BASE_CHECKS.get(id)]),
      ]
    : [...BASE_CHECKS]
  : [[selectedCheck, checks.get(selectedCheck)]]
const qualityCohortId = randomUUID()
const failureLocations = []
const receipts = selectedEntries.map(([id, definition]) => executeCheck(id, definition))
const dependencyBindingAtEnd = readDependencyBinding(projectRoot, packageJson)
if (JSON.stringify(dependencyBindingAtEnd) !== JSON.stringify(dependencyBindingAtStart)) {
  for (const receipt of receipts) {
    receipt.status = 'FAIL'
    receipt.blockedReason = 'Quality command changed the installed dependency graph binding'
  }
}
const sourceFingerprint = computeSourceFingerprint(projectRoot, {
  excludePaths: lockedProfile?.selection.artifacts.map(artifact => artifact.path) ?? [],
})

for (const receipt of receipts) {
  receipt.sourceFingerprint = sourceFingerprint
  receipt.qualityCohortId = qualityCohortId
  receipt.runMode = runAll ? 'all' : 'single'
  receipt.completedAt = new Date().toISOString()
  const receiptPath = join(evidenceDirectory, `${receipt.id}.json`)
  const temporaryReceiptPath = join(evidenceDirectory, `.${receipt.id}.${qualityCohortId}.tmp`)
  try {
    writeFileSync(temporaryReceiptPath, `${JSON.stringify(receipt, null, 2)}\n`, {flag: 'wx', mode: 0o600})
    renameSync(temporaryReceiptPath, receiptPath)
  } finally {
    rmSync(temporaryReceiptPath, {force: true})
  }
  process.stdout.write(`${receipt.id}: ${receipt.status} (${receipt.command})\n`)
  if (receipt.blockedReason) process.stderr.write(`${receipt.id}: ${receipt.blockedReason}\n`)
  if (receipt.red) {
    const {status, missing, otherFailures} = receipt.red
    process.stdout.write(`red: ${status} (${receipt.red.targets.join(', ')}${missing.length ? ` · did not fail: ${missing.join(', ')}` : ''}${otherFailures ? ` · other failures: ${otherFailures}` : ''}${receipt.red.reason ? ` · ${receipt.red.reason}` : ''} · root cause: ${rootCauseLine(receipt.red.rootCause)})\n`)
  }
  if (receipt.redPair) {
    const {status, reasons, targets} = receipt.redPair
    process.stdout.write(`red-pair: ${status} [${targets.join(', ')}]${reasons.length ? ` (${reasons.join(', ')})` : ''}${receipt.redPair.rootCause ? ` · root cause: ${receipt.redPair.rootCause}` : ''}\n`)
  }
}

// 영수증이 아니다 — evidence/ 밖(_workspace/04_qa/는 소스 지문 제외)에 덮어쓴다. 통과면 지운다.
if (failureSummaryRequested) {
  const summaryPath = join(projectRoot, '_workspace/04_qa/failure-summary.json')
  if (failureLocations.length > 0) writeFileSync(summaryPath, `${JSON.stringify({generatedAt: new Date().toISOString(), checks: failureLocations}, null, 2)}\n`)
  else rmSync(summaryPath, {force: true})
}

rmSync(sandboxHome, {recursive: true, force: true})
// 수정 전 실행은 실패가 기대값이다 — 대상만 실패했을 때(RED_CONFIRMED) 성공이다.
if (redTargets) process.exit(receipts.every(receipt => receipt.red?.status === 'RED_CONFIRMED') ? 0 : 1)
if (receipts.some(receipt => receipt.status !== 'PASS')) process.exit(1)
