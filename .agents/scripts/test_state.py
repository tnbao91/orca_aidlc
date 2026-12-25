"""Tests for the dispatcher state and its per-ticket hash (aidlc_state.py, dispatch.py, check_slop.py, preset readers).

Run from the repo root: python3 .agents/scripts/test_state.py
Dispatch runs against a fake `orca` on PATH; nothing here calls the real Orca.
"""
import json
import os
import shutil
import stat
import subprocess
import sys
import tempfile
import textwrap
import unittest
from pathlib import Path

sys.dont_write_bytecode = True
HERE = Path(__file__).resolve().parent
REPO = HERE.parent.parent
sys.path.insert(0, str(HERE))
import aidlc_state

FAKE_ORCA = textwrap.dedent('''\
    #!/usr/bin/env python3
    import json, os, subprocess, sys
    args = sys.argv[1:]
    if args[:2] == ["orchestration", "worker-start"]:
        role = args[args.index("--task-title") + 1].split()[0]
        subprocess.Popen([sys.executable, os.environ["FAKE_WORKER"], role], start_new_session=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        print(json.dumps({"result": {"dispatchId": "d_1"}}))
        sys.exit(0)
    if args[:2] == ["orchestration", "check"]:
        print("{}")
        sys.exit(0)
    sys.exit(1)
''')

FAKE_WORKER = textwrap.dedent('''\
    import json, os, sys, time
    from pathlib import Path
    role = sys.argv[1]
    handoff = Path(os.environ["FAKE_HANDOFF"])
    state = Path(os.environ["FAKE_STATE"])
    if role == "implement":
        Path("src").mkdir(exist_ok=True)
        Path("src/a.js").write_text("export const a = 1;\\n")
    if os.environ.get("FAKE_TAMPER") == role:
        time.sleep(1)
        data = json.loads(state.read_text())
        data["spec"] = data["spec"].replace("- `src/a.js`", "- `src/a.js`\\n- `src/extra.js`")
        state.write_text(json.dumps(data, indent=2) + "\\n")
    if os.environ.get("FAKE_DELETE") == role:
        time.sleep(1)
        state.unlink()
    if os.environ.get("FAKE_TOUCH_OTHER") == role:
        other = state.with_name("s_t_T02.json")
        other.write_text(other.read_text().replace('"failures": 0', '"failures": 2'))
    heading = "## IMPLEMENTATION REPORT" if role == "implement" else "## AUDIT VERDICT"
    first = "Done." if role == "implement" else "AUDIT PASSED"
    with handoff.open("a") as fh:
        fh.write(f"\\n{heading}\\n{first}\\n")
''')

ORCA_CONFIG = {"orchestration": {"agents": {
    "a1": {"orca_agent": "claude", "model": "m1", "provider": "anthropic", "efforts": []},
    "a2": {"orca_agent": "codex", "model": "m2", "provider": "openai", "efforts": []},
}}}
ROUTING = {
    "providers": {"anthropic": True, "openai": True},
    "catalog": [{"agent": "a1", "provider": "anthropic", "tier": 4}, {"agent": "a2", "provider": "openai", "tier": 4}],
    "provider_groups": {"subscription": ["anthropic", "openai"], "payg": []},
    "complexity_map": {"LOW": {"target_tier": 4, "effort": "low"}, "MEDIUM": {"target_tier": 3, "effort": "medium"}},
    "orca_usage": False,
    "worker_poll_seconds": 0.2,
    "worker_timeout_minutes": 1,
}


class Repo:
    def __init__(self):
        self.root = Path(tempfile.mkdtemp(prefix="aidlc-state-test-"))
        self.home = self.root / "home"
        self.home.mkdir()
        r = self.root / "repo"
        self.repo = r
        shutil.copytree(HERE, r / ".agents" / "scripts", ignore=shutil.ignore_patterns("__pycache__", "test_*.py"))
        (r / ".agents" / "routing.json").write_text(json.dumps(ROUTING))
        (r / ".orca").mkdir()
        (r / ".orca" / "config.json").write_text(json.dumps(ORCA_CONFIG))
        (r / ".gitignore").write_text(".agents/handoff_*.md\n.agents/evidence_*/\n")
        self.git("init", "-q")
        self.git("add", "-A")
        self.git("commit", "-qm", "base")
        self.handoff = r / ".agents" / "handoff_s_t_T01.md"
        self.handoff.write_text("COMPLEXITY: LOW\nRISK: LOW\nMAX_NET_LINES: ~20\nVERIFY_CMD: true\n\n## Allowed Files\n- `src/a.js`\n")
        bin_dir = self.root / "bin"
        bin_dir.mkdir()
        orca = bin_dir / "orca"
        orca.write_text(FAKE_ORCA)
        orca.chmod(orca.stat().st_mode | stat.S_IEXEC)
        worker = self.root / "fake_worker.py"
        worker.write_text(FAKE_WORKER)
        self.state = r / ".git" / "aidlc-state" / "s_t_T01.json"
        self.env = dict(
            os.environ,
            PATH=f"{bin_dir}{os.pathsep}{os.environ['PATH']}",
            HOME=str(self.home),
            FAKE_WORKER=str(worker),
            FAKE_HANDOFF=str(self.handoff),
            FAKE_STATE=str(self.state),
            GIT_AUTHOR_NAME="t", GIT_AUTHOR_EMAIL="t@t", GIT_COMMITTER_NAME="t", GIT_COMMITTER_EMAIL="t@t",
        )

    def git(self, *args):
        env = dict(os.environ, GIT_AUTHOR_NAME="t", GIT_AUTHOR_EMAIL="t@t", GIT_COMMITTER_NAME="t", GIT_COMMITTER_EMAIL="t@t")
        subprocess.run(["git", *args], cwd=self.repo, check=True, capture_output=True, env=env)

    def run(self, *args, **env):
        res = subprocess.run([sys.executable, *args], cwd=self.repo, capture_output=True, text=True, env=dict(self.env, **env), timeout=90)
        return res.returncode, res.stdout + res.stderr

    def dispatch(self, role, **env):
        return self.run(".agents/scripts/dispatch.py", "--role", role, "--handoff", str(self.handoff), **env)

    def gate(self):
        return self.run(".agents/scripts/check_slop.py", "--handoff", str(self.handoff), "--require-state")

    def close(self):
        shutil.rmtree(self.root, ignore_errors=True)


class StateHashTest(unittest.TestCase):
    def setUp(self):
        self.r = Repo()

    def tearDown(self):
        self.r.close()

    def other_state(self, ticket="s_t_T02"):
        other = self.r.state.with_name(f"{ticket}.json")
        data = json.loads(self.r.state.read_text())
        data["ticket"] = ticket
        other.write_text(json.dumps(data, indent=2) + "\n")
        return other

    def test_happy_path_needs_no_key_or_signature(self):
        rc, out = self.r.dispatch("implement")
        self.assertEqual(rc, 0, out)
        self.assertTrue(self.r.state.exists())
        self.assertEqual(sorted(p.name for p in self.r.state.parent.glob("*.sig")), [])
        self.assertFalse((self.r.home / ".config" / "aidlc").exists())
        rc, out = self.r.gate()
        self.assertEqual(rc, 0, out)
        rc, out = self.r.dispatch("audit")
        self.assertEqual(rc, 0, out)

    def test_edit_during_worker_run_exits_7(self):
        for role in ("implement", "audit"):
            with self.subTest(role=role):
                if role == "audit":
                    self.r.close()
                    self.r = Repo()
                    self.assertEqual(self.r.dispatch("implement")[0], 0)
                rc, out = self.r.dispatch(role, FAKE_TAMPER=role)
                self.assertEqual(rc, 7, out)
                self.assertIn("[STATE TAMPER]", out)

    def test_delete_during_worker_run_exits_7(self):
        rc, out = self.r.dispatch("implement", FAKE_DELETE="implement")
        self.assertEqual(rc, 7, out)
        self.assertIn("[STATE TAMPER]", out)

    def test_other_ticket_state_is_not_hashed(self):
        self.assertEqual(self.r.dispatch("implement")[0], 0)
        self.other_state()
        rc, out = self.r.dispatch("audit", FAKE_TOUCH_OTHER="audit")
        self.assertEqual(rc, 0, out)

    def test_state_copied_from_another_ticket_fails(self):
        self.assertEqual(self.r.dispatch("implement")[0], 0)
        other = self.other_state()
        shutil.copy(other, self.r.state)
        rc, out = self.r.gate()
        self.assertEqual(rc, 1, out)
        self.assertIn("[STATE TAMPER]", out)
        self.assertIn("does not belong to ticket s_t_T01", out)
        rc, out = self.r.dispatch("audit")
        self.assertEqual(rc, 7, out)

    def test_broken_json_fails(self):
        self.assertEqual(self.r.dispatch("implement")[0], 0)
        self.r.state.write_text("{not json")
        rc, out = self.r.gate()
        self.assertEqual(rc, 1, out)
        self.assertIn("not valid JSON", out)
        rc, out = self.r.dispatch("audit")
        self.assertEqual(rc, 7, out)

    def test_cleanup_removes_state(self):
        self.assertEqual(self.r.dispatch("implement")[0], 0)
        rc, out = self.r.run(".agents/scripts/dispatch.py", "--cleanup", "--handoff", str(self.r.handoff))
        self.assertEqual(rc, 0, out)
        self.assertFalse(self.r.state.exists())

    def test_bad_timeout_in_routing_exits_1(self):
        routing = self.r.repo / ".agents" / "routing.json"
        for key, value in (("worker_timeout_minutes", "60m"), ("verify_timeout_minutes", 0)):
            with self.subTest(key=key):
                routing.write_text(json.dumps(dict(ROUTING, **{key: value})))
                rc, out = self.r.dispatch("implement")
                self.assertEqual(rc, 1, out)
                self.assertIn(f"'{key}' in .agents/routing.json must be a number of minutes above 0", out)

    def test_verify_timeout_comes_from_routing(self):
        routing = self.r.repo / ".agents" / "routing.json"
        routing.write_text(json.dumps(dict(ROUTING, verify_timeout_minutes=0.02)))
        self.r.handoff.write_text(self.r.handoff.read_text().replace("VERIFY_CMD: true", "VERIFY_CMD: sleep 5"))
        self.r.git("add", "-A")
        self.r.git("commit", "-qm", "routing")
        rc, out = self.r.dispatch("implement")
        self.assertEqual(rc, 3, out)
        self.assertIn("Timed out after 0.02 min", self.r.handoff.read_text())

    def test_missing_remote_warns_on_first_freeze(self):
        rc, out = self.r.dispatch("implement")
        self.assertEqual(rc, 0, out)
        self.assertIn("has no git remote", out)
        other = Repo()
        try:
            other.git("remote", "add", "origin", "https://example.invalid/game.git")
            rc, out = other.dispatch("implement")
            self.assertEqual(rc, 0, out)
            self.assertNotIn("has no git remote", out)
        finally:
            other.close()

    @unittest.skipUnless(shutil.which("node"), "node is not installed")
    def test_preset_readers_agree_with_python(self):
        self.assertEqual(self.r.dispatch("implement")[0], 0)
        good = self.r.state.read_text()
        script = (
            "const [mod, file] = process.argv.slice(1);"
            "import(mod).then((m) => { try { m.readStateFile(file, 's_t_T01'); console.log('valid'); }"
            " catch (e) { console.log(e.message); } });"
        )
        for preset in ("playable",):
            mod = (REPO / ".agents" / "presets" / preset / "tools" / "spec.mjs").as_uri()
            with self.subTest(preset=preset):
                def read():
                    return subprocess.run(["node", "-e", script, mod, str(self.r.state)], capture_output=True, text=True, env=self.r.env).stdout
                self.r.state.write_text(good)
                self.assertEqual(read().strip(), "valid")
                self.r.state.write_text(good.replace('"ticket": "s_t_T01"', '"ticket": "s_t_T02"'))
                self.assertIn("[STATE TAMPER]", read())
                self.r.state.write_text("{not json")
                self.assertIn("[STATE TAMPER]", read())
        self.r.state.write_text(good)


    def test_gate_and_verify_feedback_do_not_trigger_handoff_tamper(self):
        spec = "COMPLEXITY: LOW\nRISK: LOW\nMAX_NET_LINES: ~50\nVERIFY_CMD: true\n"
        live = (
            spec
            + "\n## GATE FEEDBACK (failed attempt 1)\n```\nStatus: 500\nFailures: 2\n```\n"
            + "\n## IMPLEMENTATION REPORT\nFixed.\n"
        )
        self.assertEqual(aidlc_state.handoff_tamper(live, spec), [])
        tampered = live + "RISK: HIGH\n"
        self.assertTrue(any("RISK:" in e for e in aidlc_state.handoff_tamper(tampered, spec)))


if __name__ == "__main__":
    unittest.main(verbosity=1)
