"""Tests for upgrade.py against a local template repository with history.

Run from the repo root: python3 .agents/scripts/test_upgrade.py
"""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

sys.dont_write_bytecode = True
HERE = Path(__file__).resolve().parent
ENV = dict(os.environ, GIT_AUTHOR_NAME="t", GIT_AUTHOR_EMAIL="t@t", GIT_COMMITTER_NAME="t", GIT_COMMITTER_EMAIL="t@t")

SCRIPT_V1 = "def a():\n    return 1\n\n\n\n\n\ndef b():\n    return 2\n"
SCRIPT_V3 = SCRIPT_V1.replace("return 2", "return 22")
SCRIPT_MINE = SCRIPT_V1.replace("return 1", "return 11")


def git(cwd, *args):
    return subprocess.run(["git", *args], cwd=cwd, check=True, capture_output=True, text=True, env=ENV).stdout


def write(root, files):
    for rel, data in files.items():
        p = root / rel
        if data is None:
            p.unlink()
            continue
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(data if isinstance(data, str) else json.dumps(data, indent=2) + "\n")


class UpgradeTest(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="aidlc-upgrade-test-"))
        self.tpl = self.tmp / "template"
        self.tpl.mkdir()
        git(self.tpl, "init", "-q", "-b", "main")
        self.v1 = {
            ".agents/scripts/tool.py": "print('v1')\n",
            ".agents/scripts/edited.py": SCRIPT_V1,
            ".agents/scripts/old.py": "print('old')\n",
            ".agents/routing.json": {"providers": {"a": True}, "quota_threshold_percent": 90},
            ".agents/presets/p/slop_rules.json": {"banned": [{"pattern": "x1", "message": "m1"}]},
            "docs/PRD.md": "# template PRD\n",
            ".gitignore": ".agents/handoff_*.md\n",
        }
        self.commit_tpl(self.v1, "v1")
        self.proj = self.tmp / "project"
        self.proj.mkdir()
        for rel in self.v1:
            src = self.tpl / rel
            dst = self.proj / rel
            dst.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy(src, dst)
        shutil.copy(HERE / "upgrade.py", self.proj / ".agents" / "scripts" / "upgrade.py")
        write(self.proj, {
            ".agents/scripts/edited.py": SCRIPT_MINE,
            ".agents/routing.json": {"providers": {"a": False}, "quota_threshold_percent": 80},
            ".agents/presets/p/slop_rules.json": {"banned": [{"pattern": "x1", "message": "m1"}, {"pattern": "mine", "message": "learned"}]},
            "docs/PRD.md": "# My game\n",
            "src/game.js": "export const g = 1;\n",
        })
        git(self.proj, "init", "-q")
        git(self.proj, "add", "-A")
        git(self.proj, "commit", "-qm", "project")
        self.commit_tpl({
            ".agents/scripts/tool.py": "print('v2')\n",
            ".agents/scripts/new.py": "print('new')\n",
            ".agents/scripts/old.py": None,
            ".agents/routing.json": {"providers": {"a": True, "b": True}, "quota_threshold_percent": 90, "spec_review": {"required_from": "LOW"}},
            ".agents/presets/p/slop_rules.json": {"banned": [{"pattern": "x1", "message": "m1"}, {"pattern": "x2", "message": "m2"}]},
            "docs/PRD.md": "# template PRD v2\n",
            ".gitignore": ".agents/handoff_*.md\n.agents/review_*.md\n",
        }, "v2")

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def commit_tpl(self, files, msg):
        write(self.tpl, files)
        git(self.tpl, "add", "-A")
        git(self.tpl, "commit", "-qm", msg)

    def upgrade(self, *args):
        res = subprocess.run([sys.executable, ".agents/scripts/upgrade.py", "--from", str(self.tpl), *args],
                             cwd=self.proj, capture_output=True, text=True, env=ENV, timeout=60)
        return res.returncode, res.stdout + res.stderr

    def read(self, rel):
        return (self.proj / rel).read_text()

    def test_plan_writes_nothing(self):
        rc, out = self.upgrade("--diff")
        self.assertEqual(rc, 0, out)
        for line in ("UPDATE   .agents/scripts/tool.py", "ADD      .agents/scripts/new.py", "DELETE   .agents/scripts/old.py",
                     "MERGE    .agents/routing.json", "MERGE    .agents/presets/p/slop_rules.json", "MERGE    .gitignore",
                     "CONFLICT .agents/scripts/edited.py"):
            self.assertIn(line, out)
        self.assertNotIn("docs/PRD.md", out)
        self.assertNotIn("src/game.js", out)
        self.assertIn("+print('v2')", out)
        self.assertEqual(git(self.proj, "status", "--porcelain"), "")

    def test_apply(self):
        rc, out = self.upgrade("--apply")
        self.assertEqual(rc, 9, out)
        self.assertEqual(self.read(".agents/scripts/tool.py"), "print('v2')\n")
        self.assertTrue((self.proj / ".agents/scripts/new.py").exists())
        self.assertFalse((self.proj / ".agents/scripts/old.py").exists())
        routing = json.loads(self.read(".agents/routing.json"))
        self.assertEqual(routing["providers"], {"a": False})
        self.assertEqual(routing["quota_threshold_percent"], 80)
        self.assertEqual(routing["spec_review"], {"required_from": "LOW"})
        patterns = [r["pattern"] for r in json.loads(self.read(".agents/presets/p/slop_rules.json"))["banned"]]
        self.assertEqual(patterns, ["x1", "mine", "x2"])
        self.assertIn(".agents/review_*.md", self.read(".gitignore"))
        self.assertEqual(self.read("docs/PRD.md"), "# My game\n")
        self.assertEqual(self.read(".agents/scripts/edited.py"), SCRIPT_MINE)
        self.assertEqual(self.read(".agents/scripts/edited.py.upgrade-new"), SCRIPT_V1)
        record = json.loads(self.read(".agents/template.json"))
        self.assertEqual(record["commit"], git(self.tpl, "rev-parse", "HEAD").strip())

    def test_apply_refuses_dirty_worktree(self):
        write(self.proj, {"src/game.js": "export const g = 2;\n"})
        rc, out = self.upgrade("--apply")
        self.assertEqual(rc, 1, out)
        self.assertIn("commit or stash", out)

    def test_second_upgrade_merges_edited_file(self):
        self.upgrade("--apply")
        (self.proj / ".agents/scripts/edited.py.upgrade-new").unlink()
        git(self.proj, "add", "-A")
        git(self.proj, "commit", "-qm", "upgrade")
        self.commit_tpl({".agents/scripts/edited.py": SCRIPT_V3}, "v3")
        rc, out = self.upgrade("--apply")
        self.assertEqual(rc, 0, out)
        self.assertIn("MERGE    .agents/scripts/edited.py", out)
        self.assertEqual(self.read(".agents/scripts/edited.py"), SCRIPT_MINE.replace("return 2", "return 22"))
        rc, out = self.upgrade()
        self.assertIn("Nothing to change", out)

    def test_skips_orca_plugin_files(self):
        self.commit_tpl({
            "orca-plugin.json": '{"id":"express-aidlc"}\n',
            "tsconfig.json": "{}\n",
            "plugin/worker.ts": "export default function activate() {}\n",
        }, "v2-plugin")
        rc, out = self.upgrade("--apply")
        self.assertIn(rc, (0, 9), out)
        self.assertFalse((self.proj / "orca-plugin.json").exists())
        self.assertFalse((self.proj / "tsconfig.json").exists())
        self.assertFalse((self.proj / "plugin").exists())


if __name__ == "__main__":
    unittest.main(verbosity=1)
