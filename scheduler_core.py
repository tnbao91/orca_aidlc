import contextlib
import fcntl
import json
import os
from pathlib import Path
import re
import shlex
import subprocess
import sys
import tempfile
import time
import traceback
import unicodedata

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent / ".agents/scripts"))

import aidlc_state
import check_slop


class SchedulerError(RuntimeError):
    pass


def require(condition, message):
    if not condition:
        raise SchedulerError(message)


def git(root, *args, data=None, env=None):
    result = subprocess.run(["git", *args], cwd=root, input=data, capture_output=True,
                            env={**(env if env is not None else os.environ), "GIT_OPTIONAL_LOCKS": "0"})
    require(result.returncode == 0,
            f"git {shlex.join(args)} in {root}: {os.fsdecode(result.stderr or result.stdout).strip()}")
    return result.stdout


def git_text(root, *args):
    return os.fsdecode(git(root, *args)).rstrip("\n")


def safe_path(path):
    return not any(ord(char) < 32 or ord(char) == 127 for char in str(path))


def repo_root(path):
    require(path.is_absolute() and path == path.resolve() and safe_path(path),
            f"Expected a canonical absolute checkout path: {path}")
    require(Path(git_text(path, "rev-parse", "--show-toplevel")).resolve() == path,
            f"Git checkout root does not match {path}")
    return path


def common_dir(root):
    return (root / git_text(root, "rev-parse", "--git-common-dir")).resolve()


def branch_at(root):
    return git_text(root, "symbolic-ref", "--short", "HEAD")


def head_at(root):
    return git_text(root, "rev-parse", "HEAD")


def clean(root):
    return not git(root, "status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=none")


def names(raw):
    return [os.fsdecode(name) for name in raw.split(b"\0") if name]


def atomic_write(path, data):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as handle:
        temp = Path(handle.name)
        try:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
            os.replace(temp, path)
            fd = os.open(path.parent, os.O_RDONLY)
            try:
                os.fsync(fd)
            finally:
                os.close(fd)
        finally:
            temp.unlink(missing_ok=True)


def write_json(path, value):
    atomic_write(path, (json.dumps(value, indent=2) + "\n").encode())


def read_json(path):
    return json.loads(path.read_text(encoding="utf-8"))


@contextlib.contextmanager
def coordinator_lock(directory):
    directory.mkdir(mode=0o700, exist_ok=True)
    require(directory == directory.resolve(), f"Scheduler directory must not be a symlink: {directory}")
    path = directory / "coordinator.lock"
    with os.fdopen(os.open(path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600), "r+") as handle:
        try:
            fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise SchedulerError(f"Another scheduler holds {path}") from None
        yield


SESSION_ID = re.compile(r"s_[A-Za-z0-9]{6}\Z")
TICKET_ID = re.compile(r"T-[A-Z0-9]+(?:-[A-Z0-9]+)*\Z")
VERSION = re.compile(r"^\s*(?:-\s*)?(?:\*\*)?Version:(?:\*\*)?\s+[`]?(v\d+\.\d+)[`]?\s*$", re.MULTILINE)
BOARD_PATH = "docs/BOARD.json"
BOARD_STATUSES = {"PENDING", "DONE", "BLOCKED", "PENDING_USER_REVIEW"}


def document_version(root, name):
    path = root / name
    found = VERSION.findall(path.read_text(encoding="utf-8"))
    require(len(found) == 1, f"{path} needs exactly one Version header")
    return found[0]


def read_board(root):
    board = read_json(root / BOARD_PATH)
    require(isinstance(board, dict) and isinstance(board.get("tickets"), list), "BOARD needs a tickets list")
    versions = {"prd_version": document_version(root, "docs/PRD.md"),
                "arch_version": document_version(root, "docs/ARCHITECTURE.md")}
    for field, version in versions.items():
        require(board.get(field, version) == version, f"BOARD {field} must match {version}")
    tickets = {}
    for item in board["tickets"]:
        require(isinstance(item, dict), "BOARD ticket must be an object")
        ticket = item.get("id")
        require(isinstance(ticket, str) and TICKET_ID.fullmatch(ticket) and len(ticket) <= 64,
                f"Invalid BOARD ticket ID: {ticket!r}")
        require(ticket not in tickets, f"Duplicate BOARD ticket: {ticket}")
        status = item.get("status")
        require(isinstance(status, str) and status in BOARD_STATUSES, f"{ticket} has invalid status: {status!r}")
        deps = item.get("depends_on")
        require(isinstance(deps, list) and all(isinstance(dep, str) for dep in deps) and len(set(deps)) == len(deps),
                f"{ticket} needs a list of distinct dependency IDs")
        if status != "DONE":
            for field, version in versions.items():
                require(item.get(field) == version, f"{ticket} has stale or missing {field}; update its spec to {version}")
        tickets[ticket] = item

    remaining = {ticket: set(item["depends_on"]) for ticket, item in tickets.items()}
    for ticket, deps in remaining.items():
        require(deps <= tickets.keys(), f"{ticket} depends on unknown tickets: {', '.join(sorted(deps - tickets.keys()))}")
        if tickets[ticket]["status"] == "DONE":
            require(all(tickets[dep]["status"] == "DONE" for dep in deps), f"{ticket} is DONE before its dependencies")
    while remaining:
        ready = {ticket for ticket, deps in remaining.items() if not deps}
        require(ready, f"BOARD has a dependency cycle involving {', '.join(sorted(remaining))}")
        remaining = {ticket: deps - ready for ticket, deps in remaining.items() if ticket not in ready}
    return board, tickets


def spec_info(path, item):
    require(path.is_file() and path == path.resolve(), f"Missing handoff or unsafe handoff path: {path}")
    spec = aidlc_state.REPORT_HEADINGS.split(path.read_text(encoding="utf-8"), maxsplit=1)[0]
    scopes, _ = check_slop.parse_spec(spec)
    require(scopes, f"{path.name} has no Allowed Files")
    preset, errors = check_slop.load_preset_rules(spec)
    require(not errors, f"{path.name}: {'; '.join(errors)}")
    for scope in sorted(scopes):
        parts = scope.removesuffix("/").split("/")
        require(safe_path(scope) and "\\" not in scope and not re.match(r"^[A-Za-z]:", scope)
                and all(part and part.casefold() not in {".", "..", ".git"} for part in parts)
                and re.sub(r"[*?/.]", "", scope),
                f"{path.name} has an unsafe Allowed Files entry: {scope!r}")
        violation = check_slop.protected_violation(scope, scopes, preset.get("protected", ()))
        require(not violation, f"{path.name}: {violation}")
    visual = aidlc_state.parse_spec_tag(spec, "VISUAL_REVIEW").upper()
    require(visual in {"REQUIRED", "NOT_REQUIRED"} and visual == item.get("visual_review"),
            f"{path.name} and BOARD must agree on visual review")
    return {"scopes": sorted(scopes), "paired": list(preset.get("paired", ())),
            "protected": list(preset.get("protected", ())), "visual": visual == "REQUIRED"}


def scope_prefix(scope):
    return re.split(r"[*?]", unicodedata.normalize("NFD", scope).casefold(), maxsplit=1)[0].rstrip("/")


def scopes_overlap(first, second):
    if first["paired"] or second["paired"]:
        return True
    for a in first["scopes"]:
        for b in second["scopes"]:
            left, right = scope_prefix(a), scope_prefix(b)
            if left.startswith(right) or right.startswith(left):
                return True
    return False


def snapshot(root, directory):
    index_tree = git_text(root, "write-tree")
    with tempfile.TemporaryDirectory(dir=directory) as temp:
        env = {**os.environ, "GIT_INDEX_FILE": str(Path(temp) / "index")}
        git(root, "read-tree", index_tree, env=env)
        git(root, "add", "-A", "--", ":/", env=env)
        return os.fsdecode(git(root, "write-tree", env=env)).strip()


def verify_checkout(root, common, branch, base):
    repo_root(root)
    require(common_dir(root) == common and branch_at(root) == branch and head_at(root) == base,
            f"Checkout ownership or HEAD changed at {root}; inspect it before resuming")


def registered_worktree(root):
    for delay in (0, 0.25, 0.5, 1, 2):
        time.sleep(delay)
        result = subprocess.run(["orca", "worktree", "list", "--limit", "1000", "--json"],
                                cwd=root, capture_output=True, text=True, timeout=30)
        require(result.returncode == 0, f"Orca worktree list failed: {result.stderr.strip() or result.stdout.strip()}")
        try:
            reply = json.loads(result.stdout)
        except ValueError as err:
            raise SchedulerError("Orca worktree list returned invalid JSON") from err
        data = reply.get("result") if isinstance(reply, dict) else None
        rows = data.get("worktrees") if isinstance(data, dict) else None
        require(isinstance(rows, list) and reply.get("ok") is True, "Orca worktree list returned no usable list")
        matches = [row for row in rows if isinstance(row, dict) and row.get("path") == str(root)]
        if len(matches) == 1 and matches[0].get("hostId") == "local" and not matches[0].get("isArchived"):
            return
        if matches:
            break
    raise SchedulerError(f"Orca has no unique active local registration for {root}. "
                         "Register the Git worktree in local Orca, then retry.")


def route_worker_start(run, root, confirm_reuse=None):
    def routed(argv, timeout=None):
        if argv[:3] != ["orca", "orchestration", "worker-start"]:
            return run(argv, timeout=timeout)
        reuse = len(argv) == 11 and argv[7] == "--terminal" and argv[9:] == ["--keep-open", "--json"]
        options = argv[13:-1]
        managed = confirm_reuse is not None
        if managed and options[-1:] == ["--keep-open"]:
            options = options[:-1]
        fresh = (len(argv) >= 14 and argv[7:12:2] == ["--worktree", "--agent", "--model"]
                 and argv[8] == "current" and argv[-1] == "--json"
                 and (not options or (len(options) == 2 and options[0] == "--effort")))
        require(argv[3:7:2] == ["--spec", "--task-title"] and (fresh or (managed and reuse)),
                "Unrecognized dispatch worker-start arguments; refusing to select a worktree")
        require(Path.cwd() == root, f"Dispatch is outside its assigned checkout {root}")
        repo_root(root)
        cmd = argv.copy()
        if reuse:
            confirm_reuse(argv[8])
        else:
            cmd[8] = f"path:{root}"
        cmd[4] = ("Before reading or editing any files, run git rev-parse --show-toplevel in your starting directory. "
                  f"The output must be exactly {str(root)!r}. If it differs or Git fails, stop and report the mismatch. "
                  + cmd[4])
        return run(cmd, timeout=timeout)
    return routed


@contextlib.contextmanager
def verified_implementation(dispatch, root, directory, handoff, result):
    verify = dispatch.run_verification
    verified = None

    def checkout_identity():
        return {"tree": snapshot(root, directory), "index": git_text(root, "write-tree")}

    def verify_checkout_content(*args):
        nonlocal verified
        before = checkout_identity()
        passed, failure = verify(*args)
        if passed:
            if checkout_identity() != before:
                print("[Dispatch] Ticket checkout changed during implementation verification", file=sys.stderr)
                raise SystemExit(1)
            verified = before
        return passed, failure

    dispatch.run_verification = verify_checkout_content
    try:
        yield
        require(verified and checkout_identity() == verified,
                "Ticket checkout changed after implementation verification")
        result.update(verified, state_digest=aidlc_state.state_digest(handoff))
    finally:
        dispatch.run_verification = verify


def run_dispatch(root, receipt, argv):
    from worker_guard import dispatch_hooks

    code = 1
    result = {}
    previous_argv = sys.argv
    try:
        repo_root(root)
        require(Path.cwd() == root, f"Dispatch must run from {root}")
        import dispatch

        sys.argv = ["dispatch.py", *argv]
        evidence = contextlib.nullcontext()
        if "--trust-verify" in argv:
            handoff = Path(argv[argv.index("--handoff") + 1])
            evidence = verified_implementation(dispatch, root, receipt.parent, handoff, result)
        with dispatch_hooks(dispatch, root, argv), evidence:
            dispatch.main()
        code = 0
    except SystemExit as err:
        code = 0 if err.code is None else err.code if isinstance(err.code, int) else 1
    except SchedulerError as err:
        print(f"Scheduler: {err}", file=sys.stderr)
    except Exception:
        traceback.print_exc()
    finally:
        sys.argv = previous_argv
    write_json(receipt, {"code": code, **result})
    return code


def verify_combined(handoff):
    import dispatch

    state = aidlc_state.load_state(handoff)
    require(state and isinstance(state.get("spec"), str) and dispatch.verify_commands(state["spec"]),
            f"Missing frozen verification commands for {handoff.name}")
    seconds = dispatch.routing_minutes(dispatch.load_routing(), "verify_timeout_minutes", 20) * 60
    passed, failure = dispatch.run_verification(state["spec"], seconds)
    require(passed, f"Combined verification failed:\n{failure}")


if __name__ == "__main__":
    try:
        mode, *arguments = sys.argv[1:]
        if mode == "dispatch":
            root, receipt, *argv = arguments
            sys.exit(run_dispatch(Path(root), Path(receipt), argv))
        require(mode == "verify" and len(arguments) == 1, "Invalid scheduler subprocess mode")
        verify_combined(Path(arguments[0]))
    except (SchedulerError, OSError, ValueError) as error:
        sys.exit(f"Scheduler: {error}")
