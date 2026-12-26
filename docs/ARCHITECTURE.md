# Orca AI-DLC architecture
- **Version:** `v1.10`

## 1. Runtime and verification

The coordinator and gate scripts use Python 3.10+ and the standard library. The sidebar uses strict TypeScript, Orca Components, and a trusted worker for local file and process operations. CI runs Python unit tests for the coordinator and gate scripts, Orca validation and mock-host tests for the plugin, and the applicable preset checks. Review dependency changes against the runtime and verification requirements.

## 2. Runtime boundaries

- `scheduler.py` and `scheduler_core.py` reserve tickets, manage isolated Git worktrees and publish verified commits. `worker_guard.py` supervises dispatch and worker settlement. `inbox.py` owns the local decision queue.
- `.agents/scripts/` contains dispatch, handoff and diff validation, the installer, and operator commands. `.agents/presets/` packages project-specific playable and Unity gates.
- `plugin/panel.tsx` and `plugin/ui/` render the sidebar. `plugin/protocol.ts` defines messages across the panel and worker. `plugin/worker.ts` resolves workspace context and delegates to `plugin/services/` for local I/O.

## 3. Code hygiene and errors

Worker changes follow the URL-only comment rule and file scope in the handoff. Report operational errors and preserve the state needed to recover. The product's operational guide lives in `docs/OPERATIONS.md`.

## 4. Learned Rules (Steering Memory)
- When a ticket changes failure handling or recovery behavior, `VERIFY_CMD` must run a regression test for that path.

## Template scheduler
Use validated Board dependencies and isolated Git worktrees. Preserve dispatch locks and all approvals. Only the coordinator writes batch status. Persist recovery data under the Git common directory.
- For each new CLI or API, specify inputs, outputs, failure states and recovery steps in the handoff before review.

## Project onboarding
Filter the source project's PRD, architecture, Board and learned-rule decisions from the installer file list before copying files. This keeps existing target documents out of the template conflict flow. Keep the installer usable from a pipe and the Orca Setup panel. Gather requirements and write the canonical project docs in the Lead session before dispatch.

Use the local routing configuration as the installed-workflow marker. Check for `docs/BOARD.json` independently when loading the Board.

## Interactive Inbox
Keep a locked durable queue scoped to Git workspace and branch, bind to a verified local Orca coordinator, validate source items and retain ambiguous deliveries for reconciliation. Use existing trusted plugin request channels, strict TypeScript and standard library Python. Restrict writes to local workspaces. Keep context-encoded filenames and URL-only code comment checks.

## Model Ledger
Use deduplicated local dispatch records and exact worker attribution for optional Codex usage. Keep prompts private and avoid guessing price. Match implementation audits by session, ticket, chronological attempt and implementer before filtering. Preserve legacy summary support.

## Worker lifecycle
Verify Orca dispatch and terminal ownership before stopping or releasing a worker. Reuse existing dispatch decisions, locks, cooldowns and audit gates.

## Trust but Verify
Reuse deterministic spec lint, frozen handoff state, the hard gate and dispatch verification. Capture the exact verified tree and state before approving or integrating it. Preserve visual evidence, proposal decisions, per-worktree locks, serialized publication and combined verification. New handoffs use complexity for routing and keep risk on the Board. Existing frozen handoffs and scheduler checkpoints require compatible handling.

Persist the assignment number, counted outcomes, selected model and effort, owned worker identity and decision needed across interruptions. Advance only from a confirmed outcome. Retry in the same agent session after verifying its ownership. When the session cannot be confirmed, retain the changes and report the interruption. Require an explicit Lead decision before opening the second assignment. Preserve the failure report, diff and logs for user intervention after exhaustion. Keep infrastructure failures out of the counted attempt budget.

Enforce the normal tier ceiling in dispatch before launch, including direct selections and provider fallback. Retain the second assignment's counted outcomes and the Tier 1 approval and consumption in durable ticket state. Require two completed assignments and confirmed worker settlement before launching the explicitly approved Tier 1 model. Record consumption before invoking the worker to prevent a second launch on interruption or ambiguous delivery. This launch uses the normal worker guard, hard gate, frozen verification and scheduler publication checks.

## Plugin Control Tower UI/UX & Orca App Sync
Keep `"ui": "components"` targeting Orca Components Catalog v4 (`Box`, `Callout`, `KeyValue`, `Separator`, `Skeleton`, `CodeView`, `Markdown`, `Toolbar`, `IconButton`, `Textarea`, `RadioGroup`, `Field`, `Progress`, sortable `Table`) and Host API 1.10 (`agents.list`, `workspace.list`, `terminal.focus`, `workspace.open`, `files.saveAs`). All new host calls must degrade gracefully when unsupported or when a call fails, without breaking offline/mock tests. Keep `LedgerTab` isolated in `plugin/ui/ledger-tab.tsx` and remove dead inline ledger code from `plugin/ui/board-tab.tsx`. Preserve all existing Interactive Inbox payload contracts, legacy summary fallbacks, URL-only comment hygiene, and zero warnings/errors in `orca plugin check .` and `orca plugin test .`.

On Routing load, associate the draft with the current workspace and branch. The worker validates the expected workspace identity against the focused local workspace before saving. Ignore late load and save responses after a workspace change.

## Reviewed Assertion Replacements
In `.agents/scripts/check_slop.py`, parse `## Reviewed Assertion Replacements` exclusively from the frozen `spec_text` (never from worker-appended sections). Match entries strictly by file path and exact stripped baseline assertion line with 1-to-1 multiset consumption, and verify the test file adds at least as many assertion lines as were replaced. Keep the default `[TEST TAMPERING]` rejection for all other removed assertions.
