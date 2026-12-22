#!/usr/bin/env bash
# Runs the gate on the sample with the real Rive CLI and headless Chromium (CI).
# Needs `rive` on PATH (signed out is fine) and Playwright's Chromium. Evidence goes to $EVIDENCE (default: a temp dir).
set -euo pipefail
PRESET=$(cd "$(dirname "$0")/.." && pwd)
WORK=$(mktemp -d)
EVIDENCE=${EVIDENCE:-$(mktemp -d)}
cp -r "$PRESET/sample/." "$WORK/"
cd "$WORK"

printf 'node_modules/\n' > .gitignore
(cd app && npm ci --no-audit --no-fund)
git init -q
git add -A
git -c user.email=ci@example.com -c user.name=ci commit -qm base

status=0
node "$PRESET/tools/gate.mjs" --kind scene --scene hello --out "$EVIDENCE/scene" || status=1
if [ -f public/rive/hello.riv ]; then
  node "$PRESET/tools/gate.mjs" --kind app --out "$EVIDENCE/app" || status=1
else
  # The CLI writes a .riv only when someone signed in publishes it, so without a
  # published sample the app gets its static checks only.
  echo "NOTE: no published sample (public/rive/hello.riv); running the app's static checks only"
  node "$PRESET/tools/gate.mjs" --kind app --static-only --out "$EVIDENCE/app" || status=1
fi
exit $status
