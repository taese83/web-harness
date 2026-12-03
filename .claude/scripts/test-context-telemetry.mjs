#!/usr/bin/env node
// test-context-telemetry.mjs — 메인 세션 도구 결과 크기 기록(막지 않는다)과 집계.
import assert from 'node:assert/strict'
import test from 'node:test'
import {spawnSync} from 'node:child_process'
import {existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {fileURLToPath} from 'node:url'

const hook = fileURLToPath(new URL('./record-context-telemetry.mjs', import.meta.url))
const report = fileURLToPath(new URL('./report-execution-telemetry.mjs', import.meta.url))
const withProject = (fn, {harness = true} = {}) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'wh-ctx-')))
  try {
    if (harness) mkdirSync(join(root, '_workspace/04_qa'), {recursive: true})
    return fn(root)
  } finally { rmSync(root, {recursive: true, force: true}) }
}
const run = (root, input) => spawnSync(process.execPath, [hook], {input: JSON.stringify({cwd: root, session_id: 's1', ...input}), encoding: 'utf8', env: {...process.env, CLAUDE_PROJECT_DIR: root}})
const rowsOf = root => readFileSync(join(root, '_workspace/04_qa/context-telemetry.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))

test('메인 세션의 도구 결과 크기와 대상만 기록한다 — 내용은 남기지 않는다', () => {
  withProject(root => {
    const secret = 'SECRET-CONTENT-7731'.repeat(10)
    assert.equal(run(root, {tool_name: 'Bash', tool_input: {command: 'node .claude/scripts/run-quality-gates.mjs --check lint'}, tool_response: {stdout: secret}}).status, 0)
    assert.equal(run(root, {tool_name: 'Read', tool_input: {file_path: join(root, '_workspace/01_plan/feature-plan.md'), offset: 70, limit: 48}, tool_response: 'x'.repeat(300)}).status, 0)
    assert.equal(run(root, {tool_name: 'Agent', tool_input: {subagent_type: 'web-harness:developer', prompt: 'p'}, tool_response: 'done'}).status, 0)
    const rows = rowsOf(root)
    assert.deepEqual(rows.map(row => row.target), ['script:run-quality-gates', '_workspace/01_plan/feature-plan.md#70+48', 'agent:web-harness:developer'])
    assert.ok(rows[0].bytes > 190)
    assert.doesNotMatch(readFileSync(join(root, '_workspace/04_qa/context-telemetry.jsonl'), 'utf8'), /SECRET-CONTENT/)
  })
})

test('서브에이전트·비하네스 프로젝트는 기록하지 않고, 어떤 경우에도 막지 않는다', () => {
  withProject(root => {
    assert.equal(run(root, {tool_name: 'Bash', agent_type: 'developer', tool_input: {command: 'ls'}, tool_response: 'a'}).status, 0)
    assert.equal(existsSync(join(root, '_workspace/04_qa/context-telemetry.jsonl')), false)
  })
  withProject(root => {
    assert.equal(run(root, {tool_name: 'Bash', tool_input: {command: 'ls'}, tool_response: 'a'}).status, 0)
    assert.equal(existsSync(join(root, '_workspace')), false, '하네스가 아닌 프로젝트에 _workspace를 만들었다')
  }, {harness: false})
  assert.equal(spawnSync(process.execPath, [hook], {input: '{', encoding: 'utf8'}).status, 0, '깨진 입력에 도구 흐름을 막았다')
})

test('기록 자리가 심링크면 따라 쓰지 않는다', () => {
  withProject(root => {
    const outside = join(root, 'outside.txt')
    writeFileSync(outside, 'keep\n')
    symlinkSync(outside, join(root, '_workspace/04_qa/context-telemetry.jsonl'))
    assert.equal(run(root, {tool_name: 'Bash', tool_input: {command: 'ls'}, tool_response: 'a'}).status, 0)
    assert.equal(readFileSync(outside, 'utf8'), 'keep\n')
  })
})

test('집계: 도구·대상별 바이트 합을 보여 준다', () => {
  withProject(root => {
    run(root, {tool_name: 'Bash', tool_input: {command: 'cat big.md'}, tool_response: 'y'.repeat(5000)})
    run(root, {tool_name: 'Bash', tool_input: {command: 'cat big.md'}, tool_response: 'y'.repeat(5000)})
    const result = spawnSync(process.execPath, [report, '--project', root], {encoding: 'utf8'})
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /메인 세션 도구 결과: 2회/)
    assert.match(result.stdout, /Bash bash:cat: 2회/)
  })
})

test('env 할당·명령 원문은 남지 않고, 하네스 문서·소스 읽기는 분류된다', () => {
  withProject(root => {
    run(root, {tool_name: 'Bash', tool_input: {command: 'API_TOKEN=tok-9912 node x.js'}, tool_response: 'a'})
    run(root, {tool_name: 'Bash', tool_input: {command: 'sed -n 1,80p /plugin/.claude/scripts/run-quality-gates.mjs'}, tool_response: 'a'})
    run(root, {tool_name: 'Bash', tool_input: {command: 'cat _workspace/.contracts/skills/web-orchestrator/references/x.md'}, tool_response: 'a'})
    run(root, {tool_name: 'Read', tool_input: {file_path: '/plugin/.claude/skills/wh/SKILL.md'}, tool_response: 'a'})
    const text = readFileSync(join(root, '_workspace/04_qa/context-telemetry.jsonl'), 'utf8')
    assert.doesNotMatch(text, /tok-9912/)
    assert.deepEqual(rowsOf(root).map(row => row.target), ['bash:(env)', 'bash:sed:harness-source', 'bash:cat:harness-source', '(outside:harness-source)'])
  })
})

test('agent_id만 있는 서브에이전트 호출도 기록하지 않는다', () => {
  withProject(root => {
    run(root, {tool_name: 'Bash', agent_id: 'a1', tool_input: {command: 'ls'}, tool_response: 'a'})
    assert.equal(existsSync(join(root, '_workspace/04_qa/context-telemetry.jsonl')), false)
  })
})

test('기록 디렉터리가 링크면 따라가 쓰지 않는다', () => {
  withProject(root => {
    const outside = join(root, 'outside-dir')
    mkdirSync(outside)
    rmSync(join(root, '_workspace/04_qa'), {recursive: true})
    symlinkSync(outside, join(root, '_workspace/04_qa'))
    assert.equal(run(root, {tool_name: 'Bash', tool_input: {command: 'ls'}, tool_response: 'a'}).status, 0)
    assert.equal(existsSync(join(outside, 'context-telemetry.jsonl')), false, '링크 너머 디렉터리에 기록했다')
  })
})

test('cd 접두는 벗기고 실제 명령으로 분류한다', () => {
  withProject(root => {
    run(root, {tool_name: 'Bash', tool_input: {command: 'cd /tmp/proj && node .claude/scripts/spec.mjs --project-root .'}, tool_response: 'a'})
    run(root, {tool_name: 'Bash', tool_input: {command: 'cd "/tmp/a b"; cd sub && cat _workspace/.contracts/skills/x/references/y.md'}, tool_response: 'a'})
    run(root, {tool_name: 'Bash', tool_input: {command: 'cd /tmp && git status'}, tool_response: 'a'})
    assert.deepEqual(rowsOf(root).map(row => row.target), ['script:spec', 'bash:cat:harness-source', 'bash:git'])
  })
})

// 한 세션에서 앞 티켓에 이어 다른 티켓을 집으면 사용자에게 문맥 크기를 알린다(ticket-session-notice — 막지 않는다).
const assistantRow = (id, command, {context = 0, sidechain = false} = {}) => JSON.stringify({type: 'assistant', isSidechain: sidechain,
  message: {id: `m-${id}`, usage: {input_tokens: 10, cache_read_input_tokens: context, cache_creation_input_tokens: 0},
    content: command ? [{type: 'tool_use', id, name: 'Bash', input: {command}}] : [{type: 'text', text: 'ok'}]}})
const clearRow = JSON.stringify({type: 'user', message: {content: '<command-name>/clear</command-name>'}})
const pickup = key => `web-harness-script ticket/cli pickup ${key} --developer me`
const notify = (root, rows, command, toolUseId = 'now') => {
  const transcript = join(root, 'transcript.jsonl')
  writeFileSync(transcript, `${[...rows, assistantRow(toolUseId, command, {context: 412000})].join('\n')}\n`)
  const result = run(root, {tool_name: 'Bash', tool_use_id: toolUseId, transcript_path: transcript, tool_input: {command}, tool_response: {stdout: '{}'}})
  assert.equal(result.status, 0)
  return result.stdout.trim() ? JSON.parse(result.stdout).systemMessage : null
}

test('앞 티켓에 이어 다른 티켓을 집으면 문맥 크기를 사용자에게 한 번 알린다 — 같은 티켓의 다음 단계·dry-run·/clear 뒤는 침묵', () => {
  withProject(root => {
    const message = notify(root, [assistantRow('a', pickup('PF-1')), assistantRow('b', 'node .claude/scripts/ticket/cli.mjs pickup PF-1 --assessment x')], pickup('PF-2'))
    assert.match(message, /PF-1에 이어 이번에 PF-2 티켓을 집습니다/)
    assert.match(message, /412K 토큰/)
    assert.match(message, /새 세션/)
    assert.equal(notify(root, [assistantRow('a', pickup('PF-1'))], pickup('PF-1')), null, '같은 티켓의 판정·확인 단계에 알렸다')
    assert.equal(notify(root, [assistantRow('a', pickup('PF-1')), assistantRow('b', pickup('PF-2'))], pickup('PF-2')), null, '이미 알린 티켓에 또 알렸다')
    assert.equal(notify(root, [assistantRow('a', pickup('PF-1'))], `${pickup('PF-2')} --dry-run`), null, 'dry-run에 알렸다')
    assert.equal(notify(root, [assistantRow('a', `${pickup('PF-1')} --dry-run`)], pickup('PF-2')), null, '앞의 dry-run을 앞 티켓으로 셌다')
    assert.equal(notify(root, [assistantRow('a', pickup('PF-1')), clearRow], pickup('PF-2')), null, '/clear 뒤에도 앞 티켓을 셌다')
    assert.equal(notify(root, [assistantRow('a', pickup('PF-1'), {sidechain: true})], pickup('PF-2')), null, '서브에이전트 기록을 메인 티켓으로 셌다')
    assert.equal(notify(root, [], pickup('PF-2')), null, '첫 티켓에 알렸다')
    assert.equal(notify(root, [assistantRow('a', pickup('PF-1'))], 'for k in PF-2 PF-3; do web-harness-script ticket/cli pickup $k; done'), null, '셸 변수를 티켓 키로 읽었다')
  })
})

test('서브에이전트 호출·기록 없는 프로젝트에서도 알림은 막지 않고, 서브에이전트에는 알리지 않는다', () => {
  withProject(root => {
    const transcript = join(root, 'transcript.jsonl')
    writeFileSync(transcript, `${assistantRow('a', pickup('PF-1'))}\n`)
    const sub = run(root, {tool_name: 'Bash', agent_type: 'developer', transcript_path: transcript, tool_input: {command: pickup('PF-2')}, tool_response: {}})
    assert.equal(sub.status, 0)
    assert.equal(sub.stdout.trim(), '')
    const plain = run(root, {tool_name: 'Bash', transcript_path: transcript, tool_input: {command: pickup('PF-2')}, tool_response: {}})
    assert.match(JSON.parse(plain.stdout).systemMessage, /PF-1에 이어 이번에 PF-2 티켓/, '하네스 기록 자리가 없는 프로젝트라고 알림이 빠졌다')
    assert.equal(run(root, {tool_name: 'Bash', transcript_path: join(root, 'missing.jsonl'), tool_input: {command: pickup('PF-2')}, tool_response: {}}).status, 0)
  }, {harness: false})
})

test('키 표기·인자 모양: 같은 티켓의 다른 표기는 한 키, 플래그 뒤·--work·따옴표·GitHub 번호도 읽는다', () => {
  withProject(root => {
    assert.equal(notify(root, [assistantRow('a', pickup('pf-104'))], pickup('PF-104')), null, '대소문자만 다른 같은 티켓에 알렸다')
    assert.equal(notify(root, [assistantRow('a', 'web-harness-script ticket/cli pickup #12 --repo o/r')], 'web-harness-script ticket/cli pickup 12 --repo o/r'), null, '#12와 12를 다른 티켓으로 셌다')
    assert.match(notify(root, [assistantRow('a', 'web-harness-script ticket/cli pickup 12 --repo o/r')], 'web-harness-script ticket/cli pickup 13 --repo o/r'), /12에 이어 이번에 13 티켓/)
    assert.match(notify(root, [assistantRow('a', 'node .claude/scripts/ticket/cli.mjs pickup --work PF-1')], 'node .claude/scripts/ticket/cli.mjs pickup --work=PF-2'), /PF-1에 이어 이번에 PF-2/)
    assert.match(notify(root, [assistantRow('a', 'web-harness-script ticket/cli pickup --developer me PF-1')], 'web-harness-script ticket/cli pickup "PF-2" --developer me'), /PF-1에 이어 이번에 PF-2/)
    assert.equal(notify(root, [assistantRow('a', pickup('PF-1'))], 'web-harness-script ticket/cli pickup 그다음에'), null, '산문을 키로 읽었다')
    assert.match(notify(root, [assistantRow('a', pickup('PF-1'))], 'web-harness-script ticket/cli pickup --work PF-2 --assessment 99'), /이번에 PF-2 티켓/, '뒤 플래그의 값을 키로 읽었다')
    assert.match(notify(root, [assistantRow('a', pickup('PF-1'))], 'web-harness-script ticket/cli pickup --developer me --work PF-2 --assessment 12'), /이번에 PF-2 티켓/)
    assert.match(notify(root, [assistantRow('a', pickup('PF-1'))], 'web-harness-script ticket/cli pickup PF-2 > out.json'), /이번에 PF-2 티켓/, '출력 리다이렉션이 붙은 pickup을 놓쳤다')
  })
})

test('이번 호출 id가 없으면 같은 명령의 마지막 기록을 이번 호출로 본다 — 영구 침묵하지 않는다', () => {
  withProject(root => {
    const transcript = join(root, 'transcript.jsonl')
    writeFileSync(transcript, `${[assistantRow('a', pickup('PF-1')), assistantRow('b', pickup('PF-2'), {context: 300000})].join('\n')}\n`)
    const result = run(root, {tool_name: 'Bash', transcript_path: transcript, tool_input: {command: pickup('PF-2')}, tool_response: {}})
    assert.match(JSON.parse(result.stdout).systemMessage, /PF-1에 이어 이번에 PF-2.*300K/)
  })
})

test('알림과 기록은 서로를 막지 않는다 — 프로젝트 경로를 못 풀어도 알리고, 기록이 없어도 측정은 남는다', () => {
  withProject(root => {
    const transcript = join(root, 'transcript.jsonl')
    writeFileSync(transcript, `${assistantRow('a', pickup('PF-1'))}\n`)
    const lost = spawnSync(process.execPath, [hook], {input: JSON.stringify({session_id: 's1', tool_name: 'Bash', transcript_path: transcript, tool_input: {command: pickup('PF-2')}, tool_response: {}}),
      encoding: 'utf8', env: {...process.env, CLAUDE_PROJECT_DIR: join(root, 'no-such-dir')}})
    assert.equal(lost.status, 0)
    assert.match(JSON.parse(lost.stdout).systemMessage, /PF-1에 이어 이번에 PF-2/, '기록 자리를 못 풀었다고 알림이 빠졌다')
    assert.equal(run(root, {tool_name: 'Bash', transcript_path: join(root, 'missing.jsonl'), tool_input: {command: pickup('PF-2')}, tool_response: {}}).status, 0)
    assert.equal(rowsOf(root).length, 1, '세션 기록이 없다고 측정 행이 빠졌다')
  })
})

test('도움말·리다이렉션 숫자는 티켓이 아니다', () => {
  withProject(root => {
    assert.equal(notify(root, [assistantRow('a', pickup('PF-1'))], 'web-harness-script ticket/cli pickup --help 2>&1 | head -40'), null, '--help 2>&1의 2를 티켓으로 읽었다')
    assert.equal(notify(root, [assistantRow('a', 'web-harness-script ticket/cli pickup --help 2>&1')], pickup('PF-1')), null, '앞의 --help를 앞 티켓으로 셌다')
  })
})
