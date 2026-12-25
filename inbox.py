import argparse
import contextlib
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys

from scheduler_core import (
    SESSION_ID, TICKET_ID, SchedulerError, branch_at, common_dir, git, git_text,
    names, read_json, repo_root, require, safe_path, write_json,
)
import findings
import learn_rules
import proposals


TICKET_KEY = re.compile(r"(s_[A-Za-z0-9]{6})_(T-[A-Z0-9]+(?:-[A-Z0-9]+)*)\Z")
TOKEN = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}\Z")
COMMIT = re.compile(r"(?:[a-fA-F0-9]{40}|[a-fA-F0-9]{64})\Z")
FINGERPRINT = re.compile(r"[a-f0-9]{64}\Z")
RULE_PATH = re.compile(r"(?:docs/ARCHITECTURE\.md|\.agents/presets/[A-Za-z0-9_-]+/slop_rules\.json)\Z")
ACTIONS = {
    "proposal": ("apply", "defer", "reject", "discuss"),
    "rule": ("approve-rule", "dismiss", "discuss"),
    "visual": ("approve-visual", "discuss"),
}
START_STATUS = {
    "apply": "approved", "approve-rule": "approved", "approve-visual": "approved",
    "defer": "deferred", "reject": "rejected", "dismiss": "rejected", "discuss": "discussing",
}
TRANSITIONS = {
    "approved": {"applying", "failed"}, "applying": {"verifying", "failed"},
    "verifying": {"applied", "failed"}, "failed": {"applying"},
}
DELIVERIES = {"queued", "uncertain", "delivered"}
ROLES = {"review", "implement", "audit"}
PHASES = ROLES | {"create", "running", "approved_gate", "stopped", "tamper", "integrating",
                  "integration_failed", "publish", "cleanup", "cleanup_failed", "done"}
DECISION_KEYS = ("itemId", "root", "branch", "session", "action", "note")
RECORD_KEYS = DECISION_KEYS + ("where", "ticket", "status", "delivery", "result", "error", "commit")
ALL_STATUSES = set(START_STATUS.values()) | {"applying", "verifying", "applied", "failed"}


def matches(pattern, value):
    return isinstance(value, str) and pattern.fullmatch(value) is not None


def object_value(value, label):
    require(isinstance(value, dict), f"{label} must be an object")
    return value


def plain(path):
    require(path == path.resolve(), f"Unsafe path: {path}")
    return path


def present_file(path):
    return plain(path).is_file()


def scope_key(root, branch):
    return hashlib.sha256(os.fsencode(root) + b"\0" + os.fsencode(branch)).hexdigest()


def item_parts(item_id):
    require(isinstance(item_id, str) and safe_path(item_id) and len(item_id) <= 512, "Invalid itemId")
    kind, _, key = item_id.partition(":")
    require(kind in ACTIONS and key and key == key.strip(), "Invalid itemId")
    require(kind == "visual" or matches(TOKEN, key), "Invalid proposal or rule ID")
    require(kind != "proposal" or key != "all", "Invalid proposal ID")
    require(kind != "visual" or matches(TICKET_KEY, key), "Invalid visual ticket")
    return kind, key


def decision_input(data, root, branch):
    row = object_value(data, "Decision")
    require(set(DECISION_KEYS) <= row.keys() <= set(DECISION_KEYS) | {"where"}, "Invalid decision fields")
    kind, _ = item_parts(row["itemId"])
    require(row["root"] == root and row["branch"] == branch, "Decision workspace root or branch does not match")
    require(row["session"] is None or matches(SESSION_ID, row["session"]), "Invalid decision session")
    require(row["action"] in ACTIONS[kind], "Action does not apply to this item")
    require(isinstance(row["note"], str) and "\0" not in row["note"], "Invalid note")
    if row["action"] == "approve-rule":
        require(matches(RULE_PATH, row.get("where")), "Rule approval requires an allowed where file")
    else:
        require("where" not in row, "where is only valid for approve-rule")
    return row


@contextlib.contextmanager
def lock(path):
    fd = os.open(path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
    with os.fdopen(fd, "r+") as handle:
        require(stat.S_ISREG(os.fstat(handle.fileno()).st_mode), f"Invalid lock at {path}")
        fcntl.flock(handle, fcntl.LOCK_EX)
        yield


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True).encode()).hexdigest()


def public_record(record):
    return {key: record[key] for key in RECORD_KEYS if key in record}


def saved_decision(record):
    return {key: record[key] for key in (*DECISION_KEYS, "where") if key in record}


def binding_value(value):
    row = object_value(value, "Binding")
    require(matches(TOKEN, row.get("run")) and matches(TOKEN, row.get("terminal")), "Invalid saved Lead binding")
    return row


def read_queue(path):
    data = object_value(read_json(plain(path)), "Inbox state")
    root, branch = data.get("root"), data.get("branch")
    require(data.get("format") == 1 and isinstance(root, str) and Path(root).is_absolute()
            and isinstance(branch, str) and bool(branch) and scope_key(root, branch) == path.parent.name,
            f"Inbox state does not match its workspace directory: {path}")
    for session, binding in object_value(data.get("bindings"), "Lead bindings").items():
        require(matches(SESSION_ID, session), "Invalid bound session")
        binding_value(binding)
    for item_id, route in object_value(data.get("routes"), "Item bindings").items():
        item_parts(item_id)
        binding_value(route)
        require(route.get("session") in data["bindings"]
                and (route.get("message") is None or matches(TOKEN, route["message"])), "Invalid saved item binding")
    for item_id, record in object_value(data.get("records"), "Decision records").items():
        object_value(record, "Decision record")
        decision_input(saved_decision(record), root, branch)
        kind, key = item_parts(item_id)
        ticket = record.get("ticket")
        ticket_match = TICKET_KEY.fullmatch(ticket) if isinstance(ticket, str) else None
        require((kind == "rule" and ticket is None) or (kind != "rule" and ticket_match is not None
                and record["session"] == ticket_match[1] and (kind != "visual" or key == ticket)),
                "Invalid record ticket association")
        require(record["itemId"] == item_id and record.get("status") in ALL_STATUSES
                and record.get("delivery") in DELIVERIES and record.keys() >= set(RECORD_KEYS) - {"where"}
                and all(record[key] is None or isinstance(record[key], str) for key in ("result", "error", "commit"))
                and matches(FINGERPRINT, record.get("source"))
                and (record.get("routed") is None or matches(SESSION_ID, record["routed"])),
                "Invalid saved decision")
        require(record["session"] is None or record.get("routed") == record["session"], "Saved decision changed sessions")
        if record["delivery"] == "uncertain":
            attempt = binding_value(record.get("attempt"))
            require(attempt.get("message") is None or matches(TOKEN, attempt["message"]), "Invalid delivery attempt")
        if record.get("pending") is not None:
            pending = object_value(record["pending"], "Pending completion")
            require(record["status"] == "verifying" and record["action"] in {"apply", "approve-rule"}
                    and matches(COMMIT, pending.get("commit")) and isinstance(pending.get("result"), str)
                    and bool(pending["result"].strip()), "Invalid pending completion")
    return data


class OrcaError(SchedulerError):
    pass


def orca(root, *args):
    try:
        result = subprocess.run(["orca", "orchestration", *args, "--environment", "local", "--json", "--full"],
                                cwd=root, capture_output=True, text=True, timeout=15)
        payload = json.loads(result.stdout)
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        raise OrcaError(f"Orca {args[0]} is unavailable: {error}") from None
    if not isinstance(payload, dict) or result.returncode or payload.get("ok") is not True:
        error = payload.get("error") if isinstance(payload, dict) else None
        detail = error.get("message") if isinstance(error, dict) else None
        raise OrcaError(f"Orca {args[0]} failed: {detail or result.stderr.strip() or 'invalid receipt'}")
    reply = payload.get("result")
    if not isinstance(reply, dict) or not reply:
        raise OrcaError(f"Orca {args[0]} returned no usable result")
    return reply


def verify_lead(root, binding):
    result = orca(root, "run-show", "--id", binding["run"])
    run = result.get("run")
    require(isinstance(run, dict) and run.get("id") == binding["run"]
            and run.get("coordinator_handle") == binding["terminal"], "Orca Run coordinator does not match the Lead binding")


def verify_question(root, route, item_id):
    addresses = orca(root, "check", "--peek", "--types", "question",
                     "--run", route["run"], "--terminal", route["terminal"]).get("messages")
    require(isinstance(addresses, list), "Orca returned no pending question list")
    matching = [row for row in addresses if isinstance(row, dict) and row.get("id") == route["message"]]
    require(len(matching) == 1, "Bound question is no longer pending")
    row = matching[0]
    require(row.get("run_id") == route["run"] and row.get("to_handle") == f"run:{route['run']}"
            and row.get("type") == "question" and isinstance(row.get("body"), str)
            and f"[item:{item_id}]" in row["body"], "Pending question does not match this Run and item")


class Inbox:
    def __init__(self, root, directory):
        self.root = root
        self.branch = branch_at(root)
        self.common = common_dir(root)
        self.directory = directory
        self.identity = {"root": str(root), "branch": self.branch}
        self.path = directory / scope_key(root, self.branch) / "state.json"
        self.sessions = set()
        self.foreign_sessions = set()
        self.foreign_runs = set()
        self.owned_tickets = set()
        self.children = set()
        self.checkpoints = {}
        self.visuals = {}
        self.sources = {}

    def assert_checkout(self):
        require(repo_root(self.root) == self.root and branch_at(self.root) == self.branch
                and common_dir(self.root) == self.common, "Inbox checkout changed during the operation")

    def load(self):
        self.data = read_queue(self.path) if present_file(self.path) else {
            "format": 1, **self.identity, "bindings": {}, "routes": {}, "records": {},
        }
        require(all(self.data[key] == value for key, value in self.identity.items()), "Inbox workspace does not match")
        self.bindings, self.routes, self.records = (self.data[key] for key in ("bindings", "routes", "records"))
        self.sessions.update(self.bindings)
        for entry in self.directory.glob("*/state.json"):
            if entry == self.path:
                continue
            foreign = read_queue(entry)
            self.foreign_sessions.update(foreign["bindings"])
            self.foreign_sessions.update(record["session"] for record in foreign["records"].values()
                                         if record.get("ticket") is not None)
            self.foreign_runs.update(binding["run"] for binding in foreign["bindings"].values())
        self.load_checkpoints()
        roots = names(git(self.root, "worktree", "list", "--porcelain", "-z"))
        for entry in roots:
            if entry.startswith("worktree "):
                other = Path(entry.removeprefix("worktree "))
                if other != self.root and other not in self.children and other.is_dir() and other.resolve() == other:
                    self.foreign_sessions.update(session for session, _ in self.handoffs(other))
        for session, ticket_key in self.handoffs(self.root):
            if session not in self.foreign_sessions:
                self.sessions.add(session)
                self.owned_tickets.add(ticket_key)
        self.sessions.difference_update(self.foreign_sessions)
        self.load_sources()

    def handoffs(self, root):
        directory = root / ".agents"
        if directory.resolve() != directory:
            return
        for handoff in directory.glob("handoff_*.md"):
            ticket_key = handoff.stem.removeprefix("handoff_")
            match = TICKET_KEY.fullmatch(ticket_key)
            if match and not handoff.is_symlink() and handoff.is_file():
                yield match[1], ticket_key

    def load_checkpoints(self):
        states = plain(self.common / "aidlc-scheduler").glob("*/state.json")
        for path in sorted(states):
            session = path.parent.name
            if not SESSION_ID.fullmatch(session):
                continue
            state = object_value(read_json(plain(path)), "Scheduler state")
            require(state.get("format") == 1 and isinstance(state.get("root"), str)
                    and Path(state["root"]).is_absolute() and isinstance(state.get("branch"), str),
                    f"Invalid scheduler workspace in {path}")
            if any(state[key] != value for key, value in self.identity.items()):
                self.foreign_sessions.add(session)
                continue
            self.sessions.add(session)
            for ticket, row in object_value(state.get("tickets"), "Scheduler tickets").items():
                require(matches(TICKET_ID, ticket), f"Invalid scheduler ticket in {path}")
                object_value(row, "Scheduler ticket")
                phase, role, reason = row.get("phase"), row.get("role"), row.get("reason")
                scope = object_value(row.get("scope"), "Scheduler ticket scope")
                require(phase in PHASES and (role is None or role in ROLES)
                        and (reason is None or isinstance(reason, str)) and type(scope.get("visual")) is bool
                        and type(row.get("visual_approved", False)) is bool, f"Invalid checkpoint for {ticket}")
                key = f"{session}_{ticket}"
                self.owned_tickets.add(key)
                self.children.add(path.parent / "worktrees" / ticket)
                evidence = self.evidence(path.parent, session, ticket) if scope["visual"] else []
                visual = phase == "approved_gate" and scope["visual"] and not row.get("visual_approved")
                self.checkpoints[key] = {"session": session, "ticket": ticket, "phase": phase,
                                         "role": role or (phase if phase in ROLES else None),
                                         "reason": reason or ("Awaiting visual review" if visual else None), "evidence": evidence}
                self.visuals[key] = (visual and bool(evidence),
                                     row.get("visual_approved", False))

    def evidence(self, location, session, ticket):
        child = location / "worktrees" / ticket
        directory = child / ".agents" / f"evidence_{session}_{ticket}"
        if not directory.is_dir() or directory.resolve() != directory:
            return []
        try:
            if (repo_root(child) != child or common_dir(child) != self.common
                    or branch_at(child) != f"aidlc/{session}/{ticket}"):
                return []
        except SchedulerError:
            return []
        return sorted(str(path) for path in directory.iterdir()
                      if path.suffix.lower() in {".png", ".jpg", ".jpeg", ".webm", ".mp4"} and safe_path(path)
                      and not path.is_symlink() and path.is_file() and path.stat().st_size > 0)

    def learned_decisions(self):
        path = plain(self.root / "docs" / "learned_rules.json")
        value = object_value(read_json(path) if path.exists() else {"decisions": []}, "Learned rule decisions")
        require(isinstance(value.get("decisions"), list), "Learned rule decisions need a decisions list")
        return {row["kind"]: row for row in value["decisions"] if isinstance(row, dict)
                and isinstance(row.get("kind"), str) and row.get("decision") in learn_rules.DECISIONS}

    def proposal_scope(self, key):
        match = TICKET_KEY.fullmatch(key) if isinstance(key, str) else None
        return match[1] if match and match[1] not in self.foreign_sessions and (
            key in self.owned_tickets or match[1] in self.bindings) else None

    def add_source(self, kind, key, *, ticket=None, sessions=(), evidence=(), version=None, legacy=None):
        item_id = f"{kind}:{key}"
        if not safe_path(item_id) or len(item_id) > 512:
            return
        prior = self.sources.get(item_id)
        fingerprint = digest([kind, key, ticket, version])
        require(prior is None or prior["fingerprint"] == fingerprint, f"Ambiguous source for {item_id}")
        self.sources[item_id] = {"itemId": item_id, "ticket": ticket, "sessions": set(sessions), "evidence": list(evidence),
                                 "fingerprint": fingerprint, "legacy": legacy}

    def load_sources(self):
        for ledger in (proposals.LEDGER, proposals.DECISIONS_LEDGER, findings.LEDGER):
            plain(self.common / "aidlc-state" / ledger)
        decisions = proposals.read_decisions()
        for row in self.proposal_rows().values():
            key, ticket = row["id"], row.get("ticket")
            session = self.proposal_scope(ticket)
            if session and key != "all" and matches(TOKEN, key):
                self.add_source("proposal", key, ticket=ticket, sessions=(session,),
                                version=[row.get(field) for field in ("role", "text", "at")], legacy=decisions.get(key))
        rules = self.learned_decisions()
        for group in learn_rules.summarize(findings.read_ledger(), rules.keys(), findings.REPEAT_TICKETS, True):
            kind = group["kind"]
            if matches(TOKEN, kind):
                sessions = {session for key in group["tickets"] if (session := self.proposal_scope(key))}
                self.add_source("rule", kind, sessions=sessions, legacy=rules.get(kind))
        for key, (pending, _) in self.visuals.items():
            checkpoint = self.checkpoints[key]
            if pending and checkpoint["session"] not in self.foreign_sessions:
                evidence = checkpoint["evidence"]
                signature = []
                for path in map(Path, evidence):
                    details = path.stat()
                    signature.append([str(path), details.st_size, details.st_mtime_ns])
                self.add_source("visual", key, ticket=key, sessions=(checkpoint["session"],),
                                evidence=evidence, version=signature)

    def proposal_rows(self):
        rows = {}
        for row in proposals.read_ledger():
            key = row["id"]
            require(key not in rows or rows[key] == row, f"Ambiguous proposal ID: {key}")
            rows[key] = row
        return rows

    def save(self):
        self.assert_checkout()
        write_json(self.path, self.data)

    def route_session(self, source):
        route = self.routes.get(source["itemId"])
        if route:
            return route["session"]
        candidates = source["sessions"]
        return next(iter(candidates)) if len(candidates) == 1 else None

    def snapshot(self):
        items = []
        for item_id, source in sorted(self.sources.items()):
            if source["legacy"]:
                continue
            kind, _ = item_parts(item_id)
            record = self.records.get(item_id)
            if record and (record["status"] != "discussing" or record["delivery"] == "uncertain"):
                continue
            actions = [action for action in ACTIONS[kind] if not record or action != "discuss"]
            items.append({"itemId": item_id, "session": self.route_session(source), "ticket": source["ticket"],
                          "actions": actions, "evidence": source["evidence"]})
        return {**self.identity, "records": [public_record(row) for row in self.records.values()],
                "checkpoints": list(self.checkpoints.values()), "sessions": sorted(self.sessions),
                "itemIds": [item["itemId"] for item in items], "items": items}

    def bind(self, args):
        session, run, terminal = args.session, args.run, args.terminal
        require(matches(SESSION_ID, session) and matches(TOKEN, run) and matches(TOKEN, terminal),
                "Invalid Lead session, Run or terminal")
        require(session not in self.foreign_sessions and run not in self.foreign_runs,
                "Lead session or Run belongs to another workspace")
        require(os.environ.get("ORCA_TERMINAL_HANDLE") == terminal, "Bind must run from the Lead terminal")
        require(args.message is None or (args.item and matches(TOKEN, args.message)), "--message requires --item and a question ID")
        binding = {"run": run, "terminal": terminal}
        verify_lead(self.root, binding)
        if args.item:
            kind, key = item_parts(args.item)
            source = self.sources.get(args.item)
            if source is None and kind == "proposal":
                row = self.proposal_rows().get(key)
                if row and isinstance(row.get("ticket"), str):
                    match = TICKET_KEY.fullmatch(row["ticket"])
                    require(match and match[1] == session, "Proposal belongs to another session")
                    source = {"sessions": {session}}
            require(source is not None, "No current item to bind")
            require(kind == "rule" or source["sessions"] == {session}, "Item belongs to another session")
            record = self.records.get(args.item)
            if record:
                require((record.get("routed") or record["session"] or session) == session,
                        "Decision is already routed to a different session")
            route = {**binding, "session": session, "message": args.message}
            if args.message:
                verify_question(self.root, route, args.item)
            self.routes[args.item] = route
        self.bindings[session] = binding
        self.sessions.add(session)
        self.save()
        self.load_sources()

    def current_source(self, record):
        source = self.sources.get(record["itemId"])
        require(source is not None and source["fingerprint"] == record["source"],
                "Inbox item changed or is no longer active in this workspace")
        return source

    def decide(self, data):
        decision = decision_input(data, **self.identity)
        item_id, action = decision["itemId"], decision["action"]
        prior = self.records.get(item_id)
        if prior and saved_decision(prior) == decision:
            if prior["delivery"] == "queued" and item_id not in self.sources:
                return
            self.deliver(prior)
            return
        require(not prior or (prior["status"] == "discussing" and prior["delivery"] != "uncertain" and action != "discuss"),
                "A conflicting decision already exists")
        source = self.sources.get(item_id)
        require(source and not source["legacy"], "Inbox item is stale, decided or outside this workspace")
        kind, _ = item_parts(item_id)
        routed = self.route_session(source)
        session = decision["session"]
        require((session == routed if kind != "rule" else session is None or session == routed)
                and (session is None or session not in self.foreign_sessions), "Decision session does not match the item")
        if action == "approve-rule":
            self.rule_target(decision["where"])
        record = {**decision, "ticket": source["ticket"], "status": START_STATUS[action],
                  "delivery": "queued", "result": None, "error": None, "commit": None,
                  "source": source["fingerprint"], "routed": routed}
        self.records[item_id] = record
        self.save()
        self.deliver(record)

    def rule_target(self, where):
        require(matches(RULE_PATH, where) and present_file(self.root / where), "Rule target must be an existing allowed file")
        return where

    def legacy_effect(self, record, legacy_decision, note):
        self.assert_checkout()
        source = self.current_source(record)
        kind, key = item_parts(record["itemId"])
        if kind == "proposal":
            plain(self.common / "aidlc-state" / proposals.DECISIONS_LEDGER)
            row = self.proposal_rows().get(key)
            require(row is not None and row.get("ticket") == record["ticket"]
                    and record["source"] == digest([kind, key, record["ticket"],
                        [row.get(field) for field in ("role", "text", "at")]]), "Proposal changed before recording its decision")
            prior = proposals.read_decisions().get(key)
            require(prior is None or prior.get("ticket") == record["ticket"], "Proposal ledger ticket changed")
            where = None
            args = ["--ticket", record["ticket"]]
        else:
            prior = self.learned_decisions().get(key)
            where = self.rule_target(record["where"]) if legacy_decision == "added" else ""
            args = ["--where", where]
        if prior:
            require(prior.get("decision") == legacy_decision and prior.get("note") == note
                    and (where is None or prior.get("where") == where), "A different legacy decision already exists")
        else:
            script = plain(self.root / ".agents" / "scripts" / ("proposals.py" if kind == "proposal" else "learn_rules.py"))
            result = subprocess.run([sys.executable, str(script), f"--decide={key}", "--decision", legacy_decision,
                                     f"--note={note}", *args], cwd=self.root, capture_output=True, text=True)
            require(result.returncode == 0, f"Could not record legacy decision: {result.stderr.strip()}")
        source["legacy"] = {"decision": legacy_decision}

    def pending_effect(self, record):
        action = record["action"]
        if action in {"defer", "reject", "dismiss"}:
            decision = {"defer": "accepted", "reject": "rejected", "dismiss": "dismissed"}[action]
            note = f"Deferred: {record['note']}" if action == "defer" else record["note"]
            self.legacy_effect(record, decision, note)
        elif record.get("pending"):
            pending = record["pending"]
            self.verify_completion(record, pending["commit"], pending["result"])
            self.legacy_effect(record, "accepted" if action == "apply" else "added", record["note"])
            record.update(pending, status="applied", pending=None)
            self.save()

    def deliver(self, record):
        if record["delivery"] != "queued":
            return
        item_id = record["itemId"]
        source = self.current_source(record)
        self.pending_effect(record)
        require(not source["legacy"] or record["action"] in {"defer", "reject", "dismiss"} or record["status"] == "applied",
                "The source has already been decided outside the Inbox")
        session = record.get("routed") or self.route_session(source)
        binding = self.bindings.get(session)
        if not binding or session in self.foreign_sessions:
            return
        route = self.routes.get(item_id)
        try:
            verify_lead(self.root, binding)
            if route and route["message"]:
                require(route["session"] == session and all(binding[key] == route[key] for key in binding),
                        "Question binding needs to be refreshed by the Lead")
                verify_question(self.root, route, item_id)
        except SchedulerError as error:
            record["error"] = str(error)
            self.save()
            return
        notice = {**public_record(record), "session": session, "evidence": source["evidence"]}
        if record["action"] == "approve-visual":
            notice["instruction"] = "Resume the scheduler with --approve-visual for this ticket after checking the evidence."
        body = json.dumps({"type": "aidlc.inbox.decision", "decision": notice})
        message = route["message"] if route else None
        target = f"Run {binding['run']}" + (f", question {message}" if message else "")
        record.update(routed=session, delivery="uncertain", error=f"Delivery receipt is unconfirmed for {target}",
                      attempt={**binding, "message": message})
        self.save()
        try:
            if message:
                orca(self.root, "reply", "--id", message, "--run", binding["run"],
                     "--from", binding["terminal"], "--body", body)
                route["message"] = None
            else:
                orca(self.root, "send", "--to", f"run:{binding['run']}", "--type", "handoff",
                     "--subject", "AI-DLC Inbox decision", "--body", body)
        except OrcaError as error:
            record["error"] = f"{target}: {error}"
        else:
            record.update(delivery="delivered", error=None, attempt=None)
        self.save()

    def lead(self, session):
        binding = self.bindings.get(session)
        require(binding is not None and session not in self.foreign_sessions
                and os.environ.get("ORCA_TERMINAL_HANDLE") == binding["terminal"],
                "Run this command from the verified bound Lead terminal")
        verify_lead(self.root, binding)
        return binding

    def record(self, item_id):
        item_parts(item_id)
        require(item_id in self.records, "Unknown Inbox decision")
        record = self.records[item_id]
        source = self.sources.get(item_id)
        session = record.get("routed") or record["session"] or (self.route_session(source) if source else None)
        self.lead(session)
        return record

    def flush(self, args):
        self.lead(args.session)
        for record in self.records.values():
            source = self.sources.get(record["itemId"])
            session = record.get("routed") or (self.route_session(source) if source else None)
            if session != args.session:
                continue
            if record.get("pending"):
                self.pending_effect(record)
            try:
                self.deliver(record)
            except SchedulerError as error:
                record["error"] = str(error)
                self.save()

    def reconcile(self, args):
        record = self.record(args.id)
        require(record["delivery"] == "uncertain", "Only uncertain delivery can be reconciled")
        route = self.routes.get(args.id)
        attempt = record["attempt"]
        if route and args.delivery == "delivered" and all(route[key] == attempt[key] for key in ("run", "terminal", "message")):
            route["message"] = None
        record.update(delivery=args.delivery, error=None, attempt=None)
        self.save()

    def verify_completion(self, record, commit, result):
        require(matches(COMMIT, commit) and isinstance(result, str) and bool(result.strip()), "Applied needs a full commit SHA and verification result")
        actual = git_text(self.root, "rev-parse", "--verify", f"{commit}^{{commit}}")
        require(actual == commit.lower(), "Commit must name a commit object directly")
        git(self.root, "merge-base", "--is-ancestor", actual, "HEAD")
        action = record["action"]
        if action == "approve-rule":
            where = self.rule_target(record["where"])
            changed = names(git(self.root, "diff-tree", "--root", "--no-commit-id", "--name-only", "-r", "-z", actual))
            require(where in changed, "Rule target was not changed in the verification commit")
            entry = git(self.root, "ls-tree", "-z", actual, "--", where)
            require(entry.startswith((b"100644 blob ", b"100755 blob ")), "Rule commit must retain the regular target file")
        if action == "approve-visual":
            require(self.visuals.get(record["ticket"], (False, False))[1], "Scheduler has not recorded visual approval")
        else:
            self.current_source(record)
        return actual

    def update(self, args):
        record = self.record(args.id)
        status = args.status
        require(args.commit is None or status == "applied", "--commit is only valid for applied")
        if record.get("pending"):
            pending = record["pending"]
            require(status == "applied" and args.commit and args.commit.lower() == pending["commit"]
                    and args.result == pending["result"], "A completion is pending; repeat its commit and result")
            self.pending_effect(record)
            return
        commit = args.commit.lower() if args.commit else None
        if status == record["status"]:
            require((args.result is None or args.result == record["result"]) and (commit is None or commit == record["commit"]),
                    "A conflicting update already exists")
            return
        require(status in TRANSITIONS.get(record["status"], ()), "Invalid decision status transition")
        if args.result is not None:
            require("\0" not in args.result, "Invalid result")
        if status == "applied":
            commit = self.verify_completion(record, args.commit, args.result)
            if record["action"] in {"apply", "approve-rule"}:
                record["pending"] = {"commit": commit, "result": args.result}
                self.save()
                self.pending_effect(record)
                return
        record.update(status=status, commit=commit, result=args.result)
        self.save()


class UsageError(ValueError):
    pass


class JsonParser(argparse.ArgumentParser):
    def error(self, message):
        raise UsageError(message)


def arguments(argv):
    parser = JsonParser(description="Inspect and record workspace Inbox decisions")
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("list")
    bind = commands.add_parser("bind")
    for name in ("session", "run", "terminal"):
        bind.add_argument(f"--{name}", required=True)
    bind.add_argument("--item")
    bind.add_argument("--message")
    commands.add_parser("decide").add_argument("--json-input", required=True)
    commands.add_parser("flush").add_argument("--session", required=True)
    update = commands.add_parser("update")
    update.add_argument("--id", required=True)
    update.add_argument("--status", required=True, choices=("applying", "verifying", "applied", "failed"))
    update.add_argument("--commit")
    update.add_argument("--result")
    reconcile = commands.add_parser("reconcile")
    reconcile.add_argument("--id", required=True)
    reconcile.add_argument("--delivery", required=True, choices=("queued", "delivered"))
    return parser.parse_args(argv)


def main(argv=None):
    code = 0
    try:
        args = arguments(argv)
        root = repo_root(Path(git_text(Path.cwd(), "rev-parse", "--show-toplevel")).resolve())
        os.chdir(root)
        directory = plain(common_dir(root) / "aidlc-inbox")
        directory.mkdir(mode=0o700, exist_ok=True)
        with lock(directory / "ownership.lock"):
            inbox = Inbox(root, directory)
            plain(inbox.path.parent).mkdir(mode=0o700, exist_ok=True)
            with lock(inbox.path.parent / "queue.lock"):
                inbox.load()
                if args.command == "decide":
                    inbox.decide(json.loads(args.json_input))
                elif args.command != "list":
                    getattr(inbox, args.command)(args)
                response = {"ok": True, "state": inbox.snapshot()}
    except UsageError as error:
        code, response = 2, {"ok": False, "error": str(error)}
    except (OSError, ValueError, TypeError, RuntimeError, subprocess.SubprocessError) as error:
        code, response = 1, {"ok": False, "error": str(error)}
    print(json.dumps(response))
    return code


if __name__ == "__main__":
    sys.exit(main())
