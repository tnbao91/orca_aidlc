"""Status board: which tickets are running, need you, wait on the Lead, are pending or done.

Reads docs/BOARD.json in this worktree, every ticket state file and undecided worker proposal in $(git common dir)/aidlc-state/ and the
dispatch lock of every worktree. Writes one self-contained HTML page (no scripts, no network) and/or prints
a text summary. Read-only: it never changes a ticket.

  python3 .agents/scripts/board.py                 # write the page and print its path
  python3 .agents/scripts/board.py --open          # also open it in your browser
  python3 .agents/scripts/board.py --watch 10      # rewrite it every 10 s; the page reloads itself
  python3 .agents/scripts/board.py --text          # print the board in the terminal
"""
import argparse
import datetime
import html
import json
import os
import re
import subprocess
import sys
import time
import webbrowser
from pathlib import Path

sys.dont_write_bytecode = True
from aidlc_state import MAX_FAILURES, load_state
import proposals

COLUMNS = (
    ("running", "Running"),
    ("needs_you", "Needs you"),
    ("lead", "Waiting on the Lead"),
    ("pending", "Pending"),
    ("done", "Done"),
)
SESSION_TICKET = re.compile(r"^(s_[A-Za-z0-9]+)_(.+)$")
NEXT_STEP = {
    "created": "dispatch was started but no worker ran; re-run implement",
    "start": "a worker was started but dispatch is not running; check the dispatch output, then re-run",
    "failure": "re-run implement (it escalates)",
    "audit_passed": "close the ticket",
    "reset": "re-run implement",
    "spec_refreshed": "re-run implement",
}


def git(*args: str, cwd: Path | None = None) -> str:
    return subprocess.check_output(["git", *args], text=True, cwd=cwd).strip()


def pid_alive(pid: int) -> bool:
    if pid <= 0:
        return False
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    return True


def split_ticket(name: str) -> tuple[str, str]:
    m = SESSION_TICKET.match(name)
    return (m.group(1), m.group(2)) if m else ("", name)


def read_locks(common: Path) -> dict[str, dict]:
    locks = {}
    worktrees = {}
    for block in git("worktree", "list", "--porcelain").split("\n\n"):
        lines = dict(line.split(" ", 1) for line in block.splitlines() if " " in line)
        if "worktree" in lines:
            wt = Path(lines["worktree"])
            try:
                worktrees[Path(git("rev-parse", "--absolute-git-dir", cwd=wt)).resolve()] = wt
            except (subprocess.CalledProcessError, OSError):
                continue
    for lock in [common / "aidlc-dispatch.lock", *sorted((common / "worktrees").glob("*/aidlc-dispatch.lock"))]:
        try:
            info = json.loads(lock.read_text("utf-8"))
            if not isinstance(info, dict):
                continue
            pid = int(info.get("pid", 0) or 0)
            since = float(info.get("started", 0) or 0)
        except (OSError, ValueError, TypeError):
            continue
        stem = Path(str(info.get("handoff", ""))).stem.replace("handoff_", "", 1)
        if not stem:
            continue
        locks[stem] = {
            "role": str(info.get("role", "")),
            "alive": pid_alive(pid),
            "since": since,
            "worktree": str(worktrees.get(lock.parent.resolve(), lock.parent)),
        }
    return locks


def read_states(common: Path) -> dict[str, dict]:
    states = {}
    folder = common / "aidlc-state"
    for path in sorted(folder.glob("*.json")) if folder.exists() else []:
        if path.name == "usage.json":
            continue
        try:
            states[path.stem] = {"state": load_state(Path(f"handoff_{path.stem}.md")), "error": ""}
        except (ValueError, OSError, KeyError) as err:
            states[path.stem] = {"state": None, "error": str(err) or type(err).__name__}
    return states


def read_board(path: Path) -> tuple[list[dict], str]:
    if not path.exists():
        return [], f"{path} not found"
    try:
        data = json.loads(path.read_text("utf-8"))
    except ValueError as err:
        return [], f"{path} is not valid JSON: {err}"
    tickets = data.get("tickets", []) if isinstance(data, dict) else []
    return [t for t in tickets if isinstance(t, dict)], ""


def ago(seconds: float) -> str:
    if seconds < 90:
        return f"{int(seconds)} s"
    if seconds < 5400:
        return f"{int(seconds // 60)} min"
    return f"{seconds / 3600:.1f} h"


def classify(entry: dict, now: float) -> tuple[str, str]:
    board_status = str(entry.get("board_status", "")).upper()
    lock = entry.get("lock")
    state = entry.get("state")
    if entry.get("state_error"):
        return "needs_you", f"state file refused: {entry['state_error']}"
    if lock and lock["alive"]:
        return "running", f"{lock['role']} for {ago(now - lock['since'])} in {lock['worktree']}"
    if entry.get("proposals"):
        return "needs_you", (f"{entry['proposals']} worker proposal(s) wait for your decision; the Lead shows them, "
                             "then records each answer with proposals.py --decide")
    if board_status == "DONE":
        return "done", ""
    if state and state.get("trust_assignment") is not None:
        status = state.get("status")
        if status == "BLOCKED":
            if state.get("tier_one_attempt"):
                return "needs_you", "BLOCKED: the approved Tier 1 launch was already consumed. Review the retained results."
            return "needs_you", ("BLOCKED after both assignments: review the four reports. "
                                 "User intervention is required to approve one Tier 1 launch.")
        if status == "ASSIGNMENT_PAUSED":
            return "lead", "first assignment paused: read both reports before choosing a second assignment"
        if status == "VERIFIED" and board_status not in {"BLOCKED", "PENDING_USER_REVIEW"}:
            return "lead", "verified: check the required approvals and integrate"
    if board_status == "BLOCKED" or (state and state.get("status") == "BLOCKED"):
        return "needs_you", f"BLOCKED after {state.get('failures', MAX_FAILURES) if state else MAX_FAILURES} failed attempts: decide, then the Lead runs --reset"
    if board_status == "PENDING_USER_REVIEW":
        return "needs_you", "visual review: look at the evidence and approve"
    if state:
        history = state.get("history") or [{}]
        last = history[-1].get("event", "")
        note = NEXT_STEP.get(last, f"last event: {last}")
        if lock and not lock["alive"]:
            note = f"stale dispatch lock ({lock['role']}); {note}"
        return "lead", note
    return "pending", ""


def collect(root: Path) -> dict:
    common = Path(git("rev-parse", "--git-common-dir", cwd=root))
    common = (root / common).resolve() if not common.is_absolute() else common.resolve()
    tickets, board_error = read_board(root / "docs" / "BOARD.json")
    states = read_states(common)
    locks = read_locks(common)
    waiting: dict[str, int] = {}
    for row in proposals.undecided():
        name = str(row.get("ticket", ""))
        waiting[name] = waiting.get(name, 0) + 1
    now = time.time()
    entries: dict[str, dict] = {}
    for t in tickets:
        tid = str(t.get("id") or t.get("ticket_id") or t.get("ticket") or "?")
        entries[tid] = {"id": tid, "title": str(t.get("title") or t.get("name") or t.get("summary") or ""),
                        "board_status": str(t.get("status", "PENDING")), "complexity": str(t.get("complexity", "")),
                        "risk": str(t.get("risk", "")), "depends_on": [str(d) for d in t.get("depends_on", []) or []]}
    for name in sorted(set(states) | set(locks) | set(waiting)):
        session, tid = split_ticket(name)
        key = tid
        if key in entries and entries[key].get("session") and entries[key]["session"] != session:
            key = f"{session}:{tid}"
        e = entries.setdefault(key, {"id": tid, "title": "", "board_status": "", "complexity": "", "risk": "", "depends_on": []})
        e["session"] = session
        if name in states:
            e["state"] = states[name]["state"]
            e["state_error"] = states[name]["error"]
        if name in locks:
            e["lock"] = locks[name]
        e["proposals"] = e.get("proposals", 0) + waiting.get(name, 0)
    done = {tid for tid, e in entries.items() if e["board_status"].upper() == "DONE"}
    columns: dict[str, list[dict]] = {key: [] for key, _ in COLUMNS}
    for e in entries.values():
        column, note = classify(e, now)
        state = e.get("state") or {}
        waiting = [d for d in e["depends_on"] if d not in done]
        if column == "pending":
            note = f"waits on {', '.join(waiting)}" if waiting else "ready to dispatch"
        columns[column].append({
            "id": e["id"], "title": e["title"], "note": note, "session": e.get("session", ""),
            "board_status": e["board_status"], "complexity": e["complexity"], "risk": e["risk"],
            "failures": state.get("failures"), "last_provider": state.get("last_impl_provider", ""),
        })
    for items in columns.values():
        items.sort(key=lambda i: i["id"])
    return {"generated": datetime.datetime.now().astimezone().isoformat(timespec="seconds"),
            "repo": str(root), "board_error": board_error, "columns": columns}


def render_html(data: dict, refresh: int) -> str:
    e = html.escape
    meta = f'<meta http-equiv="refresh" content="{refresh}">' if refresh else ""
    cols = []
    for key, label in COLUMNS:
        cards = []
        for i in data["columns"][key]:
            facts = [f for f in (i["board_status"], i["complexity"] and f"complexity {i['complexity']}", i["risk"] and f"risk {i['risk']}",
                                 i["failures"] is not None and f"failures {i['failures']}/{MAX_FAILURES}",
                                 i["last_provider"] and f"last implementer {i['last_provider']}", i["session"] and f"session {i['session']}") if f]
            cards.append(
                f'<div class="card"><div class="id">{e(i["id"])}</div>'
                + (f'<div class="title">{e(i["title"])}</div>' if i["title"] else "")
                + (f'<div class="note">{e(i["note"])}</div>' if i["note"] else "")
                + (f'<div class="facts">{e(" · ".join(facts))}</div>' if facts else "")
                + "</div>"
            )
        body = "".join(cards) or '<div class="empty">None</div>'
        cols.append(f'<section class="col {key}"><h2>{e(label)} <span>{len(data["columns"][key])}</span></h2>{body}</section>')
    warn = f'<p class="warn">{e(data["board_error"])}</p>' if data["board_error"] else ""
    return f"""<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">{meta}
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>AI-DLC board</title>
<style>
:root {{ color-scheme: light dark; --bg:#f6f6f4; --card:#fff; --text:#1d1d1b; --muted:#6b6b66; --line:#deded9;
  --running:#2f6fdb; --needs_you:#c2410c; --lead:#8a6d00; --pending:#6b6b66; --done:#2e7d4f; }}
@media (prefers-color-scheme: dark) {{ :root {{ --bg:#17171a; --card:#222226; --text:#ececea; --muted:#a0a09a; --line:#34343a; }} }}
body {{ margin:0; padding:20px; background:var(--bg); color:var(--text); font:14px/1.45 system-ui, sans-serif; }}
header {{ display:flex; justify-content:space-between; flex-wrap:wrap; gap:8px; margin-bottom:16px; color:var(--muted); }}
header h1 {{ margin:0; font-size:18px; color:var(--text); }}
.cols {{ display:grid; grid-template-columns:repeat(auto-fit, minmax(220px, 1fr)); gap:12px; }}
.col h2 {{ font-size:13px; text-transform:uppercase; letter-spacing:.04em; margin:0 0 8px; padding-bottom:6px; border-bottom:2px solid var(--line); }}
.col h2 span {{ color:var(--muted); font-weight:normal; }}
{"".join(f".{k} h2 {{ border-color:var(--{k}); }} .{k} .card {{ border-left:3px solid var(--{k}); }}" for k, _ in COLUMNS)}
.card {{ background:var(--card); border:1px solid var(--line); border-radius:6px; padding:8px 10px; margin-bottom:8px; }}
.id {{ font-weight:600; }} .title {{ margin-top:2px; }} .note {{ margin-top:4px; }}
.facts, .empty {{ margin-top:4px; color:var(--muted); font-size:12px; }}
.warn {{ color:var(--needs_you); }}
</style></head><body>
<header><h1>AI-DLC board</h1><div>{e(data["repo"])} · updated {e(data["generated"])}{" · reloads every " + str(refresh) + " s" if refresh else ""}</div></header>
{warn}<div class="cols">{"".join(cols)}</div>
</body></html>
"""


def render_text(data: dict) -> str:
    out = [f"AI-DLC board ({data['generated']})"]
    if data["board_error"]:
        out.append(f"  note: {data['board_error']}")
    for key, label in COLUMNS:
        items = data["columns"][key]
        out.append(f"\n{label} ({len(items)})")
        for i in items:
            line = f"  {i['id']}"
            if i["title"]:
                line += f"  {i['title']}"
            if i["note"]:
                line += f"  - {i['note']}"
            out.append(line)
    return "\n".join(out)


def main() -> None:
    parser = argparse.ArgumentParser(description="Show where every ticket stands")
    parser.add_argument("--out", type=Path, default=None, help="HTML file to write (default: $(git common dir)/aidlc-board.html)")
    parser.add_argument("--text", action="store_true", help="Print the board instead of writing the page")
    parser.add_argument("--json", action="store_true", help="Print the board as JSON")
    parser.add_argument("--open", action="store_true", help="Open the page in your browser")
    parser.add_argument("--watch", type=int, default=0, metavar="SECONDS", help="Rewrite the page every SECONDS until Ctrl-C")
    args = parser.parse_args()

    root = Path(git("rev-parse", "--show-toplevel")).resolve()
    os.chdir(root)
    if args.text or args.json:
        data = collect(root)
        print(json.dumps(data, indent=2) if args.json else render_text(data))
        return
    common = Path(git("rev-parse", "--git-common-dir")).resolve()
    out = (args.out or common / "aidlc-board.html").resolve()
    refresh = max(args.watch, 2) if args.watch else 0
    first = True
    try:
        while True:
            data = collect(root)
            tmp = out.with_suffix(".tmp")
            tmp.write_text(render_html(data, refresh), encoding="utf-8")
            os.replace(tmp, out)
            if first:
                print(f"Board written to {out}")
                if args.open:
                    webbrowser.open(out.as_uri())
                first = False
            if not args.watch:
                return
            time.sleep(refresh)
    except KeyboardInterrupt:
        return


if __name__ == "__main__":
    main()
