"""Spot a worker that is stuck on bad credentials or has gone silent.

dispatch.py reads the worker's output with `orca orchestration worker-read --json`
while it waits. Orca puts the screen in `result.terminal.tail` (a list of lines)
and a chat worker's turns in `result.transcript.messages[].blocks[]`, followed by
about forty metadata values (state, stage, liveness, ids). output_text() reads
those two places only, so the metadata never pushes an error line out of the
tail. Any other reply falls back to every string in it that reads like a line of
output (metadata words without a space are left out), or the raw text.

Auth patterns are phrases the agent CLIs and their APIs print for a bad, expired
or missing credential, not generic words: a bare "401" or "unauthorized" is
left out because tests of a web app print them all the time. A match only
counts while it sits in the last few lines of the output for a while (see
WorkerWatch), so a test that prints one of these phrases and moves on is not
mistaken for a dead key.

Orca can also report that a worker's turn ended on an error without the worker
ever sending worker_done. It does so with an `escalation` message in the Run's
inbox, whose payload names the dispatch and the stopReason; mail_for() reads
that out of `orca orchestration check --peek --types worker_done,escalation --json`.
stop_reason() still looks in `worker-show --json` too, though in the runs seen so
far worker-show kept saying ready/live while the worker sat on its error.
"""
import json
import re
import time
from collections.abc import Callable

AUTH_PATTERNS = (
    # OpenAI / Codex
    r"api key (?:has )?expired",
    r"incorrect api key provided",
    r"\binvalid_api_key\b",
    r"access token could not be refreshed",
    r"\bcodex login\b",
    # Anthropic / Claude Code
    r"invalid x-api-key",
    r"\"type\"\s*:\s*\"authentication_error\"",
    r"oauth token (?:has )?expired",
    r"please run /login",
    r"invalid api key\s*[·.\-:]\s*please",
    # Google / Gemini / Antigravity
    r"api key not valid\. please pass a valid api key",
    r"\bapi_key_invalid\b",
    r"token has been expired or revoked",
    r"\bgemini_api_key\b[^\n]{0,40}\bnot (?:found|set)\b",
    # Any gateway (TokenRouter, OpenRouter, a proxy): a 401 that names the key or token on the same line
    r"\b401\b[^\n]{0,40}unauthorized[^\n]{0,80}\b(?:api[ _-]?key|access token|credentials?)\b",
)
AUTH_RE = re.compile("|".join(f"(?:{p})" for p in AUTH_PATTERNS), re.IGNORECASE)
TAIL_LINES = 20
STOP_KEYS = ("stopReason", "stop_reason", "status", "state")
STOPPED = {"errored", "error", "exited", "failed", "lost", "crashed", "killed", "stopped", "cancelled", "canceled"}
# stopReason values in an Orca escalation that mean the worker will not report on its own.
ESCALATION_STOPS = {"errored", "exited", "lost", "never-ready", "start-failed"}
# failureKind values Orca gives a chat worker's request error that mean a sign-in problem.
AUTH_FAILURE_KINDS = {"notsignedin"}
# Long tokens (API keys, request ids) are cut from anything dispatch prints or stores.
SECRETISH = re.compile(r"[A-Za-z0-9_\-*.]{24,}")


def _block_text(block) -> list[str]:
    if isinstance(block, str):
        return [block]
    if isinstance(block, dict):
        return [v for k in ("text", "content", "output", "message") if isinstance((v := block.get(k)), str)]
    return []


def _find(node, key: str, kind: type | tuple = (dict, list, str)):
    """The first value of type `kind` under `key` in a breadth-first walk, or None."""
    queue = [node]
    while queue:
        item = queue.pop(0)
        if isinstance(item, dict):
            if isinstance(item.get(key), kind):
                return item[key]
            queue.extend(v for v in item.values() if isinstance(v, (dict, list)))
        elif isinstance(item, list):
            queue.extend(v for v in item if isinstance(v, (dict, list)))
    return None


def screen_parts(data) -> tuple[list[str], list[str], str]:
    """(terminal tail lines, transcript lines, source) from a worker-read reply."""
    terminal = _find(data, "terminal", dict)
    term_lines: list[str] = []
    if isinstance(terminal, dict):
        tail_ = terminal.get("tail")
        if isinstance(tail_, list):
            term_lines = [ln for ln in tail_ if isinstance(ln, str)]
        elif isinstance(tail_, str):
            term_lines = tail_.splitlines()
    transcript = _find(data, "transcript", dict)
    trans_lines: list[str] = []
    messages = transcript.get("messages") if isinstance(transcript, dict) else None
    if isinstance(messages, list):
        for message in messages:
            blocks = message.get("blocks") if isinstance(message, dict) else None
            for block in blocks if isinstance(blocks, list) else []:
                for text in _block_text(block):
                    trans_lines.extend(text.splitlines())
    source = _find(data, "source", str)
    return term_lines, trans_lines, source if isinstance(source, str) else ""


def output_text(raw: str) -> str:
    """Worker output as plain text.

    Orca's worker-read: terminal.tail and transcript blocks, the one named by `source` last.
    Other JSON: every string that reads like output (has a space or a line break); plain text as it is.
    """
    raw = raw or ""
    try:
        data = json.loads(raw)
    except ValueError:
        return raw
    term_lines, trans_lines, source = screen_parts(data)
    if term_lines or trans_lines:
        ordered = (term_lines, trans_lines) if source == "transcript" else (trans_lines, term_lines)
        return "\n".join(ordered[0] + ordered[1])
    parts: list[str] = []
    stack = [data]
    while stack:
        node = stack.pop()
        if isinstance(node, str):
            if any(ch.isspace() for ch in node.strip()) or "\n" in node:
                parts.append(node)
        elif isinstance(node, dict):
            stack.extend(reversed(list(node.values())))
        elif isinstance(node, list):
            stack.extend(reversed(node))
    return "\n".join(parts)


def tail(text: str, n: int = TAIL_LINES) -> list[str]:
    lines = [ln.strip() for ln in text.splitlines() if ln.strip()]
    return lines[-n:]


def redact(line: str, limit: int = 200) -> str:
    return SECRETISH.sub("[redacted]", line)[:limit]


def auth_error(text: str, n: int = TAIL_LINES) -> str:
    """The last auth-failure line among the last n lines of the output, redacted, or ""."""
    for line in reversed(tail(text, n)):
        if AUTH_RE.search(line):
            return redact(line)
    return ""


def stop_reason(raw: str) -> str:
    """The first stop-like value under a status key in a worker-show reply, or ""."""
    try:
        data = json.loads(raw or "")
    except ValueError:
        return ""
    stack = [data]
    while stack:
        node = stack.pop(0)
        if isinstance(node, dict):
            for key in STOP_KEYS:
                value = node.get(key)
                if isinstance(value, str) and value.strip().lower() in STOPPED:
                    return value.strip().lower()
            stack.extend(node.values())
        elif isinstance(node, list):
            stack.extend(node)
    return ""


def _payload(message: dict) -> dict:
    payload = message.get("payload")
    if isinstance(payload, str):
        try:
            payload = json.loads(payload)
        except ValueError:
            payload = {}
    return payload if isinstance(payload, dict) else {}


def _messages(data) -> list[dict]:
    found = _find(data, "messages", list)
    return [m for m in found if isinstance(m, dict)] if isinstance(found, list) else []


def _is_for(message: dict, payload: dict, dispatch_id: str) -> bool:
    named = payload.get("dispatchId") or payload.get("dispatch_id")
    if isinstance(named, str) and named:
        return named == dispatch_id
    return dispatch_id in json.dumps(message, ensure_ascii=False)


def mail_for(raw: str, dispatch_id: str) -> tuple[bool, dict | None]:
    """(worker_done seen, escalation) for this dispatch in a `check --peek --json` reply.

    escalation is {"reason": stopReason, "text": subject, body and error facts} when Orca escalated that the
    worker stopped (errored, exited, lost, never-ready, start-failed), else None. A reply that is not JSON
    counts as worker_done when the dispatch id appears in it, as before.
    """
    if not dispatch_id:
        return False, None
    try:
        data = json.loads(raw or "")
    except ValueError:
        return dispatch_id in (raw or ""), None
    raw_messages = _find(data, "messages", list)
    if raw_messages is None:
        return dispatch_id in (raw or ""), None
    messages = [m for m in raw_messages if isinstance(m, dict)]
    done = False
    escalation = None
    for message in messages:
        kind = str(message.get("type", ""))
        payload = _payload(message)
        if not _is_for(message, payload, dispatch_id):
            continue
        if kind == "worker_done":
            done = True
        elif kind == "escalation" and escalation is None:
            reason = str(payload.get("stopReason", "")).strip().lower()
            failure = str(payload.get("failureKind", "")).strip()
            if reason in ESCALATION_STOPS or failure.lower() in AUTH_FAILURE_KINDS:
                texts = [message.get("subject"), payload.get("error"), payload.get("detail"), message.get("body")]
                error = next((t for t in (payload.get("error"), payload.get("detail")) if isinstance(t, str) and t.strip()), "")
                escalation = {
                    "reason": reason or "errored",
                    "failure_kind": failure,
                    "error": error.strip(),
                    "text": "\n".join(t for t in texts if isinstance(t, str) and t.strip()),
                }
    return done, escalation


def escalation_auth(escalation: dict | None) -> str:
    """The credential-failure line in an Orca escalation, redacted, or "" when it is not about credentials."""
    if not escalation:
        return ""
    line = auth_error(escalation.get("text", ""), n=10_000)
    if line:
        return line
    if escalation.get("failure_kind", "").lower() in AUTH_FAILURE_KINDS:
        return redact(f"Orca: {escalation.get('error') or 'the agent is not signed in'}")
    return ""


def idle_key(text: str) -> str:
    """The output with digits dropped, so a spinner's timer alone does not count as progress."""
    return re.sub(r"\d+", "", "\n".join(tail(text, 60)))


class WorkerWatch:
    """Polled by dispatch while it waits. poll() returns ("auth", line), ("stopped", reason), ("idle", tail) or None.

    auth: an auth-failure line stayed in the last TAIL_LINES lines for settle_s seconds.
    stopped: Orca's worker-show said the worker stopped on an error on two polls in a row.
    idle: the output (digits aside) did not change for idle_s seconds across successful reads.
    A read that fails or returns nothing never counts toward either.
    """

    def __init__(
        self, read: Callable[[], str], settle_s: float, idle_s: float,
        clock: Callable[[], float] = time.monotonic, show: Callable[[], str] | None = None,
    ):
        self.read = read
        self.show = show
        self.stop_seen = ""
        self.settle_s = settle_s
        self.idle_s = idle_s
        self.clock = clock
        self.auth_since: float | None = None
        self.last_key: str | None = None
        self.key_since = 0.0
        self.last_text = ""

    def poll(self) -> tuple[str, str] | None:
        if self.show:
            reason = stop_reason(self.show())
            if reason and reason == self.stop_seen:
                return ("stopped", reason)
            self.stop_seen = reason
        text = output_text(self.read())
        if not text.strip():
            return None
        now = self.clock()
        self.last_text = text
        line = auth_error(text) if self.settle_s >= 0 else ""
        if line:
            if self.auth_since is None:
                self.auth_since = now
            if now - self.auth_since >= self.settle_s:
                return ("auth", line)
        else:
            self.auth_since = None
        key = idle_key(text)
        if key != self.last_key:
            self.last_key = key
            self.key_since = now
        elif self.idle_s > 0 and now - self.key_since >= self.idle_s:
            return ("idle", "\n".join(redact(ln) for ln in tail(text, 10)))
        return None
