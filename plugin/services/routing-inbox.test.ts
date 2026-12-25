import assert from 'node:assert/strict'
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, test } from 'orca/testing'
import { execCommand, type CommandResult, type CommandRunner } from '../lib/exec.ts'
import type { InboxDecision, InboxState, LearnedRuleDecideInput, OrcaConfigData, ProposalDecideInput, RoutingData, WorkspaceSnapshot } from '../protocol.ts'
import {
  decideLearnedRule,
  decideProposal,
  loadInbox,
  loadInteractiveState,
  loadRouting,
  saveRouting,
  validateRoutingInput,
} from './routing-inbox.ts'

const okResult = (stdout: string, stderr = ''): CommandResult => ({ ok: true, code: 0, stdout, stderr, timedOut: false })
const failResult = (stderr: string, code = 1, stdout = ''): CommandResult => ({ ok: false, code, stdout, stderr, timedOut: false })

const makeWorkspace = (overrides: Partial<WorkspaceSnapshot> = {}): WorkspaceSnapshot => ({
  workspaceId: 'ws-1', name: 'orca_aidlc', branch: 'feat/plugin', path: '/tmp/fake-repo',
  hostId: 'local', isLocal: true, hasAidlc: true, notice: null, ...overrides,
})

const makeRoutingData = (overrides: Partial<RoutingData> = {}): RoutingData => ({
  providers: { google: true, anthropic: true },
  catalog: [{ agent: 'neon', provider: 'google', tier: 2 }],
  provider_groups: { subscription: ['google', 'anthropic'], payg: [] },
  quota_cooldown_minutes: 60, auth_cooldown_minutes: 60, auth_watch: true, auth_settle_seconds: 90,
  worker_idle_minutes: 30, worker_timeout_minutes: 60, verify_timeout_minutes: 20,
  complexity_map: { LOW: { target_tier: 4, effort: 'low' }, MEDIUM: { target_tier: 3, effort: 'medium' } },
  orca_usage: true, quota_threshold_percent: 90, quota_band_percent: 10, max_binary_file_kb: 2048,
  spec_review: { required_from: 'LOW', tier: 3, effort: 'medium' }, record_runs: true, record_keep_runs: 50,
  ...overrides,
})

const makeOrcaConfig = (): OrcaConfigData => ({
  defaultLead: 'neon',
  agents: { neon: { provider: 'google', orca_agent: 'antigravity', model: 'gemini-4-neon', efforts: ['low', 'medium'] } },
})

describe('loadRouting', () => {
  test('reads routing.json, .orca/config.json, merges installed agents, and handles orca failure', async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'aidlc-routing-'))
    try {
      mkdirSync(path.join(tmpDir, '.agents'), { recursive: true })
      mkdirSync(path.join(tmpDir, '.orca'), { recursive: true })
      writeFileSync(path.join(tmpDir, '.agents', 'routing.json'), JSON.stringify(makeRoutingData()))
      writeFileSync(path.join(tmpDir, '.orca', 'config.json'), JSON.stringify({ theme: 'dark', orchestration: makeOrcaConfig() }))
      const runner: CommandRunner = async (_cmd, args) => {
        if (args[1] === 'installed') return okResult(JSON.stringify({ result: { agents: [{ id: 'claude', name: 'Claude' }, { id: 'codex', name: 'Codex' }] } }))
        if (args[1] === 'models') return okResult(JSON.stringify({ result: [{ agent: 'claude', models: [{ id: 'claude-sonnet' }] }] }))
        return failResult('unexpected')
      }
      const snap = await loadRouting(makeWorkspace({ path: tmpDir }), runner)
      assert.equal(snap.error, null)
      assert.equal(snap.routing?.quota_threshold_percent, 90)
      assert.equal(snap.config?.defaultLead, 'neon')
      assert.deepEqual(snap.installed, [
        { id: 'claude', name: 'Claude', models: ['claude-sonnet'], modelDetails: [{ id: 'claude-sonnet', label: 'claude-sonnet', efforts: [] }] },
        { id: 'codex', name: 'Codex', models: [], modelDetails: [] },
      ])
      const fallback = await loadRouting(makeWorkspace({ path: tmpDir }), async () => failResult('orca missing'))
      assert.equal(fallback.error, null)
      assert.deepEqual(fallback.installed, [])
      assert.ok(fallback.routing)
    } finally {
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  test('guards remote workspaces without invoking runner', async () => {
    let called = false
    const snap = await loadRouting(makeWorkspace({ isLocal: false }), async () => { called = true; return okResult('{}') })
    assert.equal(called, false)
    assert.ok(snap.error)
  })
})

describe('validateRoutingInput and saveRouting', () => {
  test('validates numeric bounds, providers, catalog, and complexity_map', () => {
    assert.equal(validateRoutingInput({ routing: makeRoutingData() }), null)
    assert.ok(validateRoutingInput({ routing: makeRoutingData({ quota_cooldown_minutes: 0 }) }))
    assert.ok(validateRoutingInput({ routing: makeRoutingData({ worker_idle_minutes: -1 }) }))
    assert.ok(validateRoutingInput({ routing: makeRoutingData({ quota_threshold_percent: 101 }) }))
    assert.ok(validateRoutingInput({ routing: makeRoutingData({ quota_band_percent: 0 }) }))
    assert.ok(validateRoutingInput({ routing: makeRoutingData({ providers: {} }) }))
    assert.ok(validateRoutingInput({ routing: makeRoutingData({ catalog: [{ agent: 'neon', provider: 'google', tier: 5 }] }) }))
    assert.ok(validateRoutingInput({ routing: makeRoutingData({ complexity_map: { LOW: { target_tier: 2, effort: '' } } }) }))
  })

  test('writes routing.json and preserves outer keys in .orca/config.json', async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'aidlc-save-'))
    try {
      mkdirSync(path.join(tmpDir, '.orca'), { recursive: true })
      writeFileSync(path.join(tmpDir, '.orca', 'config.json'), JSON.stringify({ customKey: 42, orchestration: { defaultLead: 'old', agents: {} } }))
      const res = await saveRouting(makeWorkspace({ path: tmpDir }), { routing: makeRoutingData({ quota_threshold_percent: 85 }), config: makeOrcaConfig() })
      assert.deepEqual(res, { ok: true, error: null })
      const savedRouting = JSON.parse(readFileSync(path.join(tmpDir, '.agents', 'routing.json'), 'utf8')) as RoutingData
      const savedConfig = JSON.parse(readFileSync(path.join(tmpDir, '.orca', 'config.json'), 'utf8')) as Record<string, unknown>
      assert.equal(savedRouting.quota_threshold_percent, 85)
      assert.equal(savedConfig.customKey, 42)
      assert.deepEqual(savedConfig.orchestration, makeOrcaConfig())
      assert.equal((await saveRouting(makeWorkspace({ path: tmpDir, isLocal: false }), { routing: makeRoutingData() })).ok, false)
    } finally {
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})

describe('loadInbox, decideProposal, and decideLearnedRule', () => {
  test('normalizes proposals, learned rule groups, and scans evidence directories', async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'aidlc-inbox-'))
    try {
      const evDir = path.join(tmpDir, '.agents', 'evidence_s_123456_T-05')
      mkdirSync(evDir, { recursive: true })
      writeFileSync(path.join(evDir, 'b.png'), 'x')
      writeFileSync(path.join(evDir, 'a.webm'), 'y')
      const receivedArgs: Array<readonly string[]> = []
      const runner: CommandRunner = async (_cmd, args) => {
        receivedArgs.push(args)
        if (args[0].endsWith('proposals.py')) {
          return okResult(JSON.stringify([
            { id: 'p12345678', ticket: 'T-01', role: 'implement', text: 'Use helper', decision: '', note: '' },
            { id: 'p87654321', ticket: 'T-02', role: 'audit', text: 'Add test', decision: 'accepted', note: 'good' },
          ]))
        }
        return okResult(JSON.stringify({
          min_tickets: 2, hidden: 0,
          groups: [{
            kind: 'gate:comment-slop', tickets: ['T-01', 'T-02'], count: 3,
            examples: [{ ticket: 'T-01', text: 'line 12 comment' }, 'plain example'], decided: true,
          }],
        }))
      }
      const snap = await loadInbox(makeWorkspace({ path: tmpDir }), true, runner)
      assert.equal(snap.error, null)
      assert.equal(receivedArgs.some((args) => args[0] === 'inbox.py'), false)
      assert.equal(receivedArgs[0].includes('--all'), true)
      assert.equal(receivedArgs[1].includes('--all'), true)
      assert.deepEqual(snap.proposals[0], { id: 'p12345678', ticket: 'T-01', role: 'implement', text: 'Use helper', decision: null, note: null })
      assert.deepEqual(snap.proposals[1], { id: 'p87654321', ticket: 'T-02', role: 'audit', text: 'Add test', decision: 'accepted', note: 'good' })
      assert.deepEqual(snap.rules, [{
        kind: 'gate:comment-slop', tickets: ['T-01', 'T-02'], count: 3,
        examples: ['T-01: line 12 comment', 'plain example'], decision: 'decided', where: null,
      }])
      assert.deepEqual(snap.evidence, [{ ticket: 's_123456_T-05', dir: path.resolve(evDir), files: ['a.webm', 'b.png'] }])
    } finally {
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  test('validates proposal and learned rule decisions before running scripts', async () => {
    const calls: Array<readonly string[]> = []
    const runner: CommandRunner = async (_cmd, args) => { calls.push(args); return okResult('Recorded\n') }
    assert.equal((await decideProposal(makeWorkspace(), { id: 'bad id!', decision: 'accepted', note: '' }, runner)).ok, false)
    assert.equal((await decideLearnedRule(makeWorkspace(), { kind: 'gate:bloat', decision: 'added', where: '   ', note: '' }, runner)).ok, false)
    assert.equal((await decideLearnedRule(makeWorkspace(), { kind: 'bad kind', decision: 'dismissed', where: '', note: '' }, runner)).ok, false)
    assert.equal((await decideProposal(makeWorkspace({ isLocal: false }), { id: 'p1234', decision: 'accepted', note: '' }, runner)).ok, false)
    assert.equal(calls.length, 0)
    assert.deepEqual(await decideProposal(makeWorkspace(), { id: 'p1234abcd', decision: 'rejected', note: 'not needed' }, runner), { ok: true, output: 'Recorded' })
    assert.deepEqual(await decideLearnedRule(makeWorkspace(), { kind: 'gate:bloat', decision: 'added', where: 'docs/ARCHITECTURE.md', note: 'added rule' }, runner), { ok: true, output: 'Recorded' })
    assert.deepEqual(calls, [
      ['.agents/scripts/proposals.py', '--decide', 'p1234abcd', '--decision', 'rejected', '--note', 'not needed'],
      ['.agents/scripts/learn_rules.py', '--decide', 'gate:bloat', '--decision', 'added', '--where', 'docs/ARCHITECTURE.md', '--note', 'added rule'],
    ])
  })
})

describe('interactive inbox', () => {
  test('scopes items, submits only interactive input, and prevents stale legacy writes', async () => {
    const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'aidlc-inbox-')))
    try {
      writeFileSync(path.join(dir, 'inbox.py'), '')
      const workspace = makeWorkspace({ path: dir })
      const decision = { itemId: 'proposal:p1', root: dir, branch: 'feat/plugin', session: 's_abc123', action: 'apply' as const, note: '' }
      const state = { root: dir, branch: 'feat/plugin', records: [], checkpoints: [], sessions: ['s_abc123'], itemIds: ['proposal:p1'], items: [{ itemId: 'proposal:p1', session: 's_abc123', ticket: 's_abc123_T-01', actions: ['apply'], evidence: [] }] }
      const calls: string[][] = []
      const runner: CommandRunner = async (_cmd, args) => {
        calls.push([...args])
        if (args[0] === 'inbox.py' && args[1] === 'list') return okResult(JSON.stringify({ ok: true, state }))
        if (args[0] === 'inbox.py' && args[1] === 'decide') return okResult(JSON.stringify({ ok: true, state: { ...state, records: [{ ...decision, ticket: 's_abc123_T-01', status: 'approved', delivery: 'queued', result: null, error: null, commit: null }] } }))
        if (args[0].includes('proposals.py')) return okResult(JSON.stringify([{ id: 'p1', ticket: 's_abc123_T-01' }, { id: 'other' }]))
        if (args[0].includes('learn_rules.py')) return okResult(JSON.stringify({ groups: [] }))
        return failResult('unexpected')
      }
      const inbox = await loadInbox(workspace, false, runner)
      assert.deepEqual(inbox.proposals.map((p) => p.id), ['p1'])
      const result = await decideProposal(workspace, { id: 'p1', decision: 'accepted', note: 'ignored', interactive: decision }, runner)
      assert.equal(result.ok, true)
      assert.match(result.output, /queued/)
      assert.deepEqual(calls.find((c) => c[1] === 'decide'), ['inbox.py', 'decide', '--json-input', JSON.stringify(decision)])
      const stale = await decideProposal(workspace, { id: 'p2', decision: 'accepted', note: '', interactive: decision }, runner)
      assert.equal(stale.ok, false)
      assert.equal(calls.filter((c) => c[1] === 'decide').length, 1)
      const missing = await decideLearnedRule(workspace, { kind: 'x', decision: 'dismissed', note: '', where: '' }, runner)
      assert.equal(missing.ok, false)
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  test('reports invalid state and guards remote workspaces', async () => {
    const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'aidlc-inbox-')))
    try {
      writeFileSync(path.join(dir, 'inbox.py'), '')
      let calls = 0
      const runner: CommandRunner = async () => { calls++; return okResult(JSON.stringify({ ok: true, state: { root: dir, branch: 'wrong' } })) }
      const result = await decideProposal(makeWorkspace({ path: dir }), { id: 'x', decision: 'accepted', note: '' }, runner)
      assert.equal(result.ok, false)
      assert.match(result.output, /Refresh/)
      const remote = await decideProposal(makeWorkspace({ path: dir, isLocal: false }), { id: 'x', decision: 'accepted', note: '' }, runner)
      assert.equal(remote.ok, false)
      assert.equal(calls, 1)
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  test('reads real Inbox, proposal and learned-rule data from a temporary Git checkout', async () => {
    const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'aidlc-inbox-contract-')))
    try {
      const git = await execCommand('git', ['init', '-q', '-b', 'topic'], { cwd: root })
      assert.equal(git.ok, true, git.stderr)
      const scripts = ['aidlc_state', 'check_slop', 'code_scan', 'findings', 'learn_rules', 'proposals']
      for (const file of ['inbox.py', 'scheduler_core.py', ...scripts.map((name) => `.agents/scripts/${name}.py`)]) {
        const dest = path.join(root, file)
        mkdirSync(path.dirname(dest), { recursive: true })
        copyFileSync(path.resolve(file), dest)
      }
      const session = 's_abc123'
      const kind = 'gate:scope-violation'
      const ledger = path.join(root, '.git', 'aidlc-state')
      mkdirSync(ledger)
      const proposal = { id: 'pabc12345', ticket: `${session}_T-01`, role: 'audit', at: '2026-12-24', text: 'Add a regression test' }
      writeFileSync(path.join(ledger, 'proposals.jsonl'), JSON.stringify(proposal) + '\n')
      const findings = ['T-01', 'T-02', 'T-03'].map((ticket) => ({ kind, ticket: `${session}_${ticket}`, example: 'Scope finding' }))
      writeFileSync(path.join(ledger, 'findings.jsonl'), findings.map((row) => JSON.stringify(row)).join('\n') + '\n')
      const scheduler = path.join(root, '.git', 'aidlc-scheduler', session)
      mkdirSync(scheduler, { recursive: true })
      writeFileSync(path.join(scheduler, 'state.json'), JSON.stringify({
        format: 1, root, branch: 'topic', tickets: { 'T-01': { phase: 'stopped', role: 'audit', reason: 'Paused', scope: { visual: false } } },
      }))
      const inbox = await loadInbox(makeWorkspace({ path: root, branch: 'topic' }))
      assert.equal(inbox.error, null)
      assert.deepEqual(inbox.interactive?.itemIds, ['proposal:pabc12345', `rule:${kind}`])
      assert.deepEqual(inbox.interactive?.checkpoints, [{ session, ticket: 'T-01', phase: 'stopped', role: 'audit', reason: 'Paused', evidence: [] }])
      assert.deepEqual(inbox.proposals.map((row) => row.id), [proposal.id])
      assert.deepEqual(inbox.rules.map((row) => row.kind), [kind])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('routes learned rule approval and dismissal and visual approval through the Inbox', async () => {
    const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'aidlc-inbox-decisions-')))
    try {
      writeFileSync(path.join(root, 'inbox.py'), '')
      const workspace = makeWorkspace({ path: root })
      const identity = { root, branch: 'feat/plugin' }
      const session = 's_abc123'
      const kind = 'gate:scope-violation'
      const rule = { itemId: `rule:${kind}`, session, ticket: null, actions: ['approve-rule', 'dismiss'], evidence: [] } as const
      const visual = { itemId: 'visual:s_abc123_T-01', session, ticket: 's_abc123_T-01', actions: ['approve-visual'], evidence: [] } as const
      const items = [rule, visual]
      const state = { ...identity, items, itemIds: items.map((item) => item.itemId), records: [], checkpoints: [], sessions: [session] }
      const submitted: InboxDecision[] = []
      const runner: CommandRunner = async (cmd, args) => {
        assert.equal(cmd, 'python3')
        assert.equal(args[0], 'inbox.py')
        if (args[1] === 'list') return okResult(JSON.stringify({ ok: true, state }))
        assert.deepEqual(args.slice(1, 3), ['decide', '--json-input'])
        assert.equal(args.length, 4)
        submitted.push(JSON.parse(args[3]))
        return okResult(JSON.stringify({ ok: true, state }))
      }
      const approval: InboxDecision = { ...identity, itemId: rule.itemId, session, action: 'approve-rule', note: 'Add it', where: 'docs/ARCHITECTURE.md' }
      const dismissal: InboxDecision = { ...identity, itemId: rule.itemId, session: null, action: 'dismiss', note: '' }
      const visualApproval: InboxDecision = { ...identity, itemId: visual.itemId, session, action: 'approve-visual', note: '' }
      const ruleInput = { kind, decision: 'added', where: '', note: 'outer note' } as const
      const visualInput = { id: visual.itemId, decision: 'accepted', note: '' } as const
      assert.equal((await decideLearnedRule(workspace, { ...ruleInput, interactive: approval }, runner)).ok, true)
      assert.equal((await decideLearnedRule(workspace, { ...ruleInput, decision: 'dismissed', interactive: dismissal }, runner)).ok, true)
      assert.equal((await decideProposal(workspace, { ...visualInput, interactive: visualApproval }, runner)).ok, true)
      for (const interactive of [
        { ...approval, unexpected: true },
        { ...approval, session: 'invalid' },
        { ...approval, session: 's_def456' },
        { ...approval, note: 'bad\0note' },
        { ...approval, where: '../docs/ARCHITECTURE.md' },
        { ...dismissal, where: undefined },
      ]) {
        assert.equal((await decideLearnedRule(workspace, { ...ruleInput, interactive }, runner)).ok, false)
      }
      assert.equal((await decideProposal(workspace, { ...visualInput, interactive: { ...visualApproval, session: null } }, runner)).ok, false)
      assert.equal((await decideProposal(workspace, { id: 1 } as unknown as ProposalDecideInput, runner)).ok, false)
      const invalidKind = { ...ruleInput, kind: [kind], interactive: approval } as unknown as LearnedRuleDecideInput
      assert.equal((await decideLearnedRule(workspace, invalidKind, runner)).ok, false)
      assert.deepEqual(submitted, [approval, dismissal, visualApproval])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('rejects invalid item IDs and enum values that would pass string coercion', async () => {
    const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'aidlc-inbox-validation-')))
    try {
      writeFileSync(path.join(root, 'inbox.py'), '')
      const workspace = makeWorkspace({ path: root })
      const session = 's_abc123'
      const state = { root, branch: 'feat/plugin', itemIds: [], items: [], records: [], checkpoints: [], sessions: [session] }
      const checkpoint = { session, ticket: 'T-01', phase: 'stopped', role: 'review', reason: null, evidence: [] }
      const record = { itemId: 'proposal:p1', root, branch: state.branch, session, action: 'apply', note: '', ticket: 's_abc123_T-01',
        status: 'approved', delivery: 'queued', result: null, error: null, commit: null }
      const invalid = [
        { ...state, checkpoints: [{ ...checkpoint, phase: ['stopped'] }] },
        { ...state, checkpoints: [{ ...checkpoint, role: ['review'] }] },
        { ...state, records: [{ ...record, status: ['approved'] }] },
        { ...state, records: [{ ...record, delivery: ['queued'] }] },
        ...['proposal:all', 'proposal:bad\u007f', `proposal:${'x'.repeat(257)}`, 'rule::bad', 'visual:s_abc123_T-a'].map((itemId) => ({
          ...state, itemIds: [itemId], items: [{ itemId, session, ticket: null, actions: [], evidence: [] }],
        })),
      ]
      for (const payload of invalid) {
        const result = await loadInteractiveState(workspace, async () => okResult(JSON.stringify({ ok: true, state: payload })))
        assert.equal(result.state, null)
        assert.match(result.error ?? '', /Refresh/)
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('keeps pending and completed source history and suppresses unscoped lists on error', async () => {
    const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'aidlc-inbox-history-')))
    try {
      writeFileSync(path.join(root, 'inbox.py'), '')
      const workspace = makeWorkspace({ path: root })
      const session = 's_abc123'
      const ticket = 's_abc123_T-01'
      const identity = { root, branch: 'feat/plugin' }
      const state: InboxState = {
        ...identity, itemIds: [], items: [], checkpoints: [], sessions: [session],
        records: [
          { ...identity, itemId: 'proposal:p1', action: 'apply', session, ticket, note: '', status: 'approved', delivery: 'queued', result: null, error: null, commit: null },
          { ...identity, itemId: 'rule:gate:scope-violation', action: 'approve-rule', where: 'docs/ARCHITECTURE.md', session: null, ticket: null,
            note: '', status: 'applied', delivery: 'delivered', result: null, error: null, commit: 'a'.repeat(40) },
        ],
      }
      let failed = false
      const runner: CommandRunner = async (_cmd, args) => {
        if (args[0] === 'inbox.py') return failed ? failResult('Unreadable queue') : okResult(JSON.stringify({ ok: true, state }))
        if (args[0].endsWith('proposals.py')) return okResult(JSON.stringify([{ id: 'p1', ticket }, { id: 'p2', ticket: 's_def456_T-01' }]))
        return okResult(JSON.stringify({ groups: [{ kind: 'gate:scope-violation', decision: 'added' }, { kind: 'gate:comment-slop' }] }))
      }
      const history = await loadInbox(workspace, false, runner)
      assert.equal(history.error, null)
      assert.deepEqual(history.interactive?.records, state.records)
      assert.deepEqual(history.proposals.map((row) => row.id), ['p1'])
      assert.deepEqual(history.rules.map((row) => row.kind), ['gate:scope-violation'])
      failed = true
      const unreadable = await loadInbox(workspace, true, runner)
      assert.deepEqual(unreadable.proposals, [])
      assert.deepEqual(unreadable.rules, [])
      assert.match(unreadable.error ?? '', /Unreadable queue.*Refresh/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
