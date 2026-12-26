import argparse
import os
from pathlib import Path
import re
import subprocess
import sys
import time
import uuid

sys.dont_write_bytecode = True

from scheduler_core import (
    BOARD_PATH, SESSION_ID, TICKET_ID, SchedulerError, aidlc_state, atomic_write, branch_at,
    check_slop, clean, common_dir, coordinator_lock, git, git_text, head_at, names, read_board,
    read_json, repo_root, require, scopes_overlap, snapshot, spec_info, verify_checkout, write_json,
)
import proposals
import spec_lint

CORE = Path(__file__).resolve().with_name("scheduler_core.py")
ROLES = {"review", "implement", "audit"}
STOP_REASONS = {
    1: "dispatch error; inspect the role log and resolve the cause",
    2: "providers hit quota; wait for capacity",
    4: "reviewer or auditor edited files; inspect and restore the checkout",
    6: "BLOCKED; obtain user approval before resetting",
    7: "STATE TAMPER; investigate manually without retry, reset or cleanup",
    8: "spec review required; update the child handoff from the review",
    9: "credentials failed; fix the provider and clear its dispatch cooldown",
    10: "first assignment paused; use --resume --next-assignment with --agent and/or --effort",
}


class Scheduler:
    def __init__(self, root, args):
        self.root = repo_root(root)
        self.args = args
        self.branch = branch_at(root)
        require(self.branch.casefold() not in {"main", "master"}, "Run the scheduler from a feature batch branch")
        require(clean(root), "Batch worktree must be clean")
        self.common = common_dir(root)
        self.home = self.common / "aidlc-scheduler"
        self.location = self.home / args.session
        require(self.location == self.location.resolve(), f"Unsafe scheduler state path: {self.location}")
        self.journal = self.location / "state.json"
        self.board, self.tickets = read_board(root)
        self.running = {}
        self.state = {"format": 1, "root": str(root), "branch": self.branch,
                      "head": head_at(root), "tickets": {},
                      "workflow": "legacy" if args.legacy_workflow else "trust"}
        self.entries = self.state["tickets"]

    def save(self):
        write_json(self.journal, self.state)

    def load(self):
        if self.journal.exists():
            require(self.args.resume or self.args.dry_run,
                    f"{self.args.session} already has a checkpoint; use --resume")
            saved = read_json(self.journal)
            for key in ("format", "root", "branch"):
                require(saved.get(key) == self.state[key], f"Checkpoint {key} does not match this batch")
            require(saved.get("workflow", "legacy") in ("legacy", "trust"), "Unknown checkpoint workflow")
            self.state = saved
            self.entries = saved["tickets"]
            require(not self.args.legacy_workflow or not self.trust,
                    "Cannot switch a Trust but Verify checkpoint to legacy roles")
            require(self.entries.keys() <= self.tickets.keys(),
                    "Checkpoint tickets are missing from the board")
        else:
            require(not self.args.resume, f"No checkpoint to resume at {self.journal}")

        publishing = [record for record in self.entries.values() if record["phase"] == "publish"]
        allowed_heads = {self.state["head"], *(record["commit"] for record in publishing)}
        require(head_at(self.root) in allowed_heads,
                f"Batch HEAD moved outside the scheduler. Inspect {self.journal} before proceeding.")
        self.plans = self.pending_plans()

    @property
    def trust(self):
        return self.state.get("workflow") == "trust"

    def pending_plans(self):
        result = {}
        for ticket, item in self.tickets.items():
            if ticket in self.entries:
                result[ticket] = self.entries[ticket]["scope"]
            elif item["status"] == "PENDING":
                path = self.handoff(ticket, self.root)
                result[ticket] = spec_info(path, item)
                text = path.read_text(encoding="utf-8")
                require(not aidlc_state.has_worker_output(text),
                        f"New handoff {path} contains worker output")
                errors, _ = spec_lint.lint(text, self.root)
                require(not errors, f"Invalid pending handoff {path}:\n" + "\n".join(errors))
                git(self.root, "check-ignore", "--", str(path.relative_to(self.root)))
        return result

    def handoff(self, ticket, root=None):
        return (root or self.child(ticket)) / ".agents" / f"handoff_{self.args.session}_{ticket}.md"

    def child(self, ticket):
        return self.location / "worktrees" / ticket

    def child_branch(self, ticket):
        return f"aidlc/{self.args.session}/{ticket}"

    def staged_integration(self, record):
        name = record["integration"]
        ticket, _, token = name.rpartition("-")
        require(TICKET_ID.fullmatch(ticket), "Invalid integration checkout in checkpoint")
        self.receipt(token)
        return self.location / "integrations" / name

    def checkout(self, ticket, record):
        root = self.child(ticket)
        verify_checkout(root, self.common, self.child_branch(ticket), record["base"])
        return root

    def ready(self, ticket):
        return all(self.tickets[dep]["status"] == "DONE"
                   and (dep not in self.entries or self.entries[dep]["phase"] == "done")
                   for dep in self.tickets[ticket]["depends_on"])

    def dry_run(self):
        for ticket in self.tickets:
            if ticket in self.entries:
                print(f"{ticket} {self.entries[ticket]['phase']}")
            elif ticket in self.plans:
                awaiting = [dep for dep in self.tickets[ticket]["depends_on"]
                            if self.tickets[dep]["status"] != "DONE"
                            or (dep in self.entries and self.entries[dep]["phase"] != "done")]
                print(f"{ticket} DEFERRED (waiting for {', '.join(awaiting)})" if awaiting else f"{ticket} READY")
        candidates = [ticket for ticket in self.plans if self.entries.get(ticket, {}).get("phase") != "done"]
        for i, ticket in enumerate(candidates):
            for other in candidates[i + 1:]:
                if scopes_overlap(self.plans[ticket], self.plans[other]):
                    print(f"{ticket} / {other} CONFLICT (Allowed Files may overlap)")
        print(f"Maximum concurrent roles: {self.args.jobs}")

    def inspect_other_sessions(self):
        for path in self.home.glob("*/state.json"):
            if path == self.journal:
                continue
            previous = read_json(path)
            if previous["branch"] == self.branch or previous["root"] == str(self.root):
                require(all(entry["phase"] == "done" for entry in previous["tickets"].values()),
                        f"Another session owns this batch: {path}")

    def create(self, ticket):
        root = self.child(ticket)
        branch = self.child_branch(ticket)
        handoff = self.handoff(ticket)
        if ticket not in self.entries:
            name = aidlc_state.ticket_id(handoff)
            directory = aidlc_state.state_dir()
            require(not (directory / f"{name}.json").exists()
                    and not (directory / "reviews" / f"{name}.json").exists(),
                    f"{ticket} already has dispatch state for this session")
            require(not root.exists()
                    and f"refs/heads/{branch}" not in git_text(self.root, "for-each-ref", "--format=%(refname)",
                                                              f"refs/heads/{branch}").splitlines(),
                    f"Checkout or branch for {ticket} already exists")
            self.check_batch(self.state["head"])
            self.entries[ticket] = {"phase": "create", "base": self.state["head"],
                                    "scope": self.plans[ticket], "failures": 0}
            self.save()
        record = self.entries[ticket]
        if not root.exists():
            git(self.root, "worktree", "add", "-b", branch, str(root), record["base"])
        self.checkout(ticket, record)
        require(clean(root), f"New ticket checkout is dirty: {root}")
        source = self.handoff(ticket, self.root)
        require(spec_info(source, self.tickets[ticket]) == record["scope"], f"Scope changed for {source}")
        require(handoff.parent == handoff.parent.resolve(), f"Unsafe handoff directory {handoff.parent}")
        require(not aidlc_state.has_worker_output(source.read_text(encoding="utf-8")),
                f"New handoff {source} contains worker output")
        if handoff.exists():
            require(handoff == handoff.resolve() and handoff.read_bytes() == source.read_bytes(),
                    f"Ticket handoff differs from its source at {handoff}")
        else:
            atomic_write(handoff, source.read_bytes())
        self.change(record, "implement" if self.trust else "review")

    def change(self, record, phase, **values):
        record.update(phase=phase, **values)
        self.save()

    def check_batch(self, expected):
        require(branch_at(self.root) == self.branch and head_at(self.root) == expected and clean(self.root),
                "Batch branch, HEAD or working tree changed during scheduling")

    def receipt(self, token):
        require(isinstance(token, str) and len(token) == 32 and all(c in "0123456789abcdef" for c in token),
                "Invalid role token in checkpoint")
        return self.location / "logs" / f"{token}.json"

    def launch(self, ticket, record):
        role = record["phase"]
        root = self.checkout(ticket, record)
        handoff = self.handoff(ticket)
        require(spec_info(handoff, self.tickets[ticket]) == record["scope"],
                f"{ticket} handoff scope or visual review changed; this reservation cannot be changed")
        flags = []
        if role == "audit":
            current = snapshot(root, self.location)
            require(current == record["verified_tree"], f"{ticket} changed after implementation verification")
            record["audit_tree"] = current
        if role == "implement":
            if self.trust:
                flags.append("--trust-verify")
                if selection := record.get("next_assignment"):
                    flags.append("--next-assignment")
                    for key, value in selection.items():
                        flags.extend((f"--{key}", value))
                if approval := record.get("tier_one_approval"):
                    flags.extend(("--approve-tier-one", approval["ref"], "--agent", approval["agent"]))
                    if approval.get("effort"):
                        flags.extend(("--effort", approval["effort"]))
            if record.get("refresh"):
                flags.append("--refresh-spec")
            if record.get("reset"):
                flags.append("--reset")
        token = uuid.uuid4().hex
        receipt = self.receipt(token)
        log = receipt.with_suffix(".log")
        self.change(record, "running", role=role, token=token)
        print(f"{ticket} {role} in {root}. Log {log}", flush=True)
        argv = [sys.executable, "-u", str(CORE), "dispatch", str(root), str(receipt),
                "--role", role, "--handoff", str(handoff.relative_to(root)), *flags]
        with log.open("xb") as output:
            self.running[ticket] = subprocess.Popen(argv, cwd=root, stdout=output, stderr=subprocess.STDOUT,
                                                    start_new_session=True)

    def finish_role(self, ticket, record, process_code=None):
        receipt = self.receipt(record["token"])
        require(receipt.is_file(),
                f"Uncertain {record['role']} for {ticket}. Inspect {receipt.with_suffix('.log')} and Orca. "
                "The scheduler will not start a replacement.")
        result = read_json(receipt)
        code = result.get("code")
        require(type(code) is int and (process_code is None or process_code == code),
                f"Invalid dispatch exit receipt: {receipt}")
        role = record["role"]
        tier_one_consumed = False
        if code != 7 and self.trust and (record.get("next_assignment") or record.get("tier_one_approval")):
            frozen = aidlc_state.load_state(self.handoff(ticket)) or {}
            tier_one_consumed = bool(frozen.get("tier_one_attempt"))
            if record.get("next_assignment") and frozen.get("trust_assignment", {}).get("number") == 2:
                record.pop("next_assignment")
            record.pop("tier_one_approval", None)
        if role == "implement" and code in {0, 3, 6, 10}:
            record.update(refresh=False, reset=False)
        if code == 0:
            if self.trust:
                self.qualify_trust(ticket, record, result)
                return
            if role == "implement":
                root = self.checkout(ticket, record)
                record["verified_tree"] = snapshot(root, self.location)
            elif role == "audit":
                root = self.checkout(ticket, record)
                require(snapshot(root, self.location) == record["audit_tree"],
                        f"{ticket} changed during its audit; inspect {root}")
                record["audited_index"] = git_text(root, "write-tree")
                record["state_digest"] = aidlc_state.state_digest(self.handoff(ticket))
                require(record["state_digest"], f"{ticket} lost its frozen dispatch state")
            self.change(record, {"review": "implement", "implement": "audit", "audit": "approved_gate"}[role])
        elif not self.trust and (role, code) in {("implement", 3), ("audit", 5)}:
            failures = record["failures"] + 1
            require(failures < aidlc_state.MAX_FAILURES, f"{ticket} dispatch exceeded its failure limit without exit 6")
            self.change(record, "implement", failures=failures)
        else:
            message = STOP_REASONS.get(code, "unexpected dispatch exit; inspect the role log")
            if tier_one_consumed:
                message = "BLOCKED after consuming the approved Tier 1 launch; inspect the retained results"
            elif self.trust and code == 6:
                message = "BLOCKED after the second assignment; inspect the retained worktree and failure report"
            elif self.trust and code == 8:
                message = "deterministic spec validation failed; update the handoff before retrying"
            elif record.get("next_assignment") and code != 7:
                message = "second assignment did not open; inspect the role log and submit a selection again"
            self.change(record, "tamper" if code == 7 else "stopped", code=code, reason=message)
            print(f"{ticket} exit {code}: {message}. Log {receipt.with_suffix('.log')}", flush=True)
            require(code != 7, f"{ticket}: {message}")

    def qualify_trust(self, ticket, record, result):
        root = self.checkout(ticket, record)
        tree, index, digest = (result.get(key) for key in ("tree", "index", "state_digest"))
        require(tree and index and digest, f"{ticket} implementation receipt lacks verification evidence")
        require(aidlc_state.state_digest(self.handoff(ticket)) == digest,
                f"{ticket} frozen dispatch state changed after implementation verification")
        if snapshot(root, self.location) != tree or git_text(root, "write-tree") != index:
            self.change(record, "stopped", code=1, reason="checkout changed after implementation verification")
            return
        self.change(record, "approved_gate", verified_tree=tree, audit_tree=tree,
                    audited_index=index, state_digest=digest)

    def approved(self, ticket, record, announce=False):
        handoff = self.handoff(ticket)
        name = aidlc_state.ticket_id(handoff)
        rows = [row for row in proposals.read_ledger() if row.get("ticket") == name]
        waiting = [row for row in proposals.with_decisions(rows) if not row["decision"]]
        recorded = {(row.get("role"), row["text"]) for row in rows}
        missing = set()
        if not record.get("dispatch_cleaned"):
            text = handoff.read_text(encoding="utf-8")
            for section in re.split(r"(?m)(?=^## )", text):
                for heading, role in (("## IMPLEMENTATION REPORT", "implement"), ("## AUDIT VERDICT", "audit")):
                    if section.startswith(heading):
                        missing.update((role, item) for item in proposals.extract(section, heading)
                                       if (role, item) not in recorded)
        visual = record["scope"]["visual"] and not record.get("visual_approved")
        if announce and visual:
            evidence = self.child(ticket) / ".agents" / f"evidence_{name}"
            print(f"{ticket} PENDING_USER_REVIEW. Evidence {evidence}. After approval use --resume --approve-visual {ticket}")
        if announce and waiting:
            print(f"{ticket} waits for proposal decisions. Use proposals.py --ticket {name}, record each decision, then --resume.")
            for proposal in waiting:
                print(f"  {proposal['id']} {proposal['text']}")
        if announce and missing:
            print(f"{ticket} has proposals missing from the dispatch ledger. Recover their records before resuming.")
            for role, item in sorted(missing):
                print(f"  {role}: {item}")
        return not visual and not waiting and not missing

    def controls(self):
        require(not any(entry["phase"] == "tamper" for entry in self.entries.values()),
                "A dispatch reported STATE TAMPER. Halted for Lead investigation without retry, reset or cleanup.")
        interrupted = [ticket for ticket, entry in self.entries.items()
                       if entry["phase"] == "running" and not self.receipt(entry["token"]).is_file()]
        require(not interrupted,
                f"Uncertain dispatch for {', '.join(interrupted)}. Inspect {self.location / 'logs'} and Orca for "
                "completion. Resume when the original exits and writes its receipt; do not dispatch a duplicate.")
        for ticket, record in self.entries.items():
            if record["phase"] == "running":
                self.finish_role(ticket, record)
            if record["phase"] == "integrating":
                self.change(record, "integration_failed", reason="interrupted before a publish checkpoint")
        ticket = self.args.approve_visual
        if ticket:
            record = self.entries.get(ticket, {})
            require(record.get("phase") == "approved_gate" and record["scope"]["visual"]
                    and not record.get("visual_approved"), f"{ticket} is not awaiting visual approval")
        retry = self.args.retry
        assignment = self.args.next_assignment
        if assignment:
            record = self.entries.get(assignment, {})
            require(self.trust and record.get("phase") == "stopped" and record["code"] != 6,
                    f"{assignment} is not awaiting a second assignment")
            frozen = aidlc_state.load_state(self.handoff(assignment)) or {}
            current = frozen.get("trust_assignment", {})
            require(frozen.get("status") == "ASSIGNMENT_PAUSED" and current.get("number") == 1
                    and not (current.get("session") or current.get("start_pending")),
                    f"{assignment} has no confirmed first-assignment pause")
            selection = {key: getattr(self.args, key) for key in ("agent", "effort") if getattr(self.args, key)}
            self.change(record, "implement", next_assignment=selection)
        approved_tier_one = self.args.approve_tier_one
        if approved_tier_one:
            record = self.entries.get(approved_tier_one, {})
            require(self.trust and record.get("phase") == "stopped",
                    f"{approved_tier_one} is not awaiting Tier 1 approval")
            frozen = aidlc_state.load_state(self.handoff(approved_tier_one)) or {}
            current = frozen.get("trust_assignment", {})
            require(frozen.get("status") == "BLOCKED" and current.get("number") == 2
                    and not frozen.get("tier_one_attempt")
                    and not (current.get("session") or current.get("start_pending")),
                    f"{approved_tier_one} is not awaiting Tier 1 approval")
            self.change(record, "implement", tier_one_approval={"ref": self.args.approval_ref,
                        "agent": self.args.agent, "effort": self.args.effort})
        if retry:
            record = self.entries.get(retry, {})
            phase = record.get("phase")
            require(phase in {"stopped", "integration_failed", "cleanup_failed"}, f"{retry} cannot be retried")
            blocked = phase == "stopped" and record["code"] == 6
            if self.trust and phase == "stopped":
                frozen = aidlc_state.load_state(self.handoff(retry)) or {}
                require(not blocked and frozen.get("status") != "BLOCKED",
                        f"{retry} is BLOCKED after the second assignment")
                require(not frozen.get("tier_one_attempt"), f"{retry} already consumed the approved Tier 1 launch")
                require(frozen.get("status") != "ASSIGNMENT_PAUSED" and record["code"] != 10
                        and not record.get("next_assignment"),
                        f"{retry}: use --next-assignment to select the second assignment")
            require(bool(self.args.reset) == blocked, f"{retry}: --reset is required only after exit 6")
            if phase == "stopped":
                role = record["role"]
                refresh = record.get("refresh", False)
                if record["code"] == 8:
                    role = "implement" if self.trust else "review"
                    frozen = aidlc_state.load_state(self.handoff(retry))
                    refresh = frozen is not None
                if blocked:
                    role = "implement"
                if role == "audit" and snapshot(self.checkout(retry, record), self.location) != record["verified_tree"]:
                    role = "implement"
                self.change(record, role, reset=blocked or record.get("reset", False), refresh=refresh,
                            failures=0 if blocked else record["failures"])
            elif phase == "integration_failed":
                require(aidlc_state.state_digest(self.handoff(retry)) == record["state_digest"],
                        f"{retry} dispatch state changed after audit; investigate before continuing")
                root = self.checkout(retry, record)
                if snapshot(root, self.location) != record["audit_tree"]:
                    frozen = aidlc_state.load_state(self.handoff(retry)) or {}
                    require(not frozen.get("tier_one_attempt"),
                            f"{retry} already consumed the approved Tier 1 launch. Restore the verified tree.")
                    self.change(record, "implement", visual_approved=False)
                else:
                    self.change(record, "approved_gate")
            else:
                self.change(record, "cleanup")
        if ticket:
            self.entries[ticket]["visual_approved"] = True
            self.save()

    def audit_patch(self, ticket, record):
        root = self.checkout(ticket, record)
        tree = snapshot(root, self.location)
        require(tree == record["audit_tree"], f"{ticket} checkout changed after audit: {root}")
        scope = record["scope"]
        allowed = set(scope["scopes"])
        paths = names(git(root, "diff", "--name-only", "--no-renames", "-z", record["base"], tree))
        require(paths, f"{ticket} has no audited diff")
        for path in paths:
            require(not check_slop.protected_violation(path, allowed, tuple(scope["protected"]))
                    and (check_slop.in_scope(path, allowed)
                         or check_slop.paired_allowed(path, allowed, tuple(scope["paired"]))),
                    f"Audited change outside Allowed Files: {path!r}")
        return git(root, "diff", "--binary", "--full-index", "--no-renames", "--no-ext-diff", "--no-textconv",
                   record["base"], tree)

    def integrate(self, ticket, record):
        self.change(record, "integrating", integration=f"{ticket}-{uuid.uuid4().hex}")
        scratch = self.staged_integration(record)
        expected = self.state["head"]
        try:
            patch = self.audit_patch(ticket, record)
            self.check_batch(expected)
            git(self.root, "worktree", "add", "--detach", str(scratch), expected)
            git(scratch, "apply", "--index", "--binary", "-", data=patch)
            board, tickets = read_board(scratch)
            tickets[ticket]["status"] = "DONE"
            write_json(scratch / BOARD_PATH, board)
            git(scratch, "add", "--", BOARD_PATH)
            tree = git_text(scratch, "write-tree")
            self.check_frozen(ticket, record)
            verification = subprocess.run([sys.executable, "-u", str(CORE), "verify", str(self.handoff(ticket))],
                                          cwd=scratch, capture_output=True, text=True)
            (scratch.parent / f"{scratch.name}.log").write_text(verification.stdout + verification.stderr, encoding="utf-8")
            require(verification.returncode == 0, verification.stderr.strip() or "Combined verification failed")
            require(git_text(scratch, "write-tree") == tree
                    and not git(scratch, "diff", "--name-only", "-z", "--ignore-submodules=none")
                    and not git(scratch, "ls-files", "--others", "--exclude-standard", "-z"),
                    f"Verification modified integration content at {scratch}")
            git(scratch, "commit", "-m", f"feat: integrate {ticket}")
            commit = head_at(scratch)
            require(git_text(scratch, "rev-parse", "HEAD^", "HEAD^{tree}").splitlines() == [expected, tree],
                    f"Integration commit differs from the verified tree at {scratch}")
        except (SchedulerError, OSError) as error:
            self.change(record, "integration_failed", reason=str(error))
            print(f"{ticket} integration failed. Work retained at {scratch}\n{error}", flush=True)
            return
        self.change(record, "publish", commit=commit, parent=expected)
        self.publish(ticket, record)

    def publish(self, ticket, record):
        self.harvest()
        commit = record["commit"]
        parent = record["parent"]
        require(self.state["head"] == parent, f"{ticket} publish checkpoint has an unexpected batch parent")
        current = head_at(self.root)
        self.check_batch(current)
        require(current in {parent, commit}, f"{ticket} has an uncertain publish outcome; inspect {self.journal}")
        require(git_text(self.root, "rev-parse", f"{commit}^") == parent,
                f"{ticket} publish commit is not based on the expected HEAD")
        if current == parent:
            require(self.approved(ticket, record, announce=True),
                    f"{ticket} requires Lead decisions before publication")
            self.check_frozen(ticket, record)
            git(self.root, "merge", "--ff-only", commit)
        self.check_batch(commit)
        self.board, self.tickets = read_board(self.root)
        require(self.tickets[ticket]["status"] == "DONE", f"Published commit did not mark {ticket} DONE")
        self.state["head"] = commit
        self.change(record, "cleanup")
        print(f"{ticket} published as {commit[:12]}", flush=True)

    def check_frozen(self, ticket, record):
        require(aidlc_state.state_digest(self.handoff(ticket)) == record["state_digest"],
                f"{ticket} frozen dispatch state changed after audit")

    def cleanup(self, ticket, record):
        root = self.child(ticket)
        try:
            require(self.approved(ticket, record, announce=True), f"{ticket} still has unresolved approval")
            if not record.get("dispatch_cleaned"):
                self.checkout(ticket, record)
                receipt = self.receipt(uuid.uuid4().hex)
                argv = [sys.executable, "-u", str(CORE), "dispatch", str(root), str(receipt),
                        "--cleanup", "--handoff", str(self.handoff(ticket).relative_to(root))]
                with receipt.with_suffix(".log").open("xb") as output:
                    result = subprocess.run(argv, cwd=root, stdout=output, stderr=subprocess.STDOUT)
                require(result.returncode == 0, f"Dispatch cleanup failed; see {receipt.with_suffix('.log')}")
                self.change(record, "cleanup", dispatch_cleaned=True)
            scratch = self.staged_integration(record)
            if scratch.exists():
                repo_root(scratch)
                require(common_dir(scratch) == self.common and head_at(scratch) == record["commit"] and clean(scratch),
                        f"Integration checkout is no longer disposable: {scratch}")
                git(self.root, "worktree", "remove", "--force", str(scratch))
            if root.exists():
                self.checkout(ticket, record)
                name = aidlc_state.ticket_id(self.handoff(ticket))
                disposable = {f".agents/{prefix}_{name}{ext}" for prefix, ext in (
                    ("handoff", ".md"), ("review", ".md"), ("evidence", "/"))}
                ignored = names(git(root, "ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"))
                if (set(ignored) <= disposable and snapshot(root, self.location) == record["audit_tree"]
                        and git_text(root, "write-tree") == record["audited_index"]):
                    git(self.root, "worktree", "remove", "--force", str(root))
                    git(self.root, "update-ref", "-d", f"refs/heads/{self.child_branch(ticket)}", record["base"])
                else:
                    print(f"{ticket} checkout retained because it contains additional work or artifacts: {root}")
        except (SchedulerError, OSError) as error:
            self.change(record, "cleanup_failed", reason=str(error))
            print(f"{ticket} cleanup paused: {error}", flush=True)
            return
        self.change(record, "done")

    def harvest(self):
        for ticket, process in list(self.running.items()):
            code = process.poll()
            if code is not None:
                del self.running[ticket]
                self.finish_role(ticket, self.entries[ticket], code)

    def advance(self):
        self.harvest()
        for ticket, record in self.entries.items():
            phase = record["phase"]
            if phase == "publish":
                self.publish(ticket, record)
                return True
            if phase == "cleanup":
                self.cleanup(ticket, record)
                return True
            if phase == "approved_gate" and self.approved(ticket, record):
                self.integrate(ticket, record)
                return True
        if len(self.running) >= self.args.jobs:
            return False
        for ticket, record in self.entries.items():
            if record["phase"] == "create":
                self.create(ticket)
                return True
            if record["phase"] in ROLES:
                self.launch(ticket, record)
                return True
        reserved = [entry["scope"] for entry in self.entries.values() if entry["phase"] != "done"]
        for ticket, scope in self.plans.items():
            if ticket not in self.entries and self.ready(ticket) and not any(scopes_overlap(scope, other) for other in reserved):
                self.create(ticket)
                return True
        return False

    def run(self):
        self.inspect_other_sessions()
        self.location.mkdir(mode=0o700, exist_ok=True)
        for name in ("worktrees", "integrations", "logs"):
            directory = self.location / name
            directory.mkdir(mode=0o700, exist_ok=True)
            require(directory == directory.resolve(), f"Unsafe scheduler directory: {directory}")
        self.controls()
        self.save()
        while self.advance() or self.running:
            if self.running and all(proc.poll() is None for proc in self.running.values()):
                time.sleep(0.08)
        incomplete = []
        for ticket, item in self.tickets.items():
            record = self.entries.get(ticket, {})
            phase = record.get("phase")
            if phase == "done" or (not phase and item["status"] == "DONE"):
                continue
            incomplete.append(ticket)
            if phase == "approved_gate":
                self.approved(ticket, record, announce=True)
            elif phase:
                label = "BLOCKED" if record.get("code") == 6 else phase
                print(f"{ticket} {label}: {record.get('reason', 'see scheduler log')}")
            else:
                print(f"{ticket} {item['status']} (waiting for dependencies, scopes or manual action)")
        return int(bool(incomplete))


def arguments():
    parser = argparse.ArgumentParser(description="Schedule and integrate an Orca AI-DLC feature batch")
    parser.add_argument("--session", required=True, help="handoff session ID, e.g. s_abcdef")
    parser.add_argument("--jobs", type=int, default=3)
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--resume", action="store_true")
    parser.add_argument("--approve-visual", metavar="ID")
    parser.add_argument("--retry", metavar="ID")
    parser.add_argument("--reset", metavar="ID")
    parser.add_argument("--legacy-workflow", action="store_true", help="Use review, implement and audit for a new batch")
    parser.add_argument("--next-assignment", metavar="ID", help="Open a paused ticket's second assignment")
    parser.add_argument("--approve-tier-one", metavar="ID", help="Use one Tier 1 launch after the user approved this ticket")
    parser.add_argument("--approval-ref", help="Reference to the user's explicit Tier 1 approval")
    parser.add_argument("--agent", help="Agent for --next-assignment or --approve-tier-one")
    parser.add_argument("--effort", help="Effort for --next-assignment or --approve-tier-one")
    args = parser.parse_args()
    if not SESSION_ID.fullmatch(args.session) or args.jobs <= 0:
        parser.error("provide a valid s_XXXXXX session and positive --jobs")
    decisions = [value for value in (args.approve_visual, args.retry, args.reset, args.next_assignment, args.approve_tier_one)
                 if value is not None]
    if decisions and (not args.resume or args.dry_run or not all(TICKET_ID.fullmatch(value) for value in decisions)):
        parser.error("decisions require --resume with valid ticket IDs")
    if args.reset and args.reset != args.retry:
        parser.error("--reset ID must accompany --retry for the same ID")
    if any(value is not None and (not value.strip() or value.startswith("-")) for value in (args.agent, args.effort)):
        parser.error("--agent and --effort must be non-empty values")
    if bool(args.next_assignment or args.approve_tier_one) != bool(args.agent or args.effort):
        parser.error("Supply --agent and/or --effort only with --next-assignment or --approve-tier-one")
    if args.approve_tier_one and (args.next_assignment or args.retry or args.legacy_workflow or not args.agent
                                  or not args.approval_ref):
        parser.error("--approve-tier-one requires --agent and --approval-ref and cannot be combined with retry or reassignment")
    if args.approval_ref is not None and not args.approve_tier_one:
        parser.error("--approval-ref requires --approve-tier-one")
    if args.next_assignment and (args.retry or args.legacy_workflow):
        parser.error("--next-assignment cannot be combined with --retry or --legacy-workflow")
    return args


def main():
    try:
        args = arguments()
        require(not any(key in os.environ for key in ("GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR")),
                "Unset Git checkout or index overrides before running the scheduler")
        require(os.environ.get("ORCA_ENVIRONMENT", "local") in {"", "local"} and not os.environ.get("ORCA_PAIRING_CODE"),
                "Run the scheduler with the local Orca runtime for these Git checkouts")
        root = Path.cwd().resolve()
        if args.dry_run:
            scheduler = Scheduler(root, args)
            scheduler.load()
            scheduler.dry_run()
            return 0
        repo_root(root)
        with coordinator_lock(common_dir(root) / "aidlc-scheduler"):
            scheduler = Scheduler(root, args)
            scheduler.load()
            return scheduler.run()
    except (SchedulerError, aidlc_state.StateTamper, OSError, ValueError, KeyError, TypeError) as error:
        print(f"Scheduler: {error}", file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        print("Scheduler interrupted. Dispatch subprocesses keep their logs and exit receipts. Use --resume.", file=sys.stderr)
        return 130


if __name__ == "__main__":
    sys.exit(main())
