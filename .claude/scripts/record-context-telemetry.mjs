#!/usr/bin/env node
// record-context-telemetry.mjs — `PostToolUse`: 메인 세션의 도구 결과 크기를 한 줄씩 남긴다(막지 않는다).
//
// 메인 오케스트레이터 문맥은 도구 결과가 쌓여 자란다 — 무엇이 크게 쌓이는지 알아야 줄일 곳을 고른다(측정 먼저, 강제는 뒤).
// 하네스 프로젝트(`_workspace/`가 있는 곳)에서만, 메인 세션(agent_type 없음)만 기록한다. 내용은 남기지 않는다 — 도구 이름,
// 결과 바이트(훅이 받은 결과의 직렬화 크기 — 문맥 토큰이 아니다), 대상 분류뿐이다. 파일: `_workspace/04_qa/context-telemetry.jsonl`(로컬 기록).
// 집계: node .claude/scripts/report-execution-telemetry.mjs --project <root>
// 같은 자리에서 메인이 앞 티켓에 이어 다른 티켓을 `pickup`하면 사용자에게 지금 문맥 크기를 알린다(ticket-session-notice — 막지 않는다).
// 훅 프로세스를 하나 더 띄우지 않으려고 여기에 둔다. 세션 기록은 pickup 명령일 때만 읽는다.
import {readFileSync, realpathSync, statSync, writeSync} from 'node:fs'
import {appendEvidenceLine} from './evidence-log-lib.mjs'
import {CONTEXT_TELEMETRY_MAX_BYTES, contextTelemetryPath, telemetryTarget} from './context-telemetry-lib.mjs'

const sizeOf = value => Buffer.byteLength(typeof value === 'string' ? value : JSON.stringify(value ?? ''), 'utf8')

try {
  let source = ''
  for await (const chunk of process.stdin) source += chunk
  const input = JSON.parse(source)
  // 서브에이전트 호출은 agent_id(런타임 실측)나 agent_type을 싣는다 — 둘 다 없을 때만 메인이다.
  if (!input.agent_type && !input.agent_id) {
    // 알림을 기록보다 먼저 — 기록 자리 문제로 알림이 빠지지 않게 따로 잡는다.
    try {
      const command = input.tool_name === 'Bash' ? String(input.tool_input?.command ?? '') : ''
      if (command.includes('pickup') && input.transcript_path) {
        const {TRANSCRIPT_MAX_BYTES, pickupKey, ticketSessionNotice} = await import('./ticket-session-notice.mjs')
        if (pickupKey(command) && statSync(input.transcript_path).size <= TRANSCRIPT_MAX_BYTES) {
          const notice = ticketSessionNotice({command, toolUseId: input.tool_use_id ?? null, transcript: readFileSync(input.transcript_path, 'utf8')})
          if (notice) writeSync(1, `${JSON.stringify({systemMessage: notice})}\n`)
        }
      }
    } catch { /* 알림이 빠질 뿐이다 */ }
    const projectRoot = realpathSync(process.env.CLAUDE_PROJECT_DIR ?? input.cwd)
    // 하네스 프로젝트가 아니면 아무것도 만들지 않는다. 기록 자리의 조상이 링크면 따라 쓰지 않는다.
    const path = contextTelemetryPath(projectRoot)
    if (path) {
      appendEvidenceLine(path, {at: new Date().toISOString(), session: input.session_id ?? null,
        tool: input.tool_name, bytes: sizeOf(input.tool_response), target: telemetryTarget(input.tool_name, input.tool_input, projectRoot)},
      {maxBytes: CONTEXT_TELEMETRY_MAX_BYTES})
    }
  }
} catch { /* 기록 실패로 도구 흐름을 막지 않는다 — 측정이 빠질 뿐이다 */ }
process.exit(0)
