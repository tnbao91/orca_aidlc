# PRODUCT REQUIREMENTS DOCUMENT (PRD)
- **Version:** `v1.1`
- **Status:** `APPROVED`

## 1. Overview & Core Objectives
Build an official Orca plugin (`express-aidlc`) directly inside this repository (`orca-plugin.json` at root, source under `plugin/`) so users can install it from GitHub (`orca plugin install tnbao91/orca_aidlc`) and manage their Express AI-DLC workflow via native Orca UI/UX instead of CLI commands.

## 2. Functional Requirements
- **FR-01 (Board & Status Bar):** Display live ticket status (`Running`, `Needs you`, `Waiting on Lead`, `Pending`, `Done`) from `.agents/scripts/board.py --json`, workspace quick-health (`init.py --check`), one-click open of handoff/review/evidence files via `editor.open`, live Orca Status Bar indicator (`aidlc-status`), and desktop notifications when tickets enter `BLOCKED` or `PENDING_USER_REVIEW`.
- **FR-02 (Provider Usage & Model Ledger):** Combine live subscription usage from `orca account list --json` (matching `.agents/scripts/orca_usage.py` bucket/window logic) with dispatch counts and cooldowns from `aidlc-state/usage.json`, one-click Clear Cooldown (`dispatch.py --clear-cooldown <provider>`), and model performance stats from `.agents/scripts/model_ledger.py --json` with role and date filters.
- **FR-03 (Routing & Agent Config Editor):** Visual editor for `.agents/routing.json` and `.orca/config.json`, cross-checked with `orca agent installed --json` and `orca agent models --json`. Supports toggling providers, subscription/payg groups, Tier 1-4 catalog inspection, `complexity_map`, `spec_review`, and numeric thresholds/cooldowns/timeouts with validation before saving.
- **FR-04 (Human-in-the-Loop Inbox):** Review and decide pending Worker Proposals (`proposals.py --json` / `--decide`), Learned Rules (`learn_rules.py --json` / `--decide`), and list Visual Evidence files for `PENDING_USER_REVIEW` tickets with one-click open.
- **FR-05 (Setup, Upgrade & Bisect):** Run `init.py` (new project, `--add`, `--check`, `--fix`), `upgrade.py` (plan, `--diff`, `--apply` with dirty-worktree guard and one-click open for `.upgrade-new` conflicts), and `find_bad_ticket.py --json` bisect runner with async progress streaming.

## 3. Non-Functional Requirements (NFRs) & Security
- **Native Orca Plugin:** Manifest v2, `execution: "trusted-worker"`, `engines.orca: ">=1.4.259"`, build-less TSX `components` panel (`ui: "components"`) + TypeScript worker (`main: "plugin/worker.ts"`), zero npm dependencies.
- **No Shell Injection:** Execute `python3`, `git`, and `orca` strictly via `execFile` / `spawn` with argument arrays (`shell: false`). Never interpolate user input into shell strings.
- **Remote Workspace Guard:** Detect non-local workspaces (`hostId !== "local" && hostId !== null`) and surface a clear read-only/unsupported notice instead of running local FS operations against remote paths.
- **Template Isolation:** `init.py` and `upgrade.py` never copy `orca-plugin.json`, `tsconfig.json`, or `plugin/` into user projects.
- **Verification:** Must pass `orca plugin validate . --json`, `orca plugin test . --json`, and `orca plugin check . --json`.
