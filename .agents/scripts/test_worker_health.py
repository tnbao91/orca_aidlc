"""A worker stuck on a bad key or gone silent is stopped, and dispatch moves on (worker_health.py, dispatch.py).

Run from the repo root: python3 .agents/scripts/test_worker_health.py
Uses a fake `orca` on PATH; nothing here calls the real Orca.
"""
import json
import signal
import subprocess
import sys
import textwrap
import time
import unittest
from pathlib import Path

sys.dont_write_bytecode = True
HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import dispatch  # noqa: E402
import model_ledger  # noqa: E402
import worker_health  # noqa: E402
from test_state import Repo  # noqa: E402

REAL_ERRORS = {
    "codex expired key": "ERROR: unexpected status 401 Unauthorized: This API key has expired. Create a new key or update your key configuration.",
    "openai wrong key": "Incorrect API key provided: sk-proj-********************************abcd.",
    "openai code": '{"error": {"code": "invalid_api_key"}}',
    "codex refresh": "Your access token could not be refreshed because your refresh token was already used. Please log out and sign in again.",
    "claude login": "Invalid API key · Please run /login",
    "claude oauth": "OAuth token has expired. Please obtain a new token or refresh your existing token.",
    "anthropic api": 'API Error: 401 {"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}',
    "gemini key": "API key not valid. Please pass a valid API key.",
    "gemini reason": "reason: API_KEY_INVALID",
    "gemini expired": "API key expired. Please renew the API key.",
    "google oauth": "invalid_grant: Token has been expired or revoked.",
    "gateway": "unexpected status 401 Unauthorized: invalid access token (https://api.tokenrouter.com/v1/responses)",
}
TEST_NOISE = [
    "  ✓ returns 401 Unauthorized when the header is missing",
    "FAIL test_rejects_invalid_api_key (tests/test_auth.py)",
    "expect(res.status).toBe(401)",
    "AssertionError: 'unauthorized' != 'forbidden'",
    "def check_api_key(key): raise ValueError('invalid api key')",
    "Error: Request failed with status code 401",
]


class Patterns(unittest.TestCase):
    def test_real_cli_errors_match(self):
        for name, line in REAL_ERRORS.items():
            with self.subTest(name=name):
                self.assertTrue(worker_health.auth_error(f"working...\n{line}\n> "), line)

    def test_test_output_does_not_match(self):
        self.assertEqual(worker_health.auth_error("\n".join(TEST_NOISE)), "")

    def test_only_the_tail_counts(self):
        text = REAL_ERRORS["codex expired key"] + "\n" + "\n".join(f"line {i}" for i in range(40))
        self.assertEqual(worker_health.auth_error(text), "")

    def test_keys_are_redacted(self):
        line = worker_health.auth_error("Incorrect API key provided: sk-proj-abcdefghijklmnopqrstuvwxyz0123456789.")
        self.assertNotIn("abcdefghijklmnop", line)
        self.assertIn("[redacted]", line)

    def test_json_output_is_flattened(self):
        raw = json.dumps({"ok": True, "result": {"lines": ["starting", REAL_ERRORS["codex expired key"]]}})
        self.assertIn("API key has expired", worker_health.output_text(raw))
        self.assertEqual(worker_health.output_text("plain\ntext"), "plain\ntext")


class StopReason(unittest.TestCase):
    def test_reads_stop_values_anywhere(self):
        self.assertEqual(worker_health.stop_reason(json.dumps({"ok": True, "result": {"worker": {"stopReason": "errored"}}})), "errored")
        self.assertEqual(worker_health.stop_reason(json.dumps({"result": {"status": "Exited"}})), "exited")

    def test_running_or_unreadable_is_not_stopped(self):
        self.assertEqual(worker_health.stop_reason(json.dumps({"result": {"status": "running", "stopReason": None}})), "")
        self.assertEqual(worker_health.stop_reason("not json"), "")
        self.assertEqual(worker_health.stop_reason(""), "")


class AuthCooldownPick(unittest.TestCase):
    def test_a_failed_key_is_the_last_provider_tried(self):
        later = "2999-01-01T00:00:00+00:00"
        usage = {"anthropic": {"auth_until": later}, "openai": {"quota_until": later}}
        cands = [{"agent": "a1", "provider": "anthropic", "tier": 4}, {"agent": "a2", "provider": "openai", "tier": 4}]
        groups = [["anthropic", "openai"], []]
        self.assertEqual(dispatch.pick_best_candidate(cands, 4, groups, usage)["agent"], "a2")
        usage["openai"] = {"auth_until": later}
        self.assertIn(dispatch.pick_best_candidate(cands, 4, groups, usage)["agent"], ("a1", "a2"))


class Watch(unittest.TestCase):
    def setUp(self):
        self.now = 0.0
        self.out = ""

    def watch(self, settle=90, idle=600):
        return worker_health.WorkerWatch(lambda: self.out, settle, idle, clock=lambda: self.now)

    def test_auth_line_must_stay(self):
        w = self.watch()
        self.out = "thinking\n" + REAL_ERRORS["codex expired key"]
        self.assertIsNone(w.poll())
        self.now = 60
        self.out += "\nReconnecting... 2/5"
        self.assertIsNone(w.poll())
        self.now = 95
        found = w.poll()
        self.assertEqual(found[0], "auth")
        self.assertIn("API key has expired", found[1])

    def test_auth_line_that_scrolls_away_resets(self):
        w = self.watch()
        self.out = REAL_ERRORS["gemini key"]
        w.poll()
        self.now = 50
        self.out += "\n" + "\n".join(f"test {i} ok" for i in range(30))
        self.assertIsNone(w.poll())
        self.now = 200
        self.assertIsNone(w.poll())

    def test_idle_ignores_spinner_timer(self):
        w = self.watch(idle=600)
        self.out = "Working (12s)"
        w.poll()
        self.now = 300
        self.out = "Working (312s)"
        self.assertIsNone(w.poll())
        self.now = 601
        self.out = "Working (613s)"
        self.assertEqual(w.poll()[0], "idle")

    def test_progress_resets_idle(self):
        w = self.watch(idle=600)
        self.out = "step 1"
        w.poll()
        self.now = 500
        self.out = "step 1\nstep 2"
        self.assertIsNone(w.poll())
        self.now = 900
        self.assertIsNone(w.poll())

    def test_failed_reads_never_count(self):
        w = self.watch(settle=0, idle=1)
        self.out = ""
        for self.now in (0, 100, 10_000):
            self.assertIsNone(w.poll())

    def test_orca_stop_needs_two_polls(self):
        shows = iter(['{"status": "errored"}', '{"status": "running"}', '{"status": "errored"}', '{"status": "errored"}'])
        w = worker_health.WorkerWatch(lambda: "x", 90, 0, clock=lambda: self.now, show=lambda: next(shows))
        self.assertIsNone(w.poll())
        self.assertIsNone(w.poll())
        self.assertIsNone(w.poll())
        self.assertEqual(w.poll(), ("stopped", "errored"))

    def test_disabled(self):
        w = self.watch(settle=-1, idle=0)
        self.out = REAL_ERRORS["claude login"]
        for self.now in (0, 10_000):
            self.assertIsNone(w.poll())


FAKE_ORCA = textwrap.dedent('''\
    #!/usr/bin/env python3
    import json, os, subprocess, sys, time
    from pathlib import Path
    args = sys.argv[1:]
    box = Path(os.environ["FAKE_BOX"])
    def opt(name):
        return args[args.index(name) + 1] if name in args else ""
    if args[:2] == ["orchestration", "worker-start"]:
        agent = opt("--agent")
        role = opt("--task-title").split()[0]
        n = len(list(box.glob("start_*"))) + 1
        did = f"d{n}_{agent}"
        (box / f"start_{n}").write_text(agent)
        mode = os.environ.get("FAKE_MODE_" + agent, "ok")
        if mode == "start_fail":
            print("Error: 401 Unauthorized: This API key has expired.", file=sys.stderr)
            sys.exit(1)
        if mode.startswith("errored"):
            (box / f"show_{did}").write_text(json.dumps({"ok": True, "result": {"worker": {"status": "stopped", "stopReason": "errored"}}}))
            text = "unexpected status 401 Unauthorized: invalid API key (api.tokenrouter.com)" if mode == "errored_auth" else "panic: something broke"
            (box / f"out_{did}").write_text("Reading the handoff...\\n" + text)
        elif mode == "hang_auth":
            (box / f"out_{did}").write_text("Reading the handoff...\\nERROR: unexpected status 401 Unauthorized: This API key has expired.\\n> ")
        elif mode == "silent":
            (box / f"out_{did}").write_text("Working (3s)")
        else:
            (box / f"out_{did}").write_text("\\n".join([
                "Running tests",
                "  ✓ returns 401 Unauthorized when the header is missing",
                "FAIL test_rejects_invalid_api_key (tests/test_auth.py)",
            ]))
            subprocess.Popen([sys.executable, os.environ["FAKE_WORKER"], role], start_new_session=True,
                             stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                             env=dict(os.environ, FAKE_DELAY=os.environ.get("FAKE_DELAY", "0")))
        print(json.dumps({"ok": True, "result": {"dispatchId": did}}))
        sys.exit(0)
    if args[:2] == ["orchestration", "worker-read"]:
        out = box / f"out_{opt('--dispatch')}"
        print(json.dumps({"ok": True, "result": {"output": out.read_text() if out.exists() else ""}}))
        sys.exit(0)
    if args[:2] == ["orchestration", "worker-show"]:
        show = box / f"show_{opt('--dispatch')}"
        print(show.read_text() if show.exists() else json.dumps({"ok": True, "result": {"worker": {"status": "running"}}}))
        sys.exit(0)
    if args[:2] == ["orchestration", "worker-stop"]:
        (box / f"stopped_{opt('--dispatch')}").write_text("1")
        print(json.dumps({"ok": True}))
        sys.exit(0)
    if args[:2] == ["orchestration", "check"]:
        print("{}")
        sys.exit(0)
    sys.exit(1)
''')

FAKE_WORKER = textwrap.dedent('''\
    import os, sys, time
    from pathlib import Path
    role = sys.argv[1]
    time.sleep(float(os.environ.get("FAKE_DELAY", "0")))
    if role == "implement":
        Path("src").mkdir(exist_ok=True)
        Path("src/a.js").write_text("export const a = 1;\\n")
    heading = "## IMPLEMENTATION REPORT" if role == "implement" else "## AUDIT VERDICT"
    first = "Done." if role == "implement" else "AUDIT PASSED"
    with Path(os.environ["FAKE_HANDOFF"]).open("a") as fh:
        fh.write(f"\\n{heading}\\n{first}\\n")
''')


class Dispatch(unittest.TestCase):
    """a1 runs on `claude` (anthropic) and is picked first; a2 runs on `codex` (openai)."""

    def setUp(self):
        self.r = Repo()
        self.box = self.r.root / "box"
        self.box.mkdir()
        orca = self.r.root / "bin" / "orca"
        orca.write_text(FAKE_ORCA)
        (self.r.root / "fake_worker.py").write_text(FAKE_WORKER)
        routing = json.loads((self.r.repo / ".agents" / "routing.json").read_text())
        routing.update(auth_settle_seconds=0.5, worker_idle_minutes=0)
        (self.r.repo / ".agents" / "routing.json").write_text(json.dumps(routing))
        self.r.git("commit", "-qam", "fast watch")
        self.r.env["FAKE_BOX"] = str(self.box)

    def tearDown(self):
        self.r.close()

    def starts(self):
        return [p.read_text() for p in sorted(self.box.glob("start_*"))]

    def stopped(self):
        return sorted(p.name[len("stopped_"):] for p in self.box.glob("stopped_*"))

    def usage(self):
        return json.loads((self.r.repo / ".git" / "aidlc-state" / "usage.json").read_text())["providers"]

    def history(self):
        return json.loads(self.r.state.read_text())["history"]

    def lock(self):
        return self.r.repo / ".git" / "aidlc-dispatch.lock"

    def test_hung_worker_with_expired_key_moves_to_another_provider(self):
        rc, out = self.r.dispatch("implement", FAKE_MODE_claude="hang_auth")
        self.assertEqual(rc, 0, out)
        self.assertEqual(self.starts(), ["claude", "codex"])
        self.assertEqual(self.stopped(), ["d1_claude"])
        self.assertIn("Credentials failed on 'anthropic'", out)
        self.assertIn("auth_until", self.usage()["anthropic"])
        self.assertIn("API key has expired", self.usage()["anthropic"]["auth_error"])
        self.assertNotIn("quota_until", self.usage()["anthropic"])
        events = [e for e in self.history() if e["event"] == "auth_error"]
        self.assertEqual([(e["provider"], e["agent"], e["role"]) for e in events], [("anthropic", "a1", "implement")])
        self.assertEqual(json.loads(self.r.state.read_text())["failures"], 0)
        self.assertFalse(self.lock().exists())

    def findings(self):
        path = self.r.repo / ".git" / "aidlc-state" / "findings.jsonl"
        return [json.loads(line)["kind"] for line in path.read_text().splitlines()] if path.exists() else []

    def test_bad_key_outlives_cleanup_in_findings(self):
        self.assertEqual(self.r.dispatch("implement", FAKE_MODE_claude="hang_auth")[0], 0)
        self.assertEqual(self.r.run(".agents/scripts/dispatch.py", "--cleanup", "--handoff", str(self.r.handoff))[0], 0)
        self.assertEqual(self.findings(), ["worker:auth:anthropic"])

    def test_worker_orca_reports_errored_is_not_waited_on(self):
        start = time.monotonic()
        rc, out = self.r.dispatch("implement", FAKE_MODE_claude="errored")
        self.assertEqual(rc, 1, out)
        self.assertLess(time.monotonic() - start, 30)
        self.assertIn("Orca reports the worker stopped (errored)", out)
        self.assertIn("panic: something broke", out)
        self.assertEqual(self.starts(), ["claude"])
        self.assertEqual(self.findings(), ["worker:errored:anthropic"])

    def test_errored_worker_with_gateway_401_moves_on(self):
        rc, out = self.r.dispatch("implement", FAKE_MODE_claude="errored_auth")
        self.assertEqual(rc, 0, out)
        self.assertEqual(self.starts(), ["claude", "codex"])
        self.assertIn("tokenrouter", out)

    def test_start_error_with_bad_key_moves_on(self):
        rc, out = self.r.dispatch("implement", FAKE_MODE_claude="start_fail")
        self.assertEqual(rc, 0, out)
        self.assertEqual(self.starts(), ["claude", "codex"])

    def test_every_provider_bad_exits_9_and_names_them(self):
        rc, out = self.r.dispatch("implement", FAKE_MODE_claude="hang_auth", FAKE_MODE_codex="start_fail")
        self.assertEqual(rc, 9, out)
        self.assertIn("anthropic:", out)
        self.assertIn("openai:", out)
        self.assertIn("codex login", out)
        self.assertIn("--clear-cooldown", out)
        self.assertFalse(self.lock().exists())

    def test_auditor_with_bad_key_falls_back_without_self_audit(self):
        self.assertEqual(self.r.dispatch("implement")[0], 0)
        # a1 implemented; the only other provider's auditor has a bad key, and a1 never audits itself.
        rc, out = self.r.dispatch("audit", FAKE_MODE_codex="hang_auth")
        self.assertEqual(rc, 9, out)
        self.assertIn("never audits its own work", out)
        self.assertEqual(self.starts(), ["claude", "codex"])
        self.assertEqual(self.stopped(), ["d2_codex"])

    def test_named_agent_does_not_switch(self):
        rc, out = self.r.run(".agents/scripts/dispatch.py", "--role", "implement", "--handoff", str(self.r.handoff),
                             "--agent", "a1", FAKE_MODE_claude="hang_auth")
        self.assertEqual(rc, 9, out)
        self.assertEqual(self.starts(), ["claude"])
        self.assertIn("named with --agent", out)

    def test_cooldown_steers_the_next_ticket_and_can_be_cleared(self):
        self.assertEqual(self.r.dispatch("implement", FAKE_MODE_claude="hang_auth")[0], 0)
        rc, out = self.r.run(".agents/scripts/dispatch.py", "--clear-cooldown", "anthropic")
        self.assertEqual(rc, 0, out)
        self.assertNotIn("auth_until", self.usage()["anthropic"])
        rc, out = self.r.run(".agents/scripts/dispatch.py", "--clear-cooldown", "anthropic")
        self.assertIn("had no cooldown", out)

    def test_test_output_quoting_errors_is_not_a_bad_key(self):
        rc, out = self.r.dispatch("implement", FAKE_DELAY="1.5")
        self.assertEqual(rc, 0, out)
        self.assertEqual(self.starts(), ["claude"])
        self.assertEqual(self.stopped(), [])

    def test_silent_worker_is_stopped(self):
        routing = json.loads((self.r.repo / ".agents" / "routing.json").read_text())
        routing["worker_idle_minutes"] = 0.01
        (self.r.repo / ".agents" / "routing.json").write_text(json.dumps(routing))
        self.r.git("commit", "-qam", "idle")
        rc, out = self.r.dispatch("implement", FAKE_MODE_claude="silent")
        self.assertEqual(rc, 1, out)
        self.assertIn("printed nothing new", out)
        self.assertEqual(self.stopped(), ["d1_claude"])
        self.assertIn("idle", [e.get("reason") for e in self.history()])
        self.assertFalse(self.lock().exists())

    def test_killed_dispatch_stops_its_worker_and_releases_the_lock(self):
        proc = subprocess.Popen(
            [sys.executable, ".agents/scripts/dispatch.py", "--role", "implement", "--handoff", str(self.r.handoff)],
            cwd=self.r.repo, env=dict(self.r.env, FAKE_MODE_claude="silent"), stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
        )
        deadline = time.monotonic() + 20
        while not list(self.box.glob("out_*")) and time.monotonic() < deadline:
            time.sleep(0.1)
        time.sleep(0.5)
        proc.send_signal(signal.SIGTERM)
        out, _ = proc.communicate(timeout=30)
        self.assertEqual(proc.returncode, 128 + signal.SIGTERM, out)
        self.assertEqual(self.stopped(), ["d1_claude"])
        self.assertFalse(self.lock().exists())
        self.assertIn(f"signal {int(signal.SIGTERM)}", [e.get("reason") for e in self.history()])
        ledger = model_ledger.read(self.r.repo / ".git" / "aidlc-state" / "model_ledger.jsonl")
        self.assertEqual([(x["outcome"], x["exit"]) for x in ledger], [("interrupted", 128 + signal.SIGTERM)])


if __name__ == "__main__":
    unittest.main(verbosity=1)
