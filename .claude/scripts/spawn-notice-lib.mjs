// spawn-notice-lib.mjs — developer 스폰 점검(guard-developer-spawn)이 무엇을 이미 알렸고, 사용자가 무엇을 알고 진행했는지 기억한다.
//
// 두 층이다. ① 세션 기록: 같은 내용을 한 세션에서 두 번 알리지 않는다. ② 진행 기록: 워크플로 finding 질문을 받고도 스폰이 **실제로
// 시작했으면**(SubagentStart) 「인수하지 않고 진행」으로 읽어 다음 세션에서도 묻지 않는다. 진행 기록은 프로젝트 경로와 워크플로 파일
// 내용·finding에 결박된다 — 한 바이트라도 바뀌면 다시 묻는다. 인수가 아니다: 실행기의 보안 검사는 이 기록을 읽지 않는다.
// 질문이 거절된 뒤 다시 부른 스폰은 진행 기록을 남기지 않는다 — 질문 없이 나간 스폰을 사용자의 결정으로 적지 않는다.
import {createHash} from 'node:crypto'
import {mkdirSync, readFileSync, writeFileSync} from 'node:fs'
import {homedir} from 'node:os'
import {dirname, join} from 'node:path'
import {sessionsDirectory} from './harness-session-mode.mjs'

export const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16)
const noticePath = (sessionId, home) => join(sessionsDirectory(home), `spawn-${String(sessionId).replace(/[^A-Za-z0-9_-]/g, '_')}.json`)
const proceedPath = (projectRoot, home) => join(home, '.claude/web-harness/workflow-proceed', `${digest(projectRoot)}.json`)
const readJson = path => { try { return JSON.parse(readFileSync(path, 'utf8')) } catch { return null } }
const writeJson = (path, value) => { mkdirSync(dirname(path), {recursive: true}); writeFileSync(path, `${JSON.stringify(value)}\n`) }
const readSeen = path => { const seen = readJson(path); return Array.isArray(seen) ? seen : [] }
const knownSession = sessionId => typeof sessionId === 'string' && sessionId !== ''

const PENDING = 'pending-workflow:'
const withoutPending = seen => seen.filter(item => !String(item).startsWith(PENDING))
/** 이 세션에서 처음 알리는 내용이면 기록한다. `question`이면 답을 기다리는 표시를 **같은 쓰기로** 남긴다(병렬 스폰이 사이에 끼지 않게). @returns {'first'|'seen'|'unrecorded'} unrecorded는 세션을 모르거나 기록하지 못했다. */
export function firstNotice(sessionId, key, home = homedir(), {question = null} = {}) {
  if (!knownSession(sessionId)) return 'unrecorded'
  const path = noticePath(sessionId, home)
  const seen = readSeen(path)
  if (seen.includes(key)) return 'seen'
  try { writeJson(path, [...withoutPending(seen), key, ...(question ? [`${PENDING}${question}`] : [])]) } catch { return 'unrecorded' }
  return 'first'
}

/** 답을 기다리는 표시를 지운다 — 새 developer 스폰마다 먼저 부른다. 그 스폰은 질문 없이 나갈 수 있어 앞 표시를 물려받으면 안 된다. */
export function clearPendingQuestion(sessionId, home = homedir()) {
  if (!knownSession(sessionId)) return
  const path = noticePath(sessionId, home)
  const seen = readSeen(path)
  const next = withoutPending(seen)
  if (next.length === seen.length) return
  try { writeJson(path, next) } catch { /* 지우지 못하면 아래 rememberProceed도 쓰지 못할 자리다 */ }
}
/** 질문을 띄운 스폰이 시작했으면 진행 기록으로 옮긴다(SubagentStart). */
export function rememberProceed({sessionId, projectRoot, home = homedir(), now = () => new Date().toISOString()}) {
  if (!knownSession(sessionId)) return false
  const pending = readSeen(noticePath(sessionId, home)).find(item => String(item).startsWith(PENDING))
  if (!pending) return false
  try { writeJson(proceedPath(projectRoot, home), {projectRoot, workflow: pending.slice(PENDING.length), at: now()}) } catch { return false }
  clearPendingQuestion(sessionId, home)
  return true
}
export const hasProceeded = (projectRoot, key, home = homedir()) => {
  const record = readJson(proceedPath(projectRoot, home))
  return record?.projectRoot === projectRoot && record.workflow === key
}
