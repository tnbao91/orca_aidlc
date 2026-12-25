import assert from 'node:assert/strict'
import { describe, mount, test } from 'orca/testing'
import type { BoardData, BoardTicket, ModelLedgerFilter, ModelLedgerSummary, UsageSnapshot } from '../protocol.ts'
import { BoardTab } from './board-tab.tsx'
import { UsageTab } from './usage-tab.tsx'

const WORKSPACE = {
  workspaceId: 'ws-1', name: 'orca_aidlc', branch: 'feat/plugin',
  path: '/repo/orca_aidlc', hostId: 'local', isLocal: true, hasAidlc: true, notice: null,
}

function ticket(partial: Partial<BoardTicket> & Pick<BoardTicket, 'id' | 'title' | 'column' | 'status'>): BoardTicket {
  return {
    role: null, agent: null, provider: null, failures: 0, dependsOn: [],
    blockedReason: null, proposalsCount: 0, handoffPath: null, reviewPath: null,
    evidenceDir: null, updatedAt: null, ...partial,
  }
}

function makeBoard(): BoardData {
  return {
    workspace: WORKSPACE,
    generatedAt: '2026-06-01T12:00:00Z',
    counts: { running: 1, needs_you: 1, waiting_lead: 0, pending: 1, done: 1 },
    tickets: [
      ticket({ id: 'T-01', title: 'Foundation setup', column: 'done', status: 'DONE', provider: 'anthropic' }),
      ticket({
        id: 'T-02', title: 'Build board tab', column: 'running', status: 'IN_PROGRESS',
        role: 'implement', agent: 'gemini', provider: 'google', failures: 1, proposalsCount: 2,
        handoffPath: '.agents/handoff_s_1_T-02.md', reviewPath: '.agents/review_s_1_T-02.md',
        evidenceDir: '.agents/evidence_s_1_T-02',
      }),
      ticket({
        id: 'T-03', title: 'Approve UI evidence', column: 'needs_you', status: 'BLOCKED',
        provider: 'openai', failures: 3, blockedReason: 'Waiting on credentials',
      }),
      ticket({ id: 'T-04', title: 'Queued ticket', column: 'pending', status: 'PENDING' }),
    ],
    health: [
      { kind: 'ok', label: 'git', detail: 'Clean worktree' },
      { kind: 'warn', label: 'quota', detail: 'Anthropic at 88%' },
    ],
    error: null,
  }
}

function makeUsage(): UsageSnapshot {
  return {
    thresholdPercent: 85,
    accounts: [
      {
        provider: 'anthropic', agent: 'claude', maxPercent: 92, signedIn: true, error: null,
        windows: [{ label: '5h window', percent: 92, resetsAt: '2026-06-01T18:00:00Z', nearLimit: true }],
      },
    ],
    cooldowns: [
      {
        provider: 'anthropic', dispatches: 7, lastUsed: '2026-06-01T11:50:00Z',
        quotaUntil: '2026-06-01T12:30:00Z', authUntil: null, authError: null,
      },
    ],
    updatedAt: '2026-06-01T12:00:00Z',
    error: null,
  }
}

function makeLedger(): ModelLedgerSummary {
  return {
    totalRuns: 5,
    error: null,
    rows: [
      {
        model: 'claude-sonnet-4', agent: 'claude', provider: 'anthropic', runs: 5,
        implPassed: 3, implFailed: 1, auditPassed: 1, auditFailed: 0,
        medianSeconds: 42, problems: { gate: 1 },
      },
    ],
  }
}

describe('BoardTab', () => {
  test('renders columns, health warnings, and triggers Handoff and Refresh callbacks', async () => {
    const opened: string[] = []
    let refreshed = 0
    const board = makeBoard()

    const panel = await mount(() => (
      <BoardTab
        board={board}
        loading={false}
        onRefresh={() => { refreshed += 1 }}
        onOpenFile={(filePath) => { opened.push(filePath) }}
      />
    ))

    assert.deepEqual(panel.warnings, [])
    assert.deepEqual(panel.errors, [])
    assert.ok(panel.find({ type: 'Card', label: 'Running (1)' }))
    assert.ok(panel.find({ type: 'Card', label: 'Needs you (1)' }))
    assert.ok(panel.find({ type: 'Card', label: 'Pending (1)' }))
    assert.ok(panel.find({ type: 'Card', label: 'Done (1)' }))
    assert.equal(panel.find({ type: 'Card', label: /Waiting Lead/ }), null)
    assert.ok(panel.find({ type: 'Text', text: 'Anthropic at 88%' }))
    assert.ok(panel.find({ type: 'Text', text: 'Waiting on credentials' }))
    assert.ok(panel.find({ type: 'Badge', text: '2 proposals' }))

    await panel.press({ type: 'Button', text: 'Handoff' })
    await panel.press({ type: 'Button', text: 'Review' })
    await panel.press({ type: 'Button', text: 'Evidence' })
    await panel.press({ type: 'Button', text: 'Refresh' })

    assert.deepEqual(opened, [
      '.agents/handoff_s_1_T-02.md',
      '.agents/review_s_1_T-02.md',
      '.agents/evidence_s_1_T-02',
    ])
    assert.equal(refreshed, 1)
    assert.deepEqual(panel.warnings, [])
    assert.deepEqual(panel.errors, [])
    await panel.unmount()
  })

  test('renders loading spinner and empty state cleanly', async () => {
    const loadingPanel = await mount(() => (
      <BoardTab board={null} loading onRefresh={() => {}} onOpenFile={() => {}} />
    ))
    assert.ok(loadingPanel.find({ type: 'Spinner', label: 'Loading board' }))
    assert.deepEqual(loadingPanel.warnings, [])
    assert.deepEqual(loadingPanel.errors, [])
    await loadingPanel.unmount()

    const emptyBoard: BoardData = {
      ...makeBoard(),
      counts: { running: 0, needs_you: 0, waiting_lead: 0, pending: 0, done: 0 },
      tickets: [],
      health: [{ kind: 'ok', label: 'git', detail: 'Clean' }],
    }
    const emptyPanel = await mount(() => (
      <BoardTab board={emptyBoard} loading={false} onRefresh={() => {}} onOpenFile={() => {}} />
    ))
    assert.ok(emptyPanel.find({ type: 'EmptyState', label: 'No tickets' }))
    assert.equal(emptyPanel.find({ type: 'Text', text: 'Clean' }), null)
    assert.deepEqual(emptyPanel.warnings, [])
    assert.deepEqual(emptyPanel.errors, [])
    await emptyPanel.unmount()
  })
})

describe('BoardTab dispatch & model ledger', () => {
  test('renders dispatch cooldowns, clears cooldown, and updates role/since filters', async () => {
    const cleared: string[] = []
    const filters: ModelLedgerFilter[] = []
    const usage = makeUsage()
    const ledger = makeLedger()

    const panel = await mount(() => (
      <BoardTab
        board={makeBoard()}
        cooldowns={usage.cooldowns}
        ledger={ledger}
        filter={{}}
        loading={false}
        clearingProvider={null}
        onRefresh={() => {}}
        onOpenFile={() => {}}
        onClearCooldown={(provider) => { cleared.push(provider) }}
        onFilterChange={(next) => { filters.push(next) }}
      />
    ))

    assert.deepEqual(panel.warnings, [])
    assert.deepEqual(panel.errors, [])
    assert.ok(panel.find({ type: 'Table', label: 'Model Ledger' }))
    assert.deepEqual(panel.rowsOf({ type: 'Table', label: 'Model Ledger' }), [
      'anthropic:claude:claude-sonnet-4',
    ])

    await panel.press({ type: 'Button', text: 'Clear Cooldown' })
    await panel.select({ type: 'Select', label: 'Role' }, 'audit')
    await panel.select({ type: 'Select', label: 'Role' }, 'all')
    await panel.type({ type: 'Input', label: 'Since' }, '2026-06-01', { replace: true })

    assert.deepEqual(cleared, ['anthropic'])
    assert.deepEqual(filters[0], { role: 'audit' })
    assert.deepEqual(filters[1], {})
    assert.deepEqual(filters[filters.length - 1], { since: '2026-06-01' })
    assert.deepEqual(panel.warnings, [])
    assert.deepEqual(panel.errors, [])
    await panel.unmount()
  })
})

describe('UsageTab', () => {
  test('renders quota bars grouped by active quota with zero warnings', async () => {
    const usage = makeUsage()
    const panel = await mount(() => (
      <UsageTab
        usage={usage}
        loading={false}
        onRefresh={() => {}}
      />
    ))

    assert.deepEqual(panel.warnings, [])
    assert.deepEqual(panel.errors, [])
    assert.ok(panel.find({ type: 'Progress', label: 'anthropic 5h window' }))
    assert.ok(panel.find({ type: 'RelativeTime' }))
    await panel.unmount()
  })
})
