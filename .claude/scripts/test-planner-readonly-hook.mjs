#!/usr/bin/env node
// test-planner-readonly-hook.mjs — 기획 저장소의 제품 클론(product/)은 메인·서브에이전트 모두 읽기 전용이다.
//
// Write·Edit와 셸 쓰기(리다이렉트·heredoc·쓰기 명령·git 변경·패키지 설치)를 막고, 읽기 명령과 기획자 모드 스크립트 단독
// 호출은 통과시킨다. 기획 저장소 표지가 없는 세션에는 관여하지 않는다. 플러그인 판본에도 실려야 한다.
import assert from 'node:assert/strict'
import test from 'node:test'
import {spawnSync} from 'node:child_process'
import {mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'

const hook = fileURLToPath(new URL('./enforce-planner-readonly.mjs', import.meta.url))
const plannerRoot = () => {
  const root = mkdtempSync(join(tmpdir(), 'planner-hook-'))
  writeFileSync(join(root, 'source.json'), JSON.stringify({kind: 'web-harness-plan'}))
  return root
}
const run = (root, input) => spawnSync(process.execPath, [hook], {input: JSON.stringify({cwd: root, ...input}), encoding: 'utf8', env: {...process.env, CLAUDE_PROJECT_DIR: root}})
const bash = (command, agentType, cwd) => ({tool_name: 'Bash', tool_input: {command}, ...(agentType ? {agent_type: agentType} : {}), ...(cwd ? {cwd} : {})})

test('product/ 아래 Write·Edit는 메인·서브에이전트 모두 막는다', () => {
  const root = plannerRoot()
  try {
    for (const agentType of [undefined, 'general-purpose']) {
      for (const tool of ['Write', 'Edit']) {
        for (const path of [join(root, 'product/src/app/page.tsx'), 'product/package.json', join(root, 'product')]) {
          const result = run(root, {tool_name: tool, tool_input: {file_path: path}, ...(agentType ? {agent_type: agentType} : {})})
          assert.equal(result.status, 2, `${agentType ?? 'main'} ${tool} ${path}`)
          assert.match(result.stderr, /읽기 전용/)
        }
      }
    }
    for (const path of [join(root, 'current/map.md'), join(root, 'products.md'), join(root, 'changes/x/product/a.md')]) {
      assert.equal(run(root, {tool_name: 'Write', tool_input: {file_path: path}}).status, 0, path)
    }
  } finally { rmSync(root, {recursive: true, force: true}) }
})

test('product/를 바꿀 수 있는 셸 명령은 막는다', () => {
  const root = plannerRoot()
  try {
    for (const command of [
      'echo x > product/src/a.ts',
      'cat <<EOF > product/a.ts\nx\nEOF',
      'rm -rf product/src',
      'sed -i "" s/a/b/ product/src/a.ts',
      'cd product && pnpm install',
      'git -C product pull',
      'git -C product checkout -- .',
      'cp notes.md product/',
      'find product -name "*.ts" -delete',
      `touch ${root}/product/x`,
      'node -e "require(\'fs\').writeFileSync(\'product/a\', \'\')"',
      'mv product product-old',
      'git -C "product" pull',
      'rm -rf "product"',
      'echo x > ../planner/product/a.ts',
      'echo x > current/../product/a.ts',
      'rm -rf Product/src',
      'ls product & rm -rf product/src',
      'sed -i.bak s/a/b/ product/x.ts',
      'sort -o product/x.ts product/x.ts',
      'git -C product diff --output=product/x.patch',
      'rm source.json',
      'echo {} > source.json',
      'product/scripts/test --write',
      "sed -n 'w product/x.ts' product/a.ts",
      "sed 's/a/b/w product/x.ts' product/a.ts",
    ]) {
      const result = run(root, bash(command))
      assert.equal(result.status, 2, command)
    }
  } finally { rmSync(root, {recursive: true, force: true}) }
})

test('읽기 명령·기획자 모드 스크립트·product를 경로로 가리키지 않는 명령은 통과한다', () => {
  const root = plannerRoot()
  try {
    for (const command of [
      'cat product/src/app/page.tsx',
      'grep -rn "useOrder" product/src | head -20',
      'ls product/src/app',
      'git -C product log --oneline -5',
      'git -C product rev-parse HEAD',
      'find product/src -name "*.tsx"',
      'sed -n 1,40p product/src/app/page.tsx',
      'wc -l product/src/app/page.tsx 2>/dev/null',
      'node .claude/scripts/planner-setup.mjs sync',
      'web-harness-script planner-map scaffold --project-root .',
      'git add current/ && git commit -m "product 화면 지도 갱신" && git push origin main',
      'ls',
      'rg "useQuery|useMutation" product/src',
      'grep -rn "=>" product/src | head -5',
      'cat source.json',
      'git -C product log --oneline | sort | uniq',
    ]) {
      const result = run(root, bash(command))
      assert.equal(result.status, 0, `${command}: ${result.stderr}`)
    }
    // 스크립트 호출이어도 다른 쓰기를 이어 붙이면 예외가 아니다.
    assert.equal(run(root, bash('node .claude/scripts/planner-setup.mjs sync && rm -rf product/src')).status, 2)
  } finally { rmSync(root, {recursive: true, force: true}) }
})

test('셸 위치가 product/ 안이면 product를 적지 않은 쓰기 명령도 막는다', () => {
  const root = plannerRoot()
  try {
    const inside = join(root, 'product', 'src')
    mkdirSync(inside, {recursive: true})
    for (const command of ['rm -rf app', 'git checkout -- .', 'pnpm install', 'git commit -am x', 'git push']) {
      assert.equal(run(root, bash(command, undefined, inside)).status, 2, command)
    }
    for (const command of ['ls', 'cat app/page.tsx', 'git log --oneline -3']) {
      assert.equal(run(root, bash(command, undefined, inside)).status, 0, command)
    }
  } finally { rmSync(root, {recursive: true, force: true}) }
})

test('표지 파일 source.json과 심링크로 들어간 product/ 쓰기도 막는다', () => {
  const root = plannerRoot()
  try {
    assert.equal(run(root, {tool_name: 'Write', tool_input: {file_path: join(root, 'source.json')}}).status, 2)
    mkdirSync(join(root, 'product'), {recursive: true})
    symlinkSync(join(root, 'product'), join(root, 'alias'))
    assert.equal(run(root, {tool_name: 'Write', tool_input: {file_path: join(root, 'alias/a.ts')}}).status, 2)
  } finally { rmSync(root, {recursive: true, force: true}) }
})

test('기획 저장소 표지가 없는 세션에는 관여하지 않는다', () => {
  const root = mkdtempSync(join(tmpdir(), 'planner-hook-'))
  try {
    assert.equal(run(root, bash('rm -rf product/src')).status, 0)
    assert.equal(run(root, {tool_name: 'Write', tool_input: {file_path: join(root, 'product/a.ts')}}).status, 0)
    writeFileSync(join(root, 'source.json'), JSON.stringify({kind: 'something-else'}))
    assert.equal(run(root, bash('rm -rf product/src')).status, 0)
  } finally { rmSync(root, {recursive: true, force: true}) }
})

test('표지가 있는 세션에서 입력을 읽지 못하면 막는다', () => {
  const root = plannerRoot()
  try {
    const result = spawnSync(process.execPath, [hook], {input: '{', encoding: 'utf8', env: {...process.env, CLAUDE_PROJECT_DIR: root}})
    assert.equal(result.status, 2)
  } finally { rmSync(root, {recursive: true, force: true}) }
})

test('플러그인 판본과 두 설정 파일에 훅이 실린다', () => {
  const build = readFileSync(fileURLToPath(new URL('./build-plugin.mjs', import.meta.url)), 'utf8')
  assert.match(build, /^ {2}\['Bash\|Write\|Edit', 'enforce-planner-readonly\.mjs'\],$/m)
  for (const settings of ['../settings.json', '../settings.project.json']) {
    assert.match(readFileSync(fileURLToPath(new URL(settings, import.meta.url)), 'utf8'), /enforce-planner-readonly\.mjs/, settings)
  }
})
