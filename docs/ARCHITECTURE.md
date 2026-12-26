# SYSTEM ARCHITECTURE
- **Version:** `v1.9`

## 1. Tech Stack & Approved Dependencies
- **Language / Framework:** [e.g., TypeScript strict, React / Next.js / Phaser]
- **Testing & Verification:** [e.g., Vitest, Playwright, ESLint]
- **Rule:** Do NOT install third-party packages without bumping this document version.

## 2. Directory & Context-Encoded File Naming
Encode runtime boundaries directly into file names so both agents and linters enforce architectural isolation:
- `src/types/`: Pure types, interfaces, and schemas (zero runtime side effects).
- `src/core/`: Pure business/game logic (100% unit-testable without UI/DOM).
  - `*.hot.ts`: Performance-critical loop files (zero heap allocations / `new` / object literals inside tick loops).
- `src/services/`: External I/O, storage, network, and media loaders (`*.server.ts` for backend-only, `*.worker.ts` for background threads).
- `src/ui/`: Presentation/rendering components (`*.client.tsx`, zero direct DB/server imports or raw business math).
- `public/assets/`: Media assets added by hand or by a ticket (`images/`, `videos/`, `audio/`).

## 3. Code Hygiene, Error Handling & Database Safety
- **Zero Code Comments (Unless URL):** Code must be self-documenting; comments are banned unless linking an upstream issue/spec URL (`https://...`).
- **No Unsolicited Markdown:** Never create extra `.md` files outside `docs/PRD.md` and `docs/ARCHITECTURE.md`.
- **Error Handling & DB Migrations:** Never swallow errors silently; database migrations MUST be reversible (`up` and `down`).

## 4. Learned Rules (Steering Memory)
- [Keep concise and prune obsolete entries. Prefer encoding rules into linter/typechecks rather than growing markdown prose.]
- When a ticket changes failure handling or recovery behavior, `VERIFY_CMD` must run a regression test for that path.

## Template scheduler
Use Python 3.10+ standard library, validated BOARD dependencies and isolated Git worktrees. Preserve dispatch locks and all approvals. Only the coordinator writes batch status. Persist recovery data under Git common dir. Retain context naming and URL comment rules.
- For each new CLI or API, specify inputs, outputs, failure states and recovery steps in the handoff before review.

## Project onboarding
Filter the source project's PRD, architecture, Board and learned-rule decisions from the installer file list before copying files. This keeps existing target documents out of the template conflict flow. Keep the installer usable from a pipe and the Orca Setup panel. Gather requirements and write the canonical project docs in the Lead session before dispatch.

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

## Reviewed Assertion Replacements
In `.agents/scripts/check_slop.py`, parse `## Reviewed Assertion Replacements` exclusively from the frozen `spec_text` (never from worker-appended sections). Match entries strictly by file path and exact stripped baseline assertion line with 1-to-1 multiset consumption, and verify the test file adds at least as many assertion lines as were replaced. Keep the default `[TEST TAMPERING]` rejection for all other removed assertions.
