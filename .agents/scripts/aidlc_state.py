import contextlib
import datetime
import fcntl
import hashlib
import hmac
import json
import os
import re
import secrets
import subprocess
import sys
from pathlib import Path

MAX_FAILURES = 3
SPEC_KEYS = (
    "COMPLEXITY", "RISK", "VISUAL_REVIEW", "MAX_NET_LINES",
    "IMPLEMENT_AGENT", "IMPLEMENT_EFFORT", "AUDIT_AGENT", "AUDIT_EFFORT", "VERIFY_CMD",
)
PRESET_KEYS = ("PRESET", "RENDER", "NETWORKS", "OPTIONAL", "PLATFORMS", "TESTS", "BUILD", "ASSETS", "RIVE_TICKET", "RIVE_SCENE", "RENDERER", "VIEWPORTS")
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
    "RIVE_TICKET": _word_list("scene", "app"),
    "RIVE_SCENE": re.compile(r"^[A-Za-z0-9_-]+$"),
    "RENDERER": _word_list("canvas-lite", "canvas", "webgl2"),
    "VIEWPORTS": re.compile(r"^\d{2,4}x\d{2,4}(?:\s*,\s*\d{2,4}x\d{2,4})*$", re.IGNORECASE),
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

KEY_ENV = "AIDLC_STATE_KEY_FILE"
SIG_DOMAIN = b"aidlc-state-v1\0"


class StateTamper(ValueError):
    """The state file is unsigned, its signature is wrong, or the key to check it is missing."""


def key_path() -> Path:
    return Path(os.environ.get(KEY_ENV) or Path.home() / ".config" / "aidlc" / "state.key").expanduser()

def read_key() -> bytes | None:
    path = key_path()
    try:
        text = path.read_text("utf-8").strip()
    except FileNotFoundError:
        return None
    try:
        key = bytes.fromhex(text)
    except ValueError:
        raise StateTamper(f"The state key {path} is not hex.") from None
    if len(key) < 32:
        raise StateTamper(f"The state key {path} is shorter than 32 bytes.")
    return key

def ensure_key() -> bytes:
    key = read_key()
    if key is not None:
        return key
    path = key_path()
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    try:
        fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    except FileExistsError:
        return read_key() or b""
    with os.fdopen(fd, "w", encoding="utf-8") as fh:
        fh.write(secrets.token_hex(32) + "\n")
    print(f"[Dispatch] Created the state signing key {path} (mode 600). Keep it outside every repository.", file=sys.stderr)
    return read_key() or b""

def sig_path(path: Path) -> Path:
    return path.with_name(path.name + ".sig")

def sign_bytes(key: bytes, ticket: str, data: bytes) -> str:
    return hmac.new(key, SIG_DOMAIN + ticket.encode("utf-8") + b"\0" + data, hashlib.sha256).hexdigest()

def verify_state_file(path: Path) -> None:
    key = read_key()
    if key is None:
        raise StateTamper(f"No state key at {key_path()}, so {path.name} cannot be checked. Only dispatch creates the key.")
    sig = sig_path(path)
    if not sig.exists():
        raise StateTamper(f"{path.name} has no signature file ({sig.name}).")
    expected = sign_bytes(key, path.stem, path.read_bytes())
    if not hmac.compare_digest(expected, sig.read_text("utf-8").strip()):
        raise StateTamper(f"{path.name} does not match its signature; something other than dispatch changed it.")

def load_state(handoff_path: Path) -> dict | None:
    path = state_path(handoff_path)
    if not path.exists():
        return None
    verify_state_file(path)
    return json.loads(path.read_text("utf-8"))

def save_state(handoff_path: Path, state: dict) -> None:
    path = state_path(handoff_path)
    path.parent.mkdir(parents=True, exist_ok=True)
    data = (json.dumps(state, indent=2) + "\n").encode("utf-8")
    sig = sign_bytes(ensure_key(), path.stem, data)
    tmp = path.with_suffix(".tmp")
    tmp_sig = path.with_suffix(".sig.tmp")
    tmp.write_bytes(data)
    tmp_sig.write_text(sig + "\n", encoding="utf-8")
    os.replace(tmp, path)
    os.replace(tmp_sig, sig_path(path))

def remove_state(handoff_path: Path) -> bool:
    path = state_path(handoff_path)
    existed = path.exists()
    path.unlink(missing_ok=True)
    sig_path(path).unlink(missing_ok=True)
    return existed

def state_digest(handoff_path: Path) -> str:
    path = state_path(handoff_path)
    if not path.exists():
        return ""
    sig = sig_path(path)
    return hashlib.sha256(path.read_bytes() + b"\0" + (sig.read_bytes() if sig.exists() else b"")).hexdigest()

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


def handoff_tamper(live_text: str, frozen_spec: str, frozen_tags: dict | None = None) -> list[str]:
    if not live_text.startswith(frozen_spec):
        return ["[HANDOFF TAMPER] The spec part of the handoff changed after dispatch froze it."]
    appended = live_text[len(frozen_spec):]
    errors = []
    if appended.strip() and not appended.lstrip().startswith("## "):
        errors.append("[HANDOFF TAMPER] Text was added to the frozen spec section instead of a new ## section; dispatch ignores it.")
    keys = {m.group(1).upper() for m in TAG_LINE.finditer(appended)}
    keys |= {m.group(1).upper() for m in PRESET_TAG_LINE.finditer(appended) if PRESET_TAG_VALUES[m.group(1).upper()].match(m.group(2))}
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
        data = json.loads(path.read_text("utf-8")) if path.exists() else {"providers": {}}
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
