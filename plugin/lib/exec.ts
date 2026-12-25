import { execFile, spawn } from 'node:child_process'
import path from 'node:path'

export type CommandResult = {
  ok: boolean
  code: number
  stdout: string
  stderr: string
  timedOut: boolean
}

export type ExecOptions = { cwd?: string; timeoutMs?: number; signal?: AbortSignal }

export type CommandRunner = (
  cmd: string,
  args: readonly string[],
  options?: ExecOptions
) => Promise<CommandResult>

export type StreamChunkCallback = (stream: 'stdout' | 'stderr', chunk: string) => void

const DEFAULT_TIMEOUT_MS = 30_000
const MAX_BUFFER_BYTES = 10 * 1024 * 1024

type ExecFileError = Error & {
  code?: number | string | null
  killed?: boolean
  signal?: NodeJS.Signals | null
}

export function execCommand(
  cmd: string,
  args: readonly string[],
  options?: ExecOptions
): Promise<CommandResult> {
  const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS
  return new Promise((resolve) => {
    execFile(
      cmd,
      [...args],
      {
        cwd: options?.cwd,
        timeout: timeoutMs,
        signal: options?.signal,
        shell: false,
        encoding: 'utf8',
        maxBuffer: MAX_BUFFER_BYTES,
      },
      (err, stdout, stderr) => {
        const outText = typeof stdout === 'string' ? stdout : ''
        const errText = typeof stderr === 'string' ? stderr : ''
        if (!err) {
          resolve({ ok: true, code: 0, stdout: outText, stderr: errText, timedOut: false })
          return
        }
        const execErr = err as ExecFileError
        const aborted = Boolean(options?.signal?.aborted)
        const timedOut = Boolean(
          !aborted && execErr.killed && (execErr.signal === 'SIGTERM' || execErr.code === 'ETIMEDOUT')
        )
        const code = typeof execErr.code === 'number' ? execErr.code : 1
        resolve({ ok: false, code, stdout: outText, stderr: errText || execErr.message, timedOut })
      }
    )
  })
}

export function spawnStreaming(
  cmd: string,
  args: readonly string[],
  onChunk: StreamChunkCallback,
  options?: ExecOptions
): Promise<CommandResult> {
  const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS
  return new Promise((resolve) => {
    let stdout = ''
    let stderr = ''
    let timedOut = false
    let aborted = false
    let settled = false
    const child = spawn(cmd, [...args], {
      cwd: options?.cwd,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let timer: ReturnType<typeof setTimeout> | null = null
    const onAbort = () => {
      aborted = true
      child.kill('SIGTERM')
    }
    const finish = (result: CommandResult) => {
      if (settled) return
      settled = true
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
      options?.signal?.removeEventListener('abort', onAbort)
      resolve(result)
    }
    if (options?.signal) {
      if (options.signal.aborted) {
        onAbort()
      } else {
        options.signal.addEventListener('abort', onAbort, { once: true })
      }
    }
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true
        child.kill('SIGTERM')
      }, timeoutMs)
    }
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk
      onChunk('stdout', chunk)
    })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk
      onChunk('stderr', chunk)
    })
    child.on('error', (err) => {
      finish({ ok: false, code: 1, stdout, stderr: stderr || err.message, timedOut })
    })
    child.on('close', (code) => {
      const exitCode = typeof code === 'number' ? code : 1
      finish({ ok: !timedOut && !aborted && exitCode === 0, code: exitCode, stdout, stderr, timedOut })
    })
  })
}

export async function resolveGitCommonDir(
  cwd: string,
  runner: CommandRunner = execCommand
): Promise<string | null> {
  const result = await runner('git', ['rev-parse', '--git-common-dir'], { cwd })
  if (!result.ok) return null
  const trimmed = result.stdout.trim()
  return trimmed ? path.resolve(cwd, trimmed) : null
}

export function isLocalHost(
  hostId: string | null | undefined,
  workspacePath: string | null | undefined
): boolean {
  if (typeof hostId === 'string') {
    const normalizedHost = hostId.trim().toLowerCase()
    if (normalizedHost.length > 0 && normalizedHost !== 'local') return false
  }
  if (typeof workspacePath === 'string') {
    const lowerPath = workspacePath.trim().toLowerCase()
    if (
      lowerPath.startsWith('\\\\wsl.localhost\\') ||
      lowerPath.startsWith('\\\\wsl$\\') ||
      lowerPath.startsWith('//wsl.localhost/')
    ) {
      return false
    }
  }
  return true
}

export function safeJsonParse<T>(raw: string): { ok: true; value: T } | { ok: false; error: string } {
  try {
    return { ok: true, value: JSON.parse(raw) as T }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}
