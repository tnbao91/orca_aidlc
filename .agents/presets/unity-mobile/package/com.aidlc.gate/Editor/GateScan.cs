using System;
using System.Collections.Generic;
using System.IO;
using UnityEditor;
using UnityEditor.SceneManagement;
using UnityEngine;

namespace Aidlc.Gate
{
    public static class GateScan
    {
        [Serializable]
        private class Problem
        {
            public string kind;
            public string path;
            public string detail;
        }

        [Serializable]
        private class Report
        {
            public List<Problem> problems = new List<Problem>();
            public int scenes;
            public int prefabs;
        }

        public static void Run()
        {
            var outPath = GateArgs.Get("-aidlcOut", "aidlc-scan.json");
            var report = new Report();
            foreach (var guid in AssetDatabase.FindAssets("t:Prefab", new[] { "Assets" }))
            {
                var path = AssetDatabase.GUIDToAssetPath(guid);
                try
                {
                    var root = PrefabUtility.LoadPrefabContents(path);
                    try
                    {
                        Inspect(root, path, report);
                    }
                    finally
                    {
                        PrefabUtility.UnloadPrefabContents(root);
                    }
                    report.prefabs++;
                }
                catch (Exception e)
                {
                    report.problems.Add(new Problem { kind = "scan-error", path = path, detail = e.Message });
                }
            }
            foreach (var scene in EditorBuildSettings.scenes)
            {
                if (!scene.enabled)
                {
                    continue;
                }
                try
                {
                    var opened = EditorSceneManager.OpenScene(scene.path, OpenSceneMode.Single);
                    foreach (var root in opened.GetRootGameObjects())
                    {
                        Inspect(root, scene.path, report);
                    }
                    report.scenes++;
                }
                catch (Exception e)
                {
                    report.problems.Add(new Problem { kind = "scan-error", path = scene.path, detail = e.Message });
                }
            }
            Directory.CreateDirectory(Path.GetDirectoryName(Path.GetFullPath(outPath)));
            File.WriteAllText(outPath, JsonUtility.ToJson(report, true));
            EditorApplication.Exit(report.problems.Count == 0 ? 0 : 3);
        }

        private static void Inspect(GameObject root, string path, Report report)
        {
            foreach (var t in root.GetComponentsInChildren<Transform>(true))
            {
                var go = t.gameObject;
                if (GameObjectUtility.GetMonoBehavioursWithMissingScriptCount(go) > 0)
                {
                    report.problems.Add(new Problem { kind = "missing-script", path = path, detail = HierarchyPath(t) });
                }
                if (PrefabUtility.IsPrefabAssetMissing(go))
                {
                    report.problems.Add(new Problem { kind = "missing-prefab", path = path, detail = HierarchyPath(t) });
                }
            }
        }

        private static string HierarchyPath(Transform t)
        {
            var name = t.name;
            while (t.parent != null)
            {
                t = t.parent;
                name = t.name + "/" + name;
            }
            return name;
        }
    }
}
