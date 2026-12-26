"""Tests for the status board (board.py).

Run from the repo root: python3 .agents/scripts/test_board.py
"""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

sys.dont_write_bytecode = True
HERE = Path(__file__).resolve().parent
GIT_ENV = dict(GIT_AUTHOR_NAME="t", GIT_AUTHOR_EMAIL="t@t", GIT_COMMITTER_NAME="t", GIT_COMMITTER_EMAIL="t@t")

BOARD = {"prd_version": "v1.0", "arch_version": "v1.0", "tickets": [
    {"id": "T-01", "title": "Types", "status": "DONE"},
    {"id": "T-02", "title": "Core <loop>", "status": "PENDING", "depends_on": ["T-01"]},
    {"id": "T-03", "title": "UI", "status": "PENDING", "depends_on": ["T-02"]},
    {"id": "T-04", "title": "Menu", "status": "PENDING_USER_REVIEW"},
    {"id": "T-05", "title": "Save", "status": "PENDING", "complexity": "MEDIUM"},
    {"id": "T-06", "title": "Audio", "status": "PENDING"},
    {"id": "T-07", "title": "Shop", "status": "PENDING"},
    {"id": "T-08", "title": "Ads", "status": "PENDING"},
]}


def state(ticket, status="ACTIVE", failures=0, last="created"):
    return {"ticket": ticket, "base_sha": "0" * 40, "spec": "x", "tags": {}, "failures": failures, "status": status,
            "last_impl_provider": "anthropic", "history": [{"event": last, "at": "2026-12-23T00:00:00+00:00"}]}


class BoardTest(unittest.TestCase):
    def setUp(self):
        self.root = Path(tempfile.mkdtemp(prefix="board-test-"))
        r = self.repo = self.root / "repo"
        shutil.copytree(HERE, r / ".agents" / "scripts", ignore=shutil.ignore_patterns("__pycache__", "test_*.py"))
        (r / "docs").mkdir()
        (r / "docs" / "BOARD.json").write_text(json.dumps(BOARD))
        self.env = dict(os.environ, **GIT_ENV)
        self.git("init", "-q")
        self.git("add", "-A")
        self.git("commit", "-qm", "base")
        self.git("worktree", "add", "-q", str(self.root / "wt2"))
        sys.path.insert(0, str(r / ".agents" / "scripts"))
        cwd = os.getcwd()
        os.chdir(r)
        try:
            import aidlc_state
            aidlc_state.save_state(Path("handoff_s_abc123_T-05.md"), state("s_abc123_T-05", failures=1, last="failure"))
            aidlc_state.save_state(Path("handoff_s_abc123_T-06.md"), state("s_abc123_T-06", status="BLOCKED", failures=3, last="failure"))
            aidlc_state.save_state(Path("handoff_s_abc123_T-07.md"), state("s_abc123_T-07", last="start"))
            aidlc_state.save_state(Path("handoff_s_def456_T-08.md"), state("s_def456_T-08", last="audit_passed"))
            aidlc_state.save_state(Path("handoff_s_def456_T-09.md"), state("s_def456_T-09", last="start"))
        finally:
            os.chdir(cwd)
            sys.path.pop(0)
            sys.modules.pop("aidlc_state", None)
        common = r / ".git"
        (common / "aidlc-dispatch.lock").write_text(json.dumps(
            {"pid": os.getpid(), "started": time.time() - 120, "role": "implement", "handoff": ".agents/handoff_s_abc123_T-07.md"}))
        (common / "worktrees" / "wt2" / "aidlc-dispatch.lock").write_text(json.dumps(
            {"pid": 999999, "started": time.time() - 9000, "role": "audit", "handoff": ".agents/handoff_s_def456_T-08.md"}))
        (common / "aidlc-state" / "s_zzz999_T-10.json").write_text("{not json")

    def tearDown(self):
        shutil.rmtree(self.root, ignore_errors=True)

    def git(self, *args):
        subprocess.run(["git", *args], cwd=self.repo, check=True, capture_output=True, env=self.env)

    def board(self, *args):
        res = subprocess.run([sys.executable, ".agents/scripts/board.py", *args], cwd=self.repo, capture_output=True, text=True, env=self.env)
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        return res.stdout

    def test_columns(self):
        data = json.loads(self.board("--json"))
        ids = {k: [i["id"] for i in v] for k, v in data["columns"].items()}
        self.assertEqual(ids["running"], ["T-07"])
        self.assertEqual(ids["needs_you"], ["T-04", "T-06", "T-10"])
        self.assertEqual(ids["lead"], ["T-05", "T-08", "T-09"])
        self.assertEqual(ids["pending"], ["T-02", "T-03"])
        self.assertEqual(ids["done"], ["T-01"])
        notes = {i["id"]: i["note"] for v in data["columns"].values() for i in v}
        self.assertIn("implement for 2 min", notes["T-07"])
        self.assertIn("BLOCKED after 3", notes["T-06"])
        self.assertIn("state file refused", notes["T-10"])
        self.assertEqual(notes["T-05"], "re-run implement (it escalates)")
        self.assertIn("stale dispatch lock (audit); close the ticket", notes["T-08"])
        self.assertEqual(notes["T-02"], "ready to dispatch")
        self.assertEqual(notes["T-03"], "waits on T-02")

    def test_html_is_escaped_and_offline(self):
        out = self.repo / "board.html"
        self.board("--out", str(out))
        page = out.read_text()
        self.assertIn("Core &lt;loop&gt;", page)
        self.assertNotIn("<loop>", page)
        self.assertNotIn("<script", page)
        self.assertNotIn("http://", page.replace("http-equiv", ""))
        self.assertNotIn("https://", page)
        self.assertIn("Needs you <span>3</span>", page)

    def test_trust_assignment_pauses_and_final_block_display_different_actions(self):
        folder = self.repo / ".git" / "aidlc-state"
        for ticket, status, failures, number in (("T-51", "ASSIGNMENT_PAUSED", 2, 1), ("T-52", "BLOCKED", 4, 2)):
            name = f"s_def456_{ticket}"
            record = state(name, status=status, failures=failures, last="failure")
            record["trust_assignment"] = {"number": number}
            (folder / f"{name}.json").write_text(json.dumps(record))
        columns = json.loads(self.board("--json"))["columns"]
        waiting = {i["id"]: i["note"] for i in columns["lead"]}
        blocked = {i["id"]: i["note"] for i in columns["needs_you"]}
        self.assertIn("second assignment", waiting["T-51"])
        self.assertIn("User intervention", blocked["T-52"])
        self.assertIn("one Tier 1 launch", blocked["T-52"])
        self.assertNotIn("--reset", blocked["T-52"])
        path = folder / "s_def456_T-52.json"
        consumed = json.loads(path.read_text())
        consumed["tier_one_attempt"] = {"approval": "user-msg-1"}
        path.write_text(json.dumps(consumed))
        needs_you = json.loads(self.board("--json"))["columns"]["needs_you"]
        note = next(item["note"] for item in needs_you if item["id"] == "T-52")
        self.assertIn("already consumed", note)

    def test_text_and_default_path(self):
        self.assertIn("Running (1)", self.board("--text"))
        out = self.board()
        self.assertIn("aidlc-board.html", out)
        self.assertTrue((self.repo / ".git" / "aidlc-board.html").exists())

    def test_runs_from_linked_worktree(self):
        res = subprocess.run([sys.executable, str(self.repo / ".agents/scripts/board.py"), "--json"], cwd=self.root / "wt2",
                             capture_output=True, text=True, env=self.env)
        self.assertEqual(res.returncode, 0, res.stderr)
        data = json.loads(res.stdout)
        self.assertEqual([i["id"] for i in data["columns"]["running"]], ["T-07"])

    def test_undecided_proposals_need_you(self):
        ledger = self.repo / ".git" / "aidlc-state" / "proposals.jsonl"
        rows = [{"id": "p00000001", "ticket": "s_abc123_T-01", "role": "audit", "agent": "a", "text": "x", "at": "t"},
                {"id": "p00000002", "ticket": "s_abc123_T-01", "role": "audit", "agent": "a", "text": "y", "at": "t"},
                {"id": "p00000003", "ticket": "s_abc123_T-02", "role": "audit", "agent": "a", "text": "z", "at": "t"}]
        ledger.write_text("".join(json.dumps(r) + "\n" for r in rows))
        (ledger.parent / "proposal_decisions.jsonl").write_text(
            json.dumps({"id": "p00000003", "ticket": "s_abc123_T-02", "decision": "rejected", "note": "", "at": "t"}) + "\n")
        data = json.loads(self.board("--json"))
        ids = {k: [i["id"] for i in v] for k, v in data["columns"].items()}
        self.assertEqual(ids["needs_you"], ["T-01", "T-04", "T-06", "T-10"])
        self.assertEqual(ids["done"], [])
        self.assertEqual(ids["pending"], ["T-02", "T-03"])
        notes = {i["id"]: i["note"] for v in data["columns"].values() for i in v}
        self.assertIn("2 worker proposal(s) wait for your decision", notes["T-01"])


if __name__ == "__main__":
    unittest.main(verbosity=1)
