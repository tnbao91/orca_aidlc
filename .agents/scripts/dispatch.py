import argparse
import datetime
import json
import re
import subprocess
import sys
from pathlib import Path
from zoneinfo import ZoneInfo

ROUTING_FILE = Path(".agents/routing.json")

def load_routing() -> dict:
    return json.loads(ROUTING_FILE.read_text("utf-8"))

def parse_tag(text: str, key: str, default: str = "") -> str:
    match = re.search(rf"{key}:\s*([A-Za-z0-9_-]+)", text, re.IGNORECASE)
    return match.group(1) if match else default

def get_orca_quotas() -> dict[str, float]:
    for cmd in (["orca", "quota", "--json"], ["orca", "usage", "--json"]):
        res = subprocess.run(cmd, capture_output=True, text=True)
        if res.returncode == 0 and res.stdout.strip():
            try:
                data = json.loads(res.stdout)
                quotas: dict[str, float] = {}
                for provider, info in data.items():
                    if isinstance(info, (int, float)):
                        quotas[provider.lower()] = float(info)
                    elif isinstance(info, dict):
                        vals = [
                            float(v) for k, v in info.items()
                            if isinstance(v, (int, float)) and ("rem" in k.lower() or "pct" in k.lower() or "percent" in k.lower())
                        ]
                        if vals:
                            quotas[provider.lower()] = min(vals)
                return quotas
            except (json.JSONDecodeError, ValueError):
                continue
    return {}

def get_available_catalog(cfg: dict, excluded_providers: set[str]) -> list[dict]:
    providers_cfg = cfg["providers"]
    min_q = float(cfg.get("min_quota_percent", 20))
    live_quotas = get_orca_quotas()

    available = []
    for item in cfg["catalog"]:
        p_name = item["provider"]
        if not providers_cfg.get(p_name, False) or p_name in excluded_providers:
            continue
        if p_name in live_quotas and live_quotas[p_name] < min_q:
            continue
        available.append(item)

    if not available:
        available = [
            item for item in cfg["catalog"]
            if providers_cfg.get(item["provider"], False) and item["provider"] not in excluded_providers
        ]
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
    max_attempts = 4

    for attempt in range(max_attempts):
        candidates = get_available_catalog(cfg, excluded_providers)
        if not candidates:
            print("ERROR: All enabled providers exhausted or rate-limited.", file=sys.stderr)
            sys.exit(1)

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
            effort = (override_effort or parse_tag(spec, "IMPLEMENT_EFFORT", "") or effort).lower()
            provider = chosen["provider"]
            update_handoff_meta(handoff_path, "LAST_IMPL_PROVIDER", provider)

            task_prompt = (
                f"Read {handoff_path} and docs/ARCHITECTURE.md. If ## AUDIT FEEDBACK exists, fix ONLY those items. "
                "Otherwise execute all steps strictly within Allowed Files. Use .agents/scripts/media_gen.py if assets are needed. "
                "If VISUAL_REVIEW: REQUIRED is set, run Playwright E2E via .agents/scripts/e2e_runner.mjs saving video and screenshots "
                "to the ticket's evidence folder (even on failure). "
                f"Run the Verification Command AND `python3 .agents/scripts/check_slop.py --handoff {handoff_path} --base {base_sha}` "
                f"until BOTH exit with code 0, then append ## IMPLEMENTATION REPORT to {handoff_path}."
            )
            cmd = ["orca", "orchestration", "worker-start", "--agent", agent, "--var", f"effort={effort}", "--task", task_prompt]
        else:
            risk = parse_tag(spec, "RISK", "MEDIUM").upper()
            domain = parse_tag(spec, "DOMAIN", "BACKEND").upper()
            last_impl = parse_tag(spec, "LAST_IMPL_PROVIDER", "")
            target_tier = 1 if risk == "HIGH" else 2
            effort = "high" if risk == "HIGH" else "medium"

            chosen = pick_best_candidate(candidates, target_tier, domain, preferred, exclude_provider=last_impl or None)
            agent = override_agent or parse_tag(spec, "AUDIT_AGENT", "") or chosen["agent"]
            effort = (override_effort or parse_tag(spec, "AUDIT_EFFORT", "") or effort).lower()
            provider = chosen["provider"]

            task_prompt = (
                f"Read {handoff_path}, verify alignment with the latest versions of docs/PRD.md and docs/ARCHITECTURE.md, "
                "and inspect git diff ONLY for Allowed Files. Do NOT edit source code. Verify unit/regression test coverage, "
                "security hygiene, and visual screenshots/videos if present. "
                f"Append ## AUDIT VERDICT starting with AUDIT PASSED or AUDIT FAILED (with numbered fixes) to {handoff_path}."
            )
            cmd = ["orca", "orchestration", "worker-start", "--agent", agent, "--var", f"effort={effort}", "--isolated", "--task", task_prompt]

        print(f"[Dispatch] Attempt={attempt + 1} Role={role.upper()} -> Agent='{agent}' (effort={effort}) | {handoff_path.name}")
        start_res = subprocess.run(cmd, capture_output=True, text=True)
        wait_res = subprocess.run(["orca", "orchestration", "worker-wait"], capture_output=True, text=True) if start_res.returncode == 0 else start_res

        if start_res.returncode == 0 and wait_res.returncode == 0:
            if role == "implement" and not run_gate(handoff_path, base_sha):
                print("[Dispatch] Worker finished but the hard gate FAILED when re-run by dispatch.", file=sys.stderr)
                sys.exit(3)
            return

        combined_err = f"{start_res.stderr}\n{wait_res.stderr}".lower()
        if any(tok in combined_err for tok in ("quota", "rate limit", "429", "exceeded", "capacity")) and not override_agent:
            print(f"[Dispatch] Provider '{provider}' hit quota/rate limit. Auto-falling back...", file=sys.stderr)
            excluded_providers.add(provider)
            continue

        print(wait_res.stderr or start_res.stderr, file=sys.stderr)
        sys.exit(1)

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
