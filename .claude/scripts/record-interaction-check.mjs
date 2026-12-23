#!/usr/bin/env node
// record-interaction-check.mjs — 조작이 바뀐 화면을 실제로 확인한 결과를 남긴다(메인의 자기보고 — 영수증이 아니다).
// 커밋한 뒤, PR 직전에 한 번 쓴다. 대상 파일은 base 이후 커밋에서 스스로 찾아 그 내용(blob)에 결박한다 — 뒤에 바뀌면 다시 확인한다.
//
// 사용법: node .claude/scripts/record-interaction-check.mjs --project-root <root> --base <ref> --method <e2e|browser|none>
//           [--verified "<확인한 것>"]… [--unverified "<사람이 확인할 것>"]… [--failed "<실패한 것>"]…
//   e2e = 관련 e2e 파일을 돌려 통과했다 · browser = 브라우저에서 직접 조작했다 · none = 확인할 수 없었다(--unverified가 있어야 한다)
// 종료 코드: 0 = 기록함(조작 변경이 없으면 기록하지 않고 그 사실을 알린다), 2 = 사용법 오류·커밋하지 않은 변경·base를 못 읽음.
import {execFileSync} from 'node:child_process'
import {realpathSync, statSync} from 'node:fs'
import {resolve} from 'node:path'
import {answerHelp} from './cli-help-lib.mjs'
import {appendInteractionCheck, changedInteractions, CHECK_METHODS} from './interaction-check-lib.mjs'

answerHelp(import.meta.url)
const stop = message => { process.stderr.write(`${message}\n`); process.exit(2) }
const single = {}
const items = {verified: [], unverified: [], failed: []}
const args = process.argv.slice(2)
for (let index = 0; index < args.length; index += 2) {
  const name = args[index].replace(/^--/, '')
  const value = args[index + 1]
  if (!args[index].startsWith('--') || value === undefined || value.trim() === '' || value.startsWith('--')) stop(`값이 필요하다: ${args[index]}`)
  if (Object.hasOwn(items, name)) items[name].push(value.trim())
  else if (['project-root', 'base', 'method'].includes(name) && single[name] === undefined) single[name] = value
  else stop(`알 수 없거나 겹친 옵션: ${args[index]}`)
}
if (!single['project-root'] || !single.base || !CHECK_METHODS.includes(single.method)) stop('사용법: record-interaction-check.mjs --project-root <root> --base <ref> --method <e2e|browser|none> [--verified …] [--unverified …] [--failed …]')
if (single.method === 'none' && (items.verified.length || items.failed.length || !items.unverified.length)) stop('--method none은 확인하지 못했다는 기록이다 — --unverified만 적는다')
if (single.method !== 'none' && !items.verified.length && !items.failed.length) stop(`--method ${single.method}이면 확인한 것(--verified)이나 실패한 것(--failed)을 적는다`)
let root
try { root = realpathSync(resolve(single['project-root'])); if (!statSync(root).isDirectory()) throw new Error() } catch { stop('프로젝트 폴더가 없다') }
const {files, reason} = changedInteractions(root, single.base)
if (!files) stop(`${reason} — 기록하지 않았다`)
if (files.length === 0) { process.stdout.write('조작이 바뀐 파일이 없다 — 기록할 것이 없다.\n'); process.exit(0) }
// 확인한 화면은 작업 트리다 — HEAD와 다르면 무엇을 확인했는지 말할 수 없다. 추적하지 않는 새 파일도 화면을 바꾼다.
const dirty = execFileSync('git', ['-C', root, 'status', '--porcelain', '--', '.', ':(exclude)_workspace'], {encoding: 'utf8'}).trim()
if (dirty) stop(`커밋하지 않은 변경이 있다 — 커밋한 뒤 확인하고 기록한다:\n${dirty.split('\n').slice(0, 5).join('\n')}`)
appendInteractionCheck(root, {schemaVersion: 1, at: new Date().toISOString(), base: single.base, method: single.method, ...items,
  files: Object.fromEntries(files.map(file => [file.path, file.blob]))})
process.stdout.write(`조작 확인을 기록했다(${single.method}): 파일 ${files.length}개 · 확인 ${items.verified.length} · 사람이 볼 것 ${items.unverified.length} · 실패 ${items.failed.length}\n`)
