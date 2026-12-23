#!/usr/bin/env bash
# Decide which preset CI jobs a change needs.
#
#   .agents/presets/playable/, docs/presets/playable/       -> playable job
#   .agents/presets/unity-mobile/, docs/presets/unity-mobile/ -> Unity job
#   .agents/presets/rive-web/, docs/presets/rive-web/       -> Rive web job
#   anything else under .agents/ or .github/ (dispatch, check_slop,
#   routing.json, shared tests, this workflow)               -> every job
#   other files (README, docs/, game code)                  -> no preset job
#
# Any event other than a pull request, or a diff that cannot be read,
# runs every job. Writes playable=…, unity=… and rive=… to $GITHUB_OUTPUT
# (stdout when it is unset). Reads file names from stdin with --stdin.
set -euo pipefail

out="${GITHUB_OUTPUT:-/dev/stdout}"
emit() { echo "playable=$1" >> "$out"; echo "unity=$2" >> "$out"; echo "rive=$3" >> "$out"; echo "playable=$1 unity=$2 rive=$3" >&2; }

if [ "${1:-}" = "--stdin" ]; then
  files=$(cat)
elif [ "${EVENT:-}" != "pull_request" ] || [ -z "${BASE:-}" ] || [ -z "${HEAD:-}" ]; then
  echo "Not a pull request: running every job." >&2
  emit true true true; exit 0
elif ! files=$(git diff --name-only "$BASE...$HEAD"); then
  echo "Could not read the diff: running every job." >&2
  emit true true true; exit 0
fi

playable=false; unity=false; rive=false
while IFS= read -r f; do
  [ -z "$f" ] && continue
  case "$f" in
    .agents/presets/playable/*|docs/presets/playable/*) playable=true ;;
    .agents/presets/unity-mobile/*|docs/presets/unity-mobile/*) unity=true ;;
    .agents/presets/rive-web/*|docs/presets/rive-web/*) rive=true ;;
    .agents/presets/*) ;;  # another preset: no job of its own yet
    .agents/*|.github/*) echo "Core file changed ($f): running every job." >&2; playable=true; unity=true; rive=true; break ;;
  esac
done <<< "$files"
emit "$playable" "$unity" "$rive"
