import assert from 'node:assert/strict'
import path from 'node:path'
import { describe, mockHost, mount, mountWorker, test } from 'orca/testing'
import scenarios from "./panel.check.ts"
import * as panelModule from "./panel.tsx"
import { runUpgradePlan } from "./services/setup-ops.ts"
import type { BoardData, BoardTicket, RoutingData, RoutingPanelSaveInput, RoutingPanelSnapshot, RoutingSaveResult, RoutingSnapshot, WorkspaceSnapshot } from './protocol.ts'
import { createActivate, deactivate, type WorkerDeps } from './worker.ts'

const LOCAL_PATH = '/repo/app'
const LOCAL_WS = { id: 'ws-1', kind: 'worktree' as const, name: 'app', path: LOCAL_PATH, branch: 'main', hostId: 'local' }
const LOCAL_CTX = { workspaceId: 'ws-1', branch: 'main', displayName: 'app', terminals: [] }

function makeHost(
  context: { workspaceId?: string; branch: string; displayName: string; terminals: { id: string }[] } | null = LOCAL_CTX,
  workspaces: { id: string; kind: 'worktree' | 'folder'; name: string; path: string; branch: string | null; hostId: string | null }[] = [LOCAL_WS]
) {
  return mockHost({
    results: {
      'workspace.readContext': context,
      'workspace.list': { workspaces, truncated: false },
      'statusBar.update': { ok: true },
      'notifications.show': { delivered: true },
      'editor.open': { opened: true },
    },
  })
}

function makeTicket(id: string, status: string, column: BoardTicket['column']): BoardTicket {
  return {
    id, title: `Ticket ${id}`, column, status, role: null, agent: null, provider: null,
    failures: 0, dependsOn: [], blockedReason: null, proposalsCount: 0,
    handoffPath: null, reviewPath: null, evidenceDir: null, updatedAt: null,
  }
}

function makeBoard(ws: WorkspaceSnapshot, tickets: BoardTicket[], counts: BoardData['counts']): BoardData {
  return { workspace: ws, generatedAt: '2026-01-01T00:00:00Z', counts, tickets, health: [], error: null }
}

const aidlcExists = (target: string): boolean =>
  target === path.join(LOCAL_PATH, '.agents', 'routing.json') || target === path.join(LOCAL_PATH, 'docs', 'BOARD.json')

describe('worker workspace.info', () => {
  test('resolves local AI-DLC, non-AI-DLC, remote SSH, fallback, and null workspaces', async () => {
    const w1 = await mountWorker({ default: createActivate({ existsSync: aidlcExists }), deactivate }, { host: makeHost() })
    const localInfo = await w1.request('workspace.info')
    assert.equal(localInfo.isLocal, true)
    assert.equal(localInfo.hasAidlc, true)
    assert.equal(localInfo.notice, null)
    assert.equal(localInfo.path, LOCAL_PATH)
    await w1.deactivate()

    const w2 = await mountWorker({ default: createActivate({ existsSync: () => false }), deactivate }, { host: makeHost() })
    const nonAidlc = await w2.request('workspace.info')
    assert.equal(nonAidlc.isLocal, true)
    assert.equal(nonAidlc.hasAidlc, false)
    assert.match(nonAidlc.notice ?? '', /not initialized/)
    await w2.deactivate()

    const sshHost = makeHost(
      { branch: 'feat', displayName: 'remote-app', terminals: [] },
      [{ id: 'ws-ssh', kind: 'worktree', name: 'remote-app', path: '/srv/app', branch: 'feat', hostId: 'ssh:prod' }]
    )
    const w3 = await mountWorker({ default: createActivate({ existsSync: () => true }), deactivate }, { host: sshHost })
    const sshInfo = await w3.request('workspace.info')
    assert.equal(sshInfo.workspaceId, 'ws-ssh')
    assert.equal(sshInfo.isLocal, false)
    assert.equal(sshInfo.hasAidlc, false)
    assert.match(sshInfo.notice ?? '', /Remote\/WSL/)
    await w3.deactivate()

    const w4 = await mountWorker({ default: createActivate(), deactivate }, { host: makeHost(null, []) })
    const noneInfo = await w4.request('workspace.info')
    assert.equal(noneInfo.workspaceId, null)
    assert.equal(noneInfo.notice, 'No focused workspace')
    await w4.deactivate()
  })
})

describe('worker board.load status bar and alerts', () => {
  test('updates statusBar tone for needs_you, running, done and deduplicates alerts', async () => {
    const host = makeHost()
    let mode: 'needs' | 'running' | 'done' = 'needs'
    const worker = await mountWorker(
      {
        default: createActivate({
          existsSync: aidlcExists,
          loadBoard: async (ws) => {
            if (mode === 'needs') {
              return makeBoard(
                ws,
                [makeTicket('T-01', 'BLOCKED', 'needs_you'), makeTicket('T-02', 'PENDING_USER_REVIEW', 'needs_you')],
                { running: 0, needs_you: 2, waiting_lead: 0, pending: 0, done: 0 }
              )
            }
            if (mode === 'running') {
              return makeBoard(ws, [makeTicket('T-01', 'BLOCKED', 'needs_you'), makeTicket('T-03', 'IN_PROGRESS', 'running')], {
                running: 1, needs_you: 0, waiting_lead: 0, pending: 0, done: 0,
              })
            }
            return makeBoard(ws, [makeTicket('T-01', 'DONE', 'done'), makeTicket('T-02', 'DONE', 'done')], {
              running: 0, needs_you: 0, waiting_lead: 0, pending: 0, done: 2,
            })
          },
        }),
        deactivate,
      },
      { host }
    )
    const latestBar = () => (host.callsOf('statusBar.update') as { text: string; tone: string }[]).at(-1)

    await worker.request('board.load')
    assert.equal(latestBar()?.tone, 'warning')
    assert.equal(latestBar()?.text, 'AI-DLC: 2 needs you')

    await worker.request('board.load')
    mode = 'running'
    await worker.request('board.load')
    assert.equal(latestBar()?.tone, 'accent')
    assert.equal(latestBar()?.text, 'AI-DLC: 1 running')

    mode = 'done'
    await worker.request('board.load')
    assert.equal(latestBar()?.tone, 'success')
    assert.equal(latestBar()?.text, 'AI-DLC: 2/2 done')

    assert.equal(host.callsOf('notifications.show').length, 2)
    assert.equal(worker.posts.filter((p) => p.event === 'board.alert').length, 2)
    await worker.deactivate()
  })
})

describe('worker file.open', () => {
  test('opens in-workspace files and rejects path traversal outside workspace', async () => {
    const host = makeHost()
    const worker = await mountWorker({ default: createActivate({ existsSync: aidlcExists }), deactivate }, { host })

    assert.deepEqual(await worker.request('file.open', { path: 'docs/BOARD.json' }), { ok: true, error: null })
    assert.deepEqual(host.callsOf('editor.open')[0], { workspaceId: 'ws-1', path: 'docs/BOARD.json' })

    const absRes = await worker.request('file.open', { path: path.join(LOCAL_PATH, '.agents/handoff.md') })
    assert.deepEqual(absRes, { ok: true, error: null })
    assert.deepEqual(host.callsOf('editor.open')[1], { workspaceId: 'ws-1', path: '.agents/handoff.md' })

    const badRes = await worker.request('file.open', { path: '../outside.txt' })
    assert.equal(badRes.ok, false)
    assert.ok(badRes.error)
    assert.equal(host.callsOf('editor.open').length, 2)
    await worker.deactivate()
  })
})

describe('worker async ops jobs, events, commands, and service delegation', () => {
  test('returns job handles immediately and posts job.progress + job.done for init, upgradeApply, bisect', async () => {
    const worker = await mountWorker(
      {
        default: createActivate({
          existsSync: aidlcExists,
          runInitJob: async (_ws, _in, emit, onDone, jobId) => {
            emit({ jobId, kind: 'init', stream: 'stdout', chunk: 'init' })
            onDone({ jobId, kind: 'init', ok: true, code: 0, output: 'done', conflicts: [], resultJson: null })
          },
          runUpgradeApplyJob: async (_ws, _in, emit, onDone, jobId) => {
            emit({ jobId, kind: 'upgrade_apply', stream: 'stdout', chunk: 'upg' })
            onDone({ jobId, kind: 'upgrade_apply', ok: true, code: 0, output: 'done', conflicts: [], resultJson: null })
          },
          runBisectJob: async (_ws, _in, emit, onDone, jobId) => {
            emit({ jobId, kind: 'bisect', stream: 'stdout', chunk: 'bis' })
            onDone({ jobId, kind: 'bisect', ok: true, code: 0, output: '{}', conflicts: [], resultJson: { found: true } })
          },
        }),
        deactivate,
      },
      { host: makeHost() }
    )

    assert.equal((await worker.request('ops.init', { mode: 'check', folder: '.' })).kind, 'init')
    assert.equal((await worker.request('ops.upgradeApply', {})).kind, 'upgrade_apply')
    assert.equal((await worker.request('ops.bisect', { cmd: 'npm test' })).kind, 'bisect')
    await new Promise((r) => setTimeout(r, 10))

    assert.equal(worker.posts.filter((p) => p.event === 'job.progress').length, 3)
    assert.equal(worker.posts.filter((p) => p.event === 'job.done').length, 3)
    await worker.deactivate()
  })

  test('handles workspace.changed, openPanel command, and delegates remaining service requests', async () => {
    const called: string[] = []
    const overrides: Partial<WorkerDeps> = {
      existsSync: aidlcExists,
      loadBoard: async (ws) => makeBoard(ws, [], { running: 0, needs_you: 0, waiting_lead: 0, pending: 0, done: 0 }),
      loadUsage: async () => (called.push('usage.load'), { thresholdPercent: 90, accounts: [], cooldowns: [], updatedAt: '', error: null }),
      clearProviderCooldown: async (_ws, p) => (called.push(`usage.clearCooldown:${p}`), { ok: true, output: 'ok' }),
      loadModelLedger: async (_ws, f) => (called.push(`ledger.load:${f?.role ?? ''}`), { rows: [], totalRuns: 0, error: null }),
      loadRouting: async () => (called.push('routing.load'), { routing: null, config: null, installed: [], error: null }),
      saveRouting: async () => (called.push('routing.save'), { ok: true, error: null }),
      loadInbox: async (_ws, inc) => (called.push(`inbox.load:${String(Boolean(inc))}`), { proposals: [], rules: [], evidence: [], error: null }),
      decideProposal: async (_ws, inp) => (called.push(`inbox.decideProposal:${inp.id}`), { ok: true, output: 'ok' }),
      decideLearnedRule: async (_ws, inp) => (called.push(`inbox.decideRule:${inp.kind}`), { ok: true, output: 'ok' }),
      runUpgradePlan: async () => (called.push('ops.upgradePlan'), { ok: true, currentCommit: 'abc', items: [], diff: '', rawOutput: '', error: null }),
    }
    const worker = await mountWorker({ default: createActivate(overrides), deactivate }, { host: makeHost() })

    await worker.emit('workspace.changed', { context: LOCAL_CTX })
    assert.ok(worker.posts.some((p) => p.event === 'workspace.updated'))
    assert.equal(await worker.command('aidlc.openPanel'), 'Orca AI-DLC (app): ready')

    await worker.request('usage.load')
    await worker.request('usage.clearCooldown', { provider: 'openai' })
    await worker.request('ledger.load', { role: 'audit' })
    await worker.request('routing.load')
    await worker.request('routing.save', { routing: {} as RoutingData, identity: { path: LOCAL_PATH, branch: LOCAL_CTX.branch } })
    await worker.request('inbox.load', { includeDecided: true })
    await worker.request('inbox.decideProposal', { id: 'p1', decision: 'accepted', note: 'yes' })
    await worker.request('inbox.decideRule', { kind: 'slop', decision: 'added', where: 'docs/ARCHITECTURE.md', note: 'n' })
    await worker.request('ops.upgradePlan', { diff: true })

    assert.deepEqual(called, [
      'usage.load',
      'usage.clearCooldown:openai',
      'ledger.load:audit',
      'routing.load',
      'routing.save',
      'inbox.load:true',
      'inbox.decideProposal:p1',
      'inbox.decideRule:slop',
      'ops.upgradePlan',
    ])
    await worker.deactivate()
  })
})

describe('worker live sync', () => {
  test('maps agents and project worktrees and falls back when no project matches', async () => {
    const workspaces = [
      { ...LOCAL_WS, project: 'app', status: { state: 'working', unread: true, terminalCount: 2, lastActivityAt: null } },
      { ...LOCAL_WS, id: 'ws-2', name: 'other', project: 'other' },
      { ...LOCAL_WS, id: 'folder', kind: 'folder', project: 'app' },
    ]
    const host = makeHost()
    host.respond('workspace.list', { workspaces, truncated: false })
    host.respond('agents.list', { agents: [{ terminalId: 'term', title: 'Lead', agent: 'codex', state: 'working', stateStartedAt: 42, sessionId: 'session', task: { title: 'Build' } }, { terminalId: null, title: null, agent: null, state: 'done', stateStartedAt: 43 }] })
    const worker = await mountWorker({ default: createActivate(), deactivate }, { host })
    const result = await worker.request('orca.liveSync')
    assert.deepEqual(result.agents, [
      { terminalId: 'term', title: 'Lead', agent: 'codex', state: 'working', stateStartedAt: 42, sessionId: 'session', taskTitle: 'Build' },
      { terminalId: null, title: null, agent: null, state: 'done', stateStartedAt: 43, sessionId: null, taskTitle: null },
    ])
    assert.deepEqual(result.worktrees, [{ workspaceId: 'ws-1', name: 'app', branch: 'main', path: LOCAL_PATH, state: 'working', unread: true, terminalCount: 2 }])
    assert.ok(!Number.isNaN(Date.parse(result.updatedAt)))
    assert.deepEqual(host.callsOf('agents.list').at(-1), { workspaceId: 'ws-1' })
    assert.deepEqual(host.callsOf('workspace.list').at(-1), { includeStatus: true })
    host.respond('workspace.list', { workspaces: [{ ...LOCAL_WS, project: 'different' }], truncated: false })
    const fallback = await worker.request('orca.liveSync')
    assert.equal(fallback.worktrees.length, 1)
    assert.equal(fallback.worktrees[0].state, null)
    await worker.deactivate()
  })

  test('survives independent host failures', async () => {
    const host = makeHost()
    const worker = await mountWorker({ default: createActivate(), deactivate }, { host })
    host.respond('agents.list', () => { throw new Error('agents unavailable') })
    const noAgents = await worker.request('orca.liveSync')
    assert.deepEqual(noAgents.agents, [])
    assert.equal(noAgents.worktrees.length, 1)
    host.respond('agents.list', { agents: [{ terminalId: null, title: null, agent: null, state: 'done', stateStartedAt: 1 }] })
    host.respond('workspace.list', () => { throw new Error('workspaces unavailable') })
    const noWorkspaces = await worker.request('orca.liveSync')
    assert.equal(noWorkspaces.agents.length, 1)
    assert.deepEqual(noWorkspaces.worktrees, [])
    await worker.deactivate()
  })

  test('focuses terminals and opens workspaces with validation and errors', async () => {
    const host = makeHost()
    host.respond('terminal.focus', { focused: true })
    host.respond('workspace.open', { opened: true })
    const worker = await mountWorker({ default: createActivate(), deactivate }, { host })
    assert.deepEqual(await worker.request('orca.focusTerminal', { terminalId: ' ' }), { ok: false, error: 'Terminal ID is required.' })
    assert.deepEqual(await worker.request('orca.openWorkspace', { workspaceId: '\t' }), { ok: false, error: 'Workspace ID is required.' })
    assert.equal(host.callsOf('terminal.focus').length, 0)
    assert.equal(host.callsOf('workspace.open').length, 0)
    assert.deepEqual(await worker.request('orca.focusTerminal', { terminalId: 't1' }), { ok: true, error: null })
    assert.deepEqual(await worker.request('orca.openWorkspace', { workspaceId: 'w1' }), { ok: true, error: null })
    assert.deepEqual(host.callsOf('terminal.focus')[0], { terminalId: 't1' })
    assert.deepEqual(host.callsOf('workspace.open')[0], { workspaceId: 'w1' })
    host.respond('terminal.focus', { focused: false })
    assert.deepEqual(await worker.request('orca.focusTerminal', { terminalId: 't1' }), { ok: false, error: 'Could not focus terminal.' })
    host.respond('terminal.focus', () => { throw new Error('focus failed') })
    host.respond('workspace.open', () => { throw new Error('open failed') })
    assert.match((await worker.request('orca.focusTerminal', { terminalId: 't1' })).error ?? '', /focus failed/)
    assert.match((await worker.request('orca.openWorkspace', { workspaceId: 'w1' })).error ?? '', /open failed/)
    await worker.deactivate()
  })

  test('posts a refresh after agent status changes', async () => {
    const worker = await mountWorker({ default: createActivate(), deactivate }, { host: makeHost() })
    await worker.emit('agent.status.changed', { workspaceId: 'ws-1', paneKey: 'p', state: 'working', receivedAt: 1 })
    assert.ok(worker.posts.some((p) => p.event === 'board.refresh' && (p.payload as { reason: string }).reason === 'agent_status'))
    await worker.deactivate()
  })
})

const requests = scenarios.populated.requests

test('pre-Board Setup can preview an upgrade and the Board starts loading after inception', async () => {
  const host = makeHost()
  let boardExists = false
  let boardError: string | null = null
  const commands: string[][] = []
  const worker = await mountWorker({ default: createActivate({
    existsSync: (target) => target === path.join(LOCAL_PATH, '.agents', 'routing.json') ||
      (boardExists && target === path.join(LOCAL_PATH, 'docs', 'BOARD.json')),
    runUpgradePlan: (ws, input) => runUpgradePlan(ws, input, async (_cmd, args) => {
      commands.push([...args])
      return { ok: true, code: 0, stdout: '  ADD      .agents/new.py\n--- /dev/null\n+++ b/.agents/new.py', stderr: '', timedOut: false }
    }),
    loadBoard: async (ws) => {
      commands.push(['.agents/scripts/board.py', '--json'])
      return boardError ? { ...makeBoard(ws, [], requests['board.load'].counts), error: boardError }
        : makeBoard(ws, [makeTicket('T-01', 'BLOCKED', 'needs_you')], { ...requests['board.load'].counts, running: 0, needs_you: 1 })
    },
  }), deactivate }, { host })
  const initial = await worker.request('workspace.info')
  const waiting = await worker.request('board.load')
  await worker.emit('agent.status.changed', { workspaceId: LOCAL_WS.id, paneKey: 'p', state: 'working', receivedAt: 1 })
  assert.equal(initial.hasAidlc, true)
  assert.match(initial.notice ?? '', /waiting for inception/i)
  assert.equal(waiting.workspace.notice, initial.notice)
  assert.equal(waiting.error, null)
  assert.deepEqual(waiting.tickets, [])
  assert.deepEqual(commands, [])
  assert.equal(host.callsOf('notifications.show').length, 0)
  assert.equal(worker.posts.some((post) => post.event === 'board.alert'), false)

  const panel = await mount(panelModule, { host: mockHost({ requests: {
    ...requests,
    'workspace.info': () => worker.request('workspace.info'),
    'board.load': () => worker.request('board.load'),
    'ops.upgradePlan': () => worker.request('ops.upgradePlan', { diff: true }),
  } }) })
  assert.ok(panel.find({ text: /waiting for inception/i }))
  await panel.select({ label: 'Orca AI-DLC sections' }, 'setup')
  assert.equal(panel.find({ text: 'Check Upgrade' })?.disabled, false)
  await panel.press({ text: 'Check Upgrade' })
  assert.deepEqual(commands, [['.agents/scripts/upgrade.py', '--diff']])
  assert.ok(panel.find({ type: 'CodeView' }))

  boardExists = true
  await panel.press({ type: 'IconButton', label: 'Refresh' })
  assert.equal(panel.find({ text: /waiting for inception/i }), null)
  await panel.select({ label: 'Orca AI-DLC sections' }, 'board')
  assert.ok(panel.find({ text: 'Ticket T-01' }))
  assert.equal(host.callsOf('notifications.show').length, 1)
  boardError = 'Invalid docs/BOARD.json'
  assert.equal((await worker.request('board.load')).error, boardError)
  await panel.unmount()
  await worker.deactivate()
})

const a = { ...requests['workspace.info'], workspaceId: 'a', name: 'Workspace A', path: '/a', branch: 'main' }
const b = { ...a, workspaceId: 'b', name: 'Workspace B', path: '/b', branch: 'feature' }
const save = { type: 'Button', text: 'Save Routing' }
const routingTab = { label: 'Orca AI-DLC sections' }

function snapshot(ws: typeof a, provider: string): RoutingPanelSnapshot & { routing: RoutingData; identity: NonNullable<RoutingPanelSnapshot['identity']> } {
  const { routing } = requests['routing.load']
  return {
    routing: { ...routing, providers: { [provider]: true }, catalog: [{ agent: provider, provider, tier: 2 }] },
    config: { defaultLead: provider, agents: {} }, installed: [], error: null,
    identity: { path: ws.path, branch: ws.branch },
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: Error) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

async function routingPanel(load: () => RoutingPanelSnapshot | Promise<RoutingPanelSnapshot>, saveRouting = async (): Promise<RoutingSaveResult> => ({ ok: true, error: null })) {
  const host = mockHost({ requests: { ...requests, 'workspace.info': a, 'routing.load': load, 'routing.save': saveRouting } })
  const panel = await mount(panelModule, { host })
  const saves = () => (host.callsOf('plugin.request') as { name: string; input: unknown }[])
    .filter(({ name }) => name === 'routing.save').map(({ input }) => input)
  return { panel, saves }
}

test('late Routing load from A cannot replace the B draft or its save identity', async () => {
  const delayed = deferred<RoutingPanelSnapshot>()
  const started = deferred<void>()
  const loadedB = deferred<void>()
  const current = snapshot(b, 'provider-b')
  let loads = 0
  const { panel, saves } = await routingPanel(() => {
    if (loads++ !== 0) { loadedB.resolve(); return current }
    started.resolve()
    return delayed.promise
  })
  const select = panel.select(routingTab, 'routing')
  await started.promise
  const switchWorkspace = panel.post('workspace.updated', b)
  await loadedB.promise
  delayed.resolve(snapshot(a, 'provider-a'))
  await Promise.all([select, switchWorkspace])
  await panel.press(save)
  await panel.toggle({ type: 'Collapsible', label: 'Remove Model' })
  await panel.press({ type: 'Button', text: 'Remove from Catalog' })
  assert.deepEqual(saves(), [
    { routing: current.routing, config: current.config, identity: current.identity },
    { routing: { ...current.routing, catalog: [] }, config: { ...current.config, defaultLead: '' }, identity: current.identity },
  ])
  await panel.unmount()
})

test('failed B load clears the A draft and an older B reload cannot restore Save', async () => {
  const delayed = deferred<RoutingPanelSnapshot>()
  const started = deferred<void>()
  const failed = deferred<void>()
  let loads = 0
  const { panel } = await routingPanel(() => {
    if (++loads === 1) return snapshot(a, 'provider-a')
    if (loads === 2) { started.resolve(); return delayed.promise }
    failed.resolve()
    return { ...snapshot(b, 'partial-provider-b'), error: 'B Routing load failed' }
  })
  await panel.select(routingTab, 'routing')
  const switchWorkspace = panel.post('workspace.updated', b)
  await started.promise
  const refresh = panel.press({ label: 'Refresh' })
  await failed.promise
  delayed.resolve(snapshot(b, 'older-provider-b'))
  await Promise.all([switchWorkspace, refresh])
  assert.ok(panel.find({ text: 'B Routing load failed' }))
  assert.deepEqual(panel.findAll(save).map(({ disabled }) => disabled), [true])
  await panel.unmount()
})

for (const outcome of ['success', 'rejection'] as const) {
  test(`late A save ${outcome} cannot change B state or reload B`, async () => {
    const delayed = deferred<RoutingSaveResult>()
    const started = deferred<void>()
    const loadedB = deferred<void>()
    let loads = 0
    const { panel } = await routingPanel(() => {
      if (loads++ === 0) return snapshot(a, 'provider-a')
      loadedB.resolve()
      return snapshot(b, 'provider-b')
    }, () => {
      started.resolve()
      return delayed.promise
    })
    await panel.select(routingTab, 'routing')
    const saveA = panel.press(save)
    await started.promise
    const switchWorkspace = panel.post('workspace.updated', b)
    await loadedB.promise
    if (outcome === 'success') delayed.resolve({ ok: true, error: null })
    else delayed.reject(new Error('A save failed'))
    await Promise.all([saveA, switchWorkspace])
    assert.equal(loads, 2)
    assert.equal(panel.find({ text: outcome === 'success' ? 'Routing saved' : 'A save failed' }), null)
    assert.equal(Boolean(panel.find(save)?.disabled), false)
    await panel.unmount()
  })
}

test('worker accepts the loaded Routing identity and rejects stale or unavailable context before writes', async () => {
  const current = snapshot(a, 'provider-a')
  const request = { routing: current.routing, identity: current.identity }
  const context = { workspaceId: a.workspaceId, branch: a.branch, displayName: a.name, terminals: [] }
  const host = mockHost({ results: {
    'workspace.readContext': context,
    'workspace.list': { workspaces: [{ id: a.workspaceId, kind: 'worktree', name: a.name, path: a.path, branch: a.branch, hostId: null }], truncated: false },
  } })
  const writes: string[] = []
  const worker = await mountWorker({ default: createActivate({
    existsSync: () => false,
    loadRouting: async () => requests['routing.load'],
    saveRouting: async (ws) => { writes.push(ws.path ?? ''); return { ok: true, error: null } },
  }), deactivate }, { host })
  const loaded = await worker.request('routing.load')
  const matching = await worker.request('routing.save', request)
  const missing = await worker.request('routing.save', { routing: current.routing } as RoutingPanelSaveInput)
  const stalePath = await worker.request('routing.save', { ...request, identity: { ...current.identity, path: b.path } })
  host.respond('workspace.readContext', { ...context, branch: b.branch })
  const staleBranch = await worker.request('routing.save', request)
  host.respond('workspace.readContext', null)
  const unavailable = await worker.request('routing.save', request)
  assert.deepEqual(writes, [a.path])
  assert.deepEqual([matching.ok, missing.ok, stalePath.ok, staleBranch.ok, unavailable.ok], [true, false, false, false, false])
  assert.deepEqual(loaded.identity, current.identity)
  await worker.deactivate()
})
