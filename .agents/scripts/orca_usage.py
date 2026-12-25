"""Read subscription usage from Orca (`orca account list --json`).

Orca's JSON carries `result.rateLimits.<provider>` with session, weekly and
other windows, each with `usedPercent` and `resetsAt` (epoch ms). Antigravity
also lists `buckets` per model group (Gemini vs Claude and GPT models).

Everything here is best effort: when Orca cannot be read, or a provider shows
no usable data, the caller gets None and keeps its old behaviour.
"""
import json
import subprocess
import time

import orca_record

# Orca agent id -> key under result.rateLimits.
RATE_LIMIT_KEYS = {
    "claude": "claude",
    "codex": "codex",
    "antigravity": "antigravity",
}

# Window keys that apply to every model of a provider.
COMMON_WINDOWS = ("session", "weekly", "monthly")

# Bucket groups by model family, matched against the model id (lower case).
BUCKET_GROUPS = (
    (("gemini",), "gemini models"),
    (("claude", "gpt"), "claude and gpt models"),
)


# The last `orca account list --json` reply this process read ("" when none or it failed).
_last_reply = {"stdout": None}


def read_account_list(timeout_s: float = 30) -> str:
    """stdout of `orca account list --json`, or "" when Orca cannot be read."""
    try:
        res = orca_record.run(["orca", "account", "list", "--json"], timeout=timeout_s)
    except (OSError, subprocess.TimeoutExpired):
        _last_reply["stdout"] = ""
        return ""
    _last_reply["stdout"] = res.stdout if res.returncode == 0 else ""
    if res.returncode == 0:
        limits = parse_rate_limits(res.stdout)
        orca_record.current().derived(
            rate_limit_keys=sorted(limits) if limits else None,
            not_signed_in=sorted(not_signed_in(res.stdout)),
        )
    return _last_reply["stdout"]


def read_rate_limits(timeout_s: float = 30) -> dict | None:
    """Return result.rateLimits, or None when Orca cannot be read."""
    stdout = read_account_list(timeout_s)
    return parse_rate_limits(stdout) if stdout else None


def last_account_list(timeout_s: float = 30) -> str:
    """The account list this process already read, else read it once now."""
    if _last_reply["stdout"] is None:
        return read_account_list(timeout_s)
    return _last_reply["stdout"]


def not_signed_in(stdout: str) -> dict[str, str]:
    """Orca agent id -> what Orca says, for agents `orca account list` shows as not signed in.

    Signs: rateLimits.<agent>.error saying "not signed in", or result.<agent>.systemDefault.hasAuth false with no
    managed account. Only a warning: an agent pointed at an API key or a custom gateway can still run.
    """
    try:
        data = json.loads(stdout or "")
    except ValueError:
        return {}
    result = data.get("result") if isinstance(data, dict) else None
    if not isinstance(result, dict):
        return {}
    out: dict[str, str] = {}
    limits = result.get("rateLimits")
    for agent, entry in (limits.items() if isinstance(limits, dict) else []):
        error = entry.get("error") if isinstance(entry, dict) else None
        if isinstance(error, str) and "not signed in" in error.lower():
            out[agent] = error.strip()[:120]
    for agent, entry in result.items():
        if agent == "rateLimits" or not isinstance(entry, dict):
            continue
        default = entry.get("systemDefault")
        accounts = entry.get("accounts")
        if isinstance(default, dict) and default.get("hasAuth") is False and not accounts:
            out.setdefault(agent, f"{agent}: no sign-in found (systemDefault.hasAuth false)")
    return out


def parse_rate_limits(stdout: str) -> dict | None:
    """result.rateLimits from `orca account list --json` output, or None."""
    try:
        data = json.loads(stdout)
    except json.JSONDecodeError:
        return None
    result = data.get("result") if isinstance(data, dict) else None
    limits = result.get("rateLimits") if isinstance(result, dict) else None
    return limits if isinstance(limits, dict) else None


def _window_used(window, now_ms: float) -> tuple[float, float | None] | None:
    """(usedPercent, resetsAt) for one window, or None when it has no data.

    A window whose reset time has passed counts as 0 % used.
    """
    if not isinstance(window, dict):
        return None
    used = window.get("usedPercent")
    if isinstance(used, bool) or not isinstance(used, (int, float)):
        return None
    reset = window.get("resetsAt")
    reset = reset if not isinstance(reset, bool) and isinstance(reset, (int, float)) else None
    if reset is not None and reset <= now_ms:
        return 0.0, None
    return float(used), reset


def _matching_buckets(buckets: list, model: str) -> list | None:
    """Buckets for this model's group, [] when grouped but none match, None when ungrouped."""
    grouped = [b for b in buckets if isinstance(b, dict) and b.get("group")]
    if not grouped:
        return None
    model_l = model.lower()
    for needles, group in BUCKET_GROUPS:
        if any(n in model_l for n in needles):
            return [b for b in grouped if str(b.get("group", "")).lower() == group]
    return []


def quota_for(limits: dict | None, orca_agent: str, model: str, now_ms: float | None = None) -> dict | None:
    """Usage that applies to one agent and model.

    Returns {"used": percent, "resets_at": epoch_ms or None, "source": text},
    with the most used window (session, weekly, the model's own bucket), or
    None when Orca has no usable data for it (not signed in, API key billing,
    unknown model group). None never means "cannot run".
    """
    if not limits:
        return None
    key = RATE_LIMIT_KEYS.get(orca_agent, orca_agent)
    entry = limits.get(key)
    if not isinstance(entry, dict) or entry.get("status") != "ok":
        return None
    now_ms = time.time() * 1000 if now_ms is None else now_ms

    windows: list[tuple[str, object]] = []
    buckets = entry.get("buckets")
    matched = _matching_buckets(buckets, model) if isinstance(buckets, list) else None
    if matched is not None:
        if not matched:
            return None
        windows = [(str(b.get("name") or b.get("id") or "bucket"), b) for b in matched]
    else:
        windows = [(name, entry.get(name)) for name in COMMON_WINDOWS]
        if "fable" in model.lower():
            windows.append(("fableWeekly", entry.get("fableWeekly")))

    best = None
    for name, window in windows:
        got = _window_used(window, now_ms)
        if got is None:
            continue
        used, reset = got
        if best is None or used > best["used"]:
            best = {"used": used, "resets_at": reset, "source": f"{key} {name}"}
    return best


def describe(quota: dict | None) -> str:
    if quota is None:
        return "unknown"
    text = f"{quota['used']:g}% ({quota['source']})"
    if quota.get("resets_at"):
        text += " resets " + time.strftime("%Y-%m-%d %H:%M UTC", time.gmtime(quota["resets_at"] / 1000))
    return text
