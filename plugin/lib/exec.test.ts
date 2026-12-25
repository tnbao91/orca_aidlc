import assert from 'node:assert/strict'
import path from 'node:path'
import { describe, test } from 'orca/testing'
import {
  execCommand,
  isLocalHost,
  resolveGitCommonDir,
  safeJsonParse,
  spawnStreaming,
  type CommandRunner,
} from './exec.ts'

describe('execCommand', () => {
  test('returns stdout and exit 0 on success', async () => {
    const res = await execCommand(process.execPath, ['-e', 'process.stdout.write("hello")'])
    assert.equal(res.ok, true)
    assert.equal(res.code, 0)
    assert.equal(res.stdout, 'hello')
    assert.equal(res.timedOut, false)
  })

  test('returns ok false and exit code without throwing on non-zero exit', async () => {
    const res = await execCommand(process.execPath, ['-e', 'process.stderr.write("boom"); process.exit(3)'])
    assert.equal(res.ok, false)
    assert.equal(res.code, 3)
    assert.equal(res.stderr, 'boom')
    assert.equal(res.timedOut, false)
  })

  test('sets timedOut true when command exceeds timeoutMs', async () => {
    const res = await execCommand(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], { timeoutMs: 80 })
    assert.equal(res.ok, false)
    assert.equal(res.timedOut, true)
  })
})

describe('spawnStreaming', () => {
  test('streams stdout and stderr chunks and resolves on exit 0', async () => {
    const chunks: Array<{ stream: 'stdout' | 'stderr'; chunk: string }> = []
    const res = await spawnStreaming(
      process.execPath,
      ['-e', 'process.stdout.write("out1"); process.stderr.write("err1")'],
      (stream, chunk) => chunks.push({ stream, chunk })
    )
    assert.equal(res.ok, true)
    assert.equal(res.code, 0)
    assert.equal(res.stdout, 'out1')
    assert.equal(res.stderr, 'err1')
    assert.equal(res.timedOut, false)
    assert.equal(chunks.some((c) => c.stream === 'stdout' && c.chunk.includes('out1')), true)
    assert.equal(chunks.some((c) => c.stream === 'stderr' && c.chunk.includes('err1')), true)
  })

  test('resolves with ok false on non-zero exit', async () => {
    const res = await spawnStreaming(process.execPath, ['-e', 'process.exit(2)'], () => {})
    assert.equal(res.ok, false)
    assert.equal(res.code, 2)
    assert.equal(res.timedOut, false)
  })

  test('kills process and sets timedOut true on timeout', async () => {
    const res = await spawnStreaming(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], () => {}, {
      timeoutMs: 80,
    })
    assert.equal(res.ok, false)
    assert.equal(res.timedOut, true)
  })

  test('aborts process when AbortSignal triggers', async () => {
    const controller = new AbortController()
    setTimeout(() => controller.abort(), 60)
    const res = await spawnStreaming(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], () => {}, {
      timeoutMs: 5000,
      signal: controller.signal,
    })
    assert.equal(res.ok, false)
    assert.equal(res.timedOut, false)
  })
})

describe('isLocalHost', () => {
  test('returns true for local, null, undefined, and normal local paths', () => {
    assert.equal(isLocalHost('local', '/Users/dev/project'), true)
    assert.equal(isLocalHost(null, '/Users/dev/project'), true)
    assert.equal(isLocalHost(undefined, undefined), true)
    assert.equal(isLocalHost('', 'C:\\Users\\dev\\project'), true)
  })

  test('returns false for ssh, runtime, and other non-local hostIds', () => {
    assert.equal(isLocalHost('ssh:prod-box', '/home/dev/project'), false)
    assert.equal(isLocalHost('runtime:container-1', '/workspace'), false)
    assert.equal(isLocalHost('remote', '/workspace'), false)
  })

  test('returns false for WSL paths even when hostId is local or null', () => {
    assert.equal(isLocalHost('local', '\\\\wsl.localhost\\Ubuntu\\home\\dev'), false)
    assert.equal(isLocalHost(null, '\\\\WSL$\\Ubuntu\\home\\dev'), false)
    assert.equal(isLocalHost(undefined, '//wsl.localhost/Ubuntu/home/dev'), false)
  })
})

describe('safeJsonParse', () => {
  test('parses valid JSON', () => {
    const parsed = safeJsonParse<{ ok: boolean; count: number }>('{"ok":true,"count":4}')
    assert.equal(parsed.ok, true)
    if (parsed.ok) assert.deepEqual(parsed.value, { ok: true, count: 4 })
  })

  test('returns error object on invalid JSON', () => {
    const parsed = safeJsonParse<unknown>('{broken')
    assert.equal(parsed.ok, false)
    if (!parsed.ok) assert.equal(parsed.error.length > 0, true)
  })
})

describe('resolveGitCommonDir', () => {
  test('resolves absolute path on exit 0', async () => {
    const runner: CommandRunner = async () => ({
      ok: true,
      code: 0,
      stdout: '../.git\n',
      stderr: '',
      timedOut: false,
    })
    assert.equal(await resolveGitCommonDir('/repo/worktree', runner), path.resolve('/repo/worktree', '../.git'))
  })

  test('returns null on non-zero exit or empty output', async () => {
    const failingRunner: CommandRunner = async () => ({
      ok: false,
      code: 128,
      stdout: '',
      stderr: 'not a git repository',
      timedOut: false,
    })
    const emptyRunner: CommandRunner = async () => ({
      ok: true,
      code: 0,
      stdout: '   \n',
      stderr: '',
      timedOut: false,
    })
    assert.equal(await resolveGitCommonDir('/tmp/not-a-repo', failingRunner), null)
    assert.equal(await resolveGitCommonDir('/tmp/empty', emptyRunner), null)
  })
})
