"""Checks a handoff spec before any worker runs, at no quota cost.

Blocking problems make the spec review stop before a reviewer is started;
warnings are passed to the reviewer as hints.
"""
import re
import shlex
import shutil
from pathlib import Path

from aidlc_state import parse_spec_tag
from check_slop import is_pattern, load_preset_rules, parse_spec, protected_violation

TRIVIAL_COMMANDS = {"true", ":", "echo", "printf", "exit", "false", "sleep", "cat", "ls"}
TEST_PATH = re.compile(r"(^|/)(tests?|__tests__|spec)(/|$)|[._-](test|spec)\.[a-z0-9]+$|(^|/)test_[^/]+$", re.IGNORECASE)
MAX_FILES = 4


def verify_commands_in(text: str) -> list[str]:
    return [m.strip() for m in re.findall(r"^\s*VERIFY_CMD:\s*(.+?)\s*$", text, flags=re.MULTILINE | re.IGNORECASE)]


def lint(text: str, root: Path | None = None) -> tuple[list[str], list[str]]:
    root = root or Path.cwd()
    blocking: list[str] = []
    warnings: list[str] = []
    allowed, max_lines = parse_spec(text)
    preset, preset_errors = load_preset_rules(text)
    blocking.extend(preset_errors)

    if not allowed:
        blocking.append("[no-allowed-files] No Allowed Files could be read from the spec; the gate refuses to run without a scope.")
    for f in sorted(allowed):
        if is_pattern(f) and not re.sub(r"[*?/.]", "", f):
            blocking.append(f"[broad-scope] Allowed Files entry '{f}' matches every file; the gate refuses it.")
            continue
        violation = protected_violation(f, allowed, preset.get("protected", ()))
        if violation:
            blocking.append(f"[protected-allowed-file] '{f}' is protected; listing it in Allowed Files does not let a worker change it, so the gate will fail.")
    if allowed and len(allowed) > MAX_FILES:
        warnings.append(f"[too-many-files] {len(allowed)} Allowed Files; tickets should touch at most {MAX_FILES}.")
    if allowed and not preset and not any(TEST_PATH.search(f) for f in allowed):
        warnings.append("[no-test-file] No test file is in Allowed Files, so the implementer cannot add or change a test.")

    commands = verify_commands_in(text)
    if not commands:
        blocking.append("[no-verify] The spec has no `VERIFY_CMD: <command>` line.")
    for command in commands:
        try:
            argv = shlex.split(command)
        except ValueError as err:
            blocking.append(f"[verify-unparsable] `{command}`: {err}")
            continue
        if not argv:
            continue
        exe = argv[0]
        if Path(exe).name in TRIVIAL_COMMANDS:
            blocking.append(f"[weak-verify] `{command}` checks nothing about the change.")
        elif not shutil.which(exe) and not (root / exe).is_file():
            blocking.append(f"[verify-not-found] `{command}`: '{exe}' is neither on PATH nor a file in the repo.")

    if not re.search(r"^\s*MAX_NET_LINES:\s*~?\d+", text, re.MULTILINE):
        warnings.append("[no-budget] No MAX_NET_LINES; the gate uses 400.")
    elif max_lines <= 0:
        blocking.append("[bad-budget] MAX_NET_LINES must be a positive number.")
    if not parse_spec_tag(text, "COMPLEXITY"):
        warnings.append("[no-complexity] No COMPLEXITY; dispatch treats the ticket as MEDIUM.")
    if re.search(r"VISUAL_REVIEW:\s*REQUIRED", text, re.IGNORECASE) and not parse_spec_tag(text, "PRESET") \
            and not any("e2e_runner" in c for c in commands):
        warnings.append("[no-e2e] VISUAL_REVIEW: REQUIRED but no VERIFY_CMD runs .agents/scripts/e2e_runner.mjs.")
    return blocking, warnings
