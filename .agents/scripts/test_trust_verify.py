import tempfile
import unittest
from copy import deepcopy
from pathlib import Path
from unittest.mock import patch

import dispatch


class TrustVerification(unittest.TestCase):
    def test_two_quality_failures_pause_first_round_and_block_second(self):
        for number, expected in ((1, dispatch.EXIT_ASSIGNMENT_PAUSED), (2, 6)):
            with self.subTest(round=number), tempfile.TemporaryDirectory() as tmp:
                handoff = Path(tmp) / "handoff_s_abcdef_T-01.md"
                handoff.write_text("spec\n")
                state = {"status": "ACTIVE", "history": [], "trust_assignment": {
                    "number": number, "failures": [], "selection": ["terra", "medium", 3],
                }}
                with patch.object(dispatch, "save_state"), patch.object(dispatch, "record_findings"):
                    with self.assertRaises(SystemExit) as first:
                        dispatch.record_failure(handoff, state, "gate", 3)
                    self.assertEqual(first.exception.code, 3)
                    with self.assertRaises(SystemExit) as second:
                        dispatch.record_failure(handoff, state, "verify", 3)
                    self.assertEqual(second.exception.code, expected)
                self.assertIn("gate, verify", handoff.read_text())
                self.assertEqual(state["failures"], 2)

    def test_retry_passes_the_exact_owned_terminal_and_cleans_up_after_success(self):
        handoff = Path(".agents/handoff_s_abcdef_T-01.md")
        assignment = {"terminal": "owned-session", "session": "ctx_one"}
        state = {"trust_assignment": assignment}
        with patch.object(dispatch, "run_with_fallback", side_effect=[SystemExit(3), None]) as run, \
                patch.object(dispatch, "close_entry"), patch.object(dispatch, "close_trust_session") as close:
            dispatch.run_trust_assignment({}, handoff, state, None, None)
        self.assertEqual([call.kwargs["resume_terminal"] for call in run.call_args_list], ["", "owned-session"])
        close.assert_called_once_with(handoff, state)

    def test_rejects_routing_to_a_weaker_tier(self):
        assignment = {"previous_selection": ["terra", "medium", 3]}
        with self.assertRaises(SystemExit):
            dispatch.enforce_trust_selection(assignment, "luna", "high", 4)
        dispatch.enforce_trust_selection(assignment, "terra", "high", 3)
        dispatch.enforce_trust_selection(assignment, "opus", "high", 2)

    def test_paused_assignment_requires_explicit_valid_escalation(self):
        state = {"status": "ASSIGNMENT_PAUSED", "failures": 2, "spec": "", "trust_assignment": {
            "number": 1, "failures": ["implementation", "verify"], "selection": ["terra", "medium", 3],
        }}
        with tempfile.TemporaryDirectory() as tmp, patch.object(dispatch, "load_state", return_value=state), \
                patch.object(dispatch, "save_state") as save:
            handoff = Path(tmp) / "handoff_s_abcdef_T-01.md"
            handoff.touch()
            options = (dispatch.load_routing(), "implement", handoff, False, False)
            with self.assertRaises(SystemExit) as paused:
                dispatch.prepare_state(*options, trust_verify=True)
            self.assertEqual(paused.exception.code, dispatch.EXIT_ASSIGNMENT_PAUSED)
            with self.assertRaises(SystemExit):
                dispatch.prepare_state(*options, trust_verify=True, next_assignment=True, agent="luna")
            save.assert_not_called()
            paused_state = deepcopy(state)
            dispatch.prepare_state(*options, trust_verify=True, next_assignment=True, agent="opus")
            self.assertEqual(state["trust_assignment"]["selection"], ["opus", "medium", 2])
            state.update(paused_state)
            dispatch.prepare_state(*options, trust_verify=True, next_assignment=True, effort="high")
            self.assertEqual(state["trust_assignment"]["selection"], ["terra", "high", 3])
            self.assertEqual(state["trust_assignment"]["number"], 2)
            self.assertEqual(state["failures"], 2)
            state["status"] = "BLOCKED"
            with self.assertRaises(SystemExit):
                dispatch.prepare_state(*options, trust_verify=True, next_assignment=True, agent="opus")


if __name__ == "__main__":
    unittest.main()
