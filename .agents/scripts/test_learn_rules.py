"""Tests for the rule-learning loop (findings.py, learn_rules.py and dispatch's failure recording).

Run from the repo root: python3 .agents/scripts/test_learn_rules.py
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
sys.path.insert(0, str(HERE))

import findings  # noqa: E402

FAKE_ORCA = textwrap.dedent('''\
    #!/usr/bin/env python3
    import json, os, subprocess, sys
    args = sys.argv[1:]
    if args[:2] == ["orchestration", "worker-start"]:
        role = args[args.index("--task-title") + 1].split()[0]
        subprocess.Popen([sys.executable, os.environ["FAKE_WORKER"], role], start_new_session=True,
                         stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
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
    if role == "implement":
        Path("src").mkdir(exist_ok=True)
        Path("src/a.js").write_text("export const a = 1; // TODO later\\n")
        text = "\\n## IMPLEMENTATION REPORT\\nDone.\\n"
    else:
        text = "\\n## AUDIT VERDICT\\nAUDIT FAILED\\n1. [missing-test] No test for a.\\n2. Rename a.\\n"
    with handoff.open("a") as fh:
        fh.write(text)
''')

ROUTING = {
    "providers": {"anthropic": True},
    "catalog": [{"agent": "a1", "provider": "anthropic", "tier": 4}, {"agent": "a2", "provider": "anthropic", "tier": 2}],
    "provider_groups": {"subscription": ["anthropic"], "payg": []},
    "complexity_map": {"LOW": {"target_tier": 4, "effort": "low"}, "MEDIUM": {"target_tier": 3, "effort": "medium"}},
    "orca_usage": False,
    "worker_poll_seconds": 0.2,
    "worker_timeout_minutes": 1,
}
# Two models: with one provider, the auditor must be another model than the implementer.
ORCA_CONFIG = {"orchestration": {"agents": {
    "a1": {"orca_agent": "claude", "model": "m1", "provider": "anthropic", "efforts": []},
    "a2": {"orca_agent": "claude", "model": "m2", "provider": "anthropic", "efforts": []},
}}}
GIT_ENV = dict(GIT_AUTHOR_NAME="t", GIT_AUTHOR_EMAIL="t@t", GIT_COMMITTER_NAME="t", GIT_COMMITTER_EMAIL="t@t")


class Repo:
    def __init__(self):
        self.root = Path(tempfile.mkdtemp(prefix="learn-rules-test-"))
        r = self.repo = self.root / "repo"
        shutil.copytree(HERE, r / ".agents" / "scripts", ignore=shutil.ignore_patterns("__pycache__", "test_*.py"))
        (r / ".agents" / "routing.json").write_text(json.dumps(ROUTING))
        (r / ".orca").mkdir()
        (r / ".orca" / "config.json").write_text(json.dumps(ORCA_CONFIG))
        (r / ".gitignore").write_text(".agents/handoff_*.md\n.agents/evidence_*/\n")
        self.git("init", "-q")
        self.git("add", "-A")
        self.git("commit", "-qm", "base")
        bin_dir = self.root / "bin"
        bin_dir.mkdir()
        orca = bin_dir / "orca"
        orca.write_text(FAKE_ORCA)
        orca.chmod(orca.stat().st_mode | stat.S_IEXEC)
        worker = self.root / "fake_worker.py"
        worker.write_text(FAKE_WORKER)
        self.env = dict(os.environ, PATH=f"{bin_dir}{os.pathsep}{os.environ['PATH']}", FAKE_WORKER=str(worker),
                        AIDLC_STATE_KEY_FILE=str(self.root / "state.key"), **GIT_ENV)

    def git(self, *args):
        subprocess.run(["git", *args], cwd=self.repo, check=True, capture_output=True, env=dict(os.environ, **GIT_ENV))

    def handoff(self, ticket):
        h = self.repo / ".agents" / f"handoff_s_t_{ticket}.md"
        h.write_text("COMPLEXITY: LOW\nRISK: LOW\nMAX_NET_LINES: ~20\nVERIFY_CMD: true\n\n## Allowed Files\n- `src/a.js`\n")
        return h

    def run(self, *args, handoff=None):
        env = dict(self.env, FAKE_HANDOFF=str(handoff or ""))
        res = subprocess.run([sys.executable, *args], cwd=self.repo, capture_output=True, text=True, env=env, timeout=90)
        return res.returncode, res.stdout + res.stderr

    def close(self):
        shutil.rmtree(self.root, ignore_errors=True)


class ParseTest(unittest.TestCase):
    def test_gate_lines(self):
        err = "\n".join([
            "HARD GATE FAILED:",
            "  - [GATE VIOLATION] src/a.js:3 -> Leftover TODO/FIXME comment is forbidden | Code: `// TODO x`",
            "  - [GATE VIOLATION] src/b.js:4-6 -> Dangerous dynamic code execution (eval/exec) is forbidden (split across lines) | Code: `eval (x)`",
            "  - [PRESET PLAYABLE] playable/src/m.js:9 -> R7: navigation is banned; call bridge.cta() | Code: `window.open(u)`",
            "  - [SCOPE VIOLATION] Unauthorized file modified/created: 'src/c.js'",
            "  - [BLOAT] Added 90 lines, exceeding MAX_NET_LINES (40). Refactor concisely.",
            "  - No source code changes detected.",
        ])
        kinds = [k for k, _ in findings.gate_findings(err)]
        self.assertEqual(kinds, [
            "gate:gate-violation:leftover-todo-fixme-comment-is-forbidden",
            "gate:gate-violation:dangerous-dynamic-code-execution-eval-exec-is-forbidden",
            "gate:preset-playable:r7-navigation-is-banned-call-bridge-cta",
            "gate:scope-violation",
            "gate:bloat",
            "gate:no-changes",
        ])

    def test_audit_fixes(self):
        body = "\nAUDIT FAILED\n1. [Missing Test] no test\n2) rename x\nnot a fix\n## GATE FEEDBACK\n3. [later] ignored\n"
        self.assertEqual([k for k, _ in findings.audit_findings(body)], ["audit:missing-test", "audit:untagged"])
        self.assertEqual(findings.audit_findings("\nAUDIT FAILED\nbad code\n"), [("audit:untagged", "")])

    def test_verify(self):
        self.assertEqual(findings.verify_findings("$ npm run test:unit\nexit 1\nboom")[0][0], "verify:npm")


class LoopTest(unittest.TestCase):
    def setUp(self):
        self.r = Repo()

    def tearDown(self):
        self.r.close()

    def test_repeats_are_flagged_listed_and_decided(self):
        outs = []
        for ticket in ("T01", "T02", "T03"):
            h = self.r.handoff(ticket)
            rc, out = self.r.run(".agents/scripts/dispatch.py", "--role", "implement", "--handoff", str(h), handoff=h)
            self.assertEqual(rc, 3, out)
            outs.append(out)
            (self.r.repo / "src" / "a.js").unlink()
        self.assertNotIn("[Learn]", outs[1])
        self.assertIn("[Learn] 'gate:gate-violation:leftover-todo-fixme-comment-is-forbidden' has now failed in 3 tickets", outs[2])

        rc, out = self.r.run(".agents/scripts/learn_rules.py", "--json")
        self.assertEqual(rc, 0, out)
        report = json.loads(out)
        self.assertEqual([g["kind"] for g in report["groups"]], ["gate:gate-violation:leftover-todo-fixme-comment-is-forbidden"])
        self.assertEqual(report["groups"][0]["tickets"], ["s_t_T01", "s_t_T02", "s_t_T03"])

        rc, out = self.r.run(".agents/scripts/learn_rules.py", "--decide", "gate:gate-violation:leftover-todo-fixme-comment-is-forbidden", "--decision", "added")
        self.assertEqual(rc, 2, out)
        rc, out = self.r.run(".agents/scripts/learn_rules.py", "--decide", "gate:gate-violation:leftover-todo-fixme-comment-is-forbidden",
                             "--decision", "added", "--where", "docs/ARCHITECTURE.md")
        self.assertEqual(rc, 0, out)
        rc, out = self.r.run(".agents/scripts/learn_rules.py")
        self.assertIn("No failure kind has repeated", out)
        self.assertIn("1 kind(s) already decided", out)

    def test_audit_failure_is_recorded_with_kinds(self):
        (self.r.repo / "src").mkdir()
        h = self.r.handoff("T09")
        worker = Path(self.r.env["FAKE_WORKER"])
        worker.write_text(worker.read_text().replace("// TODO later", ""))
        rc, out = self.r.run(".agents/scripts/dispatch.py", "--role", "implement", "--handoff", str(h), handoff=h)
        self.assertEqual(rc, 0, out)
        rc, out = self.r.run(".agents/scripts/dispatch.py", "--role", "audit", "--handoff", str(h), handoff=h)
        self.assertEqual(rc, 5, out)
        rows = findings.read_ledger(self.r.repo / ".git" / "aidlc-state" / "findings.jsonl")
        self.assertEqual(sorted(r["kind"] for r in rows), ["audit:missing-test", "audit:untagged"])
        self.assertTrue(all(r["source"] == "audit" and r["attempt"] == 1 for r in rows))


class ProtectedTest(unittest.TestCase):
    def test_workers_cannot_edit_rule_files(self):
        import check_slop
        for f in ("docs/ARCHITECTURE.md", "docs/learned_rules.json", ".agents/presets/playable/slop_rules.json"):
            self.assertIn("[PROTECTED FILE]", check_slop.protected_violation(f, {f}) or "")


if __name__ == "__main__":
    unittest.main(verbosity=1)
