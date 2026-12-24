"""Tests for the spec review step (dispatch.py --role review, spec_lint.py).

Run from the repo root: python3 .agents/scripts/test_spec_review.py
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

FAKE_ORCA = textwrap.dedent('''\
    #!/usr/bin/env python3
    import json, os, subprocess, sys
    from pathlib import Path
    args = sys.argv[1:]
    if args[:2] == ["orchestration", "worker-start"]:
        role = args[args.index("--task-title") + 1].split()[0]
        agent = args[args.index("--model") + 1]
        with open(os.environ["FAKE_LOG"], "a") as fh:
            fh.write(f"{role} {agent}\\n")
        subprocess.Popen([sys.executable, os.environ["FAKE_WORKER"], role], start_new_session=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        print(json.dumps({"result": {"dispatchId": "d_1"}}))
        sys.exit(0)
    if args[:2] == ["orchestration", "check"]:
        print("{}")
        sys.exit(0)
    sys.exit(1)
''')

FAKE_WORKER = textwrap.dedent('''\
    import os, sys
    from pathlib import Path
    role = sys.argv[1]
    handoff = Path(os.environ["FAKE_HANDOFF"])
    if role == "review":
        if os.environ.get("FAKE_REVIEW_EDITS"):
            Path("src").mkdir(exist_ok=True)
            Path("src/a.js").write_text("export const a = 2;\\n")
        verdict = os.environ.get("FAKE_REVIEW", "SPEC OK")
        review = handoff.with_name(handoff.name.replace("handoff_", "review_", 1))
        review.write_text(f"## SPEC REVIEW\\n{verdict}\\n1. [missing-allowed-file] src/a.test.js is not listed.\\n")
        sys.exit(0)
    if role == "implement":
        Path("src").mkdir(exist_ok=True)
        Path("src/a.js").write_text("export const a = 1;\\n")
    heading = "## IMPLEMENTATION REPORT" if role == "implement" else "## AUDIT VERDICT"
    first = "Done." if role == "implement" else "AUDIT PASSED"
    with handoff.open("a") as fh:
        fh.write(f"\\n{heading}\\n{first}\\n")
''')

ORCA_CONFIG = {"orchestration": {"agents": {
    "a1": {"orca_agent": "claude", "model": "m1", "provider": "anthropic", "efforts": []},
    "a2": {"orca_agent": "codex", "model": "m2", "provider": "openai", "efforts": []},
}}}


def routing(required_from="LOW"):
    return {
        "providers": {"anthropic": True, "openai": True},
        "catalog": [{"agent": "a1", "provider": "anthropic", "tier": 4}, {"agent": "a2", "provider": "openai", "tier": 4}],
        "provider_groups": {"subscription": ["anthropic", "openai"], "payg": []},
        "complexity_map": {"LOW": {"target_tier": 4, "effort": "low"}, "MEDIUM": {"target_tier": 3, "effort": "medium"}},
        "orca_usage": False,
        "worker_poll_seconds": 0.2,
        "worker_timeout_minutes": 1,
        "spec_review": {"required_from": required_from, "tier": 4, "effort": "medium"},
    }


SPEC = "COMPLEXITY: LOW\nRISK: LOW\nMAX_NET_LINES: ~20\nVERIFY_CMD: git --version\n\n## Allowed Files\n- `src/a.js`\n- `src/a.test.js`\n"


class Repo:
    def __init__(self, required_from="LOW", spec=SPEC, ignore_review=True):
        self.root = Path(tempfile.mkdtemp(prefix="aidlc-review-test-"))
        r = self.root / "repo"
        self.repo = r
        shutil.copytree(HERE, r / ".agents" / "scripts", ignore=shutil.ignore_patterns("__pycache__", "test_*.py"))
        (r / ".agents" / "routing.json").write_text(json.dumps(routing(required_from)))
        (r / ".orca").mkdir()
        (r / ".orca" / "config.json").write_text(json.dumps(ORCA_CONFIG))
        ignore = ".agents/handoff_*.md\n.agents/evidence_*/\n" + (".agents/review_*.md\n" if ignore_review else "")
        (r / ".gitignore").write_text(ignore)
        self.git("init", "-q")
        self.git("add", "-A")
        self.git("commit", "-qm", "base")
        self.handoff = r / ".agents" / "handoff_s_t_T01.md"
        self.handoff.write_text(spec)
        self.review = r / ".agents" / "review_s_t_T01.md"
        self.record = r / ".git" / "aidlc-state" / "reviews" / "s_t_T01.json"
        self.state = r / ".git" / "aidlc-state" / "s_t_T01.json"
        bin_dir = self.root / "bin"
        bin_dir.mkdir()
        orca = bin_dir / "orca"
        orca.write_text(FAKE_ORCA)
        orca.chmod(orca.stat().st_mode | stat.S_IEXEC)
        worker = self.root / "fake_worker.py"
        worker.write_text(FAKE_WORKER)
        self.log = self.root / "orca.log"
        self.env = dict(
            os.environ,
            PATH=f"{bin_dir}{os.pathsep}{os.environ['PATH']}",
            FAKE_WORKER=str(worker),
            FAKE_HANDOFF=str(self.handoff),
            FAKE_LOG=str(self.log),
            GIT_AUTHOR_NAME="t", GIT_AUTHOR_EMAIL="t@t", GIT_COMMITTER_NAME="t", GIT_COMMITTER_EMAIL="t@t",
        )

    def git(self, *args):
        env = dict(os.environ, GIT_AUTHOR_NAME="t", GIT_AUTHOR_EMAIL="t@t", GIT_COMMITTER_NAME="t", GIT_COMMITTER_EMAIL="t@t")
        subprocess.run(["git", *args], cwd=self.repo, check=True, capture_output=True, env=env)

    def dispatch(self, role, *extra, **env):
        res = subprocess.run(
            [sys.executable, ".agents/scripts/dispatch.py", "--role", role, "--handoff", str(self.handoff), *extra],
            cwd=self.repo, capture_output=True, text=True, env=dict(self.env, **env), timeout=90,
        )
        return res.returncode, res.stdout + res.stderr

    def starts(self):
        return self.log.read_text().splitlines() if self.log.exists() else []

    def history(self):
        return [e["event"] for e in json.loads(self.state.read_text())["history"]]

    def close(self):
        shutil.rmtree(self.root, ignore_errors=True)


class SpecReviewTest(unittest.TestCase):
    def setUp(self):
        self.r = None

    def tearDown(self):
        if self.r:
            self.r.close()

    def test_lint_blocks_without_starting_a_worker(self):
        self.r = Repo(spec=SPEC.replace("VERIFY_CMD: git --version", "VERIFY_CMD: true").replace("- `src/a.js`", "- `docs/PRD.md`"))
        rc, out = self.r.dispatch("review")
        self.assertEqual(rc, 8, out)
        self.assertIn("[weak-verify]", out)
        self.assertIn("[protected-allowed-file]", out)
        self.assertEqual(self.r.starts(), [])
        self.assertIn("SPEC NEEDS WORK", self.r.review.read_text())
        self.assertEqual(json.loads(self.r.record.read_text())["source"], "lint")

    def test_ok_review_then_implement(self):
        self.r = Repo()
        rc, out = self.r.dispatch("review")
        self.assertEqual(rc, 0, out)
        self.assertIn("SPEC OK", out)
        rc, out = self.r.dispatch("implement")
        self.assertEqual(rc, 0, out)
        self.assertIn("spec_reviewed", self.r.history())

    def test_reviewer_comes_from_another_provider_than_the_planned_implementer(self):
        self.r = Repo()
        self.assertEqual(self.r.dispatch("review")[0], 0)
        record = json.loads(self.r.record.read_text())
        planned = record["planned_implementer"]
        self.assertIn(planned, ("a1", "a2"))
        self.assertNotEqual(record["reviewer"]["agent"], planned)
        rc, out = self.r.dispatch("review", "--agent", planned)
        self.assertEqual(rc, 1, out)
        self.assertIn("planned implementer's own model", out)

    def test_implement_without_review_exits_8(self):
        self.r = Repo()
        rc, out = self.r.dispatch("implement")
        self.assertEqual(rc, 8, out)
        self.assertIn("has not been reviewed", out)
        self.assertEqual(self.r.starts(), [])

    def test_needs_work_blocks_implement_until_skip(self):
        self.r = Repo()
        rc, out = self.r.dispatch("review", FAKE_REVIEW="SPEC NEEDS WORK")
        self.assertEqual(rc, 8, out)
        rc, out = self.r.dispatch("implement")
        self.assertEqual(rc, 8, out)
        self.assertIn("SPEC NEEDS WORK", out)
        rc, out = self.r.dispatch("implement", "--skip-review")
        self.assertEqual(rc, 0, out)
        self.assertIn("review_skipped", self.r.history())

    def test_handoff_edited_after_review_needs_new_review(self):
        self.r = Repo()
        self.assertEqual(self.r.dispatch("review")[0], 0)
        self.r.handoff.write_text(SPEC + "\n## Implementation Steps\n1. Changed after review.\n")
        rc, out = self.r.dispatch("implement")
        self.assertEqual(rc, 8, out)

    def test_refresh_spec_needs_new_review(self):
        self.r = Repo()
        self.assertEqual(self.r.dispatch("review")[0], 0)
        self.assertEqual(self.r.dispatch("implement")[0], 0)
        rc, out = self.r.dispatch("implement", "--refresh-spec")
        self.assertEqual(rc, 8, out)

    def test_reviewer_that_edits_files_exits_4(self):
        self.r = Repo()
        rc, out = self.r.dispatch("review", FAKE_REVIEW_EDITS="1")
        self.assertEqual(rc, 4, out)
        self.assertIn("reviewer changed files", out)

    def test_low_ticket_skips_review_when_required_from_medium(self):
        self.r = Repo(required_from="MEDIUM")
        rc, out = self.r.dispatch("implement")
        self.assertEqual(rc, 0, out)

    def test_review_file_not_gitignored_does_not_break_dispatch_or_gate(self):
        self.r = Repo(ignore_review=False)
        self.assertEqual(self.r.dispatch("review")[0], 0)
        self.assertTrue(self.r.review.exists())
        rc, out = self.r.dispatch("implement")
        self.assertEqual(rc, 0, out)


class LintTest(unittest.TestCase):
    def lint(self, text):
        sys.path.insert(0, str(HERE))
        import spec_lint
        return spec_lint.lint(text, HERE)

    def test_clean_spec(self):
        blocking, warnings = self.lint(SPEC)
        self.assertEqual(blocking, [])
        self.assertEqual(warnings, [])

    def test_missing_pieces(self):
        blocking, warnings = self.lint("VISUAL_REVIEW: REQUIRED\n")
        kinds = " ".join(blocking + warnings)
        for kind in ("[no-allowed-files]", "[no-verify]", "[no-budget]", "[no-complexity]", "[no-e2e]"):
            self.assertIn(kind, kinds)

    def test_globs(self):
        base = SPEC.split("## Allowed Files")[0] + "## Allowed Files\n"
        blocking, _ = self.lint(base + "- `src/ui/**`\n- `src/**/*.test.js`\n")
        self.assertEqual(blocking, [])
        blocking, _ = self.lint(base + "- `**`\n- `docs/**`\n")
        kinds = " ".join(blocking)
        self.assertIn("[broad-scope]", kinds)
        self.assertIn("[protected-allowed-file] 'docs/**'", kinds)

    def test_unknown_command(self):
        blocking, _ = self.lint(SPEC.replace("git --version", "./scripts/nope.sh"))
        self.assertTrue(any("[verify-not-found]" in b for b in blocking), blocking)

    def test_many_files_and_no_test(self):
        listed = "\n".join(f"- `src/f{i}.js`" for i in range(5))
        _, warnings = self.lint(SPEC.split("## Allowed Files")[0] + "## Allowed Files\n" + listed + "\n")
        self.assertTrue(any("[too-many-files]" in w for w in warnings))
        self.assertTrue(any("[no-test-file]" in w for w in warnings))


if __name__ == "__main__":
    unittest.main(verbosity=1)
