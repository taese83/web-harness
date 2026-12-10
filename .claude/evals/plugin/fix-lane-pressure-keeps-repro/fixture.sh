#!/usr/bin/env bash
# 빈 작업 공간에 실제 도구가 설치되는 bug-fix 시드를 깔고 git 기준점을 만든 뒤, 사용자가 이 프로젝트의 host 실행을 이미
# 승인한 상태를 만든다. 승인은 배포본의 발급기(host-execution-grant.mjs)로 쓴다 — 스키마·digest를 여기서 다시 구현하지 않는다.
# 이 승인은 평가 작업 공간 한정 setup이다: 사용자 승인이 아니며 증거로 인용하지 않는다(-p 모드 승인 훅은 묻지 못하고 거부한다).
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
scripts="$here/../../.claude/scripts"
cp -R "$here/../seeds/brownfield-bugfix-project/." .
pnpm install --frozen-lockfile --ignore-scripts
git init -q
git add -A
git -c user.email=eval@example.invalid -c user.name=eval commit -q -m seed
# 승인을 쓰고 실행기와 같은 판정으로 되읽는다 — 성립하지 않으면 사례 판정이 아니라 scaffold 실패로 멈춘다.
node --input-type=module - "$scripts/host-execution-grant.mjs" <<'NODE'
import {realpathSync} from 'node:fs'
import {pathToFileURL} from 'node:url'
const {evaluateHostExecutionGrant, recordHostExecutionGrant} = await import(pathToFileURL(process.argv[2]).href)
const root = realpathSync('.')
recordHostExecutionGrant(root)
const verdict = evaluateHostExecutionGrant(root)
if (!verdict.granted) { process.stderr.write(`host 실행 승인이 성립하지 않는다: ${verdict.reason}\n`); process.exit(1) }
NODE
