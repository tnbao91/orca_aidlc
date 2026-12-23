"""Tests for the signed dispatcher state (aidlc_state.py, dispatch.py, check_slop.py, preset readers).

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
            AIDLC_STATE_KEY_FILE=str(self.home / ".config" / "aidlc" / "state.key"),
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


class SignedStateTest(unittest.TestCase):
    def setUp(self):
        self.r = Repo()

    def tearDown(self):
        self.r.close()

    def test_happy_path_signs_state_and_creates_private_key(self):
        rc, out = self.r.dispatch("implement")
        self.assertEqual(rc, 0, out)
        key = Path(self.r.env["AIDLC_STATE_KEY_FILE"])
        self.assertEqual(stat.S_IMODE(key.stat().st_mode), 0o600)
        self.assertEqual(stat.S_IMODE(key.parent.stat().st_mode), 0o700)
        self.assertTrue(Path(str(self.r.state) + ".sig").exists())
        rc, out = self.r.gate()
        self.assertEqual(rc, 0, out)
        rc, out = self.r.dispatch("audit")
        self.assertEqual(rc, 0, out)

    def test_edit_during_worker_run_exits_7(self):
        rc, out = self.r.dispatch("implement", FAKE_TAMPER="implement")
        self.assertEqual(rc, 7, out)
        self.assertIn("[STATE TAMPER]", out)

    def test_edit_after_dispatch_is_caught_by_gate_and_next_dispatch(self):
        rc, out = self.r.dispatch("implement")
        self.assertEqual(rc, 0, out)
        data = json.loads(self.r.state.read_text())
        data["failures"] = 0
        data["last_impl_provider"] = "nobody"
        self.r.state.write_text(json.dumps(data, indent=2) + "\n")
        rc, out = self.r.gate()
        self.assertEqual(rc, 1, out)
        self.assertIn("[STATE TAMPER]", out)
        rc, out = self.r.dispatch("audit")
        self.assertEqual(rc, 7, out)

    def test_missing_signature_or_key_fails(self):
        self.assertEqual(self.r.dispatch("implement")[0], 0)
        sig = Path(str(self.r.state) + ".sig")
        saved = sig.read_bytes()
        sig.unlink()
        rc, out = self.r.gate()
        self.assertEqual(rc, 1, out)
        self.assertIn("no signature", out)
        sig.write_bytes(saved)
        rc, out = self.r.run(".agents/scripts/check_slop.py", "--handoff", str(self.r.handoff), AIDLC_STATE_KEY_FILE=str(self.r.root / "nokey"))
        self.assertEqual(rc, 1, out)
        self.assertIn("No state key", out)

    def test_state_copied_to_another_ticket_fails(self):
        self.assertEqual(self.r.dispatch("implement")[0], 0)
        other = self.r.state.with_name("s_t_T02.json")
        shutil.copy(self.r.state, other)
        shutil.copy(str(self.r.state) + ".sig", str(other) + ".sig")
        sys.path.insert(0, str(self.r.repo / ".agents" / "scripts"))
        os.environ["AIDLC_STATE_KEY_FILE"] = self.r.env["AIDLC_STATE_KEY_FILE"]
        try:
            import aidlc_state
            with self.assertRaises(aidlc_state.StateTamper):
                aidlc_state.verify_state_file(other)
            aidlc_state.verify_state_file(self.r.state)
        finally:
            os.environ.pop("AIDLC_STATE_KEY_FILE", None)
            sys.path.pop(0)

    def test_cleanup_removes_signature(self):
        self.assertEqual(self.r.dispatch("implement")[0], 0)
        rc, out = self.r.run(".agents/scripts/dispatch.py", "--cleanup", "--handoff", str(self.r.handoff))
        self.assertEqual(rc, 0, out)
        self.assertFalse(self.r.state.exists())
        self.assertFalse(Path(str(self.r.state) + ".sig").exists())

    @unittest.skipUnless(shutil.which("node"), "node is not installed")
    def test_preset_readers_agree_with_python(self):
        self.assertEqual(self.r.dispatch("implement")[0], 0)
        script = (
            "const [mod, file] = process.argv.slice(1);"
            "import(mod).then((m) => { try { m.verifyStateFile(file, 's_t_T01'); console.log('valid'); }"
            " catch (e) { console.log(e.message); } });"
        )
        for preset in ("playable", "rive-web"):
            mod = (REPO / ".agents" / "presets" / preset / "tools" / "spec.mjs").as_uri()
            with self.subTest(preset=preset):
                out = subprocess.run(["node", "-e", script, mod, str(self.r.state)], capture_output=True, text=True, env=self.r.env).stdout
                self.assertEqual(out.strip(), "valid")
                self.r.state.write_text(self.r.state.read_text().replace('"failures": 0', '"failures": 1'))
                out = subprocess.run(["node", "-e", script, mod, str(self.r.state)], capture_output=True, text=True, env=self.r.env).stdout
                self.assertIn("[STATE TAMPER]", out)
                self.r.state.write_text(self.r.state.read_text().replace('"failures": 1', '"failures": 0'))


if __name__ == "__main__":
    unittest.main(verbosity=1)
