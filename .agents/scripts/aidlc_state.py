import hashlib
import json
import os
import re
import subprocess
from pathlib import Path

MAX_FAILURES = 3
SPEC_KEYS = (
    "DOMAIN", "COMPLEXITY", "RISK", "VISUAL_REVIEW", "MAX_NET_LINES",
    "IMPLEMENT_AGENT", "IMPLEMENT_EFFORT", "AUDIT_AGENT", "AUDIT_EFFORT",
)
DISPATCHER_KEYS = ("BASE_SHA", "LAST_IMPL_PROVIDER", "ATTEMPT", "FAILURES", "TIER", "STATUS")
TAG_LINE = re.compile(rf"^\s*({'|'.join(SPEC_KEYS + DISPATCHER_KEYS)})\s*:", re.MULTILINE | re.IGNORECASE)

def ticket_id(handoff_path: Path) -> str:
    return Path(handoff_path).stem.replace("handoff_", "", 1)

def state_dir() -> Path:
    common = subprocess.check_output(["git", "rev-parse", "--git-common-dir"], text=True).strip()
    return Path(common).resolve() / "aidlc-state"

def state_path(handoff_path: Path) -> Path:
    return state_dir() / f"{ticket_id(handoff_path)}.json"

def load_state(handoff_path: Path) -> dict | None:
    path = state_path(handoff_path)
    if not path.exists():
        return None
    return json.loads(path.read_text("utf-8"))

def save_state(handoff_path: Path, state: dict) -> None:
    path = state_path(handoff_path)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(state, indent=2) + "\n", encoding="utf-8")
    os.replace(tmp, path)

def state_digest(handoff_path: Path) -> str:
    path = state_path(handoff_path)
    return hashlib.sha256(path.read_bytes()).hexdigest() if path.exists() else ""

def parse_spec_tag(spec: str, key: str, default: str = "") -> str:
    match = re.search(rf"^\s*{key}:\s*([A-Za-z0-9_-]+)", spec, re.IGNORECASE | re.MULTILINE)
    return match.group(1) if match else default

def handoff_tamper(live_text: str, frozen_spec: str) -> list[str]:
    if not live_text.startswith(frozen_spec):
        return ["[HANDOFF TAMPER] The spec part of the handoff changed after dispatch froze it."]
    appended = live_text[len(frozen_spec):]
    errors = []
    if appended.strip() and not appended.lstrip().startswith("## "):
        errors.append("[HANDOFF TAMPER] Text was added to the frozen spec section instead of a new ## section; dispatch ignores it.")
    keys = sorted({m.group(1).upper() for m in TAG_LINE.finditer(appended)})
    errors += [f"[HANDOFF TAMPER] '{k}:' written into the handoff after the spec was frozen; dispatch ignores it." for k in keys]
    return errors
