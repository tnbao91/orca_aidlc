"""Tests for quota-aware provider selection (orca_usage.py and dispatch.pick_best_candidate).

Run from the repo root: python3 .agents/scripts/test_quota.py
The fixture mirrors the shape of `orca account list --json` with fake ids.
"""
import json
import sys
import unittest
from pathlib import Path

sys.dont_write_bytecode = True
HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import orca_usage  # noqa: E402
import dispatch  # noqa: E402

FIXTURE = json.loads((HERE / "fixtures" / "orca_account_list.json").read_text("utf-8"))
NOW = 1_800_000_000_000  # fixed "now" in epoch ms, before the fixture's reset times
GROUPS = [["google", "anthropic", "openai"], ["deepseek"]]
AGENTS = {
    "fable": ("claude", "claude-fable-5-2"), "opus": ("claude", "claude-opus-5-6"),
    "astra": ("codex", "gpt-6.3-astra"), "carbon": ("antigravity", "gemini-4-carbon"),
    "deepseek-pro": ("dsh", '["deepseek-account","deepseek-v4-pro"]'),
}


def limits():
    return json.loads(json.dumps(FIXTURE["result"]["rateLimits"]))


def quotas(lim, names):
    return {n: orca_usage.quota_for(lim, *AGENTS[n], now_ms=NOW) for n in names}


def item(agent, provider, tier):
    return {"agent": agent, "provider": provider, "tier": tier}


TIER1 = [item("fable", "anthropic", 1), item("astra", "openai", 1), item("carbon", "google", 1)]


class QuotaFor(unittest.TestCase):
    def test_claude_uses_most_used_window(self):
        q = orca_usage.quota_for(limits(), "claude", "claude-opus-5-6", now_ms=NOW)
        self.assertEqual(q["used"], 24)
        self.assertIn("weekly", q["source"])

    def test_antigravity_picks_bucket_by_model(self):
        lim = limits()
        self.assertEqual(orca_usage.quota_for(lim, "antigravity", "gemini-4-carbon", now_ms=NOW)["used"], 99)
        self.assertEqual(orca_usage.quota_for(lim, "antigravity", "claude-sonnet-x", now_ms=NOW)["used"], 0)
        self.assertIsNone(orca_usage.quota_for(lim, "antigravity", "mystery-model", now_ms=NOW))

    def test_unavailable_is_unknown(self):
        lim = limits()
        self.assertIsNone(orca_usage.quota_for(lim, "codex", "gpt-6.3-astra", now_ms=NOW))
        self.assertIsNone(orca_usage.quota_for(lim, "dsh", "x", now_ms=NOW))
        self.assertIsNone(orca_usage.quota_for(None, "claude", "x", now_ms=NOW))

    def test_passed_reset_counts_as_zero(self):
        lim = limits()
        lim["claude"]["weekly"]["resetsAt"] = NOW - 1
        self.assertEqual(orca_usage.quota_for(lim, "claude", "claude-opus-5-6", now_ms=NOW)["used"], 7)

    def test_fable_weekly_only_for_fable(self):
        lim = limits()
        lim["claude"]["fableWeekly"] = {"usedPercent": 80, "resetsAt": NOW + 10}
        self.assertEqual(orca_usage.quota_for(lim, "claude", "claude-fable-5-2", now_ms=NOW)["used"], 80)
        self.assertEqual(orca_usage.quota_for(lim, "claude", "claude-opus-5-6", now_ms=NOW)["used"], 24)


class Pick(unittest.TestCase):
    def pick(self, cands, usage, q, exclude=None):
        return dispatch.pick_best_candidate(cands, 1, GROUPS, usage, exclude_provider=exclude, quotas=q, threshold=90, band=10)["agent"]

    def test_full_subscription_is_skipped(self):
        q = quotas(limits(), ["fable", "astra", "carbon"])
        usage = {"google": {"dispatches": 0}, "anthropic": {"dispatches": 5}, "openai": {"dispatches": 5}}
        self.assertNotEqual(self.pick(TIER1, usage, q), "carbon")

    def test_unknown_falls_back_to_rotation(self):
        # fable 24 % known, astra unknown -> astra sits at the average (24 %), so dispatch count decides.
        q = quotas(limits(), ["fable", "astra", "carbon"])
        self.assertEqual(self.pick(TIER1, {"anthropic": {"dispatches": 3}, "openai": {"dispatches": 0}}, q), "astra")
        self.assertEqual(self.pick(TIER1, {"anthropic": {"dispatches": 0}, "openai": {"dispatches": 3}}, q), "fable")

    def test_lower_usage_wins_over_dispatch_count(self):
        lim = limits()
        lim["antigravity"]["buckets"][0]["usedPercent"] = 20
        q = quotas(lim, ["fable", "carbon"])
        q["fable"]["used"] = 60
        cands = [item("fable", "anthropic", 1), item("carbon", "google", 1)]
        self.assertEqual(self.pick(cands, {"google": {"dispatches": 9}, "anthropic": {"dispatches": 0}}, q), "carbon")

    def test_payg_only_when_subscriptions_full(self):
        lim = limits()
        lim["claude"]["weekly"]["usedPercent"] = 95
        cands = [item("opus", "anthropic", 2), item("carbon", "google", 2), item("deepseek-pro", "deepseek", 2)]
        q = quotas(lim, ["opus", "carbon", "deepseek-pro"])
        self.assertEqual(self.pick(cands, {}, q), "deepseek-pro")
        lim["claude"]["weekly"]["usedPercent"] = 50
        q = quotas(lim, ["opus", "carbon", "deepseek-pro"])
        self.assertEqual(self.pick(cands, {}, q), "opus")

    def test_unknown_subscription_still_used(self):
        # codex reports "not signed in" but may run on an API key: never skipped for that.
        lim = limits()
        lim["claude"]["weekly"]["usedPercent"] = 95
        cands = [item("opus", "anthropic", 1), item("astra", "openai", 1), item("deepseek-pro", "deepseek", 1)]
        q = quotas(lim, ["opus", "astra", "deepseek-pro"])
        self.assertEqual(self.pick(cands, {}, q), "astra")

    def test_no_orca_data_keeps_old_rotation(self):
        usage = {"google": {"dispatches": 2}, "anthropic": {"dispatches": 1}, "openai": {"dispatches": 2}}
        self.assertEqual(self.pick(TIER1, usage, {}), "fable")

    def test_all_full_still_tries(self):
        lim = limits()
        lim["claude"]["weekly"]["usedPercent"] = 99
        cands = [item("opus", "anthropic", 1), item("carbon", "google", 1)]
        self.assertIn(self.pick(cands, {}, quotas(lim, ["opus", "carbon"])), ("opus", "carbon"))


if __name__ == "__main__":
    unittest.main()
