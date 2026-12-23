"""Tests for find_bad_ticket.py on a scratch repository with one commit per ticket.

Run from the repo root: python3 .agents/scripts/test_find_bad_ticket.py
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
CHECK = "import sys\nfrom pathlib import Path\nsys.exit(1 if 'BROKEN' in Path('src/app.txt').read_text() else 0)\n"


def git(cwd, *args):
    return subprocess.run(["git", *args], cwd=cwd, check=True, capture_output=True, text=True, env=ENV).stdout


class BisectTest(unittest.TestCase):
    def setUp(self):
        self.root = Path(tempfile.mkdtemp(prefix="aidlc-bisect-test-"))
        r = self.root
        (r / ".agents" / "scripts").mkdir(parents=True)
        shutil.copy(HERE / "find_bad_ticket.py", r / ".agents" / "scripts" / "find_bad_ticket.py")
        (r / "check.py").write_text(CHECK)
        (r / "src").mkdir()
        (r / "src" / "app.txt").write_text("ok\n")
        git(r, "init", "-q", "-b", "main")
        git(r, "add", "-A")
        git(r, "commit", "-qm", "base")
        git(r, "checkout", "-qb", "batch")

    def tearDown(self):
        shutil.rmtree(self.root, ignore_errors=True)

    def tickets(self, broken_at, count=6):
        for i in range(1, count + 1):
            (self.root / "src" / f"t{i}.txt").write_text(f"{i}\n")
            if i == broken_at:
                (self.root / "src" / "app.txt").write_text("BROKEN\n")
            git(self.root, "add", "-A")
            git(self.root, "commit", "-qm", f"feat: ticket {i}\n\nT-0{i}")

    def bisect(self, *args):
        res = subprocess.run([sys.executable, ".agents/scripts/find_bad_ticket.py", "--base", "main", "--cmd", "python3 check.py", *args],
                             cwd=self.root, capture_output=True, text=True, env=ENV, timeout=120)
        return res.returncode, res.stdout, res.stderr

    def test_finds_first_bad_ticket_without_touching_worktree(self):
        self.tickets(broken_at=4)
        (self.root / "notes.txt").write_text("uncommitted\n")
        head = git(self.root, "rev-parse", "HEAD")
        rc, out, err = self.bisect("--json")
        self.assertEqual(rc, 0, out + err)
        found = json.loads(out)
        self.assertEqual(found["tickets"], ["T-04"])
        self.assertEqual(found["subject"], "feat: ticket 4")
        self.assertIn("src/app.txt", found["files"])
        self.assertLessEqual(found["steps"], 5)
        self.assertEqual(git(self.root, "rev-parse", "HEAD"), head)
        self.assertEqual(git(self.root, "branch", "--show-current").strip(), "batch")
        self.assertTrue((self.root / "notes.txt").exists())
        self.assertEqual(len(git(self.root, "worktree", "list").splitlines()), 1)

    def test_first_and_last_ticket(self):
        for broken_at in (1, 6):
            with self.subTest(broken_at=broken_at):
                self.tearDown()
                self.setUp()
                self.tickets(broken_at=broken_at)
                rc, out, err = self.bisect()
                self.assertEqual(rc, 0, out + err)
                self.assertIn(f"T-0{broken_at}", out)

    def test_head_passes(self):
        self.tickets(broken_at=0)
        rc, out, err = self.bisect()
        self.assertEqual(rc, 2, out + err)

    def test_base_already_fails(self):
        (self.root / "src" / "app.txt").write_text("BROKEN\n")
        git(self.root, "commit", "-qam", "broken base")
        git(self.root, "branch", "-f", "main", "HEAD")
        self.tickets(broken_at=0)
        rc, out, err = self.bisect()
        self.assertEqual(rc, 3, out + err)

    def test_setup_runs_at_each_commit(self):
        self.tickets(broken_at=3)
        rc, out, err = self.bisect("--setup", "test -f check.py")
        self.assertEqual(rc, 0, out + err)
        rc, out, err = self.bisect("--setup", "false")
        self.assertEqual(rc, 1, out + err)
        self.assertIn("setup failed", out + err)


if __name__ == "__main__":
    unittest.main(verbosity=1)
