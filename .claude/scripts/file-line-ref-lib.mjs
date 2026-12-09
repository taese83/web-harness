// file-line-ref-lib.mjs — 문서·인자가 인용한 `경로:줄` 근거가 루트 안의 실재 파일·줄을 가리키는지 보는 단일 판정기.
//
// 기획자 화면 문서의 근거와 bug-fix의 root cause 선언이 같은 함수를 쓴다. **실재까지만** 본다 —
// 그 코드가 주장을 뒷받침하는지는 모른다(protected-core §4).
import {lstatSync, readFileSync, realpathSync} from 'node:fs'
import {isAbsolute, join, relative} from 'node:path'

/** 일반 파일만 참이다 — 디렉터리·심볼릭 링크·없는 경로는 거짓. */
export const MAX_CITED_FILE_BYTES = 5 * 1024 * 1024

export const isRegularFile = path => { try { return lstatSync(path).isFile() } catch { return false } }

/** `a/b.tsx:12`, `c.ts:3-9`, `d.ts` 꼴의 파일 참조를 뽑는다 → [{path, start, end}] (줄이 없으면 null). */
export const fileLineRefs = text => [...String(text).matchAll(/((?:~|\.{1,2})?[\w@.()[\]\-/]*[\w)\]]\.[A-Za-z]{1,5})(?::(\d+)(?:-(\d+))?)?/g)]
  .map(match => ({path: match[1], start: match[2] ? Number(match[2]) : null, end: match[3] ? Number(match[3]) : null}))

/**
 * 참조 하나의 문제 → null(실재) 또는 {code, line?}.
 * OUTSIDE(루트 밖·절대 경로·`~`·`..`·루트 밖을 가리키는 디렉터리 링크) · NOT_A_FILE · TOO_LARGE(줄 수를 세려고 읽기에 너무 큼) ·
 * LINE_OUT_OF_RANGE(line) · BAD_RANGE(끝이 시작보다 앞).
 */
export const fileLineRefProblem = (root, ref) => {
  if (isAbsolute(ref.path) || ref.path.startsWith('~') || ref.path.split(/[\\/]/).includes('..')) return {code: 'OUTSIDE'}
  const path = join(root, ref.path)
  if (!isRegularFile(path)) return {code: 'NOT_A_FILE'}
  const inside = relative(realpathSync(root), realpathSync(path))
  if (inside.split(/[\\/]/)[0] === '..' || isAbsolute(inside)) return {code: 'OUTSIDE'}
  if (ref.start !== null && lstatSync(path).size > MAX_CITED_FILE_BYTES) return {code: 'TOO_LARGE'}
  const total = ref.start === null ? 0 : readFileSync(path, 'utf8').split('\n').length
  for (const line of [ref.start, ref.end]) if (line !== null && (line < 1 || line > total)) return {code: 'LINE_OUT_OF_RANGE', line}
  if (ref.end !== null && ref.end < ref.start) return {code: 'BAD_RANGE'}
  return null
}
