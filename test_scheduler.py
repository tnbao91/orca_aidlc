import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch


class RoutingTest(unittest.TestCase):
    def test_worker_start_uses_ticket_root_even_when_current_targets_coordinator(self):
        with tempfile.TemporaryDirectory(prefix="scheduler routing ") as tmp:
            coordinator = Path(tmp).resolve() / "coordinator"
            root = Path(tmp).resolve() / "ticket's worktree"
            coordinator.mkdir()
            subprocess.run(["git", "init", "-q", str(root)], check=True)
            start = ["orca", "orchestration", "worker-start", "--spec", "Read the handoff.",
                     "--task-title", "review T-01", "--worktree", "current",
                     "--agent", "test", "--model", "test", "--json"]
            seen = []

            def fake_orca(argv, timeout=None):
                selector = argv[argv.index("--worktree") + 1]
                target = coordinator if selector == "current" else Path(selector.removeprefix("path:"))
                seen.append((argv, target, timeout))
                return object()

            with patch("pathlib.Path.cwd", return_value=root):
                from scheduler_core import route_worker_start

                wrapped = route_worker_start(fake_orca, root)
                receipt = wrapped(start, timeout=15)
            argv, target, timeout = seen[0]
            self.assertIsNotNone(receipt)
            self.assertEqual(target, root)
            self.assertIn("git rev-parse --show-toplevel", argv[4])
            self.assertTrue(argv[4].endswith("Read the handoff."))
            self.assertEqual(timeout, 15)
            self.assertEqual(start[8], "current")

    def test_route_worker_start_gates_keep_open_and_terminal_reuse(self):
        with tempfile.TemporaryDirectory(prefix="scheduler reuse ") as tmp:
            root = Path(tmp).resolve() / "ticket"
            subprocess.run(["git", "init", "-q", str(root)], check=True)
            from scheduler_core import SchedulerError, route_worker_start

            seen = []
            keep = ["orca", "orchestration", "worker-start", "--spec", "Spec", "--task-title", "implement T-01",
                    "--worktree", "current", "--agent", "test", "--model", "test", "--keep-open", "--json"]
            reuse = ["orca", "orchestration", "worker-start", "--spec", "Spec", "--task-title", "implement T-01",
                     "--terminal", "term_kept", "--keep-open", "--json"]
            with patch("pathlib.Path.cwd", return_value=root):
                legacy = route_worker_start(lambda argv, timeout=None: seen.append(argv), root)
                for bad in (keep, reuse):
                    with self.assertRaises(SchedulerError):
                        legacy(bad)
                confirmed = []
                managed = route_worker_start(lambda argv, timeout=None: seen.append(argv), root, confirmed.append)
                managed(reuse)
                with self.assertRaises(SchedulerError):
                    managed([*reuse[:-2], "--worktree", "current", "--keep-open", "--json"])
            self.assertEqual(confirmed, ["term_kept"])
            self.assertEqual(len(seen), 1)
            self.assertIn("git rev-parse --show-toplevel", seen[0][4])

    def test_stop_reused_managed_worker_confirms_release_with_retained_reason(self):
        from worker_guard import DispatchGuard, Worker
        guard = DispatchGuard(unittest.mock.Mock(), Path("/repo"), managed=True)
        worker = guard.worker = Worker("ctx_new", {"terminal": "term", "keepOpen": True}, 0)
        worker.managed, worker.origin, worker.prior_owner, worker.resource_id = True, "ctx_old", "ctx_old", "resource"
        resource = dict(id="resource", ownershipState="owned", ownerDispatchId=worker.id, originDispatchId="ctx_old",
                        priorOwnerDispatchIds=["ctx_old"], terminalHandle="term", retainedReason="user_requested")
        active = dict(dispatch=dict(id=worker.id, status="running", assigneeHandle="term"),
                      worker=dict(dispatchId=worker.id, agentTerminalHandle="term"), observation=dict(exactWorker=True),
                      terminal=dict(handle="term", worktreePath="/repo"), terminalResource=dict(resource, releaseState="retained"))
        released = dict(active, terminal=None, dispatch=dict(active["dispatch"], status="stopped"),
                        terminalResource=dict(resource, releaseState="released"))
        guard.call = unittest.mock.Mock(side_effect=[(active, True), ({}, False), (released, True)])
        self.assertTrue(guard.stop_worker(worker.id))
        guard.call.assert_any_call("worker-stop", worker, timeout=120)


SCRIPTS = Path(__file__).resolve().parent / ".agents/scripts"
FIXTURE_DISPATCH = """
import argparse
import json
import os
from pathlib import Path
import sys
import time

from aidlc_state import load_state, save_state, state_path, ticket_id
from dispatch_real import load_routing, routing_minutes, run_verification, verify_commands
import orca_record
import proposals

def main():
    p = argparse.ArgumentParser()
    p.add_argument("--role")
    p.add_argument("--handoff", type=Path, required=True)
    p.add_argument("--cleanup", action="store_true")
    p.add_argument("--refresh-spec", action="store_true")
    p.add_argument("--reset", action="store_true")
    args = p.parse_args()
    name = ticket_id(args.handoff)
    ticket = name.split("_", 2)[2]
    if args.cleanup:
        if proposals.undecided(name):
            sys.exit(1)
        state_path(args.handoff).unlink(missing_ok=True)
        return
    result = orca_record.run(["orca", "orchestration", "worker-start", "--spec", "Read ticket",
                              "--task-title", f"{args.role} {ticket}", "--worktree", "current",
                              "--agent", "sim", "--model", "sim", "--effort", "high", "--json"])
    if result.returncode:
        sys.exit(1)
    env = Path(os.environ["SCHEDULER_FIXTURE"])
    behavior = json.loads((env / "settings.json").read_text()).get(ticket, {})
    if args.role == "implement":
        state = load_state(args.handoff)
        if state is None or args.refresh_spec:
            save_state(args.handoff, {"ticket": name, "spec": args.handoff.read_text()})
        out = Path(behavior["file"])
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_bytes(behavior.get("text", ticket).encode().replace(b"<NUL>", bytes([0])))
        if behavior.get("visual"):
            target = Path(".agents") / f"evidence_{name}" / "screenshot.png"
            target.parent.mkdir()
            target.write_bytes(b"evidence")
        with args.handoff.open("a") as f:
            f.write("\\n## IMPLEMENTATION REPORT\\nSimulated change\\n")
    if args.role == "audit" and (behavior.get("proposal") or behavior.get("proposal_unlogged")):
        with args.handoff.open("a") as f:
            f.write("\\n## AUDIT VERDICT\\nAUDIT PASSED\\n\\n### Proposals\\n- Adjust a test rule\\n")
        if behavior.get("proposal"):
            proposals.record(name, "audit", "sim", ["Adjust a test rule"])
    count = sum(1 for line in (env / "events").read_text().splitlines()
                if line.split()[:3] == ["start", ticket, args.role])
    if args.role == "implement" and behavior.get("barrier"):
        deadline = time.monotonic() + 8
        while f"start {behavior['barrier']} implement" not in (env / "events").read_text():
            if time.monotonic() >= deadline:
                sys.exit("Other implementation did not start in parallel")
            time.sleep(0.025)
    if args.role == "implement" and behavior.get("latch"):
        deadline = time.monotonic() + 8
        while not (env / behavior["latch"]).exists():
            if time.monotonic() >= deadline:
                sys.exit("Test did not release interrupted dispatch")
            time.sleep(0.025)
    with (env / "events").open("a") as logfile:
        logfile.write(f"end {ticket} {args.role}\\n")
        if args.reset:
            logfile.write(f"reset {ticket} {args.role}\\n")
        if args.refresh_spec:
            logfile.write(f"refresh {ticket} {args.role}\\n")
    exits = behavior.get(args.role, [])
    if count <= len(exits):
        sys.exit(exits[count - 1])
"""

FIXTURE_ORCA = """
import json
import os
from pathlib import Path
import subprocess
import sys
import time

env = Path(os.environ["SCHEDULER_FIXTURE"])
repo = env / "batch"
root = Path.cwd()
command = sys.argv[1:]

def reply(result):
    print(json.dumps({"ok": True, "result": result}))

if command[:2] == ["worktree", "list"]:
    if (env / "hide-worktrees").exists():
        paths = [str(repo)]
    else:
        data = subprocess.check_output(["git", "worktree", "list", "--porcelain", "-z"], text=True)
        paths = [row.removeprefix("worktree ") for row in data.split(chr(0)) if row.startswith("worktree ")]
    print(json.dumps({"ok": True, "result": {"worktrees": [{"path": p, "hostId": "local"} for p in paths]}}))
elif command[:2] == ["orchestration", "worker-start"]:
    role, ticket = command[command.index("--task-title") + 1].split()
    ticket = ticket.rsplit("_", 1)[-1]
    prompt = command[command.index("--spec") + 1]
    reuse = "--terminal" in command
    if not reuse:
        assert command[command.index("--worktree") + 1] == f"path:{root}"
    if "git rev-parse --show-toplevel" not in prompt or repr(str(root)) not in prompt:
        sys.exit("Worker routed outside its ticket checkout or missing root check")
    with (env / "events").open("a") as logfile:
        logfile.write(f"start {ticket} {role}\\n")
    if "--keep-open" in command:
        prior_file = env / f"{ticket}-worker.json"
        prior = json.loads(prior_file.read_text()) if prior_file.exists() else {}
        count = prior.get("count", 0) + 1
        if reuse:
            assert command[command.index("--terminal") + 1] == prior["handle"]
            assert not prior["released"]
        worker = f"ctx_{ticket}_{count}"
        origin = prior["origin"] if reuse else worker
        handle = prior["handle"] if reuse else f"term_{ticket}_{count}"
        effort = prior["effort"] if reuse else command[command.index("--effort") + 1]
        prior_file.write_text(json.dumps(dict(count=count, worker=worker, origin=origin, handle=handle,
                                             prior=[prior["worker"]] if reuse else [], effort=effort,
                                             released=False)))
        config = json.loads((env / "settings.json").read_text())[ticket]
        with (env / "events").open("a") as logfile:
            logfile.write(f"assignment {ticket} {count} {effort} {'reuse' if reuse else 'fresh'}\\n")
        if (count == 1 and config.get("start_quota")) or (count == 5 and config.get("tier_one_quota")):
            reply(dict(dispatchId=worker, state="failed", terminal=handle, failureKind="usageLimitReached"))
            sys.exit(1)
        if count == 3 and config.get("latch"):
            deadline = time.monotonic() + 8
            while not (env / config["latch"]).exists():
                if time.monotonic() >= deadline:
                    sys.exit("Test did not release second-assignment launch")
                time.sleep(0.025)
        Path(config["file"]).write_text(f"attempt {count}\\n")
        handoff = next(Path(".agents").glob(f"handoff_*_{ticket}.md"))
        if config["visual"]:
            evidence = handoff.with_name(handoff.name.replace("handoff_", "evidence_")).with_suffix("")
            evidence.mkdir(exist_ok=True)
            (evidence / "screenshot.png").write_bytes(b"fixture")
            (evidence / "video.webm").write_bytes(b"fixture")
        verdict = "FAILED" if count <= config.get("failures", 0) else "COMPLETE"
        with handoff.open("a") as report:
            report.write(f"\\n## IMPLEMENTATION REPORT\\nIMPLEMENTATION {verdict}\\n")
        reply(dict(dispatchId=worker, state="ready", terminal=handle))
elif command[:2] in (["orchestration", "worker-show"], ["orchestration", "worker-release"]):
    worker = command[command.index("--dispatch") + 1]
    ticket = worker.split("_")[1]
    path = env / f"{ticket}-worker.json"
    details = json.loads(path.read_text())
    config = json.loads((env / "settings.json").read_text())[ticket]
    assert worker == details["worker"]
    handle = details["handle"]
    if command[1] == "worker-release":
        with (env / "events").open("a") as logfile:
            logfile.write(f"release {worker}\\n")
        if config.get("unsafe") == "pending_release":
            reply(dict(dispatchId=worker, state="release_pending"))
        else:
            details["released"] = True
            path.write_text(json.dumps(details))
            reply(dict(dispatchId=worker, state="released"))
    else:
        resource = dict(id="wtr_" + details["origin"], ownershipState="owned",
                        ownerDispatchId=worker, originDispatchId=details["origin"],
                        priorOwnerDispatchIds=details["prior"], terminalHandle=handle,
                        releaseState="retained", retainedReason="user_requested")
        terminal = dict(handle=handle, worktreePath=str(root))
        if config.get("unsafe") == "manual":
            terminal["userKeptOpen"] = True
        if config.get("unsafe") == "wrong_root":
            terminal["worktreePath"] = str(repo)
        if config.get("unsafe") == "wrong_origin" and details["prior"]:
            resource["originDispatchId"] = "ctx_unrelated"
        report_seen = env / f"{ticket}-settlement-polled"
        waiting = config.get("delayed_settlement") and "--full" in command and not report_seen.exists()
        if waiting:
            report_seen.touch()
        reply(dict(dispatch=dict(id=worker, status="dispatched" if waiting else "completed", assigneeHandle=handle),
                   terminal=terminal, observation=dict(status="live", exactWorker=True, agentWait=None),
                   worker=dict(dispatchId=worker, state="ready" if waiting else "succeeded", agentTerminalHandle=handle),
                   terminalResource=resource))
else:
    sys.exit("Unrecognized Orca command")
"""

FIXTURE_VERIFY = """
import json
import os
from pathlib import Path
import sys
import time

env = Path(os.environ["SCHEDULER_FIXTURE"])
tickets = {item["id"]: item for item in json.loads(Path("docs/BOARD.json").read_text())["tickets"]}
ticket = sys.argv[1]
if tickets[ticket]["status"] != "DONE":
    config = json.loads((env / "settings.json").read_text())[ticket]
    if Path.cwd().name != ticket or not config.get("trust"):
        sys.exit("Verification did not see the combined staged board")
    if config.get("verify_timeout"):
        time.sleep(5)
    with (env / "events").open("a") as logfile:
        logfile.write(f"verified {ticket}\\n")
    sys.exit(0)
with (env / "events").open("a") as logfile:
    logfile.write(f"combined {ticket}\\n")
if Path("one.txt").exists() and Path("two.txt").exists() and (env / "fail-combined").exists():
    sys.exit("Combined writes conflict")
"""


class BatchTest(unittest.TestCase):
    session = "s_abcdef"

    def setUp(self):
        directory = tempfile.TemporaryDirectory(prefix="scheduler batch ")
        self.addCleanup(directory.cleanup)
        self.temp = Path(directory.name).resolve()
        self.root = self.temp / "batch"
        self.root.mkdir()
        self.bin = self.temp / "bin"
        self.bin.mkdir()
        self.env = {**os.environ, "PATH": f"{self.bin}{os.pathsep}{os.environ['PATH']}",
                    "SCHEDULER_FIXTURE": str(self.temp), "PYTHONDONTWRITEBYTECODE": "1"}
        self.config = {}
        self.tickets = []
        (self.temp / "events").touch()
        self.executable("orca", FIXTURE_ORCA)
        self.git("init", "-q", "-b", "feat/batch")
        self.git("config", "user.name", "Scheduler Test")
        self.git("config", "user.email", "test@example.com")
        for name in ("scheduler.py", "scheduler_core.py", "worker_guard.py"):
            shutil.copyfile(SCRIPTS.parents[1] / name, self.root / name)
        scripts = self.root / ".agents/scripts"
        scripts.mkdir(parents=True)
        for path in SCRIPTS.glob("*.py"):
            if not path.name.startswith("test_"):
                shutil.copyfile(path, scripts / path.name)
        shutil.copyfile(scripts / "dispatch.py", scripts / "dispatch_real.py")
        (scripts / "dispatch.py").write_text(FIXTURE_DISPATCH)
        self.write(".agents/routing.json", "{}\n")
        self.write(".gitignore", ".agents/handoff_*.md\n.agents/review_*.md\n.agents/evidence_*/\n__pycache__/\n")
        self.write("docs/PRD.md", "- **Version:** " + chr(96) + "v1.1" + chr(96) + "\n")
        self.write("docs/ARCHITECTURE.md", "Version: v1.1\n")
        self.write("verify_fixture.py", FIXTURE_VERIFY)
        self.journal = self.root / ".git/aidlc-scheduler" / self.session
        self.runner = [sys.executable, str(self.root / "scheduler.py"), "--session", self.session, "--legacy-workflow"]

    def use_trust(self):
        self.runner.pop()
        scripts = self.root / ".agents/scripts"
        (scripts / "dispatch_real.py").replace(scripts / "dispatch.py")
        routing = json.loads((SCRIPTS.parent / "routing.json").read_text())
        routing.update(orca_usage=False, record_runs=False, catalog=[{"agent": "sol", "provider": "openai", "tier": 2}])
        self.write(".agents/routing.json", json.dumps(routing))
        self.write(".orca/config.json", (SCRIPTS.parents[1] / ".orca/config.json").read_text())

    def executable(self, name, source):
        target = self.bin / name
        target.write_text(f"#!{sys.executable}\n" + source)
        target.chmod(0o755)

    def write(self, name, contents):
        path = self.root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(contents)
        return path

    def git(self, *args):
        return subprocess.check_output(["git", *args], cwd=self.root, env=self.env, text=True).strip()

    def add_ticket(self, number, file, *, scope=None, deps=(), visual=False, **behavior):
        ticket = f"T-{number:02d}"
        visual_review = "REQUIRED" if visual else "NOT_REQUIRED"
        self.tickets.append({"id": ticket, "status": "PENDING", "depends_on": list(deps),
                             "prd_version": "v1.1", "arch_version": "v1.1", "visual_review": visual_review})
        self.config[ticket] = {"file": file, "visual": visual, **behavior}
        self.write(f".agents/handoff_{self.session}_{ticket}.md",
                   f"# {ticket}\nCOMPLEXITY: HIGH\nVISUAL_REVIEW: {visual_review}\n\n## Allowed Files\n"
                   f"- {chr(96)}{scope or file}{chr(96)}\n\n## Tests\n"
                   f"VERIFY_CMD: python3 verify_fixture.py {ticket}\n")
        return ticket

    def commit(self):
        self.write("docs/BOARD.json", json.dumps({"tickets": self.tickets}, indent=2))
        (self.temp / "settings.json").write_text(json.dumps(self.config))
        self.git("add", ".")
        self.git("commit", "-qm", "test: base")
        return self.git("rev-parse", "HEAD")

    def schedule(self, *args, code=0):
        result = subprocess.run([*self.runner, *args], cwd=self.root, env=self.env, text=True,
                                capture_output=True, timeout=20)
        self.assertEqual(result.returncode, code, result.stdout + result.stderr)
        return result.stdout + result.stderr

    def events(self):
        return (self.temp / "events").read_text().splitlines()

    def wait_for(self, check):
        deadline = time.monotonic() + 8
        while not check():
            if time.monotonic() >= deadline:
                self.fail(f"Timed out waiting for scheduler; events: {self.events()}")
            time.sleep(0.03)

    def statuses(self):
        return {item["id"]: item["status"] for item in json.loads((self.root / "docs/BOARD.json").read_text())["tickets"]}

    def test_default_trust_qualifies_verified_tree_and_waits_for_visual_approval(self):
        self.use_trust()
        ticket = self.add_ticket(1, "file.txt", trust=True, visual=True, delayed_settlement=True)
        self.commit()
        output = self.schedule(code=1)
        self.assertIn("PENDING_USER_REVIEW", output)
        self.assertEqual(self.events(), ["start T-01 implement", "assignment T-01 1 high fresh",
                                        "verified T-01", "release ctx_T-01_1"])
        record = json.loads((self.journal / "state.json").read_text())["tickets"][ticket]
        self.assertEqual(record["phase"], "approved_gate")
        self.assertEqual(record["verified_tree"], record["audit_tree"])
        self.assertTrue(record["state_digest"])
        self.schedule("--resume", "--approve-visual", ticket)
        self.assertEqual(self.statuses()[ticket], "DONE")
        self.assertEqual(self.events()[-1], "combined T-01")

    def test_recovered_trust_receipt_rejects_edits_after_verification(self):
        self.use_trust()
        ticket = self.add_ticket(1, "file.txt", trust=True, visual=True)
        self.commit()
        self.schedule(code=1)
        checkpoint = self.journal / "state.json"
        state = json.loads(checkpoint.read_text())
        state["tickets"][ticket]["phase"] = "running"
        checkpoint.write_text(json.dumps(state))
        (self.journal / "worktrees" / ticket / "file.txt").write_text("unverified edit\n")
        self.assertIn("changed after implementation verification", self.schedule("--resume", code=1))
        self.assertEqual(self.statuses()[ticket], "PENDING")
        self.assertEqual(self.events().count("start T-01 implement"), 1)

    def test_explicit_second_assignment_rejects_selection_then_blocks_without_a_third(self):
        self.use_trust()
        first = self.add_ticket(1, "file.txt", trust=True, failures=4)
        second = self.add_ticket(2, "other.txt", trust=True)
        self.commit()
        output = self.schedule(code=1)
        self.assertIn("exit 10", output)
        paused = json.loads((self.journal / "state.json").read_text())["tickets"][first]
        self.assertEqual((paused.get("refresh"), paused.get("reset")), (False, False))
        self.assertEqual(self.statuses()[second], "DONE")
        self.assertIn("use --next-assignment", self.schedule("--resume", "--retry", first, code=1))
        rejected = self.schedule("--resume", "--next-assignment", first, "--agent", "luna", "--effort", "xhigh", code=1)
        self.assertIn("did not open", rejected)
        self.schedule("--resume", code=1)
        self.assertIn("BLOCKED", self.schedule("--resume", "--next-assignment", first, "--effort", "xhigh", code=1))
        self.assertIn("BLOCKED", self.schedule("--resume", "--retry", first, "--reset", first, code=1))
        self.assertIn("not awaiting", self.schedule("--resume", "--next-assignment", first, "--effort", "max", code=1))
        self.assertEqual([event for event in self.events() if event.startswith("assignment T-01")],
                         ["assignment T-01 1 high fresh", "assignment T-01 2 high reuse",
                          "assignment T-01 3 xhigh fresh", "assignment T-01 4 xhigh reuse"])
        handoff = self.journal / "worktrees" / first / ".agents" / f"handoff_{self.session}_{first}.md"
        self.assertEqual(handoff.read_text().count("## ASSIGNMENT FAILURE REPORT"), 2)

    def test_user_approved_tier_one_runs_once_after_both_assignments(self):
        self.run_tier_one_scenario(4)

    def test_user_approved_tier_one_failure_stays_blocked(self):
        self.run_tier_one_scenario(5)

    def test_user_approved_tier_one_quota_failure_has_no_fallback(self):
        self.run_tier_one_scenario(4, tier_one_quota=True)

    def run_tier_one_scenario(self, failures, tier_one_quota=False):
        self.use_trust()
        routing = self.root / ".agents/routing.json"
        settings = json.loads(routing.read_text())
        settings["catalog"].append({"agent": "astra", "provider": "openai", "tier": 1})
        routing.write_text(json.dumps(settings))
        ticket = self.add_ticket(1, "file.txt", trust=True, failures=failures, tier_one_quota=tier_one_quota)
        self.commit()
        approval = ("--resume", "--approve-tier-one", ticket, "--agent", "astra", "--approval-ref", "user-msg-1")
        self.assertIn("No checkpoint", self.schedule(*approval, code=1))
        self.assertIn("exit 10", self.schedule(code=1))
        self.assertIn("not awaiting", self.schedule(*approval, code=1))
        self.assertIn("exit 6", self.schedule("--resume", "--next-assignment", ticket, "--effort", "xhigh", code=1))
        passed = failures == 4 and not tier_one_quota
        if passed:
            self.schedule(*approval)
        else:
            self.assertIn("exit 6", self.schedule(*approval, code=1))
        self.assertEqual(self.statuses()[ticket], "DONE" if passed else "PENDING")
        self.assertEqual(self.events().count("assignment T-01 5 xhigh fresh"), 1)
        self.assertIn("not awaiting", self.schedule(*approval, code=1))
        self.assertEqual(len([event for event in self.events() if event.startswith("assignment ")]), 5)

    def test_second_assignment_recovers_original_receipt_after_coordinator_restart(self):
        self.use_trust()
        ticket = self.add_ticket(1, "file.txt", trust=True, failures=2, latch="release-second")
        self.commit()
        self.schedule(code=1)
        process = subprocess.Popen([*self.runner, "--resume", "--next-assignment", ticket, "--effort", "xhigh"],
                                   cwd=self.root, env=self.env, stdout=subprocess.DEVNULL)
        try:
            self.wait_for(lambda: "assignment T-01 3 xhigh fresh" in self.events())
        finally:
            process.kill()
            process.wait(timeout=5)
            (self.temp / "release-second").touch()
        self.wait_for(lambda: len(list((self.journal / "logs").glob("*.json"))) == 2)
        self.schedule("--resume")
        self.assertEqual(self.statuses()[ticket], "DONE")
        self.assertEqual(self.events().count("start T-01 implement"), 3)

    def test_unsafe_trust_terminal_cannot_be_released_or_counted_as_quality_failure(self):
        self.use_trust()
        ticket = self.add_ticket(1, "file.txt", trust=True, unsafe="manual", failures=2)
        self.commit()
        self.assertIn("exit 1:", self.schedule(code=1))
        self.assertEqual(self.events(), ["start T-01 implement", "assignment T-01 1 high fresh"])
        frozen = json.loads((self.root / ".git/aidlc-state" / f"{self.session}_{ticket}.json").read_text())
        self.assertEqual(frozen["trust_assignment"]["failures"], [])

    def test_verification_timeout_releases_worker_without_counting_quality_failure(self):
        self.use_trust()
        routing = self.root / ".agents/routing.json"
        settings = json.loads(routing.read_text())
        settings["verify_timeout_minutes"] = 0.02
        routing.write_text(json.dumps(settings))
        ticket = self.add_ticket(1, "file.txt", trust=True, verify_timeout=True)
        self.commit()
        self.assertIn("exit 1:", self.schedule(code=1))
        self.assertEqual(self.events(), ["start T-01 implement", "assignment T-01 1 high fresh", "release ctx_T-01_1"])
        frozen = json.loads((self.root / ".git/aidlc-state" / f"{self.session}_{ticket}.json").read_text())
        self.assertEqual(frozen["trust_assignment"]["failures"], [])
        self.assertNotIn("session", frozen["trust_assignment"])

    def test_reuse_requires_the_proven_origin_and_unconfirmed_release_never_publishes(self):
        self.use_trust()
        for number, (unsafe, failures) in enumerate((("wrong_origin", 1), ("pending_release", 0), ("wrong_root", 0)), 1):
            self.add_ticket(number, f"file-{number}.txt", trust=True, unsafe=unsafe, failures=failures)
        self.commit()
        output = self.schedule(code=1)
        for ticket in self.config:
            with self.subTest(ticket=ticket):
                self.assertIn(f"{ticket} exit 1:", output)
                self.assertEqual(self.statuses()[ticket], "PENDING")
        self.assertEqual([event for event in self.events() if event.startswith("release ")], ["release ctx_T-02_1"])

    def test_trust_quota_fallback_releases_owned_worker_without_quality_failure(self):
        self.use_trust()
        routing = self.root / ".agents/routing.json"
        settings = json.loads(routing.read_text())
        settings["catalog"] = [{"agent": "opus", "provider": "anthropic", "tier": 2},
                               {"agent": "sol", "provider": "openai", "tier": 2}]
        routing.write_text(json.dumps(settings))
        ticket = self.add_ticket(1, "file.txt", trust=True, start_quota=True)
        self.commit()
        self.schedule()
        self.assertEqual(self.statuses()[ticket], "DONE")
        self.assertEqual([event for event in self.events() if event.startswith(("assignment ", "release "))],
                         ["assignment T-01 1 high fresh", "release ctx_T-01_1",
                          "assignment T-01 2 high fresh", "release ctx_T-01_2"])

    def test_parallel_jobs_dependencies_overlap_and_binary_diff(self):
        self.add_ticket(1, "src/a/a.txt", scope="src/a/**", barrier="T-02")
        self.add_ticket(2, "src/b/data.bin", text="hello<NUL>world", barrier="T-01")
        self.add_ticket(3, "src/a/b.txt")
        self.add_ticket(4, "last.txt", deps=["T-02"])
        self.commit()
        output = self.schedule("--dry-run", "--jobs", "2")
        self.assertIn("T-01 / T-03 CONFLICT", output)
        self.assertIn("T-04 DEFERRED (waiting for T-02)", output)
        self.assertFalse(self.journal.exists())
        self.schedule("--jobs", "2")
        events = self.events()
        self.assertLess(events.index("start T-02 implement"), events.index("end T-01 implement"))
        self.assertLess(events.index("start T-01 implement"), events.index("end T-02 implement"))
        self.assertLess(events.index("combined T-01"), events.index("start T-03 review"))
        self.assertLess(events.index("combined T-02"), events.index("start T-04 review"))
        active = peak = 0
        for event in events:
            if event.startswith("start "):
                active += 1
                peak = max(peak, active)
            elif event.startswith("end "):
                active -= 1
        self.assertEqual(peak, 2)
        self.assertEqual(list(self.statuses().values()), ["DONE"] * 4)
        self.assertEqual((self.root / "src/b/data.bin").read_bytes(), b"hello\0world")
        self.assertEqual(self.git("rev-list", "--count", "HEAD"), "5")
        self.assertEqual(self.git("status", "--porcelain"), "")
        self.assertEqual(self.git("worktree", "list", "--porcelain").count("worktree "), 1)

    def test_failed_ticket_isolated_and_requires_explicit_retry(self):
        self.add_ticket(1, "paused", review=[2])
        self.add_ticket(2, "working")
        self.add_ticket(3, "dependent", deps=["T-01"])
        self.commit()
        self.assertIn("providers hit quota", self.schedule(code=1))
        self.assertEqual(self.statuses(), {"T-01": "PENDING", "T-02": "DONE", "T-03": "PENDING"})
        self.schedule("--resume", code=1)
        self.assertEqual(self.events().count("start T-01 review"), 1)
        self.schedule("--resume", "--retry", "T-01", "--jobs", "1")
        self.assertEqual(self.events().count("start T-01 review"), 2)
        self.assertEqual(self.statuses()["T-03"], "DONE")

    def test_gate_and_audit_retries_then_block_requires_reset(self):
        self.add_ticket(1, "file.txt", implement=[3, 0, 6], audit=[5])
        self.commit()
        self.assertIn("BLOCKED", self.schedule(code=1))
        starts = [event for event in self.events() if event.startswith("start")]
        self.assertEqual(starts, ["start T-01 review", "start T-01 implement", "start T-01 implement",
                                  "start T-01 audit", "start T-01 implement"])
        self.schedule("--resume", "--retry", "T-01", code=1)
        self.assertEqual(starts, [event for event in self.events() if event.startswith("start")])
        self.schedule("--resume", "--retry", "T-01", "--reset", "T-01")
        self.assertIn("reset T-01 implement", self.events())

    def test_tamper_halts_all_further_launches(self):
        self.add_ticket(1, "one.txt", implement=[7])
        self.add_ticket(2, "two.txt")
        head = self.commit()
        self.assertIn("STATE TAMPER", self.schedule("--jobs", "1", code=1))
        self.assertIn("STATE TAMPER", self.schedule("--resume", "--retry", "T-01", code=1))
        self.assertNotIn("start T-02 review", self.events())
        self.assertEqual(self.git("rev-parse", "HEAD"), head)

    def test_retry_after_exit_8_reviews_changed_spec_and_refreshes_frozen_state(self):
        self.add_ticket(1, "file.txt", implement=[8])
        self.commit()
        self.assertIn("exit 8", self.schedule(code=1))
        handoff = self.journal / f"worktrees/T-01/.agents/handoff_{self.session}_T-01.md"
        handoff.write_text(handoff.read_text().replace("## Tests", "## Revised tests"))
        self.schedule("--resume", "--retry", "T-01")
        events = self.events()
        self.assertEqual(events.count("start T-01 review"), 2)
        self.assertIn("refresh T-01 implement", events)

    def test_visual_and_proposals_both_block_publication(self):
        self.add_ticket(1, "visual.txt", visual=True, proposal=True)
        head = self.commit()
        self.assertIn("PENDING_USER_REVIEW", self.schedule(code=1))
        evidence = self.journal / "worktrees/T-01" / f".agents/evidence_{self.session}_T-01/screenshot.png"
        self.assertTrue(evidence.exists())
        self.assertIn("Adjust a test rule", self.schedule("--resume", "--approve-visual", "T-01", code=1))
        self.assertEqual(self.git("rev-parse", "HEAD"), head)
        subprocess.run([sys.executable, ".agents/scripts/proposals.py", "--decide", "all", "--ticket",
                        f"{self.session}_T-01", "--decision", "accepted", "--note", "Lead approved"],
                       check=True, capture_output=True, cwd=self.root, env=self.env)
        self.schedule("--resume")
        self.assertEqual(self.statuses()["T-01"], "DONE")

    def test_combined_failure_keeps_batch_and_ticket_work_then_retries(self):
        self.add_ticket(1, "one.txt")
        self.add_ticket(2, "two.txt", deps=["T-01"])
        self.commit()
        flag = self.temp / "fail-combined"
        flag.touch()
        self.assertIn("Combined writes conflict", self.schedule(code=1))
        self.assertEqual(self.statuses(), {"T-01": "DONE", "T-02": "PENDING"})
        self.assertEqual(self.git("rev-list", "--count", "HEAD"), "2")
        self.assertFalse((self.root / "two.txt").exists())
        self.assertTrue((self.journal / "worktrees/T-02/two.txt").is_file())
        self.assertTrue(list((self.journal / "integrations").glob("T-02-*")))
        flag.unlink()
        self.schedule("--resume", "--retry", "T-02")
        self.assertEqual(self.events().count("start T-02 audit"), 1)

    def test_unlogged_worker_proposal_blocks_publication(self):
        self.add_ticket(1, "file.txt", proposal_unlogged=True)
        head = self.commit()
        result = self.schedule(code=1)
        self.assertIn("proposals missing from the dispatch ledger", result)
        self.assertIn("Adjust a test rule", result)
        self.assertEqual(self.git("rev-parse", "HEAD"), head)

    def test_missing_orca_registration_refuses_worker_start(self):
        self.add_ticket(1, "file.txt")
        self.commit()
        flag = self.temp / "hide-worktrees"
        flag.touch()
        self.schedule(code=1)
        self.assertEqual(self.events(), [])
        log = next((self.journal / "logs").glob("*.log"))
        self.assertIn("no unique active local registration", log.read_text())
        flag.unlink()
        self.schedule("--resume", "--retry", "T-01")

    def test_killed_coordinator_resumes_receipt_without_duplicate_and_locks(self):
        self.add_ticket(1, "file.txt", latch="release")
        self.commit()
        proc = subprocess.Popen(self.runner, cwd=self.root, env=self.env, stdout=subprocess.DEVNULL)
        try:
            self.wait_for(lambda: "start T-01 implement" in self.events())
            self.assertIn("Another scheduler", self.schedule("--resume", code=1))
        finally:
            proc.kill()
            proc.wait(timeout=5)
        checkpoint = self.journal / "state.json"
        legacy = json.loads(checkpoint.read_text())
        legacy.pop("workflow")
        checkpoint.write_text(json.dumps(legacy))
        self.runner.remove("--legacy-workflow")
        try:
            self.assertIn("Uncertain dispatch", self.schedule("--resume", code=1))
        finally:
            (self.temp / "release").touch()
        self.wait_for(lambda: len(list((self.journal / "logs").glob("*.json"))) == 2)
        self.schedule("--resume")
        self.assertEqual(self.events().count("start T-01 implement"), 1)
        self.assertEqual(self.git("rev-list", "--count", "HEAD"), "2")

    def test_resume_after_fast_forward_does_not_commit_twice(self):
        self.add_ticket(1, "file.txt")
        self.commit()
        real_git = shutil.which("git")
        self.executable("git", f"""
import os
import signal
import subprocess
import sys
ret = subprocess.call([{real_git!r}, *sys.argv[1:]])
if ret == 0 and sys.argv[1:3] == ["merge", "--ff-only"]:
    os.kill(os.getppid(), signal.SIGKILL)
sys.exit(ret)
""")
        result = subprocess.run(self.runner, cwd=self.root, env=self.env, capture_output=True, timeout=20)
        self.assertEqual(result.returncode, -signal.SIGKILL, result.stderr)
        self.assertEqual(self.statuses()["T-01"], "DONE")
        self.schedule("--resume")
        self.assertEqual(self.git("rev-list", "--count", "HEAD"), "2")
        self.assertEqual(self.events().count("combined T-01"), 1)

    def test_validation_refuses_branch_cycle_versions_and_unsafe_paths(self):
        self.add_ticket(1, "file.txt", deps=["T-02"])
        self.add_ticket(2, "file2.txt", deps=["T-01"])
        self.commit()
        self.assertIn("dependency cycle", self.schedule("--dry-run", code=1))
        self.tickets[0]["depends_on"] = []
        self.tickets[1]["prd_version"] = "v1.0"
        self.commit()
        self.assertIn("stale or missing prd_version", self.schedule("--dry-run", code=1))
        self.tickets[1]["prd_version"] = "v1.1"
        self.commit()
        handoff = self.root / f".agents/handoff_{self.session}_T-01.md"
        handoff.write_text(handoff.read_text().replace("file.txt", "../file.txt"))
        self.assertIn("unsafe Allowed Files", self.schedule("--dry-run", code=1))
        self.git("branch", "-m", "main")
        self.assertIn("feature batch branch", self.schedule("--dry-run", code=1))
        self.assertFalse(self.journal.exists())


if __name__ == "__main__":
    unittest.main()
