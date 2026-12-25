using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using UnityEditor;
using UnityEditor.Build.Reporting;
using UnityEngine;

namespace Aidlc.Gate
{
    public static class GateBuild
    {
        [Serializable]
        private class Result
        {
            public string result;
            public string output;
            public ulong totalSize;
            public List<string> errors = new List<string>();
        }

        public static void Android()
        {
            EditorUserBuildSettings.buildAppBundle = true;
            Build(BuildTarget.Android, "game.aab");
        }

        public static void IOS()
        {
            Build(BuildTarget.iOS, "xcode");
        }

        private static void Build(BuildTarget target, string outputName)
        {
            var outDir = GateArgs.Get("-aidlcOut", "Builds/aidlc");
            Directory.CreateDirectory(outDir);
            var output = Path.GetFullPath(Path.Combine(outDir, outputName));
            var result = new Result { output = output };
            try
            {
                var scenes = EditorBuildSettings.scenes.Where(s => s.enabled).Select(s => s.path).ToArray();
                var options = new BuildPlayerOptions
                {
                    scenes = scenes,
                    locationPathName = output,
                    target = target,
                    targetGroup = BuildPipeline.GetBuildTargetGroup(target),
                    options = BuildOptions.None,
                };
                var report = BuildPipeline.BuildPlayer(options);
                result.result = report.summary.result.ToString();
                result.totalSize = report.summary.totalSize;
                if (report.steps != null)
                {
                    foreach (var step in report.steps)
                    {
                        if (step.messages == null) continue;
                        foreach (var message in step.messages)
                        {
                            if (message.type == LogType.Error || message.type == LogType.Exception)
                            {
                                result.errors.Add(message.content);
                            }
                        }
                    }
                }
            }
            catch (Exception e)
            {
                result.result = "Exception";
                result.errors.Add(e.Message);
            }
            File.WriteAllText(Path.Combine(outDir, "result.json"), JsonUtility.ToJson(result, true));
            EditorApplication.Exit(result.result == BuildResult.Succeeded.ToString() ? 0 : 2);
        }
    }
}
