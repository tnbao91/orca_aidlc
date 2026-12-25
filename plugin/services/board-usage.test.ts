import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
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
