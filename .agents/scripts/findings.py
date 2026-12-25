import json
import os
import re
from pathlib import Path

from aidlc_state import state_dir, utc_now

LEDGER = "findings.jsonl"
REPEAT_TICKETS = 3
GATE_LINE = re.compile(r"^\s*-\s*\[([A-Z][A-Z0-9 _-]*?)\]\s*(.*)$")
GATE_MESSAGE = re.compile(r"->\s*(.+?)(?:\s+\(split across lines\))?(?:\s+\|.*)?$")
MESSAGE_LABELS = ("GATE VIOLATION", "PRESET ")
AUDIT_FIX = re.compile(r"^\s*(\d+)[.)]\s*(?:\[([A-Za-z0-9][A-Za-z0-9 _-]{0,40})\])?\s*(.*)$")


def ledger_path() -> Path:
    return state_dir() / LEDGER


def clip(text: str, size: int = 160) -> str:
    text = " ".join(text.split())
    return text if len(text) <= size else text[: size - 1] + "…"


def kebab(text: str) -> str:
    return re.sub(r"[^a-z0-9]+", "-", text.lower()).strip("-")


def gate_findings(gate_err: str) -> list[tuple[str, str]]:
    found = []
    for line in gate_err.splitlines():
        if "No source code changes detected." in line:
            found.append(("gate:no-changes", ""))
            continue
        m = GATE_LINE.match(line)
        if not m:
            continue
        label, rest = m.group(1).strip(), m.group(2)
        if label.startswith(MESSAGE_LABELS):
            msg = GATE_MESSAGE.search(rest)
            kind = f"gate:{kebab(label)}:{kebab(msg.group(1))[:60]}" if msg else f"gate:{kebab(label)}"
        else:
            kind = f"gate:{kebab(label)}"
        found.append((kind, clip(rest)))
    return found


def audit_findings(verdict: str) -> list[tuple[str, str]]:
    found = []
    for line in verdict.splitlines()[1:]:
        if line.startswith(("## ", "### ")):
            break
        m = AUDIT_FIX.match(line)
        if m:
            tag = kebab(m.group(2) or "") or "untagged"
            found.append((f"audit:{tag}", clip(m.group(3))))
    return found or [("audit:untagged", "")]


def verify_findings(verify_err: str) -> list[tuple[str, str]]:
    first = verify_err.splitlines()[0] if verify_err else ""
    command = first[2:] if first.startswith("$ ") else first
    tool = Path(command.split()[0]).name if command.split() else "unknown"
    return [(f"verify:{kebab(tool)}", clip(command))]


def record(ticket: str, source: str, attempt: int, items: list[tuple[str, str]]) -> list[tuple[str, int]]:
    """Append findings to the ledger; return the kinds from this batch that have now failed in REPEAT_TICKETS or more tickets."""
    path = ledger_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    at = utc_now().isoformat(timespec="seconds")
    seen = set()
    with path.open("a", encoding="utf-8") as fh:
        for kind, example in items:
            if (kind, example) in seen:
                continue
            seen.add((kind, example))
            fh.write(json.dumps({"ticket": ticket, "source": source, "attempt": attempt, "kind": kind, "example": example, "at": at}) + "\n")
        fh.flush()
        os.fsync(fh.fileno())
    tickets = tickets_by_kind(read_ledger())
    return sorted((k, len(tickets[k])) for k in {k for k, _ in items} if len(tickets.get(k, ())) >= REPEAT_TICKETS)


def read_ledger(path: Path | None = None) -> list[dict]:
    path = path or ledger_path()
    if not path.exists():
        return []
    rows = []
    for line in path.read_text("utf-8").splitlines():
        try:
            row = json.loads(line)
        except ValueError:
            continue
        if isinstance(row, dict) and isinstance(row.get("kind"), str) and isinstance(row.get("ticket"), str):
            rows.append(row)
    return rows


def tickets_by_kind(rows: list[dict]) -> dict[str, set[str]]:
    out: dict[str, set[str]] = {}
    for row in rows:
        out.setdefault(row["kind"], set()).add(row["ticket"])
    return out
