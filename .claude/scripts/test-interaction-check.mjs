#!/usr/bin/env node
// test-interaction-check.mjs — 조작 변경 감지, 확인 기록의 내용 결박, 확인하지 못한 항목이 PR 본문까지 가는가.
import assert from 'node:assert/strict'
import test from 'node:test'
import {execFileSync, spawnSync} from 'node:child_process'
import {existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {dirname, join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {detectInteractionChanges, interactionCheck, INTERACTION_RECORD_RELATIVE, renderInteractionCheck} from './interaction-check-lib.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const patch = (path, ...lines) => `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n${lines.join('\n')}\n`
const kinds = (path, ...lines) => detectInteractionChanges(patch(path, ...lines)).flatMap(item => item.kinds)

test('감지: 조작 요소·포커스·의미 변경만 잡고 테스트·import·주석·조회 옵션은 지나친다', () => {
  for (const [path, line, kind] of [
    ['src/a.tsx', '+  <RunNowButton onRun={run} />', 'control'], ['src/a.vue', '+  <button @click="run">', 'control'],
    ['src/a.jsx', '+  <div onClick={open}>', 'control'], ['src/a.tsx', '-  <div tabIndex={0}>', 'focus'],
    ['src/use.ts', '+  ref.current?.focus()', 'focus'], ['src/use.ts', "+  window.addEventListener('keydown', move)", 'focus'],
    ['src/a.css', '+.x:focus-visible { outline: none; }', 'focus'], ['src/a.svelte', '+ <ul aria-label="목록">', 'semantics'],
    ['src/a.component.html', '+ <div (click)="open()">', 'control'], ['src/a.svelte', '+ <div onclick={open}>', 'control'], ['src/a.html', '+ <x-icon-button>', 'control'],
    ['app/docs/[slug]/page.tsx', '+  <button>', 'control'],
  ]) assert.deepEqual(kinds(path, line), [kind], `${path} ${line}`)
  for (const [path, line] of [
    ['src/a.test.tsx', '+  <Button />'], ['src/a.stories.tsx', '+  <Button />'], ['e2e/a.spec.ts', '+  await el.focus()'], ['docs/a.html', '+<button>'],
    ['src/a.tsx', "+import {Button} from './Button'"], ['src/a.tsx', '+  // <Button />'], ['src/a.tsx', '-  <Button />'],
    ['src/q.ts', '+  refetchOnWindowFocus: false,'], ['src/a.tsx', '+  <p>{title}</p>'], ['src/a.css', '+.x { color: red; }'], ['server/a.py', '+ focus()'],
  ]) assert.deepEqual(kinds(path, line), [], `${path} ${line}`)
  assert.deepEqual(detectInteractionChanges(patch('README.txt', '+++ b/src/x.tsx', '+  <button>')), [], '본문 줄을 파일 머리로 읽었다')
})

const withRepo = run => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'wh-interaction-')))
  const git = (...args) => execFileSync('git', ['-C', root, '-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...args], {encoding: 'utf8'})
  const commit = (path, content) => { mkdirSync(dirname(join(root, path)), {recursive: true}); writeFileSync(join(root, path), content); git('add', path); git('commit', '-q', '-m', path) }
  const record = (...args) => spawnSync(process.execPath, [join(HERE, 'record-interaction-check.mjs'), '--project-root', root, '--base', 'main', ...args], {encoding: 'utf8', cwd: root})
  try {
    git('init', '-q', '-b', 'main'); commit('src/a.tsx', 'export const A = () => <p>a</p>\n'); git('checkout', '-q', '-b', 'feature')
    return run({root, git, commit, record})
  } finally { rmSync(root, {recursive: true, force: true}) }
}
const BUTTON = 'export const A = () => <button>a</button>\n'

test('조작 변경이 없으면 할 일이 없고, base를 모르면 판정하지 않았다고 한다', () => withRepo(({root, commit, record}) => {
  commit('src/a.tsx', 'export const A = () => <p>b</p>\n')
  assert.deepEqual(interactionCheck(root, {base: 'main'}), {checked: true, needed: false})
  assert.deepEqual(renderInteractionCheck(interactionCheck(root, {base: 'main'})), [])
  assert.equal(record('--method', 'browser', '--verified', 'x').status, 0)
  assert.equal(existsSync(join(root, INTERACTION_RECORD_RELATIVE)), false, '바뀐 조작이 없는데 기록했다')
  for (const base of [null, 'nope']) {
    const unknown = interactionCheck(root, {base})
    assert.equal(unknown.checked, false)
    assert.ok(unknown.guidance, '판정하지 못했는데 할 일을 알리지 않는다')
    assert.match(renderInteractionCheck(unknown).join(), /판정하지 못했다/)
  }
}))

test('확인하지 않았으면 PR 본문에 사람이 볼 항목이 남는다', () => withRepo(({root, commit}) => {
  commit('src/a.tsx', BUTTON)
  const check = interactionCheck(root, {base: 'main'})
  assert.deepEqual([check.state, check.uncovered], ['missing', ['src/a.tsx']])
  assert.match(check.guidance, /record-interaction-check/)
  assert.match(renderInteractionCheck(check).join('\n'), /사람이 확인할 항목:\n {2}- \[ \] .*src\/a\.tsx/)
}))

test('기록은 확인한 내용에만 유효하다 — 뒤에 바뀌면 다시 확인하라고 한다', () => withRepo(({root, commit, record}) => {
  commit('src/a.tsx', BUTTON)
  const done = record('--method', 'browser', '--verified', 'Tab으로 닿고 Enter로 눌린다', '--unverified', '리모컨 방향키')
  assert.equal(done.status, 0, done.stderr)
  const partial = interactionCheck(root, {base: 'main'})
  assert.deepEqual([partial.state, partial.uncovered, partial.guidance], ['partial', [], undefined])
  const body = renderInteractionCheck(partial).join('\n')
  assert.match(body, /조작 확인\(작성자가 브라우저에서 직접 조작\): Tab으로 닿고/)
  assert.match(body, /- \[ \] 리모컨 방향키/)
  assert.equal(record('--method', 'e2e', '--verified', '전부').status, 0)
  assert.equal(interactionCheck(root, {base: 'main'}).state, 'verified')
  assert.doesNotMatch(renderInteractionCheck(interactionCheck(root, {base: 'main'})).join('\n'), /사람이 확인할/)
  commit('src/a.tsx', BUTTON.replace('>a<', '>b<'))
  assert.equal(interactionCheck(root, {base: 'main'}).state, 'missing')
  assert.equal(readFileSync(join(root, '_workspace/04_qa/review-packet/.gitignore'), 'utf8'), '*\n')
}))

test('실패는 failed로 남고, 일부 파일만 확인했으면 partial이다', () => withRepo(({root, commit, record}) => {
  commit('src/a.tsx', BUTTON)
  record('--method', 'browser', '--failed', '닫으면 포커스가 사라진다')
  const failed = interactionCheck(root, {base: 'main'})
  assert.equal(failed.state, 'failed')
  assert.match(renderInteractionCheck(failed, {lang: 'en'}).join('\n'), /FAILED: 닫으면/)
  record('--method', 'browser', '--verified', '고친 뒤 돌아온다')
  commit('src/b.tsx', BUTTON)
  const partial = interactionCheck(root, {base: 'main'})
  assert.deepEqual([partial.state, partial.uncovered], ['partial', ['src/b.tsx']])
}))

test('기록이 덮은 파일 하나라도 바뀌면 그 기록의 확인 항목을 PR에 싣지 않는다', () => withRepo(({root, commit, record}) => {
  commit('src/dialog.tsx', BUTTON); commit('src/menu.tsx', BUTTON)
  record('--method', 'browser', '--verified', '메뉴 방향키')
  assert.equal(interactionCheck(root, {base: 'main'}).state, 'verified')
  commit('src/menu.tsx', BUTTON.replace('>a<', '>c<'))
  const check = interactionCheck(root, {base: 'main'})
  assert.deepEqual([check.state, check.uncovered], ['missing', ['src/dialog.tsx', 'src/menu.tsx']])
  assert.doesNotMatch(renderInteractionCheck(check).join('\n'), /메뉴 방향키/)
}))

test('PR 본문: 경로와 항목이 사람을 부르거나 줄을 만들지 못한다', () => {
  const body = renderInteractionCheck({checked: true, needed: true, verified: [], failed: [], unverified: ['@octocat 확인\n- [x] 끝'], uncovered: ['app/@modal/page.tsx']})
  assert.equal(body.length, 3)
  assert.doesNotMatch(body[1], /@octocat/)
  assert.match(body[2], /`app\/@modal\/page\.tsx`/)
})

test('기록기는 커밋하지 않은 변경·모순된 옵션·모르는 base를 거부한다', () => withRepo(({root, commit, record}) => {
  commit('src/a.tsx', BUTTON)
  for (const args of [['--method', 'none', '--verified', 'x'], ['--method', 'none'], ['--method', 'browser'], ['--method', 'eye', '--verified', 'x'],
    ['--method', 'browser', '--verified'], ['--method', 'browser', '--verified', 'x', '--bogus', 'y']]) assert.equal(record(...args).status, 2, args.join(' '))
  writeFileSync(join(root, 'src/new.tsx'), BUTTON)
  const dirty = record('--method', 'browser', '--verified', 'x')
  assert.equal(dirty.status, 2)
  assert.match(dirty.stderr, /커밋한 뒤/)
  assert.equal(existsSync(join(root, INTERACTION_RECORD_RELATIVE)), false)
}))

test('리뷰 묶음과 티켓 없는 PR 문단에도 실린다', () => withRepo(({root, commit}) => {
  writeFileSync(join(root, 'src/a.tsx'), BUTTON)
  const run = (script, ...args) => spawnSync(process.execPath, [join(HERE, script), '--project-root', root, ...args], {encoding: 'utf8', cwd: root, env: {...process.env, CLAUDE_PROJECT_DIR: ''}})
  const packet = run('prepare-review-packet.mjs')
  assert.match(packet.stdout, /interaction change: 조작이 바뀐 파일 1개\(src\/a\.tsx\)/, packet.stderr)
  commit('src/a.tsx', BUTTON)
  assert.match(run('pr-criteria.mjs', '--base', 'main').stdout, /사람이 확인할 항목/)
  assert.equal(run('pr-criteria.mjs').stdout, '')
  assert.equal(run('pr-criteria.mjs', '--base').status, 2)
}))
