"""aidlc init: start a project from the Orca AI-DLC template in one command, and check this machine.

    curl -fsSL https://raw.githubusercontent.com/tnbao91/orca_aidlc/main/.agents/scripts/init.py | python3 - ~/my-game
    python3 .agents/scripts/init.py ~/my-game        # the same from a clone of the template
    python3 .agents/scripts/init.py --add ~/old-app  # add the workflow to a project that already exists
    python3 .agents/scripts/init.py --check          # inside a project: check tools, agents, models and the git remote again

A new project gets the reusable template files (no template history), a git repository with one commit,
.agents/template.json (so upgrade.py can merge later template versions), and a check of git, gh, Python and
Orca. The Lead writes the project specification and board after agreeing on requirements with the user.
Agents and models that `orca agent installed` and `orca agent models` show as missing on this machine are
taken out of routing in a second commit, so dispatch never picks a model it cannot start. Model ids are only
ever removed, never guessed. --no-fix leaves routing as the template has it.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

sys.dont_write_bytecode = True

DEFAULT_SOURCE = "https://github.com/tnbao91/orca_aidlc"
DEFAULT_REF = "main"
RECORD = Path(".agents/template.json")
ROUTING = Path(".agents/routing.json")
ORCA_CONFIG = Path(".orca/config.json")
PROJECT_OWNED = {"README.md", "LICENSE"}
SOURCE_PROJECT_DOCS = {
    "docs/PRD.md",
    "docs/ARCHITECTURE.md",
    "docs/BOARD.json",
    "docs/learned_rules.json",
}
PLUGIN_SKIP_FILES = {"orca-plugin.json", "tsconfig.json"}
PLUGIN_SKIP_PREFIXES = ("plugin/",)
EXIT_CONFLICT = 9


def say(msg: str = "") -> None:
    print(msg, flush=True)


def run(cmd: list[str], cwd: Path | None = None, timeout: int = 120) -> subprocess.CompletedProcess:
    return subprocess.run(cmd, cwd=cwd, capture_output=True, text=True, timeout=timeout)


def git(*args: str, cwd: Path | None = None) -> str:
    res = subprocess.run(["git", *args], cwd=cwd, capture_output=True)
    if res.returncode != 0:
        raise SystemExit(f"ERROR: git {' '.join(args)} failed: {res.stderr.decode(errors='replace').strip()}")
    return res.stdout.decode("utf-8", errors="replace")


def first_line(text: str) -> str:
    lines = [ln.strip() for ln in (text or "").splitlines() if ln.strip()]
    return lines[0] if lines else ""


class Template:
    """The template's files at one commit, fetched without its history."""

    def __init__(self, source: str, ref: str, workdir: Path):
        self.source = str(Path(source).expanduser().resolve()) if Path(source).expanduser().exists() else source
        self.ref = ref
        self.dir = workdir / "template.git"
        git("init", "-q", "--bare", str(self.dir))
        say(f"[Init] Fetching the template from {self.source} ({ref}) ...")
        git("fetch", "-q", "--depth", "1", self.source, ref, cwd=self.dir)
        self.commit = git("rev-parse", "FETCH_HEAD", cwd=self.dir).strip()
        self.files: dict[str, tuple[str, str]] = {}
        for line in git("ls-tree", "-r", "--full-tree", self.commit, cwd=self.dir).splitlines():
            meta, path = line.split("\t", 1)
            mode, kind, blob = meta.split()
            if (
                kind == "blob"
                and mode in ("100644", "100755")
                and path != str(RECORD)
                and path not in SOURCE_PROJECT_DOCS
                and path not in PLUGIN_SKIP_FILES
                and not path.startswith(PLUGIN_SKIP_PREFIXES)
            ):
                self.files[path] = (mode, blob)

    def read(self, path: str) -> bytes:
        res = subprocess.run(["git", "cat-file", "blob", self.files[path][1]], cwd=self.dir, capture_output=True)
        if res.returncode != 0:
            raise SystemExit(f"ERROR: cannot read {path} from the template")
        return res.stdout

    def write(self, path: str, target: Path) -> None:
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(self.read(path))
        if self.files[path][0] == "100755":
            target.chmod(target.stat().st_mode | 0o111)


def is_git_repo(path: Path) -> bool:
    res = subprocess.run(["git", "rev-parse", "--show-toplevel"], cwd=path, capture_output=True, text=True)
    return res.returncode == 0 and Path(res.stdout.strip()).resolve() == path.resolve()


def git_init(path: Path) -> None:
    git("-c", "init.defaultBranch=main", "init", "-q", cwd=path)


def commit(path: Path, message: str) -> bool:
    git("add", "-A", cwd=path)
    if not git("status", "--porcelain", cwd=path).strip():
        return True
    res = subprocess.run(["git", "commit", "-q", "-m", message], cwd=path, capture_output=True, text=True)
    if res.returncode != 0:
        say(f"[Init] Could not commit: {first_line(res.stderr)}")
        if "identity" in res.stderr or "user.email" in res.stderr:
            say('[Init] Tell git who you are, then commit:  git config --global user.name "Your Name"; '
                'git config --global user.email you@example.com; git commit -m "' + message + '"')
        return False
    return True


def write_record(root: Path, tpl: Template) -> None:
    data = {"source": tpl.source, "ref": tpl.ref, "commit": tpl.commit}
    (root / RECORD).parent.mkdir(parents=True, exist_ok=True)
    (root / RECORD).write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")


def copy_new(tpl: Template, root: Path) -> None:
    for path in sorted(tpl.files):
        tpl.write(path, root / path)


def copy_into_existing(tpl: Template, root: Path) -> tuple[list[str], list[str]]:
    """Adds template files without overwriting the project's own. Returns (kept, conflicts)."""
    kept, conflicts = [], []
    for path in sorted(tpl.files):
        target = root / path
        if not target.exists():
            tpl.write(path, target)
            continue
        new = tpl.read(path)
        local = target.read_bytes()
        if local == new:
            continue
        if path in PROJECT_OWNED:
            kept.append(path)
        elif path == ".gitignore":
            have = set(local.decode("utf-8", errors="replace").splitlines())
            missing = [ln for ln in new.decode("utf-8", errors="replace").splitlines() if ln.strip() and ln not in have]
            text = local.decode("utf-8", errors="replace")
            if missing:
                text += ("" if text.endswith("\n") or not text else "\n") + "\n".join(missing) + "\n"
                target.write_text(text, encoding="utf-8")
        else:
            Path(f"{target}.upgrade-new").write_bytes(new)
            conflicts.append(path)
    return kept, conflicts


class Report:
    def __init__(self) -> None:
        self.fails: list[str] = []
        self.warns: list[str] = []

    def ok(self, msg: str) -> None:
        say(f"  ok    {msg}")

    def warn(self, msg: str) -> None:
        self.warns.append(msg)
        say(f"  warn  {msg}")

    def fail(self, msg: str) -> None:
        self.fails.append(msg)
        say(f"  FAIL  {msg}")

    def info(self, msg: str) -> None:
        say(f"        {msg}")


def orca_json(args: list[str], cwd: Path) -> tuple[object | None, str]:
    try:
        res = run(["orca", *args, "--json"], cwd=cwd, timeout=60)
    except FileNotFoundError:
        return None, "the orca command was not found"
    except subprocess.TimeoutExpired:
        return None, f"`orca {' '.join(args)}` did not answer within 60 s"
    if res.returncode != 0:
        return None, f"`orca {' '.join(args)}` failed: {first_line(res.stderr) or first_line(res.stdout)}"
    try:
        data = json.loads(res.stdout)
    except ValueError:
        return None, f"`orca {' '.join(args)} --json` did not print JSON"
    if isinstance(data, dict) and data.get("ok") is False:
        return None, f"`orca {' '.join(args)}` answered with an error: {data.get('error', '')}"
    return (data.get("result", data) if isinstance(data, dict) else data), ""


def parse_installed(result: object) -> set[str] | None:
    items = result.get("agents") if isinstance(result, dict) else result
    if not isinstance(items, list):
        return None
    ids = {a.get("id") for a in items if isinstance(a, dict) and a.get("id")}
    ids |= {a for a in items if isinstance(a, str)}
    return ids


def parse_models(result: object) -> dict[str, dict[str, set[str] | None]] | None:
    """agent id -> model id -> supported efforts (None when Orca does not know them)."""
    if isinstance(result, dict) and isinstance(result.get("agents"), list):
        result = result["agents"]
    if not isinstance(result, list):
        return None
    out: dict[str, dict[str, set[str] | None]] = {}
    for item in result:
        if not isinstance(item, dict) or not item.get("agent") or not isinstance(item.get("models"), list):
            continue
        models: dict[str, set[str] | None] = {}
        for m in item["models"]:
            if not isinstance(m, dict) or not m.get("id"):
                continue
            efforts = {e.get("value") for e in m.get("efforts") or [] if isinstance(e, dict) and e.get("value")}
            known = bool(efforts) and m.get("effortsKnown") is not False
            for key in {m["id"], m.get("resolvedModel")} - {None}:
                models.setdefault(key, efforts if known else None)
        out[item["agent"]] = models
    return out


def check_tools(rep: Report, root: Path) -> None:
    v = sys.version_info
    if v >= (3, 10):
        rep.ok(f"Python {v.major}.{v.minor}")
    else:
        rep.fail(f"Python {v.major}.{v.minor}: the scripts need 3.10 or newer (on a Mac: brew install python)")
    if shutil.which("git"):
        rep.ok("git")
    else:
        rep.fail("git is not installed")
    if not shutil.which("gh"):
        rep.warn("GitHub CLI `gh` is not installed: the Lead opens pull requests with it (https://cli.github.com)")
    else:
        try:
            signed_in = run(["gh", "auth", "status"], cwd=root, timeout=30).returncode == 0
        except subprocess.TimeoutExpired:
            signed_in = False
        if signed_in:
            rep.ok("gh, signed in")
        else:
            rep.warn("gh is installed but not signed in: run `gh auth login`")
    if shutil.which("node"):
        rep.ok("node (for the playable preset and VISUAL_REVIEW tickets)")
    else:
        rep.info("node is not installed; only the playable preset and VISUAL_REVIEW tickets need it")


def check_remote(rep: Report, root: Path) -> None:
    res = run(["git", "remote"], cwd=root)
    if res.returncode != 0:
        rep.warn(f"could not read git remotes: {first_line(res.stderr)}")
    elif res.stdout.strip():
        rep.ok(f"git remote {res.stdout.split()[0]} (the Lead opens the batch PR there)")
    else:
        rep.warn("no git remote: the Lead opens each batch PR with `gh pr create`, which needs one. Add it before the "
                 f"first batch: gh repo create {root.name} --private --source . --push (or git remote add origin <url>)")


AGENT_TO_PROVIDER = {"claude": "anthropic", "codex": "openai", "antigravity": "google"}
VENDOR_PREFIXES = {"claude", "gpt", "gemini", "openai", "anthropic", "google", "pro"}
VERSION_TOKEN_RE = re.compile(r"^(?:v?\d+(?:\.\d+)*|\d{8}|preview|latest)$")


def extract_model_version(model_id: str) -> tuple[int, ...]:
    nums: list[int] = []
    for part in re.split(r"[-_/]", model_id.lower()):
        cleaned = part[1:] if part.startswith("v") and len(part) > 1 and part[1].isdigit() else part
        if re.fullmatch(r"\d{8}", cleaned):
            continue
        if re.fullmatch(r"\d+(?:\.\d+)*", cleaned):
            nums.extend(int(seg) for seg in cleaned.split("."))
    return tuple(nums)


def model_family_alias(model_id: str) -> str:
    raw = re.sub(r"^[^/]+/", "", model_id.lower())
    tokens = [t for t in re.split(r"[-_]+", raw) if t]
    words = [t for t in tokens if not VERSION_TOKEN_RE.match(t) and t not in VENDOR_PREFIXES]
    if words:
        return "-".join(words)
    non_ver = [t for t in tokens if not VERSION_TOKEN_RE.match(t)]
    return "-".join(non_ver) if non_ver else re.sub(r"[^a-z0-9-]+", "-", raw)


def infer_tier(model_id: str) -> int:
    lower = model_id.lower()
    if any(k in lower for k in ("fable", "astra", "carbon", "orchestrator")):
        return 1
    if any(k in lower for k in ("opus", "sol", "neon")):
        return 2
    if any(k in lower for k in ("sonnet", "terra", "hydrogen")):
        return 3
    if any(k in lower for k in ("haiku", "luna", "helium", "mini", "flash")):
        return 4
    return 2


def is_native_model(orca_agent: str, model_id: str) -> bool:
    lower = model_id.lower()
    if orca_agent == "antigravity" and (
        lower.startswith("claude-") or lower.startswith("gpt-") or "orchestrator" in lower
    ):
        return False
    return True


def latest_models_by_family(
    orca_agent: str, known: dict[str, set[str] | None]
) -> dict[str, tuple[str, set[str] | None, tuple[int, ...]]]:
    best: dict[str, tuple[str, set[str] | None, tuple[int, ...]]] = {}
    for model_id, efforts in known.items():
        if not is_native_model(orca_agent, model_id):
            continue
        family = model_family_alias(model_id)
        ver = extract_model_version(model_id)
        prev = best.get(family)
        if prev is None or ver > prev[2] or (ver == prev[2] and len(model_id) > len(prev[0])):
            best[family] = (model_id, efforts, ver)
    return best


def check_agents(rep: Report, root: Path) -> dict:
    """Checks every agent routing can pick. Returns what --fix may change."""
    plan: dict = {"remove": [], "efforts": {}, "lead": None, "providers_off": [], "upgrade": {}, "add": {}}
    try:
        routing = json.loads((root / ROUTING).read_text("utf-8"))
        orca_cfg = json.loads((root / ORCA_CONFIG).read_text("utf-8"))
    except (OSError, ValueError) as exc:
        rep.fail(f"cannot read {ROUTING} or {ORCA_CONFIG}: {exc}")
        return plan
    agents = orca_cfg.get("orchestration", {}).get("agents", {})
    lead = orca_cfg.get("orchestration", {}).get("defaultLead")

    if not shutil.which("orca"):
        rep.fail("Orca is not installed or not on PATH (https://orca.dev); agent and model checks skipped")
        return plan
    installed_raw, err1 = orca_json(["agent", "installed"], root)
    models_raw, err2 = orca_json(["agent", "models"], root)
    installed = parse_installed(installed_raw) if installed_raw is not None else None
    models = parse_models(models_raw) if models_raw is not None else None
    if installed is None:
        rep.fail(f"cannot list Orca agents: {err1 or 'unexpected JSON shape'}; agent and model checks skipped")
        return plan
    if models is None:
        rep.warn(f"cannot list Orca models: {err2 or 'unexpected JSON shape'}; model ids not checked")
    rep.ok("orca, agents: " + (", ".join(sorted(installed)) or "none"))

    enabled = {p for p, on in routing.get("providers", {}).items() if on}
    usable: dict[str, dict] = {}
    for item in routing.get("catalog", []):
        name, provider = item.get("agent"), item.get("provider")
        if provider not in enabled:
            continue
        entry = agents.get(name, {})
        orca_agent, model = entry.get("orca_agent"), entry.get("model")
        if not orca_agent or not model:
            rep.warn(f"{name}: no orca_agent/model in {ORCA_CONFIG}; dispatch skips it")
            continue
        if orca_agent not in installed:
            rep.warn(f"{name}: Orca agent '{orca_agent}' is not installed")
            plan["remove"].append(name)
            continue
        known = (models or {}).get(orca_agent)
        latest_map = latest_models_by_family(orca_agent, known) if known else {}
        if known is not None and model not in known:
            family = model_family_alias(model)
            replacement = latest_map.get(family)
            if replacement is not None and replacement[2] > extract_model_version(model):
                new_model, new_efforts, _ = replacement
                rep.warn(f"{name}: model '{model}' replaced by newer '{new_model}' for {orca_agent}")
                plan["upgrade"][name] = {"model": new_model, "efforts": sorted(new_efforts) if new_efforts else None}
                usable[name] = item
                continue
            ids = sorted(k for k in known if "-" in k)[:8]
            rep.warn(f"{name}: model '{model}' is not in `orca agent models` for {orca_agent}"
                     + (f" (it lists {', '.join(ids)})" if ids else ""))
            plan["remove"].append(name)
            continue
        if known is not None:
            family = model_family_alias(model)
            replacement = latest_map.get(family)
            if replacement is not None and replacement[2] > extract_model_version(model):
                new_model, new_efforts, _ = replacement
                rep.info(f"{name}: newer model '{new_model}' available (currently '{model}')")
                plan["upgrade"][name] = {"model": new_model, "efforts": sorted(new_efforts) if new_efforts else None}
        supported = known.get(model) if known else None
        listed = [e for e in entry.get("efforts", []) if isinstance(e, str)]
        if supported is not None and listed and not set(listed) <= supported and name not in plan["upgrade"]:
            extra = [e for e in listed if e not in supported]
            rep.warn(f"{name}: {model} does not support effort {', '.join(extra)}")
            keep = [e for e in listed if e in supported]
            if keep:
                plan["efforts"][name] = keep
        if known is None and models is not None:
            rep.warn(f"{name}: Orca listed no models for {orca_agent}, so '{model}' is unchecked")
        usable[name] = item

    if models is not None:
        existing_aliases = {i.get("agent") for i in routing.get("catalog", [])}
        existing_pairs = {
            (agents.get(i.get("agent"), {}).get("orca_agent"), model_family_alias(agents.get(i.get("agent"), {}).get("model", "")))
            for i in routing.get("catalog", [])
            if agents.get(i.get("agent"), {}).get("model")
        }
        for orca_agent, provider in AGENT_TO_PROVIDER.items():
            if orca_agent not in installed or provider not in enabled:
                continue
            known = models.get(orca_agent)
            if not known:
                continue
            for family, (model_id, efforts, _ver) in latest_models_by_family(orca_agent, known).items():
                if (orca_agent, family) in existing_pairs or family in existing_aliases:
                    continue
                eff_list = sorted(efforts) if efforts else ["low", "medium", "high"]
                plan["add"][family] = {
                    "provider": provider,
                    "orca_agent": orca_agent,
                    "model": model_id,
                    "efforts": eff_list,
                    "tier": infer_tier(model_id),
                }
                usable[family] = {"agent": family, "provider": provider, "tier": infer_tier(model_id)}
                rep.info(f"{family}: new model '{model_id}' detected for {orca_agent}")

    providers = sorted({i["provider"] for i in usable.values()})
    if not providers:
        rep.fail("no agent in routing can run on this machine")
        return {"remove": [], "efforts": {}, "lead": "", "providers_off": []}
    for p in sorted(enabled - set(providers)):
        if any(i.get("provider") == p for i in routing.get("catalog", [])):
            plan["providers_off"].append(p)
    rep.ok(f"{len(usable)} agents usable from {len(providers)} provider(s): {', '.join(providers)}")
    tiers: dict[int, set[str]] = {}
    for i in usable.values():
        tiers.setdefault(int(i.get("tier", 0)), set()).add(i["provider"])
    rep.info("by tier: " + "; ".join(f"{t}: {', '.join(sorted(ps))}" for t, ps in sorted(tiers.items())))
    if len(providers) < 2:
        rep.warn("only one provider: audits and retries use another model of the same company, a weaker check")
    if lead and lead in usable:
        rep.ok(f"Lead agent: {lead}")
    elif usable:
        pick = min(usable.values(), key=lambda i: (abs(int(i.get("tier", 2)) - 2), list(usable).index(i["agent"])))
        rep.warn(f"Lead agent '{lead}' cannot run here; '{pick['agent']}' can")
        plan["lead"] = pick["agent"]
    return plan


def apply_fix(root: Path, plan: dict) -> list[str]:
    changes: list[str] = []
    if not (plan["remove"] or plan["efforts"] or plan["lead"] or plan["providers_off"] or plan.get("upgrade") or plan.get("add")):
        return changes
    routing = json.loads((root / ROUTING).read_text("utf-8"))
    orca_cfg = json.loads((root / ORCA_CONFIG).read_text("utf-8"))
    if plan["remove"]:
        routing["catalog"] = [i for i in routing.get("catalog", []) if i.get("agent") not in plan["remove"]]
        changes.append(f"took {', '.join(plan['remove'])} out of routing")
    for p in plan["providers_off"]:
        routing.setdefault("providers", {})[p] = False
        changes.append(f"switched provider {p} off")
    agents = orca_cfg.setdefault("orchestration", {}).setdefault("agents", {})
    for name, upg in plan.get("upgrade", {}).items():
        if name in agents:
            agents[name]["model"] = upg["model"]
            if upg.get("efforts"):
                agents[name]["efforts"] = upg["efforts"]
            changes.append(f"upgraded {name} to {upg['model']}")
    for name, added in plan.get("add", {}).items():
        agents[name] = {
            "provider": added["provider"],
            "orca_agent": added["orca_agent"],
            "model": added["model"],
            "efforts": added["efforts"],
        }
        routing.setdefault("catalog", []).append({"agent": name, "provider": added["provider"], "tier": added["tier"]})
        changes.append(f"added {name} ({added['model']})")
    if plan.get("add"):
        routing["catalog"].sort(key=lambda i: (int(i.get("tier", 9)), str(i.get("provider", "")), str(i.get("agent", ""))))
    for name, keep in plan["efforts"].items():
        agents[name]["efforts"] = keep
        changes.append(f"set {name} efforts to {', '.join(keep)}")
    if plan["lead"]:
        orca_cfg["orchestration"]["defaultLead"] = plan["lead"]
        changes.append(f"set the Lead agent to {plan['lead']}")
    (root / ROUTING).write_text(json.dumps(routing, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    (root / ORCA_CONFIG).write_text(json.dumps(orca_cfg, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    return changes


def run_checks(root: Path, fix: bool) -> tuple[Report, list[str]]:
    say("[Init] Checking this machine:")
    rep = Report()
    check_tools(rep, root)
    plan = check_agents(rep, root)
    changes = apply_fix(root, plan) if fix else []
    if not fix and any(plan.values()):
        say("[Init] To take what cannot run here out of routing: python3 .agents/scripts/init.py --check --fix")
    return rep, changes


def next_steps(root: Path, rep: Report, github: bool) -> None:
    lead = "the Lead"
    try:
        lead = json.loads((root / ORCA_CONFIG).read_text("utf-8"))["orchestration"]["defaultLead"]
    except (OSError, ValueError, KeyError):
        pass
    say("")
    if rep.fails:
        say("Fix the FAIL lines above before the first ticket, then run: python3 .agents/scripts/init.py --check")
    say("Next:")
    say(f"  1. Open {root} in Orca and start a Lead session ({lead}).")
    say("  2. Tell it what to build. The Lead asks about requirements and uses your answers "
        "to create or update the PRD, architecture and ticket board.")
    say("  After the Lead prepares the board: python3 .agents/scripts/board.py --watch 10")
    if not github:
        has_remote = bool(subprocess.run(["git", "remote"], cwd=root, capture_output=True, text=True).stdout.strip())
        if not has_remote:
            say(f"  On GitHub (for pull requests): gh repo create {root.name} --private --source . --push")


def create_github(root: Path) -> None:
    if not shutil.which("gh"):
        say("[Init] Skipped GitHub: gh is not installed.")
        return
    res = run(["gh", "repo", "create", root.name, "--private", "--source", str(root), "--push"], cwd=root, timeout=300)
    if res.returncode == 0:
        say(f"[Init] Created the private GitHub repository {root.name} and pushed. Protect main there "
            "(required review and the verify check).")
    else:
        say(f"[Init] gh repo create failed: {first_line(res.stderr)}")


def main() -> None:
    parser = argparse.ArgumentParser(prog="init.py", description="Start a project from the Orca AI-DLC template, or check this machine")
    parser.add_argument("folder", nargs="?", help="The new project's folder (with --add: the existing project; with --check: default .)")
    parser.add_argument("--add", action="store_true", help="Add the template to a project that already has files; never overwrites them")
    parser.add_argument("--check", action="store_true", help="Only check tools, agents and models for the project in FOLDER")
    parser.add_argument("--fix", action="store_true", help="With --check: take agents and models that cannot run here out of routing")
    parser.add_argument("--no-fix", action="store_true", help="When creating: leave routing as the template has it")
    parser.add_argument("--github", action="store_true", help="Also create a private GitHub repository with gh and push")
    parser.add_argument("--from", dest="source", default=DEFAULT_SOURCE, help=f"Template repo URL or local path (default {DEFAULT_SOURCE})")
    parser.add_argument("--ref", default=DEFAULT_REF, help=f"Template branch, tag or commit (default {DEFAULT_REF})")
    args = parser.parse_args()

    if args.check:
        root = Path(args.folder or ".").expanduser().resolve()
        if not (root / ROUTING).is_file():
            raise SystemExit(f"ERROR: {root} has no {ROUTING}; run --check inside a project made from the template.")
        rep, changes = run_checks(root, args.fix)
        check_remote(rep, root)
        if changes:
            say("[Init] Changed: " + "; ".join(changes) + ". Review with `git diff` and commit.")
        sys.exit(1 if rep.fails else 0)

    if not args.folder:
        parser.error("give the new project's folder, for example: init.py ~/my-game")
    if sys.version_info < (3, 10):
        raise SystemExit(f"ERROR: Python {sys.version_info.major}.{sys.version_info.minor} is too old; the workflow needs 3.10 or newer.")
    if not shutil.which("git"):
        raise SystemExit("ERROR: git is not installed.")
    root = Path(args.folder).expanduser().resolve()
    existing = root.exists() and any(p.name != ".DS_Store" for p in root.iterdir())
    if existing and not args.add:
        raise SystemExit(f"ERROR: {root} is not empty. Pick a new folder, or pass --add to add the workflow to this project.")
    if existing and is_git_repo(root) and git("status", "--porcelain", "--untracked-files=all", cwd=root).strip():
        raise SystemExit(f"ERROR: {root} has uncommitted changes. Commit or stash them first, so the workflow arrives as one commit.")
    if existing and (root / ROUTING).exists():
        raise SystemExit(f"ERROR: {root} already has the workflow. Use .agents/scripts/upgrade.py to update it.")

    root.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory() as work:
        tpl = Template(args.source, args.ref, Path(work))
        if existing:
            kept, conflicts = copy_into_existing(tpl, root)
        else:
            copy_new(tpl, root)
            kept, conflicts = [], []
        write_record(root, tpl)
    say(f"[Init] Copied {len(tpl.files)} template files ({tpl.commit[:12]}) into {root}")
    if kept:
        say("[Init] Kept your own " + ", ".join(kept) + "; the template's versions are in the template repository.")
    if not is_git_repo(root):
        git_init(root)
    if conflicts:
        say(f"[Init] {len(conflicts)} file(s) already exist with other content; yours are unchanged and the template's "
            "versions are next to them as <file>.upgrade-new:")
        for c in conflicts:
            say(f"         {c}")
        say("[Init] Merge them by hand (AGENTS.md is the Lead's instructions), delete the .upgrade-new files, then commit.")
        sys.exit(EXIT_CONFLICT)
    committed = commit(root, "chore: add Orca AI-DLC from template " + tpl.commit[:12])
    say("")
    rep, changes = run_checks(root, not args.no_fix)
    if changes:
        say("[Init] Matched routing to this machine: " + "; ".join(changes) + ".")
        if committed:
            commit(root, "chore: match agents and models to this machine")
    if args.github and committed:
        create_github(root)
    next_steps(root, rep, args.github)


if __name__ == "__main__":
    main()
