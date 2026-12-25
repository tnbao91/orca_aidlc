# Orca AI-DLC

A multi-agent development workflow that runs on [Orca](https://orca.dev). One **Lead** agent talks with you, writes specs and tickets, and never writes production code itself. Every ticket goes to an **implementer** worker and then to an **auditor** worker from a different provider. A deterministic **hard gate** (`check_slop.py`) checks the diff between them, and `dispatch.py` re-runs the gate itself after each implementer.

The repository is a template. The Lead fills in `docs/PRD.md`, `docs/ARCHITECTURE.md` and `docs/BOARD.json` for your project.

## Quick start

```bash
curl -fsSL https://raw.githubusercontent.com/tnbao91/orca_aidlc/main/.agents/scripts/init.py | python3 - ~/my-game
```

Then open `~/my-game` in Orca, start a Lead session and tell it what to build. The command prints anything your machine still needs. [Setup](#setup) has the options, including adding the workflow to a project you already have.

## Orca plugin

This repository also ships a native **Orca AI-DLC** sidebar plugin (`orca-plugin.json` + `plugin/`), so you can manage your board, model ledger, provider usage, routing, inbox approvals and project setup directly inside Orca without running CLI commands. (`init.py` and `upgrade.py` automatically skip `orca-plugin.json`, `tsconfig.json` and `plugin/` so user projects stay clean.)

### Install

Make sure plugins are enabled in Orca (**Settings → Plugins → Turn on plugins**), then install directly from GitHub:

```bash
orca plugin install tnbao91/orca_aidlc
```

Because the plugin runs a local Node worker (`trusted-worker`) to read your workspace files and run the workflow scripts, Orca will print the requested capabilities and a fingerprint first. Review the list and re-run with the `--approve` command Orca prints:

```bash
orca plugin install tnbao91/orca_aidlc --approve <fingerprint>
```

### Open & update

- Open the **Orca AI-DLC** panel from Orca's sidebar, click the **`AI-DLC`** status bar item, or run:
  ```bash
  orca plugin open tnbao91.aidlc --panel aidlc
  ```
- Update to the latest version later:
  ```bash
  orca plugin update tnbao91.aidlc
  ```
- Uninstall:
  ```bash
  orca plugin uninstall tnbao91.aidlc
  ```

### Tabs

| Tab | What it does |
| --- | --- |
| **Board** | Ticket counts (`Running`, `Needs you`, `Waiting Lead`, `Pending`, `Done`), **Dispatch Cooldowns** with one-click **Clear Cooldown**, compact **Model Ledger** (`Model`, `Runs`, `R/I/A`, `Time`) with Role/Date filters, **Quick Health** (`init.py --check`), and one-click open for handoff, review and evidence files. |
| **Usage** | Live subscription quota from `orca account list --json`, grouped into **Active Quota** and **No Quota Reported**, hiding uninstalled CLIs by default (**Show uninstalled** switch). |
| **Routing** | Visual editor for `.agents/routing.json` and `.orca/config.json`: toggle providers (`subscription` / `payg`), **Sync Latest Models** (auto-detects the highest version per model family from `orca agent models --json`), **Add / Update** or **Remove** models, and edit complexity tiers, spec review and timeouts. |
| **Inbox** | Review and decide **Worker Proposals** (`proposals.py`), **Learned Rules** (`learn_rules.py`), and open **Visual Evidence** files (`Show decided` on by default). |
| **Setup** | Run `init.py` (`check`, `fix`, `add`, `new`) with live streaming output. |

## Contents

- [Quick start](#quick-start)
- [Orca plugin](#orca-plugin)
- [How it works](#how-it-works)
- [Requirements](#requirements)
- [Setup](#setup)
- [Repository layout](#repository-layout)
- [Presets](#presets)
- [Running a ticket](#running-a-ticket)
- [Parallel batches](#parallel-batches)
- [Status board](#status-board)
- [Routing](#routing)
- [Exit codes](#exit-codes)
- [The hard gate](#the-hard-gate)
- [Learned rules](#learned-rules)
- [Recordings and the model ledger](#recordings-and-the-model-ledger)
- [Finding the ticket that broke a batch](#finding-the-ticket-that-broke-a-batch)
- [Configuration](#configuration)
- [Upgrading a project](#upgrading-a-project)
- [Known limits](#known-limits)
- [Security notes](#security-notes)
- [License](#license)

## How it works

```mermaid
flowchart TD
    U[You] <-->|chat| L[Lead agent<br/>AGENTS.md]
    L -->|PRD, ARCHITECTURE, tickets| D[(docs/)]
    L -->|writes handoff spec| H[.agents/handoff_SESSION_TICKET.md]
    L -->|dispatch.py --role review| R[Spec checks, then a reviewer<br/>from another provider]
    R -->|SPEC NEEDS WORK, exit 8| L
    R -->|SPEC OK, exit 0| L
    L -->|dispatch.py --role implement| DI[dispatch.py]
    DI -->|first run: freeze spec + BASE_SHA| S[(.git/aidlc-state/SESSION_TICKET.json)]
    DI -->|orca orchestration worker-start<br/>--worktree current| W[Implementer worker]
    W -->|edits Allowed Files,<br/>appends IMPLEMENTATION REPORT| H
    DI -->|waits: worker_done or report| DI
    DI -->|re-runs| G{check_slop.py<br/>hard gate}
    G -->|fail: GATE FEEDBACK, exit 3| L
    G -->|pass| V{VERIFY_CMD<br/>run by dispatch}
    V -->|fail: VERIFY FEEDBACK, exit 3| L
    V -->|pass, exit 0| L
    L -->|dispatch.py --role audit| DA[dispatch.py]
    DA -->|other provider than implementer| A[Auditor worker]
    A -->|appends AUDIT VERDICT| H
    DA -->|AUDIT FAILED, exit 5| L
    DA -->|AUDIT PASSED, exit 0| L
    L -->|3 failures: exit 6 BLOCKED| U
    L -->|ticket DONE: commit; batch done: gh pr create| PR[Pull request + CI]
    PR -->|you merge| M[main]
```

The flow, step by step:

1. **Inception.** You describe a feature. The Lead asks clarifying questions, updates `docs/PRD.md` and `docs/ARCHITECTURE.md` (bumping `Version: vX.Y`), then splits the work into small, dependency-ordered tickets in `docs/BOARD.json`.
2. **Handoff.** For each ready ticket the Lead writes `.agents/handoff_<session>_<ticket>.md` with `COMPLEXITY`, `RISK`, `VISUAL_REVIEW`, `MAX_NET_LINES`, optional agent/effort overrides, the **Allowed Files**, the steps and one or more `VERIFY_CMD:` lines.
3. **Spec review.** `dispatch.py --role review` first checks the spec without any model: Allowed Files parse and contain no protected path, every `VERIFY_CMD` exists and is not a no-op such as `true` or `echo`. Problems there stop it with exit `8` before any quota is spent. Otherwise it works out which agent the implement run would pick right now and starts a reviewer from a different provider (never that model), at `spec_review.tier`. The reviewer reads the handoff, the PRD and the architecture and writes `.agents/review_<session>_<ticket>.md` with `SPEC OK` or `SPEC NEEDS WORK` and numbered items (missing Allowed Files, weak verification, vague steps, budget). Dispatch records the verdict with a SHA-256 of the handoff under `aidlc-state/reviews/`, and the implement run refuses (exit `8`) a handoff whose exact text has not passed review, also on `--refresh-spec`. Review findings go to the findings ledger as `review:<kind>`, so `learn_rules.py` can show which spec mistakes repeat.
4. **Implement.** `dispatch.py --role implement` refuses to start a new ticket on a worktree with uncommitted changes, then freezes the spec and `BASE_SHA` (current `HEAD`) in a state file under the git common dir, picks an agent from `complexity`, the failure count and the subscription usage Orca reports and the shared usage ledger (subscriptions first, least-used first), and starts it with `orca orchestration worker-start --worktree current`, so the worker edits the Lead's own worktree.
5. **Wait.** Dispatch waits until the worker appends `## IMPLEMENTATION REPORT` to the handoff or Orca posts `worker_done` for that dispatch. It peeks at the Run's inbox with `orca orchestration check --peek --wait --types worker_done,escalation`, so it never takes mail the Lead should read. On every poll it also reads the worker's output (`worker-read`) and status (`worker-show`). The output is read from where Orca puts the screen, `result.terminal.tail` and the chat transcript's `result.transcript.messages[].blocks[]`, so the ~40 metadata values Orca prints after them never push an error line out of view:
   - **Bad credentials:** when an expired or invalid key, a 401 naming the key or token (any gateway, such as TokenRouter), or a "please log in again" message from Codex, Claude Code or Gemini / Antigravity stays in the last 20 lines of output for `auth_settle_seconds` (default 90), dispatch stops the worker, puts the provider on an auth cooldown in `usage.json` (`auth_until`, `auth_error`), records `auth_error` in the ticket's history and a `worker:auth:<provider>` line in `findings.jsonl`, and starts the same role on another provider. The same happens at once when `worker-start` itself fails that way, or when the worker ends with such a line. It does not count as a failed attempt. When no other usable provider is left (an audit still never runs on the implementer's own model), it exits `9` and prints, per provider, the line it saw and how to fix it.
   - **Orca escalated the stop:** when the Run's inbox has an `escalation` for this dispatch whose `stopReason` is `errored`, `exited`, `lost`, `never-ready` or `start-failed`, dispatch stops waiting at once. A credential line in the escalation (or Orca's `failureKind: notSignedIn`) moves on to another provider like a bad key, with no settle time; a quota line falls back; anything else exits `1` with the escalation and the worker's last lines.
   - **Not signed in, per Orca:** when `orca account list --json` says an agent is not signed in (`rateLimits.<agent>.error` or `<agent>.systemDefault.hasAuth: false`), dispatch prints a warning once, writes `signin_warning` on the ledger line and `worker:not-signed-in:<provider>` in `findings.jsonl`, and starts the worker anyway: an agent on an API key or a custom gateway shows the same and may still run.
   - **Stopped on an error:** when `worker-show` says the worker stopped (for example `errored` or `exited`) on two polls in a row without `worker_done`, dispatch reads its output at once instead of waiting for the timeout: a credential or quota line moves on to another provider; anything else exits `1` with the last lines of output.
   - **Silent:** when the output, digits aside (so a spinner's timer does not count), has not changed for `worker_idle_minutes` (default 30), the worker is stopped and dispatch exits `1` with its last lines.

   A worker that ends without a report is read with `worker-read`. A quota stop puts that provider on cooldown and falls back to the next one. Anything else, or a timeout, exits `1`, and a timed-out worker is stopped. If the Lead kills dispatch (SIGTERM, SIGINT or SIGHUP), it stops its worker, notes the stop in the history and releases the worktree lock first. Every stop is recorded in the ticket's history (`worker_stopped` with a reason) and in `findings.jsonl` as `worker:<reason>:<provider>`, which survives `--cleanup`.
6. **Gate and verification.** Dispatch re-runs `check_slop.py --require-state`, then runs the frozen `VERIFY_CMD` commands itself (no shell, with a timeout). A failure appends `## GATE FEEDBACK` or `## VERIFY FEEDBACK` to the handoff and counts as one failed attempt.
7. **Audit.** `dispatch.py --role audit` starts an auditor from a different provider (or, when only the implementer's provider is usable, a different and preferably stronger model in it) in the same worktree, so it sees the uncommitted diff. It must append `## AUDIT VERDICT` whose first line is `AUDIT PASSED` or `AUDIT FAILED`. If the auditor changes any file, its verdict is rejected.
8. **Escalation.** Each failed gate, verification or audit raises the next implementer one tier and its effort, and moves it to a different provider than the one that just failed, or to a different model when only that provider is left. After 3 failures the ticket is `BLOCKED` and dispatch refuses to run until the Lead passes `--reset` after asking you.
9. **Release.** Passed tickets become `DONE`, or `PENDING_USER_REVIEW` when visual evidence needs your approval. The Lead deletes the ticket's state with `--cleanup` and commits the ticket on the batch branch. When the batch is done it opens a PR. CI checks it, and only you merge.

## Requirements

| Tool | Used for |
| --- | --- |
| [Orca](https://orca.dev) CLI and runtime, with `orca orchestration` | Starting, waiting on, reading and stopping workers |
| Agent CLIs known to Orca: `claude`, `codex`, `antigravity` (`agy`) | The workers; check with `orca agent installed --json` |
| Git | Diffs, `BASE_SHA`, the state directory |
| Python 3.10+ | `dispatch.py`, `check_slop.py`, `aidlc_state.py` (standard library only) |
| Node.js and `playwright` | `e2e_runner.mjs`, for `VISUAL_REVIEW: REQUIRED` tickets |
| GitHub CLI `gh` | The Lead opens PRs with `gh pr create` |

## Setup

`init.py` sets a project up in one command, from the one-liner in [Quick start](#quick-start) or from a clone of this repository (`python3 .agents/scripts/init.py ~/my-game`). It:

1. Copies the template's files, without its git history, into a new folder (it refuses a folder that already has files), runs `git init` and makes the first commit.
2. Records the template's source, ref and commit in `.agents/template.json`, so [`upgrade.py`](#upgrading-a-project) can merge later template versions with your edits from the first upgrade on.
3. Checks Python 3.10+, git, `gh` (installed and signed in), node (only the playable preset and `VISUAL_REVIEW` tickets need it) and Orca.
4. Runs `orca agent installed --json` and `orca agent models --json` in the project folder and compares them with `.orca/config.json` and `.agents/routing.json`. An agent whose Orca agent or model id this machine does not have is taken out of routing, a provider left with no agent is switched off, efforts a model does not support are dropped, and the Lead moves to an agent that can run. These changes go in a second commit. Model ids are only ever removed, never guessed; `--no-fix` skips this step.
5. Prints the next steps, and a FAIL line for anything you must fix first.

| Command | Does |
| --- | --- |
| `init.py ~/my-game --github` | Also creates a private GitHub repository with `gh` and pushes |
| `init.py --add ~/my-app` | Adds the workflow to a project that already exists (clean worktree, or not yet a git repository). It never overwrites a file: your `README.md` and `LICENSE` stay, missing `.gitignore` lines are appended, and a file that exists with other content (often `AGENTS.md` or `.github/workflows/ci.yml`) keeps yours and gets the template's version next to it as `<file>.upgrade-new`. Then nothing is committed (exit `9`) until you merge those by hand |
| `init.py --check` | Inside a project: runs the checks again, for example after installing an agent or signing in, and warns when the repository has no git remote (the Lead needs one for the batch PR). Exits `1` on a FAIL line |
| `init.py --check --fix` | Also makes the routing changes from step 4, for you to review with `git diff` and commit |
| `--from <path or URL>`, `--ref <branch, tag or commit>` | Use another template source; a local clone works offline |

After setup:

- Put API keys in `.env` (gitignored) or your shell environment. Never commit them.
- Protect `main` on GitHub (required PR review and the `verify` check) so nothing reaches it without you.

Each agent entry in `.orca/config.json` needs `orca_agent`, an exact `model` id and the `efforts` that model supports; [Configuration](#configuration) has the details.

## Repository layout

```
AGENTS.md                    Lead instructions: stages, handoff format, exit-code handling
docs/PRD.md                  Product / game requirements (versioned)
docs/ARCHITECTURE.md         Stack, naming rules, learned rules (versioned)
docs/BOARD.json              Ticket backlog
docs/learned_rules.json      Your decisions on proposed rules, so they are not proposed again
.orca/config.json            Agents: Orca agent id, model id, supported efforts, provider
.agents/routing.json         Catalog by tier, provider switches and groups, quota cooldown, complexity map
.agents/scripts/dispatch.py  Routing, worker start/wait, gate re-run, audit, escalation
.agents/scripts/check_slop.py  Hard gate
.agents/scripts/spec_lint.py   Spec checks dispatch runs before a spec review starts a model
.agents/scripts/board.py       Status board: a local HTML page of where every ticket stands
.agents/scripts/aidlc_state.py Frozen spec and dispatcher state helpers
.agents/scripts/orca_usage.py  Reads subscription usage from `orca account list --json`
.agents/scripts/worker_health.py Spots a worker stuck on bad credentials, stopped by Orca, or silent
.agents/scripts/code_scan.py   Blanks comments and strings for the gate's split-line check
.agents/scripts/findings.py    Records each failure dispatch sees, by kind, in the findings ledger
.agents/scripts/learn_rules.py Lead only: lists failure kinds that repeat across tickets
.agents/scripts/proposals.py   Lists worker proposals and records the user's decision on each
.agents/scripts/orca_record.py Records every `orca` call a dispatch run makes, with secrets cut
.agents/scripts/orca_replay.py Checks recordings against today's parsers, prints Orca's JSON shapes, or acts as a fake `orca`
.agents/scripts/model_ledger.py Per-model ledger of every worker dispatch, and its summary per model
.agents/scripts/init.py        Starts a project from the template in one command; --check re-checks agents and models
.agents/scripts/upgrade.py     Brings a project's copy of the template up to a newer template version
.agents/scripts/find_bad_ticket.py Bisects a red batch branch to the ticket commit that broke it
.agents/scripts/e2e_runner.mjs Playwright run that records screenshots and video
.agents/presets/playable/    Playable ads preset: bridge, network adapters, build, packaging, gate
docs/presets/playable/STANDARD.md  The playable ads standard the preset enforces
.agents/presets/unity-mobile/  Unity mobile preset: Unity batch-mode gate and its Editor package
docs/presets/unity-mobile/STANDARD.md  The Unity mobile standard the preset enforces
.github/workflows/ci.yml     PR checks
.github/scripts/py-typecheck.sh  Runs mypy or pyright when the project configures one
public/assets/               Media assets, added by hand or by a ticket
orca-plugin.json             Native Orca plugin manifest (excluded from user projects by init.py/upgrade.py)
plugin/                      Orca AI-DLC sidebar UI, Node worker and tests (excluded from user projects)
```

Runtime files, all outside version control:

- `.agents/handoff_<session>_<ticket>.md`: the spec plus worker reports (gitignored).
- `.agents/evidence_<session>_<ticket>/`: screenshots and video (gitignored).
- `.agents/review_<session>_<ticket>.md`: the latest spec review (gitignored; the gate and the clean-worktree check ignore it even where `.gitignore` does not).
- `$(git rev-parse --git-common-dir)/aidlc-state/reviews/<session>_<ticket>.json`: the verdict, the handoff's SHA-256, the reviewer and the planned implementer.
- `$(git rev-parse --git-common-dir)/aidlc-state/<session>_<ticket>.json`: the frozen spec, `base_sha`, `failures`, `status`, `last_impl_provider`, `last_impl_agent`, `last_impl_tier`, `history` (each start records its agent, provider and tier, and on audits and retries `same_provider`, `same_model` and the implementer it followed in `after`). While a worker runs, dispatch keeps a SHA-256 hash of this file in memory and checks it when the worker ends; see [Known limits](#known-limits) for what that does and does not stop. State lives per machine, in this clone's `.git`, and is never pushed. A `.json.sig` file or `~/.config/aidlc/state.key` left by an older version is no longer used and can be deleted.
- `$(git rev-parse --git-dir)/aidlc-dispatch.lock`: held while a dispatch runs in this worktree; a stale lock (dead process or too old) is removed automatically.
- `$(git rev-parse --git-common-dir)/aidlc-state/findings.jsonl`: one line per failure dispatch saw (ticket, gate/verify/audit/review, or `worker` for a worker stopped on bad credentials, an error, silence, a timeout or a kill; kind; a short example). It is kept when a ticket is cleaned up, so repeats across tickets can be counted.
- `$(git rev-parse --git-common-dir)/aidlc-state/runs/<session>_<ticket>/<UTC time>_<role>_<pid>.jsonl`: the recording of one dispatch run (see [Recordings and the model ledger](#recordings-and-the-model-ledger)). The newest `record_keep_runs` (default 50) are kept.
- `$(git rev-parse --git-common-dir)/aidlc-state/model_ledger.jsonl`: one line per worker dispatch started, with its model and outcome. Kept when a ticket is cleaned up.
- `$(git rev-parse --git-common-dir)/aidlc-state/usage.json`: per-provider dispatch count, last use, quota cooldown (`quota_until`) and credential cooldown (`auth_until`, with the redacted line in `auth_error`), shared by all tickets and worktrees (guarded by `usage.lock`). `dispatch.py --clear-cooldown <provider>` clears both once a key is fixed or a limit has reset.

## Presets

A preset adds rules and a gate for one kind of work without changing the core workflow. A ticket opts in with a `PRESET: <name>` line in its handoff. `check_slop.py` then also loads `.agents/presets/<name>/slop_rules.json` (extra banned patterns and protected files), and the ticket's `VERIFY_CMD` runs the preset's own gate. An unknown preset fails the gate.

| Preset | For | Docs |
| --- | --- | --- |
| `playable` | HTML5 playable ads for AppLovin, Unity Ads, Liftoff, Meta, Moloco, Mintegral, Google Ads and TikTok | [README](.agents/presets/playable/README.md), [standard](docs/presets/playable/STANDARD.md) |
| `unity-mobile` | Unity mobile games for Android and iOS (URP), gated with the real Unity Editor in batch mode | [README](.agents/presets/unity-mobile/README.md), [standard](docs/presets/unity-mobile/STANDARD.md) |

## Running a ticket

The Lead does this, following `AGENTS.md`. To run it by hand from the Lead's Orca terminal:

```bash
git status                       # must be clean: dispatch refuses a new ticket on uncommitted changes
python3 .agents/scripts/dispatch.py --role review    --handoff .agents/handoff_s_9f3a2c_T-01.md
python3 .agents/scripts/dispatch.py --role implement --handoff .agents/handoff_s_9f3a2c_T-01.md
python3 .agents/scripts/dispatch.py --role audit     --handoff .agents/handoff_s_9f3a2c_T-01.md
```

Useful flags:

| Flag | Effect |
| --- | --- |
| `--agent <name>` | Use this agent from `.orca/config.json` instead of routing |
| `--effort <level>` | Use this effort; exits `1` if the model does not support it |
| `--refresh-spec` | Re-freeze the spec after the Lead edits the handoff (for example a `## SPEC DELTA`) |
| `--reset` | Clear the failure count and `BLOCKED` status after you decide how to continue |
| `--cleanup` | Delete the ticket's state file and review record once it is `DONE` (no `--role` needed) |
| `--skip-review` | Freeze the spec without a passed spec review; only when you say so |
| `--no-record` | Do not record this run's `orca` calls (`"record_runs": false` in `routing.json` turns recording off for good) |

A handoff needs at least one verification line. Each line is one plain command, run without a shell, in order:

```
VERIFY_CMD: npm run typecheck
VERIFY_CMD: npm test
```

To check the gate yourself: `python3 .agents/scripts/check_slop.py --handoff <handoff>`.

## Parallel batches

Run the scheduler from a clean, committed feature batch branch in a repository registered with local Orca. Use a unique six-character session ID and create each pending ticket's ignored handoff at `.agents/handoff_<session>_<ticket>.md`. Keep ticket paths relative to the checkout. Confirm the Git remote and follow the usual Lead process for proposing rules and opening the batch PR.

```bash
python3 scheduler.py --session s_abcdef --jobs 3 --dry-run
python3 scheduler.py --session s_abcdef --jobs 3
python3 scheduler.py --session s_abcdef --resume
```

The dry run validates board dependencies, document versions and handoff scopes, then lists ready and deferred tickets and possible scope conflicts. `--jobs` sets the maximum number of running dispatch roles. The scheduler reserves each active ticket's Allowed Files through integration and cleanup. Uncertain glob overlaps serialize, and presets with paired file suffixes reserve the whole scope conservatively. A stopped ticket holds its reservation while unrelated tickets can finish.

Each ticket starts from the latest integrated batch commit in a linked worktree on `aidlc/<session>/<ticket>`. Orca must list that worktree as an active local workspace. Enable external worktree visibility for the repository if registration is missing. Dispatch handles the spec review, implementation, hard gate and audit in the ticket worktree. The scheduler verifies the audited patch and BOARD update together in a detached integration worktree, then fast-forwards the batch to one commit for the ticket. Git hooks and verification commands for the batch should be safe to run in transient checkouts.

### Decisions and recovery

| State | Lead action |
| --- | --- |
| `PENDING_USER_REVIEW` | Open the evidence path printed by the scheduler. After user approval, run `python3 scheduler.py --session s_abcdef --resume --approve-visual T-01`. |
| Proposals pending | Review the proposals with `python3 .agents/scripts/proposals.py --ticket s_abcdef_T-01`, record each user decision with `--decide`, then use `--resume`. |
| Dispatch exit `1`, `2`, `4`, `8` or `9` | Inspect the role log and resolve the error, provider limit, unexpected edits, spec issue or credentials. Then run `python3 scheduler.py --session s_abcdef --resume --retry T-01`. For exit `8`, fix the spec in the ticket checkout. The scheduler reviews it again and refreshes any frozen spec before implementation. Keep the reserved scope and visual-review requirement. |
| Dispatch exit `6` | Obtain the user's decision, then run `python3 scheduler.py --session s_abcdef --resume --retry T-01 --reset T-01`. |
| Dispatch exit `7` | Investigate the state-tamper report with the user. The scheduler halts the batch pending manual investigation. |
| Combined apply or verification failure | Inspect the retained ticket worktree and integration log. After resolving the issue, use `--resume --retry T-01`. Changes to the ticket checkout go through implementation and audit again. |
| Cleanup failure | Inspect the retained checkout and cleanup log, resolve the cause, then use `--resume --retry T-01`. |

Scheduler checkpoints, role exit receipts, logs and managed worktrees live under `$(git rev-parse --git-common-dir)/aidlc-scheduler/<session>/`. The tracked board records each `DONE` with its integration commit. The scheduler reports interim approvals and failures from its checkpoint, and dispatch records its own outcomes in the shared state.

After interruption, `--resume` consumes completed role receipts and reconciles a completed fast-forward. If a role has no receipt, inspect its log and Orca before acting. An original role that is still running can write the receipt when it exits. A permanently missing receipt, changed batch HEAD or uncertain checkout ownership requires Lead investigation before further scheduling. Keep the checkpoint and retained files available during recovery.

Successful cleanup removes the disposable integration checkout and removes the ticket checkout when its audited content and owned artifacts account for the files there. The scheduler leaves failed integration attempts and checkouts with extra artifacts available for investigation. A run exits `0` when the batch is complete and `1` when tickets need attention or a safety check prevents progress.

### Interactive Inbox

Run `python3 inbox.py list` from the local checkout to get its decision records, actionable items and scheduler checkpoints. The root is the canonical absolute Git worktree path and the branch is its current symbolic branch name. Use both values from the snapshot when sending a decision. Verify the item ID and session against the current snapshot before submitting it.

The six CLI commands return one JSON object on stdout. Success exits `0` with `{"ok":true,"state":{…}}`. Errors return `{"ok":false,"error":"…"}` with exit `1` for validation, Git, Orca or storage errors and `2` for argument usage errors. `--help` prints usage. A persisted decision can report an Orca delivery error within its record while the command succeeds.

| Command | Arguments and effect |
|---|---|
| `list` | Takes no arguments. Lists the current checkout's records, sessions, actionable items and scheduler checkpoints. |
| `decide` | `--json-input JSON`. Validates and persists an `InboxDecision`. Repeating the same decision reuses its record. A conflicting decision is an error. |
| `bind` | `--session ID --run RUN --terminal HANDLE` with optional `--item ID [--message MSG]`. The local Orca Run must name the caller's `ORCA_TERMINAL_HANDLE` as its coordinator. Binds this session to the Lead in the current checkout. |
| `flush` | `--session ID`. From the bound Lead terminal, tries queued decisions for that session and reports any delivery errors in their records. |
| `update` | `--id ID --status applying\|verifying\|applied\|failed [--commit SHA] [--result TEXT]`. From the bound Lead terminal, records progress and verified completion. |
| `reconcile` | `--id ID --delivery delivered\|queued`. From the bound Lead terminal, resolves an uncertain delivery after checking its receipt. Use `flush` to retry after choosing `queued`. |

#### JSON contract

- `InboxDecision` has `itemId: string`, `root: string`, `branch: string`, `session: string | null`, `action: InboxAction`, `note: string` and optional `where: string`. Proposal IDs are `proposal:<id>` and use `apply`, `defer`, `reject` or `discuss`. Learned rule IDs are `rule:<kind>` and use `approve-rule`, `dismiss` or `discuss`. Visual IDs are `visual:<session>_<ticket>` and use `approve-visual` or `discuss`. `where` is required for `approve-rule` and identifies `docs/ARCHITECTURE.md` or an existing `.agents/presets/<name>/slop_rules.json`.
- `InboxRecord` includes the decision fields and `ticket: string | null`, `status: InboxStatus`, `delivery: InboxDelivery`, `result: string | null`, `error: string | null` and `commit: string | null`. A non-null record ticket is the full `<session>_<ticket>` key. Status is `approved`, `deferred`, `rejected`, `discussing`, `applying`, `verifying`, `applied` or `failed`. Delivery is `queued`, `uncertain` or `delivered`. A rule's recorded `session` can stay null after a Lead binds the item.
- `InboxCheckpoint` has `session: string`, `ticket: string` (the short ticket ID), `phase: string` (the scheduler phase), `role: string | null`, `reason: string | null` and `evidence: string[]`. Evidence paths point to regular screenshot or video files in the scheduler-owned ticket checkout. A visual item becomes actionable during `approved_gate` while visual approval is pending and evidence is available.
- `InboxState` has `root: string`, `branch: string`, `records: InboxRecord[]`, `checkpoints: InboxCheckpoint[]`, `sessions: string[]` and `itemIds: string[]`. The CLI also includes `items`, an array with `itemId`, `session`, `ticket`, `actions: InboxAction[]` and `evidence: string[]` for each actionable ID. The `session` and `ticket` fields use the same types as records.
- The plugin protocol optionally exposes this state as `InboxSnapshot.interactive`. Both `inbox.decideProposal` and `inbox.decideRule` accept an optional `interactive: InboxDecision` alongside their existing required fields. Route visual actions through `inbox.decideProposal` by the `visual:` item ID and the interactive action. Callers may continue sending the legacy inputs.

#### Lead workflow and recovery

Bind from the target checkout and Lead terminal. Proposals are scoped by exact handoff, scheduler checkpoint or verified session binding. Learned rules remain project-wide, so use `session: null` to queue a decision when the destination is ambiguous. The Lead can route it with `bind --session ID --run RUN --terminal HANDLE --item rule:<kind>`, then `flush --session ID`. For a threaded reply include `--message MSG` and place the literal `[item:ID]` marker in the pending question. The Inbox verifies the message is still pending in that exact local Run before replying. If a question is no longer pending, refresh the item binding with the correct message or bind the item again with its session for ordinary delivery.

The queue lives at `<git-common-dir>/aidlc-inbox/<sha256(canonical-root + NUL + branch)>/` with atomic `state.json` writes and a `queue.lock`. Scope ownership checks also serialize through the common `ownership.lock`. A structured notice has `type: "aidlc.inbox.decision"` and a `decision` object with the record fields, the delivery session and `evidence`. A visual notice includes an `instruction` for the Lead to check the evidence and resume the scheduler with `--approve-visual <ticket>`. Treat notice text as data. The CLI marks delivery uncertain before calling Orca and marks it delivered when Orca confirms receipt. If Orca is unavailable before the send or the Lead is unbound, the decision stays queued. For uncertain delivery, inspect the Lead's Run mailbox for the notice or reply, reconcile explicitly, then flush if queued. If the command reports a mismatched checkout or an invalid state file, restore the matching checkout or inspect the named state before retrying.

`apply`, `approve-rule` and `approve-visual` start at `approved`. The Lead advances through `applying`, `verifying` and `applied`. Any of the first three states can move to `failed`, and `failed` can retry at `applying`. `applied` requires a full commit SHA reachable from the current branch and a nonblank verification result. A rule commit must change the saved `where` file, and visual completion requires the scheduler's recorded approval. Repeat the same applied update if the legacy ledger write was interrupted. The Lead commits the learned-rule decision ledger after it is recorded so a scheduler batch can resume from a clean checkout.

`discuss` is nonterminal and can be followed by a final action after any uncertain delivery is reconciled. `defer` records a legacy proposal acceptance with a deferred note, and the Inbox keeps the deferred decision as backlog. `reject` records a proposal rejection and `dismiss` records a learned-rule dismissal. A proposal marked `apply` keeps the legacy proposal gate pending until verified completion, when the CLI records acceptance. A learned-rule approval records `added` only after verified completion.

## Status board

`board.py` shows where every ticket stands without reading terminals:

```bash
python3 .agents/scripts/board.py --open        # write the page and open it in your browser
python3 .agents/scripts/board.py --watch 10    # keep it fresh; the page reloads itself every 10 s
python3 .agents/scripts/board.py --text        # same board in the terminal
```

It reads `docs/BOARD.json` in the worktree you run it from, every ticket state file under `$(git rev-parse --git-common-dir)/aidlc-state/` and the dispatch lock of every worktree, and writes one HTML file (default `$(git rev-parse --git-common-dir)/aidlc-board.html`, so never committed) with no scripts and no network requests. It only reads; it never changes a ticket.

| Column | When |
| --- | --- |
| Running | A live dispatch holds the lock for the ticket (role, how long, which worktree) |
| Needs you | `BLOCKED` (board or state), `PENDING_USER_REVIEW`, undecided worker proposals, or a state file that could not be read or checked |
| Waiting on the Lead | Dispatch state exists but nothing runs: re-run after a failure, close after `AUDIT PASSED`, or a stale lock |
| Pending | In `BOARD.json` with no state yet: ready, or waiting on the tickets in `depends_on` |
| Done | `DONE` in `BOARD.json` |

Tickets that only exist as state files (another Lead's batch branch) still show, under their own id. `--json` prints the same data for other tools.

## Routing

Agents by tier (1 is strongest), with the model ids from `.orca/config.json`:

| Tier | Anthropic (`claude`) | OpenAI (`codex`) | Google (`antigravity`) |
| --- | --- | --- | --- |
| 1 | fable `claude-fable-5-2` | astra `gpt-6.3-astra` | carbon `gemini-4-carbon` |
| 2 | opus `claude-opus-5-6` | sol `gpt-6.2-sol` | neon `gemini-4-neon` |
| 3 | sonnet `claude-sonnet-5-6` | terra `gpt-6.1-terra` | |
| 4 | haiku `claude-haiku-5-5` | luna `gpt-6-luna` | helium `gemini-helium` |

How dispatch picks:

- **Target tier:** `complexity_map` gives the tier and effort (LOW 4/low, MEDIUM 3/medium, HIGH 2/high, CRITICAL 1/high). Each earlier failure moves the tier up by one (minimum 1) and raises effort from low to medium, or otherwise to high.
- **Subscriptions first:** the providers in `provider_groups.subscription` (`google`, `anthropic`, `openai`) are always tried before `provider_groups.payg`, which is empty in this template. A pay-as-you-go provider you add there is used only when no subscription provider can take the job.
- **Usage from Orca:** before each pick, dispatch reads `orca account list --json`, the same data as Orca's Usage panel. For each agent it takes the most used window that applies to it (5-hour session, weekly, Fable weekly for fable; for Antigravity the bucket of the model's family, so a Gemini model reads the Gemini bucket and a Claude or GPT model the other one). A window whose reset time has passed counts as 0 %.
- **Near the limit:** an agent at or over `quota_threshold_percent` (default 90) is skipped like a cooling provider, so the next subscription takes the job, and a `payg` provider only when every subscription is near its limit or cooling.
- **Rotation:** among the agents left at the chosen tier, dispatch picks the lowest usage in steps of `quota_band_percent` (default 10), then the fewest dispatches in `usage.json`, then the one used longest ago, so usage goes down evenly across your subscriptions instead of one provider taking everything.
- **No usage data:** an agent Orca shows no usage for (not signed in to Orca, API-key billing, an unknown model family) is never skipped for that. It sits at the average usage of the others at its tier, so rotation by dispatch count decides. When Orca cannot be read at all, dispatch rotates by dispatch count as before and says so.
- **Missing tier:** if no usable agent in the group sits at the target tier, the nearest weaker tier is used first, then a stronger one. A subscription agent at another tier still beats a `payg` one.
- **Retries:** after a failed attempt, the next implementer avoids the provider that just failed whenever another one can take the job, so a CRITICAL ticket moves from carbon to astra to fable instead of retrying the same model.
- **Only one provider left:** when no other provider can take an audit or a retry, dispatch stays in the implementer's provider but never uses the implementer's own model (or another agent entry that launches the same Orca agent and model). It prefers a model stronger than the implementer's tier, closest to the target tier, so a sonnet implementer is audited by opus. A model near its limit is still skipped first, even if that means a weaker one. Dispatch prints a warning and records `"same_provider": true` in the state's history. If the implementer's own model is the only one left, dispatch exits `1` instead of letting it check itself (`2` if other providers dropped out on quota during that run). For a retry the Lead can still pass `--agent` to retry with the same model on purpose; an audit never accepts the implementer's model, even through `--agent` or `AUDIT_AGENT`.
- **Quota cooldown:** a quota or rate-limit failure marks that provider for `quota_cooldown_minutes` (default 60) and dispatch retries with the next provider, up to one attempt per provider. Later tickets skip a cooling provider. If every provider is cooling down, dispatch tries them anyway and warns.
- **Credential cooldown:** a credential failure drops that provider for the rest of the run and marks it for `auth_cooldown_minutes` (default 60). Later tickets skip it like a quota cooldown, and when every provider is cooling down, one cooling for quota is tried before one whose key failed. An agent named with `--agent` or a spec tag is never swapped: its credential failure exits `9`.
- **Audit:** RISK HIGH targets tier 1, otherwise tier 2, with effort high or medium, using the same subscription-first rotation, never the implementer's provider while another one is usable, and never the implementer's model.
- **Effort fitting:** a routed effort the model lacks moves to the nearest supported level (for example `xhigh` becomes `high` on `carbon`). An explicit one exits `1`.

Example from a fake-orca run of 9 LOW and 6 MEDIUM tickets, each implemented and audited:

| Ticket | Implementer | Auditor |
| --- | --- | --- |
| LOW 1, 2, 3 | helium, luna, haiku | opus, neon, sol |
| LOW 4 to 9 | same cycle | same cycle |
| MEDIUM 1 to 6 | sonnet, terra, terra, sonnet, sonnet, terra | neon, opus, neon, sol, neon, neon |
| Total dispatches | google 10, anthropic 10, openai 10 | |

## Exit codes

| Code | Role | Meaning | What the Lead does |
| --- | --- | --- | --- |
| 0 | review | `SPEC OK` | Run implement |
| 0 | implement | Worker reported and the gate passed | Run the audit |
| 0 | audit | `AUDIT PASSED` | Mark `DONE` or `PENDING_USER_REVIEW` |
| 1 | all | Dispatch or worker error, timeout, a worker Orca reports stopped on an error or that printed nothing new for `worker_idle_minutes`, missing report, unsupported explicit effort, uncommitted changes before a new ticket, no `VERIFY_CMD`, another dispatch running in this worktree, the only usable agent is the implementer's own model | Report to you; do not audit |
| 2 | all | Every attempt hit quota or rate limits | Tell you which providers; do not retry right away |
| 3 | implement | Gate or `VERIFY_CMD` failed when dispatch ran it (`## GATE FEEDBACK` / `## VERIFY FEEDBACK` appended, failure counted) | Re-run implement (it escalates) |
| 4 | review, audit | The reviewer or auditor changed files in the worktree | Report to you; distrust the verdict |
| 5 | audit | `AUDIT FAILED` (failure counted) | Re-run implement, then audit |
| 6 | both | `BLOCKED` after 3 failures | Mark `BLOCKED` in `docs/BOARD.json`, ask you, then `--reset` |
| 7 | all | `[STATE TAMPER]`: the ticket's state file changed or vanished while a worker ran, is not valid JSON, or belongs to another ticket | Stop and ask you; do not retry, `--reset` or `--cleanup` |
| 8 | review, implement | `SPEC NEEDS WORK` (from dispatch's own checks or the reviewer), or implement found no passed review for this exact handoff | Fix the handoff from `.agents/review_<session>_<ticket>.md`, review again |
| 9 | all | A provider's credentials failed (expired or invalid key, signed out) and no other usable provider was left; providers out on quota in the same run are listed too | Tell you which provider and the fix; after you fix it, `--clear-cooldown <provider>` and dispatch again |

## The hard gate

`check_slop.py` diffs the worktree against the frozen `BASE_SHA`, covering both committed and uncommitted changes plus untracked files. It ignores the ticket's own handoff and evidence. It fails when it finds any of these:

- **Setup problems:** no handoff, no Allowed Files, a bad `MAX_NET_LINES`, no base, or a base that `HEAD` does not descend from. With `--require-state` (used by dispatch), it also fails when there is no frozen spec.
- **Protected files:** anything under `.agents/`, `.orca/`, `docs/` or `.github/`, and `.gitignore`. At any depth, also every file that Claude Code, Codex, Gemini CLI or Antigravity load as instructions or config (`AGENTS.md`, `AGENTS.override.md`, `CLAUDE.md`, `CLAUDE.local.md`, `GEMINI.md`, `.mcp.json`, `.geminiignore`) and anything in a `.claude/`, `.agents/`, `.agent/`, `.codex/` or `.gemini/` folder, even when listed in Allowed Files. A worker therefore cannot add an MCP server, a hook, a project config or a system prompt for the next agent that opens the repo. Tooling config (`tsconfig*`, eslint, prettier, `pyproject.toml`, `package.json`, jest/vitest/playwright config, and others) is allowed only if listed in Allowed Files.
- **Scope:** a file outside Allowed Files. An entry can be an exact path, a folder (`src/ui/` or `src/ui/**`, everything under it) or a glob (`src/*.ts` stays in `src/`, `**/*.test.ts` matches at any depth, `?` is one character). A glob never opens protected files or tooling config, which must be listed by exact path, and an entry that matches everything (`*`, `**`, `**/*`) fails as `[BROAD SCOPE]`. A markdown file outside Allowed Files is reported as unsolicited markdown.
- **Banned code in added lines:** `any` and type suppressions, TODO/FIXME/XXX, `NotImplementedError` stubs, empty `catch {}`, `except: pass`, skipped tests.
- **Security in added lines:** hardcoded keys (`sk-…`, `AKIA…`, private keys), `eval`/`exec`, `dangerouslySetInnerHTML`, `shell=True`.
- **Banned code split across lines:** for Python (its own tokenizer) and C-like languages (JS/TS, C#, Java, Go, Rust, Swift, Kotlin, C/C++), the gate also blanks out comments and strings, joins the code into one stream and runs the same patterns, so `eval\n(x)` or `subprocess.run(\n cmd,\n shell=True)` is caught when it touches an added line.
- **Binary files:** detected with `git diff --numstat`. They are not scanned or counted in `MAX_NET_LINES`; outside `public/assets/` each one must be at most `max_binary_file_kb` (default 2048 KB).
- **Comments:** comment lines in code files unless they contain a URL.
- **Test tampering:** removed assertions in test or spec files.
- **Bloat:** more added lines than `MAX_NET_LINES` (`public/assets/` is not counted).
- **Visual evidence:** when `VISUAL_REVIEW: REQUIRED`, at least one screenshot and one `.webm`/`.mp4` in the evidence folder.
- **Handoff tamper:** the frozen spec part of the handoff changed, text was added to it outside a new `##` section, a `KEY: value` tag line (`BASE_SHA`, `AUDIT_AGENT`, `RISK`, `VERIFY_CMD`, …) was appended, a preset tag with a valid value was appended in any case, or the state file's spec no longer matches the tags dispatch saved with it.

## Learned rules

The gate gets stricter as a project goes, with you deciding each step:

1. **Record.** Each time dispatch counts a failed attempt, it writes the failure's kind to the findings ledger: the gate's label and message (`gate:gate-violation:leftover-todo-fixme-comment-is-forbidden`, `gate:scope-violation`), the failing `VERIFY_CMD` tool (`verify:npm`), or the auditor's tag for each numbered fix (`audit:missing-test`). The auditor is asked to start every fix with a `[kind]`.
2. **Flag.** When a kind reaches 3 different tickets, dispatch prints `[Learn] '<kind>' has now failed in N tickets`.
3. **Propose.** The Lead runs `python3 .agents/scripts/learn_rules.py`, which lists repeated kinds with their tickets, a few examples and where a rule could go. The Lead drafts one concrete rule per kind: a line in `docs/ARCHITECTURE.md` §4 Learned Rules (workers read it on every ticket), or a `banned` entry in the preset's `slop_rules.json` with a line it must flag and one it must not. It shows you the drafts.
4. **Decide.** The Lead applies only what you approve, then records every answer with `learn_rules.py --decide <kind> --decision added --where <file>` or `--decision dismissed`, in `docs/learned_rules.json`, and commits. Decided kinds are not proposed again (`--all` shows them).

**Worker proposals.** Workers follow the spec and the rules even when they see a better way, but they can say so: the implementer and the auditor are asked to add a `### Proposals` (or `### Đề xuất`) part with one item per idea, saying what they would change, why, and which rule or spec line stops it. Dispatch prints each as `[Proposal]`, records the count in the state history and keeps the text in `$(git rev-parse --git-common-dir)/aidlc-state/proposals.jsonl`; `python3 .agents/scripts/proposals.py [--ticket <session>_<ticket>]` lists the ones still waiting for your decision, each with an id (`--all` also shows decided ones). The Lead shows them to you before it sets the ticket `DONE`, changes a rule or a spec only on your yes, and records your answer with `proposals.py --decide <id> --decision accepted|rejected [--note ...]` in `aidlc-state/proposal_decisions.jsonl`. `dispatch.py --cleanup` refuses to close a ticket while any of its proposals is undecided, and `board.py` shows such a ticket under Needs you. Proposals recorded by an older dispatch get an id derived from their text, so they can be decided too.

Workers cannot take part: `docs/` and `.agents/` are protected files, so a worker that edits `ARCHITECTURE.md`, `learned_rules.json` or a `slop_rules.json` fails the gate. `--min-tickets` changes the threshold and `--json` gives machine-readable output.

## Recordings and the model ledger

**Recordings.** Each `dispatch.py` run with a role writes one file under `$(git rev-parse --git-common-dir)/aidlc-state/runs/<session>_<ticket>/`, so it is never committed. It holds every `orca` call the run made (`worker-start`, `check`, `worker-read`, `worker-show`, `worker-stop`, `account list`): the arguments, exit code, stdout, stderr and timing, and what dispatch read out of each reply (the dispatch id, `worker_done`, a credential error, a stop reason, the rate-limit providers). A reply equal to the previous one of the same command is stored once. When a worker ends, the file also gets the text it appended to its report and, for an implement run, the files it changed. Before anything is written, values that look like keys or tokens (`sk-…`, `AIza…`, `ghp_…`, bearer tokens, JWTs, `"apiKey": …`, `API_KEY=…`), email addresses and your home folder are replaced.

```bash
python3 .agents/scripts/orca_replay.py --list                    # recordings in this clone
python3 .agents/scripts/orca_replay.py --shapes <recording>      # JSON key paths of each orca command's replies
python3 .agents/scripts/orca_replay.py --check  <recording>      # do today's parsers read the replies as dispatch did?
```

`--check` exits `1` when a reply is read differently today, when a `worker-start` Orca accepted has no dispatch id dispatch can find, when a recorded `--json` reply or a line of the file is not valid JSON, when the file has no end event (dispatch was killed with SIGKILL or crashed; a run still going has none yet either), or when a credential error shows in a worker's output or an Orca escalation but dispatch never reacted to it (it neither saw it then nor stopped that worker). A JSON reply is redacted value by value and written back as JSON, so the recording stays valid. `test_replay.py` runs it on every file in `.agents/scripts/fixtures/recordings/`, and replays a recorded ticket in a fresh repo with `orca_replay.py --serve` standing in for `orca`: each command gets its recorded replies in order, and a `worker-start` redoes what that worker did. Recordings hold worker output and your code, so read one before you copy it into `fixtures/recordings/` of a public repository.

**Model ledger.** Dispatch appends one line per worker it starts to `aidlc-state/model_ledger.jsonl`: ticket, role, agent, Orca agent and model, provider, tier, effort, attempt, start, end, duration, dispatch id, recording file, outcome and the dispatch exit code; audits add the implementer whose work they judged, and spec reviews the planned implementer. Outcomes are `passed`, `gate_failed`, `verify_failed` (implement), `audit_passed`, `audit_failed` (audit), `spec_ok`, `spec_needs_work` (review), and for any role `auth` or `quota` (dispatch moved to another provider), `timeout`, `idle`, `stopped`, `no_report`, `no_verdict`, `start_failed`, `edited_files`, `interrupted` or `error`. Dispatch writes a line with outcome `running` the moment it starts an entry and a second line with the same `run` id once the outcome is known, so a dispatch killed with SIGKILL still leaves its start behind; the summary shows such a line as `killed` (its process is gone, or it is over 48 hours old), `unknown` (it ran on another machine) or `running`. Token and cost fields (`usage`) appear only when Orca's own `worker-show` or `worker-read` JSON carries them under a known key; nothing is estimated.

```bash
python3 .agents/scripts/model_ledger.py                  # per model: runs, implement pass rate, audits of its work, verdicts it gave, median time, problems
python3 .agents/scripts/model_ledger.py --role implement --since 2026-12-01
python3 .agents/scripts/model_ledger.py --json           # the same for other tools; --rows prints the raw lines
```

## Finding the ticket that broke a batch

When CI on a batch PR is red, `find_bad_ticket.py` (a bisect over ticket commits) finds the first commit that fails, with its ticket id:

```bash
python3 .agents/scripts/find_bad_ticket.py --cmd "npm test"
python3 .agents/scripts/find_bad_ticket.py --base origin/main --setup "npm ci" --cmd "npm run typecheck" --cmd "npm test" --runs 2
```

It takes the first-parent commits between the base (default `origin/main`, else `main`, `origin/master`, `master`) and `HEAD`, one per closed ticket, checks that `HEAD` fails and the base passes, then binary-searches, so 16 tickets take about 6 runs. Every check runs in a temporary git worktree that is removed afterwards; your branch, worktree and uncommitted files are not touched. `--setup` runs before the checks at each commit (for example `npm ci`), `--runs N` repeats the checks to expose a flaky test, and `--json` prints the result for other tools. It prints the commit, its subject, the `T-…` ids in its message, the files it changed and the failing output.

| Exit | Meaning |
| --- | --- |
| 0 | Found the first bad commit |
| 1 | Error, including a `--setup` command that failed at some commit |
| 2 | `HEAD` passes here, so the red CI depends on CI's environment or is flaky |
| 3 | The base already fails, so no ticket on this branch caused it |

## Configuration

**`.orca/config.json`:** one entry per agent name used in routing:

```json
"opus": {
  "command_template": "claude --model opus --effort {effort} -p",
  "provider": "anthropic",
  "orca_agent": "claude",
  "model": "claude-opus-5-6",
  "efforts": ["low", "medium", "high", "xhigh", "max"]
}
```

`dispatch.py` uses `orca_agent`, `model`, `efforts` and `provider`. `command_template` is not read by dispatch. An entry without `orca_agent`/`model` is skipped by routing with a warning.

**`.agents/routing.json`:**

- `providers`: switch a provider on or off.
- `catalog`: agent, provider and tier.
- `provider_groups`: `subscription` providers are always tried before `payg` providers.
- `quota_cooldown_minutes`: how long a provider is skipped after a quota or rate-limit failure (default 60).
- `auth_cooldown_minutes`: how long a provider is skipped after a credential failure (default 60).
- `auth_watch`: watch the worker's output for credential errors while it runs (default `true`); `auth_settle_seconds`: how long such a line must stay at the end of the output before the worker is stopped (default 90).
- `worker_idle_minutes`: stop a worker whose output has not changed for this long (default 30; `0` turns it off). Raise it for steps that print nothing for a long time, such as a Unity build.
- `orca_usage`: read subscription usage from Orca before each pick (default `true`).
- `quota_threshold_percent`: skip an agent whose usage is at or over this (default 90).
- `quota_band_percent`: usage differences smaller than this step do not count, so dispatch count decides (default 10).
- `complexity_map`: target tier and effort per complexity.
- `spec_review`: `required_from` is the lowest `COMPLEXITY` whose implement run needs a passed review (`LOW` for every ticket, `never` to turn it off; default `never` when the key is missing), and `tier` and `effort` set the reviewer (default 3, `medium`).
- `worker_timeout_minutes`: how long dispatch waits for a worker's report before stopping it (60 in the template, and the default when the key is missing). `verify_timeout_minutes`: the limit for each `VERIFY_CMD` (20). Both must be numbers above 0, or dispatch exits `1`.
- `record_runs`: record every `orca` call of a dispatch run (default `true`); `record_keep_runs`: how many recordings to keep, newest first (default 50, `0` keeps all).
- Optional keys: `worker_poll_seconds` (default 15), `orca_usage_timeout_seconds` (default 30) and `max_binary_file_kb` (default 2048, the size cap for binary files outside `public/assets/`).

**`.github/workflows/ci.yml`:** on PRs to `main`/`master`, it rejects committed handoff, evidence or spec review files (`.agents/review_*`) and runs the gate script tests. Each preset's job runs only when the PR touches that preset (`.agents/presets/<name>/` or `docs/presets/<name>/`) or anything else under `.agents/` or `.github/`, which every preset depends on; `.github/scripts/ci-changes.sh` decides, and a skipped job counts as passed. When `package.json` exists it runs `npm ci`, typecheck, lint, tests and `npm audit --audit-level=high`. When `requirements.txt`/`pyproject.toml` exists it installs `requirements.txt` if present, then runs `ruff check . --extend-exclude .agents`, the typecheck and `pytest` (a run with no tests collected passes). The typecheck is `.github/scripts/py-typecheck.sh`: mypy when `mypy.ini`, `.mypy.ini`, `[tool.mypy]` in `pyproject.toml` or `[mypy]` in `setup.cfg` exists (`mypy` when that config sets `files`, otherwise `mypy .`), pyright when `pyrightconfig.json` or `[tool.pyright]` exists, installed with pip unless already on PATH. With neither, the step warns and passes, because CI cannot guess which code to check or how strictly; the Lead puts the config into `T-01`. Every step can fail the PR.

## Upgrading a project

A project copied from this template can take later template versions without losing its own work:

```bash
python3 .agents/scripts/upgrade.py            # plan: what would be added, updated, merged, deleted or kept
python3 .agents/scripts/upgrade.py --diff     # the plan plus a unified diff of every change
python3 .agents/scripts/upgrade.py --apply    # write it (refuses a dirty worktree), then review with git diff and commit
```

The template defaults to `https://github.com/tnbao91/orca_aidlc` at `main`; `--from <url or path>` and `--ref <branch, tag or commit>` choose another. After `--apply` the source, ref and template commit are recorded in `.agents/template.json`, and later runs use them.

| Files | What the upgrade does |
| --- | --- |
| `docs/PRD.md`, `docs/ARCHITECTURE.md`, `docs/BOARD.json`, `docs/learned_rules.json`, `README.md`, `LICENSE`, `public/`, and anything the template never had | Never touched |
| Template files you never edited (the file equals some version in the template's history) | Replaced by the new version, or deleted when the template removed them |
| Template files you edited | Merged three ways against the template commit in `.agents/template.json`. A clean merge is written; otherwise your file stays and the template's version is written next to it as `<file>.upgrade-new` (exit `9`) |
| `.agents/routing.json`, `.orca/config.json` | Every value you set stays; only top-level keys new in the template are added |
| `.agents/presets/*/slop_rules.json` | Your rules stay (including learned ones) and the template's new `banned` patterns, protected files and paired suffixes are added |
| `.gitignore` | Missing template lines are appended |

## Known limits

Core workflow:

- **The state file is checked by a hash, not hidden.** Dispatch hashes a ticket's state file right after its last write before a worker starts, keeps the hash only in memory, and compares it when the worker ends; any change, including deleting the file, stops with exit `7`. Dispatch, `check_slop.py` and the preset gates also refuse a state file that is not valid JSON or whose `ticket` is not its own (`[STATE TAMPER]`), which catches another ticket's state copied over this one. What is left open: a worker can edit the state file of another ticket that is not running at that moment, because dispatch hashes only its own ticket's file. A background process a worker leaves behind can edit any state file between dispatch runs, and nothing notices a sensible-looking edit then, because no copy of the hash survives the run. Workers run as your OS user, so only running them as a separate user would close this, and Orca starts workers as you today. State lives per machine in this clone's `.git`, so another machine or a fresh clone starts with none. The usage ledger `usage.json` is not checked either, so a worker could still skew provider rotation.
- **The dispatch id key is unverified.** Dispatch reads it as `dispatchId`/`dispatch_id` from `worker-start --json`, which has not been confirmed on a real run yet. Without it, dispatch still works by waiting for the handoff section, but it cannot detect `worker_done` or stop a timed-out worker.
- **Usage covers only what Orca reports.** Codex shows no usage until it is signed in through Orca, so it rotates by dispatch count until then. Orca's figures can lag a few minutes, and the `orca account list --json` shape is not documented; dispatch reads it defensively and falls back when a field is missing.
- **Credential and stop detection read undocumented output.** `worker-read --json` and `worker-show --json` shapes are not documented. Dispatch reads `terminal.tail` and transcript blocks as seen on a real run, and for any other shape keeps every string in the reply that reads like output; for `worker-show` it looks for a `stopReason`, `status` or `state` value such as `errored` or `exited`. If Orca words these differently, the credential watch still works from the output text, but a stop without `worker_done` waits for the idle or overall timeout. The credential phrases are a fixed list of what the Codex, Claude Code and Gemini CLIs, their APIs and gateways print; one worded differently is caught only by the idle timeout. A test that prints one of these phrases as the very last output and then stays silent for `auth_settle_seconds` would be mistaken for a bad key; the worker is stopped and the ticket moves to another provider, with no failure counted.
- **A stop mid-run is still a text match.** When a worker hits its limit during a run, dispatch notices it only when Orca's start error or the worker's output contains one of a few words ("quota", "rate limit", "usage limit", "429", "capacity"). A stop worded differently counts as an error (exit `1`), and a worker that ends without its report while its output merely mentions one of those words is treated as a quota stop.
- **One provider left means a weaker check.** When only the implementer's provider is usable, a different model from the same company audits or retries. It shares more blind spots with the implementer than another provider's model would, and if the implementer used the strongest model there, the auditor is weaker. The history's `same_provider` flag shows which tickets were checked this way. Older state files without `last_impl_agent` fall back to the last implement start in their history.
- **Two dispatches at the same moment may pick the same provider.** Neither has started a worker yet, so neither shows in the other's usage.
- **One dispatch per worktree.** The lock stops a second dispatch in the same worktree. Concurrent Leads need their own worktrees, and their uncommitted work would still mix if they shared one.
- **A folder or glob in Allowed Files widens what the gate lets through.** Inside it, any new file passes the scope check, so the auditor is the only check that each file belongs to the ticket. `MAX_NET_LINES` still counts every added line.
- **Recordings and the ledger are local and unchecked.** Like `findings.jsonl`, nothing hashes them, so a worker could add or change lines; they feed tests and summaries, never routing. Secrets are cut by pattern, so a key in a shape none of the patterns knows would be kept; read a recording before you share it. A long `worker-read` reply is stored on every poll where it changed, so a long run can make a file of a few MB. A replay redoes a worker's files and report but not its timing, so it tests how dispatch reads Orca's replies, not how long it waits.
- **Proposals are worker text.** They can argue for dropping a rule a worker found inconvenient, and nothing checks `proposals.jsonl`, so a worker could add lines to it. They only reach you through the Lead.
- **Learned rules only see what dispatch sees.** Failures a worker fixes during its own run never reach the ledger, kinds group by the gate's exact message or the auditor's own tag (an auditor that tags the same problem two ways splits it in two), and nothing checks the ledger, so a worker could add fake lines. That can only produce a proposal, which still needs your yes.
- **The spec review is advice plus a lock, not proof.** The reviewer is a model and can miss a gap or invent one; `--skip-review` and a new review are the ways past a wrong verdict. The planned implementer is the one routing would pick at review time; by the implement run usage may have moved and another agent, possibly from the reviewer's provider, may implement. The review record in `aidlc-state/reviews/` is not hashed, so a worker running in another worktree of the same clone could write an `ok` record for a ticket that has not been frozen yet. The review flow has run only against a fake `orca`.
- **A project copied by hand cannot merge on its first upgrade.** `init.py` writes `.agents/template.json`; a project made before it, or copied by hand, has no recorded base, so every template file you edited becomes a conflict with an `.upgrade-new` file to merge by hand. Key-only merging of `routing.json` and `.orca/config.json` never changes a value, so a value the template changed on purpose (a new model id, a renamed agent) reaches you only if you copy it; a nested key new in the template is not added either. Your `README.md` stays yours, so template documentation changes do not reach it.
- **`find_bad_ticket.py` needs one commit per ticket.** It blames a whole commit, so a ticket split over several commits is found at the commit that broke, and two tickets squashed into one commit are blamed together. It reads ticket ids only from commit messages. Commands that need services, secrets or caches only CI has will pass locally, which it reports as exit `2`.
- **`VERIFY_CMD` runs without a shell.** Pipes, `&&`, `~` and environment-variable expansion do not work in the line itself; put them in a package script.

The hard gate:

- **The gate matches patterns, not meaning.** Comments and strings are blanked and lines joined before matching, so a banned call split across lines is caught, but a call built from strings at runtime (`window["ev" + "al"]`) is not. In JS a regex literal that holds a quote can confuse the scan of the rest of that file; the line-by-line scan still runs there. The auditor is the backstop.
- **The gate cannot see files git ignores.** It lists changes with `git diff` and `git ls-files --exclude-standard`, so a file matching `.gitignore` is invisible to it. The template ignores `.env` at any depth, and Gemini CLI loads `.env` and `.gemini/.env` (which can set `GEMINI_SYSTEM_MD`, a system prompt file). A worker could write one there unseen. Antigravity, the Google agent this template uses, is not Gemini CLI, so it is not covered beyond the names above.
- **Tags written after the spec are ignored, and flagged only when they look like real tags.** Dispatch saves the spec's tags in the state file, and every reader (dispatch, `check_slop.py`, the preset gates) reads that frozen copy. A tag line a worker appends, in any case, fails the gate when its value is one the tag accepts (`build: android`), so report lines such as `Tests: 5 passed` stay allowed. Without a state file, `check_slop.py` and the preset gates refuse a handoff that already holds worker output.

Presets:

- **Playable preset:** the runtime checks need Playwright's Chromium and WebKit on the machine that runs the gate. Each network's own test tool (Mintegral's especially) and real devices stay manual.
- **Unity mobile preset:** the gate has run only against a fake Unity executable; `gate.py --selftest` on the Mac is its first real run. Unity 7 is still a pre-release, the gate runs on the Mac only (no CI), each new worktree re-imports `Library/` unless uwt is set up (see the preset README), even then the first open compiles every script, and the gate stops while an Editor has the same worktree open.

## Security notes

- Keep secrets in `.env` or the environment; `.env` is gitignored, and the gate rejects common key patterns in added lines.
- Workers cannot change the gate, the routing, the docs or CI: changes under `.agents/`, `.orca/`, `docs/` and `.github/` fail the gate.
- Branch protection on `main` is what finally keeps unreviewed code out; set it up on GitHub.

## License

[MIT](LICENSE). Presets use npm packages (`esbuild`, `acorn`, `playwright`) and, optionally, Unity's `unity-worktree-cow`; none of them is copied into this repository, and each keeps its own license.
