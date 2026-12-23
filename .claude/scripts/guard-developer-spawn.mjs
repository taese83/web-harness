#!/usr/bin/env node
// guard-developer-spawn.mjs — developer를 스폰하는 순간(PreToolUse Agent·Task)에 스폰 지시와 준비 상태를 본다.
//
// 왜 스폰 순간인가: 같은 규칙이 산문(retry-policy.md)과 착수 점검 경고에 있어도 메인이 지나치면 스폰 하나가 통째로 낭비된다.
//   1. 지시문이 pnpm·npx로 검사를 직접 돌리라고 하면 막는다 — 셸 정책이 그 명령을 반드시 거부한다. 고쳐서 바로 다시 스폰하면 된다.
//   2. 인수되지 않은 워크플로 보안 finding이 있으면 사용자에게 묻는다(세션마다 같은 finding 집합에 한 번) — 실행기 --check가 전부 막힌다.
//      묻기만 한다: 인수·보안 검사는 그대로다. 비대화 실행에서는 첫 스폰이 자동 거부되고 다시 부르면 통과한다. 물었다고 기록할 수
//      없으면(세션 모름·홈 쓰기 불가) 묻지 않고 알리기만 한다 — 매번 거부되는 막다른 길을 만들지 않는다.
//   3. 쓰기 경로가 분할 기준을 넘으면 알린다(세션마다 같은 범위에 한 번, 막지 않는다). 이 알림은 도구 결과와 함께 와서 이미 나간
//      스폰은 못 멈춘다 — 스폰 전 알림은 착수 점검(`scope-size`)이 한다.
// 계획 패스(PHASE: plan)에는 1만 본다. 훅 오류는 통과다 — 안내 층이라 스폰을 세우지 않는다. 한계는 protected-core §4.
import {createHash} from 'node:crypto'
import {existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync} from 'node:fs'
import {homedir} from 'node:os'
import {join, resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {harnessAgentName} from './agent-identity.mjs'
import {parseChangeScopeAllowedPaths, scopeSizeNotice} from './change-scope-lib.mjs'
import {sessionsDirectory} from './harness-session-mode.mjs'
import {recordHookDenial} from './hook-denial-log-lib.mjs'
import {unacceptedWorkflowFindings} from './workflow-security-acceptance.mjs'

const CHECK_WORD = '(?:exec|run|test|vitest|jest|playwright|eslint|stylelint|prettier|tsc|lint|format|type-?check|build)'
const DIRECT_CHECK = new RegExp(`\\b(?:pnpm|npx|npm|yarn)\\s+(?:(?:-\\S+|--filter\\s+\\S+|-F\\s+\\S+|-C\\s+\\S+)\\s+)*${CHECK_WORD}(?![\\w/])`, 'i')
const INSTRUCTS = /돌려|돌린|돌리|실행(?!기)|확인한다|확인하라|통과시|\b(?:run|execute|verify)\b/i
const FORBIDS = /않는다|않고|말 것|말라|마라|지 마|금지|막힌다|막는다|거부|대신|말고|아니라|\b(?:do not|don't|never|must not|instead of|rather than)\b/i
// 이미 돌린 결과의 보고 — 누가 돌렸든 지시가 아니다.
const REPORTS = /[했됐었았났]다|\b(?:ran|failed|passed)\b/i
const BY_MAIN = /메인|\bmain\b/i

/** 지시문에서 developer에게 패키지 매니저로 검사를 돌리라고 한 문장(없으면 null). 금지·대안 언급·결과 보고·메인이 할 일은 지시가 아니다. */
export function directCheckInstruction(prompt) {
  for (const sentence of String(prompt ?? '').split(/\n|(?<=[.다])\s+(?=\S)/)) {
    const match = DIRECT_CHECK.exec(sentence)
    if (!match) continue
    // 괄호 속 단서(「막히면 막혔다고만 보고」)는 판정에서 뺀다 — 명령이 괄호 안에 있을 수 있어 명령 뒤의 괄호만 지운다.
    const before = sentence.slice(0, match.index)
    const after = sentence.slice(match.index).replace(/\([^()]*\)/g, ' ')
    // 동사는 산문에서만 찾는다 — 명령 자체의 `run`이나 백틱 속 `run-quality-gates`가 지시로 읽히지 않게.
    const prose = `${before}${after}`.replace(/`[^`]*`/g, ' ').replace(DIRECT_CHECK, ' ').replace(/\b(?:vitest|jest|playwright)\s+run\b/gi, ' ')
    if (BY_MAIN.test(before) || FORBIDS.test(prose) || REPORTS.test(prose) || !INSTRUCTS.test(prose)) continue
    return sentence.trim()
  }
  return null
}

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16)
const noticePath = (sessionId, home) => join(sessionsDirectory(home), `spawn-${String(sessionId).replace(/[^A-Za-z0-9_-]/g, '_')}.json`)

/** 이 세션에서 처음 알리는 내용이면 기록한다. @returns {'first'|'seen'|'unrecorded'} unrecorded는 세션을 모르거나 기록하지 못했다. */
const firstNotice = (sessionId, key, home) => {
  if (typeof sessionId !== 'string' || !sessionId) return 'unrecorded'
  const path = noticePath(sessionId, home)
  let seen = []
  try { seen = JSON.parse(readFileSync(path, 'utf8')) } catch { /* 첫 알림 */ }
  if (!Array.isArray(seen)) seen = []
  if (seen.includes(key)) return 'seen'
  try {
    mkdirSync(sessionsDirectory(home), {recursive: true})
    writeFileSync(path, `${JSON.stringify([...seen, key])}\n`)
  } catch { return 'unrecorded' }
  return 'first'
}

const readScope = root => {
  const path = join(root, '_workspace/03_dev/change-scope.md')
  return existsSync(path) ? parseChangeScopeAllowedPaths(readFileSync(path, 'utf8')) : {paths: [], phase: null}
}

/** @returns {{deny: string}|{output: object}|null} */
export function judgeDeveloperSpawn(input, {root, home = homedir()}) {
  if (!['Agent', 'Task'].includes(input?.tool_name)) return null
  if (harnessAgentName(input.tool_input?.subagent_type, {projectRoot: root}) !== 'developer') return null
  const instruction = directCheckInstruction(input.tool_input?.prompt)
  if (instruction) {
    return {deny: `developer 스폰 지시가 패키지 매니저로 검사를 직접 돌리라고 한다: 「${instruction.slice(0, 200)}」 — developer의 셸 정책이 이 명령을 거부한다. `
      + '그 문장을 품질 실행기로 바꿔 다시 스폰한다: `run-quality-gates --project <프로젝트 루트> --check <typecheck|lint|test|build> --failure-summary`. '
      + '실행기에 없는 검사(포맷·파일 하나만 테스트)는 지시에서 빼고 메인이 반환 뒤에 돌린다. 지시가 아니라 설명이면 명령 표기(`pnpm …`)를 문장에서 빼면 통과한다.'}
  }
  const scope = readScope(root)
  if (scope.phase === 'plan') return null
  const {findings} = existsSync(join(root, 'package.json')) ? unacceptedWorkflowFindings(root) : {findings: []}
  if (findings.length > 0) {
    const notice = firstNotice(input.session_id, `workflow:${digest(findings)}`, home)
    const blocked = `인수되지 않은 워크플로 보안 finding ${findings.length}건이 있어 품질 실행기(테스트·타입 검사)가 메인에서도 developer에서도 돌지 않는다`
    if (notice !== 'seen') {
      return {output: {hookSpecificOutput: {hookEventName: 'PreToolUse',
        ...(notice === 'first' ? {permissionDecision: 'ask', permissionDecisionReason: `${blocked}(첫 건: ${String(findings[0]).slice(0, 160)}). `
          + '진행하면 finding을 인수하거나 워크플로를 고칠 때까지 실행기 검사 없이 구현한다. 먼저 풀려면 거절한다.'} : {}),
        additionalContext: `[web-harness] ${blocked}. 스폰이 거절됐으면 되풀이하거나 직접 구현하지 말고, finding을 보여 주고 인수할지 워크플로를 고칠지 사용자에게 정하게 한다.`}}}
    }
  }
  const size = scopeSizeNotice(scope.paths)
  if (!size || firstNotice(input.session_id, `size:${digest(scope.paths)}`, home) === 'seen') return null
  return {output: {hookSpecificOutput: {hookEventName: 'PreToolUse',
    additionalContext: `[web-harness] ${size} 이 스폰이 아직 돌고 있고 첫 구현이면 멈추고 나눈다. 이미 끝났고 PARTIAL·턴 한도면 이어 쓰지 말고 남은 것을 모듈로 나눈다. 수정 스폰이면 그대로 둔다.`}}}
}

const realOrSelf = path => { try { return realpathSync(path) } catch { return resolve(path) } }
if (process.argv[1] && realOrSelf(process.argv[1]) === realOrSelf(fileURLToPath(import.meta.url))) {
  try {
    let source = ''
    for await (const chunk of process.stdin) source += chunk
    const input = JSON.parse(source)
    const verdict = judgeDeveloperSpawn(input, {root: realOrSelf(process.env.CLAUDE_PROJECT_DIR ?? input.cwd ?? '.')})
    if (verdict?.deny) {
      process.stderr.write(`${verdict.deny}\n`)
      recordHookDenial(input, {hook: 'guard-developer-spawn', code: 'SPAWN_DIRECT_CHECK'})
      process.exitCode = 2
    } else if (verdict?.output) process.stdout.write(`${JSON.stringify(verdict.output)}\n`)
  } catch { /* 안내 층 — 훅 오류로 스폰을 세우지 않는다 */ }
}
