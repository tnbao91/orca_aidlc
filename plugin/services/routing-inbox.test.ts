import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, test } from 'orca/testing'
import type { CommandResult, CommandRunner } from '../lib/exec.ts'
import type { OrcaConfigData, RoutingData, WorkspaceSnapshot } from '../protocol.ts'
import {
  decideLearnedRule,
  decideProposal,
  loadInbox,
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
