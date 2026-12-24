"""The hung T-02 run, rebuilt with the JSON shapes real Orca printed (worker_health.py, dispatch.py, orca_usage.py,
orca_record.py, orca_replay.py, model_ledger.py).

What happened (Dec 25, real Mac run): the spec review went to a Codex agent whose key had expired. Codex printed
"401 Unauthorized: This API key has expired" about 22 s in and sat there. Dispatch kept polling until a person killed
it at 337 s, because
  1. it flattened worker-read's whole JSON and looked at the last 20 lines, while Orca puts ~40 metadata values
     after the screen text in `result.terminal.tail`;
  2. it waited only for worker_done, though Orca had sent the Run an `escalation` (stopReason "errored");
  3. `orca account list` had said Codex was not signed in, and nobody was told;
  4. the kill left no line in the model ledger;
  5. the recording held "\\n@pytest.mark.parametrize" turned into an "email", which broke its JSON;
  6. `orca_replay.py --check` passed that recording anyway.

Run from the repo root: python3 .agents/scripts/test_orca_shapes.py
Uses a fake `orca` on PATH that answers in Orca's real shapes; nothing here calls the real Orca.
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

import model_ledger  # noqa: E402
import orca_record  # noqa: E402
import orca_replay  # noqa: E402
import worker_health  # noqa: E402
from orca_usage import not_signed_in  # noqa: E402
from test_state import Repo  # noqa: E402
from test_worker_health import FAKE_WORKER  # noqa: E402

EXPIRED = ("■ unexpected status 401 Unauthorized: This API key has expired. Create a new key or update your key "
           "configuration., url: https://api.tokenrouter.com/v1/responses")
CODEX_SCREEN = [
    "╭──────────────────────────────────────────────╮",
    "│ >_ OpenAI Codex (v0.0.0)                     │",
    "│ model: gpt-test   directory: ~/my-game       │",
    "╰──────────────────────────────────────────────╯",
    "› Read .agents/handoff_s_t_T01.md and docs/ARCHITECTURE.md ...",
    "• Working (3s • esc to interrupt)",
    EXPIRED,
    "",
    "› Explain this codebase",
    "",
    "  ? for shortcuts                       100% context left",
]


def metadata(did: str) -> dict:
    """About forty values Orca prints after the screen: states, ids, times and a few with spaces."""
    meta = {
        "dispatchId": did, "taskId": "task_8f2c", "runId": "run_51aa", "handle": "term_7d1e", "agent": "codex",
        "model": "gpt-test", "taskTitle": "review s_t_T01", "worktree": "current worktree", "state": "ready",
        "stage": "input_accepted", "liveness": "live", "activity": "working", "terminalState": "active",
        "startedAt": "2026-12-24T18:18:02Z", "updatedAt": "2026-12-24T18:23:39Z",
    }
    meta.update({f"field{i}": f"value {i}" if i % 3 == 0 else f"v{i}" for i in range(25)})
    return meta


def worker_read(did: str, lines: list[str], source: str = "terminal") -> dict:
    result = {"source": source, "status": {"liveness": "live", "terminal": "running"}}
    if source == "terminal":
        result["terminal"] = {"tail": lines}
    else:
        result["transcript"] = {"messages": [{"role": "assistant", "blocks": [{"type": "text", "text": ln} for ln in lines]}]}
    result["projection"] = {"stage": {"activity": "working"}, "outcome": "in_progress"}
    result.update(metadata(did))
    return {"id": "req_1", "ok": True, "result": result}


def worker_show(did: str) -> dict:
    return {"id": "req_2", "ok": True, "result": {**metadata(did), "state": "ready", "stage": "input_accepted",
                                                   "liveness": "live", "activity": "idle", "terminalState": "active"}}


def escalation(did: str, body: str, stop: str = "errored", **facts) -> dict:
    payload = {"taskId": "task_8f2c", "dispatchId": did, "handle": "term_7d1e", "stopReason": stop, **facts}
    return {"id": f"msg_stop_{did}", "run_id": "run_51aa", "from_handle": "term_7d1e", "to_handle": "run:run_51aa",
            "type": "escalation", "priority": "high", "read": 0,
            "subject": 'Worker stopped on an error without reporting: "review s_t_T01" (task_8f2c)',
            "body": body, "payload": json.dumps(payload)}


ACCOUNT_LIST = {"id": "req_3", "ok": True, "result": {
    "claude": {"accounts": [], "activeAccountId": None, "systemDefault": {"hasAuth": True}},
    "codex": {"accounts": [], "activeAccountId": None, "systemDefault": {"hasAuth": False}},
    "rateLimits": {
        "claude": {"provider": "claude", "session": {"usedPercent": 10, "resetsAt": 4102444800000}, "status": "ok", "error": None},
        "codex": {"provider": "codex", "session": None, "weekly": None, "error": "Codex not signed in", "status": "unavailable"},
    },
}}

FAKE_ORCA = textwrap.dedent('''\
    #!/usr/bin/env python3
    import json, os, subprocess, sys
    from pathlib import Path
    sys.path.insert(0, os.environ["SHAPES_DIR"])
    import test_orca_shapes as S
    args = sys.argv[1:]
    box = Path(os.environ["FAKE_BOX"])
    def opt(name):
        return args[args.index(name) + 1] if name in args else ""
    def mode_of(did):
        return os.environ.get("FAKE_MODE_" + did.split("_", 1)[1], "ok")
    if args[:2] == ["account", "list"]:
        if os.environ.get("FAKE_ACCOUNTS"):
            print(json.dumps(S.ACCOUNT_LIST))
            sys.exit(0)
        sys.exit(1)
    if args[:2] == ["orchestration", "worker-start"]:
        agent = opt("--agent")
        role = opt("--task-title").split()[0]
        n = len(list(box.glob("start_*"))) + 1
        did = f"d{n}_{agent}"
        (box / f"start_{n}").write_text(agent)
        if mode_of(did) == "ok":
            subprocess.Popen([sys.executable, os.environ["FAKE_WORKER"], role], start_new_session=True,
                             stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=dict(os.environ, FAKE_DELAY="0.3"))
        print(json.dumps({"id": "req_0", "ok": True, "result": {"dispatchId": did, "taskId": "task_8f2c"}}))
        sys.exit(0)
    if args[:2] == ["orchestration", "worker-read"]:
        did = opt("--dispatch")
        mode = mode_of(did)
        if mode == "t02":
            print(json.dumps(S.worker_read(did, S.CODEX_SCREEN)))
        elif mode.startswith("escalate"):
            print(json.dumps(S.worker_read(did, ["Reading the handoff.", "Thinking about the spec."], "transcript")))
        elif mode == "silent":
            print(json.dumps(S.worker_read(did, ["• Working (3s • esc to interrupt)"])))
        else:
            print(json.dumps(S.worker_read(did, ["Running tests", "  ✓ returns 401 Unauthorized when the header is missing"])))
        sys.exit(0)
    if args[:2] == ["orchestration", "worker-show"]:
        print(json.dumps(S.worker_show(opt("--dispatch"))))
        sys.exit(0)
    if args[:2] == ["orchestration", "worker-stop"]:
        (box / f"stopped_{opt('--dispatch')}").write_text("1")
        print(json.dumps({"ok": True, "result": {}}))
        sys.exit(0)
    if args[:2] == ["orchestration", "check"]:
        (box / "check_types").write_text(opt("--types"))
        messages = [S.escalation("d9_other", S.EXPIRED)]  # another dispatch's mail is never ours
        for p in sorted(box.glob("start_*")):
            did = f"d{p.name.split('_')[1]}_{p.read_text()}"
            mode = mode_of(did)
            if mode == "escalate_auth":
                messages.append(S.escalation(did, "Last output:\\n" + S.EXPIRED))
            elif mode == "escalate_panic":
                messages.append(S.escalation(did, "Last output:\\npanic: something broke"))
            elif mode == "escalate_signin":
                messages.append(S.escalation(did, "Codex is not signed in.", failureKind="notSignedIn",
                                             error="Codex is not signed in."))
        print(json.dumps({"id": "req_4", "ok": True, "result": {"messages": messages, "count": len(messages)}}))
        sys.exit(0)
    sys.exit(1)
''')


class Shapes(unittest.TestCase):
    def test_error_buried_under_metadata_is_found(self):
        raw = json.dumps(worker_read("d1_codex", CODEX_SCREEN))
        flat = []
        stack = [json.loads(raw)]
        while stack:
            node = stack.pop()
            if isinstance(node, str):
                flat.append(node)
            elif isinstance(node, dict):
                stack.extend(reversed(list(node.values())))
            elif isinstance(node, list):
                stack.extend(reversed(node))
        # The old reading: every string, last 20 lines. The error sits well before them.
        self.assertGreater(len(flat) - flat.index(EXPIRED), worker_health.TAIL_LINES)
        text = worker_health.output_text(raw)
        self.assertEqual(text.splitlines()[-1].strip(), "? for shortcuts                       100% context left")
        self.assertIn("API key has expired", worker_health.auth_error(text))
        self.assertNotIn("input_accepted", text)

    def test_transcript_blocks_are_read(self):
        raw = json.dumps(worker_read("d1", ["step one", "Invalid API key · Please run /login"], "transcript"))
        self.assertIn("/login", worker_health.auth_error(worker_health.output_text(raw)))

    def test_other_json_drops_one_word_metadata(self):
        raw = json.dumps({"result": {"output": "doing work\n" + EXPIRED, **{f"k{i}": "ready" for i in range(40)}}})
        self.assertIn("API key has expired", worker_health.auth_error(worker_health.output_text(raw)))

    def test_escalation_for_this_dispatch_only(self):
        reply = json.dumps({"ok": True, "result": {"messages": [escalation("d2_x", EXPIRED)]}})
        self.assertEqual(worker_health.mail_for(reply, "d1_codex"), (False, None))
        done, esc = worker_health.mail_for(json.dumps({"result": {"messages": [escalation("d1_codex", EXPIRED)]}}), "d1_codex")
        self.assertFalse(done)
        self.assertEqual(esc["reason"], "errored")
        self.assertIn("API key has expired", worker_health.escalation_auth(esc))
        done, esc = worker_health.mail_for(json.dumps({"result": {"messages": [
            {"type": "worker_done", "payload": json.dumps({"dispatchId": "d1_codex"})}]}}), "d1_codex")
        self.assertEqual((done, esc), (True, None))
        # Old fake replies and plain text: the dispatch id anywhere counts as worker_done.
        self.assertEqual(worker_health.mail_for("{}", "d1"), (False, None))
        self.assertEqual(worker_health.mail_for("worker_done d1", "d1"), (True, None))

    def test_not_signed_in_is_read(self):
        found = not_signed_in(json.dumps(ACCOUNT_LIST))
        self.assertEqual(sorted(found), ["codex"])
        self.assertIn("not signed in", found["codex"])
        fixture = (HERE / "fixtures" / "orca_account_list.json").read_text()
        self.assertEqual(sorted(not_signed_in(fixture)), ["codex"])

    def test_pytest_decorator_is_not_an_email(self):
        reply = json.dumps(worker_read("d1", ["def test_x():", "\n@pytest.mark.parametrize(\"a\", [1, 2])", "mail bao@example.com"]))
        for redacted in (orca_record.redact(reply), orca_record.redact_output(reply)):
            data = json.loads(redacted)
            tail_ = data["result"]["terminal"]["tail"]
            self.assertEqual(tail_[1], "\n@pytest.mark.parametrize(\"a\", [1, 2])")
            self.assertEqual(tail_[2], "mail [email]")
        self.assertEqual(json.loads(orca_record.redact_output(json.dumps({"apiKey": "abc123def456"})))["apiKey"], "[redacted]")


def write_recording(path: Path, events: list[dict], raw_lines: list[str] = ()) -> Path:
    path.write_text("\n".join([json.dumps(e) for e in events] + list(raw_lines)) + "\n")
    return path


class ReplayCheck(unittest.TestCase):
    def setUp(self):
        import tempfile
        self.dir = Path(tempfile.mkdtemp(prefix="aidlc-shapes-"))

    def tearDown(self):
        import shutil
        shutil.rmtree(self.dir, ignore_errors=True)

    def t02(self, reacted: bool) -> list[dict]:
        """The hung run as dispatch recorded it: the old parser saw no error, nobody stopped the worker, no end."""
        did = "d1_codex"
        start = {"type": "call", "seq": 1, "t": 0.5, "argv": ["orca", "orchestration", "worker-start", "--json"], "exit": 0,
                 "stdout": json.dumps({"ok": True, "result": {"dispatchId": did}}), "ms": 900}
        read = {"type": "call", "seq": 2, "t": 30.0, "argv": ["orca", "orchestration", "worker-read", "--dispatch", did, "--limit", "200", "--json"],
                "exit": 0, "stdout": json.dumps(worker_read(did, CODEX_SCREEN)), "ms": 300}
        events = [{"type": "run", "ticket": "s_t_T02", "role": "review"}, start,
                  {"type": "derived", "of": 1, "dispatch_id": did}, read,
                  {"type": "derived", "of": 2, "has_text": True, "auth_line": "[old parser saw it]" if reacted else ""}]
        if reacted:
            events += [{"type": "call", "seq": 3, "t": 120.0, "argv": ["orca", "orchestration", "worker-stop", "--dispatch", did, "--json"],
                        "exit": 0, "stdout": "{}", "ms": 50},
                       {"type": "end", "exit": 0, "calls": 3}]
        return events

    def test_the_hung_t02_recording_fails(self):
        problems = orca_replay.check(write_recording(self.dir / "t02.jsonl", self.t02(False)))
        text = "\n".join(problems)
        self.assertIn("no end event", text)
        self.assertIn("credential error was ''", text)
        self.assertIn("dispatch d1_codex: a credential error shows from call 2", text)

    def test_a_reacting_run_passes(self):
        self.assertEqual(orca_replay.check(write_recording(self.dir / "ok.jsonl", self.t02(True))), [])

    def test_broken_json_fails(self):
        events = self.t02(True)
        events[3] = {**events[3], "stdout": '{"tail": ["\\[email](\\"a\\")"]}'}
        problems = orca_replay.check(write_recording(self.dir / "bad.jsonl", events, ['{"type": "call", "seq": 9, "stdout": "\\[e"}']))
        self.assertTrue(any("not valid JSON" in p and "call 2" in p for p in problems), problems)
        self.assertTrue(any("line(s) of the recording" in p for p in problems), problems)

    def test_cli_exit_code(self):
        path = write_recording(self.dir / "t02.jsonl", self.t02(False))
        res = subprocess.run([sys.executable, str(HERE / "orca_replay.py"), "--check", str(path)], capture_output=True, text=True)
        self.assertEqual(res.returncode, 1, res.stdout + res.stderr)
        self.assertIn("FAIL", res.stdout)


class HungT02(unittest.TestCase):
    """Dispatch against a fake Orca that answers like the real one did in T-02. a2 (codex) is picked first."""

    def setUp(self):
        self.r = Repo()
        self.box = self.r.root / "box"
        self.box.mkdir()
        orca = self.r.root / "bin" / "orca"
        orca.write_text(FAKE_ORCA)
        (self.r.root / "fake_worker.py").write_text(FAKE_WORKER)
        routing_path = self.r.repo / ".agents" / "routing.json"
        routing = json.loads(routing_path.read_text())
        routing.update(auth_settle_seconds=0.5, worker_idle_minutes=0,
                       provider_groups={"subscription": ["openai", "anthropic"], "payg": []})
        routing_path.write_text(json.dumps(routing))
        self.r.git("commit", "-qam", "codex first, fast watch")
        self.r.env.update(FAKE_BOX=str(self.box), SHAPES_DIR=str(HERE))

    def tearDown(self):
        self.r.close()

    def starts(self):
        return [p.read_text() for p in sorted(self.box.glob("start_*"))]

    def stopped(self):
        return sorted(p.name[len("stopped_"):] for p in self.box.glob("stopped_*"))

    def state_dir(self):
        return self.r.repo / ".git" / "aidlc-state"

    def ledger(self):
        return model_ledger.read(self.state_dir() / "model_ledger.jsonl")

    def findings(self):
        path = self.state_dir() / "findings.jsonl"
        return [json.loads(line)["kind"] for line in path.read_text().splitlines()] if path.exists() else []

    def recordings(self):
        return sorted((self.state_dir() / "runs").glob("*/*.jsonl"))

    def test_expired_key_under_metadata_moves_to_another_provider(self):
        started = time.monotonic()
        rc, out = self.r.dispatch("implement", FAKE_MODE_codex="t02")
        self.assertEqual(rc, 0, out)
        self.assertLess(time.monotonic() - started, 60)
        self.assertEqual(self.starts(), ["codex", "claude"])
        self.assertEqual(self.stopped(), ["d1_codex"])
        self.assertIn("Credentials failed on 'openai'", out)
        self.assertIn("API key has expired", out)
        self.assertEqual(self.box.joinpath("check_types").read_text(), "worker_done,escalation")
        self.assertEqual([(r["agent"], r["outcome"]) for r in self.ledger()], [("a2", "auth"), ("a1", "passed")])
        for rec in self.recordings():
            self.assertEqual(orca_replay.check(rec), [], rec)

    def test_orca_escalation_ends_the_wait_at_once(self):
        rc, out = self.r.dispatch("implement", FAKE_MODE_codex="escalate_auth")
        self.assertEqual(rc, 0, out)
        self.assertEqual(self.starts(), ["codex", "claude"])
        self.assertEqual(self.stopped(), ["d1_codex"])
        self.assertIn("Credentials failed on 'openai'", out)

    def test_orca_not_signed_in_escalation_counts_as_credentials(self):
        rc, out = self.r.dispatch("implement", FAKE_MODE_codex="escalate_signin")
        self.assertEqual(rc, 0, out)
        self.assertEqual(self.starts(), ["codex", "claude"])
        self.assertIn("not signed in", out)

    def test_orca_escalation_without_credentials_stops_with_its_reason(self):
        rc, out = self.r.dispatch("implement", FAKE_MODE_codex="escalate_panic")
        self.assertEqual(rc, 1, out)
        self.assertIn("Orca reports the worker stopped (escalation errored)", out)
        self.assertIn("panic: something broke", out)
        self.assertEqual(self.starts(), ["codex"])
        self.assertEqual(self.findings(), ["worker:escalation-errored:openai"])

    def test_no_provider_left_exits_9(self):
        rc, out = self.r.dispatch("implement", FAKE_MODE_codex="t02", FAKE_MODE_claude="escalate_auth")
        self.assertEqual(rc, 9, out)
        self.assertEqual(self.starts(), ["codex", "claude"])
        self.assertIn("openai:", out)
        self.assertIn("anthropic:", out)
        self.assertIn("codex login", out)

    def test_not_signed_in_is_a_warning_not_a_block(self):
        rc, out = self.r.dispatch("implement", FAKE_ACCOUNTS="1")
        self.assertEqual(rc, 0, out)
        self.assertEqual(self.starts(), ["codex"])
        self.assertEqual(out.count("says codex is not signed in"), 1, out)
        self.assertIn("worker:not-signed-in:openai", self.findings())
        self.assertIn("not signed in", self.ledger()[0]["signin_warning"])

    def test_sigkill_still_leaves_a_ledger_line(self):
        proc = subprocess.Popen(
            [sys.executable, ".agents/scripts/dispatch.py", "--role", "implement", "--handoff", str(self.r.handoff)],
            cwd=self.r.repo, env=dict(self.r.env, FAKE_MODE_codex="silent"), stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )
        deadline = time.monotonic() + 20
        while not list(self.box.glob("start_*")) and time.monotonic() < deadline:
            time.sleep(0.1)
        time.sleep(0.5)
        self.assertEqual([r["outcome"] for r in self.ledger()], ["running"])
        proc.send_signal(signal.SIGKILL)
        proc.wait(timeout=30)
        rows = self.ledger()
        self.assertEqual([(r["agent"], r["outcome"]) for r in rows], [("a2", "killed")])
        self.assertEqual(model_ledger.summarize(rows)[0]["problems"], {"killed": 1})
        problems = orca_replay.check(self.recordings()[0])
        self.assertTrue(any("no end event" in p for p in problems), problems)


if __name__ == "__main__":
    unittest.main(verbosity=1)
