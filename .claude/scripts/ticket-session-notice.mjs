// ticket-session-notice.mjs — 한 세션에서 앞 티켓에 이어 다른 티켓을 집을 때 사용자에게 보일 알림(막지 않는다).
//
// 티켓 경계는 세션 경계다 — 결과의 `sessionHint`는 모델이 전해야 닿고, 긴 답 끝에 묻히면 사용자가 판단할 숫자가 없다.
// 그래서 PostToolUse(record-context-telemetry)가 그 순간 지금 문맥 크기를 사용자 화면(`systemMessage`)에 직접 띄운다.
// 판정은 세션 기록(transcript)만으로 한다: 이 호출을 뺀 메인 기록에 dry-run 아닌 `ticket/cli pickup <다른 키>`가 있고
// 이번 키는 처음일 때. `/clear` 뒤는 새로 센다. 기록은 읽기만 하고 남기지 않는다. 무엇을 할지는 사용자가 정한다.

// 키는 CLI 키 문법(Jira `ABC-1` · GitHub `#12`/`12`, work-refs의 TICKET_KEY_REF)만 읽는다 — 셸 변수(`$k`)·산문은 키가 아니다.
// 키 앞의 플래그(`--developer me`, `--work`)는 건너뛴다 — 값 없는 플래그로 먼저 보아 뒤 플래그의 값을 키로 잡지 않는다. 리다이렉션(`2>&1`)·`--help`는 키가 아니다. 못 읽으면 알리지 않는다.
export const PICKUP_KEY = /ticket\/cli(?:\.mjs)?["']?\s+pickup\s+(?:--[\w-]+(?:[=\s]+[^\s-]\S*)??\s+)*?(?:--work=)?["']?([A-Za-z][A-Za-z0-9_]*-\d+|#?\d+)(?=[\s"'|;&()]|$)/
// 같은 티켓의 다른 표기(`pf-1`·`PF-1`, `#12`·`12`)는 한 키다.
const normalize = key => key.replace(/^#/, '').toUpperCase()
/** dry-run이 아닌 pickup의 정규화한 키 또는 null — 훅이 기록을 읽기 전에 먼저 거른다. */
export const pickupKey = command => {
  const text = String(command ?? '')
  if (/(?:^|\s)--(?:dry-run|help)(?:\s|=|$)/.test(text)) return null
  const found = text.match(PICKUP_KEY)?.[1]
  return found ? normalize(found) : null
}
const CLEAR_COMMAND = '<command-name>/clear</command-name>'
// 이보다 큰 기록은 읽지 않는다(알림이 빠질 뿐이다) — 한 문자열로 읽어 런타임 문자열 한계에 닿지 않게 한다.
export const TRANSCRIPT_MAX_BYTES = 256 * 1024 * 1024

const contentText = content => typeof content === 'string' ? content
  : Array.isArray(content) ? content.map(block => (typeof block?.text === 'string' ? block.text : '')).join('') : ''

/** 알릴 문구 또는 null. transcript는 세션 기록 원문(JSONL), toolUseId는 이번 호출(기록에 이미 있어도 뺀다). */
export function ticketSessionNotice({command, toolUseId = null, transcript = ''}) {
  const key = pickupKey(command)
  if (!key) return null
  let calls = []
  let context = null
  for (const line of String(transcript).split('\n')) {
    const relevant = line.includes('ticket/cli') || line.includes(CLEAR_COMMAND) || line.includes('"usage"')
    if (!relevant) continue
    let row
    try { row = JSON.parse(line) } catch { continue }
    if (row?.isSidechain) continue
    if (row?.type === 'user' && contentText(row.message?.content).includes(CLEAR_COMMAND)) { calls = []; context = null; continue }
    if (row?.type !== 'assistant') continue
    const usage = row.message?.usage
    if (usage) context = (usage.input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0)
    for (const block of row.message?.content ?? []) {
      if (block?.type !== 'tool_use' || block.name !== 'Bash') continue
      const found = pickupKey(block.input?.command)
      if (found) calls.push({id: block.id, command: block.input.command, key: found})
    }
  }
  // 이번 호출은 앞 티켓이 아니다 — id가 없으면 같은 명령의 마지막 기록을 이번 호출로 본다.
  const self = toolUseId ? calls.findIndex(call => call.id === toolUseId) : calls.findLastIndex(call => call.command === command)
  if (self >= 0) calls.splice(self, 1)
  const earlier = calls.map(call => call.key)
  if (earlier.includes(key)) return null // 같은 티켓의 다음 단계(판정·확인·착수) — 이미 알렸거나 경계가 아니다
  const previous = [...new Set(earlier)]
  if (previous.length === 0) return null
  const shown = previous.slice(-3).join('·') + (previous.length > 3 ? ` 외 ${previous.length - 3}개` : '')
  const size = context >= 1000 ? ` 지금 문맥 약 ${Math.round(context / 1000)}K 토큰을 이 세션의 이후 모든 호출이 다시 읽습니다.` : ''
  return `[web-harness] 이 세션은 ${shown}에 이어 이번에 ${key} 티켓을 집습니다.${size} `
    + '새 티켓은 새 세션(/clear 또는 새 대화에서 하네스를 다시 켬)에서 집으면 비용이 줄어듭니다 — 이어갈 상태는 _workspace 파일에 있습니다. 계속할지는 정하시면 됩니다.'
}
