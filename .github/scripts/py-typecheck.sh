#!/usr/bin/env bash
# Run the Python typechecker the project configures, if any.
#
#   mypy:    mypy.ini, .mypy.ini, [tool.mypy] in pyproject.toml or [mypy] in setup.cfg
#   pyright: pyrightconfig.json or [tool.pyright] in pyproject.toml
#
# mypy runs as `mypy` when the config sets `files`, otherwise as `mypy .`;
# pyright reads include/exclude from its config. The tool is installed with
# pip unless it is already on PATH (for example from requirements.txt).
# With no config the step passes with a warning: CI cannot guess which code
# to check or how strictly. --detect only prints mypy, pyright or none.
set -euo pipefail

has_section() { [ -f "$1" ] && grep -Eq "^[[:space:]]*\[$2\][[:space:]]*$" "$1"; }
# Prints the lines of section $2 of file $1 (an INI or TOML table).
section() {
  [ -f "$1" ] || return 0
  awk -v want="$2" '/^[[:space:]]*\[/ { line = $0; gsub(/[[:space:]]/, "", line); inside = (line == "[" want "]"); next } inside' "$1"
}
mypy_sets_files() {
  local text
  text=$( { cat mypy.ini .mypy.ini 2>/dev/null | awk '/^[[:space:]]*\[/ { inside = ($0 ~ /^[[:space:]]*\[mypy\][[:space:]]*$/); next } inside'
    section pyproject.toml tool.mypy; section setup.cfg mypy; } || true )
  grep -Eq '^[[:space:]]*files[[:space:]]*=' <<< "$text"
}

if [ -f mypy.ini ] || [ -f .mypy.ini ] || has_section pyproject.toml 'tool\.mypy' || has_section setup.cfg 'mypy'; then
  tool=mypy
elif [ -f pyrightconfig.json ] || has_section pyproject.toml 'tool\.pyright'; then
  tool=pyright
else
  tool=none
fi

if [ "${1:-}" = "--detect" ]; then
  echo "$tool"
  exit 0
fi

if [ "$tool" = none ]; then
  echo "::warning::No Python typecheck is configured, so CI ran lint and tests only. Add [tool.mypy] (strict = true, files = [...]) or [tool.pyright] to pyproject.toml."
  exit 0
fi

command -v "$tool" > /dev/null || python3 -m pip install --quiet "$tool"
if [ "$tool" = mypy ]; then
  if mypy_sets_files; then
    echo "$ mypy"; mypy
  else
    echo "$ mypy ."; mypy .
  fi
else
  echo "$ pyright"; pyright
fi
