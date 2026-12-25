"""aidlc upgrade: bring a project's copy of the Express AI-DLC template up to a newer template version.

    python3 .agents/scripts/upgrade.py                 # plan only: what would change, nothing is written
    python3 .agents/scripts/upgrade.py --diff          # plan plus a unified diff of every change
    python3 .agents/scripts/upgrade.py --apply         # write the plan (needs a clean worktree)
    python3 .agents/scripts/upgrade.py --from ../orca_aidlc --ref main

What it does per file:
- Project-owned files (PRD, ARCHITECTURE, BOARD.json, learned_rules.json, README.md, LICENSE, public/) are never touched.
- Template files the project never edited (their content equals some version in the template's history) are
  replaced by the new version, or deleted when the template removed them.
- Template files the project edited are merged three ways against the template version recorded at the last
  upgrade (.agents/template.json). A clean merge is applied; anything else is a conflict: your file stays and
  the template's version is written next to it as <file>.upgrade-new.
- .agents/routing.json and .orca/config.json keep every value you set; only top-level keys new in the template
  are added. Preset slop_rules.json keeps your rules and gains the template's new ones. .gitignore gains
  missing lines.
"""
import argparse
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

sys.dont_write_bytecode = True

DEFAULT_SOURCE = "https://github.com/tnbao91/orca_aidlc"
DEFAULT_REF = "main"
RECORD = Path(".agents/template.json")
PROJECT_FILES = {"docs/PRD.md", "docs/ARCHITECTURE.md", "docs/BOARD.json", "docs/learned_rules.json", "README.md", "LICENSE"}
PROJECT_PREFIXES = ("public/",)
PLUGIN_SKIP_FILES = {"orca-plugin.json", "tsconfig.json"}
PLUGIN_SKIP_PREFIXES = ("plugin/",)
KEYS_ONLY_JSON = {".agents/routing.json", ".orca/config.json"}
SKIP_PARTS = {"node_modules", "__pycache__", ".git"}


def git(*args: str, cwd: Path | None = None, check: bool = True, data: bytes | None = None) -> str:
    res = subprocess.run(["git", *args], cwd=cwd, capture_output=True, input=data)
    if check and res.returncode != 0:
        raise SystemExit(f"ERROR: git {' '.join(args)} failed: {res.stderr.decode(errors='replace').strip()}")
    return res.stdout.decode("utf-8", errors="replace")


def blob_id(data: bytes) -> str:
    return hashlib.sha1(b"blob %d\0" % len(data) + data).hexdigest()


class Template:
    def __init__(self, source: str, ref: str, workdir: Path):
        self.dir = workdir / "template"
        src = str(Path(source).resolve()) if Path(source).exists() else source
        git("clone", "-q", "--filter=blob:none", "--no-checkout", src, str(self.dir))
        git("fetch", "-q", "origin", ref, cwd=self.dir)
        self.commit = git("rev-parse", "FETCH_HEAD", cwd=self.dir).strip()
        self.files = self.tree(self.commit)
        self.history: dict[str, set[str]] = {}
        log = git("log", "--raw", "--no-abbrev", "--no-renames", "--format=", self.commit, cwd=self.dir)
        for line in log.splitlines():
            if not line.startswith(":"):
                continue
            meta, path = line.split("\t", 1)
            new_blob = meta.split()[3]
            if set(new_blob) != {"0"}:
                self.history.setdefault(path, set()).add(new_blob)

    def tree(self, commit: str) -> dict[str, str]:
        out = {}
        for line in git("ls-tree", "-r", "--full-tree", commit, cwd=self.dir).splitlines():
            meta, path = line.split("\t", 1)
            kind, blob = meta.split()[1:3]
            if (
                kind == "blob"
                and not any(p in SKIP_PARTS for p in path.split("/"))
                and path not in PLUGIN_SKIP_FILES
                and not path.startswith(PLUGIN_SKIP_PREFIXES)
            ):
                out[path] = blob
        return out

    def read(self, blob: str) -> bytes:
        res = subprocess.run(["git", "cat-file", "blob", blob], cwd=self.dir, capture_output=True)
        if res.returncode != 0:
            raise SystemExit(f"ERROR: cannot read template blob {blob}")
        return res.stdout

    def has_commit(self, commit: str) -> bool:
        return subprocess.run(["git", "cat-file", "-e", f"{commit}^{{commit}}"], cwd=self.dir, capture_output=True).returncode == 0


def project_owned(path: str) -> bool:
    return path in PROJECT_FILES or path.startswith(PROJECT_PREFIXES)


def merge_keys(mine: dict, theirs: dict) -> tuple[dict, list[str]]:
    added = [k for k in theirs if k not in mine]
    merged = dict(mine)
    for k in added:
        merged[k] = theirs[k]
    return merged, added


def merge_slop_rules(mine: dict, theirs: dict) -> tuple[dict, list[str]]:
    merged, notes = merge_keys(mine, theirs)
    notes = [f"key {k}" for k in notes]
    have = {r.get("pattern") for r in merged.get("banned", []) if isinstance(r, dict)}
    for rule in theirs.get("banned", []):
        if isinstance(rule, dict) and rule.get("pattern") not in have:
            merged.setdefault("banned", []).append(rule)
            notes.append(f"banned rule: {rule.get('message', rule.get('pattern'))}")
    for key in ("protected_config", "paired_suffixes"):
        for item in theirs.get(key, []):
            if item not in merged.get(key, []):
                merged.setdefault(key, []).append(item)
                notes.append(f"{key}: {item}")
    return merged, notes


def dump_json(data: dict) -> bytes:
    return (json.dumps(data, indent=2, ensure_ascii=False) + "\n").encode("utf-8")


def plan(template: Template, root: Path, base_commit: str | None) -> list[dict]:
    base_files = template.tree(base_commit) if base_commit else {}
    actions: list[dict] = []
    paths = set(template.files) | {p for p in template.history if (root / p).is_file()}
    for path in sorted(paths):
        if (
            project_owned(path)
            or path in PLUGIN_SKIP_FILES
            or path.startswith(PLUGIN_SKIP_PREFIXES)
            or any(p in SKIP_PARTS for p in path.split("/"))
        ):
            continue
        local_path = root / path
        local = local_path.read_bytes() if local_path.is_file() else None
        new_blob = template.files.get(path)
        new = template.read(new_blob) if new_blob else None
        if local is not None and new is not None and local == new:
            continue
        if base_commit and local is not None and base_files.get(path) == new_blob:
            continue
        untouched = local is not None and blob_id(local) in template.history.get(path, set())

        if new is None:
            if untouched:
                actions.append({"path": path, "action": "delete", "why": "removed from the template"})
            else:
                actions.append({"path": path, "action": "keep", "why": "removed from the template, but you changed it"})
            continue
        if local is None:
            if base_commit and path in base_files:
                actions.append({"path": path, "action": "keep", "why": "you deleted it; the template still has it"})
            else:
                actions.append({"path": path, "action": "add", "data": new})
            continue
        if path in KEYS_ONLY_JSON or (path.startswith(".agents/presets/") and path.endswith("/slop_rules.json")):
            try:
                mine, theirs = json.loads(local), json.loads(new)
            except ValueError:
                actions.append({"path": path, "action": "conflict", "why": "not valid JSON", "data": new})
                continue
            merged, notes = merge_slop_rules(mine, theirs) if path.endswith("slop_rules.json") else merge_keys(mine, theirs)
            if path in KEYS_ONLY_JSON:
                notes = [f"key {k}" for k in notes]
            if notes:
                actions.append({"path": path, "action": "merge", "why": "adds " + "; ".join(notes) + "; keeps your values", "data": dump_json(merged)})
            continue
        if path == ".gitignore":
            have = set(local.decode("utf-8", errors="replace").splitlines())
            missing = [ln for ln in new.decode("utf-8", errors="replace").splitlines() if ln.strip() and ln not in have]
            if missing:
                text = local.decode("utf-8", errors="replace")
                text = text + ("" if text.endswith("\n") or not text else "\n") + "\n".join(missing) + "\n"
                actions.append({"path": path, "action": "merge", "why": "adds lines " + ", ".join(missing), "data": text.encode("utf-8")})
            continue
        if untouched:
            actions.append({"path": path, "action": "update", "data": new})
            continue
        base_blob = base_files.get(path)
        if not base_blob:
            actions.append({"path": path, "action": "conflict", "why": "you changed it and no recorded template version to merge from", "data": new})
            continue
        merged, clean = merge3(local, template.read(base_blob), new)
        if clean and merged == local:
            continue
        if clean:
            actions.append({"path": path, "action": "merge", "why": "your changes and the template's merged cleanly", "data": merged})
        else:
            actions.append({"path": path, "action": "conflict", "why": "your changes and the template's overlap", "data": new})
    return actions


def merge3(local: bytes, base: bytes, new: bytes) -> tuple[bytes, bool]:
    with tempfile.TemporaryDirectory() as tmp:
        t = Path(tmp)
        (t / "local").write_bytes(local)
        (t / "base").write_bytes(base)
        (t / "new").write_bytes(new)
        res = subprocess.run(["git", "merge-file", "-p", str(t / "local"), str(t / "base"), str(t / "new")], capture_output=True)
        return res.stdout, res.returncode == 0


def show_diff(path: str, old: bytes | None, new: bytes | None) -> str:
    with tempfile.TemporaryDirectory() as tmp:
        t = Path(tmp)
        a, b = t / "a", t / "b"
        a.write_bytes(old or b"")
        b.write_bytes(new or b"")
        res = subprocess.run(["git", "diff", "--no-index", "--no-color", "--", str(a), str(b)], capture_output=True)
        out = res.stdout.decode("utf-8", errors="replace")
        return out.replace(f"a{a}", f"a/{path}").replace(f"b{b}", f"b/{path}").replace(str(a), path).replace(str(b), path)


def main() -> None:
    parser = argparse.ArgumentParser(description="Upgrade this project's Express AI-DLC files from the template")
    parser.add_argument("--from", dest="source", default=None, help=f"Template repo URL or local path (default: recorded source, else {DEFAULT_SOURCE})")
    parser.add_argument("--ref", default=None, help=f"Branch, tag or commit of the template (default: recorded ref, else {DEFAULT_REF})")
    parser.add_argument("--diff", action="store_true", help="Also print a unified diff of every planned change")
    parser.add_argument("--apply", action="store_true", help="Write the plan. Without it nothing is written.")
    args = parser.parse_args()

    top = subprocess.run(["git", "rev-parse", "--show-toplevel"], capture_output=True, text=True)
    if top.returncode != 0:
        raise SystemExit("ERROR: run this inside the project's git repository.")
    root = Path(top.stdout.strip())
    os.chdir(root)
    record = json.loads(RECORD.read_text("utf-8")) if RECORD.exists() else {}
    source = args.source or record.get("source") or DEFAULT_SOURCE
    ref = args.ref or record.get("ref") or DEFAULT_REF

    if args.apply:
        dirty = git("status", "--porcelain", "--untracked-files=all").strip()
        if dirty:
            raise SystemExit("ERROR: commit or stash your changes first, so the upgrade is one reviewable diff:\n" + dirty)

    with tempfile.TemporaryDirectory() as work:
        template = Template(source, ref, Path(work))
        base = record.get("commit")
        if base and not template.has_commit(base):
            print(f"[Upgrade] The recorded template commit {base[:12]} is not in {source}; edited files cannot be merged.", file=sys.stderr)
            base = None
        if base == template.commit:
            print(f"[Upgrade] Already at template {template.commit[:12]} ({source} {ref}).")
        actions = plan(template, root, base)

    print(f"[Upgrade] Template {source} {ref} -> {template.commit[:12]}" + (f" (last upgrade {base[:12]})" if base else " (no earlier upgrade recorded)"))
    if not actions:
        print("[Upgrade] Nothing to change.")
    labels = {"add": "ADD", "update": "UPDATE", "merge": "MERGE", "delete": "DELETE", "keep": "KEEP", "conflict": "CONFLICT"}
    for a in actions:
        why = f"  ({a['why']})" if a.get("why") else ""
        print(f"  {labels[a['action']]:<8} {a['path']}{why}")
    if args.diff:
        for a in actions:
            if a["action"] in ("add", "update", "merge", "delete"):
                local = (root / a["path"]).read_bytes() if (root / a["path"]).is_file() else None
                sys.stdout.write(show_diff(a["path"], local, a.get("data") if a["action"] != "delete" else None))

    conflicts = [a for a in actions if a["action"] == "conflict"]
    if not args.apply:
        print("[Upgrade] Plan only; nothing was written. Re-run with --apply to write it." if actions else "")
        sys.exit(0)

    for a in actions:
        target = root / a["path"]
        if a["action"] in ("add", "update", "merge"):
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(a["data"])
            if a["path"].endswith((".sh", ".py")) and a["action"] == "add":
                target.chmod(target.stat().st_mode | 0o111)
        elif a["action"] == "delete":
            target.unlink()
        elif a["action"] == "conflict":
            Path(f"{target}.upgrade-new").write_bytes(a["data"])
    RECORD.parent.mkdir(parents=True, exist_ok=True)
    RECORD.write_text(json.dumps({"source": source, "ref": ref, "commit": template.commit}, indent=2) + "\n", encoding="utf-8")
    print(f"[Upgrade] Wrote {sum(a['action'] in ('add', 'update', 'merge', 'delete') for a in actions)} changes and {RECORD}.")
    if conflicts:
        print(f"[Upgrade] {len(conflicts)} conflict(s): your file is unchanged and the template's version is next to it as "
              "<file>.upgrade-new. Merge by hand, delete the .upgrade-new files, then commit.", file=sys.stderr)
        sys.exit(9)
    print("[Upgrade] Review with `git diff`, run the gate tests, then commit.")


if __name__ == "__main__":
    main()
