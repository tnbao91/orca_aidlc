"""Record every `orca` CLI call a dispatch run makes, for replay tests and to learn Orca's real JSON shapes.

One file per dispatch run, never committed:

    $(git rev-parse --git-common-dir)/aidlc-state/runs/<session>_<ticket>/<UTC time>_<role>_<pid>.jsonl

Each line is one JSON event:

    {"type": "run", ...}       ticket, role, handoff, base_sha, started
    {"type": "call", ...}      seq, t (seconds since start), argv, exit, stdout, stderr, ms
                               (stdout equal to the previous call of the same command is stored as same_stdout_as: <seq>)
    {"type": "derived", ...}   of: <seq>, what dispatch read out of that call (dispatch id, stop reason, ...)
    {"type": "worker_end", ...} role, agent, dispatch, outcome, text the worker appended to its report file,
                               and for implement runs the files it changed (so a replay can redo them)
    {"type": "end", ...}       exit code

Secrets are cut before anything is written (see redact()). Recording is on unless routing.json sets
"record_runs": false or dispatch gets --no-record; "record_keep_runs" (default 50) keeps the newest runs.
Everything here is best effort: a recording that cannot be written never stops a dispatch.
"""
import datetime
import hashlib
import json
import os
import re
import subprocess
import sys
import time
from pathlib import Path

from aidlc_state import state_dir

RUNS_DIR = "runs"
MAX_STDOUT = 1_000_000
MAX_FILES_BYTES = 512_000
DEFAULT_KEEP = 50

# Values that look like credentials. Replacements never add quotes or backslashes, so JSON stays valid.
SECRET_PATTERNS = (
    re.compile(r"\bsk-[A-Za-z0-9_\-]{16,}"),
    re.compile(r"\b(?:AKIA|ASIA)[0-9A-Z]{16}\b"),
    re.compile(r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----"),
    re.compile(r"\bAIza[0-9A-Za-z_\-]{20,}"),
    re.compile(r"\b(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{20,}"),
    re.compile(r"\bxox[abprs]-[A-Za-z0-9\-]{10,}"),
    re.compile(r"\bya29\.[A-Za-z0-9_\-.]{20,}"),
    re.compile(r"\beyJ[A-Za-z0-9_\-]{8,}\.eyJ[A-Za-z0-9_\-]{8,}\.[A-Za-z0-9_\-]*"),
    re.compile(r"(?i)(?<=\bbearer )[A-Za-z0-9_\-.=+/]{12,}"),
    re.compile(r"(?i)(?<=\bbasic )[A-Za-z0-9+/=]{12,}"),
    re.compile(r"(?i)(?<=://)[^\s/@:]+:[^\s/@]+(?=@)"),
)
SECRET_KEYS = r"(?:api[_-]?key|apikey|x-api-key|access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|token|secret|client[_-]?secret|password|passwd|authorization|session[_-]?key|cookie)"
# "apiKey": "value"  (keeps the key and the quotes)
JSON_SECRET = re.compile(rf'(?i)("(?:[A-Za-z0-9_-]*[_-])?{SECRET_KEYS}(?:[_-][A-Za-z0-9_-]*)?"\s*:\s*")((?:[^"\\]|\\.)*)(")')
# API_KEY=value, API_KEY="value", api_key: 'value'
TEXT_SECRET = re.compile(
    rf"""(?i)(\b[A-Za-z_]*{SECRET_KEYS}[A-Za-z_]*\s*[=:]\s*)(?:"([^"\\]{{4,}})"|'([^'\\]{{4,}})'|([^\s"',;}}]{{6,}}))"""
)
# An address: the local part starts after a space, quote, bracket or line start (never after a backslash, so the
# "n" of an escaped "\n@pytest.mark.parametrize" in raw JSON is not taken as one) and the domain has a dot.
EMAIL = re.compile(r"(?<![\\A-Za-z0-9._%+\-])[A-Za-z0-9._%+\-]+@[A-Za-z0-9\-]+(?:\.[A-Za-z0-9\-]+)*\.[A-Za-z]{2,}\b")
SECRET_KEY_NAME = re.compile(rf"(?i)^(?:[A-Za-z0-9_-]*[_-])?{SECRET_KEYS}(?:[_-][A-Za-z0-9_-]*)?$")


HOME = str(Path.home())


def _redact_text_secret(m: re.Match) -> str:
    if m.group(2) is not None:
        return m.group(1) + '"[redacted]"'
    if m.group(3) is not None:
        return m.group(1) + "'[redacted]'"
    return m.group(1) + "[redacted]"


def redact(text: str) -> str:
    if not text:
        return text
    if len(HOME) > 1:
        text = text.replace(HOME, "~")
    for pattern in SECRET_PATTERNS:
        text = pattern.sub("[redacted]", text)
    text = JSON_SECRET.sub(lambda m: m.group(1) + ("[redacted]" if m.group(2) else "") + m.group(3), text)
    text = TEXT_SECRET.sub(_redact_text_secret, text)
    return EMAIL.sub("[email]", text)


def _redact_tree(node, key: str = ""):
    if isinstance(node, str):
        return "[redacted]" if key and node and SECRET_KEY_NAME.match(key) else redact(node)
    if isinstance(node, dict):
        return {k: _redact_tree(v, str(k)) for k, v in node.items()}
    if isinstance(node, list):
        return [_redact_tree(v) for v in node]
    return node


def redact_output(text: str) -> str:
    """redact() for a command's stdout. A JSON reply is redacted value by value and written back as JSON, so the
    recording always parses even when a value holds text that looks like a secret or an address."""
    if not text or not text.lstrip().startswith(("{", "[")):
        return redact(text)
    try:
        data = json.loads(text)
    except ValueError:
        return redact(text)
    return json.dumps(_redact_tree(data), ensure_ascii=False)


def command_key(argv: list[str]) -> str:
    """'orchestration worker-read' for ['orca', 'orchestration', 'worker-read', ...]."""
    words = [a for a in argv[1:] if not a.startswith("-")][:2]
    return " ".join(words)


def runs_dir() -> Path:
    return state_dir() / RUNS_DIR


def _stamp() -> str:
    """UTC time to the microsecond, so file names sort in the order runs started."""
    return datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%dT%H%M%S.%fZ")


class Recorder:
    def __init__(self, path: Path | None):
        self.path = path
        self.seq = 0
        self.start = time.monotonic()
        self.last_stdout: dict[str, tuple[str, int]] = {}
        self.failed = False
        self.last_deduped = False

    @property
    def active(self) -> bool:
        return self.path is not None and not self.failed

    def write(self, event: dict) -> None:
        if not self.active:
            return
        try:
            with self.path.open("a", encoding="utf-8") as fh:
                fh.write(json.dumps(event, ensure_ascii=False) + "\n")
        except OSError as err:
            self.failed = True
            print(f"[Dispatch] WARNING: stopped recording orca calls: {err}", file=sys.stderr)

    def call(self, argv: list[str], res: subprocess.CompletedProcess | None, ms: int, error: str = "") -> int:
        self.seq += 1
        self.last_deduped = False
        if not self.active:
            return self.seq
        event: dict = {"type": "call", "seq": self.seq, "t": round(time.monotonic() - self.start, 3),
                       "argv": [redact(a) for a in argv], "ms": ms}
        if res is None:
            event["error"] = redact(error)
        else:
            stdout = res.stdout if isinstance(res.stdout, str) else ""
            event["exit"] = res.returncode
            key = command_key(argv)
            digest = hashlib.sha256(stdout.encode("utf-8", "replace")).hexdigest()
            prev = self.last_stdout.get(key)
            if prev and prev[0] == digest:
                event["same_stdout_as"] = prev[1]
                self.last_deduped = True
            elif len(stdout) > MAX_STDOUT:
                event["stdout"] = redact(stdout[:4000])
                event["stdout_truncated"] = len(stdout)
                self.last_stdout[key] = (digest, self.seq)
            else:
                event["stdout"] = redact_output(stdout)
                self.last_stdout[key] = (digest, self.seq)
            stderr = res.stderr if isinstance(res.stderr, str) else ""
            if stderr:
                event["stderr"] = redact(stderr[-20000:])
        self.write(event)
        return self.seq

    def derived(self, **values) -> None:
        """What dispatch read out of the last call; a replay test checks the parsers still read the same."""
        if self.seq and not self.last_deduped:
            self.write({"type": "derived", "of": self.seq, **{k: redact(v) if isinstance(v, str) else v for k, v in values.items()}})

    def event(self, kind: str, **values) -> None:
        self.write({"type": kind, "t": round(time.monotonic() - self.start, 3), **values})


_rec = Recorder(None)


def current() -> Recorder:
    return _rec


def start(ticket: str, role: str, keep: int = DEFAULT_KEEP, **header) -> Recorder:
    """Open this run's recording file; returns the recorder (inactive when the file cannot be made)."""
    global _rec
    try:
        directory = runs_dir() / ticket
        directory.mkdir(parents=True, exist_ok=True)
        path = directory / f"{_stamp()}_{role}_{os.getpid()}.jsonl"
    except (OSError, subprocess.CalledProcessError) as err:
        print(f"[Dispatch] WARNING: cannot record orca calls: {err}", file=sys.stderr)
        _rec = Recorder(None)
        return _rec
    _rec = Recorder(path)
    _rec.event("run", version=1, ticket=ticket, role=role, started=_stamp(), **header)
    prune(keep)
    return _rec


def stop(exit_code: int | None) -> None:
    global _rec
    if _rec.active:
        _rec.event("end", exit=exit_code, calls=_rec.seq)
    _rec = Recorder(None)


def prune(keep: int) -> None:
    """Keep the newest `keep` recordings across all tickets; keep <= 0 keeps everything."""
    if keep <= 0:
        return
    try:
        files = sorted(runs_dir().glob("*/*.jsonl"), key=lambda p: p.name)
    except OSError:
        return
    for old in files[:-keep]:
        try:
            old.unlink()
            if not any(old.parent.iterdir()):
                old.parent.rmdir()
        except OSError:
            pass


def run(argv: list[str], timeout: float | None = None) -> subprocess.CompletedProcess:
    """subprocess.run(argv, capture_output=True, text=True), recorded. OSError and TimeoutExpired are re-raised."""
    began = time.monotonic()
    try:
        res = subprocess.run(argv, capture_output=True, text=True, timeout=timeout)
    except (OSError, subprocess.TimeoutExpired) as err:
        _rec.call(argv, None, int((time.monotonic() - began) * 1000), f"{type(err).__name__}: {err}")
        raise
    _rec.call(argv, res, int((time.monotonic() - began) * 1000))
    return res


def changed_files(skip: set[str]) -> dict:
    """Changed and new files in the worktree (path -> text, None when deleted), for a replay to redo an implement run."""
    try:
        tracked = subprocess.check_output(["git", "diff", "HEAD", "--name-only", "-z"]).split(b"\0")
        untracked = subprocess.check_output(["git", "ls-files", "--others", "--exclude-standard", "-z"]).split(b"\0")
    except (OSError, subprocess.CalledProcessError):
        return {"files": {}, "files_skipped": "git failed"}
    out: dict[str, str | None] = {}
    size = 0
    for raw in sorted(set(tracked + untracked)):
        name = raw.decode("utf-8", "replace")
        if not name or name in skip:
            continue
        path = Path(name)
        if not path.exists():
            out[name] = None
            continue
        try:
            text = path.read_text("utf-8")
        except (OSError, UnicodeDecodeError):
            return {"files": {}, "files_skipped": f"{name} is not text"}
        size += len(text)
        if size > MAX_FILES_BYTES:
            return {"files": {}, "files_skipped": f"changes over {MAX_FILES_BYTES} bytes"}
        out[name] = redact(text)
    return {"files": out}


def read(path: Path) -> list[dict]:
    events = []
    for line in Path(path).read_text("utf-8").splitlines():
        try:
            item = json.loads(line)
        except ValueError:
            continue
        if isinstance(item, dict):
            events.append(item)
    return events


def stdout_of(events: list[dict], call: dict) -> str:
    """A call's stdout, following same_stdout_as back to the call that stored it."""
    by_seq = {e["seq"]: e for e in events if e.get("type") == "call"}
    seen = set()
    while "same_stdout_as" in call and call["same_stdout_as"] not in seen:
        seen.add(call["same_stdout_as"])
        call = by_seq.get(call["same_stdout_as"], {})
    return call.get("stdout", "")
