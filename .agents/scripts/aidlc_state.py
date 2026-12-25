import contextlib
import datetime
import fcntl
import hashlib
import json
import os
import re
import subprocess
from pathlib import Path

MAX_FAILURES = 3
SPEC_KEYS = (
    "COMPLEXITY", "RISK", "VISUAL_REVIEW", "MAX_NET_LINES",
    "IMPLEMENT_AGENT", "IMPLEMENT_EFFORT", "AUDIT_AGENT", "AUDIT_EFFORT", "VERIFY_CMD",
)
PRESET_KEYS = ("PRESET", "RENDER", "NETWORKS", "OPTIONAL", "PLATFORMS", "TESTS", "BUILD", "ASSETS")
ALL_TAG_KEYS = SPEC_KEYS + PRESET_KEYS
REPORT_HEADINGS = re.compile(r"^## (IMPLEMENTATION REPORT|AUDIT VERDICT|GATE FEEDBACK|VERIFY FEEDBACK)\b", re.MULTILINE)


def _word_list(*words: str) -> re.Pattern:
    word = "|".join(words)
    return re.compile(rf"^(?:{word})(?:\s*,\s*(?:{word}))*$", re.IGNORECASE)


PRESET_TAG_VALUES = {
    "PRESET": re.compile(r"^[a-z0-9_-]+$", re.IGNORECASE),
    "RENDER": _word_list("canvas2d", "webgl2d", "3d"),
    "NETWORKS": _word_list("applovin", "unity", "liftoff", "meta", "moloco", "mintegral", "google", "tiktok"),
    "OPTIONAL": _word_list("none", "endcard", "tutorial", "retry", "timer"),
    "PLATFORMS": _word_list("android", "ios"),
    "TESTS": _word_list("editmode", "playmode"),
    "BUILD": _word_list("none", "android", "ios"),
    "ASSETS": _word_list("none", "resources", "addressables"),
}
DISPATCHER_KEYS = ("BASE_SHA", "LAST_IMPL_PROVIDER", "ATTEMPT", "FAILURES", "TIER", "STATUS")
TAG_LINE = re.compile(rf"^\s*({'|'.join(SPEC_KEYS + DISPATCHER_KEYS)})\s*:", re.MULTILINE | re.IGNORECASE)
PRESET_TAG_LINE = re.compile(rf"^\s*({'|'.join(PRESET_KEYS)})\s*:\s*(.*?)\s*$", re.MULTILINE | re.IGNORECASE)

def ticket_id(handoff_path: Path) -> str:
    return Path(handoff_path).stem.replace("handoff_", "", 1)

def state_dir() -> Path:
    common = subprocess.check_output(["git", "rev-parse", "--git-common-dir"], text=True).strip()
    return Path(common).resolve() / "aidlc-state"

def state_path(handoff_path: Path) -> Path:
    return state_dir() / f"{ticket_id(handoff_path)}.json"

class StateTamper(ValueError):
    """The state file is not valid JSON or belongs to another ticket."""


def read_state_file(path: Path) -> dict:
    try:
        state = json.loads(path.read_text("utf-8"))
    except ValueError as err:
        raise StateTamper(f"{path.name} is not valid JSON ({err}); something other than dispatch wrote it.") from None
    if not isinstance(state, dict) or state.get("ticket") != path.stem:
        raise StateTamper(f"{path.name} does not belong to ticket {path.stem}; it was copied from another ticket or rewritten.")
    return state

def load_state(handoff_path: Path) -> dict | None:
    path = state_path(handoff_path)
    if not path.exists():
        return None
    return read_state_file(path)

def save_state(handoff_path: Path, state: dict) -> None:
    path = state_path(handoff_path)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(state, indent=2) + "\n", encoding="utf-8")
    os.replace(tmp, path)

def remove_state(handoff_path: Path) -> bool:
    path = state_path(handoff_path)
    existed = path.exists()
    path.unlink(missing_ok=True)
    return existed

def state_digest(handoff_path: Path) -> str:
    """SHA-256 of this ticket's state file, or "" when it does not exist. Dispatch keeps it in memory while a worker runs."""
    path = state_path(handoff_path)
    return hashlib.sha256(path.read_bytes()).hexdigest() if path.exists() else ""

def parse_spec_tag(spec: str, key: str, default: str = "") -> str:
    match = re.search(rf"^\s*{key}:\s*([A-Za-z0-9_-]+)", spec, re.IGNORECASE | re.MULTILINE)
    return match.group(1) if match else default

def spec_tags(text: str) -> dict[str, str]:
    tags = {}
    for key in ALL_TAG_KEYS:
        values = re.findall(rf"^\s*{key}:\s*(.+?)\s*$", text, re.IGNORECASE | re.MULTILINE)
        tags[key] = "\n".join(values) if key == "VERIFY_CMD" else (values[0] if values else "")
    return tags


def has_worker_output(text: str) -> bool:
    return bool(REPORT_HEADINGS.search(text))


FEEDBACK_SECTION = re.compile(
    r"^## (?:GATE|VERIFY) FEEDBACK\b.*?(?=^## |\Z)",
    re.MULTILINE | re.DOTALL,
)


def handoff_tamper(live_text: str, frozen_spec: str, frozen_tags: dict | None = None) -> list[str]:
    if not live_text.startswith(frozen_spec):
        return ["[HANDOFF TAMPER] The spec part of the handoff changed after dispatch froze it."]
    appended = live_text[len(frozen_spec):]
    errors = []
    if appended.strip() and not appended.lstrip().startswith("## "):
        errors.append("[HANDOFF TAMPER] Text was added to the frozen spec section instead of a new ## section; dispatch ignores it.")
    # Dispatch appends raw gate/verify output inside ## GATE FEEDBACK / ## VERIFY FEEDBACK;
    # test/linter output lines like "Status: 500" or "Failures: 2" are not handoff tamper.
    worker_appended = FEEDBACK_SECTION.sub("", appended)
    keys = {m.group(1).upper() for m in TAG_LINE.finditer(worker_appended)}
    keys |= {m.group(1).upper() for m in PRESET_TAG_LINE.finditer(worker_appended) if PRESET_TAG_VALUES[m.group(1).upper()].match(m.group(2))}
    keys = sorted(keys)
    errors += [f"[HANDOFF TAMPER] '{k}:' written into the handoff after the spec was frozen; dispatch ignores it." for k in keys]
    if frozen_tags is not None and spec_tags(frozen_spec) != frozen_tags:
        errors.append("[HANDOFF TAMPER] The frozen spec in the state file no longer matches the tags dispatch saved with it.")
    return errors

@contextlib.contextmanager
def usage_ledger(write: bool = True):
    directory = state_dir()
    directory.mkdir(parents=True, exist_ok=True)
    path = directory / "usage.json"
    with open(directory / "usage.lock", "a+") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        data = None
        if path.exists():
            try:
                loaded = json.loads(path.read_text("utf-8"))
                if isinstance(loaded, dict) and isinstance(loaded.get("providers"), dict):
                    data = loaded
            except (OSError, ValueError):
                pass
        if data is None:
            data = {"providers": {}}
        yield data
        if write:
            tmp = path.with_suffix(".tmp")
            tmp.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
            os.replace(tmp, path)

def utc_now() -> datetime.datetime:
    return datetime.datetime.now(datetime.timezone.utc)

def read_usage() -> dict:
    with usage_ledger(write=False) as data:
        return data["providers"]

def record_dispatch(provider: str) -> None:
    with usage_ledger() as data:
        entry = data["providers"].setdefault(provider, {})
        entry["dispatches"] = entry.get("dispatches", 0) + 1
        entry["last_used"] = utc_now().isoformat(timespec="seconds")

def mark_quota(provider: str, cooldown_minutes: float) -> None:
    with usage_ledger() as data:
        entry = data["providers"].setdefault(provider, {})
        entry["quota_until"] = (utc_now() + datetime.timedelta(minutes=cooldown_minutes)).isoformat(timespec="seconds")

def mark_auth(provider: str, cooldown_minutes: float, detail: str) -> None:
    """A credential failure: skipped like a quota cooldown, but with its own reason so the user knows to fix the key."""
    with usage_ledger() as data:
        entry = data["providers"].setdefault(provider, {})
        entry["auth_until"] = (utc_now() + datetime.timedelta(minutes=cooldown_minutes)).isoformat(timespec="seconds")
        entry["auth_error"] = detail
        entry["auth_at"] = utc_now().isoformat(timespec="seconds")

def clear_cooldown(provider: str) -> bool:
    """Forget a provider's quota and auth cooldown, after the user renewed a key or a limit reset."""
    with usage_ledger() as data:
        entry = data["providers"].get(provider, {})
        found = any(k in entry for k in ("quota_until", "auth_until", "auth_error", "auth_at"))
        for key in ("quota_until", "auth_until", "auth_error", "auth_at"):
            entry.pop(key, None)
        return found
