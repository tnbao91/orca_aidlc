import argparse
import datetime
import json
import hashlib
import re
import subprocess
import sys
import time
from pathlib import Path
from zoneinfo import ZoneInfo

ROUTING_FILE = Path(".agents/routing.json")
ORCA_CONFIG_FILE = Path(".orca/config.json")
EFFORT_ORDER = ("off", "minimal", "low", "medium", "high", "xhigh", "max")
QUOTA_TOKENS = ("quota", "rate limit", "rate_limit", "usage limit", "429", "capacity")

def load_routing() -> dict:
    return json.loads(ROUTING_FILE.read_text("utf-8"))

def parse_tag(text: str, key: str, default: str = "") -> str:
    match = re.search(rf"{key}:\s*([A-Za-z0-9_-]+)", text, re.IGNORECASE)
    return match.group(1) if match else default

def get_available_catalog(cfg: dict, excluded_providers: set[str]) -> list[dict]:
    providers_cfg = cfg["providers"]
    agents = load_orca_agents()
    available = []
    for item in cfg["catalog"]:
        if not providers_cfg.get(item["provider"], False) or item["provider"] in excluded_providers:
            continue
        entry = agents.get(item["agent"], {})
        if not entry.get("orca_agent") or not entry.get("model"):
            if item["agent"] not in _warned:
                _warned.add(item["agent"])
                print(f"[Dispatch] Skipping '{item['agent']}': {entry.get('unavailable', 'no orca_agent/model in .orca/config.json')}", file=sys.stderr)
            continue
        available.append(item)
    return available

def is_deepseek_peak(cfg: dict) -> bool:
    sched = cfg["schedule"]
    now = datetime.datetime.now(ZoneInfo(sched.get("peak_timezone", "UTC")))
    if now.weekday() not in sched.get("peak_weekdays", [0, 1, 2, 3, 4]):
        return False
    return any(s <= now.hour < e for s, e in sched.get("peak_windows_utc", [[1, 4], [6, 10]]))

def pick_best_candidate(
    candidates: list[dict],
    target_tier: int,
    domain: str,
    preferred_providers: list[str],
    exclude_provider: str | None = None,
) -> dict:
    pool = [c for c in candidates if c["provider"] != exclude_provider] or candidates
    available_tiers = sorted({c["tier"] for c in pool})
    chosen_tier = min(
        available_tiers,
        key=lambda t: (0 if t == target_tier else (1 if t > target_tier else 2), abs(t - target_tier)),
    )
    tier_pool = [c for c in pool if c["tier"] == chosen_tier]

    def score(item: dict) -> tuple[int, int]:
        p_rank = preferred_providers.index(item["provider"]) if item["provider"] in preferred_providers else 99
        d_rank = item["domains"].index(domain) if domain in item["domains"] else 99
        return (p_rank, d_rank)

    return sorted(tier_pool, key=score)[0]

def update_handoff_meta(handoff_path: Path, key: str, value: str):
    if not handoff_path.exists():
        return
    text = handoff_path.read_text("utf-8")
    pattern = rf"^{key}:.*$"
    if re.search(pattern, text, flags=re.MULTILINE):
        text = re.sub(pattern, f"{key}: {value}", text, flags=re.MULTILINE)
    else:
        text = f"{key}: {value}\n" + text
    handoff_path.write_text(text, encoding="utf-8")

def ensure_base_sha(handoff_path: Path, spec: str) -> str:
    existing = parse_tag(spec, "BASE_SHA", "")
    if existing:
        return existing
    res = subprocess.run(["git", "rev-parse", "HEAD"], capture_output=True, text=True)
    if res.returncode != 0:
        print("ERROR: Cannot read HEAD. The repo needs at least one commit before dispatch.", file=sys.stderr)
        sys.exit(1)
    sha = res.stdout.strip()
    update_handoff_meta(handoff_path, "BASE_SHA", sha)
    return sha

def run_gate(handoff_path: Path, base_sha: str) -> bool:
    res = subprocess.run(
        [sys.executable, ".agents/scripts/check_slop.py", "--handoff", str(handoff_path), "--base", base_sha],
        capture_output=True, text=True,
    )
    sys.stdout.write(res.stdout)
    sys.stderr.write(res.stderr)
    if "No source code changes detected." in res.stderr:
        print(
            "[Dispatch] The gate saw no changes in this worktree. If the worker ran in a separate worktree, "
            "its changes are not here; implement workers must run in the Lead's worktree.",
            file=sys.stderr,
        )
    return res.returncode == 0

_warned: set[str] = set()

def load_orca_agents() -> dict:
    return json.loads(ORCA_CONFIG_FILE.read_text("utf-8"))["orchestration"]["agents"]

def resolve_launch(agent_name: str) -> tuple[str, str, str, list[str]]:
    entry = load_orca_agents().get(agent_name)
    if not entry:
        print(f"ERROR: Agent '{agent_name}' is not defined in {ORCA_CONFIG_FILE}.", file=sys.stderr)
        sys.exit(1)
    if not entry.get("orca_agent") or not entry.get("model"):
        reason = entry.get("unavailable", "it has no orca_agent/model")
        print(f"ERROR: Agent '{agent_name}' cannot be launched: {reason}", file=sys.stderr)
        sys.exit(1)
    return entry["orca_agent"], entry["model"], entry["provider"], list(entry.get("efforts", []))

def fit_effort(agent_name: str, requested: str, supported: list[str], explicit: bool) -> str | None:
    if not supported or requested in supported:
        return requested if supported else None
    if explicit:
        print(f"ERROR: Effort '{requested}' is not supported by '{agent_name}' (supported: {', '.join(supported)}).", file=sys.stderr)
        sys.exit(1)
    rank = {lvl: i for i, lvl in enumerate(EFFORT_ORDER)}
    want = rank.get(requested, rank["medium"])
    known = [lvl for lvl in supported if lvl in rank]
    if not known:
        print(f"ERROR: Cannot map effort '{requested}' onto '{agent_name}' (supported: {', '.join(supported)}).", file=sys.stderr)
        sys.exit(1)
    higher = [lvl for lvl in known if rank[lvl] > want]
    chosen = min(higher, key=rank.get) if higher else max(known, key=rank.get)
    print(f"[Dispatch] '{agent_name}' has no '{requested}' effort; using '{chosen}'.", file=sys.stderr)
    return chosen

def count_section(handoff_path: Path, heading: str) -> int:
    if not handoff_path.exists():
        return 0
    return len(re.findall(rf"^{re.escape(heading)}\b", handoff_path.read_text("utf-8"), flags=re.MULTILINE))

def orca_json(args: list[str]) -> str:
    res = subprocess.run(["orca", "orchestration", *args, "--json"], capture_output=True, text=True)
    return res.stdout

def worker_done_seen(dispatch_id: str, wait_s: float) -> bool:
    out = orca_json(["check", "--peek", "--wait", "--types", "worker_done", "--timeout-ms", str(max(1, int(wait_s * 1000)))])
    return dispatch_id in out

def wait_for_worker(handoff_path: Path, heading: str, before: int, dispatch_id: str, timeout_s: float, poll_s: float) -> str:
    deadline = time.monotonic() + timeout_s
    while True:
        if count_section(handoff_path, heading) > before:
            return "reported"
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return "timeout"
        step = min(poll_s, remaining)
        started = time.monotonic()
        if dispatch_id and worker_done_seen(dispatch_id, step):
            return "reported" if count_section(handoff_path, heading) > before else "done_no_report"
        leftover = step - (time.monotonic() - started)
        if leftover > 0:
            time.sleep(leftover)

def worktree_fingerprint() -> str:
    h = hashlib.sha256()
    h.update(subprocess.check_output(["git", "rev-parse", "HEAD"]))
    h.update(subprocess.check_output(["git", "diff", "HEAD", "--binary"]))
    untracked = subprocess.check_output(["git", "ls-files", "--others", "--exclude-standard", "-z"]).split(b"\0")
    for name in sorted(n for n in untracked if n):
        h.update(name)
        path = Path(name.decode())
        if path.is_file():
            h.update(path.read_bytes())
    return h.hexdigest()

def dispatch_id_from(stdout: str) -> str:
    try:
        data = json.loads(stdout)
    except (json.JSONDecodeError, ValueError):
        return ""
    stack = [data]
    while stack:
        node = stack.pop()
        if isinstance(node, dict):
            for key in ("dispatchId", "dispatch_id"):
                if isinstance(node.get(key), str):
                    return node[key]
            stack.extend(node.values())
        elif isinstance(node, list):
            stack.extend(node)
    return ""

def run_with_fallback(
    cfg: dict,
    role: str,
    handoff_path: Path,
    spec: str,
    override_agent: str | None,
    override_effort: str | None,
):
    excluded_providers: set[str] = set()
    sub_providers = cfg["schedule"]["subscription_providers"]
    payg_providers = cfg["schedule"]["payg_providers"]
    preferred = (sub_providers + payg_providers) if (role == "audit" or is_deepseek_peak(cfg)) else (payg_providers + sub_providers)
    base_sha = ensure_base_sha(handoff_path, spec) if role == "implement" else parse_tag(spec, "BASE_SHA", "")
    timeout_s = float(cfg.get("worker_timeout_minutes", 60)) * 60
    poll_s = float(cfg.get("worker_poll_seconds", 15))
    ticket = handoff_path.stem.replace("handoff_", "")
    max_attempts = 4

    if role == "audit" and not base_sha:
        print("ERROR: No BASE_SHA in the handoff. Run the implement role first.", file=sys.stderr)
        sys.exit(1)

    for attempt in range(max_attempts):
        candidates = get_available_catalog(cfg, excluded_providers)
        if not candidates:
            print("ERROR: All enabled providers exhausted or rate-limited.", file=sys.stderr)
            sys.exit(2 if excluded_providers else 1)

        if role == "implement":
            complexity = parse_tag(spec, "COMPLEXITY", "MEDIUM").upper()
            domain = parse_tag(spec, "DOMAIN", "BACKEND").upper()
            rule = cfg["complexity_map"].get(complexity, cfg["complexity_map"]["MEDIUM"])
            target_tier = rule["target_tier"]
            effort = rule["effort"]

            if "## AUDIT FEEDBACK" in spec:
                target_tier = max(1, target_tier - 1)
                effort = "medium" if effort == "low" else "high"

            chosen = pick_best_candidate(candidates, target_tier, domain, preferred)
            agent = override_agent or parse_tag(spec, "IMPLEMENT_AGENT", "") or chosen["agent"]
            explicit_effort = override_effort or parse_tag(spec, "IMPLEMENT_EFFORT", "")
            orca_agent, model, provider, efforts = resolve_launch(agent)
            effort = fit_effort(agent, (explicit_effort or effort).lower(), efforts, bool(explicit_effort))
            update_handoff_meta(handoff_path, "LAST_IMPL_PROVIDER", provider)
            heading = "## IMPLEMENTATION REPORT"

            task_prompt = (
                f"Read {handoff_path} and docs/ARCHITECTURE.md. If ## AUDIT FEEDBACK exists, fix ONLY those items. "
                "Otherwise execute all steps strictly within Allowed Files. Use .agents/scripts/media_gen.py if assets are needed. "
                "If VISUAL_REVIEW: REQUIRED is set, run Playwright E2E via .agents/scripts/e2e_runner.mjs saving video and screenshots "
                "to the ticket's evidence folder (even on failure). "
                f"Run the Verification Command AND `python3 .agents/scripts/check_slop.py --handoff {handoff_path} --base {base_sha}` "
                f"until BOTH exit with code 0, then append {heading} to {handoff_path}. "
                f"If you cannot finish, still append {heading} saying why."
            )
        else:
            risk = parse_tag(spec, "RISK", "MEDIUM").upper()
            domain = parse_tag(spec, "DOMAIN", "BACKEND").upper()
            last_impl = parse_tag(spec, "LAST_IMPL_PROVIDER", "")
            target_tier = 1 if risk == "HIGH" else 2
            effort = "high" if risk == "HIGH" else "medium"

            chosen = pick_best_candidate(candidates, target_tier, domain, preferred, exclude_provider=last_impl or None)
            agent = override_agent or parse_tag(spec, "AUDIT_AGENT", "") or chosen["agent"]
            explicit_effort = override_effort or parse_tag(spec, "AUDIT_EFFORT", "")
            orca_agent, model, provider, efforts = resolve_launch(agent)
            effort = fit_effort(agent, (explicit_effort or effort).lower(), efforts, bool(explicit_effort))
            if last_impl and provider == last_impl:
                print(f"[Dispatch] WARNING: auditor '{agent}' uses the same provider as the implementer ({provider}).", file=sys.stderr)
            heading = "## AUDIT VERDICT"

            task_prompt = (
                f"Read {handoff_path}, verify alignment with the latest versions of docs/PRD.md and docs/ARCHITECTURE.md, "
                f"and inspect `git diff {base_sha}` plus untracked files ONLY for Allowed Files. "
                "Do NOT edit, create, stage or commit any file other than appending to the handoff. "
                "Verify unit/regression test coverage, security hygiene, and visual screenshots/videos if present. "
                f"Append {heading} starting with AUDIT PASSED or AUDIT FAILED (with numbered fixes) to {handoff_path}."
            )

        before = count_section(handoff_path, heading)
        snapshot = worktree_fingerprint() if role == "audit" else ""
        cmd = [
            "orca", "orchestration", "worker-start",
            "--spec", task_prompt,
            "--task-title", f"{role} {ticket}",
            "--worktree", "current",
            "--agent", orca_agent, "--model", model,
            *(["--effort", effort] if effort else []),
            "--json",
        ]

        print(f"[Dispatch] Attempt={attempt + 1} Role={role.upper()} -> Agent='{agent}' ({orca_agent}/{model}, effort={effort}) | {handoff_path.name}")
        start_res = subprocess.run(cmd, capture_output=True, text=True)

        if start_res.returncode != 0:
            combined = f"{start_res.stdout}\n{start_res.stderr}".lower()
            if any(tok in combined for tok in QUOTA_TOKENS) and not override_agent:
                print(f"[Dispatch] Provider '{provider}' hit quota/rate limit. Auto-falling back...", file=sys.stderr)
                excluded_providers.add(provider)
                continue
            print(start_res.stderr or start_res.stdout, file=sys.stderr)
            sys.exit(1)

        dispatch_id = dispatch_id_from(start_res.stdout)
        if not dispatch_id:
            print("[Dispatch] WARNING: no dispatch id in the worker-start receipt; waiting on the handoff only.", file=sys.stderr)
        print(f"[Dispatch] Worker started (dispatch={dispatch_id or 'unknown'}). Waiting for {heading} in {handoff_path.name}...")
        outcome = wait_for_worker(handoff_path, heading, before, dispatch_id, timeout_s, poll_s)

        if outcome == "timeout":
            if dispatch_id:
                subprocess.run(["orca", "orchestration", "worker-stop", "--dispatch", dispatch_id, "--json"], capture_output=True, text=True)
            print(f"ERROR: Worker did not append {heading} within {timeout_s / 60:g} min and was stopped.", file=sys.stderr)
            sys.exit(1)
        if outcome == "done_no_report":
            output = orca_json(["worker-read", "--dispatch", dispatch_id, "--limit", "200"]).lower()
            if any(tok in output for tok in QUOTA_TOKENS) and not override_agent:
                print(f"[Dispatch] Worker on '{provider}' stopped on quota/rate limit. Auto-falling back...", file=sys.stderr)
                excluded_providers.add(provider)
                continue
            print(
                f"ERROR: Worker finished without appending {heading}. "
                f"Read its output with: orca orchestration worker-read --dispatch {dispatch_id}",
                file=sys.stderr,
            )
            sys.exit(1)

        if role == "implement" and not run_gate(handoff_path, base_sha):
            print("[Dispatch] Worker finished but the hard gate FAILED when re-run by dispatch.", file=sys.stderr)
            sys.exit(3)
        if role == "audit" and worktree_fingerprint() != snapshot:
            print("[Dispatch] The auditor changed files in the worktree. Its verdict cannot be trusted.", file=sys.stderr)
            sys.exit(4)
        return

    print(f"ERROR: Gave up after {max_attempts} attempts; every try hit quota or rate limits.", file=sys.stderr)
    sys.exit(2)

def main():
    parser = argparse.ArgumentParser(description="Adaptive 4-Tier Orca Worker Dispatcher")
    parser.add_argument("--role", choices=["implement", "audit"], required=True)
    parser.add_argument("--handoff", required=True)
    parser.add_argument("--agent", default=None)
    parser.add_argument("--effort", default=None)
    args = parser.parse_args()

    cfg = load_routing()
    handoff_path = Path(args.handoff)
    spec = handoff_path.read_text("utf-8") if handoff_path.exists() else ""
    run_with_fallback(cfg, args.role, handoff_path, spec, args.agent, args.effort)

if __name__ == "__main__":
    main()
