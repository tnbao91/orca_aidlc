import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import {
  execCommand,
  safeJsonParse,
  spawnStreaming,
  type CommandResult,
  type CommandRunner,
  type ExecOptions,
  type StreamChunkCallback,
} from '../lib/exec.ts'
import type {
  BisectInput,
  InitInput,
  JobDoneEvent,
  JobProgressEvent,
  UpgradePlanItem,
  UpgradePlanResult,
  WorkspaceSnapshot,
} from '../protocol.ts'

export type StreamCommandRunner = (
  cmd: string,
  args: readonly string[],
  onChunk: StreamChunkCallback,
  options?: ExecOptions
) => Promise<CommandResult>

const UPGRADE_ACTION_RE = /^\s*(ADD|UPDATE|MERGE|DELETE|KEEP|CONFLICT)\s+(\S+)(?:\s+\((.+)\))?\s*$/
const UPGRADE_CONFLICT_RE = /^\s*CONFLICT\s+(\S+)/
const INIT_CONFLICT_HEADER = 'as <file>.upgrade-new:'
const INIT_CONFLICT_ITEM_RE = /^\s+(\S.*)$/
const DIFF_START_RE = /^--- /m

type UnknownRecord = Record<string, unknown>
const isRecord = (v: unknown): v is UnknownRecord => typeof v === 'object' && v !== null && !Array.isArray(v)

function aidlcGuardError(workspace: WorkspaceSnapshot): string | null {
  if (!workspace.path) return 'No active workspace path.'
  if (!workspace.isLocal) return 'Express AI-DLC scripts require a local workspace.'
  if (!workspace.hasAidlc) return 'Active workspace does not have Express AI-DLC initialized.'
  return null
}

function failDone(jobId: string, kind: JobDoneEvent['kind'], output: string): JobDoneEvent {
  return { jobId, kind, ok: false, code: 1, output, conflicts: [], resultJson: null }
}

function readCurrentTemplateCommit(workspacePath: string): string | null {
  const recordPath = path.join(workspacePath, '.agents', 'template.json')
  if (!existsSync(recordPath)) return null
  try {
    const parsed = safeJsonParse<unknown>(readFileSync(recordPath, 'utf8'))
    if (parsed.ok && isRecord(parsed.value) && typeof parsed.value.commit === 'string' && parsed.value.commit) {
      return parsed.value.commit
    }
  } catch {
    return null
  }
  return null
}

export function buildInitArgs(
  input: InitInput,
  scriptPath: string
): { ok: true; args: string[] } | { ok: false; error: string } {
  const rawFolder = input.folder.trim()
  if ((input.mode === 'new' || input.mode === 'add') && !rawFolder) {
    return { ok: false, error: 'Target folder is required for new and add modes.' }
  }
  const folder = rawFolder || '.'
  const args: string[] = [scriptPath]
  if (input.mode === 'add') args.push('--add', folder)
  else if (input.mode === 'check') args.push('--check', folder)
  else if (input.mode === 'fix') args.push('--check', '--fix', folder)
  else args.push(folder)
  if (input.mode === 'new' && input.github) args.push('--github')
  if (input.source?.trim()) args.push('--from', input.source.trim())
  if (input.ref?.trim()) args.push('--ref', input.ref.trim())
  return { ok: true, args }
}

export function parseInitConflicts(stdout: string, targetRoot: string): string[] {
  const conflicts: string[] = []
  let collecting = false
  for (const line of stdout.split(/\r?\n/)) {
    if (!collecting) {
      if (line.includes(INIT_CONFLICT_HEADER)) collecting = true
      continue
    }
    const match = line.match(INIT_CONFLICT_ITEM_RE)
    if (!match) break
    conflicts.push(path.resolve(targetRoot, `${match[1].trim()}.upgrade-new`))
  }
  return conflicts
}

export function parseUpgradeConflicts(stdout: string, targetRoot: string): string[] {
  const conflicts: string[] = []
  for (const line of stdout.split(/\r?\n/)) {
    const match = line.match(UPGRADE_CONFLICT_RE)
    if (match) conflicts.push(path.resolve(targetRoot, `${match[1]}.upgrade-new`))
  }
  return conflicts
}

export async function runInitJob(
  workspace: WorkspaceSnapshot,
  input: InitInput,
  emit: (ev: JobProgressEvent) => void,
  onDone: (ev: JobDoneEvent) => void,
  jobId: string,
  streamRunner: StreamCommandRunner = spawnStreaming
): Promise<void> {
  if (!workspace.path || !workspace.isLocal) {
    onDone(failDone(jobId, 'init', 'Init requires a local workspace.'))
    return
  }
  const scriptPath = path.join(workspace.path, '.agents', 'scripts', 'init.py')
  if (!existsSync(scriptPath)) {
    onDone(failDone(jobId, 'init', `Missing init script: ${scriptPath}`))
    return
  }
  const built = buildInitArgs(input, scriptPath)
  if (!built.ok) {
    onDone(failDone(jobId, 'init', built.error))
    return
  }
  const res = await streamRunner(
    'python3',
    built.args,
    (stream, chunk) => emit({ jobId, kind: 'init', stream, chunk }),
    { cwd: workspace.path, timeoutMs: 300_000 }
  )
  const targetRoot = path.resolve(workspace.path, input.folder.trim() || '.')
  const conflicts = res.code === 9 ? parseInitConflicts(res.stdout, targetRoot) : []
  onDone({ jobId, kind: 'init', ok: res.ok, code: res.code, output: (res.stdout + res.stderr).trim(), conflicts, resultJson: null })
}

export async function runUpgradePlan(
  workspace: WorkspaceSnapshot,
  options?: { diff?: boolean; source?: string; ref?: string },
  runner: CommandRunner = execCommand
): Promise<UpgradePlanResult> {
  const guardError = aidlcGuardError(workspace)
  if (guardError || !workspace.path) {
    return { ok: false, currentCommit: null, items: [], diff: '', rawOutput: '', error: guardError ?? 'No active workspace path.' }
  }
  const currentCommit = readCurrentTemplateCommit(workspace.path)
  const args = ['.agents/scripts/upgrade.py']
  if (options?.diff) args.push('--diff')
  if (options?.source?.trim()) args.push('--from', options.source.trim())
  if (options?.ref?.trim()) args.push('--ref', options.ref.trim())
  const res = await runner('python3', args, { cwd: workspace.path, timeoutMs: 300_000 })
  const diffIndex = res.stdout.match(DIFF_START_RE)?.index ?? -1
  const diff = diffIndex >= 0 ? res.stdout.slice(diffIndex) : ''
  const planText = diffIndex >= 0 ? res.stdout.slice(0, diffIndex) : res.stdout
  const items: UpgradePlanItem[] = []
  for (const line of planText.split(/\r?\n/)) {
    const match = line.match(UPGRADE_ACTION_RE)
    if (match) items.push({ action: match[1], path: match[2], why: match[3]?.trim() ?? '' })
  }
  return {
    ok: res.ok,
    currentCommit,
    items,
    diff,
    rawOutput: (res.stdout + res.stderr).trim(),
    error: res.ok ? null : (res.stderr || res.stdout || 'Failed to run upgrade.py').trim(),
  }
}

export async function runUpgradeApplyJob(
  workspace: WorkspaceSnapshot,
  options: { source?: string; ref?: string } | undefined,
  emit: (ev: JobProgressEvent) => void,
  onDone: (ev: JobDoneEvent) => void,
  jobId: string,
  streamRunner: StreamCommandRunner = spawnStreaming
): Promise<void> {
  const guardError = aidlcGuardError(workspace)
  if (guardError || !workspace.path) {
    onDone(failDone(jobId, 'upgrade_apply', guardError ?? 'No active workspace path.'))
    return
  }
  const args = ['.agents/scripts/upgrade.py', '--apply']
  if (options?.source?.trim()) args.push('--from', options.source.trim())
  if (options?.ref?.trim()) args.push('--ref', options.ref.trim())
  const res = await streamRunner(
    'python3',
    args,
    (stream, chunk) => emit({ jobId, kind: 'upgrade_apply', stream, chunk }),
    { cwd: workspace.path, timeoutMs: 300_000 }
  )
  const conflicts = res.code === 9 ? parseUpgradeConflicts(res.stdout, workspace.path) : []
  onDone({
    jobId,
    kind: 'upgrade_apply',
    ok: res.ok && res.code === 0,
    code: res.code,
    output: (res.stdout + res.stderr).trim(),
    conflicts,
    resultJson: null,
  })
}

export async function runBisectJob(
  workspace: WorkspaceSnapshot,
  input: BisectInput,
  emit: (ev: JobProgressEvent) => void,
  onDone: (ev: JobDoneEvent) => void,
  jobId: string,
  streamRunner: StreamCommandRunner = spawnStreaming
): Promise<void> {
  const guardError = aidlcGuardError(workspace)
  if (guardError || !workspace.path) {
    onDone(failDone(jobId, 'bisect', guardError ?? 'No active workspace path.'))
    return
  }
  const cmd = input.cmd.trim()
  if (!cmd) {
    onDone(failDone(jobId, 'bisect', 'Bisect command is required.'))
    return
  }
  if (input.runs !== undefined && (!Number.isInteger(input.runs) || input.runs < 1 || input.runs > 10)) {
    onDone(failDone(jobId, 'bisect', 'Bisect runs must be an integer between 1 and 10.'))
    return
  }
  const args = ['.agents/scripts/find_bad_ticket.py', '--json', '--cmd', cmd]
  if (input.setup?.trim()) args.push('--setup', input.setup.trim())
  if (input.base?.trim()) args.push('--base', input.base.trim())
  if (input.runs !== undefined) args.push('--runs', String(input.runs))
  const res = await streamRunner(
    'python3',
    args,
    (stream, chunk) => emit({ jobId, kind: 'bisect', stream, chunk }),
    { cwd: workspace.path, timeoutMs: 600_000 }
  )
  const parsed = safeJsonParse<unknown>(res.stdout.trim())
  const resultJson = parsed.ok && isRecord(parsed.value) ? parsed.value : null
  onDone({ jobId, kind: 'bisect', ok: res.ok, code: res.code, output: (res.stdout + res.stderr).trim(), conflicts: [], resultJson })
}
