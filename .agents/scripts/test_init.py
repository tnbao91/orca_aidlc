"""Tests for init.py against a local copy of this template and a fake `orca`.

Run from the repo root: python3 .agents/scripts/test_init.py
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
REPO = HERE.parent.parent
FIXTURES = HERE / "fixtures"
ENV = dict(os.environ, GIT_AUTHOR_NAME="t", GIT_AUTHOR_EMAIL="t@t", GIT_COMMITTER_NAME="t", GIT_COMMITTER_EMAIL="t@t")
PROJECT_DOCS = {
    "docs/PRD.md": "# Source project requirements\n",
    "docs/ARCHITECTURE.md": "# Source project architecture\n",
    "docs/BOARD.json": '{"tickets":[{"id":"T-01","status":"DONE"}]}\n',
    "docs/learned_rules.json": '{"decisions":[{"kind":"source-rule"}]}\n',
}

FAKE_ORCA = """#!/usr/bin/env python3
import os, sys
fx = os.environ["FAKE_ORCA_FIXTURES"]
args = sys.argv[1:]
if args[:2] == ["agent", "installed"]:
    sys.stdout.write(open(os.path.join(fx, "orca_agent_installed.json")).read())
elif args[:2] == ["agent", "models"]:
    sys.stdout.write(open(os.path.join(fx, "orca_agent_models.json")).read())
else:
    sys.exit(2)
"""


def git(cwd, *args):
    return subprocess.run(["git", *args], cwd=cwd, check=True, capture_output=True, text=True, env=ENV).stdout


def tool_dirs():
    dirs = {str(Path(shutil.which("git")).parent), str(Path(sys.executable).parent)}
    return os.pathsep.join(sorted(dirs))


class InitTest(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="aidlc-init-test-"))
        self.tpl = self.tmp / "template"
        self.tpl.mkdir()
        files = subprocess.run(["git", "ls-files", "-co", "--exclude-standard"], cwd=REPO, check=True,
                               capture_output=True, text=True).stdout.splitlines()
        for rel in files:
            src = REPO / rel
            if src.is_file():
                dst = self.tpl / rel
                dst.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(src, dst)
        (self.tpl / "docs").mkdir(exist_ok=True)
        for rel, content in PROJECT_DOCS.items():
            (self.tpl / rel).write_text(content)
        git(self.tpl, "init", "-q", "-b", "main")
        git(self.tpl, "add", "-A")
        git(self.tpl, "commit", "-qm", "template v1")
        self.fixtures = self.tmp / "fixtures"
        shutil.copytree(FIXTURES, self.fixtures)
        self.bin = self.tmp / "bin"
        self.bin.mkdir()
        (self.bin / "orca").write_text(FAKE_ORCA)
        (self.bin / "orca").chmod(0o755)
        self.proj = self.tmp / "game"

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def init(self, *args, orca=True, cwd=None):
        env = dict(ENV, FAKE_ORCA_FIXTURES=str(self.fixtures), PATH=(str(self.bin) + os.pathsep if orca else "") + tool_dirs())
        cmd = [sys.executable, str(self.tpl / ".agents/scripts/init.py"), *args]
        if "--check" not in args:
            cmd += ["--from", str(self.tpl)]
        return subprocess.run(cmd, cwd=cwd or self.tmp, capture_output=True, text=True, env=env)

    def edit_fixture(self, name, fn):
        path = self.fixtures / name
        data = json.loads(path.read_text())
        fn(data)
        path.write_text(json.dumps(data))

    def routing(self):
        return json.loads((self.proj / ".agents/routing.json").read_text())

    def orca_cfg(self):
        return json.loads((self.proj / ".orca/config.json").read_text())["orchestration"]

    def test_new_project(self):
        res = self.init(str(self.proj))
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        for rel in ("AGENTS.md", ".agents/scripts/dispatch.py", ".orca/config.json", "docs/OPERATIONS.md", ".gitignore"):
            self.assertTrue((self.proj / rel).is_file(), rel)
        for rel in PROJECT_DOCS:
            self.assertFalse((self.proj / rel).exists(), rel)
        self.assertTrue(os.access(self.proj / ".agents/scripts/init.py", os.R_OK))
        record = json.loads((self.proj / ".agents/template.json").read_text())
        self.assertEqual(record["commit"], git(self.tpl, "rev-parse", "HEAD").strip())
        self.assertEqual(record["source"], str(self.tpl.resolve()))
        self.assertEqual(len(git(self.proj, "log", "--oneline").splitlines()), 1)
        self.assertEqual(git(self.proj, "status", "--porcelain"), "")
        self.assertIn("Lead agent: neon", res.stdout)
        self.assertIn("11 agents usable from 3 provider(s)", res.stdout)
        self.assertIn("Open " + str(self.proj.resolve()) + " in Orca", res.stdout)

    def test_refuses_a_folder_with_files(self):
        self.proj.mkdir()
        (self.proj / "notes.txt").write_text("mine\n")
        res = self.init(str(self.proj))
        self.assertNotEqual(res.returncode, 0)
        self.assertIn("not empty", res.stderr)
        self.assertEqual(sorted(p.name for p in self.proj.iterdir()), ["notes.txt"])

    def test_fix_takes_out_what_cannot_run(self):
        def drop_codex(d):
            d["result"]["agents"] = [a for a in d["result"]["agents"] if a["id"] != "codex"]

        def change_models(d):
            for item in d["result"]:
                if item["agent"] == "claude":
                    item["models"] = [m for m in item["models"] if m["id"] != "claude-haiku-5-5"]
                if item["agent"] == "antigravity":
                    item["models"] = [m for m in item["models"] if m["id"] != "gemini-4-neon"]
                    for m in item["models"]:
                        if m["id"] == "gemini-helium":
                            m["efforts"] = [e for e in m["efforts"] if e["value"] != "xhigh"]

        self.edit_fixture("orca_agent_installed.json", drop_codex)
        self.edit_fixture("orca_agent_models.json", change_models)
        res = self.init(str(self.proj))
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        self.assertIn("model 'claude-haiku-5-5' is not in `orca agent models`", res.stdout)
        catalog = {i["agent"] for i in self.routing()["catalog"]}
        self.assertEqual(catalog, {"fable", "opus", "sonnet", "carbon", "helium"})
        self.assertFalse(self.routing()["providers"]["openai"])
        self.assertEqual(self.orca_cfg()["agents"]["helium"]["efforts"], ["low", "medium", "high"])
        self.assertEqual(self.orca_cfg()["defaultLead"], "opus")
        log = git(self.proj, "log", "--format=%s").splitlines()
        self.assertEqual(log[0], "chore: match agents and models to this machine")
        self.assertEqual(len(log), 2)
        self.assertEqual(git(self.proj, "status", "--porcelain"), "")

    def test_no_fix_keeps_routing(self):
        self.edit_fixture("orca_agent_installed.json", lambda d: d["result"].update(agents=[{"id": "claude"}]))
        res = self.init(str(self.proj), "--no-fix")
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        self.assertEqual(len(self.routing()["catalog"]), 11)
        self.assertIn("--check --fix", res.stdout)
        self.assertIn("only one provider", res.stdout)
        self.assertEqual(len(git(self.proj, "log", "--oneline").splitlines()), 1)

    def test_check_and_check_fix(self):
        self.assertEqual(self.init(str(self.proj), "--no-fix").returncode, 0)
        res = self.init("--check", cwd=self.proj)
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        self.assertNotIn("Changed:", res.stdout)
        self.edit_fixture("orca_agent_installed.json", lambda d: d["result"].update(agents=[{"id": "claude"}, {"id": "codex"}]))
        res = self.init("--check", "--fix", str(self.proj))
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        self.assertIn("switched provider google off", res.stdout)
        self.assertFalse(self.routing()["providers"]["google"])
        self.assertEqual(self.orca_cfg()["defaultLead"], "opus")
        self.assertIn(".agents/routing.json", git(self.proj, "status", "--porcelain"))

    def test_check_warns_without_remote(self):
        self.assertEqual(self.init(str(self.proj), "--no-fix").returncode, 0)
        res = self.init("--check", cwd=self.proj)
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        self.assertIn("warn  no git remote", res.stdout)
        self.assertIn("gh repo create game --private --source . --push", res.stdout)
        git(self.proj, "remote", "add", "origin", "https://example.invalid/game.git")
        res = self.init("--check", cwd=self.proj)
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        self.assertIn("ok    git remote origin", res.stdout)
        self.assertNotIn("no git remote", res.stdout)

    def test_without_orca(self):
        res = self.init(str(self.proj), orca=False)
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        self.assertIn("FAIL  Orca is not installed", res.stdout)
        self.assertIn("Fix the FAIL lines above", res.stdout)
        self.assertEqual(len(self.routing()["catalog"]), 11)
        res = self.init("--check", str(self.proj), orca=False)
        self.assertEqual(res.returncode, 1)

    def test_add_to_existing_project(self):
        self.proj.mkdir()
        git(self.proj, "init", "-q")
        (self.proj / "README.md").write_text("# My app\n")
        (self.proj / ".gitignore").write_text("dist/\n.env\n")
        (self.proj / "app.py").write_text("print('hi')\n")
        git(self.proj, "add", "-A")
        git(self.proj, "commit", "-qm", "app")
        res = self.init("--add", str(self.proj))
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        self.assertEqual((self.proj / "README.md").read_text(), "# My app\n")
        ignore = (self.proj / ".gitignore").read_text().splitlines()
        self.assertEqual(ignore[:2], ["dist/", ".env"])
        self.assertIn(".agents/handoff_*.md", ignore)
        self.assertEqual(ignore.count(".env"), 1)
        self.assertTrue((self.proj / "AGENTS.md").is_file())
        for rel in PROJECT_DOCS:
            self.assertFalse((self.proj / rel).exists(), rel)
        self.assertEqual(git(self.proj, "log", "-1", "--format=%s").split(" ")[0:3], ["chore:", "add", "Orca"])
        self.assertEqual(git(self.proj, "status", "--porcelain"), "")

    def test_add_preserves_existing_project_docs(self):
        self.proj.mkdir()
        (self.proj / "docs").mkdir()
        for rel in PROJECT_DOCS:
            (self.proj / rel).write_text("my project content\n")

        res = self.init("--add", str(self.proj))

        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        for rel in PROJECT_DOCS:
            self.assertEqual((self.proj / rel).read_text(), "my project content\n", rel)
            self.assertFalse((self.proj / f"{rel}.upgrade-new").exists(), rel)

    def test_add_with_own_agents_md_stops_before_commit(self):
        self.proj.mkdir()
        git(self.proj, "init", "-q")
        (self.proj / "AGENTS.md").write_text("# my agent rules\n")
        git(self.proj, "add", "-A")
        git(self.proj, "commit", "-qm", "app")
        res = self.init("--add", str(self.proj))
        self.assertEqual(res.returncode, 9, res.stdout + res.stderr)
        self.assertEqual((self.proj / "AGENTS.md").read_text(), "# my agent rules\n")
        self.assertTrue((self.proj / "AGENTS.md.upgrade-new").is_file())
        self.assertEqual(len(git(self.proj, "log", "--oneline").splitlines()), 1)

    def test_add_refuses_uncommitted_changes(self):
        self.proj.mkdir()
        git(self.proj, "init", "-q")
        (self.proj / "app.py").write_text("print('hi')\n")
        res = self.init("--add", str(self.proj))
        self.assertNotEqual(res.returncode, 0)
        self.assertIn("uncommitted changes", res.stderr)
        self.assertFalse((self.proj / "AGENTS.md").exists())

    def test_first_upgrade_merges(self):
        self.assertEqual(self.init(str(self.proj)).returncode, 0)
        agents = self.proj / "AGENTS.md"
        agents.write_text("# My note for the Lead\n\n" + agents.read_text())
        git(self.proj, "commit", "-qam", "my note")
        tpl_agents = self.tpl / "AGENTS.md"
        tpl_agents.write_text(tpl_agents.read_text() + "\nA line the template added.\n")
        git(self.tpl, "commit", "-qam", "template v2")
        res = subprocess.run([sys.executable, ".agents/scripts/upgrade.py", "--apply"], cwd=self.proj,
                             capture_output=True, text=True, env=ENV)
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        self.assertIn("MERGE", res.stdout)
        text = agents.read_text()
        self.assertTrue(text.startswith("# My note for the Lead"))
        self.assertTrue(text.endswith("A line the template added.\n"))
        self.assertFalse((self.proj / "AGENTS.md.upgrade-new").exists())
        for rel in PROJECT_DOCS:
            self.assertFalse((self.proj / rel).exists(), rel)

    def test_skips_orca_plugin_files(self):
        (self.tpl / "orca-plugin.json").write_text('{"id":"aidlc"}\n')
        (self.tpl / "tsconfig.json").write_text('{}\n')
        (self.tpl / "plugin").mkdir(exist_ok=True)
        (self.tpl / "plugin/worker.ts").write_text("export default function activate() {}\n")
        git(self.tpl, "add", "-A")
        git(self.tpl, "commit", "-qm", "add plugin")
        self.assertEqual(self.init(str(self.proj)).returncode, 0)
        self.assertFalse((self.proj / "orca-plugin.json").exists())
        self.assertFalse((self.proj / "tsconfig.json").exists())
        self.assertFalse((self.proj / "plugin").exists())

    def test_syncs_latest_models_on_init(self):
        def add_newer_models(data):
            for entry in data["result"]:
                if entry["agent"] == "claude":
                    entry["models"].append({
                        "id": "claude-opus-5-7",
                        "efforts": [{"value": "low"}, {"value": "medium"}, {"value": "high"}],
                    })
                if entry["agent"] == "antigravity":
                    entry["models"].append({
                        "id": "gemini-4-hydrogen",
                        "efforts": [{"value": "low"}, {"value": "medium"}, {"value": "high"}],
                    })
        self.edit_fixture("orca_agent_models.json", add_newer_models)
        res = self.init(str(self.proj))
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        cfg = json.loads((self.proj / ".orca/config.json").read_text())["orchestration"]["agents"]
        routing = json.loads((self.proj / ".agents/routing.json").read_text())
        self.assertEqual(cfg["opus"]["model"], "claude-opus-5-7")
        self.assertIn("hydrogen", cfg)
        self.assertEqual(cfg["hydrogen"]["model"], "gemini-4-hydrogen")
        self.assertTrue(any(c["agent"] == "hydrogen" for c in routing["catalog"]))


if __name__ == "__main__":
    unittest.main(verbosity=2)
