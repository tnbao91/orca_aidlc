import argparse
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

sys.dont_write_bytecode = True
HERE = Path(__file__).resolve().parent
PRESET = HERE.parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(PRESET.parent.parent / "scripts"))

import unity_checks as uc  # noqa: E402
import unity_runner as ur  # noqa: E402

PACKAGE_NAME = "com.aidlc.gate"
PLATFORMS = ("android", "ios")
TEST_PLATFORMS = ("EDITMODE", "PLAYMODE")
BUILDS = ("none", "android", "ios")
ASSETS = ("none", "resources", "addressables")


def tag(text, key):
    m = re.search(rf"^\s*{key}:\s*(.+?)\s*$", text, re.MULTILINE | re.IGNORECASE)
    return m.group(1).strip() if m else ""


def parse_spec(text):
    return {
        "preset": tag(text, "PRESET").lower(),
        "platforms": [p.strip().lower() for p in tag(text, "PLATFORMS").split(",") if p.strip()],
        "tests": [t.strip().upper() for t in (tag(text, "TESTS") or "EDITMODE").split(",") if t.strip()],
        "build": (tag(text, "BUILD") or "none").lower(),
        "assets": (tag(text, "ASSETS") or "none").lower(),
        "complexity": tag(text, "COMPLEXITY").upper(),
    }


def validate_spec(spec):
    errs = []
    if spec["preset"] != "unity-mobile":
        errs.append(f"PRESET is '{spec['preset']}', expected 'unity-mobile'")
    if not spec["platforms"] or any(p not in PLATFORMS for p in spec["platforms"]):
        errs.append(f"PLATFORMS must list some of {', '.join(PLATFORMS)}")
    if "EDITMODE" not in spec["tests"] or any(t not in TEST_PLATFORMS for t in spec["tests"]):
        errs.append("TESTS must be EDITMODE or EDITMODE,PLAYMODE")
    if spec["build"] not in BUILDS:
        errs.append(f"BUILD must be one of {', '.join(BUILDS)}")
    elif spec["build"] != "none" and spec["build"] not in spec["platforms"]:
        errs.append(f"BUILD: {spec['build']} is not in PLATFORMS")
    if spec["assets"] not in ASSETS:
        errs.append(f"ASSETS must be one of {', '.join(ASSETS)}")
    return errs


def allowed_files(text):
    out = set()
    on = False
    for line in text.splitlines():
        if re.match(r"^#+\s*Allowed Files|\*\*Allowed Files\*\*", line, re.IGNORECASE):
            on = True
            continue
        if on:
            if line.startswith("#"):
                break
            out.update(re.findall(r"`([^`]+)`", line))
    return out


def tree_hash(root: Path):
    h = hashlib.sha256()
    for p in sorted(x for x in root.rglob("*") if x.is_file() and x.suffix != ".meta"):
        h.update(p.relative_to(root).as_posix().encode())
        h.update(p.read_bytes())
    return h.hexdigest()


def package_findings(project: Path):
    installed = project / "Packages" / PACKAGE_NAME
    source = PRESET / "package" / PACKAGE_NAME
    if not installed.exists():
        return [uc.finding("FAIL", "SETUP", f"Packages/{PACKAGE_NAME} is missing; run: python3 .agents/presets/unity-mobile/tools/gate.py --install --project <unity project>, then commit it")]
    if tree_hash(installed) != tree_hash(source):
        return [uc.finding("FAIL", "SETUP", f"Packages/{PACKAGE_NAME} differs from the preset's copy; run --install again and commit it")]
    return []


def install(project: Path):
    if not (project / "ProjectSettings" / "ProjectVersion.txt").exists():
        raise SystemExit(f"'{project}' is not a Unity project (no ProjectSettings/ProjectVersion.txt)")
    dest = project / "Packages" / PACKAGE_NAME
    if dest.exists():
        shutil.rmtree(dest)
    shutil.copytree(PRESET / "package" / PACKAGE_NAME, dest)
    print(f"Installed {dest}. Commit it; the gate checks that it matches the preset.")


def resolve(args):
    start = Path(args.project or ".").resolve()
    repo_root = Path(subprocess.check_output(["git", "rev-parse", "--show-toplevel"], text=True, cwd=start).strip()).resolve()
    if args.handoff:
        from aidlc_state import load_state

        handoff = Path(args.handoff).resolve()
        state = load_state(handoff)
        text = state["spec"] if state else handoff.read_text("utf-8")
        base = state["base_sha"] if state else (args.base or "HEAD")
        if not state:
            from aidlc_state import has_worker_output

            if has_worker_output(text):
                raise ValueError(f"{handoff.name} already has worker output but dispatch has no frozen spec for it; tags cannot be trusted")
            print(f"NOTE: no dispatcher state for {handoff.name}; using the live handoff and base {base}")
        work = handoff.parent / handoff.stem.replace("handoff_", "evidence_", 1) / "unity"
    else:
        text = "\n".join(
            [
                "PRESET: unity-mobile",
                f"PLATFORMS: {args.platforms}",
                f"TESTS: {args.tests}",
                f"BUILD: {args.build}",
                f"ASSETS: {args.assets}",
            ]
        )
        base = args.base or "HEAD"
        work = Path(args.work or tempfile.mkdtemp(prefix="unity-gate-"))
    project = start if args.project else repo_root
    project_rel = project.relative_to(repo_root).as_posix()
    if project_rel == ".":
        project_rel = ""
    return repo_root, project, project_rel, text, base, work


def settings_snapshot(project: Path):
    files = list((project / "ProjectSettings").rglob("*")) + [project / "Packages" / "manifest.json", project / "Packages" / "packages-lock.json"]
    return {p: hashlib.sha256(p.read_bytes()).hexdigest() for p in files if p.is_file()}


def rewritten_by_unity(before, project: Path):
    after = settings_snapshot(project)
    changed = [p for p in set(before) | set(after) if before.get(p) != after.get(p)]
    return [
        uc.finding("FAIL", "U2", f"Unity rewrote {p.relative_to(project).as_posix()} while the gate ran; open the project once on the base branch, commit what Unity changes, then run the gate again")
        for p in sorted(changed)
    ]


def builtin_package_dirs(editor: Path):
    return [
        editor.parents[1] / "Resources" / "PackageManager" / "BuiltInPackages",
        editor.parent / "Data" / "Resources" / "PackageManager" / "BuiltInPackages",
    ]


UWT_SCRIPT = "skills/unity-worktree-cow/scripts/unity-worktree-cow.sh"
UWT_TIMEOUT_S = 600


def find_uwt(repo_root: Path):
    """Command for Unity's unity-worktree-cow (uwt), or None.

    UWT may name the script (or "off" to skip it). Otherwise the skill folder
    in this worktree or the main checkout, then `uwt` on PATH.
    """
    env = os.environ.get("UWT", "").strip()
    if env.lower() in ("off", "0", "false", "no"):
        return None
    if env:
        return ["bash", env] if env.endswith(".sh") else [env]
    roots = [repo_root]
    common = subprocess.run(["git", "rev-parse", "--path-format=absolute", "--git-common-dir"], cwd=repo_root, capture_output=True, text=True)
    if common.returncode == 0 and common.stdout.strip():
        main_root = Path(common.stdout.strip()).parent
        if main_root != repo_root:
            roots.append(main_root)
    for root in roots:
        for folder in (".agents", ".claude", ".github"):
            script = root / folder / UWT_SCRIPT
            if script.is_file():
                return ["bash", str(script)]
    found = shutil.which("uwt")
    return [found] if found else None


def library_missing(project: Path) -> bool:
    lib = project / "Library"
    return not lib.is_dir() or not any(lib.iterdir())


def hydrate_library(repo_root: Path, project: Path, work: Path) -> None:
    """Give an empty Library/ a copy-on-write clone of the uwt golden.

    Best effort: any problem leaves the gate to a normal (slow) import.
    """
    if not library_missing(project):
        return
    cmd = find_uwt(repo_root)
    if not cmd:
        print("NOTE: Library/ is empty and uwt is not installed; Unity will import the whole project (see the preset README).")
        return
    log = work / "uwt-hydrate.log"
    try:
        res = subprocess.run([*cmd, "hydrate", str(repo_root), "--json"], cwd=repo_root, capture_output=True, text=True, timeout=UWT_TIMEOUT_S)
    except (OSError, subprocess.TimeoutExpired) as e:
        log.write_text(str(e))
        print(f"NOTE: uwt hydrate did not run ({e.__class__.__name__}); Unity will import the whole project.")
        return
    log.write_text(f"$ {' '.join(cmd)} hydrate {repo_root} --json\nexit {res.returncode}\n--- stdout\n{res.stdout}\n--- stderr\n{res.stderr}")
    try:
        record = json.loads(res.stdout.strip().splitlines()[-1]) if res.stdout.strip() else {}
    except json.JSONDecodeError:
        record = {}
    if res.returncode == 0 and record.get("status") == "ok":
        value = record.get("value") or {}
        extra = f", foreign build state: {value['foreign_build_state']}" if value.get("foreign_build_state") else ""
        print(f"NOTE: uwt hydrate gave Library/ a clone of the golden ({value.get('action', 'done')}{extra}).")
        return
    reason = record.get("reason") or f"exit {res.returncode}"
    print(f"NOTE: uwt hydrate failed ({reason}); Unity will import the whole project. Log: {log}")


def run_gate(repo_root, project, project_rel, text, base, work, timeout):
    spec = parse_spec(text)
    errs = validate_spec(spec)
    if errs:
        return [uc.finding("FAIL", "SPEC", e) for e in errs]
    work.mkdir(parents=True, exist_ok=True)
    listed = allowed_files(text)
    prefix = project_rel + "/" if project_rel else ""
    findings = []
    version_findings, version = uc.check_version(project)
    findings += version_findings
    findings += uc.gitignore_findings(repo_root, project_rel)
    findings += uc.lockfile_findings(project)
    changes = [(s, f) for s, f in uc.changed_files(repo_root, base) if not f.startswith(".agents/")]
    findings += uc.meta_findings(repo_root, project_rel, base, changes)
    findings += uc.serialization_findings(project)
    findings += uc.settings_findings(project, spec["platforms"])
    findings += uc.urp_findings(project)
    findings += uc.manifest_findings(repo_root, project_rel, base, f"{prefix}Packages/manifest.json" in listed)
    findings += uc.code_findings(repo_root, project_rel, base, changes, spec)
    findings += uc.asset_findings(repo_root, project_rel, changes)
    findings += package_findings(project)
    editor = ur.find_editor(version) if version else None
    if not editor:
        where = ", ".join(str(c) for c in ur.editor_candidates(version or "?"))
        findings.append(uc.finding("FAIL", "U1", f"Unity {version} is not installed at {where}; install it with Unity Hub or set UNITY_EDITOR"))
        return findings
    if any(f["level"] == "FAIL" and f["rule"] in ("U15", "SETUP") for f in findings):
        return findings
    added_by_file = {}
    for s, f in changes:
        if s != "D" and f.endswith(".cs") and f.startswith(prefix):
            added_by_file[f[len(prefix):]] = {n for n, _ in uc.added_lines(repo_root, base, f)}
    hydrate_library(repo_root, project, work)
    before = settings_snapshot(project)
    try:
        findings += unity_steps(editor, project, project_rel, repo_root, work, timeout, spec, changes, added_by_file)
    finally:
        findings += rewritten_by_unity(before, project)
    return findings


def unity_steps(editor, project, project_rel, repo_root, work, timeout, spec, changes, added_by_file):
    findings = []
    compile_findings = ur.compile_step(editor, project, work, timeout, added_by_file)
    findings += compile_findings
    if any(f["level"] == "FAIL" for f in compile_findings):
        return findings
    meta_roots = [project / "Assets", project / "Packages", project / "Library" / "PackageCache", *builtin_package_dirs(editor)]
    findings += uc.reference_findings(repo_root, project_rel, changes, meta_roots)
    for tp in spec["tests"]:
        findings += ur.tests_step(editor, project, work, timeout, "EditMode" if tp == "EDITMODE" else "PlayMode")
    findings += ur.scan_step(editor, project, work, timeout)
    if spec["build"] != "none":
        findings += ur.build_step(editor, project, work, timeout * 3, spec["build"])
    return findings


def selftest_main(args):
    import selftest

    version = args.unity_version or (uc.read_project_version(Path(args.project)) if args.project else None)
    if not version:
        print("SELFTEST FAILED: pass --unity-version <version> or --project <unity project>", file=sys.stderr)
        sys.exit(1)
    editor = ur.find_editor(version)
    if not editor:
        print(f"SELFTEST FAILED: Unity {version} not found at {', '.join(str(c) for c in ur.editor_candidates(version))}; set UNITY_EDITOR", file=sys.stderr)
        sys.exit(1)
    print(f"Self-test with {editor}")
    ok, root = selftest.run(editor, PRESET / "package" / PACKAGE_NAME, args.timeout_minutes * 60, args.keep)
    if not ok:
        print(f"SELFTEST FAILED. Project and logs kept in {root}", file=sys.stderr)
        sys.exit(1)
    print("SELFTEST PASSED")


def print_findings(findings):
    order = {"FAIL": 0, "WARN": 1, "INFO": 2}
    for f in sorted(findings, key=lambda x: (order[x["level"]], x["rule"])):
        print(f"{f['level']:<4} {f['rule']:<5} {f['msg']}")


def main():
    p = argparse.ArgumentParser(description="Unity mobile preset gate (docs/presets/unity-mobile/STANDARD.md)")
    p.add_argument("--handoff", help="ticket handoff; the frozen spec decides PLATFORMS, TESTS, BUILD and ASSETS")
    p.add_argument("--project", help="Unity project folder (default: the repository root)")
    p.add_argument("--base", help="base commit when there is no dispatcher state (default HEAD)")
    p.add_argument("--platforms", default="android,ios")
    p.add_argument("--tests", default="EDITMODE")
    p.add_argument("--build", default="none")
    p.add_argument("--assets", default="none")
    p.add_argument("--work", help="folder for logs and results (default: the ticket's evidence folder)")
    p.add_argument("--timeout-minutes", type=int, default=30)
    p.add_argument("--install", action="store_true", help=f"copy Packages/{PACKAGE_NAME} into the project and exit")
    p.add_argument("--selftest", action="store_true", help="check this machine's Unity against the preset in a throwaway project")
    p.add_argument("--unity-version", help="Unity version for --selftest (default: the --project's version)")
    p.add_argument("--keep", action="store_true", help="keep the --selftest project")
    args = p.parse_args()
    if args.install:
        install(Path(args.project or "."))
        return
    if args.selftest:
        selftest_main(args)
        return
    overridden = [k for k in ("platforms", "tests", "build", "assets", "work") if getattr(args, k) != p.get_default(k)]
    if args.handoff and overridden:
        print(f"UNITY GATE FAILED:\n  - --{', --'.join(overridden)} cannot be used with --handoff; the frozen spec decides", file=sys.stderr)
        sys.exit(1)
    try:
        repo_root, project, project_rel, text, base, work = resolve(args)
    except (subprocess.CalledProcessError, FileNotFoundError, ValueError) as err:
        print(f"UNITY GATE FAILED:\n  - {err}", file=sys.stderr)
        sys.exit(1)
    findings = run_gate(repo_root, project, project_rel, text, base, work, args.timeout_minutes * 60)
    print_findings(findings)
    work.mkdir(parents=True, exist_ok=True)
    (work / "gate-report.json").write_text(json.dumps(findings, indent=2) + "\n", encoding="utf-8")
    fails = sum(1 for f in findings if f["level"] == "FAIL")
    warns = sum(1 for f in findings if f["level"] == "WARN")
    if fails:
        print(f"UNITY GATE FAILED ({fails} failures, {warns} warnings). Logs: {work}", file=sys.stderr)
        sys.exit(1)
    print(f"UNITY GATE PASSED ({warns} warnings). Logs: {work}")


if __name__ == "__main__":
    main()
