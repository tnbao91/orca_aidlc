from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest


PROJECT = Path(__file__).resolve().parent
SESSION = "s_ab12cd"
OTHER_SESSION = "s_ef34gh"
RUN = "run_inbox"
TERMINAL = "term_lead"
ITEM = "proposal:pabc12345"
RULE = "rule:gate:scope-violation"

FAKE_ORCA = """#!/usr/bin/env python3
import json
import os
from pathlib import Path
import sys

directory = Path(os.environ["INBOX_FAKE"])
control = json.loads((directory / "control.json").read_text())
args = sys.argv[1:]
with (directory / "calls.jsonl").open("a") as log:
    log.write(json.dumps(args) + "\\n")
def option(name):
    return args[args.index(name) + 1]

if args[0] != "orchestration" or option("--environment") != "local" or "--full" not in args or "--json" not in args:
    sys.exit(4)
match args[1]:
    case "run-show":
        reply = {"run": {"id": control.get("run", option("--id")),
                         "coordinator_handle": control.get("terminal", "term_lead")}}
        if control.get("offline"):
            print(json.dumps({"ok": False, "error": {"message": "offline"}}))
            sys.exit(1)
    case "check":
        if "--peek" not in args or option("--types") != "question":
            sys.exit(5)
        reply = {"messages": control.get("messages", [])}
    case "send" | "reply":
        notice = json.loads(option("--body"))["decision"]
        states = list((Path.cwd() / ".git" / "aidlc-inbox").glob("*/state.json"))
        records = [json.loads(path.read_text())["records"].get(notice["itemId"]) for path in states]
        if states and not any(row and row["delivery"] == "uncertain" for row in records):
            sys.exit(8)
        if control.get("lose_receipt"):
            sys.exit(6)
        reply = {"message": {"id": "msg_sent"}}
    case _:
        sys.exit(7)
print(json.dumps({"ok": True, "result": reply}))
"""


class Workspace:
    def __init__(self, directory):
        self.directory = directory
        self.root = directory / "repo"
        self.fake = directory / "fake"
        self.fake.mkdir()
        shim = self.fake / "orca"
        shim.write_text(FAKE_ORCA, encoding="utf-8")
        shim.chmod(0o700)
        self.control()
        self.root.mkdir()
        self.env = {name: value for name, value in os.environ.items() if not name.startswith(("ORCA_", "GIT_"))}
        self.env.update(PATH=f"{self.fake}{os.pathsep}{self.env['PATH']}", INBOX_FAKE=str(self.fake))
        self.git("init", "-q", "-b", "topic")
        self.git("config", "user.email", "inbox@example.test")
        self.git("config", "user.name", "Inbox Test")
        self.git("config", "commit.gpgsign", "false")
        self.write("docs/ARCHITECTURE.md", "Architecture\n")
        self.write(".agents/presets/playable/slop_rules.json", "{}\n")
        self.write(".gitignore", ".agents/handoff_*.md\n.agents/evidence_*/\n__pycache__/\n")
        for module in ("inbox.py", "scheduler_core.py"):
            shutil.copyfile(PROJECT / module, self.root / module)
        scripts = self.root / ".agents" / "scripts"
        scripts.mkdir(parents=True, exist_ok=True)
        for name in ("aidlc_state", "check_slop", "code_scan", "findings", "learn_rules", "proposals"):
            shutil.copyfile(PROJECT / ".agents" / "scripts" / f"{name}.py", scripts / f"{name}.py")
        self.commit("Fixture")

    def control(self, **options):
        (self.fake / "control.json").write_text(json.dumps(options), encoding="utf-8")

    def calls(self, *commands):
        path = self.fake / "calls.jsonl"
        if not path.exists():
            return []
        calls = [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines()]
        return [call for call in calls if call[1] in commands]

    def git(self, *args, root=None):
        run = subprocess.run(["git", *args], cwd=root or self.root, env=self.env,
                             capture_output=True, text=True, check=True)
        return run.stdout.strip()

    def write(self, path, contents, root=None):
        target = (root or self.root) / path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(contents, encoding="utf-8")
        return target

    def commit(self, message, root=None):
        self.git("add", ".", root=root)
        self.git("commit", "-qm", message, root=root)
        return self.git("rev-parse", "HEAD", root=root)

    def worktree(self, branch, root=None):
        root = root or self.directory / branch
        self.git("worktree", "add", "-qb", branch, str(root))
        return root

    def ledger(self, name, rows):
        return self.write(f".git/aidlc-state/{name}.jsonl", "".join(json.dumps(row) + "\n" for row in rows))

    def proposal(self, session=SESSION, *, handoff=True, legacy=False, root=None):
        ticket = f"{session}_T-01"
        if handoff:
            self.write(f".agents/handoff_{ticket}.md", "Handoff", root)
        row = {"ticket": ticket, "role": "audit", "at": "2026-12-24", "text": "Proposal text from the audit"}
        key = ITEM
        if legacy:
            key = "proposal:p" + hashlib.sha256("\n".join(row.values()).encode()).hexdigest()[:8]
        else:
            row["id"] = ITEM.removeprefix("proposal:")
        self.ledger("proposals", [row])
        return key

    def rule(self, *sessions):
        rows = [{"kind": RULE.removeprefix("rule:"), "ticket": f"{session}_T-0{index}", "example": "Worker text"}
                for index, session in enumerate(sessions, 1)]
        self.ledger("findings", rows)

    def checkpoint(self, tickets, session=SESSION, *, root=None, branch="topic"):
        return self.write(f".git/aidlc-scheduler/{session}/state.json",
                          json.dumps({"format": 1, "root": str(root or self.root), "branch": branch,
                                      "tickets": tickets}))

    def payload(self, action="apply", item=ITEM, session=SESSION, note="User decision", **fields):
        return {"itemId": item, "root": str(self.root), "branch": "topic", "session": session,
                "action": action, "note": note, **fields}

    def run(self, *args, root=None, terminal=None):
        env = self.env.copy()
        if terminal:
            env["ORCA_TERMINAL_HANDLE"] = terminal
        return subprocess.run([sys.executable, "inbox.py", *args], cwd=root or self.root, env=env,
                              capture_output=True, text=True, timeout=30)

    def decide(self, payload):
        return self.run("decide", "--json-input", json.dumps(payload))

    def bind(self, *args, session=SESSION, run=RUN, terminal=TERMINAL, caller=TERMINAL, root=None):
        return self.run("bind", "--session", session, "--run", run, "--terminal", terminal, *args,
                        root=root, terminal=caller)

    def queue_path(self, root=None, branch="topic"):
        digest = hashlib.sha256(f"{root or self.root}\0{branch}".encode()).hexdigest()
        return self.root / ".git" / "aidlc-inbox" / digest / "state.json"


class InboxTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.ws = Workspace(Path(temp.name).resolve())

    def state(self, run):
        self.assertEqual(run.returncode, 0, f"{run.stdout}\n{run.stderr}")
        data = json.loads(run.stdout)
        self.assertIs(data["ok"], True)
        return data["state"]

    def error(self, run, text, code=1):
        self.assertEqual(run.returncode, code, f"{run.stdout}\n{run.stderr}")
        self.assertEqual(run.stderr, "")
        data = json.loads(run.stdout)
        self.assertIs(data["ok"], False)
        self.assertIn(text, data["error"])

    def update(self, status, *flags, item=ITEM, terminal=TERMINAL):
        return self.ws.run("update", "--id", item, "--status", status, *flags, terminal=terminal)

    def flush(self, session=SESSION):
        return self.ws.run("flush", "--session", session, terminal=TERMINAL)

    def test_concurrent_decisions_send_once_and_reject_conflicts(self):
        self.ws.proposal()
        self.state(self.ws.bind())
        payload = self.ws.payload()
        with ThreadPoolExecutor(max_workers=5) as pool:
            results = list(pool.map(self.ws.decide, [payload] * 5))
        for run in results:
            record, = self.state(run)["records"]
            self.assertEqual((record["status"], record["delivery"]), ("approved", "delivered"))
        send, = self.ws.calls("send")
        self.assertEqual(send[send.index("--to") + 1], f"run:{RUN}")
        self.assertEqual(send[send.index("--type") + 1], "handoff")
        notice = json.loads(send[send.index("--body") + 1])
        self.assertEqual(notice["decision"]["itemId"], ITEM)
        self.assertEqual(notice["decision"]["session"], SESSION)
        self.assertNotIn("Proposal text", json.dumps(notice))
        self.error(self.ws.decide(self.ws.payload(action="reject")), "conflicting decision")
        self.error(self.ws.decide(self.ws.payload(note="different note")), "conflicting decision")

    def test_offline_legacy_proposal_waits_for_exact_lead(self):
        item = self.ws.proposal(legacy=True)
        self.state(self.ws.bind())
        self.ws.control(offline=True)
        decision = self.ws.payload(action="discuss", item=item)
        record, = self.state(self.ws.decide(decision))["records"]
        self.assertEqual(record["delivery"], "queued")
        self.assertIn("offline", record["error"])
        self.assertEqual(self.ws.calls("send", "reply"), [])
        self.ws.control()
        self.error(self.ws.run("flush", "--session", SESSION, terminal="term_other"), "bound Lead")
        self.assertEqual(self.state(self.flush())["records"][0]["delivery"], "delivered")
        self.state(self.flush())
        self.assertEqual(len(self.ws.calls("send")), 1)
        self.state(self.ws.decide(self.ws.payload(action="reject", item=item)))
        self.assertEqual(len(self.ws.calls("send")), 2)

    def test_bind_checks_caller_run_coordinator_and_question(self):
        self.ws.proposal()
        self.error(self.ws.bind(caller="term_wrong"), "Lead terminal")
        self.ws.control(run="run_another")
        self.error(self.ws.bind(), "does not match")
        self.ws.control(terminal="term_wrong")
        self.error(self.ws.bind(), "does not match")
        self.error(self.ws.bind("--message", "msg_question"), "requires --item")
        question = {"id": "msg_question", "run_id": RUN, "type": "question",
                    "to_handle": f"run:{RUN}", "body": f"Review [item:{ITEM}]"}
        for field, value in (("run_id", "run_other"), ("to_handle", TERMINAL), ("type", "handoff"),
                             ("body", f"Wrong [item:{ITEM}-extra]")):
            self.ws.control(messages=[{**question, field: value}])
            self.error(self.ws.bind("--item", ITEM, "--message", "msg_question"), "does not match")
        self.ws.control(messages=[question])
        self.state(self.ws.bind("--item", ITEM, "--message", "msg_question"))
        self.ws.control(messages=[])
        self.assertEqual(self.state(self.ws.decide(self.ws.payload()))["records"][0]["delivery"], "queued")
        self.assertEqual(self.ws.calls("send", "reply"), [])
        self.ws.control(messages=[question])
        self.assertEqual(self.state(self.flush())["records"][0]["delivery"], "delivered")
        reply, = self.ws.calls("send", "reply")
        self.assertEqual(reply[1], "reply")
        self.assertEqual(reply[reply.index("--id") + 1], "msg_question")
        self.assertEqual(reply[reply.index("--from") + 1], TERMINAL)
        self.assertNotIn("bindings", self.state(self.ws.run("list")))

    def test_lost_receipt_is_uncertain_until_reconciled(self):
        self.ws.proposal()
        self.state(self.ws.bind())
        self.ws.control(lose_receipt=True)
        self.assertEqual(self.state(self.ws.decide(self.ws.payload()))["records"][0]["delivery"], "uncertain")
        self.ws.control()
        self.state(self.ws.decide(self.ws.payload()))
        self.assertEqual(self.state(self.flush())["records"][0]["delivery"], "uncertain")
        self.assertEqual(len(self.ws.calls("send")), 1)
        command = ("reconcile", "--id", ITEM, "--delivery", "queued")
        self.error(self.ws.run(*command, terminal="term_wrong"), "bound Lead")
        self.state(self.ws.run(*command, terminal=TERMINAL))
        self.assertEqual(self.state(self.flush())["records"][0]["delivery"], "delivered")
        self.error(self.ws.run(*command, terminal=TERMINAL), "Only uncertain")
        self.assertEqual(len(self.ws.calls("send")), 2)

    def test_unowned_proposal_requires_explicit_lead_session(self):
        self.ws.proposal(handoff=False)
        self.assertEqual(self.state(self.ws.run("list"))["itemIds"], [])
        self.error(self.ws.bind("--item", ITEM, session=OTHER_SESSION), "another session")
        snapshot = self.state(self.ws.bind("--item", ITEM))
        self.assertEqual(snapshot["itemIds"], [ITEM])
        self.assertEqual(self.state(self.ws.decide(self.ws.payload()))["records"][0]["delivery"], "delivered")

    def test_wrong_branch_and_foreign_worktree_are_isolated(self):
        second = self.ws.worktree("other")
        self.ws.proposal(root=second)
        self.error(self.ws.decide(self.ws.payload(branch="other")), "root or branch")
        self.assertEqual(self.state(self.ws.run("list"))["itemIds"], [])
        self.error(self.ws.decide(self.ws.payload()), "outside this workspace")
        self.error(self.ws.bind(), "another workspace")
        self.state(self.ws.bind(root=second))
        decision = self.ws.payload(branch="other", root=str(second))
        self.state(self.ws.run("decide", "--json-input", json.dumps(decision), root=second))
        self.ws.git("switch", "-qc", "next", root=second)
        self.assertEqual(self.state(self.ws.run("list", root=second))["records"], [])
        self.assertEqual(self.state(self.ws.run("list", root=second))["itemIds"], [])
        self.error(self.ws.bind(root=second), "another workspace")
        self.assertEqual(self.state(self.ws.run("list"))["records"], [])

    def test_deferred_and_rejected_proposals_close_legacy_gate(self):
        self.ws.proposal()
        result = self.state(self.ws.decide(self.ws.payload(action="defer")))
        self.assertEqual(result["records"][0]["status"], "deferred")
        self.assertEqual(result["records"][0]["delivery"], "queued")
        self.assertEqual(result["itemIds"], [])
        log = self.ws.root / ".git/aidlc-state/proposal_decisions.jsonl"
        deferred, = [json.loads(line) for line in log.read_text().splitlines()]
        self.assertEqual((deferred["decision"], deferred["note"]), ("accepted", "Deferred: User decision"))
        self.state(self.ws.decide(self.ws.payload(action="defer")))
        self.assertEqual(len(log.read_text().splitlines()), 1)
        other = "proposal:pabcdef01"
        with (log.parent / "proposals.jsonl").open("a") as ledger:
            ledger.write(json.dumps({"id": other.removeprefix("proposal:"), "ticket": f"{SESSION}_T-01",
                                     "role": "implement", "text": "Second proposal"}) + "\n")
        self.state(self.ws.decide(self.ws.payload(action="reject", item=other)))
        self.assertEqual(json.loads(log.read_text().splitlines()[1])["decision"], "rejected")

    def test_proposal_gate_stays_pending_until_valid_completion(self):
        self.ws.proposal()
        self.state(self.ws.bind())
        self.state(self.ws.decide(self.ws.payload()))
        log = self.ws.root / ".git/aidlc-state/proposal_decisions.jsonl"
        self.assertFalse(log.exists())
        self.error(self.update("verifying"), "Invalid decision status transition")
        self.state(self.update("applying"))
        self.state(self.update("failed", "--result", "Unit check failed"))
        self.state(self.update("applying"))
        self.state(self.update("verifying"))
        self.error(self.update("applied"), "full commit SHA")
        foreign = self.ws.worktree("proof")
        self.ws.write("proof.txt", "Proof", foreign)
        sha = self.ws.commit("Unmerged proof", foreign)
        self.error(self.update("applied", "--commit", sha, "--result", "Verified"), "merge-base")
        self.ws.git("merge", "--ff-only", "proof")
        record, = self.state(self.update("applied", "--commit", sha, "--result", "Verified"))["records"]
        self.assertEqual((record["status"], record["commit"], record["result"]), ("applied", sha, "Verified"))
        self.assertEqual(json.loads(log.read_text())["decision"], "accepted")
        self.state(self.update("applied", "--commit", sha, "--result", "Verified"))
        self.assertEqual(len(log.read_text().splitlines()), 1)

    def test_rule_needs_explicit_route_for_ambiguous_sessions_and_applied_commit(self):
        where = "docs/ARCHITECTURE.md"
        self.ws.proposal()
        self.ws.write(f".agents/handoff_{OTHER_SESSION}_T-02.md", "Second handoff")
        self.ws.rule(SESSION, OTHER_SESSION, "s_yz98xx")
        self.state(self.ws.bind())
        decision = self.ws.payload(action="approve-rule", item=RULE, session=None, where=where)
        self.error(self.ws.decide({**decision, "session": SESSION}), "session does not match")
        self.error(self.ws.decide({**decision, "where": "../outside"}), "allowed where file")
        record, = self.state(self.ws.decide(decision))["records"]
        self.assertEqual(record["delivery"], "queued")
        self.state(self.flush())
        self.assertEqual(self.ws.calls("send"), [])
        self.state(self.ws.bind("--item", RULE))
        self.assertEqual(self.state(self.flush())["records"][0]["delivery"], "delivered")
        ledger = self.ws.root / "docs/learned_rules.json"
        self.assertFalse(ledger.exists())
        self.state(self.update("applying", item=RULE))
        self.state(self.update("verifying", item=RULE))
        sha = self.ws.git("rev-parse", "HEAD")
        self.ws.write("unrelated.txt", "Other file")
        unrelated = self.ws.commit("Another change")
        self.error(self.update("applied", "--commit", unrelated, "--result", "Verified", item=RULE), "was not changed")
        self.assertFalse(ledger.exists())
        self.ws.write(where, "Architecture\nNew rule\n")
        changed = self.ws.commit("Implement the rule")
        self.assertNotEqual(sha, changed)
        self.state(self.update("applied", "--commit", changed, "--result", "Verified", item=RULE))
        row, = json.loads(ledger.read_text())["decisions"]
        self.assertEqual((row["where"], row["decision"]), (where, "added"))

    def test_rule_dismissal_without_scheduler_stays_queued(self):
        self.ws.rule(SESSION, OTHER_SESSION, "s_yz98xx")
        result = self.state(self.ws.decide(self.ws.payload(action="dismiss", item=RULE, session=None)))
        self.assertEqual((result["records"][0]["delivery"], result["records"][0]["status"]), ("queued", "rejected"))
        ledger = self.ws.root / "docs/learned_rules.json"
        self.assertEqual(json.loads(ledger.read_text())["decisions"][0]["decision"], "dismissed")
        self.assertEqual(result["itemIds"], [])

    def test_visual_checkpoints_restrict_approval_to_current_valid_evidence(self):
        ticket_key = f"{SESSION}_T-09"
        gates = {"T-09": {"phase": "approved_gate", "role": "audit", "scope": {"visual": True}},
                 "T-08": {"phase": "stopped", "role": "implement", "scope": {"visual": False},
                          "reason": "Dispatch exit 6"}}
        self.ws.checkpoint(gates)
        key = "visual:" + ticket_key
        decision = self.ws.payload(action="approve-visual", item=key)
        self.error(self.ws.decide(decision), "stale")
        child = self.ws.worktree(f"aidlc/{SESSION}/T-09",
                                 self.ws.root / ".git" / "aidlc-scheduler" / SESSION / "worktrees" / "T-09")
        relative = f".agents/evidence_{ticket_key}"
        evidence = self.ws.write(f"{relative}/shot.png", "image", child)
        self.ws.write(f"{relative}/ignore.txt", "worker text", child)
        (evidence.parent / "escape.png").symlink_to(self.ws.root / "docs/ARCHITECTURE.md")
        snapshot = self.state(self.ws.run("list"))
        self.assertEqual(snapshot["itemIds"], [key])
        checkpoint = next(row for row in snapshot["checkpoints"] if row["ticket"] == "T-08")
        self.assertEqual((checkpoint["reason"], checkpoint["role"]), ("Dispatch exit 6", "implement"))
        self.state(self.ws.bind())
        self.state(self.ws.decide(decision))
        send, = self.ws.calls("send")
        data = json.loads(send[send.index("--body") + 1])["decision"]
        self.assertEqual(data["evidence"], [str(evidence)])
        self.assertIn("--approve-visual", data["instruction"])
        self.state(self.update("applying", item=key))
        self.state(self.update("verifying", item=key))
        sha = self.ws.git("rev-parse", "HEAD")
        self.error(self.update("applied", "--commit", sha, "--result", "Verified", item=key), "not recorded")
        gates["T-09"].update(visual_approved=True)
        self.ws.checkpoint(gates)
        self.state(self.update("applied", "--commit", sha, "--result", "Verified", item=key))

    def test_flush_rejects_visual_approval_for_replaced_evidence(self):
        ticket_key = f"{SESSION}_T-09"
        self.ws.checkpoint({"T-09": {"phase": "approved_gate", "role": "audit", "scope": {"visual": True}}})
        child = self.ws.worktree(f"aidlc/{SESSION}/T-09",
                                 self.ws.root / ".git" / "aidlc-scheduler" / SESSION / "worktrees" / "T-09")
        relative = f".agents/evidence_{ticket_key}/shot.png"
        self.ws.write(relative, "original evidence", child)
        decision = self.ws.payload(action="approve-visual", item=f"visual:{ticket_key}")
        self.assertEqual(self.state(self.ws.decide(decision))["records"][0]["delivery"], "queued")
        self.ws.write(relative, "replacement", child)
        self.state(self.ws.bind())
        record, = self.state(self.flush())["records"]
        self.assertEqual(record["delivery"], "queued")
        self.assertIn("changed", record["error"])
        self.assertEqual(self.ws.calls("send", "reply"), [])

    def test_malformed_input_and_copied_queue_are_json_errors(self):
        self.error(self.ws.run("bind"), "required", code=2)
        self.error(self.ws.run("decide", "--json-input", "["), "Expecting value")
        self.error(self.ws.decide(self.ws.payload(action=["apply"])), "Action does not apply")
        self.ws.proposal()
        self.state(self.ws.decide(self.ws.payload()))
        queue = self.ws.queue_path()
        original = queue.read_bytes()
        queue.write_text("[", encoding="utf-8")
        self.error(self.ws.run("list"), "Expecting value")
        queue.write_bytes(original)
        second = self.ws.worktree("parallel")
        other_queue = self.ws.queue_path(root=second, branch="parallel")
        other_queue.parent.mkdir()
        shutil.copyfile(queue, other_queue)
        self.error(self.ws.run("list", root=second), "workspace directory")
        self.assertEqual(queue.read_bytes(), original)


if __name__ == "__main__":
    unittest.main()
