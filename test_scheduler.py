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

env = Path(os.environ["SCHEDULER_FIXTURE"])
repo = env / "batch"
root = Path.cwd()
command = sys.argv[1:]
if command[:2] == ["worktree", "list"]:
    if (env / "hide-worktrees").exists():
        paths = [str(repo)]
    else:
        data = subprocess.check_output(["git", "worktree", "list", "--porcelain", "-z"], text=True)
        paths = [row.removeprefix("worktree ") for row in data.split(chr(0)) if row.startswith("worktree ")]
    print(json.dumps({"ok": True, "result": {"worktrees": [{"path": p, "hostId": "local"} for p in paths]}}))
elif command[:2] == ["orchestration", "worker-start"]:
    role, ticket = command[command.index("--task-title") + 1].split()
    selector = command[command.index("--worktree") + 1]
    target = repo if selector == "current" else Path(selector.removeprefix("path:"))
    prompt = command[command.index("--spec") + 1]
    if target != root or "git rev-parse --show-toplevel" not in prompt or repr(str(root)) not in prompt:
        sys.exit("Worker routed outside its ticket checkout or missing root check")
    with (env / "events").open("a") as logfile:
        logfile.write(f"start {ticket} {role}\\n")
else:
    sys.exit("Unrecognized Orca command")
"""

FIXTURE_VERIFY = """
import json
import os
from pathlib import Path
import sys

env = Path(os.environ["SCHEDULER_FIXTURE"])
tickets = {item["id"]: item for item in json.loads(Path("docs/BOARD.json").read_text())["tickets"]}
ticket = sys.argv[1]
if tickets[ticket]["status"] != "DONE":
    sys.exit("Verification did not see the combined staged board")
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
        self.runner = [sys.executable, str(self.root / "scheduler.py"), "--session", self.session]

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
                   f"# {ticket}\nVISUAL_REVIEW: {visual_review}\n\n## Allowed Files\n"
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
