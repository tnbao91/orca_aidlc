# Orca AI-DLC

A project template and sidebar plugin for [Orca](https://orca.dev). One Lead
plans tickets and coordinates workers. Each assignment uses one worker to
implement and self-review. Dispatch then runs the hard gate and the ticket's
verification commands.

## Quick start

Install Orca, Git, Python 3.10+ and at least one agent CLI that Orca supports.
Use GitHub CLI (`gh`) for PRs, and Node.js and Playwright for visual checks.

```bash
curl -fsSL https://raw.githubusercontent.com/tnbao91/orca_aidlc/main/.agents/scripts/init.py | python3 - ~/my-game
```

Open `~/my-game` in Orca, start a Lead session and describe what you want to
build. The Lead asks about your requirements before writing your PRD,
architecture and ticket board. For an existing project, run
`python3 .agents/scripts/init.py --add /path/to/project` from a clone of
this repo. The installer preserves the project's own docs.

If you open a direct clone as a new project, tell the Lead to set up a new
project so it starts with specs and tickets based on your answers.
[Setup and upgrades](docs/OPERATIONS.md#setup-and-upgrades) covers routing
checks, GitHub setup and template updates.

## Orca plugin

Enable plugins in **Settings → Plugins** and install the sidebar separately.

```bash
orca plugin install tnbao91/orca_aidlc
```

Review the trusted worker's requested capabilities and rerun the installation
with the `--approve` command Orca prints. Open **Orca AI-DLC** from the sidebar
or the **AI-DLC** status bar item.

| Tab | Use it to |
| --- | --- |
| **Board** | Track tickets and running agents, open worktrees and terminals, and check provider quotas, cooldowns and project health. |
| **Model Ledger** | Compare model outcomes, run times and reported token usage or costs. Inspect ticket history and export results. |
| **Routing** | Manage providers, models, complexity settings and thresholds. |
| **Inbox** | Review proposals, learned rules and visual evidence, and track decisions. |
| **Setup** | Initialize or check a project, preview template upgrades and find the ticket that broke a batch. |

## Workflow

The Lead follows [AGENTS.md](AGENTS.md) to prepare the project's PRD,
architecture and ticket board, then writes a handoff for each ticket.

- For one ticket, use `worker_guard.py` with `--trust-verify`. For a batch, use
  `scheduler.py` on a clean feature branch. It runs tickets in separate
  worktrees and verifies and publishes them serially.
- Each assignment allows one same-session retry after a counted failure.
  After two failures the Lead can open a second assignment. After a further
  two failures the ticket is blocked. Explicit user approval can authorize
  one Tier 1 launch for that ticket.
- Find commands for dispatch, approvals and recovery in the
  [operations guide](docs/OPERATIONS.md#running-tickets).

```bash
python3 .agents/scripts/board.py --text
python3 .agents/scripts/model_ledger.py
```

## Presets

| Preset | Use case |
| --- | --- |
| [Playable](.agents/presets/playable/README.md) | HTML5 playable ads with packaging and runtime checks. |
| [Unity mobile](.agents/presets/unity-mobile/README.md) | Android and iOS projects verified in Unity batch mode. |

The [operations guide](docs/OPERATIONS.md) also covers routing, CI, recordings
and local state. Licensed under [MIT](LICENSE).
