import { existsSync } from 'node:fs'
import path from 'node:path'
import type { HostResult } from 'orca/host'
import type { Disposable, OrcaWorkerApi } from 'orca/worker'
import { isLocalHost } from './lib/exec.ts'
import type { BoardData, JobDoneEvent, JobProgressEvent, RoutingPanelSaveInput, RoutingWorkspaceIdentity, WorkspaceSnapshot } from './protocol.ts'
import { clearProviderCooldown, loadBoard, loadModelLedger, loadUsage } from './services/board-usage.ts'
import { decideLearnedRule, decideProposal, loadInbox, loadRouting, saveRouting } from './services/routing-inbox.ts'
import { runBisectJob, runInitJob, runUpgradeApplyJob, runUpgradePlan } from './services/setup-ops.ts'

export type WorkerDeps = {
  loadBoard: typeof loadBoard
  loadUsage: typeof loadUsage
  clearProviderCooldown: typeof clearProviderCooldown
  loadModelLedger: typeof loadModelLedger
  loadRouting: typeof loadRouting
  saveRouting: typeof saveRouting
  loadInbox: typeof loadInbox
  decideProposal: typeof decideProposal
  decideLearnedRule: typeof decideLearnedRule
  runInitJob: typeof runInitJob
  runUpgradePlan: typeof runUpgradePlan
  runUpgradeApplyJob: typeof runUpgradeApplyJob
  runBisectJob: typeof runBisectJob
  existsSync: (targetPath: string) => boolean
}

export function createWorkerDeps(overrides?: Partial<WorkerDeps>): WorkerDeps {
  return {
    loadBoard, loadUsage, clearProviderCooldown, loadModelLedger,
    loadRouting, saveRouting, loadInbox, decideProposal, decideLearnedRule,
    runInitJob, runUpgradePlan, runUpgradeApplyJob, runBisectJob, existsSync,
    ...overrides,
  }
}

const activeDisposables: Disposable[] = []
const BOARD_PENDING_NOTICE = 'The Board is waiting for inception. Use your Lead session to create the project plan.'

function noFocusedWorkspace(): WorkspaceSnapshot {
  return { workspaceId: null, name: '', branch: null, path: null, hostId: null, isLocal: false, hasAidlc: false, notice: 'No focused workspace' }
}

export async function resolveWorkspaceSnapshot(
  orca: OrcaWorkerApi,
  deps: Pick<WorkerDeps, 'existsSync'> = { existsSync }
): Promise<WorkspaceSnapshot> {
  let context: HostResult<'workspace.readContext'> = null
  try {
    context = await orca.host.call('workspace.readContext')
  } catch {
    return noFocusedWorkspace()
  }
  if (!context) return noFocusedWorkspace()

  let workspaces: HostResult<'workspace.list'>['workspaces'] = []
  try {
    workspaces = (await orca.host.call('workspace.list')).workspaces
  } catch {
    workspaces = []
  }

  const matched = context.workspaceId
    ? workspaces.find((w) => w.id === context.workspaceId)
    : workspaces.find((w) => w.branch === context.branch && w.name === context.displayName) ??
      workspaces.find((w) => w.name === context.displayName) ??
      (context.branch ? workspaces.find((w) => w.branch === context.branch) : undefined)

  const workspaceId = context.workspaceId ?? matched?.id ?? null
  const workspacePath = matched?.path ?? null
  const repoName = matched?.project || (workspacePath ? path.basename(workspacePath) : '')
  const name = repoName || context.displayName || matched?.name || ''
  const branch = context.branch || matched?.branch || null
  const hostId = matched?.hostId ?? null
  const isLocal = isLocalHost(hostId, workspacePath)
  const hasAidlc =
    isLocal &&
    workspacePath !== null &&
    workspacePath.length > 0 &&
    deps.existsSync(path.join(workspacePath, '.agents', 'routing.json'))
  const notice = !isLocal
    ? 'Remote/WSL workspace: local AI-DLC file operations are disabled'
    : !hasAidlc
      ? 'This workspace is not initialized with Orca AI-DLC'
      : !deps.existsSync(path.join(workspacePath, 'docs', 'BOARD.json')) ? BOARD_PENDING_NOTICE : null

  return { workspaceId, name, branch, path: workspacePath, hostId, isLocal, hasAidlc, notice }
}

const routingIdentity = ({ isLocal, path, branch }: WorkspaceSnapshot): RoutingWorkspaceIdentity | null =>
  isLocal && path && branch ? { path, branch } : null

async function updateStatusBarNeutral(orca: OrcaWorkerApi, ws: WorkspaceSnapshot): Promise<void> {
  try {
    await orca.host.call('statusBar.update', {
      id: 'aidlc-status',
      text: 'AI-DLC',
      tone: 'neutral',
      tooltip: ws.notice ?? 'Orca AI-DLC',
    })
  } catch {
    return
  }
}

export async function refreshStatusBarAndAlerts(
  orca: OrcaWorkerApi,
  board: BoardData,
  alertedKeys: Set<string>
): Promise<void> {
  let text = 'AI-DLC'
  let tone: 'neutral' | 'accent' | 'success' | 'warning' = 'neutral'
  let tooltip = board.workspace.notice ?? 'Orca AI-DLC'

  if (board.workspace.hasAidlc) {
    const label = board.workspace.name || 'Orca AI-DLC'
    if (board.counts.needs_you > 0) {
      text = `AI-DLC: ${board.counts.needs_you} needs you`
      tone = 'warning'
      tooltip = `${label}: ${board.counts.needs_you} needs you`
    } else if (board.counts.running > 0) {
      text = `AI-DLC: ${board.counts.running} running`
      tone = 'accent'
      tooltip = `${label}: ${board.counts.running} running`
    } else if (board.tickets.length === 0) {
      text = 'AI-DLC: ready'
      tone = 'neutral'
      tooltip = `${label}: no tickets`
    } else {
      text = `AI-DLC: ${board.counts.done}/${board.tickets.length} done`
      tone = 'success'
      tooltip = `${label}: ${board.counts.done}/${board.tickets.length} done`
    }
  }

  try {
    await orca.host.call('statusBar.update', { id: 'aidlc-status', text, tone, tooltip })
  } catch {
    void 0
  }

  for (const ticket of board.tickets) {
    if (ticket.status !== 'BLOCKED' && ticket.status !== 'PENDING_USER_REVIEW') continue
    const key = `${ticket.id}:${ticket.status}`
    if (alertedKeys.has(key)) continue
    alertedKeys.add(key)
    const message = `${ticket.id} is ${ticket.status}`
    try {
      await orca.host.call('notifications.show', { title: 'Orca AI-DLC', body: message })
    } catch {
      void 0
    }
    orca.panels.post('board.alert', { ticketId: ticket.id, status: ticket.status, message })
  }
}

function resolveWorkspaceFilePath(
  ws: WorkspaceSnapshot,
  requestedPath: string
): { ok: true; relativePath: string } | { ok: false; error: string } {
  if (!ws.workspaceId || !ws.path) return { ok: false, error: 'No focused workspace.' }
  if (!ws.isLocal) return { ok: false, error: ws.notice ?? 'Remote workspace is not supported.' }
  const trimmed = requestedPath.trim()
  if (!trimmed) return { ok: false, error: 'File path is required.' }
  const root = path.resolve(ws.path)
  const rel = path.relative(root, path.resolve(root, trimmed))
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    return { ok: false, error: 'File path must stay within the active workspace.' }
  }
  return { ok: true, relativePath: rel.split(path.sep).join('/') }
}

export function createActivate(overrides?: Partial<WorkerDeps>): (orca: OrcaWorkerApi) => void {
  const deps = createWorkerDeps(overrides)
  return function activateWithDeps(orca: OrcaWorkerApi): void {
    const alertedKeys = new Set<string>()
    let jobSeq = 0
    const emitProgress = (ev: JobProgressEvent): void => orca.panels.post('job.progress', ev)
    const emitDone = (ev: JobDoneEvent): void => orca.panels.post('job.done', ev)
    const track = (d: Disposable): void => {
      activeDisposables.push(d)
    }
    const withWs =
      <I, O>(fn: (ws: WorkspaceSnapshot, input: I) => Promise<O>) =>
      async (input: I): Promise<O> =>
        fn(await resolveWorkspaceSnapshot(orca, deps), input)

    const startAsyncJob = (
      kind: JobDoneEvent['kind'],
      runner: (jobId: string, emit: (ev: JobProgressEvent) => void, onDone: (ev: JobDoneEvent) => void) => Promise<void>
    ): { jobId: string; kind: JobDoneEvent['kind'] } => {
      const jobId = `${kind}-${Date.now()}-${++jobSeq}`
      void runner(jobId, emitProgress, emitDone).catch((err) => {
        emitDone({
          jobId, kind, ok: false, code: 1,
          output: err instanceof Error ? err.message : String(err), conflicts: [], resultJson: null,
        })
      })
      return { jobId, kind }
    }

    const refreshIfAidlc = async (ws: WorkspaceSnapshot, fallbackNeutral: boolean): Promise<void> => {
      if (!ws.hasAidlc || ws.notice === BOARD_PENDING_NOTICE) {
        if (fallbackNeutral) await updateStatusBarNeutral(orca, ws)
        return
      }
      try {
        await refreshStatusBarAndAlerts(orca, await deps.loadBoard(ws), alertedKeys)
      } catch {
        if (fallbackNeutral) await updateStatusBarNeutral(orca, ws)
      }
    }

    track(orca.panels.handle('orca.liveSync', withWs(async (ws) => {
      let agents: HostResult<'agents.list'>['agents'] = []
      let workspaces: HostResult<'workspace.list'>['workspaces'] = []
      try {
        if (orca.host.has('agents.list')) agents = (await orca.host.call('agents.list', ws.workspaceId ? { workspaceId: ws.workspaceId } : undefined)).agents
      } catch { agents = [] }
      try {
        if (orca.host.has('workspace.list')) workspaces = (await orca.host.call('workspace.list', { includeStatus: true })).workspaces
      } catch { workspaces = [] }
      const worktrees = workspaces.filter((w) => w.kind === 'worktree')
      const matching = ws.name ? worktrees.filter((w) => w.project === ws.name) : []
      return {
        agents: agents.map((a) => ({ terminalId: a.terminalId, title: a.title, agent: a.agent, state: a.state,
          stateStartedAt: a.stateStartedAt, sessionId: a.sessionId ?? null, taskTitle: a.task?.title ?? null })),
        worktrees: (matching.length ? matching : worktrees).map((w) => ({ workspaceId: w.id, name: w.name,
          branch: w.branch, path: w.path, state: w.status?.state ?? null, unread: w.status?.unread ?? false,
          terminalCount: w.status?.terminalCount ?? 0 })),
        updatedAt: new Date().toISOString(),
      }
    })))
    track(orca.panels.handle('orca.focusTerminal', async (input) => {
      if (!input?.terminalId?.trim()) return { ok: false, error: 'Terminal ID is required.' }
      try {
        const { focused } = await orca.host.call('terminal.focus', { terminalId: input.terminalId })
        return { ok: focused, error: focused ? null : 'Could not focus terminal.' }
      } catch (err) { return { ok: false, error: err instanceof Error ? err.message : String(err) } }
    }))
    track(orca.panels.handle('orca.openWorkspace', async (input) => {
      if (!input?.workspaceId?.trim()) return { ok: false, error: 'Workspace ID is required.' }
      try {
        await orca.host.call('workspace.open', { workspaceId: input.workspaceId })
        return { ok: true, error: null }
      } catch (err) { return { ok: false, error: err instanceof Error ? err.message : String(err) } }
    }))
    track(orca.panels.handle('workspace.info', () => resolveWorkspaceSnapshot(orca, deps)))
    track(
      orca.panels.handle(
        'board.load',
        withWs(async (ws) => {
          if (ws.notice === BOARD_PENDING_NOTICE) {
            await updateStatusBarNeutral(orca, ws)
            return {
              workspace: ws, generatedAt: new Date().toISOString(),
              counts: { running: 0, needs_you: 0, waiting_lead: 0, pending: 0, done: 0 },
              tickets: [], health: [], error: null,
            }
          }
          const board = await deps.loadBoard(ws)
          await refreshStatusBarAndAlerts(orca, board, alertedKeys)
          return board
        })
      )
    )
    track(orca.panels.handle('usage.load', withWs((ws) => deps.loadUsage(ws))))
    track(orca.panels.handle('usage.clearCooldown', withWs((ws, inp) => deps.clearProviderCooldown(ws, inp.provider))))
    track(orca.panels.handle('ledger.load', withWs((ws, inp) => deps.loadModelLedger(ws, inp))))
    track(orca.panels.handle('routing.load', withWs(async (ws) => ({
      ...await deps.loadRouting(ws), identity: routingIdentity(ws),
    }))))
    track(orca.panels.handle('routing.save', withWs(async (ws, input: RoutingPanelSaveInput) => {
      const focused = routingIdentity(ws)
      if (!focused || !input?.identity?.path || !input.identity.branch)
        return { ok: false, error: 'Workspace context is unavailable. Reload Routing to retry.' }
      if (focused.path !== input.identity.path || focused.branch !== input.identity.branch)
        return { ok: false, error: 'The focused workspace or branch changed. Reload Routing to retry.' }
      return deps.saveRouting(ws, input)
    })))
    track(orca.panels.handle('inbox.load', withWs((ws, inp) => deps.loadInbox(ws, inp?.includeDecided))))
    track(orca.panels.handle('inbox.decideProposal', withWs((ws, inp) => deps.decideProposal(ws, inp))))
    track(orca.panels.handle('inbox.decideRule', withWs((ws, inp) => deps.decideLearnedRule(ws, inp))))
    track(orca.panels.handle('ops.upgradePlan', withWs((ws, inp) => deps.runUpgradePlan(ws, inp))))
    track(
      orca.panels.handle(
        'file.open',
        withWs(async (ws, inp) => {
          const check = resolveWorkspaceFilePath(ws, inp?.path ?? '')
          if (!check.ok || !ws.workspaceId) return { ok: false, error: check.ok ? 'No focused workspace.' : check.error }
          try {
            await orca.host.call('editor.open', { workspaceId: ws.workspaceId, path: check.relativePath })
            return { ok: true, error: null }
          } catch (err) {
            return { ok: false, error: err instanceof Error ? err.message : String(err) }
          }
        })
      )
    )
    track(
      orca.panels.handle(
        'ops.init',
        withWs(async (ws, inp) => startAsyncJob('init', (id, emit, done) => deps.runInitJob(ws, inp, emit, done, id)))
      )
    )
    track(
      orca.panels.handle(
        'ops.upgradeApply',
        withWs(async (ws, inp) =>
          startAsyncJob('upgrade_apply', (id, emit, done) => deps.runUpgradeApplyJob(ws, inp, emit, done, id))
        )
      )
    )
    track(
      orca.panels.handle(
        'ops.bisect',
        withWs(async (ws, inp) => startAsyncJob('bisect', (id, emit, done) => deps.runBisectJob(ws, inp, emit, done, id)))
      )
    )
    track(
      orca.events.on('workspace.changed', async () => {
        const ws = await resolveWorkspaceSnapshot(orca, deps)
        orca.panels.post('workspace.updated', ws)
        await refreshIfAidlc(ws, true)
      })
    )
    track(
      orca.events.on('agent.status.changed', async () => {
        await refreshIfAidlc(await resolveWorkspaceSnapshot(orca, deps), false)
        orca.panels.post('board.refresh', { reason: 'agent_status' })
      })
    )
    track(
      orca.commands.register('aidlc.openPanel', async () => {
        const ws = await resolveWorkspaceSnapshot(orca, deps)
        await refreshIfAidlc(ws, true)
        if (!ws.workspaceId && !ws.name) return 'Orca AI-DLC: No focused workspace'
        if (!ws.hasAidlc || ws.notice) return `Orca AI-DLC (${ws.name}): ${ws.notice ?? 'Not initialized'}`
        return `Orca AI-DLC (${ws.name}): ready`
      })
    )
    void resolveWorkspaceSnapshot(orca, deps)
      .then((ws) => refreshIfAidlc(ws, true))
      .catch(() => void 0)
  }
}

export default function activate(orca: OrcaWorkerApi): void {
  createActivate()(orca)
}

export function deactivate(): void {
  while (activeDisposables.length > 0) activeDisposables.pop()?.dispose()
}
