"""Spot a worker that is stuck on bad credentials or has gone silent.

dispatch.py reads the worker's output with `orca orchestration worker-read --json`
while it waits. The output shape is not documented, so output_text() accepts
plain text or any JSON and keeps every string in it.

Auth patterns are phrases the agent CLIs and their APIs print for a bad, expired
or missing credential, not generic words: a bare "401" or "unauthorized" is
left out because tests of a web app print them all the time. A match only
counts while it sits in the last few lines of the output for a while (see
WorkerWatch), so a test that prints one of these phrases and moves on is not
mistaken for a dead key.

Orca can also report that a worker's turn ended on an error without the worker
ever sending worker_done; stop_reason() picks that out of `worker-show --json`,
whose shape is not documented either.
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
# Long tokens (API keys, request ids) are cut from anything dispatch prints or stores.
SECRETISH = re.compile(r"[A-Za-z0-9_\-*.]{24,}")


def output_text(raw: str) -> str:
    """Worker output as plain text: every string from a JSON reply, or the raw text."""
    raw = raw or ""
    try:
        data = json.loads(raw)
    except ValueError:
        return raw
    parts: list[str] = []
    stack = [data]
    while stack:
        node = stack.pop()
        if isinstance(node, str):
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
