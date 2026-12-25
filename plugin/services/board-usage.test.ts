import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, test } from 'orca/testing'
import { execCommand, type CommandResult, type CommandRunner } from '../lib/exec.ts'
import type { WorkspaceSnapshot } from '../protocol.ts'
import {
  clearProviderCooldown,
  loadBoard,
  loadModelLedger,
  loadUsage,
  parseOrcaAccountUsage,
  summarizeLedger,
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
  for (const mode of ['--rows', '--json', 'malformed legacy']) {
    test('returns a safe empty result on ' + mode + ' errors', async () => {
      const result = await loadModelLedger(makeWorkspace(), {}, async (_, args) => {
        if (args.includes(mode)) throw new Error('/private/data')
        return args.includes('--rows') ? failResult('unrecognized arguments: --rows', 2) : okResult('[{"agent":{"toString":0}}]')
      })
      assert.deepEqual(result, { rows: [], totalRuns: 0, error: 'Could not load Model Ledger. Refresh and retry.' })
    })
  }

  const sample = { ticket: 's_ab1234_T-04', agent: 'a', model: 'm', role: 'implement', started: '2026-12-01T10:00:00Z', outcome: 'passed' }
  test('counts inherited names as ordinary outcomes and rejects malformed dispatch IDs', async () => {
    const rows = ['constructor', '__proto__', 'constructor'].map((outcome, i) =>
      JSON.stringify({ ...sample, run: String(i), outcome, dispatch: ['invalid', 'ctx_', 'ctx_a/b'][i] }))
    const result = await loadModelLedger(makeWorkspace(), {}, async () => okResult(rows.join('\n')))
    assert.deepEqual(result.rows[0].problems, { constructor: 2, ['__proto__']: 1 })
    assert.deepEqual(result.history?.map(r => r.dispatch), [null, null, null])
  })

  test('pairs audits in fractional time order and breaks exact ties by input order', async () => {
    const rows = ['000800', '000100', '000101', '0008'].map((fraction, i) => JSON.stringify({
      ...sample, run: String(i), started: '2026-12-01T10:00:00.' + fraction + 'Z',
      ...(i >= 2 && { role: 'audit', implementer: 'a', outcome: i === 2 ? 'audit_failed' : 'audit_passed' }),
    }))
    const result = await loadModelLedger(makeWorkspace(), { role: 'implement' }, async () => okResult(rows.join('\n')))
    assert.deepEqual(result.history?.map(r => [r.run, r.firstAttempt, r.auditOutcome]), [['1', true, 'audit_failed'], ['0', false, 'audit_passed']])
  })

  const worker = { ...sample, run: 'r', orca_agent: 'codex', dispatch: 'ctx_one', ended: sample.started }
  const prompt = 'ctx_one handoff_s_ab1234_T-04.md'
  const message = (role: string, content: string) => ({ type: 'response_item', payload: { type: 'message', role, content } })
  const rollout = (text = prompt, ...extra: unknown[]) => [
    { type: 'session_meta', payload: { timestamp: worker.started } },
    { type: 'event_msg', payload: { type: 'task_started' } }, message('user', text), message('assistant', 'answer'), ...extra,
    { type: 'token_usage_record', payload: { model: 'm', response_id: 'r', usage: { input_tokens: 20, output_tokens: 5 }, thread_token_usage: { total_tokens: 25 } } },
    { type: 'event_msg', payload: { type: 'task_complete' } },
  ].map(line => JSON.stringify(line)).join('\n') + '\n'
  const withRollout = async (content: string, check: (dir: string, file: string) => Promise<void>) => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'aidlc-session-'))
    try {
      const day = path.join(dir, '2026', '12', '01')
      mkdirSync(day, { recursive: true })
      const file = path.join(day, 'rollout-2026-12-01T10-00-00-a.jsonl')
      writeFileSync(file, content)
      await check(dir, file)
    } finally { rmSync(dir, { recursive: true, force: true }) }
  }
  const loadUsageFor = async (dir: string, row: object | string, options = {}) => {
    const data = typeof row === 'string' ? row : JSON.stringify(row)
    return (await loadModelLedger(makeWorkspace(), {}, async () => okResult(data), { codexSessionsDir: dir, ...options })).history![0].usage
  }
  for (const [name, content, ticket = worker.ticket] of [
    ['bare suffix', rollout(), 'T-04'], ['partial session', rollout(), 'ab1234_T-04'],
    ['wrong dispatch', rollout('ctx_two s_ab1234_T-04')], ['second dispatch', rollout(prompt + ' ctx_two')],
    ['second ticket', rollout(prompt + ' s_other_T-04')], ['second handoff', rollout(prompt + ' handoff_s_other_T-05.md')],
    ['invalid usage record', rollout(prompt, { type: 'token_usage_record', payload: null })],
    ['follow-up', rollout(prompt, message('user', 'more'))],
  ]) {
    test('rejects session with ' + name, () => withRollout(content, async dir => {
      assert.equal(await loadUsageFor(dir, { ...worker, ticket }), null)
    }))
  }
  test('allows repeated identical worker IDs', () => withRollout(rollout(prompt + ' ctx_one s_ab1234_T-04'), async dir => {
    assert.equal((await loadUsageFor(dir, worker))?.total, 25)
  }))
  test('fills missing usage without dropping reported cached tokens or cost', () => withRollout(rollout(), async dir => {
    const usage = { cache_read_tokens: 4, cost_usd: 0.2 }
    assert.deepEqual(await loadUsageFor(dir, { ...worker, usage }), { source: 'codex', input: 20, cached: 4, output: 5, total: 25, costUsd: 0.2 })
  }))
  test('preserves conflicting ledger usage', () => withRollout(rollout(), async dir => {
    assert.deepEqual(await loadUsageFor(dir, { ...worker, usage: { input_tokens: 21 } }),
      { source: 'ledger', input: 21, cached: null, output: null, total: null, costUsd: null })
  }))
  test('caps eligible dates even with a larger override', () => withRollout(rollout(), async dir => {
    const rows = Array.from({ length: 15 }, (_, i) => {
      const started = worker.started.replace('01T', String(i + 1).padStart(2, '0') + 'T')
      return JSON.stringify({ ...worker, run: String(i), started, ended: started })
    })
    assert.equal(await loadUsageFor(dir, rows.join('\n'), { maxDays: 15 }), null)
  }))
  test('caps files per day at the newest 150', () => withRollout(rollout(), async (dir, file) => {
    utimesSync(file, 1, 1)
    for (let i = 0; i < 150; i++) writeFileSync(file.replace('a.jsonl', i + '.jsonl'), '')
    assert.equal(await loadUsageFor(dir, worker, { maxFilesPerDay: 151 }), null)
  }))
  test('caps aggregate bytes even with a larger override', () => withRollout(rollout(), async (dir, file) => {
    utimesSync(file, 1, 1)
    for (let i = 0; i < 6; i++) {
      const other = file.replace('a.jsonl', i + '.jsonl')
      writeFileSync(other, 'invalid\n')
      truncateSync(other, 32 * 1024 * 1024)
    }
    assert.equal(await loadUsageFor(dir, worker, { maxTotalBytes: 256 * 1024 * 1024 }), null)
  }))
  test('skips oversize duplicates regardless of override', () => withRollout(rollout(), async (dir, file) => {
    const other = file.replace('a.jsonl', 'b.jsonl')
    writeFileSync(other, rollout() + 'invalid\n')
    truncateSync(other, 33 * 1024 * 1024)
    assert.equal((await loadUsageFor(dir, worker, { maxFileBytes: 34 * 1024 * 1024 }))?.total, 25)
  }))

  test('validates --since, passes flags, and normalizes model rows', async () => {
    const receivedArgs: Array<readonly string[]> = []
    const runner: CommandRunner = async (_cmd, args) => {
      if (args.includes('--rows')) return failResult('usage: model_ledger.py\nerror: unrecognized arguments: --rows', 2)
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

  test('enforces strict fallback, sanitizes errors, skips bad rows, and defaults optional fields', async () => {
    const noFallback1 = await loadModelLedger(makeWorkspace(), {}, async () => failResult('unrecognized arguments: --rows /secret/path', 1))
    assert.equal(noFallback1.error, 'Could not load Model Ledger. Refresh and retry.')
    assert.equal(noFallback1.rows.length, 0)
    const noFallback2 = await loadModelLedger(makeWorkspace(), {}, async () => failResult('different error /secret', 2))
    assert.equal(noFallback2.error, 'Could not load Model Ledger. Refresh and retry.')
    const badJson = await loadModelLedger(makeWorkspace(), {}, async () => okResult('{"run":"r1"}\n{broken secret\n'))
    assert.equal(badJson.error, 'Could not load Model Ledger. Refresh and retry.')
    const nonObj = await loadModelLedger(makeWorkspace(), {}, async () => okResult('[1,2,3]\n'))
    assert.equal(nonObj.error, 'Could not load Model Ledger. Refresh and retry.')
    const legacyFail = await loadModelLedger(makeWorkspace(), {}, async (_c, a) =>
      a.includes('--rows') ? failResult('unrecognized arguments: --rows', 2) : okResult('not-json')
    )
    assert.equal(legacyFail.error, 'Could not load Model Ledger. Refresh and retry.')

    const ndjson = [
      '',
      JSON.stringify({ run: '', ticket: 's_1_T-01', agent: 'a', model: 'm', role: 'implement', started: '2026-12-25T10:00:00Z', outcome: 'passed' }),
      JSON.stringify({ run: 'r-bad-role', ticket: 's_1_T-01', agent: 'a', model: 'm', role: 'unknown', started: '2026-12-25T10:00:00Z', outcome: 'passed' }),
      JSON.stringify({ run: 'r-bad-ts', ticket: 's_1_T-01', agent: 'a', model: 'm', role: 'implement', started: '2026-02-30T10:00:00Z', outcome: 'passed' }),
      JSON.stringify({
        run: 'r-min', ticket: 's_1_T-01', agent: 'sol', model: 'gpt-6', role: 'implement',
        started: '2026-12-25T10:00:00Z', ended: '2026-12-25T09:00:00Z', outcome: 'passed',
        provider: 123, effort: null, attempt: 0, failures: -2, dispatch: '', duration_s: -5,
        usage: { total_tokens: -1, cost_usd: 'bad' },
      }),
      JSON.stringify({
        run: 'r-zero', ticket: 's_1_T-02', agent: 'sol', orca_agent: 'codex', model: 'gpt-6', role: 'implement',
        started: '2026-12-25T10:10:00Z', ended: '2026-12-25T10:10:00Z', outcome: 'passed',
        duration_s: 0, usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0, cost_usd: 0 },
      }),
    ].join('\n')
    const parsed = await loadModelLedger(makeWorkspace(), {}, async () => okResult(ndjson), { codexSessionsDir: '/nonexistent-dir' })
    assert.equal(parsed.error, null)
    assert.equal(parsed.totalRuns, 2)
    assert.equal(parsed.history?.length, 2)
    const minRun = parsed.history![0]
    assert.equal(minRun.orcaAgent, '?')
    assert.equal(minRun.provider, '')
    assert.equal(minRun.effort, '')
    assert.equal(minRun.attempt, 1)
    assert.equal(minRun.failures, 0)
    assert.equal(minRun.dispatch, null)
    assert.equal(minRun.ended, null)
    assert.equal(minRun.seconds, null)
    assert.equal(minRun.usage, null)
    const zeroRow = parsed.rows.find((r) => r.model === 'sol (codex/gpt-6)')
    assert.ok(zeroRow?.metrics)
    assert.equal(zeroRow.metrics.totalSeconds, 0)
    assert.equal(zeroRow.metrics.totalTokens, 0)
    assert.equal(zeroRow.metrics.tokenRuns, 1)
    assert.equal(zeroRow.metrics.costUsd, 0)
    assert.equal(zeroRow.metrics.costRuns, 1)
    assert.equal(zeroRow.metrics.implMedianTokens, 0)
    assert.equal(zeroRow.metrics.implCostPerRun, 0)
  })

  test('pairs audits, enforces firstAttempt policy, computes median/P90/coverage, and filters after association', async () => {
    const row = (extra: Record<string, unknown>) => JSON.stringify({
      orca_agent: 'antigravity', provider: 'google', effort: 'medium', attempt: 1, failures: 0, ...extra,
    })
    const ndjson = [
      row({ run: 't1-q', ticket: 's_a_T-01', role: 'implement', agent: 'neon', model: 'g-neon', started: '2026-12-24T10:00:00Z', ended: '2026-12-24T10:01:00Z', duration_s: 60, outcome: 'quota' }),
      row({ run: 't1-i1', ticket: 's_a_T-01', role: 'implement', agent: 'neon', model: 'g-neon', started: '2026-12-24T10:02:00Z', ended: '2026-12-24T10:03:00Z', duration_s: 10, outcome: 'passed', usage: { total_tokens: 1000, cost_usd: 0.1 } }),
      row({ run: 't1-a1', ticket: 's_a_T-01', role: 'audit', agent: 'carbon', model: 'g-carbon', implementer: 'neon', started: '2026-12-24T10:04:00Z', ended: '2026-12-24T10:05:00Z', duration_s: 50, outcome: 'audit_failed', usage: { total_tokens: 400, cost_usd: 0.04 } }),
      row({ run: 't1-i2', ticket: 's_a_T-01', role: 'implement', agent: 'sol', orca_agent: 'codex', provider: 'openai', model: 'gpt-6', started: '2026-12-25T10:00:00Z', ended: '2026-12-25T10:01:00Z', duration_s: 20, failures: 1, outcome: 'passed', usage: { total_tokens: 3000, cost_usd: 0.3 } }),
      row({ run: 't1-a2', ticket: 's_a_T-01', role: 'audit', agent: 'carbon', model: 'g-carbon', implementer: 'sol', started: '2026-12-25T10:02:00Z', ended: '2026-12-25T10:03:00Z', duration_s: 40, outcome: 'audit_passed' }),
      row({ run: 't1-a2b', ticket: 's_a_T-01', role: 'audit', agent: 'helium', model: 'g-helium', implementer: 'sol', started: '2026-12-25T10:03:30Z', ended: '2026-12-25T10:04:00Z', duration_s: 30, outcome: 'audit_passed' }),
      row({ run: 't2-i1', ticket: 's_a_T-02', role: 'implement', agent: 'neon', model: 'g-neon', started: '2026-12-25T11:00:00Z', ended: '2026-12-25T11:00:25Z', duration_s: 25, outcome: 'passed' }),
      row({ run: 't2-a1', ticket: 's_a_T-02', role: 'audit', agent: 'carbon', model: 'g-carbon', implementer: 'wrong', started: '2026-12-25T11:01:00Z', ended: '2026-12-25T11:01:30Z', duration_s: 30, outcome: 'audit_passed' }),
      row({ run: 't2-i2', ticket: 's_a_T-02', role: 'implement', agent: 'neon', model: 'g-neon', started: '2026-12-25T11:02:00Z', ended: '2026-12-25T11:02:35Z', duration_s: 35, outcome: 'passed', usage: { total_tokens: 5000 } }),
      row({ run: 't2-a2', ticket: 's_a_T-02', role: 'audit', agent: 'carbon', model: 'g-carbon', implementer: 'neon', started: '2026-12-25T11:03:00Z', ended: '2026-12-25T11:03:20Z', duration_s: 20, outcome: 'audit_passed' }),
      row({ run: 't3-i1', ticket: 's_a_T-03', role: 'implement', agent: 'neon', model: 'g-neon', started: '2026-12-25T12:00:00Z', ended: '2026-12-25T12:00:40Z', duration_s: 40, outcome: 'gate_failed', usage: { total_tokens: 2000, cost_usd: 0.3 } }),
      row({ run: 't4-i1', ticket: 's_a_T-04', role: 'implement', agent: 'neon', model: 'g-neon', started: '2026-12-25T13:00:00Z', ended: '2026-12-25T13:01:00Z', duration_s: 100, outcome: 'passed' }),
      row({ run: 't4-a1', ticket: 's_a_T-04', role: 'audit', agent: 'carbon', model: 'g-carbon', implementer: 'neon', started: '2026-12-25T13:01:00Z', ended: '2026-12-25T13:01:10Z', duration_s: 10, outcome: 'audit_passed' }),
      row({ run: 't4-a2', ticket: 's_a_T-04', role: 'audit', agent: 'helium', model: 'g-helium', implementer: 'neon', started: '2026-12-25T13:01:20Z', ended: '2026-12-25T13:01:30Z', duration_s: 10, outcome: 'audit_failed' }),
      row({ run: 't5-i1', ticket: 's_b_T-01', role: 'implement', agent: 'neon', model: 'g-neon', started: '2026-12-25T14:00:00Z', outcome: 'running', usage: { total_tokens: 9999, cost_usd: 9.99 } }),
    ].join('\n')

    const seenArgs: Array<readonly string[]> = []
    const runner: CommandRunner = async (_c, args) => { seenArgs.push(args); return okResult(ndjson) }
    const all = await loadModelLedger(makeWorkspace(), {}, runner, { codexSessionsDir: '/nonexistent-dir' })
    assert.deepEqual(seenArgs, [['.agents/scripts/model_ledger.py', '--rows']])
    assert.equal(all.error, null)
    assert.equal(all.totalRuns, 15)

    const byRun = new Map(all.history!.map((r) => [r.run, r]))
    assert.equal(byRun.get('t1-q')?.firstAttempt, false)
    assert.equal(byRun.get('t1-i1')?.firstAttempt, true)
    assert.equal(byRun.get('t1-i1')?.auditOutcome, 'audit_failed')
    assert.equal(byRun.get('t1-i2')?.firstAttempt, false)
    assert.equal(byRun.get('t1-i2')?.auditOutcome, 'audit_passed')
    assert.equal(byRun.get('t1-i2')?.failures, 1)
    assert.equal(byRun.get('t2-i1')?.firstAttempt, true)
    assert.equal(byRun.get('t2-i1')?.auditOutcome, null)
    assert.equal(byRun.get('t2-i2')?.firstAttempt, false)
    assert.equal(byRun.get('t2-i2')?.auditOutcome, 'audit_passed')
    assert.equal(byRun.get('t4-i1')?.auditOutcome, null)

    const neon = all.rows.find((r) => r.agent === 'neon')!
    assert.equal(neon.runs, 7)
    assert.equal(neon.implPassed, 4)
    assert.equal(neon.implFailed, 1)
    assert.deepEqual(neon.problems, { quota: 1, running: 1 })
    assert.equal(neon.medianSeconds, 35)
    assert.deepEqual(neon.metrics, {
      totalSeconds: 270, implMedianSeconds: 35, implP90Seconds: 100,
      totalTokens: 8000, implMedianTokens: 2000, costUsd: 0.4, implCostPerRun: 0.2,
      tokenRuns: 3, costRuns: 2, implTokenRuns: 3, implCostRuns: 2,
      auditedPassed: 1, auditedFailed: 1, firstPass: 0, firstJudged: 2,
    })

    const carbon = all.rows.find((r) => r.agent === 'carbon')!
    assert.equal(carbon.auditPassed, 4)
    assert.equal(carbon.auditFailed, 1)
    assert.equal(carbon.metrics?.auditedPassed, 0)
    assert.equal(carbon.metrics?.auditedFailed, 0)

    const sol = all.rows.find((r) => r.agent === 'sol')!
    assert.equal(sol.metrics?.auditedPassed, 1)
    assert.equal(sol.metrics?.firstJudged, 0)
    assert.equal(sol.metrics?.firstPass, 0)

    const filtered = await loadModelLedger(makeWorkspace(), { role: 'implement', since: '2026-12-25' }, runner, { codexSessionsDir: '/nonexistent-dir' })
    const fNeon = filtered.rows.find((r) => r.agent === 'neon')!
    assert.equal(fNeon.runs, 5)
    assert.equal(fNeon.metrics?.implMedianSeconds, 37.5)
    assert.equal(fNeon.metrics?.firstJudged, 1)
    assert.equal(fNeon.metrics?.firstPass, 0)
    assert.equal(fNeon.metrics?.auditedPassed, 1)
    assert.equal(fNeon.metrics?.auditedFailed, 0)
    const uiFiltered = summarizeLedger(all.history!.filter((r) => r.role === 'implement' && r.started >= '2026-12-25'))
    assert.deepEqual(uiFiltered.rows, filtered.rows)
  })

  test('enriches Codex impl usage safely and rejects invalid, ambiguous, mismatched, or symlinked sessions', async () => {
    const tmp = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'aidlc-codex-sessions-')))
    const outside = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'aidlc-codex-outside-')))
    try {
      const makeSession = (opts: {
        ts: string; dispatch: string; ticket: string; model?: string; model2?: string;
        taskStarted?: number; taskComplete?: number; dupMismatch?: boolean; badThreadTotal?: boolean;
        afterAssistant?: boolean; cwd?: string
      }) => {
        const m1 = opts.model ?? 'gpt-6.2-sol'
        const m2 = opts.model2 ?? m1
        const lines: unknown[] = [
          { type: 'session_meta', payload: { timestamp: opts.ts, cwd: opts.cwd ?? '/other/worktree' } },
        ]
        for (let i = 0; i < (opts.taskStarted ?? 1); i++) lines.push({ type: 'event_msg', payload: { type: 'task_started' } })
        if (opts.afterAssistant) {
          lines.push({ type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'hi' }] } })
        }
        lines.push({
          type: 'response_item',
          payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: `Run --dispatch-id ${opts.dispatch} for handoff_${opts.ticket}.md SECRET_PROMPT_TEXT` }] },
        })
        const record = (response_id: string, model: string, input: number, cached: number, output: number, threadTotal: number) => ({
          type: 'token_usage_record',
          payload: {
            response_id, model, thread_token_usage: { total_tokens: threadTotal },
            usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output, total_tokens: input + output },
          },
        })
        const first = record('resp_1', m1, 1000, 600, 200, 1200)
        lines.push(
          { ...first, payload: { ...first.payload, usage: { ...first.payload.usage, reasoning_output_tokens: 50 } } },
          record('resp_1', m1, 1000, 600, opts.dupMismatch ? 250 : 200, 1200),
          record('resp_2', m2, 500, 100, 100, opts.badThreadTotal ? 9999 : 1800),
        )
        lines.push({ type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 99999, output_tokens: 99999, total_tokens: 199998 } } } })
        for (let i = 0; i < (opts.taskComplete ?? 1); i++) lines.push({ type: 'event_msg', payload: { type: 'task_complete' } })
        return lines.map((l) => JSON.stringify(l)).join('\n') + '\n'
      }

      const dayDir = path.join(tmp, '2026', '12', '25')
      mkdirSync(dayDir, { recursive: true })
      writeFileSync(path.join(dayDir, 'rollout-2026-12-25T10-00-05-ok.jsonl'), makeSession({ ts: '2026-12-25T10:00:05Z', dispatch: 'ctx_ok01', ticket: 's_x_T-01' }))
      writeFileSync(path.join(dayDir, 'rollout-2026-12-25T10-05-00-dupbad.jsonl'), makeSession({ ts: '2026-12-25T10:05:00Z', dispatch: 'ctx_dup02', ticket: 's_x_T-02', dupMismatch: true }))
      writeFileSync(path.join(dayDir, 'rollout-2026-12-25T10-10-00-model.jsonl'), makeSession({ ts: '2026-12-25T10:10:00Z', dispatch: 'ctx_mod03', ticket: 's_x_T-03', model: 'gpt-6.1-terra' }))
      writeFileSync(path.join(dayDir, 'rollout-2026-12-25T10-15-00-multi.jsonl'), makeSession({ ts: '2026-12-25T10:15:00Z', dispatch: 'ctx_mul04', ticket: 's_x_T-04', taskStarted: 2, taskComplete: 2 }))
      writeFileSync(path.join(dayDir, 'rollout-2026-12-25T10-20-00-amb1.jsonl'), makeSession({ ts: '2026-12-25T10:20:00Z', dispatch: 'ctx_amb05', ticket: 's_x_T-05' }))
      writeFileSync(path.join(dayDir, 'rollout-2026-12-25T10-20-01-amb2.jsonl'), makeSession({ ts: '2026-12-25T10:20:01Z', dispatch: 'ctx_amb05', ticket: 's_x_T-05' }))
      writeFileSync(path.join(dayDir, 'rollout-2026-12-25T10-25-00-late.jsonl'), makeSession({ ts: '2026-12-25T10:25:00Z', dispatch: 'ctx_late06', ticket: 's_x_T-06', afterAssistant: true }))
      writeFileSync(path.join(dayDir, 'rollout-2026-12-25T10-30-00-prefix.jsonl'), makeSession({ ts: '2026-12-25T10:30:00Z', dispatch: 'ctx_pre07', ticket: 's_x_T-070' }))
      writeFileSync(path.join(dayDir, 'rollout-2026-12-25T10-40-00-totbad.jsonl'), makeSession({ ts: '2026-12-25T10:40:00Z', dispatch: 'ctx_tot10', ticket: 's_x_T-10', badThreadTotal: true }))
      writeFileSync(path.join(dayDir, 'rollout-2026-12-25T10-45-00-mixmod.jsonl'), makeSession({ ts: '2026-12-25T10:45:00Z', dispatch: 'ctx_mix11', ticket: 's_x_T-11', model2: 'gpt-6.1-terra' }))
      const extFile = path.join(outside, 'ext.jsonl')
      writeFileSync(extFile, makeSession({ ts: '2026-12-25T10:35:00Z', dispatch: 'ctx_sym08', ticket: 's_x_T-08' }))
      symlinkSync(extFile, path.join(dayDir, 'rollout-2026-12-25T10-35-00-sym.jsonl'))
      const extDay = path.join(outside, 'day24')
      mkdirSync(extDay, { recursive: true })
      writeFileSync(path.join(extDay, 'rollout-2026-12-24T10-00-05-symdir.jsonl'), makeSession({ ts: '2026-12-24T10:00:05Z', dispatch: 'ctx_dir12', ticket: 's_x_T-12' }))
      symlinkSync(extDay, path.join(tmp, '2026', '12', '24'))

      const mkRow = (id: string, ticket: string, dispatch: string, min: string, extra: Record<string, unknown> = {}) => JSON.stringify({
        run: id, ticket, agent: 'sol', orca_agent: 'codex', model: 'gpt-6.2-sol', provider: 'openai',
        role: 'implement', started: `2026-12-25T10:${min}:00Z`, ended: `2026-12-25T10:${min}:30Z`,
        duration_s: 30, outcome: 'passed', dispatch, ...extra,
      })
      const ndjson = [
        mkRow('r1', 's_x_T-01', 'ctx_ok01', '00'),
        mkRow('r2', 's_x_T-02', 'ctx_dup02', '05'),
        mkRow('r3', 's_x_T-03', 'ctx_mod03', '10'),
        mkRow('r4', 's_x_T-04', 'ctx_mul04', '15'),
        mkRow('r5', 's_x_T-05', 'ctx_amb05', '20'),
        mkRow('r6', 's_x_T-06', 'ctx_late06', '25'),
        mkRow('r7', 's_x_T-07', 'ctx_pre07', '30'),
        mkRow('r8', 's_x_T-08', 'ctx_sym08', '35'),
        mkRow('r9', 's_x_T-01', 'ctx_ok01', '00', { usage: { total_tokens: 500, cost_usd: 0.05 } }),
        mkRow('r10', 's_x_T-10', 'ctx_tot10', '40'),
        mkRow('r11', 's_x_T-11', 'ctx_mix11', '45'),
        mkRow('r12', 's_x_T-12', 'ctx_dir12', '00', { started: '2026-12-24T10:00:00Z', ended: '2026-12-24T10:00:30Z' }),
      ].join('\n')

      const res = await loadModelLedger(makeWorkspace(), {}, async () => okResult(ndjson), { codexSessionsDir: tmp })
      assert.equal(res.error, null)
      const byRun = new Map(res.history!.map((r) => [r.run, r]))
      assert.deepEqual(byRun.get('r1')?.usage, { source: 'codex', input: 1500, cached: 700, output: 300, total: 1800, costUsd: null })
      for (const id of ['r2', 'r3', 'r4', 'r5', 'r6', 'r7', 'r8', 'r10', 'r11', 'r12']) assert.equal(byRun.get(id)?.usage, null, id)
      assert.deepEqual(byRun.get('r9')?.usage, { source: 'ledger', input: null, cached: null, output: null, total: 500, costUsd: 0.05 })
      assert.equal(JSON.stringify(res).includes('SECRET_PROMPT_TEXT'), false)
      assert.equal(JSON.stringify(res).includes(tmp), false)

      const capped = await loadModelLedger(makeWorkspace(), {}, async () => okResult(mkRow('r1', 's_x_T-01', 'ctx_ok01', '00')), {
        codexSessionsDir: tmp, maxFileBytes: 10,
      })
      assert.equal(capped.error, null)
      assert.equal(capped.history?.[0]?.usage, null)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
      rmSync(outside, { recursive: true, force: true })
    }
  })

  test('validates read-only against real repository ledger when present', async () => {
    const repoRoot = process.cwd()
    if (!existsSync(path.join(repoRoot, '.agents', 'scripts', 'model_ledger.py'))) return
    const ws = makeWorkspace({ path: repoRoot, hasAidlc: existsSync(path.join(repoRoot, 'docs', 'BOARD.json')) })
    if (!ws.hasAidlc) return
    const res = await loadModelLedger(ws, {}, execCommand)
    assert.equal(res.error, null)
    assert.ok(Array.isArray(res.rows))
    assert.ok(Array.isArray(res.history))
    assert.equal(res.totalRuns, res.history.length)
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
