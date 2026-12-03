#!/usr/bin/env node

import {bashPolicyRemedy, evaluateGlobalBashPolicy, exclusionsOutput, isWriterInstallCommand} from './global-bash-policy-lib.mjs'
import {RESTRICTED_BASH_WRITERS, VERIFIER_AGENTS} from './agent-registry.mjs'
import {harnessAgentName} from './agent-identity.mjs'

const VERIFIER_HOOK_AGENTS = agentType => VERIFIER_AGENTS.has(agentType) || RESTRICTED_BASH_WRITERS.has(agentType)

const readInput = async () => {
  let source = ''
  for await (const chunk of process.stdin) source += chunk
  return JSON.parse(source)
}

try {
  const input = await readInput()
  // 완화 정책 (사용자 승인, 2026-07-27): argv-only 명령 통제는 subagent(builder/verifier)에만 적용한다.
  // 사람이 직접 감독하는 main session의 Bash는 면제 — 개발 명령(git/pnpm/pipe 등)을 막지 않는다.
  // 정책 엔진(global-bash-policy-lib)과 fixture 계약은 변경 없이 유지된다.
  if (!input?.agent_type) process.exit(0)
  const agentType = harnessAgentName(input.agent_type, {projectRoot: process.env.CLAUDE_PROJECT_DIR ?? input.cwd ?? null})
  if (RESTRICTED_BASH_WRITERS.has(agentType) && isWriterInstallCommand(input)) process.exit(0)
  const decision = evaluateGlobalBashPolicy(input)
  if (!decision.allowed) {
    const remedy = bashPolicyRemedy(decision.code)
    process.stderr.write(`Blocked [${decision.code}]: ${decision.reason}${remedy ? ` — ${remedy}` : ''}\n`)
    process.exit(2)
  }
  // 보호 제외를 붙인 명령으로 바꿔 실행한다. 여러 훅의 updatedInput 병합은 정의돼 있지 않으므로 verifier 훅이 맡는 에이전트는 그 훅만 낸다.
  if (decision.updatedInput && !VERIFIER_HOOK_AGENTS(agentType)) process.stdout.write(`${JSON.stringify(exclusionsOutput(decision))}\n`)
} catch (error) {
  process.stderr.write(`Blocked [DENY_POLICY_ERROR]: global Bash hook failed closed: ${error instanceof Error ? error.message : String(error)}\n`)
  process.exit(2)
}
