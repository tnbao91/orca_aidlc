import json
import re
import subprocess
from pathlib import Path

VERSION_RE = re.compile(r"^(\d+)\.(\d+)\.(\d+)([abfp])(\d+)")
STAGE_RANK = {"a": 0, "b": 1, "f": 2, "p": 3}
GITIGNORE_PROBES = ["Library/x", "Temp/x", "Obj/x", "Logs/x", "UserSettings/x", "Build/x", "Builds/x", "Game.csproj", "Game.sln"]
GENERATED = re.compile(r"(^|/)(Library|Temp|Obj|obj|Logs|UserSettings|Build|Builds|\.vs|\.idea)/|\.(csproj|sln)$", re.IGNORECASE)
BINARY_EXT = {
    ".png", ".jpg", ".jpeg", ".psd", ".tga", ".tif", ".tiff", ".exr", ".hdr", ".gif", ".bmp", ".webp",
    ".fbx", ".obj", ".blend", ".dae", ".max", ".ma", ".mb",
    ".wav", ".mp3", ".ogg", ".aif", ".aiff", ".m4a", ".flac",
    ".ttf", ".otf", ".mp4", ".mov", ".webm", ".dll", ".so", ".a", ".aar", ".jar", ".bundle", ".framework",
}
YAML_ASSET_EXT = {".unity", ".prefab", ".mat", ".anim", ".controller", ".overrideController", ".asset", ".playable", ".mask", ".physicMaterial", ".spriteatlas"}
THIRD_PARTY = ("Assets/Plugins/", "Assets/ThirdParty/", "Assets/TextMesh Pro/", "Assets/Samples/")
GUID_RE = re.compile(r"^guid:\s*([0-9a-f]{32})\s*$", re.MULTILINE)
VERSION_FLOORS = {(2022, 3): (56, "f", 1), (6000, 0): (38, "f", 1)}
ARM64_BIT = 2
IL2CPP = 1
MIN_IOS = (15, 0)
MIN_TARGET_API = 36


def finding(level, rule, msg):
    return {"level": level, "rule": rule, "msg": msg}


def git(*args, cwd=None):
    return subprocess.run(["git", *args], cwd=cwd, capture_output=True, text=True)


def parse_version(text):
    m = VERSION_RE.match(text.strip())
    if not m:
        return None
    major, minor, patch, stage, build = m.groups()
    return int(major), int(minor), int(patch), stage, int(build)


def read_project_version(project: Path):
    f = project / "ProjectSettings" / "ProjectVersion.txt"
    if not f.exists():
        return None
    m = re.search(r"^m_EditorVersion:\s*(\S+)", f.read_text("utf-8", errors="ignore"), re.MULTILINE)
    return m.group(1) if m else None


def check_version(project: Path):
    out = []
    raw = read_project_version(project)
    if not raw:
        return [finding("FAIL", "U1", "ProjectSettings/ProjectVersion.txt has no m_EditorVersion")], None
    v = parse_version(raw)
    if not v:
        return [finding("FAIL", "U1", f"cannot read Unity version '{raw}'")], raw
    major, minor, patch, stage, build = v
    floor = VERSION_FLOORS.get((major, minor))
    if major < 2022 or (major == 2022 and minor < 3) or (2022 < major < 6000):
        out.append(finding("FAIL", "U1", f"Unity {raw} has no 16 KB page size support; use 2022.3.56f1, 6000.0.38f1 or later"))
    elif floor and (patch, STAGE_RANK[stage], build) < (floor[0], STAGE_RANK[floor[1]], floor[2]):
        out.append(finding("FAIL", "U1", f"Unity {raw} is below {major}.{minor}.{floor[0]}{floor[1]}{floor[2]}, the first version with 16 KB page size support"))
    if stage in ("a", "b"):
        out.append(finding("WARN", "U1", f"Unity {raw} is a pre-release ({'alpha' if stage == 'a' else 'beta'}) Editor; do not ship a store build with it"))
    return out, raw


def gitignore_findings(repo_root: Path, project_rel: str):
    out = []
    prefix = "" if project_rel in ("", ".") else project_rel.rstrip("/") + "/"
    for probe in GITIGNORE_PROBES:
        path = prefix + probe
        if git("-c", "core.excludesFile=/dev/null", "check-ignore", "-q", "--no-index", path, cwd=repo_root).returncode != 0:
            out.append(finding("FAIL", "U2", f".gitignore does not ignore {path.rsplit('/x', 1)[0] if path.endswith('/x') else path}"))
    for f in git("-c", "core.quotePath=false", "ls-files", cwd=repo_root).stdout.splitlines():
        if f.startswith(prefix) and GENERATED.search(f[len(prefix):]):
            out.append(finding("FAIL", "U2", f"generated file is tracked: {f}"))
            break
    return out


def changed_files(repo_root: Path, base: str):
    diff = git("-c", "core.quotePath=false", "diff", "--name-status", "-M", base, cwd=repo_root).stdout.splitlines()
    untracked = git("-c", "core.quotePath=false", "-c", "core.excludesFile=/dev/null", "ls-files", "--others", "--exclude-standard", cwd=repo_root).stdout.splitlines()
    changes = []
    for line in diff:
        parts = line.split("\t")
        status = parts[0][0]
        if status == "R":
            changes.append(("D", parts[1]))
            changes.append(("A", parts[2]))
        else:
            changes.append((status, parts[-1]))
    changes += [("A", f) for f in untracked]
    return changes


def added_lines(repo_root: Path, base: str, f: str):
    p = repo_root / f
    tracked = git("ls-files", "--error-unmatch", f, cwd=repo_root).returncode == 0
    if not tracked:
        return [(i + 1, ln) for i, ln in enumerate(p.read_text("utf-8", errors="ignore").splitlines())] if p.exists() else []
    out = []
    cur = 0
    for line in git("diff", "-U0", base, "--", f, cwd=repo_root).stdout.splitlines():
        if line.startswith("@@"):
            m = re.search(r"\+(\d+)", line)
            cur = int(m.group(1)) if m else 0
        elif line.startswith("+") and not line.startswith("+++"):
            out.append((cur, line[1:]))
            cur += 1
    return out


def meta_findings(repo_root: Path, project_rel: str, base: str, changes):
    out = []
    prefix = "" if project_rel in ("", ".") else project_rel.rstrip("/") + "/"
    assets_dir = repo_root / prefix / "Assets"
    if not assets_dir.exists():
        return [finding("FAIL", "U3", f"no Assets folder at {prefix}Assets")]
    guids = {}
    for meta in assets_dir.rglob("*.meta"):
        asset = meta.with_suffix("")
        rel = meta.relative_to(repo_root).as_posix()
        if not asset.exists():
            out.append(finding("FAIL", "U3", f"orphan .meta without its asset: {rel}"))
        m = GUID_RE.search(meta.read_text("utf-8", errors="ignore"))
        if not m:
            out.append(finding("FAIL", "U3", f"{rel} has no guid"))
            continue
        if m.group(1) in guids:
            out.append(finding("FAIL", "U3", f"duplicate guid {m.group(1)} in {rel} and {guids[m.group(1)]}"))
        guids[m.group(1)] = rel
    for path in assets_dir.rglob("*"):
        if path.suffix == ".meta" or path.name.startswith(".") or path.name.endswith("~"):
            continue
        if any(part.startswith(".") or part.endswith("~") for part in path.relative_to(assets_dir).parts):
            continue
        if not Path(str(path) + ".meta").exists():
            out.append(finding("FAIL", "U3", f"missing .meta for {path.relative_to(repo_root).as_posix()}"))
    for status, f in changes:
        if not f.startswith(prefix + "Assets/") or not f.endswith(".meta") or status != "M":
            continue
        old = git("show", f"{base}:{f}", cwd=repo_root).stdout
        new = (repo_root / f).read_text("utf-8", errors="ignore")
        a, b = GUID_RE.search(old), GUID_RE.search(new)
        if a and b and a.group(1) != b.group(1):
            out.append(finding("FAIL", "U3", f"guid changed in {f}; references to this asset break"))
    return out


def yaml_value(text, key):
    m = re.search(rf"^\s*{re.escape(key)}:\s*(.*?)\s*$", text, re.MULTILINE)
    return m.group(1) if m else None


def yaml_nested(text, key, sub):
    m = re.search(rf"^(\s*){re.escape(key)}:\s*\n((?:\1\s+.*\n?)*)", text, re.MULTILINE)
    if not m:
        return None
    n = re.search(rf"^\s*{re.escape(sub)}:\s*(.*?)\s*$", m.group(2), re.MULTILINE)
    return n.group(1) if n else None


def serialization_findings(project: Path):
    out = []
    es = project / "ProjectSettings" / "EditorSettings.asset"
    text = es.read_text("utf-8", errors="ignore") if es.exists() else ""
    if yaml_value(text, "m_SerializationMode") != "2":
        out.append(finding("FAIL", "U4", "Asset Serialization must be Force Text (EditorSettings m_SerializationMode: 2)"))
    vcs = project / "ProjectSettings" / "VersionControlSettings.asset"
    mode = yaml_value(vcs.read_text("utf-8", errors="ignore"), "m_Mode") if vcs.exists() else yaml_value(text, "m_ExternalVersionControlSupport")
    if mode is not None and mode.strip() != "Visible Meta Files":
        out.append(finding("FAIL", "U4", f"Version Control mode must be Visible Meta Files (is '{mode}')"))
    return out


def settings_findings(project: Path, platforms):
    out = []
    ps = project / "ProjectSettings" / "ProjectSettings.asset"
    if not ps.exists():
        return [finding("FAIL", "U10", "ProjectSettings/ProjectSettings.asset is missing")]
    text = ps.read_text("utf-8", errors="ignore")

    def need(rule, value, what):
        if value is None:
            out.append(finding("FAIL", rule, f"cannot read {what} from ProjectSettings.asset"))
            return False
        return True

    def need_int(rule, value, what):
        if value is None or not str(value).strip():
            out.append(finding("FAIL", rule, f"cannot read {what} from ProjectSettings.asset"))
            return None
        try:
            return int(str(value).strip())
        except ValueError:
            out.append(finding("FAIL", rule, f"cannot read integer {what} ('{value}') from ProjectSettings.asset"))
            return None

    if "android" in platforms:
        backend = yaml_nested(text, "scriptingBackend", "Android")
        if need("U10", backend, "the Android scripting backend") and backend != str(IL2CPP):
            out.append(finding("FAIL", "U10", "Android scripting backend must be IL2CPP"))
        arch = need_int("U10", yaml_value(text, "AndroidTargetArchitectures"), "AndroidTargetArchitectures")
        if arch is not None and not (arch & ARM64_BIT):
            out.append(finding("FAIL", "U10", "Android target architectures must include ARM64"))
        target = need_int("U10", yaml_value(text, "AndroidTargetSdkVersion"), "AndroidTargetSdkVersion")
        if target is not None:
            if target == 0:
                out.append(finding("FAIL", "U10", f"Android target API is 'highest installed'; set it explicitly to {MIN_TARGET_API} or higher"))
            elif target < MIN_TARGET_API:
                out.append(finding("FAIL", "U10", f"Android target API {target} is below {MIN_TARGET_API} (Google Play)"))
        minimum = need_int("U10", yaml_value(text, "AndroidMinSdkVersion"), "AndroidMinSdkVersion")
        if minimum is not None and minimum <= 0:
            out.append(finding("FAIL", "U10", "Android minimum API must be set explicitly"))
        strip = yaml_nested(text, "managedStrippingLevel", "Android")
        if strip is not None and strip not in ("2", "3"):
            out.append(finding("WARN", "U10", "Android managed stripping is below Medium"))
    if "ios" in platforms:
        ios = yaml_value(text, "iOSTargetOSVersionString")
        if need("U11", ios, "iOSTargetOSVersionString"):
            parts = tuple(int(x) for x in re.findall(r"\d+", ios)[:2]) + (0,)
            if parts[:2] < MIN_IOS:
                out.append(finding("FAIL", "U11", f"minimum iOS version {ios} is below {MIN_IOS[0]}.{MIN_IOS[1]}"))
        backend = yaml_nested(text, "scriptingBackend", "iPhone")
        if backend is not None and backend != str(IL2CPP):
            out.append(finding("FAIL", "U11", "iOS scripting backend must be IL2CPP"))
    return out


def urp_findings(project: Path):
    out = []
    manifest = project / "Packages" / "manifest.json"
    deps = {}
    if manifest.exists():
        try:
            deps = json.loads(manifest.read_text("utf-8")).get("dependencies", {})
        except ValueError as err:
            return [finding("FAIL", "U13", f"Packages/manifest.json is not valid JSON: {err}")]
    if "com.unity.render-pipelines.universal" not in deps:
        out.append(finding("FAIL", "U16", "URP (com.unity.render-pipelines.universal) is not in Packages/manifest.json"))
    assigned = False
    for name, key in (("GraphicsSettings.asset", "m_CustomRenderPipeline"), ("QualitySettings.asset", "customRenderPipeline")):
        f = project / "ProjectSettings" / name
        text = f.read_text("utf-8", errors="ignore") if f.exists() else ""
        if any(v != "0" for v in re.findall(rf"{key}:\s*\{{fileID:\s*(-?\d+)", text)):
            assigned = True
    if not assigned:
        out.append(finding("FAIL", "U16", "no URP asset is assigned in Graphics or Quality Settings"))
    return out


def manifest_findings(repo_root: Path, project_rel: str, base: str, listed: bool):
    prefix = "" if project_rel in ("", ".") else project_rel.rstrip("/") + "/"
    f = f"{prefix}Packages/manifest.json"
    old = git("show", f"{base}:{f}", cwd=repo_root)
    new_path = repo_root / f
    if old.returncode != 0 or not new_path.exists():
        return []
    try:
        a = json.loads(old.stdout)
        b = json.loads(new_path.read_text("utf-8"))
    except ValueError as err:
        return [finding("FAIL", "U13", f"Packages/manifest.json is not valid JSON: {err}")]
    out = []
    old_regs = {r.get("url") for r in a.get("scopedRegistries", [])}
    for r in b.get("scopedRegistries", []):
        if r.get("url") not in old_regs:
            out.append(finding("WARN" if listed else "FAIL", "U13", f"new scoped registry {r.get('url')}"))
    for name, value in b.get("dependencies", {}).items():
        if a.get("dependencies", {}).get(name) == value:
            continue
        if re.match(r"^(git(\+\w+)?|https?|file|ssh):|\.git([?#].*)?$|^git@", str(value)):
            out.append(finding("WARN" if listed else "FAIL", "U13", f"dependency {name} comes from '{value}', not a registry"))
        elif name not in a.get("dependencies", {}):
            out.append(finding("WARN", "U13", f"new package {name}@{value}; check that any native code supports 16 KB pages"))
    return out


def asmdef_for(path: Path, assets_dir: Path):
    d = path.parent
    while True:
        defs = list(d.glob("*.asmdef")) + list(d.glob("*.asmref"))
        if defs:
            return defs[0]
        if d == assets_dir or d == d.parent:
            return None
        d = d.parent


def is_editor_file(path: Path, assets_dir: Path):
    rel = path.relative_to(assets_dir).as_posix()
    if "/Editor/" in f"/{rel}":
        return True
    asm = asmdef_for(path, assets_dir)
    if asm and asm.suffix == ".asmdef":
        try:
            data = json.loads(asm.read_text("utf-8"))
        except ValueError:
            return False
        return data.get("includePlatforms") == ["Editor"]
    return False


def is_test_file(path: Path, assets_dir: Path):
    asm = asmdef_for(path, assets_dir)
    if asm and asm.suffix == ".asmdef":
        try:
            data = json.loads(asm.read_text("utf-8"))
        except ValueError:
            return False
        refs = " ".join(data.get("references", []) + data.get("optionalUnityReferences", []) + data.get("precompiledReferences", []))
        if "TestRunner" in refs or "nunit.framework.dll" in refs or "TestAssemblies" in refs:
            return True
    return "/Tests/" in f"/{path.relative_to(assets_dir).as_posix()}"


def _is_editor_only_cond(cond: str) -> bool:
    c = re.sub(r"//.*", "", cond).strip()
    if not c:
        return False
    # Every OR branch must positively require UNITY_EDITOR.
    branches = [b.strip() for b in c.split("||")]
    return all(
        bool(re.search(r"(?<![!\w])UNITY_EDITOR\b", b)) and not re.search(r"!\s*UNITY_EDITOR\b", b)
        for b in branches
    )


def _is_not_editor_cond(cond: str) -> bool:
    c = re.sub(r"//.*", "", cond).strip()
    return bool(re.fullmatch(r"!\s*\(?\s*UNITY_EDITOR\s*\)?", c))


def editor_usage_outside_guard(text):
    # Each stack frame is (currently_editor_only, negated_editor_if)
    depth = []
    bad = []
    for i, line in enumerate(text.splitlines(), 1):
        s = line.strip()
        m = re.match(r"#\s*(if|elif|else|endif)\b(.*)", s)
        if m:
            kind, cond = m.groups()
            if kind == "if":
                depth.append((_is_editor_only_cond(cond), _is_not_editor_cond(cond)))
            elif kind == "elif" and depth:
                depth[-1] = (_is_editor_only_cond(cond), False)
            elif kind == "else" and depth:
                depth[-1] = (depth[-1][1], False)
            elif kind == "endif" and depth:
                depth.pop()
            continue
        code = re.sub(r"//.*", "", s)
        if re.search(r"\busing\s+UnityEditor\b|\bUnityEditor\.", code) and not any(g for g, _ in depth):
            bad.append(i)
    return bad


def code_findings(repo_root: Path, project_rel: str, base: str, changes, spec):
    out = []
    prefix = "" if project_rel in ("", ".") else project_rel.rstrip("/") + "/"
    assets_dir = repo_root / prefix / "Assets"
    runtime_changed = []
    tests_changed = []
    literal_count = 0
    for status, f in changes:
        if status == "D" or not f.startswith(prefix + "Assets/") or not f.endswith(".cs"):
            continue
        path = repo_root / f
        rel_assets = f[len(prefix):]
        if rel_assets.startswith(THIRD_PARTY):
            continue
        if asmdef_for(path, assets_dir) is None:
            out.append(finding("FAIL", "U7", f"{f} is not inside an assembly definition"))
        editor = is_editor_file(path, assets_dir)
        test = is_test_file(path, assets_dir)
        if test:
            tests_changed.append(f)
        elif not editor:
            runtime_changed.append(f)
            for line_no in editor_usage_outside_guard(path.read_text("utf-8", errors="ignore")):
                out.append(finding("FAIL", "U7", f"{f}:{line_no} uses UnityEditor in a runtime assembly outside #if UNITY_EDITOR"))
            for line_no, content in added_lines(repo_root, base, f):
                stripped = re.sub(r'"(?:\\.|[^"\\])*"|//.*$', "", content)
                if re.search(r"^\s*(const|\[)", stripped):
                    continue
                nums = re.findall(r"(?<![\w.])(-?\d+(?:\.\d+)?f?)(?![\w.])", stripped)
                literal_count += sum(1 for n in nums if n.rstrip("f") not in ("0", "1", "-1", "0.0", "1.0"))
                if spec.get("assets", "none") != "resources" and re.search(r"\bResources\.Load(All|Async)?\b", stripped):
                    out.append(finding("FAIL", "U8", f"{f}:{line_no} uses Resources.Load; the ticket's ASSETS field does not allow it"))
    if runtime_changed and not tests_changed:
        level = "WARN" if spec.get("complexity", "").upper() == "LOW" else "FAIL"
        out.append(finding(level, "U6", f"runtime code changed ({', '.join(runtime_changed[:3])}) but no test file changed"))
    if literal_count > 10:
        out.append(finding("WARN", "U9", f"{literal_count} numeric literals added to runtime code; move tuning values to ScriptableObjects or data"))
    return out


def asset_findings(repo_root: Path, project_rel: str, changes):
    out = []
    prefix = "" if project_rel in ("", ".") else project_rel.rstrip("/") + "/"
    for status, f in changes:
        if status == "D" or not f.startswith(prefix):
            continue
        ext = Path(f).suffix
        if ext.lower() in BINARY_EXT:
            out.append(finding("FAIL", "U12", f"binary file changed: {f}; art and binaries stay with the user"))
        elif ext in YAML_ASSET_EXT:
            head = (repo_root / f).read_bytes()[:64] if (repo_root / f).exists() else b""
            if not head.startswith(b"%YAML"):
                out.append(finding("FAIL", "U12", f"{f} is not text YAML; it cannot be reviewed or merged"))
    return out


def lockfile_findings(project: Path):
    if (project / "Temp" / "UnityLockfile").exists():
        return [finding("FAIL", "U15", "Temp/UnityLockfile exists: an Editor has this project open. Close it, or delete Temp/UnityLockfile if no Editor is running")]
    return []


REF_RE = re.compile(r"\{fileID:\s*-?\d+,\s*guid:\s*([0-9a-f]{32}),\s*type:\s*\d+\}")


def known_guids(meta_roots):
    guids = set()
    for root in meta_roots:
        if not root or not Path(root).exists():
            continue
        for meta in Path(root).rglob("*.meta"):
            m = GUID_RE.search(meta.read_text("utf-8", errors="ignore"))
            if m:
                guids.add(m.group(1))
    return guids


def reference_findings(repo_root: Path, project_rel: str, changes, meta_roots):
    prefix = "" if project_rel in ("", ".") else project_rel.rstrip("/") + "/"
    targets = [f for s, f in changes if s != "D" and f.startswith(prefix) and Path(f).suffix in YAML_ASSET_EXT and (repo_root / f).exists()]
    if not targets:
        return []
    guids = known_guids(meta_roots)
    out = []
    for f in targets:
        text = (repo_root / f).read_text("utf-8", errors="ignore")
        for i, line in enumerate(text.splitlines(), 1):
            for g in REF_RE.findall(line):
                if g.startswith("0000000000000000") or g in guids:
                    continue
                what = "missing script" if "m_Script:" in line else "reference to a missing asset"
                out.append(finding("FAIL", "U12", f"{f}:{i} {what} (guid {g})"))
    return out
