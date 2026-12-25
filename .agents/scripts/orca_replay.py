"""Replay recordings made by orca_record.py (dispatch's recording mode).

    python3 .agents/scripts/orca_replay.py --list                 # recordings in this clone, newest last
    python3 .agents/scripts/orca_replay.py --check  <file>...     # do today's parsers still read what dispatch read then?
    python3 .agents/scripts/orca_replay.py --shapes <file>...     # JSON key paths of each orca command's output
    orca_replay.py --serve <orca args>                            # act as `orca`, answering from AIDLC_REPLAY_FILE

--check re-reads every recorded orca reply with the code in this checkout (dispatch id from worker-start, worker_done
and Orca's escalation from check, output text and credential errors from worker-read, stop reason from worker-show,
rate limits from account list) and compares it with what dispatch derived when it ran. It also fails when:
  - a worker-start that Orca accepted carried no dispatch id dispatch could find;
  - a recorded reply to a --json call is not valid JSON (the recording is damaged, or Orca printed text);
  - the recording has no end event (dispatch was killed with SIGKILL or crashed before it could finish);
  - a credential error shows in a worker's output or in an Orca escalation, read with today's parsers, but dispatch
    never reacted to it (it neither saw the error at the time nor stopped that worker).
A run that is still going has no end event yet, so check it once it ends. Exit 1 on any problem.

--serve is the fake Orca for replay tests: each command gets its recorded replies in order (the last one again
when they run out), and a worker-start redoes what that worker did (the files an implement worker changed, the
text it appended to its report) before it answers. AIDLC_REPLAY_STATE names a folder for the replay position.
"""
import argparse
import json
import os
import sys
from pathlib import Path

sys.dont_write_bytecode = True
HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import orca_record  # noqa: E402
import worker_health  # noqa: E402
from orca_usage import parse_rate_limits  # noqa: E402


def dispatch_id_from(stdout: str) -> str:
    import dispatch  # deferred: dispatch pulls in the whole dispatcher

    return dispatch.dispatch_id_from(stdout)


def calls_by_key(events: list[dict]) -> dict[str, list[dict]]:
    out: dict[str, list[dict]] = {}
    for e in events:
        if e.get("type") == "call":
            out.setdefault(orca_record.command_key(e.get("argv", [])), []).append(e)
    return out


def _dispatch_arg(argv: list[str]) -> str:
    return argv[argv.index("--dispatch") + 1] if "--dispatch" in argv[:-1] else ""


def check(path: Path) -> list[str]:
    """Problems found re-reading one recording with the current parsers; [] when it replays cleanly."""
    try:
        lines = Path(path).read_text("utf-8").splitlines()
    except OSError as err:
        return [f"cannot read the recording: {err}"]
    events = orca_record.read(path)
    calls = {e["seq"]: e for e in events if e.get("type") == "call"}
    derived = {e["of"]: e for e in events if e.get("type") == "derived"}
    problems: list[str] = []
    broken = sum(1 for ln in lines if ln.strip() and not _parses(ln))
    if broken:
        problems.append(f"{broken} line(s) of the recording are not valid JSON")
    if not any(e.get("type") == "end" for e in events):
        problems.append("no end event: dispatch did not finish this run (killed with SIGKILL, or it crashed)")
    # Per dispatch: the first call whose reply shows a credential error today, and whether dispatch reacted then.
    auth_seen: dict[str, tuple[int, str]] = {}
    reacted: set[str] = set()
    for seq in sorted(calls):
        call = calls[seq]
        argv = call.get("argv", [])
        key = orca_record.command_key(argv)
        stdout = orca_record.stdout_of(events, call)
        got = derived.get(seq, {})
        src = calls.get(call.get("same_stdout_as"), call)
        if "stdout_truncated" in call or "stdout_truncated" in src:
            continue
        if "--json" in argv and call.get("exit") == 0 and stdout.strip() and not _parses(stdout):
            problems.append(f"call {seq} ({key}): its recorded reply is not valid JSON")
            continue
        if key == "orchestration worker-start" and call.get("exit") == 0:
            now = dispatch_id_from(stdout)
            if not now:
                problems.append(f"call {seq}: worker-start succeeded but no dispatch id is found in its reply")
            elif "dispatch_id" in got and got["dispatch_id"] != now:
                problems.append(f"call {seq}: dispatch id was {got['dispatch_id']!r}, now {now!r}")
        elif key == "orchestration check" and "worker_done" in got:
            did = got.get("dispatch", "")
            done, escalation = worker_health.mail_for(stdout, did) if did else (False, None)
            if done != got["worker_done"]:
                problems.append(f"call {seq}: worker_done was {got['worker_done']}, now {done}")
            line = worker_health.escalation_auth(escalation)
            if line and did:
                auth_seen.setdefault(did, (seq, line))
            if did and got.get("escalation"):
                reacted.add(did)
        elif key == "orchestration worker-read" and "auth_line" in got:
            did = _dispatch_arg(argv)
            text = worker_health.output_text(stdout)
            if bool(text.strip()) != got.get("has_text"):
                problems.append(f"call {seq}: worker output was {'' if got.get('has_text') else 'not '}found, now it is{'' if text.strip() else ' not'}")
            now = worker_health.auth_error(text)
            if bool(now) != bool(got["auth_line"]):
                problems.append(f"call {seq}: credential error was {got['auth_line']!r}, now {now!r}")
            if now and did:
                auth_seen.setdefault(did, (seq, now))
            if got["auth_line"] and did:
                reacted.add(did)
        elif key == "orchestration worker-stop":
            reacted.add(_dispatch_arg(argv))
        elif key == "orchestration worker-show" and "stop_reason" in got:
            now = worker_health.stop_reason(stdout)
            if now != got["stop_reason"]:
                problems.append(f"call {seq}: stop reason was {got['stop_reason']!r}, now {now!r}")
        elif key == "account list" and "rate_limit_keys" in got:
            limits = parse_rate_limits(stdout)
            now = sorted(limits) if limits else None
            if now != got["rate_limit_keys"]:
                problems.append(f"call {seq}: rate limit providers were {got['rate_limit_keys']}, now {now}")
    for did, (seq, line) in auth_seen.items():
        if did not in reacted:
            problems.append(f"dispatch {did}: a credential error shows from call {seq} ({line!r}) but dispatch never reacted to it")
    return problems


def _parses(text: str) -> bool:
    try:
        json.loads(text)
    except ValueError:
        return False
    return True


def key_paths(node, prefix: str = "") -> dict[str, str]:
    out: dict[str, str] = {}
    if isinstance(node, dict):
        for key, value in node.items():
            out.update(key_paths(value, f"{prefix}.{key}" if prefix else str(key)))
    elif isinstance(node, list):
        for item in node[:20]:
            out.update(key_paths(item, f"{prefix}[]"))
        out.setdefault(prefix or "[]", "list")
    else:
        out[prefix or "(top)"] = type(node).__name__
    return out


def shapes(path: Path) -> dict[str, dict[str, str]]:
    """Per orca command: every JSON key path seen in its replies, with the value type."""
    events = orca_record.read(path)
    out: dict[str, dict[str, str]] = {}
    for key, calls in calls_by_key(events).items():
        seen = out.setdefault(key, {})
        for call in calls:
            stdout = orca_record.stdout_of(events, call)
            try:
                data = json.loads(stdout)
            except ValueError:
                if stdout.strip():
                    seen.setdefault("(not JSON)", "text")
                continue
            for path_, kind in key_paths(data).items():
                seen.setdefault(path_, kind)
    return out


def list_recordings() -> list[Path]:
    try:
        return sorted(orca_record.runs_dir().glob("*/*.jsonl"), key=lambda p: p.name)
    except Exception:  # noqa: BLE001 - not in a git repo: nothing to list
        return []


# --- fake orca ---------------------------------------------------------------

def _next(state: Path, key: str, calls: list[dict]) -> dict | None:
    if not calls:
        return None
    pos_file = state / ("pos_" + key.replace(" ", "_"))
    pos = int(pos_file.read_text()) if pos_file.exists() else 0
    pos_file.write_text(str(pos + 1))
    if pos >= len(calls):
        return None if key == "orchestration worker-start" else calls[-1]
    return calls[pos]


def _safe_worktree_path(name: str) -> Path:
    root = Path.cwd().resolve()
    raw = Path(name)
    if raw.is_absolute():
        raise ValueError(f"orca replay: refusing absolute path in recording: {name!r}")
    resolved = (root / raw).resolve()
    if not resolved.is_relative_to(root):
        raise ValueError(f"orca replay: refusing path outside worktree: {name!r}")
    return resolved


def redo_worker(events: list[dict], start_seq: int) -> None:
    """Do in this worktree what the worker started by call start_seq did: write its files, append its report."""
    did = next((e.get("dispatch_id", "") for e in events if e.get("type") == "derived" and e.get("of") == start_seq), "")
    end = next((e for e in events if e.get("type") == "worker_end" and did and e.get("dispatch") == did), None)
    if not end:
        return
    for name, text in (end.get("files") or {}).items():
        path = _safe_worktree_path(name)
        if text is None:
            path.unlink(missing_ok=True)
        else:
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(text, encoding="utf-8")
    if end.get("report") and end.get("report_added"):
        report_path = _safe_worktree_path(end["report"])
        report_path.parent.mkdir(parents=True, exist_ok=True)
        with report_path.open("a", encoding="utf-8") as fh:
            fh.write(end["report_added"])


def serve(args: list[str]) -> int:
    path = Path(os.environ["AIDLC_REPLAY_FILE"])
    state = Path(os.environ.get("AIDLC_REPLAY_STATE") or path.with_suffix(".replay"))
    state.mkdir(parents=True, exist_ok=True)
    events = orca_record.read(path)
    key = orca_record.command_key(["orca", *args])
    call = _next(state, key, calls_by_key(events).get(key, []))
    if call is None:
        print(f"orca replay: no recorded reply for '{key}'", file=sys.stderr)
        return 1
    if key == "orchestration worker-start" and call.get("exit") == 0:
        redo_worker(events, call["seq"])
    sys.stdout.write(orca_record.stdout_of(events, call))
    sys.stderr.write(call.get("stderr", ""))
    return int(call.get("exit", 127)) if "error" not in call else 127


def main() -> int:
    if len(sys.argv) > 1 and sys.argv[1] == "--serve":
        return serve(sys.argv[2:])
    parser = argparse.ArgumentParser(description="Check or replay dispatch recordings of orca calls")
    parser.add_argument("--list", action="store_true", help="list the recordings in this clone")
    parser.add_argument("--check", nargs="+", type=Path, metavar="FILE", help="re-read recordings with today's parsers")
    parser.add_argument("--shapes", nargs="+", type=Path, metavar="FILE", help="print the JSON key paths of each command's replies")
    args = parser.parse_args()
    if args.list:
        for p in list_recordings():
            events = orca_record.read(p)
            end = next((e for e in events if e.get("type") == "end"), {})
            print(f"{p}  calls={end.get('calls', '?')} exit={end.get('exit', '?')}")
        return 0
    if args.shapes:
        for p in args.shapes:
            print(f"== {p}")
            for key, paths in shapes(p).items():
                print(f"  {key}")
                for path_, kind in sorted(paths.items()):
                    print(f"    {path_}: {kind}")
        return 0
    if args.check:
        bad = 0
        for p in args.check:
            problems = check(p)
            print(f"{'FAIL' if problems else 'ok  '} {p}")
            for line in problems:
                print(f"     {line}")
            bad += bool(problems)
        return 1 if bad else 0
    parser.print_help()
    return 0


if __name__ == "__main__":
    sys.exit(main())
