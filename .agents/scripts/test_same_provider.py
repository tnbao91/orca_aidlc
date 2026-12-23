"""Dispatch with only one provider left: never the implementer's own model.

Run from the repo root: python3 .agents/scripts/test_same_provider.py
Uses the fake `orca` from test_state.py; nothing here calls the real Orca.
"""
import json
import sys
import unittest
from pathlib import Path

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent))

from test_state import Repo  # noqa: E402


def configure(r: Repo, agents: dict, catalog: list) -> None:
    routing = json.loads((r.repo / ".agents" / "routing.json").read_text())
    routing["providers"] = {"anthropic": True}
    routing["provider_groups"] = {"subscription": ["anthropic"], "payg": []}
    routing["catalog"] = catalog
    (r.repo / ".agents" / "routing.json").write_text(json.dumps(routing))
    config = {"orchestration": {"agents": agents}}
    (r.repo / ".orca" / "config.json").write_text(json.dumps(config))
    r.git("commit", "-qam", "one provider")


def agent(model):
    return {"orca_agent": "claude", "model": model, "provider": "anthropic", "efforts": []}


class OneProviderLeft(unittest.TestCase):
    def setUp(self):
        self.r = Repo()

    def tearDown(self):
        self.r.close()

    def history(self):
        return json.loads(self.r.state.read_text())["history"]

    def test_audit_uses_a_stronger_model_and_records_it(self):
        configure(self.r, {"small": agent("m-small"), "big": agent("m-big")},
                  [{"agent": "small", "provider": "anthropic", "tier": 4}, {"agent": "big", "provider": "anthropic", "tier": 2}])
        rc, out = self.r.dispatch("implement")
        self.assertEqual(rc, 0, out)
        self.assertIn("Agent='small'", out)
        state = json.loads(self.r.state.read_text())
        self.assertEqual((state["last_impl_agent"], state["last_impl_tier"]), ("small", 4))
        rc, out = self.r.dispatch("audit")
        self.assertEqual(rc, 0, out)
        self.assertIn("Agent='big'", out)
        self.assertIn("different model", out)
        audit = [e for e in self.history() if e.get("event") == "start" and e["role"] == "audit"][-1]
        self.assertTrue(audit["same_provider"])
        self.assertEqual(audit["after"], "small")
        rc, out = self.r.gate()
        self.assertEqual(rc, 0, out)

    def test_no_self_audit_when_only_its_model_is_left(self):
        configure(self.r, {"solo": agent("m-solo"), "alias": agent("m-solo")},
                  [{"agent": "solo", "provider": "anthropic", "tier": 4}, {"agent": "alias", "provider": "anthropic", "tier": 2}])
        self.assertEqual(self.r.dispatch("implement")[0], 0)
        rc, out = self.r.dispatch("audit")
        self.assertEqual(rc, 1, out)
        self.assertIn("never audits its own work", out)
        rc, out = self.r.run(".agents/scripts/dispatch.py", "--role", "audit", "--handoff", str(self.r.handoff), "--agent", "solo")
        self.assertEqual(rc, 1, out)
        self.assertIn("implementer's own model", out)

    def test_retry_after_failure_moves_to_another_model(self):
        configure(self.r, {"small": agent("m-small"), "mid": agent("m-mid"), "big": agent("m-big")},
                  [{"agent": "small", "provider": "anthropic", "tier": 4}, {"agent": "mid", "provider": "anthropic", "tier": 3},
                   {"agent": "big", "provider": "anthropic", "tier": 2}])
        self.r.handoff.write_text(self.r.handoff.read_text().replace("VERIFY_CMD: true", "VERIFY_CMD: false"))
        rc, out = self.r.dispatch("implement")
        self.assertEqual(rc, 3, out)
        self.assertIn("Agent='small'", out)
        rc, out = self.r.dispatch("implement")
        self.assertEqual(rc, 3, out)
        self.assertIn("Agent='mid'", out)
        retry = [e for e in self.history() if e.get("event") == "start"][-1]
        self.assertEqual((retry["same_provider"], retry["after"]), (True, "small"))


if __name__ == "__main__":
    unittest.main(verbosity=1)
