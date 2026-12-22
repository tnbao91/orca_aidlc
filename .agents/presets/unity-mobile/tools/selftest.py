import json
import shutil
import tempfile
from pathlib import Path

import unity_checks as uc
import unity_runner as ur

BROKEN_GUID = "0123456789abcdef0123456789abcdef"
PREFAB = """%YAML 1.1
%TAG !u! tag:unity3d.com,2011:
--- !u!1 &1
GameObject:
  m_ObjectHideFlags: 0
  m_CorrespondingSourceObject: {fileID: 0}
  m_PrefabInstance: {fileID: 0}
  m_PrefabAsset: {fileID: 0}
  serializedVersion: 6
  m_Component:
  - component: {fileID: 2}
  - component: {fileID: 3}
  m_Layer: 0
  m_Name: Broken
  m_TagString: Untagged
  m_Icon: {fileID: 0}
  m_NavMeshLayer: 0
  m_StaticEditorFlags: 0
  m_IsActive: 1
--- !u!4 &2
Transform:
  m_ObjectHideFlags: 0
  m_CorrespondingSourceObject: {fileID: 0}
  m_PrefabInstance: {fileID: 0}
  m_PrefabAsset: {fileID: 0}
  m_GameObject: {fileID: 1}
  serializedVersion: 2
  m_LocalRotation: {x: 0, y: 0, z: 0, w: 1}
  m_LocalPosition: {x: 0, y: 0, z: 0}
  m_LocalScale: {x: 1, y: 1, z: 1}
  m_ConstrainProportionsScale: 0
  m_Children: []
  m_Father: {fileID: 0}
  m_LocalEulerAnglesHint: {x: 0, y: 0, z: 0}
--- !u!114 &3
MonoBehaviour:
  m_ObjectHideFlags: 0
  m_CorrespondingSourceObject: {fileID: 0}
  m_PrefabInstance: {fileID: 0}
  m_PrefabAsset: {fileID: 0}
  m_GameObject: {fileID: 1}
  m_Enabled: 1
  m_EditorHideFlags: 0
  m_Script: {fileID: 11500000, guid: %s, type: 3}
  m_Name:
  m_EditorClassIdentifier:
""" % BROKEN_GUID
PREFAB_META = """fileFormatVersion: 2
guid: 9f1c3b7a2d4e4f6a8b0c1d2e3f405162
PrefabImporter:
  externalObjects: {}
  userData:
  assetBundleName:
  assetBundleVariant:
"""
GAME_ASMDEF = {"name": "Game", "references": [], "includePlatforms": [], "autoReferenced": True}
TEST_ASMDEF = {
    "name": "Game.Tests",
    "references": ["Game", "UnityEngine.TestRunner", "UnityEditor.TestRunner"],
    "includePlatforms": ["Editor"],
    "overrideReferences": True,
    "precompiledReferences": ["nunit.framework.dll"],
    "autoReferenced": False,
    "defineConstraints": ["UNITY_INCLUDE_TESTS"],
}
SCORE_CS = """namespace Game
{
    public static class Score
    {
        public static int Add(int a, int b)
        {
            return a + b;
        }
    }
}
"""
TEST_CS = """using NUnit.Framework;

namespace Game.Tests
{
    public class ScoreTests
    {
        [Test]
        public void AddsTwoNumbers()
        {
            Assert.AreEqual(5, Score.Add(2, 3));
        }
    }
}
"""


def write(path: Path, text: str):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")


def run(editor: Path, package_src: Path, timeout: int, keep: bool):
    root = Path(tempfile.mkdtemp(prefix="unity-gate-selftest-"))
    project = root / "SelfTest"
    work = root / "work"
    work.mkdir()
    results = []

    def check(name, ok, detail=""):
        results.append((name, ok, detail))
        print(f"{'ok  ' if ok else 'FAIL'} {name}{f': {detail}' if detail else ''}")

    try:
        rc, _ = ur.run_unity(editor, None, ["-createProject", str(project), "-quit"], work / "create.log", timeout)
        check("create a project in batch mode", rc == 0 and (project / "ProjectSettings").exists(), f"exit {rc}; see {work / 'create.log'}")
        if not (project / "ProjectSettings").exists():
            return False, root
        shutil.copytree(package_src, project / "Packages" / package_src.name)
        write(project / "Assets/Game/Game.asmdef", json.dumps(GAME_ASMDEF, indent=2))
        write(project / "Assets/Game/Score.cs", SCORE_CS)
        write(project / "Assets/Tests/Game.Tests.asmdef", json.dumps(TEST_ASMDEF, indent=2))
        write(project / "Assets/Tests/ScoreTests.cs", TEST_CS)
        write(project / "Assets/Broken.prefab", PREFAB)
        write(project / "Assets/Broken.prefab.meta", PREFAB_META)

        compile_findings = ur.compile_step(editor, project, work, timeout, {})
        fails = [f["msg"] for f in compile_findings if f["level"] == "FAIL"]
        check("compile the preset package and sample code", not fails, "; ".join(fails[:3]))
        if fails:
            return False, root

        manifest = json.loads((project / "Packages/manifest.json").read_text("utf-8"))
        if "com.unity.test-framework" in manifest.get("dependencies", {}) or any((project / "Library/PackageCache").glob("com.unity.test-framework*")):
            test_findings = ur.tests_step(editor, project, work, timeout, "EditMode")
            fails = [f["msg"] for f in test_findings if f["level"] == "FAIL"]
            check("run EditMode tests and read the results", not fails, "; ".join(fails[:3]) or test_findings[0]["msg"])
        else:
            check("run EditMode tests and read the results", False, "the new project has no com.unity.test-framework package")

        scan = ur.scan_step(editor, project, work, timeout)
        found = [f for f in scan if f["level"] == "FAIL" and "missing-script" in f["msg"] and "Broken.prefab" in f["msg"]]
        check("scan finds the planted missing script", len(found) == 1, "; ".join(f["msg"] for f in scan)[:300])

        refs = uc.reference_findings(project, "", [("A", "Assets/Broken.prefab")], [project / "Assets", project / "Packages", project / "Library/PackageCache"])
        check("static reference check finds the planted missing script", any(BROKEN_GUID in f["msg"] for f in refs))
    finally:
        if not keep and all(ok for _, ok, _ in results):
            shutil.rmtree(root, ignore_errors=True)
    return all(ok for _, ok, _ in results), root
