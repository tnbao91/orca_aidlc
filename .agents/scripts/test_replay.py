"""Recording mode and replay (orca_record.py, orca_replay.py, dispatch.py).

Run from the repo root: python3 .agents/scripts/test_replay.py
A run against the fake `orca` of test_worker_health.py is recorded, then checked with today's parsers and
replayed in a fresh repo with orca_replay.py standing in for `orca`. Recordings dropped into
.agents/scripts/fixtures/recordings/ (real runs, reviewed before committing) are checked too.
"""
import json
import stat
import sys
import textwrap
import unittest
from pathlib import Path

sys.dont_write_bytecode = True
HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import orca_record  # noqa: E402
import orca_replay  # noqa: E402
from test_state import Repo  # noqa: E402
from test_worker_health import FAKE_ORCA, FAKE_WORKER  # noqa: E402

FIXTURES = HERE / "fixtures" / "recordings"


def recorded_repo() -> Repo:
    r = Repo()
    box = r.root / "box"
    box.mkdir()
    (r.root / "bin" / "orca").write_text(FAKE_ORCA)
    (r.root / "fake_worker.py").write_text(FAKE_WORKER)
    routing = json.loads((r.repo / ".agents" / "routing.json").read_text())
    routing.update(auth_settle_seconds=0.5, worker_idle_minutes=0)
    (r.repo / ".agents" / "routing.json").write_text(json.dumps(routing))
    r.git("commit", "-qam", "fast watch")
    r.env["FAKE_BOX"] = str(box)
    return r


def recordings(r: Repo) -> list[Path]:
    return sorted((r.repo / ".git" / "aidlc-state" / "runs").glob("*/*.jsonl"), key=lambda p: p.name)


class Redact(unittest.TestCase):
    def test_secrets_are_cut_and_json_stays_valid(self):
        raw = json.dumps({
            "apiKey": "abc123def456", "headers": {"Authorization": "Bearer abcdefghijklmnopqrstuv"},
            "env": "OPENAI_API_KEY=sk-proj-abcdefghijklmnopqrstuvwxyz OTHER=1",
            "gemini": "AIzaSyA1234567890abcdefghijklmnop", "user": "bao@example.com",
            "dispatchId": "d1_claude", "uuid": "3f2b9c1e-8d4a-4b7e-9c2f-1a2b3c4d5e6f",
            "usage": {"inputTokens": 1234, "outputTokens": 56},
        })
        out = orca_record.redact(raw)
        data = json.loads(out)
        for secret in ("abc123def456", "abcdefghijklmnopqrstuv", "sk-proj-abcdefghijklm", "AIzaSyA1234567890", "bao@example.com"):
            self.assertNotIn(secret, out)
        self.assertEqual(data["dispatchId"], "d1_claude")
        self.assertEqual(data["uuid"], "3f2b9c1e-8d4a-4b7e-9c2f-1a2b3c4d5e6f")
        self.assertEqual(data["usage"], {"inputTokens": 1234, "outputTokens": 56})
        self.assertIn("OTHER=1", data["env"])

    def test_repeated_output_is_stored_once(self):
        r = Repo()
        self.addCleanup(r.close)
        import os
        old = Path.cwd()
        os.chdir(r.repo)
        self.addCleanup(os.chdir, old)
        rec = orca_record.start("s_t_T01", "implement")
        argv = [sys.executable, "-c", "print('{\"result\": {\"output\": \"same\"}}')"]
        orca_record.run(argv)
        rec.derived(has_text=True)
        orca_record.run(argv)
        rec.derived(has_text=True)
        orca_record.stop(0)
        events = orca_record.read(rec.path)
        calls = [e for e in events if e["type"] == "call"]
        self.assertIn("stdout", calls[0])
        self.assertEqual(calls[1]["same_stdout_as"], calls[0]["seq"])
        self.assertEqual(orca_record.stdout_of(events, calls[1]), calls[0]["stdout"])
        self.assertEqual([e["of"] for e in events if e["type"] == "derived"], [calls[0]["seq"]])
        self.assertEqual(events[-1], {"type": "end", "t": events[-1]["t"], "exit": 0, "calls": 2})


class Recording(unittest.TestCase):
    def setUp(self):
        self.r = recorded_repo()

    def tearDown(self):
        self.r.close()

    def test_a_ticket_run_is_recorded(self):
        self.assertEqual(self.r.dispatch("implement")[0], 0)
        self.assertEqual(self.r.dispatch("audit")[0], 0)
        files = recordings(self.r)
        self.assertEqual([f.name.split("_")[1] for f in files], ["implement", "audit"])
        events = orca_record.read(files[0])
        kinds = [e["type"] for e in events]
        self.assertEqual(kinds[0], "run")
        self.assertEqual(events[0]["ticket"], "s_t_T01")
        self.assertIn("state", kinds)
        start = next(e for e in events if e["type"] == "call" and "worker-start" in e["argv"])
        self.assertEqual(start["exit"], 0)
        end = next(e for e in events if e["type"] == "worker_end")
        self.assertEqual(end["files"], {"src/a.js": "export const a = 1;\n"})
        self.assertIn("## IMPLEMENTATION REPORT", end["report_added"])
        self.assertEqual(events[-1]["exit"], 0)
        audit_end = next(e for e in orca_record.read(files[1]) if e["type"] == "worker_end")
        self.assertNotIn("files", audit_end)
        self.assertIn("AUDIT PASSED", audit_end["report_added"])

    def test_recordings_check_clean(self):
        self.assertEqual(self.r.dispatch("implement", FAKE_MODE_claude="hang_auth")[0], 0)
        self.assertEqual(self.r.dispatch("audit")[0], 0)
        for f in recordings(self.r):
            self.assertEqual(orca_replay.check(f), [], f)
        events = orca_record.read(recordings(self.r)[0])
        self.assertTrue(any(e.get("auth_line") for e in events if e["type"] == "derived"))

    def test_check_catches_a_parser_that_reads_differently(self):
        self.assertEqual(self.r.dispatch("implement")[0], 0)
        path = recordings(self.r)[0]
        lines = []
        for line in path.read_text().splitlines():
            event = json.loads(line)
            if event["type"] == "derived" and "dispatch_id" in event:
                event["dispatch_id"] = "something-else"
            lines.append(json.dumps(event))
        path.write_text("\n".join(lines) + "\n")
        self.assertTrue(any("dispatch id was" in p for p in orca_replay.check(path)))
        rc, out = self.r.run(".agents/scripts/orca_replay.py", "--check", str(path))
        self.assertEqual(rc, 1, out)
        self.assertIn("FAIL", out)

    def test_shapes_lists_key_paths(self):
        self.assertEqual(self.r.dispatch("implement", FAKE_MODE_claude="errored")[0], 1)
        found = orca_replay.shapes(recordings(self.r)[0])
        self.assertIn("result.dispatchId", found["orchestration worker-start"])
        self.assertIn("result.worker.stopReason", found["orchestration worker-show"])
        self.assertIn("result.output", found["orchestration worker-read"])

    def test_off_by_flag_or_routing(self):
        self.assertEqual(self.r.run(".agents/scripts/dispatch.py", "--role", "implement", "--handoff", str(self.r.handoff), "--no-record")[0], 0)
        self.assertEqual(recordings(self.r), [])
        routing = json.loads((self.r.repo / ".agents" / "routing.json").read_text())
        routing["record_runs"] = False
        (self.r.repo / ".agents" / "routing.json").write_text(json.dumps(routing))
        self.assertEqual(self.r.dispatch("audit")[0], 0)
        self.assertEqual(recordings(self.r), [])

    def test_only_the_newest_runs_are_kept(self):
        routing = json.loads((self.r.repo / ".agents" / "routing.json").read_text())
        routing["record_keep_runs"] = 1
        (self.r.repo / ".agents" / "routing.json").write_text(json.dumps(routing))
        self.r.git("commit", "-qam", "keep 1")
        self.assertEqual(self.r.dispatch("implement")[0], 0)
        self.assertEqual(self.r.dispatch("audit")[0], 0)
        self.assertEqual([f.name.split("_")[1] for f in recordings(self.r)], ["audit"])


class Replay(unittest.TestCase):
    """A recorded ticket, replayed in a fresh repo with orca_replay.py as `orca`, ends the same way."""

    def test_replayed_ticket_passes_again(self):
        source = recorded_repo()
        self.addCleanup(source.close)
        self.assertEqual(source.dispatch("implement")[0], 0)
        self.assertEqual(source.dispatch("audit")[0], 0)
        impl, audit = recordings(source)

        r = Repo()
        self.addCleanup(r.close)
        orca = r.root / "bin" / "orca"
        orca.write_text(textwrap.dedent(f'''\
            #!/usr/bin/env python3
            import os, sys
            script = {str(r.repo / ".agents" / "scripts" / "orca_replay.py")!r}
            os.execv(sys.executable, [sys.executable, script, "--serve", *sys.argv[1:]])
        '''))
        orca.chmod(orca.stat().st_mode | stat.S_IEXEC)
        state = str(r.root / "replay")
        rc, out = r.run(".agents/scripts/dispatch.py", "--role", "implement", "--handoff", str(r.handoff), "--no-record",
                        AIDLC_REPLAY_FILE=str(impl), AIDLC_REPLAY_STATE=state + "_impl")
        self.assertEqual(rc, 0, out)
        self.assertEqual((r.repo / "src" / "a.js").read_text(), "export const a = 1;\n")
        rc, out = r.run(".agents/scripts/dispatch.py", "--role", "audit", "--handoff", str(r.handoff), "--no-record",
                        AIDLC_REPLAY_FILE=str(audit), AIDLC_REPLAY_STATE=state + "_audit")
        self.assertEqual(rc, 0, out)
        self.assertIn("AUDIT PASSED", out)

    def test_redo_worker_refuses_path_traversal_and_redacts_secrets(self):
        events = [
            {"type": "derived", "of": 1, "dispatch_id": "d-1"},
            {"type": "worker_end", "dispatch": "d-1", "files": {"../outside.txt": "nope"}},
        ]
        with self.assertRaises(ValueError):
            orca_replay.redo_worker(events, 1)
        self.assertEqual(orca_replay.check(Path("/nonexistent/recording.jsonl"))[0][:25], "cannot read the recording")
        text = 'API_KEY="my-secret-value" AKIAIOSFODNN7EXAMPLE https://alice:hunter2@example.com'
        red = orca_record.redact(text)
        self.assertNotIn("my-secret-value", red)
        self.assertNotIn("AKIAIOSFODNN7EXAMPLE", red)
        self.assertNotIn("hunter2", red)
        self.assertEqual(orca_record._redact_tree({"aws_secret_access_key": "topsecret"}), {"aws_secret_access_key": "[redacted]"})


class Fixtures(unittest.TestCase):
    def test_real_recordings_still_read_the_same(self):
        files = sorted(FIXTURES.glob("*.jsonl")) if FIXTURES.exists() else []
        if not files:
            self.skipTest("no recordings in fixtures/recordings yet")
        for f in files:
            with self.subTest(recording=f.name):
                self.assertEqual(orca_replay.check(f), [])


if __name__ == "__main__":
    unittest.main(verbosity=1)
