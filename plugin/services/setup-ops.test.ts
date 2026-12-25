import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, test } from 'orca/testing'
import type { CommandResult, CommandRunner } from '../lib/exec.ts'
import type { JobDoneEvent, JobProgressEvent, WorkspaceSnapshot } from '../protocol.ts'
import {
  buildInitArgs,
  parseInitConflicts,
  runBisectJob,
  runInitJob,
  runUpgradeApplyJob,
  runUpgradePlan,
  type StreamCommandRunner,
} from './setup-ops.ts'

const okResult = (stdout: string, stderr = ''): CommandResult => ({ ok: true, code: 0, stdout, stderr, timedOut: false })
const failResult = (stderr: string, code = 1, stdout = ''): CommandResult => ({ ok: false, code, stdout, stderr, timedOut: false })

const makeWorkspace = (overrides: Partial<WorkspaceSnapshot> = {}): WorkspaceSnapshot => ({
  workspaceId: 'ws-1', name: 'orca_aidlc', branch: 'feat/plugin', path: '/tmp/fake-repo',
  hostId: 'local', isLocal: true, hasAidlc: true, notice: null, ...overrides,
})

describe('buildInitArgs and parseInitConflicts', () => {
  test('builds arguments for all 4 modes and validates required folder', () => {
    const script = '/repo/.agents/scripts/init.py'
    assert.deepEqual(buildInitArgs({ mode: 'new', folder: './app', github: true, source: '../tpl', ref: 'v2' }, script), { ok: true, args: [script, './app', '--github', '--from', '../tpl', '--ref', 'v2'] })
    assert.deepEqual(buildInitArgs({ mode: 'add', folder: './existing', github: true }, script), { ok: true, args: [script, '--add', './existing'] })
    assert.deepEqual(buildInitArgs({ mode: 'check', folder: '' }, script), { ok: true, args: [script, '--check', '.'] })
    assert.deepEqual(buildInitArgs({ mode: 'fix', folder: '' }, script), { ok: true, args: [script, '--check', '--fix', '.'] })
    assert.equal(buildInitArgs({ mode: 'new', folder: '   ' }, script).ok, false)
    assert.equal(buildInitArgs({ mode: 'add', folder: '' }, script).ok, false)
  })

  test('extracts indented conflict paths after upgrade-new header', () => {
    const stdout = [
      '[Init] Copied 10 template files',
      '[Init] 2 file(s) already exist with other content; yours are unchanged and the template\'s versions are next to them as <file>.upgrade-new:',
      '         AGENTS.md',
      '         .agents/routing.json',
      '[Init] Merge them by hand.',
    ].join('\n')
    assert.deepEqual(parseInitConflicts(stdout, '/work/proj'), [
      path.resolve('/work/proj', 'AGENTS.md.upgrade-new'),
      path.resolve('/work/proj', '.agents/routing.json.upgrade-new'),
    ])
  })
})

describe('runInitJob', () => {
  test('streams output, resolves exit 9 conflicts, and guards remote workspaces', async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'aidlc-init-'))
    try {
      mkdirSync(path.join(tmpDir, '.agents', 'scripts'), { recursive: true })
      writeFileSync(path.join(tmpDir, '.agents', 'scripts', 'init.py'), '')
      const events: JobProgressEvent[] = []
      let done: JobDoneEvent | null = null
      const streamRunner: StreamCommandRunner = async (_cmd, _args, onChunk) => {
        const out = 'versions are next to them as <file>.upgrade-new:\n         AGENTS.md\n[Init] Merge them.\n'
        onChunk('stdout', out)
        return failResult('', 9, out)
      }
      await runInitJob(makeWorkspace({ path: tmpDir }), { mode: 'add', folder: 'sub' }, (ev) => events.push(ev), (ev) => { done = ev }, 'job-1', streamRunner)
      assert.equal(events.length, 1)
      const finished = done as JobDoneEvent | null
      assert.ok(finished)
      assert.equal(finished.ok, false)
      assert.equal(finished.code, 9)
      assert.deepEqual(finished.conflicts, [path.resolve(tmpDir, 'sub', 'AGENTS.md.upgrade-new')])

      let remoteDone: JobDoneEvent | null = null
      await runInitJob(makeWorkspace({ path: tmpDir, isLocal: false }), { mode: 'check', folder: '.' }, () => {}, (ev) => { remoteDone = ev }, 'job-2', streamRunner)
      assert.equal((remoteDone as JobDoneEvent | null)?.ok, false)
    } finally {
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})

describe('runUpgradePlan and runUpgradeApplyJob', () => {
  test('parses upgrade plan actions, unified diff, and template.json commit', async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'aidlc-upg-'))
    try {
      mkdirSync(path.join(tmpDir, '.agents'), { recursive: true })
      writeFileSync(path.join(tmpDir, '.agents', 'template.json'), JSON.stringify({ commit: 'abc123def456' }))
      const stdout = [
        '[Upgrade] Template origin main -> 999888777666',
        '  ADD      .agents/new.py',
        '  MERGE    .agents/routing.json  (adds key x; keeps your values)',
        '  CONFLICT AGENTS.md  (your changes and the template\'s overlap)',
        '--- a/.agents/routing.json',
        '+++ b/.agents/routing.json',
        '@@ -1 +1 @@',
        '-old',
        '+new',
      ].join('\n')
      const receivedArgs: Array<readonly string[]> = []
      const runner: CommandRunner = async (_cmd, args) => { receivedArgs.push(args); return okResult(stdout) }
      const plan = await runUpgradePlan(makeWorkspace({ path: tmpDir }), { diff: true, source: '../tpl', ref: 'main' }, runner)
      assert.equal(plan.ok, true)
      assert.equal(plan.currentCommit, 'abc123def456')
      assert.deepEqual(receivedArgs, [['.agents/scripts/upgrade.py', '--diff', '--from', '../tpl', '--ref', 'main']])
      assert.deepEqual(plan.items, [
        { action: 'ADD', path: '.agents/new.py', why: '' },
        { action: 'MERGE', path: '.agents/routing.json', why: 'adds key x; keeps your values' },
        { action: 'CONFLICT', path: 'AGENTS.md', why: 'your changes and the template\'s overlap' },
      ])
      assert.ok(plan.diff.startsWith('--- a/.agents/routing.json'))
      assert.equal((await runUpgradePlan(makeWorkspace({ isLocal: false }), undefined, runner)).ok, false)
    } finally {
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  test('handles upgrade apply exit 0 and exit 9 conflicts', async () => {
    const events: JobProgressEvent[] = []
    let done0: JobDoneEvent | null = null
    await runUpgradeApplyJob(makeWorkspace({ path: '/repo' }), undefined, (ev) => events.push(ev), (ev) => { done0 = ev }, 'upg-0', async (_cmd, _args, onChunk) => {
      onChunk('stdout', '[Upgrade] Wrote 1 changes.\n')
      return okResult('[Upgrade] Wrote 1 changes.\n')
    })
    assert.equal(events.length, 1)
    assert.equal((done0 as JobDoneEvent | null)?.ok, true)
    assert.deepEqual((done0 as JobDoneEvent | null)?.conflicts, [])

    let done9: JobDoneEvent | null = null
    await runUpgradeApplyJob(makeWorkspace({ path: '/repo' }), { source: '../tpl' }, () => {}, (ev) => { done9 = ev }, 'upg-9', async () => failResult('conflict', 9, '  CONFLICT AGENTS.md  (overlap)\n  CONFLICT .agents/x.py\n'))
    const res9 = done9 as JobDoneEvent | null
    assert.ok(res9)
    assert.equal(res9.ok, false)
    assert.equal(res9.code, 9)
    assert.deepEqual(res9.conflicts, [path.resolve('/repo', 'AGENTS.md.upgrade-new'), path.resolve('/repo', '.agents/x.py.upgrade-new')])
  })
})

describe('runBisectJob', () => {
  test('builds bisect args, parses JSON output, and validates input and workspace', async () => {
    const calls: Array<readonly string[]> = []
    const streamRunner: StreamCommandRunner = async (_cmd, args, onChunk) => {
      calls.push(args)
      const jsonOut = JSON.stringify({ commit: 'deadbeef', tickets: ['T-02'] })
      onChunk('stdout', jsonOut)
      return okResult(jsonOut)
    }
    let badCmd: JobDoneEvent | null = null
    await runBisectJob(makeWorkspace(), { cmd: '   ' }, () => {}, (ev) => { badCmd = ev }, 'b-1', streamRunner)
    assert.equal((badCmd as JobDoneEvent | null)?.ok, false)
    let badRuns: JobDoneEvent | null = null
    await runBisectJob(makeWorkspace(), { cmd: 'npm test', runs: 11 }, () => {}, (ev) => { badRuns = ev }, 'b-2', streamRunner)
    assert.equal((badRuns as JobDoneEvent | null)?.ok, false)
    let remoteRes: JobDoneEvent | null = null
    await runBisectJob(makeWorkspace({ isLocal: false }), { cmd: 'npm test' }, () => {}, (ev) => { remoteRes = ev }, 'b-3', streamRunner)
    assert.equal((remoteRes as JobDoneEvent | null)?.ok, false)
    assert.equal(calls.length, 0)

    let goodRes: JobDoneEvent | null = null
    await runBisectJob(makeWorkspace(), { cmd: 'npm test', setup: 'npm ci', base: 'origin/main', runs: 3 }, () => {}, (ev) => { goodRes = ev }, 'b-4', streamRunner)
    const done = goodRes as JobDoneEvent | null
    assert.ok(done)
    assert.equal(done.ok, true)
    assert.deepEqual(done.resultJson, { commit: 'deadbeef', tickets: ['T-02'] })
    assert.deepEqual(calls, [['.agents/scripts/find_bad_ticket.py', '--json', '--cmd', 'npm test', '--setup', 'npm ci', '--base', 'origin/main', '--runs', '3']])
  })
})
