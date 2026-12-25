# SYSTEM ARCHITECTURE
- **Version:** `v1.1`

## 1. Tech Stack & Approved Dependencies
- **Language / Runtime:** TypeScript strict (transpiled natively by Orca, zero external npm packages, no `package.json`).
- **UI Framework:** Orca Declarative Components (`ui: "components"` imported from `orca`), reactive atoms (`atom`, `read`, `set`, `update`).
- **Worker Runtime:** Orca `trusted-worker` (out-of-process Node.js using only Node built-ins `node:child_process`, `node:fs`, `node:fs/promises`, `node:path`).
- **Testing & Verification:** `orca plugin validate . --json`, `orca plugin test . --json` (`orca/testing` `mount` & `mountWorker`), `orca plugin check . --json` (`defineCheck`).

## 2. Directory & Context-Encoded File Naming
- `orca-plugin.json`: Orca plugin manifest v2 at repository root.
- `tsconfig.json`: Extends `./.orca/types/tsconfig.json`, includes `plugin`.
- `plugin/protocol.ts`: Pure shared TypeScript types and `declare module 'orca'` `PluginRequests` / `PluginPanelEvents` contract (zero runtime side effects).
- `plugin/lib/exec.ts`: Safe `execFile` / `spawn` helpers (no shell), git common-dir resolution, and local workspace guard.
- `plugin/services/board-usage.ts`: Board, health check, live Orca account usage, `usage.json` cooldowns, Clear Cooldown, and model ledger service.
- `plugin/services/routing-inbox.ts`: Routing/config load-validate-save, installed models check, proposals, learned rules, and visual evidence service.
- `plugin/services/setup-ops.ts`: Async job runner for `init.py`, `upgrade.py`, and `find_bad_ticket.py` with streaming progress events.
- `plugin/worker.ts`: Worker entrypoint (`export default function activate(orca)`), panel request routing, workspace watcher, status bar updates, commands, and notifications.
- `plugin/ui/board-tab.tsx`: Board & Quick Health tab component.
- `plugin/ui/usage-tab.tsx`: Provider Usage, Cooldowns & Model Ledger tab component.
- `plugin/ui/routing-tab.tsx`: Routing & Agent Config editor tab component.
- `plugin/ui/inbox-tab.tsx`: Proposals, Learned Rules & Visual Evidence tab component.
- `plugin/ui/setup-tab.tsx`: Init, Upgrade & Find Bad Ticket tab component.
- `plugin/panel.tsx`: Root 5-tab panel shell, atoms, and worker bridge.
- `plugin/panel.check.ts`: `defineCheck` scenarios for `orca plugin check`.

## 3. Code Hygiene & Safety
- **Zero Code Comments (Unless URL):** Code must be self-documenting; comments are banned unless linking an upstream spec URL (`https://...`).
- **No Unsolicited Markdown:** Do not create extra `.md` files.
- **No `any` or Type Suppressions:** Strict TypeScript throughout; validate external JSON with narrow type guards.
- **No Shell Execution:** Never pass `shell: true` to `child_process`. Never construct shell command strings.

## 4. Learned Rules (Steering Memory)
- Orca `components` panels have no DOM, no React hooks, and no `className`/`style`: state lives exclusively in `orca` atoms (`atom`, `read`, `set`, `update`), and never call `set`/`update` during render.
- Orca worker `main` MUST `export default function activate(orca)` (named export is never called).
- Long-running operations (>30s) must return a job id immediately and emit progress/completion via `orca.panels.post`.
