"""Tests for worker proposals and the user's decisions on them (proposals.py and dispatch.py).

Run from the repo root: python3 .agents/scripts/test_proposals.py
Dispatch runs against a fake `orca` on PATH; nothing here calls the real Orca.
"""
import json
import sys
import textwrap
import unittest
from pathlib import Path

sys.dont_write_bytecode = True
HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import proposals
import test_state

WORKER = textwrap.dedent('''\
    import os, sys
    from pathlib import Path
    role = sys.argv[1]
    handoff = Path(os.environ["FAKE_HANDOFF"])
    if role == "implement":
        Path("src").mkdir(exist_ok=True)
        Path("src/a.js").write_text("export const a = 1;\\n")
        body = "## IMPLEMENTATION REPORT\\nDone.\\n### Proposals\\n- Use a lookup table instead of the switch; the spec asks for a switch.\\n  It halves the lines.\\n- Raise the line budget to 40 for this kind of ticket.\\n"
    else:
        body = "## AUDIT VERDICT\\nAUDIT PASSED\\n### Đề xuất\\n- Thêm test cho trường hợp rỗng.\\n"
    with handoff.open("a") as fh:
        fh.write("\\n" + body)
''')


class ExtractTest(unittest.TestCase):
    def test_latest_report_only(self):
        text = ("spec\n## IMPLEMENTATION REPORT\nold\n### Proposals\n- old idea\n## GATE FEEDBACK\nx\n"
                "## IMPLEMENTATION REPORT\nnew\n### Proposals\n1. new idea\n   continued\n2. second\n## AUDIT VERDICT\nAUDIT PASSED\n")
        self.assertEqual(proposals.extract(text, "## IMPLEMENTATION REPORT"), ["new idea continued", "second"])

    def test_none_and_missing(self):
        self.assertEqual(proposals.extract("## IMPLEMENTATION REPORT\nDone.\n", "## IMPLEMENTATION REPORT"), [])
        self.assertEqual(proposals.extract("## IMPLEMENTATION REPORT\n### Proposals\nNone.\n", "## IMPLEMENTATION REPORT"), [])

    def test_vietnamese_heading_and_clip(self):
        text = "## AUDIT VERDICT\nAUDIT PASSED\n### Đề xuất\n- " + "x" * 600 + "\n"
        items = proposals.extract(text, "## AUDIT VERDICT")
        self.assertEqual(len(items), 1)
        self.assertEqual(len(items[0]), proposals.MAX_CHARS)


class DispatchTest(unittest.TestCase):
    def setUp(self):
        self.r = test_state.Repo()
        (self.r.root / "fake_worker.py").write_text(WORKER)

    def tearDown(self):
        self.r.close()

    def test_proposals_are_printed_and_kept(self):
        rc, out = self.r.dispatch("implement")
        self.assertEqual(rc, 0, out)
        self.assertIn("[Proposal]   - Use a lookup table instead of the switch; the spec asks for a switch. It halves the lines.", out)
        rc, out = self.r.dispatch("audit")
        self.assertEqual(rc, 0, out)
        self.assertIn("Thêm test cho trường hợp rỗng.", out)
        rc, out = self.r.run(".agents/scripts/proposals.py", "--json")
        rows = json.loads(out)
        self.assertEqual([r["role"] for r in rows], ["implement", "implement", "audit"])
        events = [e["event"] for e in json.loads(self.r.state.read_text())["history"]]
        self.assertEqual(events.count("proposals"), 2)
        rc, out = self.r.gate()
        self.assertEqual(rc, 0, out)

    def proposals(self, *args):
        return self.r.run(".agents/scripts/proposals.py", *args)

    def cleanup(self):
        return self.r.run(".agents/scripts/dispatch.py", "--cleanup", "--handoff", str(self.r.handoff))

    def test_decisions_gate_cleanup(self):
        rc, out = self.r.dispatch("implement")
        self.assertEqual(rc, 0, out)
        self.assertIn("show them to the user before DONE", out)
        rc, out = self.r.dispatch("audit")
        self.assertEqual(rc, 0, out)
        self.assertIn("3 proposal(s) for this ticket wait for the user's decision", out)
        ids = [r["id"] for r in json.loads(self.proposals("--json")[1])]
        self.assertEqual(len(set(ids)), 3)

        rc, out = self.cleanup()
        self.assertEqual(rc, 1, out)
        self.assertIn("3 worker proposal(s) without the user's decision", out)
        self.assertIn(ids[0], out)
        self.assertTrue(self.r.state.exists())

        rc, out = self.proposals("--decide", ids[0], "--decision", "accepted", "--note", "use the lookup table")
        self.assertEqual(rc, 0, out)
        rc, out = self.proposals()
        self.assertNotIn(ids[0], out)
        self.assertIn(ids[1], out)
        self.assertIn("1 decided proposal(s) hidden", out)
        rows = json.loads(self.proposals("--all", "--json")[1])
        self.assertEqual([r["decision"] for r in rows], ["accepted", "", ""])
        self.assertEqual(rows[0]["note"], "use the lookup table")
        self.assertEqual(self.cleanup()[0], 1)

        rc, out = self.proposals("--decide", "all", "--ticket", "s_t_T01", "--decision", "rejected")
        self.assertEqual(rc, 0, out)
        self.assertIn("No proposals waiting for a decision.", self.proposals()[1])
        rows = json.loads(self.proposals("--all", "--json")[1])
        self.assertEqual([r["decision"] for r in rows], ["accepted", "rejected", "rejected"])
        rc, out = self.cleanup()
        self.assertEqual(rc, 0, out)
        self.assertFalse(self.r.state.exists())

    def test_decide_errors(self):
        self.assertEqual(self.r.dispatch("implement")[0], 0)
        rc, out = self.proposals("--decide", "pdeadbeef", "--decision", "accepted")
        self.assertNotEqual(rc, 0)
        self.assertIn("No proposal with id pdeadbeef", out)
        rc, out = self.proposals("--decide", "all", "--decision", "accepted")
        self.assertNotEqual(rc, 0)
        self.assertIn("needs --ticket", out)
        rc, out = self.proposals("--decide", "all")
        self.assertNotEqual(rc, 0)
        self.assertIn("--decision accepted|rejected", out)
        rc, out = self.proposals("--decision", "accepted")
        self.assertNotEqual(rc, 0)
        self.assertEqual(len(json.loads(self.proposals("--json")[1])), 2)

    def test_rows_without_id_from_older_dispatch(self):
        ledger = self.r.root / "repo" / ".git" / "aidlc-state" / "proposals.jsonl"
        ledger.parent.mkdir(parents=True, exist_ok=True)
        ledger.write_text(json.dumps({"ticket": "s_t_T01", "role": "implement", "agent": "a1", "text": "old idea",
                                      "at": "2026-12-24T00:00:00+00:00"}) + "\n")
        first = json.loads(self.proposals("--json")[1])[0]["id"]
        self.assertEqual(first, json.loads(self.proposals("--json")[1])[0]["id"])
        rc, out = self.proposals("--decide", first, "--decision", "rejected")
        self.assertEqual(rc, 0, out)
        self.assertEqual(json.loads(self.proposals("--json")[1]), [])


if __name__ == "__main__":
    unittest.main(verbosity=1)
