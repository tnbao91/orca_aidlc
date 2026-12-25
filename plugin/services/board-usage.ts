import { existsSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { loadInteractiveState } from './routing-inbox.ts'
import { execCommand, resolveGitCommonDir, safeJsonParse, type CommandRunner } from '../lib/exec.ts'
import type {
  BoardColumn,
  BoardData,
  BoardTicket,
  HealthItem,
  ModelLedgerFilter,
  ModelLedgerRow,
  ModelLedgerSummary,
  ProviderAccountUsage,
  ProviderCooldown,
  UsageSnapshot,
  UsageWindow,
  WorkspaceSnapshot,
} from '../protocol.ts'

const BOARD_COLUMN_MAP: ReadonlyArray<readonly [string, BoardColumn]> = [
  ['running', 'running'],
  ['needs_you', 'needs_you'],
  ['lead', 'waiting_lead'],
  ['pending', 'pending'],
  ['done', 'done'],
]
const AGENT_PROVIDER_MAP: Record<string, string> = {
  claude: 'anthropic',
  codex: 'openai',
  antigravity: 'google',
}
const COMMON_WINDOWS = ['session', 'weekly', 'monthly'] as const
const PROVIDER_RE = /^[a-z0-9_-]{1,32}$/i
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const HEALTH_LINE_RE = /^\s+(ok|warn|fail)\s+(.+)$/i
const DEFAULT_THRESHOLD_PERCENT = 90

type UnknownRecord = Record<string, unknown>

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asNonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

function asFiniteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function emptyCounts(): Record<BoardColumn, number> {
  return { running: 0, needs_you: 0, waiting_lead: 0, pending: 0, done: 0 }
}

function workspaceGuardError(workspace: WorkspaceSnapshot): string | null {
  if (!workspace.path) return 'No active workspace path.'
  if (!workspace.isLocal) return 'Orca AI-DLC scripts require a local workspace.'
  if (!workspace.hasAidlc) return 'Active workspace does not have Orca AI-DLC initialized.'
  return null
}

function existingPath(target: string, kind: 'file' | 'dir'): string | null {
  try {
    const stat = statSync(target)
    return (kind === 'file' ? stat.isFile() : stat.isDirectory()) ? target : null
  } catch {
    return null
  }
}

function parseHealthOutput(stdout: string): HealthItem[] {
  const items: HealthItem[] = []
  for (const line of stdout.split(/\r?\n/)) {
    const match = line.match(HEALTH_LINE_RE)
    if (!match) continue
    const kind = match[1].toLowerCase() as HealthItem['kind']
    const message = match[2].trim()
    const sep = message.search(/:\s+/)
    items.push(
      sep > 0
        ? { kind, label: message.slice(0, sep).trim(), detail: message.slice(sep + 1).trim() }
        : { kind, label: message, detail: '' }
    )
  }
  return items
}

function mapBoardTicket(item: UnknownRecord, column: BoardColumn, workspacePath: string): BoardTicket {
  const id = String(item.id ?? '')
  const session = asNonEmptyString(item.session)
  const agentsDir = path.resolve(workspacePath, '.agents')
  return {
    id,
    title: String(item.title ?? ''),
    column,
    status: String(item.board_status ?? ''),
    role: asNonEmptyString(item.role),
    agent: asNonEmptyString(item.agent),
    provider: asNonEmptyString(item.last_provider),
    failures: typeof item.failures === 'number' ? item.failures : 0,
    dependsOn: Array.isArray(item.depends_on) ? item.depends_on.map(String) : [],
    blockedReason: column === 'needs_you' ? asNonEmptyString(item.note) : null,
    proposalsCount: typeof item.proposals_count === 'number' ? item.proposals_count : 0,
    handoffPath: session ? existingPath(path.join(agentsDir, `handoff_${session}_${id}.md`), 'file') : null,
    reviewPath: session ? existingPath(path.join(agentsDir, `review_${session}_${id}.md`), 'file') : null,
    evidenceDir: session ? existingPath(path.join(agentsDir, `evidence_${session}_${id}`), 'dir') : null,
    updatedAt: asNonEmptyString(item.updated_at),
  }
}

export async function loadBoard(
  workspace: WorkspaceSnapshot,
  runner: CommandRunner = execCommand
): Promise<BoardData> {
  const guardError = workspaceGuardError(workspace)
  if (guardError || !workspace.path) {
    return { workspace, generatedAt: new Date().toISOString(), counts: emptyCounts(), tickets: [], health: [], error: guardError ?? 'No active workspace path.' }
  }
  const cwd = workspace.path
  const [boardRes, healthRes, interactive] = await Promise.all([
    runner('python3', ['.agents/scripts/board.py', '--json'], { cwd }),
    runner('python3', ['.agents/scripts/init.py', '--check'], { cwd }),
    loadInteractiveState(workspace, runner),
  ])
  const health = parseHealthOutput(healthRes.stdout)
  const counts = emptyCounts()
  const tickets: BoardTicket[] = []
  if (!boardRes.ok) {
    return { workspace, generatedAt: new Date().toISOString(), counts, tickets, health, error: (boardRes.stderr || boardRes.stdout || 'Failed to run board.py').trim() }
  }
  const parsed = safeJsonParse<unknown>(boardRes.stdout)
  if (!parsed.ok || !isRecord(parsed.value)) {
    const error = parsed.ok ? 'Invalid board.py JSON output.' : `Invalid board.py JSON: ${parsed.error}`
    return { workspace, generatedAt: new Date().toISOString(), counts, tickets, health, error }
  }
  const data = parsed.value
  const generatedAt = asNonEmptyString(data.generated) ?? new Date().toISOString()
  const boardError = asNonEmptyString(typeof data.board_error === 'string' ? data.board_error.trim() : '')
  const rawColumns = isRecord(data.columns) ? data.columns : {}
  const rowsById = new Map<string, { ticket: BoardTicket; session: string | null }[]>()
  for (const [sourceKey, targetColumn] of BOARD_COLUMN_MAP) {
    const rawList = rawColumns[sourceKey]
    if (!Array.isArray(rawList)) continue
    for (const rawItem of rawList) {
      if (!isRecord(rawItem)) continue
      const ticket = mapBoardTicket(rawItem, targetColumn, cwd)
      if (!interactive.state) {
        tickets.push(ticket)
        continue
      }
      const rows = rowsById.get(ticket.id) ?? []
      rows.push({ ticket, session: asNonEmptyString(rawItem.session) })
      rowsById.set(ticket.id, rows)
    }
  }
  if (interactive.state) {
    for (const rows of rowsById.values()) {
      const { ticket } = rows.find((row) => row.ticket.status) ?? rows[0]
      const boardDone = ticket.status.toUpperCase() === 'DONE' || ticket.column === 'done'
      const matches = interactive.state.checkpoints.filter((c) => c.ticket === ticket.id && !(boardDone && c.phase === 'done'))
      if (matches.length === 0) {
        tickets.push(...rows.map((row) => row.ticket))
        continue
      }
      const checkpoint = matches[0]
      if (matches.length > 1 || rows.some((row) => row.session !== null && row.session !== checkpoint.session)) {
        tickets.push({
          ...ticket,
          column: 'waiting_lead',
          status: 'conflicting sessions',
          blockedReason: 'Conflicting scheduler sessions. Inspect the checkpoints.',
          role: null,
          agent: null,
          provider: null,
          failures: 0,
          proposalsCount: 0,
          handoffPath: null,
          reviewPath: null,
          evidenceDir: null,
          updatedAt: null,
        })
        continue
      }
      if (checkpoint.phase === 'done') {
        ticket.column = 'done'
      } else if (checkpoint.phase === 'approved_gate') {
        ticket.column = 'needs_you'
      } else if (['stopped', 'tamper', 'integration_failed', 'cleanup_failed'].includes(checkpoint.phase)) {
        const key = `${checkpoint.session}_${checkpoint.ticket}`
        const hasVisual = interactive.state.itemIds.includes(`visual:${key}`)
        const hasProposal = interactive.state.items?.some((item) => item.itemId.startsWith('proposal:') && item.ticket === key)
        const blocked = ticket.status.toUpperCase() === 'BLOCKED' || /\bblocked\b/i.test(checkpoint.reason ?? '')
        ticket.column = blocked || hasVisual || hasProposal ? 'needs_you' : 'waiting_lead'
      } else {
        ticket.column = 'running'
      }
      ticket.status = checkpoint.phase
      ticket.role = checkpoint.role ?? ticket.role
      ticket.blockedReason = ticket.column === 'needs_you' || ticket.column === 'waiting_lead' ? checkpoint.reason ?? ticket.blockedReason : null
      tickets.push(ticket)
    }
  }
  for (const ticket of tickets) counts[ticket.column] += 1
  return { workspace, generatedAt, counts, tickets, health, error: [boardError, interactive.error].filter(Boolean).join('; ') || null }
}

function buildUsageWindow(label: string, raw: unknown, thresholdPercent: number, nowMs: number): UsageWindow | null {
  if (!isRecord(raw)) return null
  const used = asFiniteNumber(raw.usedPercent)
  if (used === null) return null
  const rawReset = asFiniteNumber(raw.resetsAt)
  if (rawReset !== null && rawReset <= nowMs) {
    return { label, percent: 0, resetsAt: null, nearLimit: 0 >= thresholdPercent }
  }
  return {
    label,
    percent: used,
    resetsAt: rawReset !== null ? new Date(rawReset).toISOString() : null,
    nearLimit: used >= thresholdPercent,
  }
}

function bucketLabel(bucket: UnknownRecord): string {
  const group = asNonEmptyString(bucket.group)
  const name = asNonEmptyString(bucket.name) ?? asNonEmptyString(bucket.id)
  if (group && name) return `${group} / ${name}`
  return group ?? name ?? 'bucket'
}

const RATE_LIMIT_TO_INSTALLED_AGENT: Record<string, string> = {
  claude: 'claude',
  codex: 'codex',
  antigravity: 'antigravity',
  opencodeGo: 'opencode',
  opencode: 'opencode',
  gemini: 'gemini',
  kimi: 'kimi',
  minimax: 'minimax',
  grok: 'grok',
  zcode: 'zcode',
  muse: 'muse',
  deepseek: 'deepseek',
  mistralVibe: 'mistral',
  copilot: 'copilot',
}

function parseInstalledAgentIds(stdout: string): Set<string> | null {
  const parsed = safeJsonParse<unknown>(stdout)
  if (!parsed.ok || !isRecord(parsed.value)) return null
  const raw = parsed.value.result
  const list = isRecord(raw) && Array.isArray(raw.agents) ? raw.agents : Array.isArray(raw) ? raw : null
  if (!list) return null
  const ids = new Set<string>()
  for (const item of list) {
    if (isRecord(item)) {
      const id = asNonEmptyString(item.id)
      if (id) ids.add(id.toLowerCase())
    }
  }
  return ids
}

export function parseOrcaAccountUsage(
  stdout: string,
  thresholdPercent: number,
  nowMs: number = Date.now(),
  installedAgentIds?: ReadonlySet<string> | null
): ProviderAccountUsage[] {
  const parsed = safeJsonParse<unknown>(stdout)
  if (!parsed.ok || !isRecord(parsed.value) || !isRecord(parsed.value.result)) return []
  const result = parsed.value.result
  const rateLimits = isRecord(result.rateLimits) ? result.rateLimits : {}
  const agentKeys = new Set<string>(Object.keys(rateLimits))
  for (const [key, val] of Object.entries(result)) {
    if (key !== 'rateLimits' && isRecord(val)) agentKeys.add(key)
  }
  const accounts: ProviderAccountUsage[] = []
  for (const agent of agentKeys) {
    const limitEntry = isRecord(rateLimits[agent]) ? rateLimits[agent] : null
    const accountEntry = isRecord(result[agent]) ? result[agent] : null
    const limitError = asNonEmptyString(limitEntry?.error)?.trim() ?? null
    const sysDefault = isRecord(accountEntry?.systemDefault) ? accountEntry.systemDefault : null
    const managedAccounts = Array.isArray(accountEntry?.accounts) ? accountEntry.accounts : []
    const notSignedInByError = limitError !== null && limitError.toLowerCase().includes('not signed in')
    const notSignedInByDefault = sysDefault?.hasAuth === false && managedAccounts.length === 0
    const windows: UsageWindow[] = []
    if (limitEntry) {
      const seen = new Set<string>(['buckets'])
      for (const name of COMMON_WINDOWS) {
        seen.add(name)
        const win = buildUsageWindow(name, limitEntry[name], thresholdPercent, nowMs)
        if (win) windows.push(win)
      }
      for (const [key, val] of Object.entries(limitEntry)) {
        if (seen.has(key)) continue
        const win = buildUsageWindow(key, val, thresholdPercent, nowMs)
        if (win) windows.push(win)
      }
      if (Array.isArray(limitEntry.buckets)) {
        for (const bucket of limitEntry.buckets) {
          if (!isRecord(bucket)) continue
          const win = buildUsageWindow(bucketLabel(bucket), bucket, thresholdPercent, nowMs)
          if (win) windows.push(win)
        }
      }
    }
    const maxPercent = windows.length > 0 ? Math.max(...windows.map((w) => w.percent)) : null
    const error = limitError ?? (notSignedInByDefault ? `${agent}: not signed in` : null)
    const mappedAgent = (RATE_LIMIT_TO_INSTALLED_AGENT[agent] ?? agent).toLowerCase()
    const installed = installedAgentIds ? installedAgentIds.has(mappedAgent) : true
    accounts.push({
      provider: AGENT_PROVIDER_MAP[agent] ?? agent,
      agent,
      maxPercent,
      windows,
      signedIn: !notSignedInByError && !notSignedInByDefault,
      installed,
      error,
    })
  }
  return accounts
}

function readQuotaThreshold(workspace: WorkspaceSnapshot): number {
  if (!workspace.path || !workspace.isLocal) return DEFAULT_THRESHOLD_PERCENT
  const routingPath = path.resolve(workspace.path, '.agents', 'routing.json')
  if (!existsSync(routingPath)) return DEFAULT_THRESHOLD_PERCENT
  try {
    const parsed = safeJsonParse<unknown>(readFileSync(routingPath, 'utf8'))
    if (parsed.ok && isRecord(parsed.value)) {
      const threshold = asFiniteNumber(parsed.value.quota_threshold_percent)
      if (threshold !== null) return threshold
    }
  } catch {
    return DEFAULT_THRESHOLD_PERCENT
  }
  return DEFAULT_THRESHOLD_PERCENT
}

function readCooldowns(gitCommonDir: string): ProviderCooldown[] {
  const usagePath = path.join(gitCommonDir, 'aidlc-state', 'usage.json')
  if (!existsSync(usagePath)) return []
  try {
    const parsed = safeJsonParse<unknown>(readFileSync(usagePath, 'utf8'))
    if (!parsed.ok || !isRecord(parsed.value) || !isRecord(parsed.value.providers)) return []
    const cooldowns: ProviderCooldown[] = []
    for (const [provider, rawEntry] of Object.entries(parsed.value.providers)) {
      if (!isRecord(rawEntry)) continue
      cooldowns.push({
        provider,
        dispatches: asFiniteNumber(rawEntry.dispatches) ?? asFiniteNumber(rawEntry.count) ?? 0,
        lastUsed: asNonEmptyString(rawEntry.last_used),
        quotaUntil: asNonEmptyString(rawEntry.quota_until),
        authUntil: asNonEmptyString(rawEntry.auth_until),
        authError: asNonEmptyString(rawEntry.auth_error),
      })
    }
    return cooldowns
  } catch {
    return []
  }
}

export async function loadUsage(
  workspace: WorkspaceSnapshot,
  runner: CommandRunner = execCommand,
  nowMs: () => number = Date.now
): Promise<UsageSnapshot> {
  const thresholdPercent = readQuotaThreshold(workspace)
  const localCwd = workspace.path && workspace.isLocal ? workspace.path : undefined
  const [accountRes, installedRes, commonDir] = await Promise.all([
    runner('orca', ['account', 'list', '--json'], localCwd ? { cwd: localCwd } : undefined),
    runner('orca', ['agent', 'installed', '--json'], localCwd ? { cwd: localCwd } : undefined),
    localCwd ? resolveGitCommonDir(localCwd, runner) : Promise.resolve(null),
  ])
  const installedIds = installedRes.ok ? parseInstalledAgentIds(installedRes.stdout) : null
  const now = nowMs()
  return {
    thresholdPercent,
    accounts: accountRes.ok ? parseOrcaAccountUsage(accountRes.stdout, thresholdPercent, now, installedIds) : [],
    cooldowns: commonDir ? readCooldowns(commonDir) : [],
    updatedAt: new Date(now).toISOString(),
    error: accountRes.ok ? null : (accountRes.stderr || accountRes.stdout || 'Failed to read Orca account usage.').trim(),
  }
}

export async function clearProviderCooldown(
  workspace: WorkspaceSnapshot,
  provider: string,
  runner: CommandRunner = execCommand
): Promise<{ ok: boolean; output: string }> {
  const guardError = workspaceGuardError(workspace)
  if (guardError || !workspace.path) return { ok: false, output: guardError ?? 'No active workspace path.' }
  if (!PROVIDER_RE.test(provider)) return { ok: false, output: `Invalid provider name: ${provider}` }
  const res = await runner('python3', ['.agents/scripts/dispatch.py', '--clear-cooldown', provider], { cwd: workspace.path })
  const text = (res.stdout + res.stderr).trim()
  return { ok: res.ok, output: text || (res.ok ? `Cleared cooldown for ${provider}.` : `Failed to clear cooldown for ${provider}.`) }
}

export async function loadModelLedger(
  workspace: WorkspaceSnapshot,
  filter?: ModelLedgerFilter,
  runner: CommandRunner = execCommand
): Promise<ModelLedgerSummary> {
  const guardError = workspaceGuardError(workspace)
  if (guardError || !workspace.path) return { rows: [], totalRuns: 0, error: guardError ?? 'No active workspace path.' }
  if (filter?.since !== undefined && filter.since !== '' && !DATE_RE.test(filter.since)) {
    return { rows: [], totalRuns: 0, error: 'Invalid date filter (expected YYYY-MM-DD)' }
  }
  const args = ['.agents/scripts/model_ledger.py', '--json']
  if (filter?.role) args.push('--role', filter.role)
  if (filter?.since) args.push('--since', filter.since)
  const res = await runner('python3', args, { cwd: workspace.path })
  if (!res.ok) return { rows: [], totalRuns: 0, error: (res.stderr || res.stdout || 'Failed to run model_ledger.py').trim() }
  const parsed = safeJsonParse<unknown>(res.stdout)
  if (!parsed.ok || !Array.isArray(parsed.value)) {
    return { rows: [], totalRuns: 0, error: parsed.ok ? 'Invalid model_ledger.py JSON output.' : `Invalid model_ledger.py JSON: ${parsed.error}` }
  }
  const rows: ModelLedgerRow[] = []
  let totalRuns = 0
  for (const rawRow of parsed.value) {
    if (!isRecord(rawRow)) continue
    const impl = isRecord(rawRow.implement) ? rawRow.implement : {}
    const audit = isRecord(rawRow.audit) ? rawRow.audit : {}
    const review = isRecord(rawRow.review) ? rawRow.review : {}
    const problems: Record<string, number> = {}
    if (isRecord(rawRow.problems)) {
      for (const [key, val] of Object.entries(rawRow.problems)) {
        const count = asFiniteNumber(val)
        if (count !== null) problems[key] = count
      }
    }
    const runs = asFiniteNumber(rawRow.runs) ?? 0
    totalRuns += runs
    rows.push({
      model: String(rawRow.model ?? ''),
      agent: String(rawRow.agent ?? ''),
      provider: String(rawRow.provider ?? ''),
      runs,
      implRuns: asFiniteNumber(impl.runs) ?? ((asFiniteNumber(impl.passed) ?? 0) + (asFiniteNumber(impl.failed) ?? 0)),
      implPassed: asFiniteNumber(impl.passed) ?? 0,
      implFailed: asFiniteNumber(impl.failed) ?? 0,
      auditRuns: asFiniteNumber(audit.runs) ?? ((asFiniteNumber(audit.passed) ?? 0) + (asFiniteNumber(audit.failed) ?? 0)),
      auditPassed: asFiniteNumber(audit.passed) ?? 0,
      auditFailed: asFiniteNumber(audit.failed) ?? 0,
      reviewRuns: asFiniteNumber(review.runs) ?? ((asFiniteNumber(review.ok) ?? 0) + (asFiniteNumber(review.needs_work) ?? 0)),
      reviewOk: asFiniteNumber(review.ok) ?? 0,
      reviewNeedsWork: asFiniteNumber(review.needs_work) ?? 0,
      medianSeconds: asFiniteNumber(rawRow.median_s),
      problems,
    })
  }
  return { rows, totalRuns, error: null }
}
