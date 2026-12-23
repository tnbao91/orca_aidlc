import argparse
import atexit
import datetime
import hashlib
import json
import os
import re
import shlex
import subprocess
import sys
import time
from pathlib import Path

sys.dont_write_bytecode = True
from aidlc_state import (
    MAX_FAILURES,
    StateTamper,
    load_state,
    mark_quota,
    parse_spec_tag,
    read_usage,
    record_dispatch,
    remove_state,
    save_state,
    spec_tags,
    state_digest,
    state_path,
    ticket_id,
    utc_now,
)
import findings
import proposals
from orca_usage import describe, quota_for, read_rate_limits

ROUTING_FILE = Path(".agents/routing.json")
ORCA_CONFIG_FILE = Path(".orca/config.json")
EFFORT_ORDER = ("off", "minimal", "low", "medium", "high", "xhigh", "max")
QUOTA_TOKENS = ("quota", "rate limit", "rate_limit", "usage limit", "429", "capacity")
EXIT_STATE_TAMPER = 7

def state_tamper_exit(detail: str) -> None:
    print(
        f"ERROR: [STATE TAMPER] {detail} Do not retry, reset or clean up this ticket; ask the user how to proceed.",
        file=sys.stderr,
    )
    sys.exit(EXIT_STATE_TAMPER)

def load_routing() -> dict:
    return json.loads(ROUTING_FILE.read_text("utf-8"))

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

def provider_groups(cfg: dict) -> list[list[str]]:
    groups = cfg.get("provider_groups") or {
        "subscription": cfg.get("schedule", {}).get("subscription_providers", []),
        "payg": cfg.get("schedule", {}).get("payg_providers", []),
    }
    ordered = [list(groups.get("subscription", [])), list(groups.get("payg", []))]
    known = set(ordered[0]) | set(ordered[1])
    others = sorted({c["provider"] for c in cfg["catalog"]} - known)
    return ordered + ([others] if others else [])

def cooling_down(usage: dict, provider: str) -> bool:
    until = usage.get(provider, {}).get("quota_until")
    return bool(until) and until > utc_now().isoformat(timespec="seconds")

def agent_quotas(candidates: list[dict], limits: dict | None) -> dict:
    """Orca usage per catalog agent; an agent maps to None when Orca has no data for it."""
    if not limits:
        return {}
    agents = load_orca_agents()
    quotas = {}
    for item in candidates:
        entry = agents.get(item["agent"], {})
        quotas[item["agent"]] = quota_for(limits, entry.get("orca_agent", ""), entry.get("model", ""))
    return quotas

def quota_full(quotas: dict, item: dict, threshold: float) -> bool:
    q = quotas.get(item["agent"])
    return q is not None and q["used"] >= threshold

def pick_best_candidate(
    candidates: list[dict],
    target_tier: int,
    groups: list[list[str]],
    usage: dict,
    exclude_provider: str | None = None,
    quotas: dict | None = None,
    threshold: float = 90,
    band: float = 10,
    exclude_agents: set[str] | None = None,
    stronger_than: int | None = None,
) -> dict | None:
    """Pick an agent, preferring any provider other than exclude_provider.

    When only exclude_provider is left, stay in it but never pick one of
    exclude_agents (the previous implementer's model), and prefer a tier
    stronger than stronger_than. Returns None when that leaves nobody.
    """
    order = [p for group in groups for p in group]
    quotas = quotas or {}

    def choose(pool: list[dict]) -> dict:
        available_tiers = sorted({c["tier"] for c in pool})
        chosen_tier = min(
            available_tiers,
            key=lambda t: (0 if t == target_tier else (1 if t > target_tier else 2), abs(t - target_tier)),
        )
        tier_pool = [c for c in pool if c["tier"] == chosen_tier]
        # Agents Orca has no usage for sit at the pool's average, so they are
        # neither preferred nor avoided on usage and fall back to rotation.
        known = [quotas[c["agent"]]["used"] for c in tier_pool if quotas.get(c["agent"])]
        neutral = sum(known) / len(known) if known else 0.0

        def score(item: dict) -> tuple[int, int, str, int]:
            q = quotas.get(item["agent"])
            used = q["used"] if q else neutral
            used_band = int(used // band) if band > 0 else 0
            stats = usage.get(item["provider"], {})
            rank = order.index(item["provider"]) if item["provider"] in order else len(order)
            return (used_band, stats.get("dispatches", 0), stats.get("last_used", ""), rank)

        return min(tier_pool, key=score)

    for respect_cooldown in (True, False):
        for group in groups:
            pool = [
                c for c in candidates
                if c["provider"] in group and c["provider"] != exclude_provider
                and not (respect_cooldown and (cooling_down(usage, c["provider"]) or quota_full(quotas, c, threshold)))
            ]
            if pool:
                if not respect_cooldown and "cooldown" not in _warned:
                    _warned.add("cooldown")
                    print("[Dispatch] WARNING: every usable provider is cooling down after a quota hit or is near its usage limit; trying anyway.", file=sys.stderr)
                return choose(pool)

    # No other provider can take the job: stay in the same provider, but never on
    # the model that just did the work. Quota beats strength: a model near its
    # limit is used only when no other model in the provider can run.
    excluded = exclude_agents or set()
    rest = [c for c in candidates if c["agent"] not in excluded]
    stronger = [c for c in rest if stronger_than is not None and c["tier"] < stronger_than]
    for respect_cooldown in (True, False):
        for pool in (stronger, rest):
            fresh = [
                c for c in pool
                if not (respect_cooldown and (cooling_down(usage, c["provider"]) or quota_full(quotas, c, threshold)))
            ]
            if fresh:
                if not respect_cooldown and "cooldown" not in _warned:
                    _warned.add("cooldown")
                    print("[Dispatch] WARNING: every usable model is cooling down after a quota hit or is near its usage limit; trying anyway.", file=sys.stderr)
                return choose(fresh)
    return None

def catalog_tier(cfg: dict, agent: str, default: int) -> int:
    return next((c["tier"] for c in cfg["catalog"] if c["agent"] == agent), default)

def same_model_agents(agent: str) -> set[str]:
    """The agent itself plus every agent that launches the same Orca agent and model."""
    if not agent:
        return set()
    agents = load_orca_agents()
    launch = (agents.get(agent, {}).get("orca_agent"), agents.get(agent, {}).get("model"))
    same = {name for name, entry in agents.items() if launch[1] and (entry.get("orca_agent"), entry.get("model")) == launch}
    return same | {agent}

def last_implementer(state: dict) -> dict:
    """Provider, agent and tier of the last implementer; older state files only have the provider and history."""
    if state.get("last_impl_agent"):
        return {"provider": state.get("last_impl_provider", ""), "agent": state["last_impl_agent"], "tier": state.get("last_impl_tier")}
    for event in reversed(state.get("history", [])):
        if event.get("event") == "start" and event.get("role") == "implement":
            return {"provider": event.get("provider", ""), "agent": event.get("agent", ""), "tier": event.get("tier")}
    provider = state.get("last_impl_provider", "")
    return {"provider": provider, "agent": "", "tier": None} if provider else {}

def no_other_model_exit(role: str, prev: dict, quota_hit: bool) -> None:
    if role == "audit":
        hint = "A model never audits its own work."
    else:
        hint = "A retry never goes back to the model that just failed; pass --agent to retry with it on purpose."
    print(
        f"ERROR: No {'auditor' if role == 'audit' else 'implementer'} can run: the only usable agent is the implementer's own model "
        f"'{prev.get('agent')}' ({prev.get('provider')}). {hint} Enable another provider or model in .agents/routing.json, "
        "or wait for a quota to reset.",
        file=sys.stderr,
    )
    sys.exit(2 if quota_hit else 1)

def run_gate(handoff_path: Path) -> tuple[bool, str]:
    res = subprocess.run(
        [sys.executable, ".agents/scripts/check_slop.py", "--handoff", str(handoff_path), "--require-state"],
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
    return res.returncode == 0, res.stderr

def append_to_handoff(handoff_path: Path, text: str) -> None:
    with handoff_path.open("a", encoding="utf-8") as fh:
        fh.write(text)

def latest_verdict_body(handoff_path: Path) -> str:
    return handoff_path.read_text("utf-8").rsplit("## AUDIT VERDICT", 1)[-1]

def latest_verdict(handoff_path: Path) -> str:
    body = latest_verdict_body(handoff_path)
    first = next((ln.strip() for ln in body.splitlines()[1:] if ln.strip()), "")
    if "AUDIT PASSED" in first.upper():
        return "passed"
    if "AUDIT FAILED" in first.upper():
        return "failed"
    return ""

def record_findings(state: dict, reason: str, items: list[tuple[str, str]]) -> None:
    try:
        repeated = findings.record(state["ticket"], reason, state.get("failures", 0), items)
    except OSError as err:
        print(f"[Dispatch] WARNING: could not write the findings ledger: {err}", file=sys.stderr)
        return
    for kind, tickets in repeated:
        print(
            f"[Learn] '{kind}' has now failed in {tickets} tickets. After this ticket, run "
            "`python3 .agents/scripts/learn_rules.py` and propose a rule to the user.",
            file=sys.stderr,
        )

def record_failure(handoff_path: Path, state: dict, reason: str, ok_code: int, items: list[tuple[str, str]] | None = None) -> None:
    state["failures"] = state.get("failures", 0) + 1
    record_findings(state, reason, items or [])
    state["history"].append({"event": "failure", "reason": reason, "failures": state["failures"], "at": now_iso()})
    if state["failures"] >= MAX_FAILURES:
        state["status"] = "BLOCKED"
        save_state(handoff_path, state)
        print(f"[Dispatch] BLOCKED: {state['failures']} failed attempts ({reason}). Ask the user how to proceed.", file=sys.stderr)
        sys.exit(6)
    save_state(handoff_path, state)
    print(f"[Dispatch] Failed attempt {state['failures']}/{MAX_FAILURES} ({reason}). The next implement run escalates one tier.", file=sys.stderr)
    sys.exit(ok_code)

def now_iso() -> str:
    return datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="seconds")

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
    state: dict,
    override_agent: str | None,
    override_effort: str | None,
):
    spec = state["spec"]
    base_sha = state["base_sha"]
    failures = state.get("failures", 0)
    excluded_providers: set[str] = set()
    groups = provider_groups(cfg)
    cooldown_minutes = float(cfg.get("quota_cooldown_minutes", 60))
    timeout_s = float(cfg.get("worker_timeout_minutes", 60)) * 60
    poll_s = float(cfg.get("worker_poll_seconds", 15))
    verify_timeout_s = float(cfg.get("verify_timeout_minutes", 20)) * 60
    ticket = handoff_path.stem.replace("handoff_", "")
    max_attempts = max(4, len({c["provider"] for c in cfg["catalog"]}))
    use_orca_usage = cfg.get("orca_usage", True)
    threshold = float(cfg.get("quota_threshold_percent", 90))
    band = float(cfg.get("quota_band_percent", 10))

    for attempt in range(max_attempts):
        candidates = get_available_catalog(cfg, excluded_providers)
        usage = read_usage()
        if not candidates:
            print("ERROR: All enabled providers exhausted or rate-limited.", file=sys.stderr)
            sys.exit(2 if excluded_providers else 1)
        quotas: dict = {}
        if use_orca_usage and not override_agent:
            limits = read_rate_limits(float(cfg.get("orca_usage_timeout_seconds", 30)))
            if limits is None:
                if "orca_usage" not in _warned:
                    _warned.add("orca_usage")
                    print("[Dispatch] Could not read usage from `orca account list --json`; rotating by dispatch count.", file=sys.stderr)
            else:
                quotas = agent_quotas(candidates, limits)
                seen: dict[str, dict[str, str]] = {}
                for item in candidates:
                    seen.setdefault(item["provider"], {})[item["agent"]] = describe(quotas.get(item["agent"]))
                parts = []
                for provider, by_agent in seen.items():
                    texts = set(by_agent.values())
                    parts.append(f"{provider} {texts.pop()}" if len(texts) == 1 else
                                 f"{provider}: " + ", ".join(f"{a} {t}" for a, t in by_agent.items()))
                print("[Dispatch] Usage (Orca): " + "; ".join(parts), file=sys.stderr)
        pick = dict(quotas=quotas, threshold=threshold, band=band)

        if role == "implement":
            complexity = parse_spec_tag(spec, "COMPLEXITY", "MEDIUM").upper()
            rule = cfg["complexity_map"].get(complexity, cfg["complexity_map"]["MEDIUM"])
            target_tier = max(1, rule["target_tier"] - failures)
            effort = rule["effort"]
            if failures:
                effort = "medium" if effort == "low" else "high"

            prev = last_implementer(state) if failures else {}
            chosen = pick_best_candidate(
                candidates, target_tier, groups, usage, exclude_provider=prev.get("provider") or None,
                exclude_agents=same_model_agents(prev.get("agent", "")), stronger_than=prev.get("tier"), **pick,
            )
            agent = override_agent or parse_spec_tag(spec, "IMPLEMENT_AGENT", "") or (chosen["agent"] if chosen else "")
            if not agent:
                no_other_model_exit(role, prev, bool(excluded_providers))
            explicit_effort = override_effort or parse_spec_tag(spec, "IMPLEMENT_EFFORT", "")
            orca_agent, model, provider, efforts = resolve_launch(agent)
            effort = fit_effort(agent, (explicit_effort or effort).lower(), efforts, bool(explicit_effort))
            heading = "## IMPLEMENTATION REPORT"

            task_prompt = (
                f"Read {handoff_path} and docs/ARCHITECTURE.md. If the handoff has a ## GATE FEEDBACK section or a "
                "## AUDIT VERDICT starting with AUDIT FAILED after the last ## IMPLEMENTATION REPORT, fix ONLY those items. "
                "Otherwise execute all steps strictly within Allowed Files. "
                "If VISUAL_REVIEW: REQUIRED is set, run Playwright E2E via .agents/scripts/e2e_runner.mjs saving video and screenshots "
                "to the ticket's evidence folder (even on failure). "
                f"Run the Verification Command AND `python3 .agents/scripts/check_slop.py --handoff {handoff_path}` "
                f"until BOTH exit with code 0, then append {heading} to {handoff_path}. "
                "Only append to the handoff: never edit its earlier text or add `KEY: value` tag lines. "
                "If the spec, the gate or a rule kept you from a better approach, still follow them, and add a `### Proposals` part to your report with one `- ` item per idea: what you would change, why, and which rule or spec line stops it. "
                f"If you cannot finish, still append {heading} saying why."
            )
        else:
            risk = parse_spec_tag(spec, "RISK", "MEDIUM").upper()
            prev = last_implementer(state)
            target_tier = 1 if risk == "HIGH" else 2
            effort = "high" if risk == "HIGH" else "medium"

            self_models = same_model_agents(prev.get("agent", ""))
            chosen = pick_best_candidate(
                candidates, target_tier, groups, usage, exclude_provider=prev.get("provider") or None,
                exclude_agents=self_models, stronger_than=prev.get("tier"), **pick,
            )
            agent = override_agent or parse_spec_tag(spec, "AUDIT_AGENT", "") or (chosen["agent"] if chosen else "")
            if not agent:
                no_other_model_exit(role, prev, bool(excluded_providers))
            if agent in self_models:
                print(
                    f"ERROR: The auditor '{agent}' is the implementer's own model. A model never audits its own work; "
                    "pick another agent.",
                    file=sys.stderr,
                )
                sys.exit(1)
            explicit_effort = override_effort or parse_spec_tag(spec, "AUDIT_EFFORT", "")
            orca_agent, model, provider, efforts = resolve_launch(agent)
            effort = fit_effort(agent, (explicit_effort or effort).lower(), efforts, bool(explicit_effort))
            heading = "## AUDIT VERDICT"

            task_prompt = (
                f"Read {handoff_path}, verify alignment with the latest versions of docs/PRD.md and docs/ARCHITECTURE.md, "
                f"and inspect `git diff {base_sha}` plus untracked files ONLY for Allowed Files. "
                "Do NOT edit, create, stage or commit any file other than appending to the handoff, and do not write `KEY: value` tag lines. "
                "Verify unit/regression test coverage, security hygiene, and visual screenshots/videos if present. "
                f"Append {heading} whose first line is AUDIT PASSED or AUDIT FAILED (with numbered fixes) to {handoff_path}. "
                "Start each numbered fix with a short kebab-case kind in brackets, for example `1. [missing-test] ...` "
                "or `2. [magic-number] ...`, using the same kind for the same kind of problem. "
                "If the spec, the gate or a rule kept you from a better approach, still follow them, and add a `### Proposals` part after the numbered fixes with one `- ` item per idea: what you would change, why, and which rule or spec line stops it. "
            )

        tier = catalog_tier(cfg, agent, chosen["tier"] if chosen else 0)
        same_provider = bool(prev.get("provider")) and provider == prev.get("provider")
        same_model = bool(prev.get("agent")) and agent in same_model_agents(prev["agent"])
        if same_model:
            print(f"[Dispatch] WARNING: the retry '{agent}' is the model that just failed, as chosen explicitly.", file=sys.stderr)
        elif same_provider:
            who = "auditor" if role == "audit" else "retry"
            print(
                f"[Dispatch] WARNING: the {who} '{agent}' (tier {tier}) uses the implementer's provider ({provider}) "
                f"with a different model than '{prev.get('agent') or 'unknown'}'.",
                file=sys.stderr,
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

        print(
            f"[Dispatch] Attempt={attempt + 1} Role={role.upper()} Tier={tier} Failures={failures}/{MAX_FAILURES} "
            f"-> Agent='{agent}' ({orca_agent}/{model}, effort={effort}) | {handoff_path.name}"
        )
        start_res = subprocess.run(cmd, capture_output=True, text=True)

        if start_res.returncode != 0:
            combined = f"{start_res.stdout}\n{start_res.stderr}".lower()
            if any(tok in combined for tok in QUOTA_TOKENS) and not override_agent:
                print(f"[Dispatch] Provider '{provider}' hit quota/rate limit. Auto-falling back...", file=sys.stderr)
                excluded_providers.add(provider)
                mark_quota(provider, cooldown_minutes)
                continue
            print(start_res.stderr or start_res.stdout, file=sys.stderr)
            sys.exit(1)

        record_dispatch(provider)
        event = {"event": "start", "role": role, "agent": agent, "provider": provider, "tier": tier, "effort": effort}
        if prev:
            event["same_provider"] = same_provider
            event["same_model"] = same_model
            event["after"] = prev.get("agent", "")
        state["history"].append({**event, "at": now_iso()})
        if role == "implement":
            state["last_impl_provider"] = provider
            state["last_impl_agent"] = agent
            state["last_impl_tier"] = tier
        save_state(handoff_path, state)
        state_before = state_digest(handoff_path)

        dispatch_id = dispatch_id_from(start_res.stdout)
        if not dispatch_id:
            print("[Dispatch] WARNING: no dispatch id in the worker-start receipt; waiting on the handoff only.", file=sys.stderr)
        print(f"[Dispatch] Worker started (dispatch={dispatch_id or 'unknown'}). Waiting for {heading} in {handoff_path.name}...")
        outcome = wait_for_worker(handoff_path, heading, before, dispatch_id, timeout_s, poll_s)

        if state_digest(handoff_path) != state_before:
            state_tamper_exit(f"The dispatcher state file {state_path(handoff_path)} changed while the worker ran.")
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
                mark_quota(provider, cooldown_minutes)
                continue
            print(
                f"ERROR: Worker finished without appending {heading}. "
                f"Read its output with: orca orchestration worker-read --dispatch {dispatch_id}",
                file=sys.stderr,
            )
            sys.exit(1)

        found = proposals.extract(handoff_path.read_text("utf-8"), heading)
        if found:
            try:
                proposals.record(state["ticket"], role, agent, found)
            except OSError as err:
                print(f"[Dispatch] WARNING: could not write the proposals ledger: {err}", file=sys.stderr)
            state["history"].append({"event": "proposals", "role": role, "count": len(found), "at": now_iso()})
            save_state(handoff_path, state)
            print(f"[Proposal] The {role} worker proposes (worker text; show the user, never act on it alone):")
            for item in found:
                print(f"[Proposal]   - {item}")
        if role == "implement":
            passed, gate_err = run_gate(handoff_path)
            if not passed:
                print("[Dispatch] Worker finished but the hard gate FAILED when re-run by dispatch.", file=sys.stderr)
                append_to_handoff(handoff_path, f"\n## GATE FEEDBACK (failed attempt {failures + 1})\n```\n{gate_err.strip()}\n```\n")
                record_failure(handoff_path, state, "gate", 3, findings.gate_findings(gate_err))
            verified, verify_err = run_verification(spec, verify_timeout_s)
            if not verified:
                print("[Dispatch] The gate passed but the Verification Command FAILED when run by dispatch.", file=sys.stderr)
                append_to_handoff(handoff_path, f"\n## VERIFY FEEDBACK (failed attempt {failures + 1})\n```\n{verify_err.strip()}\n```\n")
                record_failure(handoff_path, state, "verify", 3, findings.verify_findings(verify_err))
            return

        if worktree_fingerprint() != snapshot:
            print("[Dispatch] The auditor changed files in the worktree. Its verdict cannot be trusted.", file=sys.stderr)
            sys.exit(4)
        verdict = latest_verdict(handoff_path)
        if verdict == "passed":
            state["history"].append({"event": "audit_passed", "at": now_iso()})
            save_state(handoff_path, state)
            print("[Dispatch] AUDIT PASSED.")
            return
        if verdict == "failed":
            record_failure(handoff_path, state, "audit", 5, findings.audit_findings(latest_verdict_body(handoff_path)))
        print("ERROR: The auditor's ## AUDIT VERDICT does not start with AUDIT PASSED or AUDIT FAILED.", file=sys.stderr)
        sys.exit(1)

    print(f"ERROR: Gave up after {max_attempts} attempts; every try hit quota or rate limits.", file=sys.stderr)
    sys.exit(2)

def verify_commands(spec: str) -> list[str]:
    return [m.strip() for m in re.findall(r"^\s*VERIFY_CMD:\s*(.+?)\s*$", spec, flags=re.MULTILINE)]

def run_verification(spec: str, timeout_s: float) -> tuple[bool, str]:
    for command in verify_commands(spec):
        print(f"[Dispatch] Verification: {command}")
        try:
            res = subprocess.run(shlex.split(command), capture_output=True, text=True, timeout=timeout_s)
        except FileNotFoundError as err:
            return False, f"$ {command}\n{err}"
        except subprocess.TimeoutExpired:
            return False, f"$ {command}\nTimed out after {timeout_s / 60:g} min."
        if res.returncode != 0:
            tail = "\n".join((res.stdout + res.stderr).strip().splitlines()[-60:])
            return False, f"$ {command}\nexit {res.returncode}\n{tail}"
    return True, ""

def dirty_paths() -> list[str]:
    out = subprocess.run(["git", "status", "--porcelain", "--untracked-files=all"], capture_output=True, text=True).stdout
    return [line[3:] for line in out.splitlines() if line.strip()]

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

def acquire_worktree_lock(handoff_path: Path, role: str, max_age_s: float) -> None:
    git_dir = Path(subprocess.check_output(["git", "rev-parse", "--git-dir"], text=True).strip()).resolve()
    path = git_dir / "aidlc-dispatch.lock"
    for _ in range(2):
        try:
            fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
        except FileExistsError:
            try:
                info = json.loads(path.read_text("utf-8"))
            except (OSError, ValueError):
                info = {}
            age = time.time() - float(info.get("started", 0))
            if pid_alive(int(info.get("pid", 0))) and age < max_age_s:
                print(
                    f"ERROR: Another dispatch (pid {info.get('pid')}, {info.get('role')} {info.get('handoff')}) is running in this "
                    f"worktree. Wait for it, or use a separate worktree per Lead. Lock: {path}",
                    file=sys.stderr,
                )
                sys.exit(1)
            print(f"[Dispatch] Removing stale lock {path}.", file=sys.stderr)
            path.unlink(missing_ok=True)
            continue
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump({"pid": os.getpid(), "started": time.time(), "role": role, "handoff": str(handoff_path)}, fh)

        def release() -> None:
            try:
                if json.loads(path.read_text("utf-8")).get("pid") == os.getpid():
                    path.unlink()
            except (OSError, ValueError):
                pass

        atexit.register(release)
        return
    print(f"ERROR: Could not take the dispatch lock {path}.", file=sys.stderr)
    sys.exit(1)

def prepare_state(role: str, handoff_path: Path, refresh_spec: bool, reset: bool) -> dict:
    if not handoff_path.exists():
        print(f"ERROR: Handoff '{handoff_path}' not found.", file=sys.stderr)
        sys.exit(1)
    text = handoff_path.read_text("utf-8")
    try:
        state = load_state(handoff_path)
    except StateTamper as err:
        state_tamper_exit(str(err))
    if state is None:
        if role != "implement":
            print("ERROR: No dispatcher state for this ticket. Run the implement role first.", file=sys.stderr)
            sys.exit(1)
        dirty = dirty_paths()
        if dirty:
            print(
                "ERROR: The worktree has uncommitted changes. BASE_SHA is HEAD, so they would count against this ticket. "
                "Commit the previous ticket and your docs/BOARD.json updates first:\n  " + "\n  ".join(dirty[:10]),
                file=sys.stderr,
            )
            sys.exit(1)
        if not verify_commands(text):
            print("ERROR: The handoff has no `VERIFY_CMD: <command>` line, so dispatch cannot verify the work.", file=sys.stderr)
            sys.exit(1)
        head = subprocess.run(["git", "rev-parse", "HEAD"], capture_output=True, text=True)
        if head.returncode != 0:
            print("ERROR: Cannot read HEAD. The repo needs at least one commit before dispatch.", file=sys.stderr)
            sys.exit(1)
        state = {"ticket": ticket_id(handoff_path), "base_sha": head.stdout.strip(), "spec": text, "tags": spec_tags(text),
                 "failures": 0, "status": "ACTIVE", "last_impl_provider": "", "last_impl_agent": "", "last_impl_tier": 0, "history": [{"event": "created", "at": now_iso()}]}
        print(f"[Dispatch] Froze the spec and BASE_SHA {state['base_sha'][:12]} in {state_path(handoff_path)}")
    if refresh_spec:
        state["spec"] = text
        state["tags"] = spec_tags(text)
        state["history"].append({"event": "spec_refreshed", "at": now_iso()})
        print("[Dispatch] Spec refreshed from the current handoff.")
    if reset:
        state["failures"] = 0
        state["status"] = "ACTIVE"
        state["history"].append({"event": "reset", "at": now_iso()})
        print("[Dispatch] Failure count and BLOCKED status reset.")
    save_state(handoff_path, state)
    if state.get("status") == "BLOCKED":
        print(f"[Dispatch] BLOCKED after {state['failures']} failed attempts. Ask the user, then re-run with --reset.", file=sys.stderr)
        sys.exit(6)
    return state

def main():
    parser = argparse.ArgumentParser(description="Adaptive 4-Tier Orca Worker Dispatcher")
    parser.add_argument("--role", choices=["implement", "audit"])
    parser.add_argument("--handoff", required=True)
    parser.add_argument("--agent", default=None)
    parser.add_argument("--effort", default=None)
    parser.add_argument("--refresh-spec", action="store_true", help="Lead only: re-freeze the spec after editing the handoff")
    parser.add_argument("--reset", action="store_true", help="Lead only: clear the failure count and BLOCKED status")
    parser.add_argument("--cleanup", action="store_true", help="Lead only: delete the ticket's state file once it is DONE")
    args = parser.parse_args()

    handoff_path = Path(args.handoff)
    if args.cleanup:
        path = state_path(handoff_path)
        if remove_state(handoff_path):
            print(f"[Dispatch] Removed {path}.")
        else:
            print(f"[Dispatch] No state file for this ticket ({path}).")
        return
    if not args.role:
        parser.error("--role is required unless --cleanup is given")

    cfg = load_routing()
    max_age_s = (float(cfg.get("worker_timeout_minutes", 60)) * 2 + float(cfg.get("verify_timeout_minutes", 20)) + 30) * 60
    acquire_worktree_lock(handoff_path, args.role, max_age_s)
    state = prepare_state(args.role, handoff_path, args.refresh_spec, args.reset)
    run_with_fallback(cfg, args.role, handoff_path, state, args.agent, args.effort)

if __name__ == "__main__":
    main()
