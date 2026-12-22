#!/usr/bin/env bash
# Runs the gate on the sample with the real Rive CLI and headless Chromium (CI).
# Needs `rive` on PATH and Playwright's Chromium. Evidence goes to $EVIDENCE (default: a temp dir).
set -euo pipefail
PRESET=$(cd "$(dirname "$0")/.." && pwd)
WORK=$(mktemp -d)
EVIDENCE=${EVIDENCE:-$(mktemp -d)}
cp -r "$PRESET/sample/." "$WORK/"
cd "$WORK"

if [ ! -f rive/hello/rive.yaml ]; then
  # The sample keeps only scene.rml; take the project file from a fresh `rive create`.
  PROBE=$(mktemp -d)/probe
  rive create "$PROBE" > /dev/null
  echo "--- rive create wrote:"; (cd "$PROBE" && find . -type f | sort)
  echo "--- rive.yaml:"; cat "$PROBE/rive.yaml"
  if [ -f "$PROBE/.gitignore" ]; then echo "--- .gitignore:"; cat "$PROBE/.gitignore"; cp "$PROBE/.gitignore" rive/hello/.gitignore; fi
  cp "$PROBE/rive.yaml" rive/hello/rive.yaml
fi

printf 'node_modules/\n' > .gitignore
(cd app && npm ci --no-audit --no-fund)
git init -q
git add -A
git -c user.email=ci@example.com -c user.name=ci commit -qm base

echo "--- rive inspect (start):"; rive inspect rive/hello --all --json | head -c 6000; echo
echo "--- rive --once:"; rive rive/hello --once --format=json || true

status=0
node "$PRESET/tools/gate.mjs" --kind scene --scene hello --out "$EVIDENCE/scene" || status=1
node "$PRESET/tools/gate.mjs" --kind app --out "$EVIDENCE/app" || status=1
exit $status
