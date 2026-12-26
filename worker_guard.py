import contextlib
import json
from pathlib import Path
import re
import subprocess
import sys
import time

from scheduler_core import SchedulerError, registered_worktree, repo_root, route_worker_start


SETTLED = ("succeeded", "failed")
ACTIVE = ("queued", "pending", "assigned", "dispatched", "running", "ready", "starting")
QUOTA_KINDS = {"usagelimitreached", "ratelimited", "quotaexceeded", "resourceexhausted"}
KEEP_FLAGS = ("keepOpen", "keepOpenByDefault", "keptOpen", "userKeptOpen")
PROTECTED_KEEP_FLAGS = ("keepOpenByDefault", "userKeptOpen")
SHOW_TIMEOUT = 15
SETTLEMENT_TIMEOUT = 30


def record(value):
    return value if isinstance(value, dict) else {}


def json_record(raw):
    try:
        return record(json.loads(raw))
    except (TypeError, ValueError):
        return {}


def successful(response):
    data = json_record(response.stdout)
    return record(data.get("result")) if response.returncode == 0 and data.get("ok") is True else {}


def provider_failure(payload, health):
    kind = str(payload.get("failureKind", "")).lower()
    if kind in QUOTA_KINDS:
        return "quota", "Worker hit its usage limit."
    if kind in health.AUTH_FAILURE_KINDS:
        errors = "\n".join(str(payload[key]) for key in ("error", "lastError", "detail") if payload.get(key))
        return "auth", health.escalation_auth({"text": errors, "failure_kind": kind, "error": errors})
    return "", ""


class Worker:
    def __init__(self, dispatch_id, start, began):
        self.id = dispatch_id
        terminal = start.get("terminal")
        handles = (start.get("agentTerminalHandle"), record(terminal).get("handle"), terminal)
        names = {handle for handle in handles if isinstance(handle, str) and handle}
        self.handle = next(iter(names), "")
        self.conflicting_receipt = len(names) > 1
        self.kept = any(start.get(key) for key in KEEP_FLAGS)
        self.protected_keep = any(start.get(key) for key in PROTECTED_KEEP_FLAGS)
        self.began = began
        self.checkpoint = False
        self.failure = ""
        self.mail = {}
        self.action = ""
        self.safe = False
        self.issue = ""
        self.outcome = ""
        self.managed = False
        self.origin = dispatch_id
        self.resource_id = ""
        self.prior_owner = ""
        self.confirmed_handle = ""


class DispatchGuard:
    def __init__(self, dispatch, root, managed=False):
        self.dispatch = dispatch
        self.worker = None
        self.root = root
        self.managed = managed
        self.routes = route_worker_start(dispatch.orca_record.run, root, self.confirm_reuse if managed else None)
        self.health = dispatch.worker_health
        self.wait = dispatch.wait_for_worker
        self.mail = dispatch.check_mail
        self.read = dispatch.read_worker_output
        self.interrupted = False

    def diagnostic(self, worker, reason):
        print(f"[Worker health] {worker.id}: {reason.rstrip('.')}. Inspect with orca orchestration worker-show "
              f"--dispatch {worker.id} --full --json. Confirm the exact owned worker has stopped before re-running "
              "this dispatch.", file=sys.stderr)
        self.dispatch.orca_record.current().event("worker_health", dispatch=worker.id, issue=reason)

    def missing_start(self):
        self.dispatch.ledger_outcome("start_unconfirmed")
        print("Worker start could not be confirmed. Check the Run for its dispatch and stop any unresolved owned "
              "worker before retrying.", file=sys.stderr)
        raise SystemExit(1)

    def run(self, argv, timeout=None):
        if argv[:3] == ["orca", "orchestration", "check"]:
            response = self.routes(argv, timeout=timeout)
            if self.worker is not None:
                self.worker.mail = successful(response)
            return response
        if argv[:3] != ["orca", "orchestration", "worker-start"]:
            return self.routes(argv, timeout=timeout)

        previous = self.worker
        reuse = argv[7:8] == ["--terminal"]
        if previous and previous.confirmed_handle and not reuse:
            raise SchedulerError("Refusing to start a fresh worker while the previous terminal is retained")
        began = time.monotonic()
        try:
            response = self.routes(argv, timeout=timeout)
        except subprocess.TimeoutExpired:
            self.missing_start()
        start = record(json_record(response.stdout).get("result"))
        dispatch_id = start.get("dispatchId")
        if not isinstance(dispatch_id, str) or not re.fullmatch(r"ctx_[a-zA-Z0-9_-]+", dispatch_id):
            self.missing_start()
        now = time.monotonic()
        worker = self.worker = Worker(dispatch_id, start, now)
        worker.managed = self.managed and argv[-2:] == ["--keep-open", "--json"]
        if reuse:
            if worker.handle != previous.confirmed_handle or worker.id == previous.id:
                self.diagnostic(worker, "worker-start did not confirm the retained terminal under a new dispatch")
                raise SystemExit(1)
            worker.origin = previous.origin
            worker.resource_id = previous.resource_id
            worker.prior_owner = previous.id
        if now - began >= 60:
            print(f"[Worker health] {worker.id}: worker-start took {now - began:.0f}s.", flush=True)
        if self.dispatch.dispatch_id_from(response.stdout) != worker.id or worker.conflicting_receipt:
            self.diagnostic(worker, "worker-start returned conflicting dispatch or terminal identities")
            raise SystemExit(1)
        if successful(response) and start.get("state") in ("ready", "turn_not_observed"):
            if reuse and not self.managed_handle(worker, self.show(worker)):
                self.diagnostic(worker, "Orca did not prove the managed terminal changed owners")
                raise SystemExit(1)
            return response

        entry = self.dispatch._active.get("entry")
        if entry is not None:
            entry.set(dispatch=worker.id)
        worker.failure, detail = provider_failure(start, self.health)
        self.dispatch.ledger_outcome("start_failed")
        if response.returncode == 0 or start.get("state") != "failed" or not worker.failure:
            self.diagnostic(worker, "Orca did not confirm readiness after worker-start")
            raise SystemExit(1)
        if not self.cleanup(worker):
            raise SystemExit(1)
        if worker.failure == "quota":
            start = {"error": detail}
        else:
            start = {"error": detail if self.health.auth_error(detail) else f"Please run /login. {detail}"}
        return subprocess.CompletedProcess(response.args, response.returncode, json.dumps(start), "")

    def call(self, action, worker, *options, timeout):
        argv = ["orca", "orchestration", action, "--dispatch", worker.id, *options, "--json"]
        try:
            response = self.dispatch.orca_record.run(argv, timeout=timeout)
        except (OSError, subprocess.TimeoutExpired):
            return {}, False
        data = json_record(response.stdout)
        return record(data.get("result")), response.returncode == 0 and data.get("ok") is True

    def show(self, worker, timeout=SHOW_TIMEOUT):
        show, ok = self.call("worker-show", worker, "--full", timeout=timeout)
        return show if ok else {}

    def owned(self, worker, show):
        assignment = record(show.get("dispatch"))
        resource = record(show.get("terminalResource"))
        prior = resource.get("priorOwnerDispatchIds")
        return (assignment.get("id") == worker.id and resource.get("ownershipState") == "owned"
                and resource.get("ownerDispatchId") == worker.id and resource.get("originDispatchId") == worker.origin
                and (not worker.prior_owner or (isinstance(prior, list) and prior[-1:] == [worker.prior_owner]
                                               and resource.get("id") == worker.resource_id)))

    def kept(self, worker, show, managed=False):
        parts = (show, *(record(show.get(key)) for key in ("dispatch", "worker", "terminal", "terminalResource")))
        flags = PROTECTED_KEEP_FLAGS if managed else KEEP_FLAGS
        flag_kept = worker.protected_keep if managed else worker.kept
        allowed_reasons = (None, "user_requested") if managed else (None,)
        return (flag_kept or any(part.get(key) for part in parts for key in flags)
                or record(show.get("terminalResource")).get("retainedReason") not in allowed_reasons)

    def handle(self, worker, show):
        terminal = record(show.get("terminal"))
        handle = terminal.get("handle")
        assigned = record(show.get("dispatch")).get("assigneeHandle")
        process = record(show.get("worker"))
        resource = record(show.get("terminalResource"))
        if (isinstance(handle, str) and handle and (not worker.handle or handle == worker.handle)
                and handle == assigned == process.get("agentTerminalHandle") == resource.get("terminalHandle")
                and process.get("dispatchId") == worker.id and terminal.get("orphaned") is not True
                and record(show.get("observation")).get("exactWorker") is True):
            return handle
        return ""

    def managed_handle(self, worker, show):
        resource = record(show.get("terminalResource"))
        terminal = record(show.get("terminal"))
        parts = (show, terminal, *(record(show.get(key)) for key in ("dispatch", "worker", "terminalResource")))
        resource_id = resource.get("id")
        if (worker.managed and not worker.protected_keep and worker.handle and self.owned(worker, show)
                and isinstance(resource_id, str) and resource_id
                and (not worker.resource_id or resource_id == worker.resource_id)
                and terminal.get("worktreePath") == str(self.root)
                and not any(part.get(key) for part in parts for key in PROTECTED_KEEP_FLAGS)
                and (resource.get("releaseState"), resource.get("retainedReason")) in (
                    ("not_requested", None), ("retained", "user_requested"))
                and "retainedReason" in resource and not (show.get("autoReleaseAt") or resource.get("autoReleaseAt"))):
            return self.handle(worker, show)
        return ""

    def settled_handle(self, worker, show):
        status = record(show.get("dispatch")).get("status")
        state = record(show.get("worker")).get("state")
        observation = record(show.get("observation"))
        resource = record(show.get("terminalResource"))
        if ((status, state) in (("completed", "succeeded"), ("succeeded", "succeeded"), ("failed", "failed"))
                and resource.get("releaseState") == "retained"
                and observation.get("status") == "live" and observation.get("agentWait", True) is None):
            return self.managed_handle(worker, show)
        return ""

    def confirm_reuse(self, handle):
        worker = self.worker
        if (worker is None or not worker.confirmed_handle or handle != worker.confirmed_handle
                or self.settled_handle(worker, self.show(worker)) != handle):
            raise SchedulerError("Refusing to reuse a terminal without the preceding dispatch's retained ownership")

    def settle_trust_worker(self, dispatch_id, keep):
        worker = self.worker
        if not worker or dispatch_id != worker.id or not worker.managed:
            raise SchedulerError("Trust but Verify could not identify the exact managed dispatch")
        deadline = time.monotonic() + SETTLEMENT_TIMEOUT
        while (remaining := deadline - time.monotonic()) > 0:
            show = self.show(worker, timeout=min(SHOW_TIMEOUT, remaining))
            handle = self.settled_handle(worker, show)
            if handle:
                if keep:
                    worker.confirmed_handle = handle
                    worker.resource_id = record(show["terminalResource"])["id"]
                    return handle
                if worker.confirmed_handle == handle and self.act(worker, "worker-release", handle):
                    worker.confirmed_handle = ""
                    return handle
                break
            if not keep or not self.managed_handle(worker, show):
                break
            time.sleep(max(0, min(0.5, deadline - time.monotonic())))
        self.dispatch.ledger_outcome("settlement_unconfirmed")
        self.diagnostic(worker, worker.issue or "could not confirm the managed worker settled safely")
        raise SystemExit(1)

    def released(self, worker, show):
        resource = record(show.get("terminalResource"))
        process = record(show.get("worker"))
        handle = resource.get("terminalHandle")
        assigned = record(show.get("dispatch")).get("assigneeHandle")
        statuses = SETTLED + ("stopped", "completed") if worker.managed else SETTLED + ("stopped",)
        return (self.owned(worker, show) and not self.kept(worker, show, managed=worker.managed)
                and record(show.get("dispatch")).get("status") in statuses
                and resource.get("releaseState") == "released" and "terminal" in show and show["terminal"] is None
                and process.get("dispatchId", worker.id) == worker.id
                and all(not known or known == handle for known in (worker.handle, assigned, process.get("agentTerminalHandle"))))

    def cleanup(self, worker):
        if worker.safe or worker.issue or worker.action:
            return worker.safe
        show = self.show(worker)
        status = record(show.get("dispatch")).get("status")
        resource = record(show.get("terminalResource"))
        handle = self.handle(worker, show)
        state = resource.get("releaseState")
        if self.released(worker, show):
            worker.safe = True
        elif not show:
            worker.issue = "could not look up the worker"
        elif not self.owned(worker, show) or not handle:
            worker.issue = "Orca did not prove exact dispatch and terminal ownership"
        elif worker.managed:
            managed = self.managed_handle(worker, show)
            if managed and status in SETTLED + ("completed",) and state in ("not_requested", "retained"):
                worker.safe = self.act(worker, "worker-release", managed)
            elif managed and status in ACTIVE:
                worker.safe = self.act(worker, "worker-stop", managed)
            else:
                worker.issue = "managed worker settlement is unresolved"
        elif self.kept(worker, show):
            worker.issue = "the terminal is kept open or retained by Orca"
        elif status in ACTIVE and "retainedReason" not in resource:
            worker.issue = "Orca did not confirm the terminal retention policy"
        elif status == "succeeded" and show.get("autoReleaseAt") and self.genuine_success(show):
            worker.safe = True
        elif status in SETTLED and not show.get("autoReleaseAt") and state in ("not_requested", "retained"):
            worker.safe = self.act(worker, "worker-release", handle)
        elif status in ACTIVE and state == "not_requested" and not show.get("autoReleaseAt"):
            worker.safe = self.act(worker, "worker-stop", handle)
        else:
            worker.issue = "Orca did not prove a safe stop or release disposition"
        if not worker.safe:
            self.diagnostic(worker, worker.issue)
        return worker.safe

    def genuine_success(self, show):
        observed = record(show.get("observation"))
        return (record(show.get("worker")).get("state") == "succeeded"
                and observed.get("status") not in (None, "unknown", "unverifiable") and not observed.get("agentWait"))

    def act(self, worker, action, handle):
        worker.action = action
        result, ok = self.call(action, worker, timeout=120)
        state = result.get("state")
        close = record(result.get("close"))
        if result.get("dispatchId") not in (None, worker.id) or close.get("handle") not in (None, handle):
            worker.issue = f"{action} returned a different dispatch or terminal identity"
            return False
        if action == "worker-stop":
            confirmed = (state == "stopped" and result.get("processAction") == "closed_agent_terminal"
                         and close.get("handle") == handle and close.get("ptyKilled") is True)
        else:
            confirmed = state in ("released", "already_released")
        if ok and result.get("dispatchId") == worker.id and confirmed:
            print(f"[Worker health] {worker.id}: {action} confirmed ({state}).", flush=True)
            return True
        if action == "worker-stop" and self.released(worker, self.show(worker)):
            print(f"[Worker health] {worker.id}: worker-show confirmed the terminal is released.", flush=True)
            return True
        worker.issue = f"{action} did not confirm cleanup"
        return False

    def check_mail(self, dispatch_id, wait_s):
        worker = self.worker
        worker.mail = {}
        self.mail(dispatch_id, wait_s)
        messages = worker.mail.get("messages")
        done, escalation = False, None
        worker.failure = ""
        for message in messages if isinstance(messages, list) else []:
            message = record(message)
            payload = message.get("payload")
            if isinstance(payload, str):
                try:
                    payload = json.loads(payload)
                except ValueError:
                    payload = {}
            payload = record(payload)
            if payload.get("dispatchId", payload.get("dispatch_id")) != dispatch_id:
                continue
            if message.get("type") == "worker_done":
                done = True
            elif message.get("type") == "escalation" and not worker.failure:
                reason = str(payload.get("stopReason", "")).lower()
                handle = payload.get("handle")
                if handle and worker.handle and handle != worker.handle:
                    continue
                kind = str(payload.get("failureKind", ""))
                failure, detail = provider_failure(payload, self.health)
                fatal = reason in self.health.ESCALATION_STOPS | self.health.STOPPED
                if failure or (fatal and not escalation):
                    worker.failure = failure
                    escalation = {"reason": reason or "errored", "text": detail,
                                  "failure_kind": kind, "error": detail}
        if done:
            escalation = None
        self.dispatch._last_raw["escalation"] = escalation["text"] if escalation else ""
        return done, escalation

    def checkpoint(self, worker):
        if worker.checkpoint or time.monotonic() - worker.began < 60:
            return
        worker.checkpoint = True
        show = self.show(worker)
        observed = record(show.get("observation"))
        status = record(show.get("dispatch")).get("status")
        phase = "unknown"
        if self.owned(worker, show) and self.handle(worker, show):
            if status == "failed" or str(observed.get("status")) in self.health.STOPPED:
                phase = "failed"
            elif observed.get("agentWait") or record(show.get("terminal")).get("agentWait"):
                phase = "waiting"
            elif observed.get("status") == "live" and status in ACTIVE:
                phase = "working"
        print(f"[Worker health] {worker.id} after 60s: {phase}", flush=True)

    def wait_for_worker(self, handoff, heading, before, dispatch_id, timeout_s, poll_s, watch=None):
        worker = self.worker
        if not worker or dispatch_id != worker.id:
            self.missing_start()
        if watch:
            poll = watch.poll
            show = watch.show
            watch.settle_s = -1

            def exact_status():
                data = json_record(show())
                result = record(data.get("result"))
                if data.get("ok") is True and result.get("dispatchId") == worker.id:
                    return json.dumps({"state": str(result.get("state", ""))})
                return ""

            def guarded_poll():
                self.checkpoint(worker)
                return poll()

            watch.poll = guarded_poll
            if show:
                watch.show = exact_status
        outcome = self.wait(handoff, heading, before, dispatch_id, timeout_s, poll_s, watch)
        worker.outcome = outcome[0]
        if worker.outcome == "stopped":
            self.cleanup(worker)
        return outcome

    def read_worker_output(self, dispatch_id, limit=200):
        raw = self.read(dispatch_id, limit)
        worker = self.worker
        if not worker or dispatch_id != worker.id or worker.outcome not in {"stopped", "done_no_report"}:
            return raw
        if worker.outcome == "stopped" and not worker.safe:
            raise SystemExit(1)
        text = self.health.output_text(raw)
        return "\n".join(line for line in text.splitlines() if not self.health.auth_error(line)
                         and not any(token in line.lower() for token in self.dispatch.QUOTA_TOKENS))

    def stop_worker(self, dispatch_id):
        worker = self.worker
        if not worker or dispatch_id != worker.id:
            return False
        safe = self.cleanup(worker)
        if not safe and not self.interrupted and worker.outcome in {"auth", "timeout"}:
            raise SystemExit(1)
        return safe


@contextlib.contextmanager
def dispatch_hooks(dispatch, root, argv):
    if not all(hasattr(dispatch, name) for name in ("wait_for_worker", "stop_worker")):
        if "--role" not in argv:
            yield
            return
        registered_worktree(root)
        original = dispatch.orca_record.run
        dispatch.orca_record.run = route_worker_start(original, root)
        try:
            yield
        finally:
            dispatch.orca_record.run = original
        return

    managed = "--trust-verify" in argv
    guard = DispatchGuard(dispatch, root, managed)
    acquire_lock = dispatch.acquire_worktree_lock
    on_signal = dispatch.on_signal
    verify = dispatch.run_verification

    def register_and_lock(*args):
        registered_worktree(repo_root(root))
        acquire_lock(*args)

    def stop_on_signal(*args):
        guard.interrupted = True
        on_signal(*args)

    def verify_with_timeout_guard(*args):
        passed, failure = verify(*args)
        if not passed and re.fullmatch(r"\$ [^\n]+\nTimed out after [0-9.e+-]+ min\.", failure):
            dispatch.ledger_outcome("verify_timeout")
            print(f"[Dispatch] Verification did not complete:\n{failure}", file=sys.stderr)
            raise SystemExit(1)
        return passed, failure

    hooks = ((dispatch, "acquire_worktree_lock", register_and_lock), (dispatch.orca_record, "run", guard.run),
             (dispatch, "wait_for_worker", guard.wait_for_worker), (dispatch, "check_mail", guard.check_mail),
             (dispatch, "read_worker_output", guard.read_worker_output), (dispatch, "stop_worker", guard.stop_worker),
             (dispatch, "on_signal", stop_on_signal))
    if hasattr(dispatch, "settle_trust_worker"):
        hooks += ((dispatch, "settle_trust_worker", guard.settle_trust_worker),)
    if managed:
        hooks += ((dispatch, "run_verification", verify_with_timeout_guard),)
    originals = [(module, name, getattr(module, name)) for module, name, _ in hooks]
    try:
        for module, name, hook in hooks:
            setattr(module, name, hook)
        yield
    finally:
        for module, name, original in originals:
            setattr(module, name, original)


def main():
    import dispatch

    original_argv = sys.argv
    sys.argv = ["dispatch.py", *sys.argv[1:]]
    try:
        with dispatch_hooks(dispatch, Path.cwd(), sys.argv[1:]):
            dispatch.main()
    except (SchedulerError, OSError, subprocess.TimeoutExpired) as err:
        print(f"[Worker health] {err}", file=sys.stderr)
        raise SystemExit(1) from None
    finally:
        sys.argv = original_argv


if __name__ == "__main__":
    main()
