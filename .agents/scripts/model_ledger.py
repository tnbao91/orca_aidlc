"""Per-model ledger: one line per worker dispatch started, and a summary per model.

    python3 .agents/scripts/model_ledger.py                 # table per model (all tickets)
    python3 .agents/scripts/model_ledger.py --role implement
    python3 .agents/scripts/model_ledger.py --since 2026-12-01 --json

dispatch.py appends to $(git rev-parse --git-common-dir)/aidlc-state/model_ledger.jsonl. Each line holds the ticket,
role, agent, Orca agent and model, provider, tier, effort, start and end time, duration, outcome, dispatch exit code
and, for audits, the implementer whose work was judged. A dispatch writes a line with outcome "running" the moment it
opens the entry and a second line with the same "run" id when the outcome is known, so a dispatch killed with
SIGKILL (which runs no exit code at all) still leaves its start behind. read() keeps the newest line per run and
shows a "running" line whose dispatch process is gone as "killed" (or "unknown" when it ran on another machine). Token or cost fields appear only when Orca's own output carried
them. The file is never committed and `dispatch.py --cleanup` leaves it alone, like findings.jsonl.

Outcomes:
  implement  passed (gate and VERIFY_CMD) | gate_failed | verify_failed
  audit      audit_passed | audit_failed | no_verdict
  review     spec_ok | spec_needs_work | no_verdict
  any role   auth | quota (dispatch moved to another provider) | timeout | idle | stopped | no_report
             | start_failed | edited_files | interrupted | error
             | killed (the dispatch process died before it wrote the outcome) | unknown (same, on another machine)
             | running (still going)
"""
import argparse
import datetime
import json
import os
import re
import socket
import statistics
import sys
import uuid
from pathlib import Path

sys.dont_write_bytecode = True
from aidlc_state import state_dir

LEDGER = "model_ledger.jsonl"
RUNNING = "running"
# A "running" line older than this is a dead dispatch even if its pid was reused.
STALE_RUNNING_S = 48 * 3600
PASS = {"passed", "audit_passed", "spec_ok"}
VERDICT_FAIL = {"gate_failed", "verify_failed", "audit_failed", "spec_needs_work"}
# Keys whose numbers count as usage when Orca's JSON carries them (compared without case, _ or -).
USAGE_KEYS = {
    "inputtokens": "input_tokens", "prompttokens": "input_tokens",
    "outputtokens": "output_tokens", "completiontokens": "output_tokens",
    "cachereadinputtokens": "cache_read_tokens", "cachedinputtokens": "cache_read_tokens", "cachereadtokens": "cache_read_tokens",
    "cachecreationinputtokens": "cache_write_tokens", "cachewritetokens": "cache_write_tokens",
    "totaltokens": "total_tokens",
    "costusd": "cost_usd", "totalcostusd": "cost_usd",
}


def ledger_path() -> Path:
    return state_dir() / LEDGER


def now_iso() -> str:
    return datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="seconds")


def append(row: dict) -> None:
    path = ledger_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a", encoding="utf-8") as fh:
        fh.write(json.dumps(row, ensure_ascii=False) + "\n")
        fh.flush()
        os.fsync(fh.fileno())


def pid_alive(pid) -> bool:
    if not isinstance(pid, int) or pid <= 0:
        return False
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except OSError:
        return False
    return True


def settle_running(row: dict, now: datetime.datetime | None = None) -> dict:
    """A "running" line with no later line: still running, killed (process gone or too old) or unknown (other host)."""
    if row.get("outcome") != RUNNING:
        return row
    now = now or datetime.datetime.now(datetime.timezone.utc)
    try:
        age = (now - datetime.datetime.fromisoformat(str(row.get("started")))).total_seconds()
    except ValueError:
        age = 0.0
    if age > STALE_RUNNING_S:
        return {**row, "outcome": "killed"}
    if row.get("host") and row.get("host") != socket.gethostname():
        return {**row, "outcome": "unknown"}
    return row if pid_alive(row.get("pid")) else {**row, "outcome": "killed"}


def read(path: Path | None = None) -> list[dict]:
    """Ledger rows in start order: the newest line per run id, a dead "running" line shown as killed."""
    path = path or ledger_path()
    if not path.exists():
        return []
    rows: list[dict] = []
    by_run: dict[str, int] = {}
    for line in path.read_text("utf-8").splitlines():
        try:
            row = json.loads(line)
        except ValueError:
            continue
        if not (isinstance(row, dict) and isinstance(row.get("agent"), str) and isinstance(row.get("outcome"), str)):
            continue
        run = row.get("run")
        if isinstance(run, str) and run in by_run:
            rows[by_run[run]] = row
            continue
        if isinstance(run, str):
            by_run[run] = len(rows)
        rows.append(row)
    return [settle_running(r) for r in rows]


def usage_from(*raw_texts: str) -> dict:
    """Token and cost numbers found under known keys in Orca's JSON replies; {} when none (never guessed)."""
    found: dict[str, float] = {}
    for raw in raw_texts:
        try:
            data = json.loads(raw or "")
        except ValueError:
            continue
        stack = [data]
        while stack:
            node = stack.pop(0)
            if isinstance(node, dict):
                for key, value in node.items():
                    name = USAGE_KEYS.get(re.sub(r"[_\-]", "", str(key)).lower())
                    if name and name not in found and isinstance(value, (int, float)) and not isinstance(value, bool):
                        found[name] = value
                    elif isinstance(value, (dict, list)):
                        stack.append(value)
            elif isinstance(node, list):
                stack.extend(node)
    return found


class Entry:
    """One worker dispatch. dispatch.py opens it when it starts a worker and closes it once the outcome is known."""

    def __init__(self, **fields):
        self.row = {"started": now_iso(), "run": uuid.uuid4().hex[:12], "pid": os.getpid(), "host": socket.gethostname(), **fields}
        self.began = datetime.datetime.now(datetime.timezone.utc)
        self.closed = False
        try:
            append({**self.row, "outcome": RUNNING})
        except OSError as err:
            print(f"[Dispatch] WARNING: could not write the model ledger: {err}", file=sys.stderr)

    def set(self, **fields) -> None:
        self.row.update({k: v for k, v in fields.items() if v not in (None, "", {})})

    def close(self, outcome: str | None = None, exit_code: int | None = None) -> None:
        if self.closed:
            return
        self.closed = True
        if outcome:
            self.row["outcome"] = outcome
        self.row.setdefault("outcome", "error")
        ended = datetime.datetime.now(datetime.timezone.utc)
        self.row["ended"] = ended.isoformat(timespec="seconds")
        self.row["duration_s"] = round((ended - self.began).total_seconds(), 1)
        if exit_code is not None:
            self.row["exit"] = exit_code
        try:
            append(self.row)
        except OSError as err:
            print(f"[Dispatch] WARNING: could not write the model ledger: {err}", file=sys.stderr)


def model_key(row: dict) -> str:
    model = row.get("model") or "?"
    return f"{row['agent']} ({row.get('orca_agent') or '?'}/{model})"


def summarize(rows: list[dict]) -> list[dict]:
    """Per model: runs, outcomes, pass rate of its own work, verdicts it gave, problems and median duration."""
    by_model: dict[str, dict] = {}
    impl_of: dict[str, str] = {}
    for row in rows:
        m = by_model.setdefault(model_key(row), {
            "model": model_key(row), "agent": row["agent"], "provider": row.get("provider", ""), "runs": 0,
            "implement": {"runs": 0, "passed": 0, "failed": 0}, "work_audited": {"passed": 0, "failed": 0},
            "audit": {"runs": 0, "passed": 0, "failed": 0}, "review": {"runs": 0, "ok": 0, "needs_work": 0},
            "problems": {}, "durations": [], "usage": {},
        })
        impl_of[row["agent"]] = m["model"]
        m["runs"] += 1
        outcome, role = row["outcome"], row.get("role", "")
        if role == "implement":
            m["implement"]["runs"] += 1
            if outcome == "passed":
                m["implement"]["passed"] += 1
            elif outcome in VERDICT_FAIL:
                m["implement"]["failed"] += 1
        elif role == "audit":
            m["audit"]["runs"] += 1
            if outcome == "audit_passed":
                m["audit"]["passed"] += 1
            elif outcome == "audit_failed":
                m["audit"]["failed"] += 1
        elif role == "review":
            m["review"]["runs"] += 1
            if outcome == "spec_ok":
                m["review"]["ok"] += 1
            elif outcome == "spec_needs_work":
                m["review"]["needs_work"] += 1
        if outcome not in PASS and outcome not in VERDICT_FAIL:
            m["problems"][outcome] = m["problems"].get(outcome, 0) + 1
        if outcome in PASS or outcome in VERDICT_FAIL:
            m["durations"].append(float(row.get("duration_s", 0)))
        for key, value in (row.get("usage") or {}).items():
            if isinstance(value, (int, float)):
                m["usage"][key] = m["usage"].get(key, 0) + value
    # An audit verdict judges the implementer's work, so it counts for the implementer's model too.
    for row in rows:
        if row.get("role") != "audit" or row["outcome"] not in ("audit_passed", "audit_failed"):
            continue
        target = by_model.get(impl_of.get(row.get("implementer", ""), ""))
        if target:
            target["work_audited"]["passed" if row["outcome"] == "audit_passed" else "failed"] += 1
    out = []
    for m in sorted(by_model.values(), key=lambda x: (-x["runs"], x["model"])):
        durations = m.pop("durations")
        m["median_s"] = round(statistics.median(durations), 1) if durations else None
        judged = m["implement"]["passed"] + m["implement"]["failed"]
        m["pass_rate"] = round(m["implement"]["passed"] / judged, 3) if judged else None
        out.append(m)
    return out


def fmt_duration(seconds: float | None) -> str:
    if seconds is None:
        return "-"
    minutes, secs = divmod(int(round(seconds)), 60)
    return f"{minutes}m{secs:02d}s" if minutes else f"{secs}s"


def ratio(good: int, bad: int) -> str:
    return f"{good}/{good + bad}" if good + bad else "-"


def render(summary: list[dict]) -> str:
    if not summary:
        return "No dispatches recorded yet. dispatch.py writes one line per worker it starts."
    head = ("model", "runs", "impl ok", "audited ok", "as auditor", "as reviewer", "median", "problems")
    lines = [head]
    for m in summary:
        problems = ", ".join(f"{k} {v}" for k, v in sorted(m["problems"].items())) or "-"
        lines.append((
            m["model"], str(m["runs"]),
            ratio(m["implement"]["passed"], m["implement"]["failed"]),
            ratio(m["work_audited"]["passed"], m["work_audited"]["failed"]),
            f"{m['audit']['passed']} pass / {m['audit']['failed']} fail" if m["audit"]["runs"] else "-",
            f"{m['review']['ok']} ok / {m['review']['needs_work']} work" if m["review"]["runs"] else "-",
            fmt_duration(m["median_s"]), problems,
        ))
    widths = [max(len(row[i]) for row in lines) for i in range(len(head))]
    text = "\n".join("  ".join(cell.ljust(widths[i]) for i, cell in enumerate(row)).rstrip() for row in lines)
    usage = [m for m in summary if m["usage"]]
    if usage:
        text += "\n\nUsage reported by Orca:\n" + "\n".join(
            f"  {m['model']}: " + ", ".join(f"{k} {v:g}" for k, v in sorted(m["usage"].items())) for m in usage)
    text += ("\n\nimpl ok: implement runs that passed the gate and VERIFY_CMD. audited ok: audits of this model's work that passed."
             "\nmedian: runs that ended with a verdict. problems: runs that ended without one (auth and quota moved to another provider).")
    return text


def main() -> None:
    parser = argparse.ArgumentParser(description="Summarize dispatches per model")
    parser.add_argument("--role", choices=["implement", "audit", "review"], help="only this role")
    parser.add_argument("--ticket", help="only this ticket (<session>_<ticket>)")
    parser.add_argument("--since", help="only runs started on or after this date (YYYY-MM-DD)")
    parser.add_argument("--json", action="store_true", help="print the summary as JSON")
    parser.add_argument("--rows", action="store_true", help="print the raw ledger lines instead")
    args = parser.parse_args()
    rows = read()
    if args.ticket:
        rows = [r for r in rows if r.get("ticket") == args.ticket]
    if args.since:
        rows = [r for r in rows if str(r.get("started", "")) >= args.since]
    role_rows = [r for r in rows if r.get("role") == args.role] if args.role else rows
    if args.rows:
        for row in role_rows:
            print(json.dumps(row, ensure_ascii=False))
        return
    summary = summarize(role_rows)
    if args.role == "implement":
        full_by_model = {m["model"]: m["work_audited"] for m in summarize(rows)}
        for m in summary:
            if m["model"] in full_by_model:
                m["work_audited"] = full_by_model[m["model"]]
    print(json.dumps(summary, indent=2) if args.json else render(summary))


if __name__ == "__main__":
    main()
