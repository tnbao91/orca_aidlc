"""Per-model ledger (model_ledger.py, dispatch.py).

Run from the repo root: python3 .agents/scripts/test_model_ledger.py
Dispatch runs against the fake `orca` of test_worker_health.py; nothing here calls the real Orca.
"""
import json
import sys
import unittest
from pathlib import Path

sys.dont_write_bytecode = True
HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import model_ledger  # noqa: E402
import test_spec_review  # noqa: E402
from test_replay import recorded_repo  # noqa: E402


def row(agent, role, outcome, duration=60.0, **extra):
    return {"agent": agent, "orca_agent": "claude" if agent.startswith("c") else "codex", "model": agent + "-m",
            "provider": "anthropic" if agent.startswith("c") else "openai", "role": role, "outcome": outcome,
            "duration_s": duration, **extra}


class Summary(unittest.TestCase):
    def test_counts_per_model(self):
        rows = [
            row("c1", "implement", "passed", 100),
            row("c1", "implement", "verify_failed", 300),
            row("c1", "implement", "auth", 5),
            row("x1", "audit", "audit_passed", 50, implementer="c1"),
            row("x1", "audit", "audit_failed", 70, implementer="c1"),
            row("x1", "review", "spec_needs_work", 20),
            row("x1", "implement", "passed", 200, usage={"input_tokens": 10, "cost_usd": 0.5}),
            row("x1", "implement", "passed", 400, usage={"input_tokens": 5}),
        ]
        by = {m["agent"]: m for m in model_ledger.summarize(rows)}
        c1, x1 = by["c1"], by["x1"]
        self.assertEqual(c1["runs"], 3)
        self.assertEqual(c1["implement"], {"runs": 3, "passed": 1, "failed": 1})
        self.assertEqual(c1["pass_rate"], 0.5)
        self.assertEqual(c1["work_audited"], {"passed": 1, "failed": 1})
        self.assertEqual(c1["problems"], {"auth": 1})
        self.assertEqual(c1["median_s"], 200.0)
        self.assertEqual(x1["audit"], {"runs": 2, "passed": 1, "failed": 1})
        self.assertEqual(x1["review"], {"runs": 1, "ok": 0, "needs_work": 1})
        self.assertEqual(x1["usage"], {"input_tokens": 15, "cost_usd": 0.5})
        text = model_ledger.render(model_ledger.summarize(rows))
        self.assertIn("c1 (claude/c1-m)", text)
        self.assertIn("auth 1", text)
        self.assertIn("input_tokens 15", text)

    def test_empty(self):
        self.assertIn("No dispatches", model_ledger.render([]))

    def test_usage_only_from_known_keys(self):
        raw = json.dumps({"result": {"worker": {"usage": {"input_tokens": 1200, "outputTokens": 80, "cached": True},
                                                "totalCostUsd": 0.12, "tokens": "many"}}})
        self.assertEqual(model_ledger.usage_from(raw, "not json"),
                         {"input_tokens": 1200, "output_tokens": 80, "cost_usd": 0.12})
        self.assertEqual(model_ledger.usage_from(json.dumps({"result": {"status": "running"}}), ""), {})


class FromDispatch(unittest.TestCase):
    def setUp(self):
        self.r = recorded_repo()

    def tearDown(self):
        self.r.close()

    def rows(self):
        path = self.r.repo / ".git" / "aidlc-state" / "model_ledger.jsonl"
        return model_ledger.read(path)

    def test_one_line_per_worker_with_outcome(self):
        self.assertEqual(self.r.dispatch("implement", FAKE_MODE_claude="hang_auth")[0], 0)
        self.assertEqual(self.r.dispatch("audit")[0], 0)
        rows = self.rows()
        self.assertEqual([(r["role"], r["agent"], r["outcome"], r.get("exit")) for r in rows], [
            ("implement", "a1", "auth", None),
            ("implement", "a2", "passed", 0),
            ("audit", "a1", "audit_passed", 0),
        ])
        audit = rows[2]
        self.assertEqual(audit["implementer"], "a2")
        for key in ("ticket", "orca_agent", "model", "provider", "tier", "started", "ended", "duration_s", "dispatch", "recording"):
            self.assertIn(key, audit)
        self.assertNotIn("usage", audit)  # the fake Orca reports no tokens, so none are invented
        self.assertTrue((self.r.repo / ".git" / "aidlc-state" / "runs" / "s_t_T01" / audit["recording"]).exists())

    def test_verify_failure_and_errors_are_recorded(self):
        self.r.handoff.write_text(self.r.handoff.read_text().replace("VERIFY_CMD: true", "VERIFY_CMD: false"))
        self.assertEqual(self.r.dispatch("implement")[0], 3)
        self.assertEqual(self.r.dispatch("implement", FAKE_MODE_codex="errored")[0], 1)
        self.assertEqual([(r["outcome"], r["exit"]) for r in self.rows()], [("verify_failed", 3), ("stopped", 1)])

    def test_survives_cleanup_and_prints(self):
        self.assertEqual(self.r.dispatch("implement")[0], 0)
        self.assertEqual(self.r.run(".agents/scripts/dispatch.py", "--cleanup", "--handoff", str(self.r.handoff))[0], 0)
        self.assertEqual(len(self.rows()), 1)
        rc, out = self.r.run(".agents/scripts/model_ledger.py")
        self.assertEqual(rc, 0, out)
        self.assertIn("a1 (claude/m1)", out)
        rc, out = self.r.run(".agents/scripts/model_ledger.py", "--json", "--role", "implement")
        self.assertEqual(json.loads(out)[0]["implement"]["passed"], 1)

    def test_role_implement_excludes_audit_rows_from_runs_and_raw_rows(self):
        self.assertEqual(self.r.dispatch("implement")[0], 0)
        self.assertEqual(self.r.dispatch("audit")[0], 0)
        rc, out = self.r.run(".agents/scripts/model_ledger.py", "--json", "--role", "implement")
        self.assertEqual(rc, 0, out)
        summary = json.loads(out)
        self.assertEqual(len(summary), 1)
        self.assertEqual(summary[0]["runs"], 1)
        self.assertEqual(summary[0]["work_audited"]["passed"], 1)
        rc, raw = self.r.run(".agents/scripts/model_ledger.py", "--rows", "--role", "implement")
        self.assertEqual(rc, 0, raw)
        self.assertEqual(len(raw.strip().splitlines()), 1)


class Review(unittest.TestCase):
    def test_review_verdicts_are_recorded(self):
        r = test_spec_review.Repo()
        self.addCleanup(r.close)
        self.assertEqual(r.dispatch("review", FAKE_REVIEW="SPEC NEEDS WORK")[0], 8)
        self.assertEqual(r.dispatch("review")[0], 0)
        path = r.repo / ".git" / "aidlc-state" / "model_ledger.jsonl"
        rows = model_ledger.read(path)
        self.assertEqual([(x["role"], x["outcome"], x["exit"]) for x in rows], [("review", "spec_needs_work", 8), ("review", "spec_ok", 0)])
        self.assertTrue(rows[0]["planned_implementer"])


if __name__ == "__main__":
    unittest.main(verbosity=1)
