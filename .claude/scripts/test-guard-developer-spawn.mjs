#!/usr/bin/env node
// test-guard-developer-spawn.mjs — developer 스폰 순간의 점검이 막을 것만 막고, 묻고, 알리는가.
import assert from 'node:assert/strict'
import test from 'node:test'
import {spawnSync} from 'node:child_process'
import {mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {dirname, join, resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {directCheckInstruction, judgeDeveloperSpawn} from './guard-developer-spawn.mjs'
import {checkScopeSize} from './validate-development-readiness.mjs'
import {recordWorkflowSecurityAcceptance} from './workflow-security-acceptance.mjs'
import {validateWorkflowSecurityProjects} from './workflow-security-lib.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '../..')

const withProject = (files, run) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'wh-spawn-guard-')))
  const root = join(base, 'project')
  const home = join(base, 'home')
  mkdirSync(root, {recursive: true})
  mkdirSync(home, {recursive: true})
  try {
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), {recursive: true})
      writeFileSync(join(root, path), content)
    }
    const spawn = (toolInput, {session = 's1', tool = 'Agent', raw = null} = {}) => {
      const result = spawnSync(process.execPath, [join(HERE, 'guard-developer-spawn.mjs')], {encoding: 'utf8', cwd: root,
        env: {...process.env, CLAUDE_PROJECT_DIR: root, HOME: home, USERPROFILE: home},
        input: raw ?? JSON.stringify({tool_name: tool, session_id: session, cwd: root, tool_input: toolInput})})
      return {code: result.status, stderr: result.stderr, output: result.stdout ? JSON.parse(result.stdout).hookSpecificOutput : null}
    }
    const start = session => spawnSync(process.execPath, [join(HERE, 'inject-implementation-references.mjs')], {encoding: 'utf8', cwd: root,
      env: {...process.env, CLAUDE_PROJECT_DIR: root, HOME: home, USERPROFILE: home},
      input: JSON.stringify({hook_event_name: 'SubagentStart', agent_type: 'developer', agent_id: `a-${session}`, session_id: session, cwd: root})})
    return run({root, spawn, start})
  } finally { rmSync(base, {recursive: true, force: true}) }
}
const scope = (count, extra = {}) => '# scope\n\n```json change-scope\n'
  + `${JSON.stringify({ALLOWED_PATHS: Array.from({length: count}, (_, index) => `src/m${index}.ts`), ...extra})}\n` + '```\n'
const developer = (prompt = '범위 안에서 구현한다.') => ({subagent_type: 'web-harness:developer', prompt})
const WORKFLOW = 'name: ci\non: push\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n'

const INSTRUCTIONS = [
  '- 가능하면 영향 받은 테스트 파일을 직접 돌려 확인한다(`pnpm --filter user exec vitest run <파일>` 등). 못 돌리면 그 사실을 적는다.',
  '`pnpm type-check` · `pnpm lint` · `pnpm test`(관련 파일 우선) 를 실제로 돌려 결과를 반환에 적는다.',
  '가능하면 `pnpm test src/widgets` 로 확인한다.',
  '끝나면 `pnpm exec vitest run a.test.mjs` 를 돌려 결과를 보고하라(역할 훅이 pnpm 을 막으면 막혔다고만 보고 — main 이 돌린다).',
  '끝나면 `npx eslint src` 를 돌린다.',
  'Run `pnpm -r test` before you return.',
]
const NOT_INSTRUCTIONS = [
  'pnpm 이 막혀 있으면 테스트를 돌리지 못한 사실만 적는다.',
  'pnpm 은 훅이 막으니 돌리지 않는다.',
  '`pnpm test`를 직접 돌리지 않는다 — 실행기 `--check test`로 돌린다.',
  '`pnpm exec prettier --check` 가 이 파일을 실패로 본다.',
  '메인이 `pnpm test`를 돌려 3건 실패를 확인했다.',
  '`pnpm install --ignore-scripts`를 실행한다.',
  '`run-quality-gates --project /p --check test --failure-summary`를 돌려 고친다.',
  'Do not run `pnpm test`.',
  '테스트는 `pnpm test` 대신 실행기 `run-quality-gates --project /p --check test --failure-summary`로 돌린다.',
  'Use `run-quality-gates --check test` instead of `pnpm test`.',
  '사용자가 `pnpm test`를 돌려 3건 실패를 확인했다.',
  'CI의 `pnpm run lint`가 이 파일에서 실패한다 — import 순서를 고친다.',
  '이 저장소의 test 스크립트는 `pnpm exec vitest run`이다.',
]

test('지시 판별: 직접 실행 지시만 잡고 금지·결과 서술·메인이 한 일은 지나친다', () => {
  for (const line of INSTRUCTIONS) assert.ok(directCheckInstruction(line), line)
  for (const line of NOT_INSTRUCTIONS) assert.equal(directCheckInstruction(line), null, line)
})

test('직접 실행 지시는 막고 실행기 명령을 준다 — 계획 패스에도 같다', () => withProject({'_workspace/03_dev/change-scope.md': scope(1, {PHASE: 'plan'})}, ({spawn}) => {
  for (const tool of ['Agent', 'Task']) {
    const denied = spawn(developer(INSTRUCTIONS[0]), {tool})
    assert.equal(denied.code, 2)
    assert.match(denied.stderr, /run-quality-gates .*--check/)
  }
  assert.deepEqual([spawn(developer()).code, spawn(developer()).output], [0, null])
}))

test('developer가 아닌 스폰에는 관여하지 않는다', () => withProject({'_workspace/03_dev/change-scope.md': scope(20)}, ({spawn}) => {
  for (const type of ['web-harness:code-reviewer', 'general-purpose', undefined]) {
    const result = spawn({subagent_type: type, prompt: INSTRUCTIONS[0]})
    assert.deepEqual([result.code, result.output], [0, null], String(type))
  }
}))

test('범위 크기: 8곳은 조용하고 9곳은 한 세션에 한 번 알린다 — 막지도 묻지도 않는다', () => {
  withProject({'_workspace/03_dev/change-scope.md': scope(8)}, ({root, spawn}) => {
    assert.equal(spawn(developer()).output, null)
    assert.equal(checkScopeSize(root).state, 'PASS')
  })
  withProject({'_workspace/03_dev/change-scope.md': scope(9)}, ({root, spawn}) => {
    const first = spawn(developer())
    assert.equal(first.code, 0)
    assert.match(first.output.additionalContext, /9곳/)
    assert.equal(first.output.permissionDecision, undefined)
    assert.equal(spawn(developer()).output, null)
    assert.ok(spawn(developer(), {session: 's2'}).output)
    writeFileSync(join(root, '_workspace/03_dev/change-scope.md'), scope(10))
    assert.match(spawn(developer()).output.additionalContext, /10곳/)
    assert.equal(checkScopeSize(root).state, 'WARN')
  })
  withProject({'_workspace/03_dev/change-scope.md': scope(20, {PHASE: 'plan'})}, ({root, spawn}) => {
    assert.equal(spawn(developer()).output, null)
    assert.equal(checkScopeSize(root).state, 'SKIPPED')
  })
  withProject({}, ({root}) => assert.equal(checkScopeSize(root).state, 'SKIPPED'))
})

test('인수되지 않은 워크플로 finding은 세션마다 한 번 묻고, 내용이 바뀌면 다시 묻는다', () => withProject({'package.json': '{}', '.github/workflows/ci.yml': WORKFLOW}, ({root, spawn}) => {
  const first = spawn(developer())
  assert.equal(first.output.permissionDecision, 'ask')
  assert.match(first.output.permissionDecisionReason, /워크플로 보안 finding \d+건/)
  assert.equal(spawn(developer()).output, null)
  writeFileSync(join(root, '.github/workflows/deploy.yml'), WORKFLOW)
  assert.equal(spawn(developer()).output.permissionDecision, 'ask')
}))

test('질문을 받고 시작한 스폰은 기억해 다음 세션에 묻지 않고, 거절 뒤 재스폰은 기억하지 않는다', () => withProject({'package.json': '{}', '.github/workflows/ci.yml': WORKFLOW}, ({root, spawn, start}) => {
  assert.equal(spawn(developer()).output.permissionDecision, 'ask')
  assert.equal(spawn(developer()).output, null, '거절된 뒤 다시 부른 스폰')
  start('s1')
  assert.equal(spawn(developer(), {session: 's2'}).output.permissionDecision, 'ask', '질문 없이 나간 스폰을 사용자의 결정으로 읽었다')
  start('s2')
  assert.equal(spawn(developer(), {session: 's3'}).output, null, '진행한 결정을 기억하지 않았다')
  writeFileSync(join(root, '.github/workflows/ci.yml'), `${WORKFLOW}# changed\n`)
  assert.equal(spawn(developer(), {session: 's4'}).output.permissionDecision, 'ask', '워크플로가 바뀌었는데 묻지 않았다')
}))

test('거절된 질문은 다음 스폰이 계획 패스이거나 막힌 스폰이어도 진행 결정이 되지 않는다', () => withProject({'package.json': '{}', '.github/workflows/ci.yml': WORKFLOW}, ({root, spawn, start}) => {
  assert.equal(spawn(developer()).output.permissionDecision, 'ask')
  mkdirSync(join(root, '_workspace/03_dev'), {recursive: true})
  writeFileSync(join(root, '_workspace/03_dev/change-scope.md'), scope(1, {PHASE: 'plan'}))
  assert.equal(spawn(developer()).output, null)
  start('s1')
  rmSync(join(root, '_workspace'), {recursive: true})
  assert.equal(spawn(developer(), {session: 's2'}).output.permissionDecision, 'ask', '거절된 질문을 진행 결정으로 적었다')
  assert.equal(spawn(developer(INSTRUCTIONS[0]), {session: 's2'}).code, 2)
  start('s2')
  assert.equal(spawn(developer(), {session: 's3'}).output.permissionDecision, 'ask')
}))

test('함께 뜬 스폰: 질문 표시가 남은 채 질문 없이 나가는 스폰은 그 표시를 지운다', () => withProject({'package.json': '{}', '.github/workflows/ci.yml': WORKFLOW}, ({root}) => {
  const home = join(dirname(root), 'home')
  const input = {tool_name: 'Agent', session_id: 'p', cwd: root, tool_input: developer()}
  assert.equal(judgeDeveloperSpawn(input, {root, home}).output.hookSpecificOutput.permissionDecision, 'ask')
  const path = join(home, '.claude/web-harness/sessions/spawn-p.json')
  const asked = readFileSync(path, 'utf8')
  assert.match(asked, /pending-workflow/)
  // 두 훅이 겹친 순간을 재현한다 — 첫 지우기 뒤에 다른 스폰의 표시가 들어온다.
  let writes = 0
  const racing = {...input, get tool_input() { writes += 1; if (writes > 1) writeFileSync(path, asked); return developer() }}
  assert.equal(judgeDeveloperSpawn(racing, {root, home}), null)
  assert.ok(writes > 1, '경합을 재현하지 못했다')
  assert.doesNotMatch(readFileSync(path, 'utf8'), /pending-workflow/)
}))

test('물었다고 기록할 수 없으면 묻지 않고 알리기만 한다 — 매번 거부되는 길을 만들지 않는다', () => withProject({'package.json': '{}', '.github/workflows/ci.yml': WORKFLOW}, ({spawn}) => {
  const result = spawn(developer(), {session: null})
  assert.equal(result.output.permissionDecision, undefined)
  assert.match(result.output.additionalContext, /사용자에게 정하게 한다/)
}))

test('물은 스폰에서는 크기 알림을 소진하지 않는다 — 다음 스폰이 받는다', () => withProject({'package.json': '{}', '.github/workflows/ci.yml': WORKFLOW,
  '_workspace/03_dev/change-scope.md': scope(9)}, ({spawn}) => {
  const first = spawn(developer())
  assert.equal(first.output.permissionDecision, 'ask')
  assert.doesNotMatch(first.output.additionalContext, /9곳/)
  assert.match(spawn(developer()).output.additionalContext, /9곳/)
}))

test('인수된 finding은 묻지 않고, 인수한 워크플로가 바뀌면 다시 묻는다', () => withProject({'package.json': '{}', '.github/workflows/ci.yml': WORKFLOW}, ({root, spawn}) => {
  const findings = []
  validateWorkflowSecurityProjects({repositoryRoot: root, manifest: {schemaVersion: 1, projects: [{root: '.', generatedPaths: [], trustedPromotionActions: []}]},
    pass: () => {}, fail: () => {}, acceptFinding: finding => { findings.push(finding); return true }})
  recordWorkflowSecurityAcceptance(root, findings)
  assert.equal(spawn(developer()).output, null)
  writeFileSync(join(root, '.github/workflows/ci.yml'), `${WORKFLOW}# changed\n`)
  assert.equal(spawn(developer()).output.permissionDecision, 'ask')
}))

test('워크플로가 없거나 입력이 깨졌으면 스폰을 세우지 않는다', () => withProject({'package.json': '{}'}, ({spawn}) => {
  assert.deepEqual([spawn(developer()).code, spawn(developer()).output], [0, null])
  assert.equal(spawn(null, {raw: 'not json'}).code, 0)
}))

test('세 배선(원본·프로젝트·플러그인)에 모두 실린다', () => {
  for (const file of ['settings.json', 'settings.project.json']) {
    const groups = JSON.parse(readFileSync(join(ROOT, '.claude', file), 'utf8')).hooks.PreToolUse
    assert.ok(groups.some(group => group.matcher === 'Agent|Task' && group.hooks.some(hook => hook.command.includes('guard-developer-spawn.mjs'))), file)
  }
  assert.match(readFileSync(join(HERE, 'build-plugin.mjs'), 'utf8'), /^ {2}\['Agent\|Task', 'guard-developer-spawn\.mjs'\],$/m)
})
