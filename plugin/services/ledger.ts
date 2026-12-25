import { createReadStream } from 'node:fs'
import { lstat, readdir, realpath } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import readline from 'node:readline'
import { execCommand, safeJsonParse, type CommandRunner } from '../lib/exec.ts'
import type {
  LedgerMetrics, LedgerRun, LedgerUsage, ModelLedgerFilter,
  ModelLedgerRow, ModelLedgerSummary, WorkspaceSnapshot,
} from '../protocol.ts'

export type ModelLedgerOptions = {
  codexSessionsDir?: string
  maxDays?: number
  maxFilesPerDay?: number
  maxFileBytes?: number
  maxTotalBytes?: number
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const ISO_TS_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?$/
const DISPATCH_RE = /^ctx_[A-Za-z0-9_-]+$/
const ROLLOUT_FILE_RE = /^rollout-(\d{4}-\d{2}-\d{2})T\d{2}-\d{2}-\d{2}-.+\.jsonl$/
const SEG2_RE = /^\d{2}$/
const SEG4_RE = /^\d{4}$/
const LOAD_ERROR = 'Could not load Model Ledger. Refresh and retry.'
const MAX_DAYS = 14
const MAX_FILES_PER_DAY = 150
const MAX_FILE_BYTES = 32 * 1024 * 1024
const MAX_TOTAL_BYTES = 192 * 1024 * 1024
const TIME_TOLERANCE_MS = 10_000
const IMPL_VERDICTS = new Set(['passed', 'gate_failed', 'verify_failed'])
const VALID_ROLES = new Set<LedgerRun['role']>(['review', 'implement', 'audit'])

type UnknownRecord = Record<string, unknown>
type ParsedRow = { run: LedgerRun; startedMs: number; endedMs: number | null; implementer: string | null; inputIndex: number }
type CodexCandidate = { run: LedgerRun; startedMs: number; endedMs: number }
type SessionUsage = { source: 'codex'; input: number; output: number; cached: number | null; total: number }
type CodexSession = { metaMs: number; model: string | null; dispatch: string; ticket: string; usage: SessionUsage | null }

const isRecord = (v: unknown): v is UnknownRecord => typeof v === 'object' && v !== null && !Array.isArray(v)
const asNonEmpty = (v: unknown): string | null => (typeof v === 'string' && v.trim().length > 0 ? v : null)
const asFinite = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)
const asNonNeg = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null)
const asNonNegInt = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : null)
const cap = (value: number | undefined, max: number) => Math.min(asNonNegInt(value) ?? max, max)
const pad2 = (n: number): string => String(n).padStart(2, '0')
const modelKey = (agent: string, orcaAgent: string, model: string): string => `${agent} (${orcaAgent || '?'}/${model || '?'})`

function parseIsoMs(value: unknown): number | null {
  if (typeof value !== 'string') return null
  const m = value.match(ISO_TS_RE)
  if (!m) return null
  const [y, mo, d, h, mi, s] = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6])]
  if (mo < 1 || mo > 12 || h > 23 || mi > 59 || s > 59) return null
  if (d < 1 || d > new Date(Date.UTC(y, mo, 0)).getUTCDate()) return null
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : null
}

function compareTime(aMs: number, a: string, bMs: number, b: string): number {
  if (aMs !== bMs) return aMs - bMs
  const left = a.match(/\.\d{3}(\d+)/)?.[1] ?? ''
  const right = b.match(/\.\d{3}(\d+)/)?.[1] ?? ''
  const x = left.padEnd(right.length, '0'), y = right.padEnd(left.length, '0')
  return x < y ? -1 : x > y ? 1 : 0
}

function isValidDate(value: string): boolean {
  if (!DATE_RE.test(value)) return false
  const [y, mo, d] = value.split('-').map(Number)
  return mo >= 1 && mo <= 12 && d >= 1 && d <= new Date(Date.UTC(y, mo, 0)).getUTCDate()
}

function isVerdict(role: LedgerRun['role'], outcome: string): boolean {
  if (role === 'implement') return IMPL_VERDICTS.has(outcome)
  if (role === 'audit') return outcome === 'audit_passed' || outcome === 'audit_failed'
  return outcome === 'spec_ok' || outcome === 'spec_needs_work'
}

function workspaceGuardError(ws: WorkspaceSnapshot): string | null {
  if (!ws.path) return 'No active workspace path.'
  if (!ws.isLocal) return 'Orca AI-DLC scripts require a local workspace.'
  if (!ws.hasAidlc) return 'Active workspace does not have Orca AI-DLC initialized.'
  return null
}

function parseLedgerUsage(raw: unknown): LedgerUsage | null {
  if (!isRecord(raw)) return null
  const input = asNonNeg(raw.input_tokens)
  const cached = asNonNeg(raw.cache_read_tokens)
  const output = asNonNeg(raw.output_tokens)
  const total = asNonNeg(raw.total_tokens)
  const costUsd = asNonNeg(raw.cost_usd)
  if (input === null && cached === null && output === null && total === null && costUsd === null) return null
  return { source: 'ledger', input, cached, output, total, costUsd }
}

function parseNdjsonRows(stdout: string): { ok: true; rows: ParsedRow[] } | { ok: false } {
  const rows: ParsedRow[] = []
  let inputIndex = 0
  for (const line of stdout.split(/\r?\n/)) {
    if (line.trim() === '') continue
    const parsed = safeJsonParse<unknown>(line)
    if (!parsed.ok || !isRecord(parsed.value)) return { ok: false }
    const raw = parsed.value
    const runId = asNonEmpty(raw.run)
    const ticket = asNonEmpty(raw.ticket)
    const agent = asNonEmpty(raw.agent)
    const model = asNonEmpty(raw.model)
    const outcome = asNonEmpty(raw.outcome)
    const role = typeof raw.role === 'string' && VALID_ROLES.has(raw.role as LedgerRun['role']) ? (raw.role as LedgerRun['role']) : null
    const startedMs = parseIsoMs(raw.started)
    if (!runId || !ticket || !agent || !model || !outcome || !role || startedMs === null || typeof raw.started !== 'string') continue
    const rawEndedMs = parseIsoMs(raw.ended)
    const endedMs = rawEndedMs !== null && typeof raw.ended === 'string' && compareTime(rawEndedMs, raw.ended, startedMs, raw.started) >= 0 ? rawEndedMs : null
    const attemptRaw = asNonNegInt(raw.attempt)
    rows.push({
      run: {
        run: runId, ticket, agent, orcaAgent: asNonEmpty(raw.orca_agent) ?? '?', model,
        provider: typeof raw.provider === 'string' ? raw.provider : '', role,
        effort: typeof raw.effort === 'string' ? raw.effort : '', started: raw.started,
        ended: endedMs !== null && typeof raw.ended === 'string' ? raw.ended : null,
        firstAttempt: false, outcome, seconds: asNonNeg(raw.duration_s),
        attempt: attemptRaw !== null && attemptRaw >= 1 ? attemptRaw : 1,
        failures: asNonNegInt(raw.failures) ?? 0, dispatch: typeof raw.dispatch === 'string' && DISPATCH_RE.test(raw.dispatch) ? raw.dispatch : null,
        auditOutcome: null, usage: parseLedgerUsage(raw.usage),
      },
      startedMs, endedMs, implementer: asNonEmpty(raw.implementer), inputIndex: inputIndex++,
    })
  }
  return { ok: true, rows }
}

function associateHistory(rows: ParsedRow[]): ParsedRow[] {
  const ordered = [...rows].sort((a, b) => compareTime(a.startedMs, a.run.started, b.startedMs, b.run.started) || a.inputIndex - b.inputIndex)
  const first = new Set<string>()
  const active = new Map<string, { run: LedgerRun; verdicts: Set<string> }>()
  for (const { run, implementer } of ordered) {
    if (run.role === 'implement') {
      run.firstAttempt = IMPL_VERDICTS.has(run.outcome) && !first.has(run.ticket)
      if (run.firstAttempt) first.add(run.ticket)
      if (run.outcome === 'passed') active.set(run.ticket, { run, verdicts: new Set() })
      else active.delete(run.ticket)
    } else if (run.role === 'audit' && isVerdict(run.role, run.outcome)) {
      const impl = active.get(run.ticket)
      if (!impl || impl.run.agent !== implementer) continue
      impl.verdicts.add(run.outcome)
      impl.run.auditOutcome = impl.verdicts.size === 1 ? run.outcome : null
    }
  }
  return ordered
}

function eligibleDatesForMs(ms: number): string[] {
  const dt = new Date(ms)
  const local = `${dt.getFullYear()}-${pad2(dt.getMonth() + 1)}-${pad2(dt.getDate())}`
  const utc = `${dt.getUTCFullYear()}-${pad2(dt.getUTCMonth() + 1)}-${pad2(dt.getUTCDate())}`
  return local === utc ? [local] : [local, utc]
}

async function resolveSafeChild(
  parentPath: string, segment: string, canonicalRoot: string, kind: 'dir' | 'file'
): Promise<{ path: string; size: number; mtimeMs: number } | null> {
  if (!segment || segment.includes('/') || segment.includes('\\') || segment.includes('\0') || segment === '.' || segment === '..') return null
  const childPath = path.join(parentPath, segment)
  try {
    const stat = await lstat(childPath)
    if (stat.isSymbolicLink() || (kind === 'dir' ? !stat.isDirectory() : !stat.isFile())) return null
    const real = await realpath(childPath)
    return real.startsWith(canonicalRoot + path.sep) ? { path: real, size: stat.size, mtimeMs: stat.mtimeMs } : null
  } catch {
    return null
  }
}

async function parseCodexSessionFile(filePath: string, size: number): Promise<CodexSession | null> {
  if (!size) return null
  const stream = createReadStream(filePath, { encoding: 'utf8', end: size - 1 })
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity })
  let invalid = false
  let metaMs: number | null = null
  let seenAssistant = false
  const userTexts: string[] = []
  let taskStarted = 0
  let taskComplete = 0
  let sessionModel: string | null = null
  const byResponse = new Map<string, { input: number; cached: number | null; output: number }>()
  let lastThreadTotal: number | null = null
  try {
    for await (const line of rl) {
      if (line.trim() === '') continue
      const parsed = safeJsonParse<unknown>(line)
      if (!parsed.ok || !isRecord(parsed.value)) { invalid = true; break }
      const obj = parsed.value
      const payload = isRecord(obj.payload) ? obj.payload : null
      if (!payload) { invalid = true; break }
      if (obj.type === 'session_meta') {
        const ts = parseIsoMs(payload.timestamp)
        if (ts === null || (metaMs !== null && metaMs !== ts)) { invalid = true; break }
        metaMs = ts
      } else if (obj.type === 'event_msg') {
        if (payload.type === 'task_started') taskStarted += 1
        else if (payload.type === 'task_complete') taskComplete += 1
      } else if (obj.type === 'response_item' && payload.type === 'message') {
        if (payload.role === 'assistant') seenAssistant = true
        else if (payload.role === 'user') {
          if (seenAssistant) { invalid = true; break }
          if (typeof payload.content === 'string') userTexts.push(payload.content)
          else if (Array.isArray(payload.content)) {
            for (const item of payload.content) {
              if (isRecord(item) && typeof item.text === 'string') userTexts.push(item.text)
            }
          }
        }
      } else if (obj.type === 'token_usage_record') {
        const responseId = asNonEmpty(payload.response_id)
        const recordModel = asNonEmpty(payload.model)
        const usageObj = isRecord(payload.usage) ? payload.usage : null
        const threadObj = isRecord(payload.thread_token_usage) ? payload.thread_token_usage : null
        if (!responseId || !recordModel || !usageObj || !threadObj) { invalid = true; break }
        if (sessionModel === null) sessionModel = recordModel
        else if (sessionModel !== recordModel) { invalid = true; break }
        const input = asNonNegInt(usageObj.input_tokens)
        const output = asNonNegInt(usageObj.output_tokens)
        const cachedRaw = usageObj.cached_input_tokens
        const cached = cachedRaw === undefined || cachedRaw === null ? null : asNonNegInt(cachedRaw)
        const threadTotal = asNonNegInt(threadObj.total_tokens)
        if (input === null || output === null || threadTotal === null ||
            (cachedRaw !== undefined && cachedRaw !== null && cached === null) ||
            (cached !== null && cached > input)) { invalid = true; break }
        if (usageObj.total_tokens !== undefined && usageObj.total_tokens !== null &&
            asNonNegInt(usageObj.total_tokens) !== input + output) { invalid = true; break }
        const existing = byResponse.get(responseId)
        if (existing) {
          if (existing.input !== input || existing.output !== output || existing.cached !== cached) { invalid = true; break }
        } else {
          byResponse.set(responseId, { input, cached, output })
        }
        lastThreadTotal = threadTotal
      }
    }
  } catch {
    invalid = true
  } finally {
    rl.close()
    stream.destroy()
  }
  if (metaMs === null) return null
  const text = userTexts.join('\n')
  const dispatches = new Set(text.match(/(?<![\w-])ctx_[\w-]+/g))
  const tickets = new Set([...text.matchAll(/(?<![\w-])(?:handoff_)?(s_[A-Za-z0-9]+_[\w-]+)/g)].map(m => m[1]))
  if (dispatches.size !== 1 || tickets.size !== 1) return null
  const identity = { metaMs, model: sessionModel, dispatch: [...dispatches][0], ticket: [...tickets][0] }
  if (invalid || taskStarted !== 1 || taskComplete !== 1 || !sessionModel || stream.bytesRead !== size ||
      (await lstat(filePath).catch(() => null))?.size !== size) return { ...identity, usage: null }
  let inputSum = 0, outputSum = 0, cachedSum = 0, allHaveCached = true
  for (const item of byResponse.values()) {
    inputSum += item.input
    outputSum += item.output
    if (item.cached === null) allHaveCached = false
    else cachedSum += item.cached
  }
  const totalSum = inputSum + outputSum
  const usage: SessionUsage | null = totalSum !== lastThreadTotal ? null :
    { source: 'codex', input: inputSum, cached: allHaveCached ? cachedSum : null, output: outputSum, total: totalSum }
  return { ...identity, usage }
}

async function enrichCodexUsage(entries: ParsedRow[], options?: ModelLedgerOptions): Promise<void> {
  const byDate = new Map<string, CodexCandidate[]>()
  for (const { run, startedMs, endedMs } of entries) {
    if (run.role !== 'implement' || run.orcaAgent !== 'codex' || run.outcome === 'running' || endedMs === null ||
        run.usage?.total != null || !run.dispatch) continue
    const candidate = { run, startedMs, endedMs }
    for (const date of eligibleDatesForMs(startedMs)) {
      const list = byDate.get(date)
      if (list) list.push(candidate)
      else byDate.set(date, [candidate])
    }
  }
  if (!byDate.size) return
  const sessionsDir = options?.codexSessionsDir ?? path.join(os.homedir(), '.codex', 'sessions')
  let canonicalRoot: string
  try {
    if (!options?.codexSessionsDir) {
      const codexStat = await lstat(path.dirname(sessionsDir))
      if (codexStat.isSymbolicLink() || !codexStat.isDirectory()) return
    }
    const rootStat = await lstat(sessionsDir)
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return
    canonicalRoot = await realpath(sessionsDir)
  } catch {
    return
  }

  const maxDays = cap(options?.maxDays, MAX_DAYS)
  const maxFilesPerDay = cap(options?.maxFilesPerDay, MAX_FILES_PER_DAY)
  const maxFileBytes = cap(options?.maxFileBytes, MAX_FILE_BYTES)
  const maxTotalBytes = cap(options?.maxTotalBytes, MAX_TOTAL_BYTES)
  const eligibleDates = [...byDate.keys()].sort((a, b) => (a < b ? 1 : a > b ? -1 : 0)).slice(0, maxDays)
  const matches = new Map<CodexCandidate, SessionUsage | null>()
  let totalBytes = 0

  for (const date of eligibleDates) {
    if (totalBytes >= maxTotalBytes) break
    const [year, month, day] = date.split('-')
    if (!SEG4_RE.test(year) || !SEG2_RE.test(month) || !SEG2_RE.test(day)) continue
    const yDir = await resolveSafeChild(canonicalRoot, year, canonicalRoot, 'dir')
    const mDir = yDir ? await resolveSafeChild(yDir.path, month, canonicalRoot, 'dir') : null
    const dDir = mDir ? await resolveSafeChild(mDir.path, day, canonicalRoot, 'dir') : null
    if (!dDir) continue
    let dirents
    try { dirents = await readdir(dDir.path, { withFileTypes: true }) } catch { continue }
    const dayFiles: Array<{ name: string; path: string; size: number; mtimeMs: number }> = []
    for (const d of dirents) {
      if (d.isSymbolicLink() || !d.isFile()) continue
      const match = d.name.match(ROLLOUT_FILE_RE)
      if (!match || match[1] !== date) continue
      const resolved = await resolveSafeChild(dDir.path, d.name, canonicalRoot, 'file')
      if (resolved) dayFiles.push({ name: d.name, ...resolved })
    }
    dayFiles.sort((a, b) => b.mtimeMs - a.mtimeMs || (a.name < b.name ? 1 : a.name > b.name ? -1 : 0))
    const dayCandidates = byDate.get(date) ?? []
    for (const file of dayFiles.slice(0, maxFilesPerDay)) {
      if (file.size > maxFileBytes) continue
      if (totalBytes + file.size > maxTotalBytes) { totalBytes = maxTotalBytes; break }
      totalBytes += file.size
      const session = await parseCodexSessionFile(file.path, file.size)
      if (!session) continue
      const hits = dayCandidates.filter(c =>
        session.metaMs >= c.startedMs - TIME_TOLERANCE_MS && session.metaMs <= c.endedMs + TIME_TOLERANCE_MS &&
        (session.model === null || session.model === c.run.model) &&
        session.dispatch === c.run.dispatch && session.ticket === c.run.ticket
      )
      for (const hit of hits) matches.set(hit, hits.length === 1 && !matches.has(hit) ? session.usage : null)
    }
  }
  for (const [{ run }, usage] of matches) {
    const known = run.usage
    if (!usage || (known?.input != null && known.input !== usage.input) ||
        (known?.output != null && known.output !== usage.output) ||
        (known?.cached != null && (known.cached > usage.input || (usage.cached !== null && known.cached !== usage.cached)))) continue
    run.usage = { ...usage, cached: known?.cached ?? usage.cached, costUsd: known?.costUsd ?? null }
  }
}

function medianMidpoint(values: number[]): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

function nearestRankP90(values: number[]): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length * 9 + 9) / 10) - 1))]
}

export function summarizeLedger(history: LedgerRun[]): ModelLedgerSummary {
  type Bucket = {
    model: string; agent: string; provider: string; runs: number
    implRuns: number; implPassed: number; implFailed: number
    auditRuns: number; auditPassed: number; auditFailed: number
    reviewRuns: number; reviewOk: number; reviewNeedsWork: number
    problems: Record<string, number>; verdictSec: number[]; implVerdictSec: number[]
    totalSec: number; endedSecRuns: number; totalTokens: number; tokenRuns: number
    costSum: number; costRuns: number; implTokens: number[]; implCostSum: number; implCostRuns: number
    auditedPassed: number; auditedFailed: number; firstPass: number; firstJudged: number
  }
  const byModel = new Map<string, Bucket>()
  for (const run of history) {
    const key = modelKey(run.agent, run.orcaAgent, run.model)
    let b = byModel.get(key)
    if (!b) {
      b = {
        model: key, agent: run.agent, provider: run.provider, runs: 0,
        implRuns: 0, implPassed: 0, implFailed: 0, auditRuns: 0, auditPassed: 0, auditFailed: 0,
        reviewRuns: 0, reviewOk: 0, reviewNeedsWork: 0, problems: Object.create(null), verdictSec: [], implVerdictSec: [],
        totalSec: 0, endedSecRuns: 0, totalTokens: 0, tokenRuns: 0, costSum: 0, costRuns: 0,
        implTokens: [], implCostSum: 0, implCostRuns: 0, auditedPassed: 0, auditedFailed: 0, firstPass: 0, firstJudged: 0,
      }
      byModel.set(key, b)
    } else if (!b.provider && run.provider) {
      b.provider = run.provider
    }
    b.runs += 1
    const ended = run.ended !== null && run.outcome !== 'running'
    const seconds = asNonNeg(run.seconds)
    const verdict = isVerdict(run.role, run.outcome)
    const implVerdict = run.role === 'implement' && IMPL_VERDICTS.has(run.outcome)
    if (run.role === 'implement') {
      b.implRuns += 1
      if (run.outcome === 'passed') b.implPassed += 1
      else if (run.outcome === 'gate_failed' || run.outcome === 'verify_failed') b.implFailed += 1
      if (run.auditOutcome === 'audit_passed') b.auditedPassed += 1
      else if (run.auditOutcome === 'audit_failed') b.auditedFailed += 1
      if (run.firstAttempt) {
        if (run.outcome === 'gate_failed' || run.outcome === 'verify_failed') b.firstJudged += 1
        else if (run.outcome === 'passed') {
          if (run.auditOutcome === 'audit_passed') { b.firstJudged += 1; b.firstPass += 1 }
          else if (run.auditOutcome === 'audit_failed') b.firstJudged += 1
        }
      }
    } else if (run.role === 'audit') {
      b.auditRuns += 1
      if (run.outcome === 'audit_passed') b.auditPassed += 1
      else if (run.outcome === 'audit_failed') b.auditFailed += 1
    } else {
      b.reviewRuns += 1
      if (run.outcome === 'spec_ok') b.reviewOk += 1
      else if (run.outcome === 'spec_needs_work') b.reviewNeedsWork += 1
    }
    if (!verdict) b.problems[run.outcome] = (b.problems[run.outcome] ?? 0) + 1
    else if (seconds !== null) b.verdictSec.push(seconds)
    if (implVerdict && seconds !== null) b.implVerdictSec.push(seconds)
    if (ended && seconds !== null) { b.totalSec += seconds; b.endedSecRuns += 1 }
    const totalTokens = asNonNeg(run.usage?.total)
    const costUsd = asNonNeg(run.usage?.costUsd)
    if (ended) {
      if (totalTokens !== null) { b.totalTokens += totalTokens; b.tokenRuns += 1 }
      if (costUsd !== null) { b.costSum += costUsd; b.costRuns += 1 }
    }
    if (implVerdict) {
      if (totalTokens !== null) b.implTokens.push(totalTokens)
      if (costUsd !== null) { b.implCostSum += costUsd; b.implCostRuns += 1 }
    }
  }
  const rows: ModelLedgerRow[] = [...byModel.values()]
    .sort((a, b) => b.runs - a.runs || (a.model < b.model ? -1 : a.model > b.model ? 1 : 0))
    .map((b) => {
      const metrics: LedgerMetrics = {
        totalSeconds: b.endedSecRuns > 0 ? b.totalSec : null,
        implMedianSeconds: medianMidpoint(b.implVerdictSec),
        implP90Seconds: nearestRankP90(b.implVerdictSec),
        totalTokens: b.tokenRuns > 0 ? b.totalTokens : null,
        implMedianTokens: medianMidpoint(b.implTokens),
        costUsd: b.costRuns > 0 ? b.costSum : null,
        implCostPerRun: b.implCostRuns > 0 ? b.implCostSum / b.implCostRuns : null,
        tokenRuns: b.tokenRuns, costRuns: b.costRuns, implTokenRuns: b.implTokens.length, implCostRuns: b.implCostRuns,
        auditedPassed: b.auditedPassed, auditedFailed: b.auditedFailed, firstPass: b.firstPass, firstJudged: b.firstJudged,
      }
      return {
        model: b.model, agent: b.agent, provider: b.provider, runs: b.runs,
        implRuns: b.implRuns, implPassed: b.implPassed, implFailed: b.implFailed,
        auditRuns: b.auditRuns, auditPassed: b.auditPassed, auditFailed: b.auditFailed,
        reviewRuns: b.reviewRuns, reviewOk: b.reviewOk, reviewNeedsWork: b.reviewNeedsWork,
        medianSeconds: medianMidpoint(b.verdictSec), problems: { ...b.problems }, metrics,
      }
    })
  return { rows, totalRuns: history.length, error: null, history: [...history] }
}

function parseLegacyJsonSummary(stdout: string): ModelLedgerSummary {
  const parsed = safeJsonParse<unknown>(stdout)
  if (!parsed.ok || !Array.isArray(parsed.value)) return { rows: [], totalRuns: 0, error: LOAD_ERROR }
  const rows: ModelLedgerRow[] = []
  let totalRuns = 0
  for (const rawRow of parsed.value) {
    if (!isRecord(rawRow) || [rawRow.model, rawRow.agent, rawRow.provider].some(v => v != null && typeof v !== 'string')) {
      return { rows: [], totalRuns: 0, error: LOAD_ERROR }
    }
    const impl = isRecord(rawRow.implement) ? rawRow.implement : {}
    const audit = isRecord(rawRow.audit) ? rawRow.audit : {}
    const review = isRecord(rawRow.review) ? rawRow.review : {}
    const problems: Record<string, number> = Object.create(null)
    if (isRecord(rawRow.problems)) {
      for (const [key, val] of Object.entries(rawRow.problems)) {
        const count = asFinite(val)
        if (count !== null) problems[key] = count
      }
    }
    const runs = asFinite(rawRow.runs) ?? 0
    totalRuns += runs
    rows.push({
      model: String(rawRow.model ?? ''), agent: String(rawRow.agent ?? ''), provider: String(rawRow.provider ?? ''), runs,
      implRuns: asFinite(impl.runs) ?? ((asFinite(impl.passed) ?? 0) + (asFinite(impl.failed) ?? 0)),
      implPassed: asFinite(impl.passed) ?? 0, implFailed: asFinite(impl.failed) ?? 0,
      auditRuns: asFinite(audit.runs) ?? ((asFinite(audit.passed) ?? 0) + (asFinite(audit.failed) ?? 0)),
      auditPassed: asFinite(audit.passed) ?? 0, auditFailed: asFinite(audit.failed) ?? 0,
      reviewRuns: asFinite(review.runs) ?? ((asFinite(review.ok) ?? 0) + (asFinite(review.needs_work) ?? 0)),
      reviewOk: asFinite(review.ok) ?? 0, reviewNeedsWork: asFinite(review.needs_work) ?? 0,
      medianSeconds: asFinite(rawRow.median_s), problems: { ...problems },
    })
  }
  return { rows, totalRuns, error: null }
}

export async function loadModelLedger(
  workspace: WorkspaceSnapshot,
  filter?: ModelLedgerFilter,
  runner: CommandRunner = execCommand,
  options?: ModelLedgerOptions
): Promise<ModelLedgerSummary> {
  const guardError = workspaceGuardError(workspace)
  if (guardError || !workspace.path) return { rows: [], totalRuns: 0, error: guardError ?? 'No active workspace path.' }
  if (filter?.since !== undefined && filter.since !== '' && !isValidDate(filter.since)) {
    return { rows: [], totalRuns: 0, error: 'Invalid date filter (expected YYYY-MM-DD)' }
  }
  try {
    const rowsRes = await runner('python3', ['.agents/scripts/model_ledger.py', '--rows'], { cwd: workspace.path })
    if (!rowsRes.ok) {
      if (rowsRes.code === 2 && rowsRes.stderr.includes('unrecognized arguments: --rows')) {
        const legacyArgs = ['.agents/scripts/model_ledger.py', '--json']
        if (filter?.role) legacyArgs.push('--role', filter.role)
        if (filter?.since) legacyArgs.push('--since', filter.since)
        const legacyRes = await runner('python3', legacyArgs, { cwd: workspace.path })
        return legacyRes.ok ? parseLegacyJsonSummary(legacyRes.stdout) : { rows: [], totalRuns: 0, error: LOAD_ERROR }
      }
      return { rows: [], totalRuns: 0, error: LOAD_ERROR }
    }
    const parsed = parseNdjsonRows(rowsRes.stdout)
    if (!parsed.ok) return { rows: [], totalRuns: 0, error: LOAD_ERROR }
    const associated = associateHistory(parsed.rows)
    const retained = associated.filter((entry) =>
      (!filter?.since || entry.run.started >= filter.since) && (!filter?.role || entry.run.role === filter.role)
    )
    await enrichCodexUsage(retained, options)
    return summarizeLedger(retained.map((entry) => entry.run))
  } catch {
    return { rows: [], totalRuns: 0, error: LOAD_ERROR }
  }
}
