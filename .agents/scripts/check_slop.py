import argparse
from collections import Counter
import json
import os
import re
import subprocess
import sys
from pathlib import Path

sys.dont_write_bytecode = True
from aidlc_state import StateTamper, handoff_tamper, has_worker_output, load_state, parse_spec_tag
from code_scan import structural_hits

BANNED_PATTERNS = [
    (r":\s*any\b|\bas\s+any\b", "Type escape ('any') is forbidden"),
    (r"@ts-ignore|@ts-expect-error|#\s*type:\s*ignore", "Type suppression comment is forbidden"),
    (r"\b(TODO|FIXME|XXX)\b", "Leftover TODO/FIXME comment is forbidden"),
    (r"NotImplementedError|['\"]Not implemented['\"]", "Stub / Not implemented placeholder is forbidden"),
    (r"catch\s*\([^)]*\)\s*\{\s*\}", "Empty catch block (silent error swallowing) is forbidden"),
    (r"except[^:]*:\s*pass\b", "Silent 'except: pass' is forbidden"),
    (r"\b(it|test|describe)\.skip\b|@pytest\.mark\.skip", "Skipping tests is forbidden"),
]

SECURITY_PATTERNS = [
    (r"(sk-[a-zA-Z0-9_\-]{20,}|AKIA[0-9A-Z]{16}|-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----)", "Hardcoded secret or private key detected"),
    (r"\b(eval|exec)\s*\(", "Dangerous dynamic code execution (eval/exec) is forbidden"),
    (r"dangerouslySetInnerHTML", "XSS risk: dangerouslySetInnerHTML is forbidden without explicit waiver"),
    (r"\bos\.(system|popen)\s*\(", "Command injection risk: os.system/os.popen is forbidden"),
    (r"\bsubprocess\.(run|Popen|call|check_output|check_call)\s*\(.*\bshell\s*=\s*True", "Command injection risk: shell=True is forbidden"),
    (r"\basyncio\.create_subprocess_shell\s*\(", "Command injection risk: create_subprocess_shell is forbidden"),
]

PROTECTED_ALWAYS = (".agents/", ".orca/", "docs/", ".github/")
PROTECTED_FILES_ALWAYS = {".gitignore"}
# Files and folders that Claude Code, Codex, Gemini CLI and Antigravity load as instructions or config, matched at any depth.
# https://code.claude.com/docs/en/memory
# https://code.claude.com/docs/en/mcp
# https://antigravity.google/docs/rules
# https://developers.openai.com/codex/config-basic
# https://geminicli.com/docs/reference/configuration
AGENT_INSTRUCTION_FILES = {"agents.md", "agents.override.md", "claude.md", "claude.local.md", "gemini.md", ".mcp.json", ".geminiignore"}
AGENT_CONFIG_DIRS = {".claude", ".agents", ".agent", ".codex", ".gemini"}
PROTECTED_CONFIG = re.compile(
    r"(^|/)(tsconfig[^/]*\.json|\.eslintrc[^/]*|eslint\.config\.[^/]+|\.prettierrc[^/]*|prettier\.config\.[^/]+"
    r"|pyproject\.toml|setup\.cfg|ruff\.toml|\.ruff\.toml|mypy\.ini|pytest\.ini|tox\.ini|\.pre-commit-config\.yaml"
    r"|package\.json|jest\.config\.[^/]+|vitest\.config\.[^/]+|playwright\.config\.[^/]+)$",
    re.IGNORECASE,
)

PRESET_NAME = re.compile(r"^[a-z0-9_-]+$")

def load_preset_rules(spec_text: str) -> tuple[dict, list[str]]:
    preset = parse_spec_tag(spec_text, "PRESET").lower()
    if not preset:
        return {}, []
    if not PRESET_NAME.match(preset):
        return {}, [f"[UNKNOWN PRESET] '{preset}' is not a valid preset name."]
    rules_file = Path(".agents/presets") / preset / "slop_rules.json"
    if not rules_file.exists():
        return {}, [f"[UNKNOWN PRESET] No rules at '{rules_file}' for PRESET: {preset}."]
    try:
        rules = json.loads(rules_file.read_text("utf-8"))
        banned = [(re.compile(r["pattern"]), r["message"], tuple(r.get("paths", []))) for r in rules.get("banned", [])]
        protected = tuple(rules.get("protected_config", []))
        paired = tuple(rules.get("paired_suffixes", []))
    except (ValueError, KeyError, TypeError, re.error) as err:
        return {}, [f"[UNKNOWN PRESET] '{rules_file}' is not valid: {err}"]
    return {"name": preset, "banned": banned, "protected": protected, "paired": paired}, []

def is_preset_protected(f: str, preset_protected: tuple[str, ...]) -> bool:
    fl = f.lower()
    return any(fl == p.lower() or (p.endswith("/") and fl.startswith(p.lower())) for p in preset_protected)

GLOB_CHARS = ("*", "?")

def is_pattern(entry: str) -> bool:
    return entry.endswith("/") or any(c in entry for c in GLOB_CHARS)

def pattern_regex(pattern: str) -> re.Pattern:
    """`dir/` and `dir/**` match everything under dir; `**/` any folders; `*` and `?` stay inside one folder."""
    if pattern.endswith("/"):
        pattern += "**"
    out, i = "", 0
    while i < len(pattern):
        if pattern.startswith("**/", i):
            out += "(?:.*/)?"
            i += 3
        elif pattern.startswith("**", i):
            out += ".*"
            i += 2
        elif pattern[i] == "*":
            out += "[^/]*"
            i += 1
        elif pattern[i] == "?":
            out += "[^/]"
            i += 1
        else:
            out += re.escape(pattern[i])
            i += 1
    return re.compile(out + r"\Z")

def in_scope(f: str, allowed_files: set[str]) -> bool:
    if f in allowed_files:
        return True
    return any(is_pattern(a) and pattern_regex(a).match(f) for a in allowed_files)

def paired_allowed(f: str, allowed_files: set[str], paired: tuple[str, ...]) -> bool:
    for suffix in paired:
        if f.endswith(suffix):
            base = f[: -len(suffix)]
            if in_scope(base, allowed_files) or any(a.startswith(base + "/") for a in allowed_files):
                return True
    return False

SLASH_COMMENT_LINE = re.compile(r"^\s*(//|/\*|\*)")
HASH_COMMENT_LINE = re.compile(r"^\s*#(?!\!)")
SLASH_CODE_EXTS = {".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".go", ".rs", ".java", ".kt", ".swift", ".c", ".cpp", ".h", ".hpp", ".cs"}
HASH_CODE_EXTS = {".py"}

def is_comment_line(suffix: str, stripped: str) -> bool:
    if suffix in HASH_CODE_EXTS:
        return bool(HASH_COMMENT_LINE.match(stripped))
    if suffix in SLASH_CODE_EXTS:
        return bool(SLASH_COMMENT_LINE.match(stripped))
    return False

ASSERTION_LINE_RE = re.compile(
    r"(expect\(|assert\b|Assert\.|assert(?:Equal|NotEqual|True|False|Raises|In|Is)\b|pytest\.raises\b)"
)

def parse_reviewed_assertion_replacements(text: str) -> dict[str, Counter[str]]:
    replacements: dict[str, Counter[str]] = {}
    in_section = False
    for line in text.splitlines():
        if re.match(r"^#+\s*Reviewed Assertion Replacements\b", line, re.IGNORECASE):
            in_section = True
            continue
        if in_section:
            if line.startswith("#"):
                break
            match = re.match(r"^\s*[-*]\s*`([^`]+)`\s*:\s*`(.+)`\s*$", line)
            if not match:
                continue
            rel = match.group(1).strip().lstrip("./")
            baseline = match.group(2).strip()
            if rel and baseline:
                replacements.setdefault(rel, Counter())[baseline] += 1
    return replacements

def parse_spec(text: str) -> tuple[set[str], int]:
    allowed_files: set[str] = set()
    max_lines = 400

    m_lines = re.search(r"MAX_NET_LINES:\s*~?(\d+)", text)
    if m_lines:
        max_lines = int(m_lines.group(1))

    in_allowed = False
    for line in text.splitlines():
        if re.match(r"^(?:#+\s*Allowed Files\b|[-*]?\s*\*\*Allowed Files:?\*\*)", line, re.IGNORECASE):
            in_allowed = True
            inline = re.findall(r"`([^`]+)`", line)
            if inline:
                allowed_files.update(inline)
            continue
        if in_allowed:
            if line.startswith("#") or (re.match(r"^[-*]\s*\*\*", line) and "Allowed" not in line):
                break
            matches = re.findall(r"`([^`]+)`", line)
            if matches:
                allowed_files.update(matches)
            else:
                cleaned = re.sub(r"^[\s\-*]+", "", line).strip()
                if cleaned and "/" in cleaned:
                    allowed_files.add(cleaned.split()[0])

    return allowed_files, max_lines

def resolve_base(base: str) -> str | None:
    ok = subprocess.run(["git", "cat-file", "-e", f"{base}^{{commit}}"], capture_output=True).returncode == 0
    if not ok:
        return None
    is_ancestor = subprocess.run(["git", "merge-base", "--is-ancestor", base, "HEAD"], capture_output=True).returncode == 0
    return base if is_ancestor else None

def get_changed_files(base: str, own_paths: tuple[str, ...]) -> list[str]:
    tracked = subprocess.check_output(["git", "-c", "core.quotePath=false", "diff", "--name-only", base], text=True).splitlines()
    untracked = subprocess.check_output(
        ["git", "-c", "core.quotePath=false", "-c", "core.excludesFile=/dev/null", "ls-files", "--others", "--exclude-standard"], text=True
    ).splitlines()

    all_files = {
        f.strip()
        for f in tracked + untracked
        if f.strip() and not any(f.strip() == o or f.strip().startswith(o.rstrip("/") + "/") for o in own_paths)
    }
    return sorted(all_files)

def is_agent_instruction(f: str) -> bool:
    parts = f.lower().split("/")
    return parts[-1] in AGENT_INSTRUCTION_FILES or any(p in AGENT_CONFIG_DIRS for p in parts[:-1])

def protected_violation(f: str, allowed_files: set[str], preset_protected: tuple[str, ...] = ()) -> str | None:
    fl = f.lower()
    if fl.startswith(PROTECTED_ALWAYS) or fl in PROTECTED_FILES_ALWAYS:
        return f"[PROTECTED FILE] Workers may not modify gate, orchestration, docs or CI files: '{f}'"
    if is_agent_instruction(f):
        return f"[PROTECTED FILE] Workers may not add or change agent instruction or config files (.mcp.json, .geminiignore) or agent config folders (.claude/, .agents/, .agent/, .codex/, .gemini/), at any depth: '{f}'"
    allowed_lower = {a.lower() for a in allowed_files}
    if (PROTECTED_CONFIG.search(f) or is_preset_protected(f, preset_protected)) and fl not in allowed_lower:
        return f"[PROTECTED CONFIG] Tooling/config file changed without being listed in Allowed Files: '{f}'"
    return None

DEFAULT_MAX_BINARY_KB = 2048

def max_binary_kb() -> int:
    try:
        return int(json.loads(Path(".agents/routing.json").read_text("utf-8")).get("max_binary_file_kb", DEFAULT_MAX_BINARY_KB))
    except (OSError, ValueError, TypeError):
        return DEFAULT_MAX_BINARY_KB

def is_binary(file_path: str, base: str) -> bool:
    tracked = subprocess.run(["git", "ls-files", "--error-unmatch", file_path], capture_output=True).returncode == 0
    if tracked:
        out = subprocess.run(["git", "diff", "--numstat", base, "--", file_path], capture_output=True, text=True).stdout
    else:
        if not Path(file_path).exists():
            return False
        out = subprocess.run(["git", "diff", "--no-index", "--numstat", "--", os.devnull, file_path], capture_output=True, text=True).stdout
    return out.startswith("-\t-\t")

def get_added_lines(file_path: str, base: str) -> list[tuple[int, str]]:
    p = Path(file_path)
    is_untracked = subprocess.run(
        ["git", "ls-files", "--error-unmatch", file_path],
        capture_output=True,
    ).returncode != 0

    if is_untracked and p.exists():
        return [(idx + 1, line) for idx, line in enumerate(p.read_text("utf-8", errors="ignore").splitlines())]

    diff = subprocess.check_output(["git", "diff", "-U0", base, "--", file_path], text=True)

    added: list[tuple[int, str]] = []
    current_line = 0
    for line in diff.splitlines():
        if line.startswith("@@"):
            m = re.search(r"\+(\d+)", line)
            if m:
                current_line = int(m.group(1))
        elif line.startswith("+") and not line.startswith("+++"):
            added.append((current_line, line[1:]))
            current_line += 1
    return added

def verify_visual_evidence(handoff_path: Path, text: str) -> list[str]:
    if not re.search(r"VISUAL_REVIEW:\s*REQUIRED", text, re.IGNORECASE):
        return []

    evidence_dir = handoff_path.parent / handoff_path.stem.replace("handoff_", "evidence_")
    if not evidence_dir.exists():
        return [f"[MISSING EVIDENCE] Expected visual evidence folder '{evidence_dir}' with screenshots and video."]

    screenshots = list(evidence_dir.glob("*.png")) + list(evidence_dir.glob("*.jpg"))
    videos = list(evidence_dir.glob("*.webm")) + list(evidence_dir.glob("*.mp4"))

    errs = []
    if not screenshots:
        errs.append(f"[MISSING SCREENSHOT] No .png/.jpg screenshot found in '{evidence_dir}'.")
    if not videos:
        errs.append(f"[MISSING VIDEO] No .webm/.mp4 E2E recording found in '{evidence_dir}'.")
    return errs

def main():
    parser = argparse.ArgumentParser(description="Hard Gate: Anti-Slop, Scope, Security, Comments & Visual Evidence Checker")
    parser.add_argument("--handoff", required=True, help="Path to active handoff markdown file")
    parser.add_argument("--base", default=None, help="Commit the ticket started from (defaults to the dispatcher state)")
    parser.add_argument("--require-state", action="store_true", help="Fail unless dispatch has frozen this ticket's spec")
    args = parser.parse_args()

    toplevel = subprocess.run(["git", "rev-parse", "--show-toplevel"], capture_output=True, text=True)
    if toplevel.returncode != 0:
        print("HARD GATE FAILED:\n  - Not inside a git repository.", file=sys.stderr)
        sys.exit(1)
    handoff_path = Path(args.handoff).resolve()
    os.chdir(toplevel.stdout.strip())

    live_text = handoff_path.read_text("utf-8") if handoff_path.exists() else ""
    fatal: list[str] = []
    tamper: list[str] = []
    try:
        state = load_state(handoff_path)
    except StateTamper as err:
        print(f"HARD GATE FAILED:\n  - [STATE TAMPER] {err}", file=sys.stderr)
        sys.exit(1)
    if state:
        spec_text = state["spec"]
        tamper = handoff_tamper(live_text, spec_text, state.get("tags"))
        base_arg = state["base_sha"]
        if args.base and args.base != base_arg:
            fatal.append(f"[BAD BASE] --base {args.base} differs from the dispatcher's base {base_arg}.")
    else:
        spec_text = live_text
        base_arg = args.base or ""
        if args.require_state:
            fatal.append("[NO STATE] Dispatch has no frozen spec for this ticket.")
        elif has_worker_output(live_text):
            fatal.append("[NO STATE] The handoff already has worker output but dispatch has no frozen spec for it; tags cannot be trusted.")
    allowed_files, max_lines = parse_spec(spec_text)
    preset, preset_errors = load_preset_rules(spec_text)
    fatal.extend(preset_errors)

    if not live_text:
        fatal.append(f"[NO HANDOFF] Handoff file '{args.handoff}' is missing or empty.")
    if spec_text and not allowed_files:
        fatal.append("[NO SCOPE] Could not parse any Allowed Files from the handoff. Refusing to run without a scope.")
    for entry in sorted(a for a in allowed_files if is_pattern(a) and not re.sub(r"[*?/.]", "", a)):
        fatal.append(f"[BROAD SCOPE] Allowed Files entry '{entry}' matches every file; name a folder or a file type.")
    if spec_text and max_lines <= 0:
        fatal.append("[NO BUDGET] MAX_NET_LINES must be a positive number.")
    base = resolve_base(base_arg) if base_arg else None
    if not base_arg:
        fatal.append("[NO BASE] No --base given and no dispatcher state for this ticket.")
    elif not base:
        fatal.append(f"[BAD BASE] '{base_arg}' is not a commit that HEAD descends from.")
    if fatal:
        print("HARD GATE FAILED:", file=sys.stderr)
        for err in fatal:
            print(f"  - {err}", file=sys.stderr)
        sys.exit(1)

    try:
        rel_handoff = str(handoff_path.relative_to(Path.cwd()))
    except ValueError:
        rel_handoff = str(handoff_path)
    own_evidence = str(Path(rel_handoff).parent / Path(rel_handoff).stem.replace("handoff_", "evidence_", 1))
    own_review = str(Path(rel_handoff).parent / (Path(rel_handoff).stem.replace("handoff_", "review_", 1) + ".md"))
    changed_files = get_changed_files(base, (rel_handoff, own_evidence, own_review))
    errors: list[str] = list(tamper)
    total_added_lines = 0

    if not changed_files:
        errors.append("No source code changes detected.")

    for f in changed_files:
        violation = protected_violation(f, allowed_files, preset.get("protected", ()))
        if violation:
            errors.append(violation)
        elif not in_scope(f, allowed_files) and not paired_allowed(f, allowed_files, preset.get("paired", ())):
            if f.endswith(".md"):
                errors.append(f"[UNSOLICITED MARKDOWN] Unauthorized markdown file created/modified: '{f}'")
            else:
                errors.append(f"[SCOPE VIOLATION] Unauthorized file modified/created: '{f}'")

        if f.startswith("public/assets/"):
            continue

        if is_binary(f, base):
            size = Path(f).stat().st_size if Path(f).exists() else 0
            if size > max_binary_kb() * 1024:
                errors.append(f"[BINARY TOO LARGE] '{f}' is {size // 1024} KB, over the {max_binary_kb()} KB limit for binary files outside public/assets/.")
            continue

        added = get_added_lines(f, base)
        total_added_lines += len(added)

        suffix = Path(f).suffix.lower()

        rules = [(re.compile(pattern), msg, "GATE VIOLATION") for pattern, msg in BANNED_PATTERNS + SECURITY_PATTERNS]
        rules += [(regex, msg, f"PRESET {preset['name'].upper()}") for regex, msg, prefixes in preset.get("banned", []) if not prefixes or f.startswith(prefixes)]
        reported: set[tuple[int, int]] = set()
        for line_no, content in added:
            stripped = content.strip()
            if is_comment_line(suffix, stripped) and not re.search(r"https?://", stripped):
                errors.append(
                    f"[COMMENT SLOP] {f}:{line_no} -> Code comments are banned unless linking an upstream URL | `{stripped[:80]}`"
                )
            for idx, (regex, msg, label) in enumerate(rules):
                if regex.search(stripped):
                    reported.add((idx, line_no))
                    errors.append(f"[{label}] {f}:{line_no} -> {msg} | Code: `{stripped[:80]}`")
        added_numbers = {n for n, _ in added}
        if added and Path(f).exists():
            text = Path(f).read_text("utf-8", errors="ignore")
            for idx, first, last, snippet in structural_hits(text, suffix, [r[0] for r in rules]):
                span = range(first, last + 1)
                if not added_numbers.intersection(span) or any((idx, n) in reported for n in span):
                    continue
                regex, msg, label = rules[idx]
                where = f"{first}-{last}" if last > first else str(first)
                errors.append(f"[{label}] {f}:{where} -> {msg} (split across lines) | Code: `{snippet[:80]}`")


        if "test" in f.lower() or "spec" in f.lower():
            diff_full = subprocess.check_output(["git", "diff", base, "--", f], text=True)
            removed_lines = [
                line[1:].strip()
                for line in diff_full.splitlines()
                if line.startswith("-") and not line.startswith("---") and ASSERTION_LINE_RE.search(line[1:])
            ]
            added_lines = [
                line[1:].strip()
                for line in diff_full.splitlines()
                if line.startswith("+") and not line.startswith("+++") and ASSERTION_LINE_RE.search(line[1:])
            ]
            allowance = Counter(parse_reviewed_assertion_replacements(spec_text).get(f, {}))
            approved_used = 0
            unapproved = 0
            for stripped_line in removed_lines:
                if allowance[stripped_line] > 0:
                    allowance[stripped_line] -= 1
                    approved_used += 1
                else:
                    unapproved += 1
            if unapproved:
                errors.append(f"[TEST TAMPERING] Removed {unapproved} assertion(s) in '{f}'.")
            elif approved_used and len(added_lines) < approved_used:
                errors.append(
                    f"[TEST TAMPERING] Reviewed assertion replacement(s) in '{f}' must be replaced by at least {approved_used} added assertion(s) (found {len(added_lines)})."
                )

    if total_added_lines > max_lines:
        errors.append(f"[BLOAT] Added {total_added_lines} lines, exceeding MAX_NET_LINES ({max_lines}). Refactor concisely.")

    errors.extend(verify_visual_evidence(handoff_path, spec_text))

    if errors:
        print("HARD GATE FAILED:", file=sys.stderr)
        for err in errors:
            print(f"  - {err}", file=sys.stderr)
        sys.exit(1)

    print(f"HARD GATE PASSED ({len(changed_files)} files, +{total_added_lines}/{max_lines} lines).")
    sys.exit(0)

if __name__ == "__main__":
    main()
