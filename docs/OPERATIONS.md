# Orca AI-DLC operations

## Setup and upgrades

Run these commands from the template checkout for a new or existing project,
and from the target project for health checks and upgrades.

| Command | Purpose |
| --- | --- |
| `python3 .agents/scripts/init.py ~/my-game` | Create a project, initialize Git and record the template source, ref and commit in `.agents/template.json`. |
| `python3 .agents/scripts/init.py ~/my-game --github` | Also create a private GitHub repository and push the initial project. |
| `python3 .agents/scripts/init.py --add ~/my-app` | Add the workflow to an existing project. Start with a clean checkout if it already uses Git. |
| `python3 .agents/scripts/init.py --check` | Check tools, agent CLIs and model availability. A failed check exits `1`. |
| `python3 .agents/scripts/init.py --check --fix` | Also remove unavailable routing entries and unsupported efforts. Review and commit the changes. |
| `python3 .agents/scripts/upgrade.py --diff` | Preview a template upgrade and inspect its diff. |
| `python3 .agents/scripts/upgrade.py --apply` | Apply the upgrade from a clean checkout after reviewing the plan. |

New projects fit routing to the available agents and models unless you pass
`--no-fix`. Both scripts accept `--from <path-or-url>` and `--ref <ref>`.
A local clone is enough to install from an offline template. Upgrades default
to the source and ref recorded at installation. Install the sidebar plugin
separately with `orca plugin install tnbao91/orca_aidlc`. Use
`orca plugin open tnbao91.aidlc --panel aidlc` to open it and
`orca plugin update tnbao91.aidlc` to update it.

After `init.py` or `--add`, open a Lead session and agree on the project
requirements. The installer copies the workflow. The Lead creates the
project's PRD, architecture and Board during inception. With `--add`,
the Lead uses any existing project docs as context. Setup recognizes the
installed workflow as soon as `.agents/routing.json` exists. The sidebar Board
loads tickets when the Lead writes `docs/BOARD.json`.

A direct Git clone contains Orca AI-DLC's own docs and backlog. To use that
checkout for a new project, tell the Lead during inception. Once you agree
on the requirements, the Lead writes the new project docs and starts a
fresh Board.

During `--add`, existing project files take precedence, including README and
LICENSE. During upgrade, the template updates its own files and preserves
project-owned README, LICENSE, PRD, architecture, board, learned-rule decisions
and `public/`. An edited template file uses a three-way merge when its base is
available. Conflicts leave a `<file>.upgrade-new` copy and exit `9`. Resolve
those files before committing. Routing and agent config upgrades only add new
top-level keys. Preset rules and `.gitignore` receive missing entries.

## Running tickets

[The Lead instructions](../AGENTS.md) define ticket scope, approvals and
release. From a clean feature checkout, run a standalone ticket with

```bash
python3 worker_guard.py --role implement --trust-verify --handoff .agents/handoff_s_abcdef_T-01.md
```

Provide at least one `VERIFY_CMD` in the handoff. Dispatch runs each line in
order without a shell. Put pipelines or shell expansion in a script and call
the script from the handoff. After a Lead edit to a frozen handoff, use
`--refresh-spec` to validate and freeze it again.

For a batch, commit the Board, keep the session's handoffs in the batch checkout
and register the repo with local Orca. Run from a clean feature branch.

```bash
python3 scheduler.py --session s_abcdef --jobs 3 --dry-run
python3 scheduler.py --session s_abcdef --jobs 3
python3 scheduler.py --session s_abcdef --resume
```

The dry run validates the plan and reports scope conflicts. The scheduler
reserves Allowed Files through integration and cleanup, so overlapping tickets
run in sequence. Each ticket starts from the latest integrated revision. If
Orca cannot see a ticket checkout, check the repo's external worktree visibility.
The scheduler verifies the combined result on the latest batch revision before
fast-forwarding the batch to one commit per ticket.

### Recovery and approvals

For a managed batch, keep using `scheduler.py --session s_abcdef --resume`
and add the corresponding option below. For standalone tickets, use the same
`worker_guard.py` command with the standalone option. Keep the retained
worktree, reports and logs available during recovery.

| State | Managed batch | Standalone |
| --- | --- | --- |
| Visual approval pending | After explicit user approval, add `--approve-visual T-01`. | Follow the visual review and close steps in [AGENTS.md](../AGENTS.md#3-construction). |
| Proposals pending | Record the user's decision, then resume. | Record the user's decision before cleanup. |
| Exit `10`, first assignment exhausted | Read both reports and, if escalating, add `--next-assignment T-01 --effort high`. | Add `--next-assignment --effort high` after the Lead decision. |
| Exit `6`, second assignment exhausted | Present all four outcomes. After explicit user approval, add `--approve-tier-one T-01 --agent astra --approval-ref user-msg-123`. | After the same approval, add `--approve-tier-one user-msg-123 --agent astra`. |
| Exit `1`, `2` or `9` | Resolve the operational, quota or credential issue and confirm worker ownership and disposition, then add `--retry T-01`. | Resolve the same issue and confirm worker disposition before retrying. |
| Exit `8`, spec validation failed | Fix the handoff in the ticket checkout and add `--retry T-01`. | Fix the handoff and use `--refresh-spec` if already frozen. |
| Exit `7`, state tamper | Stop and ask the user before any retry, reset or cleanup. | Stop and ask the user before any retry, reset or cleanup. |
| Integration or cleanup failed | Inspect the retained checkout and log, resolve the issue and add `--retry T-01` when the verified state permits it. | Inspect the verified changes and the cleanup error before proceeding. |

Escalate with a higher supported effort, a stronger model within Tiers 2–4,
or another Tier 2 model if the first assignment used Tier 2. Substitute
`--agent <name>` as appropriate. The Tier 1 example uses the configured
`astra` agent and a sample approval reference. Dispatch consumes the approval
before the launch call. An interruption, failed start or failed attempt leaves
the ticket blocked after that single launch authorization.

`--legacy-workflow` selects review, implement and audit for a new batch.
Existing checkpoints retain their workflow. In legacy mode, exits `3` and `5`
report counted implementation verification and audit failures, respectively.
Exit `4` reports unexpected edits by a reviewer or auditor. Inspect the changes
before proceeding. Legacy exit `6` requires approval before resetting the
failure count. In a managed batch use `--retry T-01 --reset T-01` after approval.

### Inbox and proposals

List proposals with
`python3 .agents/scripts/proposals.py --ticket s_abcdef_T-01`. Record each user
decision with `--decide <id> --decision accepted|rejected --note "<decision>"`.
Run `python3 .agents/scripts/learn_rules.py` for recurring failures and follow
the Lead approval process before recording a rule decision.

`python3 inbox.py list` returns the current checkout's canonical root, branch,
items, decisions and scheduler checkpoints. Use that snapshot when submitting
`decide --json-input`. The matching Orca Lead can `bind` a session and `flush`
queued decisions. If delivery is uncertain, inspect the Lead mailbox before
using `reconcile`. Use `update` for progress and include a reachable commit and
verification result when recording an applied change. See
[`inbox.py`](../inbox.py) and [the plugin protocol](../plugin/protocol.ts) for
the CLI and payload contracts.

## Routing and checks

- [`.orca/config.json`](../.orca/config.json) entries name the Orca agent, exact model ID, provider
  and supported efforts. Check the local catalog with
  `orca agent installed --json` and `orca agent models --json`.
- [Routing settings](../.agents/routing.json) define the available providers,
  tier catalog, complexity mapping, quota thresholds and timeouts.
  Dispatch tries subscription providers before configured pay-as-you-go
  providers. Normal routing and overrides stay within Tiers 2–4.
- Provider cooldowns distinguish quota and credentials. After resolving the
  cause, use Board → System Status → Clear Cooldown or run
  `python3 .agents/scripts/dispatch.py --clear-cooldown <provider>`.
- The hard gate checks the diff against the frozen base for allowed scope,
  protected paths, line budget, banned patterns, assertion removals and
  required visual evidence. Assertion replacements require exact baseline
  matches in the Lead-reviewed frozen spec and at least as many added
  assertions. Presets add their own rules and verification commands.
- [CI](../.github/workflows/ci.yml) rejects committed handoff, review and
  evidence files, runs the gate, scheduler, worker guard and Inbox tests, and
  checks the Orca plugin when its manifest is present. Project and preset checks
  depend on the files present and changed. Keep secrets in the environment or an
  ignored `.env`. Use branch protection and review for publication. Workers
  run as your OS user, and the diff gate only checks files visible to Git.

## Status and diagnostics

| Command | Output |
| --- | --- |
| `python3 .agents/scripts/board.py --text` | Status from the current Board and local dispatch state. Use `--open` for the HTML view. |
| `python3 .agents/scripts/model_ledger.py` | Model runs, timing and outcomes. Use `--role`, `--ticket` or `--since` to filter, and `--rows` for raw records. Usage and costs depend on what Orca reports. |
| `python3 .agents/scripts/orca_replay.py --list` | Local dispatch recordings. Use `--check <recording>` to verify parsing and `--shapes <recording>` to inspect reply keys. |
| `python3 .agents/scripts/find_bad_ticket.py --cmd "npm test"` | First failing ticket commit between the base and HEAD. Use `--base` to override the base, `--setup "npm ci"` to prepare temporary worktrees, and `--runs 2` to repeat checks. |

Handoffs, review notes and screenshots or videos are ignored under `.agents/`.
Git's common directory holds scheduler checkpoints, logs, receipts and
worktrees in `aidlc-scheduler/<session>/`, dispatch state and model runs in
`aidlc-state/`, and the decision queue in `aidlc-inbox/`.

After an interruption, resume the same scheduler session so it can consume
completed receipts and reconcile publication. If a receipt is missing, check
the role log and Orca to see whether the original role is still running.
Investigate changed batch HEAD or uncertain checkout ownership before retrying.
Dispatch recordings are redacted and can still contain worker output and code.
Review a recording before sharing it.
