import json
import os
import shutil
import struct
import subprocess
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path

sys.dont_write_bytecode = True
HERE = Path(__file__).resolve().parent
PRESET = HERE.parent
REPO = PRESET.parents[2]
sys.path.insert(0, str(PRESET / "tools"))

import elf16k  # noqa: E402
import unity_checks as uc  # noqa: E402

GITIGNORE = "/[Ll]ibrary/\n/[Tt]emp/\n/[Oo]bj/\n/[Bb]uild/\n/[Bb]uilds/\n/[Ll]ogs/\n/[Uu]ser[Ss]ettings/\n*.csproj\n*.sln\n.agents/handoff_*.md\n.agents/evidence_*/\n"
PROJECT_SETTINGS = """%YAML 1.1
--- !u!129 &1
PlayerSettings:
  productName: Game
  AndroidMinSdkVersion: 26
  AndroidTargetSdkVersion: 36
  AndroidTargetArchitectures: 2
  iOSTargetOSVersionString: 15.0
  scriptingBackend:
    Android: 1
    iPhone: 1
  managedStrippingLevel:
    Android: 2
"""
GUIDS = iter(f"{i:032x}" for i in range(1, 10_000))


def meta_for(path: Path, importer="MonoImporter"):
    Path(str(path) + ".meta").write_text(f"fileFormatVersion: 2\nguid: {next(GUIDS)}\n{importer}:\n  userData:\n")


def write(path: Path, text, meta=True, importer="MonoImporter"):
    path.parent.mkdir(parents=True, exist_ok=True)
    if isinstance(text, bytes):
        path.write_bytes(text)
    else:
        path.write_text(text)
    if meta:
        meta_for(path, importer)


def folder_metas(assets: Path):
    for d in sorted(p for p in assets.rglob("*") if p.is_dir()):
        if not Path(str(d) + ".meta").exists():
            meta_for(d, "DefaultImporter")


def git(cwd, *args):
    return subprocess.run(["git", *args], cwd=cwd, capture_output=True, text=True, check=True)


def elf(align):
    header = bytearray(64)
    header[0:4] = b"\x7fELF"
    header[4] = 2
    header[5] = 1
    struct.pack_into("<Q", header, 0x20, 64)
    struct.pack_into("<H", header, 0x36, 56)
    struct.pack_into("<H", header, 0x38, 2)
    ph = bytearray(112)
    struct.pack_into("<I", ph, 0, 1)
    struct.pack_into("<Q", ph, 0x30, 16384)
    struct.pack_into("<I", ph, 56, 1)
    struct.pack_into("<Q", ph, 56 + 0x30, align)
    return bytes(header + ph)


class UnityProject:
    def __init__(self):
        self.root = Path(tempfile.mkdtemp(prefix="unity-preset-test-"))
        r = self.root
        (r / ".agents").mkdir()
        shutil.copytree(REPO / ".agents" / "scripts", r / ".agents" / "scripts", ignore=shutil.ignore_patterns("__pycache__"))
        shutil.copytree(PRESET, r / ".agents" / "presets" / "unity-mobile", ignore=shutil.ignore_patterns("__pycache__", "test"))
        (r / ".gitignore").write_text(GITIGNORE)
        write(r / "ProjectSettings/ProjectVersion.txt", "m_EditorVersion: 7000.0.0a8\nm_EditorVersionWithRevision: 7000.0.0a8 (abc)\n", meta=False)
        write(r / "ProjectSettings/EditorSettings.asset", "EditorSettings:\n  m_SerializationMode: 2\n", meta=False)
        write(r / "ProjectSettings/VersionControlSettings.asset", "VersionControlSettings:\n  m_Mode: Visible Meta Files\n", meta=False)
        write(r / "ProjectSettings/ProjectSettings.asset", PROJECT_SETTINGS, meta=False)
        write(r / "ProjectSettings/GraphicsSettings.asset", "GraphicsSettings:\n  m_CustomRenderPipeline: {fileID: 11400000, guid: 4b83569d67af61e458304325a23e5dfd, type: 2}\n", meta=False)
        manifest = {"dependencies": {"com.unity.render-pipelines.universal": "17.0.3", "com.unity.test-framework": "1.4.5"}}
        write(r / "Packages/manifest.json", json.dumps(manifest, indent=2), meta=False)
        shutil.copytree(PRESET / "package" / "com.aidlc.gate", r / "Packages" / "com.aidlc.gate")
        write(r / "Assets/Game/Game.asmdef", json.dumps({"name": "Game"}), importer="AssemblyDefinitionImporter")
        write(r / "Assets/Game/Score.cs", "namespace Game\n{\n    public static class Score { public static int Add(int a, int b) { return a + b; } }\n}\n")
        tests = {"name": "Game.Tests", "references": ["Game", "UnityEngine.TestRunner", "UnityEditor.TestRunner"], "includePlatforms": ["Editor"], "precompiledReferences": ["nunit.framework.dll"]}
        write(r / "Assets/Tests/Game.Tests.asmdef", json.dumps(tests), importer="AssemblyDefinitionImporter")
        write(r / "Assets/Tests/ScoreTests.cs", "using NUnit.Framework;\nnamespace Game.Tests { public class ScoreTests { [Test] public void Adds() { Assert.AreEqual(5, Score.Add(2, 3)); } } }\n")
        write(r / "Assets/Level.prefab", "%YAML 1.1\n--- !u!1 &1\nGameObject:\n  m_Name: Level\n", importer="PrefabImporter")
        folder_metas(r / "Assets")
        git(r, "init", "-q")
        git(r, "-c", "user.email=t@t", "-c", "user.name=t", "add", "-A")
        git(r, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "base")
        self.base = git(r, "rev-parse", "HEAD").stdout.strip()

    def add_feature(self, test=True):
        write(self.root / "Assets/Game/Combo.cs", "namespace Game\n{\n    public static class Combo\n    {\n        public static int Next(int c) { return c + 1; }\n    }\n}\n")
        if test:
            write(self.root / "Assets/Tests/ComboTests.cs", "using NUnit.Framework;\nnamespace Game.Tests { public class ComboTests { [Test] public void Next() { Assert.AreEqual(2, Combo.Next(1)); } } }\n")

    env: dict = {}

    def handoff(self, extra="", allowed=("Assets/Game/Combo.cs", "Assets/Tests/ComboTests.cs")):
        h = self.root / ".agents" / "handoff_s_test_T01.md"
        listed = "\n".join(f"- `{a}`" for a in allowed)
        complexity = "" if "COMPLEXITY:" in extra else "COMPLEXITY: MEDIUM\n"
        h.write_text(f"PRESET: unity-mobile\nPLATFORMS: android,ios\nTESTS: EDITMODE\nBUILD: none\nASSETS: none\n{complexity}MAX_NET_LINES: ~200\n{extra}\n## Allowed Files\n{listed}\n")
        return h

    def gate(self, mode="", extra="", allowed=None, args=()):
        h = self.handoff(extra, allowed) if allowed is not None else self.handoff(extra)
        env = dict(os.environ, UNITY_EDITOR=str(HERE / "fake_unity.py"), FAKE_UNITY_MODE=mode, PYTHONDONTWRITEBYTECODE="1", UWT="off")
        env.update(self.env)
        res = subprocess.run(
            [sys.executable, str(self.root / ".agents/presets/unity-mobile/tools/gate.py"), "--handoff", str(h), "--base", self.base, *args],
            cwd=self.root, capture_output=True, text=True, env=env,
        )
        return res.returncode, res.stdout + res.stderr

    def slop(self, extra="", allowed=("Assets/Game/Combo.cs", "Assets/Tests/ComboTests.cs")):
        h = self.handoff(extra, allowed)
        res = subprocess.run([sys.executable, ".agents/scripts/check_slop.py", "--handoff", str(h), "--base", self.base], cwd=self.root, capture_output=True, text=True)
        return res.returncode, res.stdout + res.stderr

    def close(self):
        shutil.rmtree(self.root, ignore_errors=True)


class GateTest(unittest.TestCase):
    def setUp(self):
        self.p = UnityProject()
        self.r = self.p.root

    def tearDown(self):
        self.p.close()

    def assertFail(self, rc_out, *needles):
        rc, out = rc_out
        self.assertEqual(rc, 1, out)
        for n in needles:
            self.assertIn(n, out)

    def test_clean_ticket_passes(self):
        self.p.add_feature()
        rc, out = self.p.gate()
        self.assertEqual(rc, 0, out)
        self.assertIn("UNITY GATE PASSED", out)
        self.assertIn("WARN U1", out)
        self.assertIn("1/1 tests passed", out)

    def test_u1_version_below_16k_floor(self):
        self.p.add_feature()
        (self.r / "ProjectSettings/ProjectVersion.txt").write_text("m_EditorVersion: 6000.0.30f1\n")
        self.assertFail(self.p.gate(), "FAIL U1", "16 KB")

    def test_u1_editor_missing(self):
        self.p.add_feature()
        h = self.p.handoff()
        env = dict(os.environ, UNITY_EDITOR=str(self.r / "nope"))
        res = subprocess.run([sys.executable, str(self.r / ".agents/presets/unity-mobile/tools/gate.py"), "--handoff", str(h), "--base", self.p.base], cwd=self.r, capture_output=True, text=True, env=env)
        self.assertEqual(res.returncode, 1)
        self.assertIn("is not installed", res.stdout)

    def test_u2_gitignore_and_tracked_library(self):
        self.p.add_feature()
        (self.r / ".gitignore").write_text(".agents/handoff_*.md\n.agents/evidence_*/\n")
        self.assertFail(self.p.gate(), "does not ignore Library")
        write(self.r / "Library/junk.txt", "x", meta=False)
        git(self.r, "add", "-f", "Library/junk.txt")
        self.assertFail(self.p.gate(), "generated file is tracked: Library/junk.txt")

    def test_u2_unity_rewrites_settings(self):
        self.p.add_feature()
        self.assertFail(self.p.gate("rewrite_settings"), "Unity rewrote ProjectSettings/ProjectSettings.asset")

    def test_u3_meta_rules(self):
        self.p.add_feature()
        Path(str(self.r / "Assets/Game/Combo.cs") + ".meta").unlink()
        self.assertFail(self.p.gate(), "missing .meta for Assets/Game/Combo.cs")
        meta_for(self.r / "Assets/Game/Combo.cs")
        write(self.r / "Assets/Game/Gone.cs.meta", "fileFormatVersion: 2\nguid: ffffffffffffffffffffffffffffffff\n", meta=False)
        self.assertFail(self.p.gate(), "orphan .meta")
        (self.r / "Assets/Game/Gone.cs.meta").unlink()
        m = Path(str(self.r / "Assets/Game/Score.cs") + ".meta")
        m.write_text(m.read_text().replace(m.read_text().split("guid: ")[1][:32], "e" * 32))
        self.assertFail(self.p.gate(), "guid changed in Assets/Game/Score.cs.meta")

    def test_u3_duplicate_guid(self):
        self.p.add_feature()
        guid = (self.r / "Assets/Game/Score.cs.meta").read_text().split("guid: ")[1][:32]
        m = Path(str(self.r / "Assets/Game/Combo.cs") + ".meta")
        m.write_text(f"fileFormatVersion: 2\nguid: {guid}\n")
        self.assertFail(self.p.gate(), "duplicate guid")

    def test_u4_serialization(self):
        self.p.add_feature()
        (self.r / "ProjectSettings/EditorSettings.asset").write_text("EditorSettings:\n  m_SerializationMode: 1\n")
        self.assertFail(self.p.gate(), "Force Text")

    def test_u5_compile_error_and_new_warning(self):
        self.p.add_feature()
        self.assertFail(self.p.gate("compile_error"), "FAIL U5", "error CS1002")
        self.assertFail(self.p.gate("compile_warning_new"), "new warning CS0168")
        rc, out = self.p.gate("compile_warning_old")
        self.assertEqual(rc, 0, out)

    def test_u6_tests(self):
        self.p.add_feature(test=False)
        self.assertFail(self.p.gate(allowed=["Assets/Game/Combo.cs"]), "no test file changed")
        rc, out = self.p.gate(extra="COMPLEXITY: LOW", allowed=["Assets/Game/Combo.cs"])
        self.assertIn("WARN U6", out)
        self.p.add_feature()
        self.assertFail(self.p.gate("tests_fail"), "test failed: Game.Tests.ScoreTests.Broken")
        self.assertFail(self.p.gate("tests_skip"), "test not run")
        self.assertFail(self.p.gate("tests_none"), "no EditMode tests ran")
        self.assertFail(self.p.gate("tests_noxml"), "wrote no results")

    def test_u7_assembly_rules(self):
        self.p.add_feature()
        write(self.r / "Assets/Loose/Loose.cs", "public class Loose {}\n")
        folder_metas(self.r / "Assets")
        self.assertFail(self.p.gate(), "Assets/Loose/Loose.cs is not inside an assembly definition")
        shutil.rmtree(self.r / "Assets/Loose")
        Path(str(self.r / "Assets/Loose") + ".meta").unlink()
        (self.r / "Assets/Game/Combo.cs").write_text("using UnityEditor;\nnamespace Game { public static class Combo { public static int Next(int c) { return c + 1; } } }\n")
        self.assertFail(self.p.gate(), "uses UnityEditor in a runtime assembly")
        (self.r / "Assets/Game/Combo.cs").write_text("#if UNITY_EDITOR\nusing UnityEditor;\n#endif\nnamespace Game { public static class Combo { public static int Next(int c) { return c + 1; } } }\n")
        rc, out = self.p.gate()
        self.assertEqual(rc, 0, out)

    def test_u8_resources_load(self):
        self.p.add_feature()
        (self.r / "Assets/Game/Combo.cs").write_text("namespace Game { public static class Combo { public static object L() { return UnityEngine.Resources.Load(\"x\"); } } }\n")
        self.assertFail(self.p.gate(), "Resources.Load")

    def test_u9_literals_warn(self):
        self.p.add_feature()
        body = "\n".join(f"        int v{i} = {i * 7 + 3};" for i in range(12))
        (self.r / "Assets/Game/Combo.cs").write_text("namespace Game { public static class Combo { public static void T() {\n" + body + "\n} } }\n")
        rc, out = self.p.gate()
        self.assertIn("WARN U9", out)

    def test_u10_u11_settings(self):
        self.p.add_feature()
        ps = self.r / "ProjectSettings/ProjectSettings.asset"
        bad = PROJECT_SETTINGS.replace("AndroidTargetSdkVersion: 36", "AndroidTargetSdkVersion: 0").replace("Android: 1", "Android: 0", 1).replace("AndroidTargetArchitectures: 2", "AndroidTargetArchitectures: 1").replace("15.0", "13.0")
        ps.write_text(bad)
        rc, out = self.p.gate()
        self.assertEqual(rc, 1, out)
        for n in ("highest installed", "IL2CPP", "ARM64", "below 15.0"):
            self.assertIn(n, out)
        ps.write_text(PROJECT_SETTINGS.replace("AndroidTargetSdkVersion: 36", "AndroidTargetSdkVersion: 34"))
        self.assertFail(self.p.gate(), "below 36")

    def test_u10_android_build(self):
        self.p.add_feature()
        self.p.handoff()
        h = self.r / ".agents/handoff_s_test_T01.md"
        text = h.read_text().replace("BUILD: none", "BUILD: android")
        env = dict(os.environ, UNITY_EDITOR=str(HERE / "fake_unity.py"))
        for mode, expect_rc, needle in (("", 0, ".aab is"), ("build_4k", 1, "aligned to 4096"), ("build_fail", 1, "Gradle build failed")):
            h.write_text(text)
            env["FAKE_UNITY_MODE"] = mode
            res = subprocess.run([sys.executable, str(self.r / ".agents/presets/unity-mobile/tools/gate.py"), "--handoff", str(h), "--base", self.p.base], cwd=self.r, capture_output=True, text=True, env=env)
            self.assertEqual(res.returncode, expect_rc, res.stdout + res.stderr)
            self.assertIn(needle, res.stdout + res.stderr)

    def test_u12_assets(self):
        self.p.add_feature()
        write(self.r / "Assets/Art/hero.png", b"\x89PNG\r\n", importer="TextureImporter")
        folder_metas(self.r / "Assets")
        self.assertFail(self.p.gate(), "binary file changed: Assets/Art/hero.png")
        shutil.rmtree(self.r / "Assets/Art")
        Path(str(self.r / "Assets/Art") + ".meta").unlink()
        (self.r / "Assets/Level.prefab").write_text("%YAML 1.1\n--- !u!114 &3\nMonoBehaviour:\n  m_Script: {fileID: 11500000, guid: abcdefabcdefabcdefabcdefabcdefab, type: 3}\n")
        self.assertFail(self.p.gate(), "missing script (guid abcdefabcdefabcdefabcdefabcdefab)")
        (self.r / "Assets/Level.prefab").write_text("not yaml")
        self.assertFail(self.p.gate(), "is not text YAML")
        git(self.r, "checkout", "--", "Assets/Level.prefab")
        self.assertFail(self.p.gate("scan_problem"), "missing-script: Assets/Level.prefab Root/Enemy")

    def test_u13_git_dependency(self):
        self.p.add_feature()
        m = self.r / "Packages/manifest.json"
        data = json.loads(m.read_text())
        data["dependencies"]["com.example.sdk"] = "https://github.com/example/sdk.git"
        m.write_text(json.dumps(data))
        self.assertFail(self.p.gate(), "FAIL U13", "not a registry")

    def test_u15_lockfile_stops_before_unity(self):
        self.p.add_feature()
        write(self.r / "Temp/UnityLockfile", "", meta=False)
        rc, out = self.p.gate("compile_error")
        self.assertEqual(rc, 1, out)
        self.assertIn("UnityLockfile", out)
        self.assertNotIn("CS1002", out)

    def test_u16_urp(self):
        self.p.add_feature()
        (self.r / "ProjectSettings/GraphicsSettings.asset").write_text("GraphicsSettings:\n  m_CustomRenderPipeline: {fileID: 0}\n")
        self.assertFail(self.p.gate(), "no URP asset")

    def test_setup_package_missing_or_changed(self):
        self.p.add_feature()
        (self.r / "Packages/com.aidlc.gate/Editor/GateScan.cs").write_text("// changed\n")
        self.assertFail(self.p.gate(), "differs from the preset's copy")
        shutil.rmtree(self.r / "Packages/com.aidlc.gate")
        self.assertFail(self.p.gate(), "is missing; run")

    def test_spec_and_overrides(self):
        self.p.add_feature()
        self.assertFail(self.p.gate(args=["--build", "android"]), "cannot be used with --handoff")
        h = self.p.handoff()
        h.write_text(h.read_text().replace("PLATFORMS: android,ios", "PLATFORMS: switch"))
        env = dict(os.environ, UNITY_EDITOR=str(HERE / "fake_unity.py"))
        res = subprocess.run([sys.executable, str(self.r / ".agents/presets/unity-mobile/tools/gate.py"), "--handoff", str(h), "--base", self.p.base], cwd=self.r, capture_output=True, text=True, env=env)
        self.assertEqual(res.returncode, 1)
        self.assertIn("FAIL SPEC", res.stdout)


FAKE_UWT = """#!/usr/bin/env bash
# Fake uwt: records its arguments, then acts by FAKE_UWT_MODE.
echo "$@" >> "$FAKE_UWT_LOG"
case "$FAKE_UWT_MODE" in
  ok) mkdir -p Library && echo golden > Library/from-uwt
      echo '{"status":"ok","command":"hydrate","value":{"action":"hydrated","library":"uwt","foreign_build_state":""}}' ;;
  no_golden) echo '{"status":"error","exit":2,"reason":"no_golden","message":"run seed"}'; exit 2 ;;
esac
"""


class UwtTest(unittest.TestCase):
    def setUp(self):
        self.p = UnityProject()
        self.r = self.p.root
        self.p.add_feature()
        self.log = self.r.parent / (self.r.name + "-uwt.log")
        script = self.r.parent / (self.r.name + "-uwt.sh")
        script.write_text(FAKE_UWT)
        script.chmod(0o755)
        self.script = script

    def tearDown(self):
        self.p.close()
        for f in (self.log, self.script):
            f.unlink(missing_ok=True)

    def run_gate(self, mode):
        self.p.env = {"UWT": str(self.script), "FAKE_UWT_MODE": mode, "FAKE_UWT_LOG": str(self.log)}
        return self.p.gate()

    def calls(self):
        return self.log.read_text().splitlines() if self.log.exists() else []

    def test_hydrates_empty_library(self):
        shutil.rmtree(self.r / "Library", ignore_errors=True)
        rc, out = self.run_gate("ok")
        self.assertEqual(rc, 0, out)
        self.assertEqual(self.calls(), [f"hydrate {self.r.resolve()} --json"])
        self.assertTrue((self.r / "Library/from-uwt").exists())
        self.assertIn("uwt hydrate gave Library/", out)

    def test_failure_falls_back(self):
        shutil.rmtree(self.r / "Library", ignore_errors=True)
        rc, out = self.run_gate("no_golden")
        self.assertEqual(rc, 0, out)
        self.assertIn("uwt hydrate failed (no_golden)", out)
        self.assertIn("UNITY GATE PASSED", out)

    def test_existing_library_left_alone(self):
        write(self.r / "Library/ArtifactDB", "x", meta=False)
        rc, out = self.run_gate("ok")
        self.assertEqual(rc, 0, out)
        self.assertEqual(self.calls(), [])

    def test_not_installed(self):
        shutil.rmtree(self.r / "Library", ignore_errors=True)
        self.p.env = {"UWT": "off"}
        rc, out = self.p.gate()
        self.assertEqual(rc, 0, out)
        self.assertIn("uwt is not installed", out)


class TamperTest(unittest.TestCase):
    def test_tags_any_case_and_snapshot(self):
        sys.path.insert(0, str(REPO / ".agents" / "scripts"))
        import aidlc_state as a

        spec = "PRESET: unity-mobile\nTESTS: EDITMODE\n\n## Allowed Files\n- `x`\n"
        tags = a.spec_tags(spec)
        self.assertEqual(tags["PRESET"], "unity-mobile")
        self.assertEqual(a.handoff_tamper(spec + "\n## IMPLEMENTATION REPORT\nTests: 5 passed\nBuild: ok\n", spec, tags), [])
        hits = a.handoff_tamper(spec + "\n## IMPLEMENTATION REPORT\nbuild: android\nAssets: Resources\n", spec, tags)
        self.assertEqual(len(hits), 2, hits)
        self.assertTrue(a.handoff_tamper(spec, spec, dict(tags, TESTS="PLAYMODE")))

    def test_gate_refuses_worker_output_without_state(self):
        p = UnityProject()
        try:
            p.add_feature()
            h = p.handoff()
            h.write_text(h.read_text() + "\n## IMPLEMENTATION REPORT\nDone.\nASSETS: resources\n")
            env = dict(os.environ, UNITY_EDITOR=str(HERE / "fake_unity.py"))
            res = subprocess.run([sys.executable, str(p.root / ".agents/presets/unity-mobile/tools/gate.py"), "--handoff", str(h), "--base", p.base], cwd=p.root, capture_output=True, text=True, env=env)
            self.assertEqual(res.returncode, 1, res.stdout + res.stderr)
            self.assertIn("tags cannot be trusted", res.stderr)
            res = subprocess.run([sys.executable, ".agents/scripts/check_slop.py", "--handoff", str(h), "--base", p.base], cwd=p.root, capture_output=True, text=True)
            self.assertEqual(res.returncode, 1)
            self.assertIn("[NO STATE]", res.stderr)
        finally:
            p.close()


class SlopHookTest(unittest.TestCase):
    def setUp(self):
        self.p = UnityProject()
        self.r = self.p.root

    def tearDown(self):
        self.p.close()

    def test_clean_with_paired_meta(self):
        self.p.add_feature()
        rc, out = self.p.slop()
        self.assertEqual(rc, 0, out)

    def test_banned_patterns(self):
        self.p.add_feature()
        (self.r / "Assets/Game/Combo.cs").write_text("namespace Game { public class Combo { async void Go() { var g = UnityEngine.GameObject.Find(\"x\"); } } }\n")
        rc, out = self.p.slop()
        self.assertEqual(rc, 1)
        self.assertIn("async void", out)
        self.assertIn("lookup", out)
        (self.r / "Assets/Tests/ComboTests.cs").write_text("using NUnit.Framework;\nnamespace Game.Tests { public class ComboTests { [Test, Ignore(\"later\")] public void N() {} } }\n")
        rc, out = self.p.slop()
        self.assertIn("U6", out)

    def test_protected_project_settings(self):
        self.p.add_feature()
        (self.r / "ProjectSettings/ProjectSettings.asset").write_text(PROJECT_SETTINGS + "  x: 1\n")
        rc, out = self.p.slop()
        self.assertEqual(rc, 1)
        self.assertIn("[PROTECTED CONFIG]", out)
        self.assertIn("ProjectSettings/ProjectSettings.asset", out)


class ElfTest(unittest.TestCase):
    def test_alignment(self):
        self.assertEqual(elf16k.load_alignments(elf(16384)), [16384, 16384])
        self.assertEqual(elf16k.load_alignments(elf(4096)), [16384, 4096])
        d = Path(tempfile.mkdtemp())
        try:
            with zipfile.ZipFile(d / "a.aab", "w") as z:
                z.writestr("base/lib/arm64-v8a/libok.so", elf(16384))
                z.writestr("base/lib/x86_64/libbad.so", elf(4096))
                z.writestr("base/lib/armeabi-v7a/libold.so", b"\x7fELF\x01")
            checked, problems = elf16k.check_bundle(d / "a.aab")
            self.assertEqual(checked, 2)
            self.assertEqual(len(problems), 1)
            self.assertIn("libbad.so", problems[0])
        finally:
            shutil.rmtree(d)


class VersionTest(unittest.TestCase):
    def test_floors(self):
        d = Path(tempfile.mkdtemp())
        try:
            (d / "ProjectSettings").mkdir()
            for v, level in (("6000.0.38f1", None), ("6000.0.37f1", "FAIL"), ("2022.3.56f1", None), ("2022.3.40f1", "FAIL"), ("2021.3.50f1", "FAIL"), ("6000.3.2f1", None), ("7000.0.0a8", "WARN"), ("7000.0.1f1", None)):
                (d / "ProjectSettings/ProjectVersion.txt").write_text(f"m_EditorVersion: {v}\n")
                out, _ = uc.check_version(d)
                levels = {f["level"] for f in out}
                if level is None:
                    self.assertEqual(out, [], v)
                else:
                    self.assertIn(level, levels, v)
        finally:
            shutil.rmtree(d)


if __name__ == "__main__":
    unittest.main(verbosity=1)
