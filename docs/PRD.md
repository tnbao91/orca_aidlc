# Orca AI-DLC product requirements
- **Version:** `v1.10`

Orca AI-DLC provides a project workflow and an Orca sidebar for planning, implementing, verifying and publishing tickets. The Lead owns the plan and approval decisions. Workers implement bounded tickets and report the outcome.

## Template workflow
One Lead coordinates concurrent independent tickets, handles approvals and integrates verified work serially. Bound concurrency, respect dependencies and retain failed work. The scheduler runs from the CLI. The separate Orca plugin surfaces batch status and approvals.

When a user installs the workflow with `init.py` or `--add`, the Lead asks about the target project before creating its PRD, architecture and Board. Reuse the target project's own materials where present. For a clone used for a new project, confirm the intended use and start the new specification and backlog from the agreed project requirements.

Setup recognizes an installed workflow before the Lead creates the Board. Template upgrades are available in that state. The Board explains that it is waiting for inception and loads tickets after the project Board is created.

## Interactive Inbox
Users can approve, defer, reject or discuss a proposal, approve a rule or visual review, and see delivery and execution status. A verified Lead handles the work. Preserve offline decisions, avoid duplicates and show scheduler pauses and failures on the plugin Board. Require verification and a commit for applied changes.

## Model Ledger
Replace Usage with a dedicated Model Ledger tab. Preserve Board cooldowns. Compare roles, implementation and audit outcomes, time, token usage and reported costs with coverage, and inspect per-ticket attempts. Never treat missing cost as zero.

## Worker lifecycle
Check worker health after 60 seconds. Keep healthy workers active and confirm failed worker cleanup before switching providers.

## Trust but Verify
Start a new ticket with deterministic handoff validation. One agent per assignment implements, reviews its own diff against the acceptance criteria, runs relevant tests and reports the outcome. Dispatch runs the required gate and frozen verification commands. Before publishing a ticket, the scheduler verifies the combined result on the latest batch revision and respects existing visual and proposal approvals.

Route the initial assignment by complexity using Tiers 2–4. Apply the Tier 2 ceiling to normal worker selection, explicit overrides and provider fallback. Route both HIGH and CRITICAL to Tier 2 by default. After the first counted failure, give the same agent its feedback for one retry in the same session with the same model and effort. After two counted failures in an assignment, retain the reports and working changes, stop the worker and pause. After the first pause, the Lead may explicitly open a second assignment at a higher supported effort, with a stronger model within the ceiling, or with another Tier 2 model if the first assignment used Tier 2. Distinguish a worker-declared failure and gate or verification failure from setup, quota, credentials and integration errors. Keep risk visible on the Board.

After both assignments have two counted failures, mark the ticket BLOCKED and present the four results to the user. An explicit user approval for that ticket permits one Tier 1 worker launch. A successful Tier 1 run follows the existing verification and approval process. A failed Tier 1 run leaves the ticket BLOCKED with its reports and working changes available for the user. The Tier 1 launch has no retry or provider fallback.

## Plugin Control Tower UI/UX & Orca App Sync
Upgrade the Orca AI-DLC plugin panel to an Orca-native Control Tower synchronized live with the Orca desktop app:
- **Live Orca Sync (`T-11`):** Expose live running agents (`agents.list`), workspace/worktree status (`workspace.list`), one-click terminal focus (`terminal.focus`), workspace navigation (`workspace.open`), and live `board.refresh` events pushed from `agent.status.changed`.
- **Shell & Board Mission Control (`T-12`):** Compact header with batch progress, notices, and iconized tabs. Board and Inbox refresh on agent events while visible. Board includes status filters, actionable `Needs you` and `Running` cards, a collapsed `Done` group for more than three tickets, and System Status for cooldowns, quotas and project health.
- **Decision Center Inbox & Analytics Model Ledger (`T-13`):** Dedicated `plugin/ui/ledger-tab.tsx` with 4-metric KPI summary strip, sortable comparison `Table`, single-row master-detail `<KeyValue>` view, ticket history with outcome badges, and native `files.saveAs` export; Inbox upgraded with toned `<Box>` decision cards, `<Markdown>` proposal/rule rendering, `<Textarea>` notes, `<Callout>` errors, and collapsible history while preserving all Interactive Inbox safety contracts.
- **Routing Progressive Disclosure & Setup/Ops Tools (`T-14`):** Unsaved-changes `<Callout>` with Save/Discard in Routing, collapsible Add/Remove Model and Advanced Thresholds sections, compact Complexity matrix; Setup/Ops upgraded with `<RadioGroup>` mode selector, `<CodeView>` scrollable live output, and UI for Template Upgrade (`ops.upgradePlan` / `ops.upgradeApply`) and Find Bad Ticket (`ops.bisect`).

Routing drafts and their save operations belong to the workspace and branch that loaded them. A workspace change invalidates the draft and any late response. Model Ledger displays a single detail view for the selected model and preserves sample coverage for reported metrics.

## Reviewed Assertion Replacements in Hard Gate
Allow a Lead-reviewed, frozen handoff spec to declare exact baseline assertion lines (`## Reviewed Assertion Replacements`) that a UI or behavior migration may replace in a specified test file (`T-15`). Reject any unapproved assertion removal and require at least as many added assertions as replaced assertions in the same test file.
