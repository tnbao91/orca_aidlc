import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, test } from 'orca/testing'
import type { CommandResult, CommandRunner } from '../lib/exec.ts'
import type { WorkspaceSnapshot } from '../protocol.ts'
import {
  clearProviderCooldown,
  loadBoard,
  loadModelLedger,
  loadUsage,
  parseOrcaAccountUsage,
} from './board-usage.ts'

const okResult = (stdout: string, stderr = ''): CommandResult => ({ ok: true, code: 0, stdout, stderr, timedOut: false })
const failResult = (stderr: string, code = 1, stdout = ''): CommandResult => ({ ok: false, code, stdout, stderr, timedOut: false })

function makeWorkspace(overrides: Partial<WorkspaceSnapshot> = {}): WorkspaceSnapshot {
  return {
    workspaceId: 'ws-1',
    name: 'orca_aidlc',
    branch: 'feat/plugin',
    path: '/tmp/fake-repo',
    hostId: 'local',
    isLocal: true,
    hasAidlc: true,
    notice: null,
    ...overrides,
  }
}

describe('loadBoard', () => {
  test('maps all 5 columns, ticket paths, board_error, and case-insensitive health lines', async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'aidlc-board-'))
    try {
      const agentsDir = path.join(tmpDir, '.agents')
      mkdirSync(path.join(agentsDir, 'evidence_s_abc123_T-02'), { recursive: true })
      writeFileSync(path.join(agentsDir, 'handoff_s_abc123_T-02.md'), '# handoff')
      writeFileSync(path.join(agentsDir, 'review_s_abc123_T-02.md'), '# review')
      const boardPayload = {
        generated: '2026-12-25T10:00:00Z',
        board_error: 'docs/BOARD.json warning',
        columns: {
          running: [{ id: 'T-01', title: 'Setup', board_status: 'IN_PROGRESS', failures: 0, last_provider: 'openai' }],
          needs_you: [{
            id: 'T-02', title: 'Service', board_status: 'BLOCKED', note: 'BLOCKED after 3 failed attempts',
            session: 's_abc123', failures: 3, last_provider: 'anthropic', depends_on: ['T-01'],
            proposals_count: 2, role: 'implement', agent: 'claude-sonnet', updated_at: '2026-12-25T09:59:00Z',
          }],
          lead: [{ id: 'T-03', title: 'Wait lead', board_status: 'PENDING', note: 're-run implement' }],
          pending: [{ id: 'T-04', title: 'Queued', board_status: 'PENDING', depends_on: ['T-02'] }],
          done: [{ id: 'T-00', title: 'Init', board_status: 'DONE' }],
        },
      }
      const healthOutput = '[Init] Checking:\n  ok    Python 3.12\n  Warn  gh is installed: run gh auth login\n  FAIL  git is not installed\n'
      const runner: CommandRunner = async (_cmd, args) => {
        if (args.includes('.agents/scripts/board.py')) return okResult(JSON.stringify(boardPayload))
        if (args.includes('.agents/scripts/init.py')) return failResult('', 1, healthOutput)
        return failResult('unexpected')
      }
      const data = await loadBoard(makeWorkspace({ path: tmpDir }), runner)
      assert.equal(data.generatedAt, '2026-12-25T10:00:00Z')
      assert.equal(data.error, 'docs/BOARD.json warning')
      assert.deepEqual(data.counts, { running: 1, needs_you: 1, waiting_lead: 1, pending: 1, done: 1 })
      const t2 = data.tickets.find((t) => t.id === 'T-02')
      assert.ok(t2)
      assert.equal(t2.column, 'needs_you')
      assert.equal(t2.provider, 'anthropic')
      assert.equal(t2.failures, 3)
      assert.deepEqual(t2.dependsOn, ['T-01'])
      assert.equal(t2.blockedReason, 'BLOCKED after 3 failed attempts')
      assert.equal(t2.proposalsCount, 2)
      assert.equal(t2.handoffPath, path.resolve(tmpDir, '.agents', 'handoff_s_abc123_T-02.md'))
      assert.equal(t2.reviewPath, path.resolve(tmpDir, '.agents', 'review_s_abc123_T-02.md'))
      assert.equal(t2.evidenceDir, path.resolve(tmpDir, '.agents', 'evidence_s_abc123_T-02'))
      assert.equal(data.tickets.find((t) => t.id === 'T-03')?.column, 'waiting_lead')
      assert.deepEqual(data.health, [
        { kind: 'ok', label: 'Python 3.12', detail: '' },
        { kind: 'warn', label: 'gh is installed', detail: 'run gh auth login' },
        { kind: 'fail', label: 'git is not installed', detail: '' },
      ])
    } finally {
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  test('guards remote or non-aidlc workspaces without invoking commands', async () => {
    let called = false
    const runner: CommandRunner = async () => { called = true; return okResult('{}') }
    const remoteRes = await loadBoard(makeWorkspace({ isLocal: false }), runner)
    const noAidlcRes = await loadBoard(makeWorkspace({ hasAidlc: false }), runner)
    assert.equal(called, false)
    assert.ok(remoteRes.error)
    assert.ok(noAidlcRes.error)
  })
})

describe('parseOrcaAccountUsage', () => {
  test('parses active/expired windows, flat buckets, maxPercent, nearLimit, and not-signed-in states', () => {
    const now = Date.UTC(2026, 11, 25, 12, 0, 0)
    const future = now + 3600_000
    const past = now - 60_000
    const payload = {
      result: {
        claude: { systemDefault: { hasAuth: true }, accounts: [] },
        codex: { systemDefault: { hasAuth: false }, accounts: [] },
        rateLimits: {
          claude: {
            status: 'ok',
            session: { usedPercent: 92, resetsAt: future },
            weekly: { usedPercent: 75, resetsAt: past },
            fableWeekly: { usedPercent: 40, resetsAt: future },
          },
          antigravity: {
            status: 'ok',
            buckets: [
              { id: 'b1', name: 'flash', group: 'gemini models', usedPercent: 25, resetsAt: future },
              { id: 'b2', group: 'claude and gpt models', usedPercent: 88, resetsAt: past },
            ],
          },
          codex: { status: 'error', error: 'Codex is NOT signed in' },
        },
      },
    }
    const parsed = parseOrcaAccountUsage(JSON.stringify(payload), 90, now)
    const claude = parsed.find((a) => a.agent === 'claude')
    assert.ok(claude)
    assert.equal(claude.provider, 'anthropic')
    assert.equal(claude.signedIn, true)
    assert.equal(claude.maxPercent, 92)
    assert.deepEqual(claude.windows[0], { label: 'session', percent: 92, resetsAt: new Date(future).toISOString(), nearLimit: true })
    assert.deepEqual(claude.windows[1], { label: 'weekly', percent: 0, resetsAt: null, nearLimit: false })
    const agy = parsed.find((a) => a.agent === 'antigravity')
    assert.ok(agy)
    assert.equal(agy.provider, 'google')
    assert.equal(agy.maxPercent, 25)
    assert.equal(agy.windows[0].label, 'gemini models / flash')
    assert.equal(agy.windows[1].label, 'claude and gpt models / b2')
    assert.equal(agy.windows[1].percent, 0)
    const codex = parsed.find((a) => a.agent === 'codex')
    assert.ok(codex)
    assert.equal(codex.provider, 'openai')
    assert.equal(codex.signedIn, false)
    assert.equal(codex.maxPercent, null)
  })
})

describe('loadUsage', () => {
  test('combines Orca account usage, routing threshold, and aidlc-state/usage.json cooldowns', async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'aidlc-usage-'))
    try {
      mkdirSync(path.join(tmpDir, '.agents'), { recursive: true })
      mkdirSync(path.join(tmpDir, '.git', 'aidlc-state'), { recursive: true })
      writeFileSync(path.join(tmpDir, '.agents', 'routing.json'), JSON.stringify({ quota_threshold_percent: 80 }))
      writeFileSync(
        path.join(tmpDir, '.git', 'aidlc-state', 'usage.json'),
        JSON.stringify({
          providers: {
            anthropic: { dispatches: 7, last_used: '2026-12-25T11:00:00Z', quota_until: '2026-12-25T13:00:00Z' },
            openai: { count: 2, auth_until: '2026-12-25T14:00:00Z', auth_error: 'expired key' },
          },
        })
      )
      const now = Date.UTC(2026, 11, 25, 12, 0, 0)
      const runner: CommandRunner = async (cmd, args) => {
        if (cmd === 'orca') return okResult(JSON.stringify({ result: { rateLimits: { claude: { status: 'ok', session: { usedPercent: 82, resetsAt: now + 60_000 } } } } }))
        if (cmd === 'git' && args[0] === 'rev-parse') return okResult('.git\n')
        return failResult('unexpected')
      }
      const snap = await loadUsage(makeWorkspace({ path: tmpDir }), runner, () => now)
      assert.equal(snap.thresholdPercent, 80)
      assert.equal(snap.error, null)
      assert.equal(snap.accounts[0].windows[0].nearLimit, true)
      assert.deepEqual(snap.cooldowns, [
        { provider: 'anthropic', dispatches: 7, lastUsed: '2026-12-25T11:00:00Z', quotaUntil: '2026-12-25T13:00:00Z', authUntil: null, authError: null },
        { provider: 'openai', dispatches: 2, lastUsed: null, quotaUntil: null, authUntil: '2026-12-25T14:00:00Z', authError: 'expired key' },
      ])
    } finally {
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})

describe('clearProviderCooldown', () => {
  test('rejects invalid provider names and guards workspace before running dispatch.py', async () => {
    const calls: Array<{ cmd: string; args: readonly string[] }> = []
    const runner: CommandRunner = async (cmd, args) => { calls.push({ cmd, args }); return okResult('Cleared anthropic\n') }
    assert.equal((await clearProviderCooldown(makeWorkspace(), 'bad;rm -rf', runner)).ok, false)
    assert.equal((await clearProviderCooldown(makeWorkspace({ isLocal: false }), 'anthropic', runner)).ok, false)
    assert.equal(calls.length, 0)
    const ok = await clearProviderCooldown(makeWorkspace(), 'anthropic', runner)
    assert.equal(ok.ok, true)
    assert.equal(ok.output, 'Cleared anthropic')
    assert.deepEqual(calls, [{ cmd: 'python3', args: ['.agents/scripts/dispatch.py', '--clear-cooldown', 'anthropic'] }])
  })
})

describe('loadModelLedger', () => {
  test('validates --since, passes flags, and normalizes model rows', async () => {
    const receivedArgs: Array<readonly string[]> = []
    const runner: CommandRunner = async (_cmd, args) => {
      receivedArgs.push(args)
      return okResult(JSON.stringify([{
        model: 'claude-sonnet (claude/sonnet)', agent: 'claude-sonnet', provider: 'anthropic', runs: 4,
        implement: { passed: 3, failed: 1 }, audit: { passed: 2, failed: 0 }, median_s: 42.5, problems: { quota: 1 },
      }]))
    }
    const badDate = await loadModelLedger(makeWorkspace(), { since: '2026/12/01' }, runner)
    assert.equal(badDate.error, 'Invalid date filter (expected YYYY-MM-DD)')
    assert.ok((await loadModelLedger(makeWorkspace({ hasAidlc: false }), undefined, runner)).error)
    assert.equal(receivedArgs.length, 0)
    const res = await loadModelLedger(makeWorkspace(), { role: 'implement', since: '2026-12-01' }, runner)
    assert.equal(res.error, null)
    assert.equal(res.totalRuns, 4)
    assert.deepEqual(receivedArgs, [['.agents/scripts/model_ledger.py', '--json', '--role', 'implement', '--since', '2026-12-01']])
    assert.deepEqual(res.rows, [{
      model: 'claude-sonnet (claude/sonnet)', agent: 'claude-sonnet', provider: 'anthropic', runs: 4,
      implRuns: 4, implPassed: 3, implFailed: 1, auditRuns: 2, auditPassed: 2, auditFailed: 0,
      reviewRuns: 0, reviewOk: 0, reviewNeedsWork: 0,
      medianSeconds: 42.5, problems: { quota: 1 },
    }])
  })
})

test('overlays scheduler checkpoints and recounts board columns', async () => {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'aidlc-board-inbox-')))
  try {
    writeFileSync(path.join(dir, 'inbox.py'), '')
    const state = { root: dir, branch: 'feat/plugin', records: [], sessions: ['s_abc123'], itemIds: ['visual:s_abc123_T-01'], items: [{ itemId: 'visual:s_abc123_T-01', session: 's_abc123', ticket: 's_abc123_T-01', actions: ['approve-visual'], evidence: [] }], checkpoints: [
      { session: 's_abc123', ticket: 'T-01', phase: 'approved_gate', role: 'audit', reason: 'review', evidence: [] },
      { session: 's_abc123', ticket: 'T-02', phase: 'stopped', role: 'implement', reason: 'failed', evidence: [] },
      { session: 's_abc123', ticket: 'T-03', phase: 'done', role: null, reason: null, evidence: [] },
    ] }
    const runner: CommandRunner = async (_cmd, args) => {
      if (args[0] === 'inbox.py') return okResult(JSON.stringify({ ok: true, state }))
      if (args[0].includes('board.py')) return okResult(JSON.stringify({ columns: { pending: [{ id: 'T-01' }, { id: 'T-02' }], done: [{ id: 'T-03' }] } }))
      return okResult('')
    }
    const board = await loadBoard(makeWorkspace({ path: dir }), runner)
    assert.deepEqual(board.counts, { running: 0, needs_you: 1, waiting_lead: 1, pending: 0, done: 1 })
    assert.equal(board.tickets[0].role, 'audit')
    assert.equal(board.tickets[1].status, 'stopped')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('shows cleanup after publish, clears stale blocked reasons on retry, and keeps proposal notes', async () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'aidlc-board-phases-')))
  try {
    writeFileSync(path.join(root, 'inbox.py'), '')
    const session = 's_abc123'
    const checkpoint = (ticket: string, phase: string, reason: string | null = null, role: string | null = null) => ({
      ticket, session, phase, reason, role, evidence: [],
    })
    const items = [{ itemId: 'proposal:p9', session, ticket: 's_abc123_T-07', actions: ['apply'], evidence: [] }]
    const state = {
      root, branch: 'feat/plugin', records: [], sessions: [session, 's_def456'], items, itemIds: items.map((item) => item.itemId),
      checkpoints: [
        checkpoint('T-01', 'done'), checkpoint('T-02', 'cleanup'), checkpoint('T-03', 'cleanup_failed', 'Cleanup failed'),
        { ...checkpoint('T-02', 'done'), session: 's_def456' },
        checkpoint('T-04', 'stopped', 'BLOCKED after 3 attempts'), checkpoint('T-05', 'implement', 'BLOCKED after 3 attempts', 'implement'),
        checkpoint('T-06', 'done', 'BLOCKED after 3 attempts'), checkpoint('T-07', 'approved_gate'),
        checkpoint('T-08', 'stopped'),
      ],
    }
    const boardRow = (id: string, board_status: string, note = '') => ({ id, session, board_status, note, role: 'audit', last_provider: 'openai' })
    const columns = {
      done: ['T-01', 'T-02', 'T-03'].map((id) => boardRow(id, 'DONE')),
      pending: [boardRow('T-06', 'PENDING')],
      needs_you: [
        boardRow('T-04', 'BLOCKED'), boardRow('T-05', 'BLOCKED', 'Reset required'),
        boardRow('T-07', 'PENDING', 'Decide worker proposal'), boardRow('T-08', 'PENDING', 'Original board note'),
      ],
    }
    const runner: CommandRunner = async (_cmd, args) => {
      if (args[0] === 'inbox.py') return okResult(JSON.stringify({ ok: true, state }))
      if (args[0].endsWith('board.py')) return okResult(JSON.stringify({ columns }))
      return okResult('')
    }
    const board = await loadBoard(makeWorkspace({ path: root }), runner)
    assert.equal(board.error, null)
    assert.deepEqual(board.counts, { running: 2, needs_you: 2, waiting_lead: 2, pending: 0, done: 2 })
    const details = Object.fromEntries(board.tickets.map((ticket) => [ticket.id, [ticket.column, ticket.status, ticket.blockedReason]]))
    assert.deepEqual(details, {
      'T-01': ['done', 'DONE', null],
      'T-02': ['running', 'cleanup', null],
      'T-03': ['waiting_lead', 'cleanup_failed', 'Cleanup failed'],
      'T-04': ['needs_you', 'stopped', 'BLOCKED after 3 attempts'],
      'T-05': ['running', 'implement', null],
      'T-06': ['done', 'done', null],
      'T-07': ['needs_you', 'approved_gate', 'Decide worker proposal'],
      'T-08': ['waiting_lead', 'stopped', 'Original board note'],
    })
    const retry = board.tickets.find((ticket) => ticket.id === 'T-05')
    assert.equal(retry?.provider, 'openai')
    assert.equal(retry?.role, 'implement')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('reports conflicting scheduler and board sessions without attaching their metadata', async () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'aidlc-board-sessions-')))
  try {
    writeFileSync(path.join(root, 'inbox.py'), '')
    const local = 's_abc123'
    const foreign = 's_def456'
    const agents = path.join(root, '.agents')
    mkdirSync(path.join(agents, `evidence_${foreign}_T-02`), { recursive: true })
    writeFileSync(path.join(agents, `handoff_${foreign}_T-02.md`), 'Handoff')
    writeFileSync(path.join(agents, `review_${foreign}_T-02.md`), 'Review')
    const checkpoint = (ticket: string, session = local) => ({ ticket, session, phase: 'implement', role: 'implement', reason: null, evidence: [] })
    const state = {
      root, branch: 'feat/plugin', records: [], sessions: [local, foreign], items: [], itemIds: [],
      checkpoints: [checkpoint('T-01'), checkpoint('T-01', foreign), checkpoint('T-02'), checkpoint('T-03'), checkpoint('T-04')],
    }
    const boardRow = (id: string, session: string, board_status = 'PENDING') => ({
      id, session, board_status, role: 'review', last_provider: 'openai', agent: 'codex', failures: 2,
    })
    const columns = {
      running: [boardRow('T-03', foreign, ''), boardRow('T-04', local)],
      pending: [boardRow('T-01', local), boardRow('T-02', foreign), boardRow('T-03', local), boardRow('T-04', local)],
    }
    const runner: CommandRunner = async (_cmd, args) => {
      if (args[0] === 'inbox.py') return okResult(JSON.stringify({ ok: true, state }))
      if (args[0].endsWith('board.py')) return okResult(JSON.stringify({ columns }))
      return okResult('')
    }
    const board = await loadBoard(makeWorkspace({ path: root }), runner)
    assert.equal(board.error, null)
    assert.deepEqual(board.counts, { running: 1, needs_you: 0, waiting_lead: 3, pending: 0, done: 0 })
    for (const id of ['T-01', 'T-02', 'T-03']) {
      const ticket = board.tickets.find((row) => row.id === id)
      assert.ok(ticket)
      assert.equal(ticket.status, 'conflicting sessions')
      assert.match(ticket.blockedReason ?? '', /Conflicting scheduler sessions/)
      assert.equal(ticket.column, 'waiting_lead')
      for (const key of ['provider', 'agent', 'role', 'handoffPath', 'reviewPath', 'evidenceDir'] as const) assert.equal(ticket[key], null, key)
      assert.equal(ticket.failures, 0)
    }
    const duplicates = board.tickets.filter((row) => row.id === 'T-04')
    assert.equal(duplicates.length, 1)
    assert.equal(duplicates[0].provider, 'openai')
    assert.equal(duplicates[0].role, 'implement')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('keeps base board data when loading the Inbox state fails', async () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'aidlc-board-error-')))
  try {
    writeFileSync(path.join(root, 'inbox.py'), '')
    const runner: CommandRunner = async (_cmd, args) => {
      if (args[0] === 'inbox.py') return failResult('Invalid scheduler checkpoint')
      if (args[0].endsWith('board.py')) return okResult(JSON.stringify({ columns: { pending: [{ id: 'T-01', title: 'Queue', board_status: 'PENDING' }] } }))
      return okResult('  ok Python\n')
    }
    const board = await loadBoard(makeWorkspace({ path: root }), runner)
    assert.match(board.error ?? '', /Invalid scheduler checkpoint.*Refresh/)
    assert.equal(board.counts.pending, 1)
    assert.equal(board.tickets[0].title, 'Queue')
    assert.equal(board.health[0].label, 'Python')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
