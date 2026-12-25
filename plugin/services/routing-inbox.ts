import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { execCommand, safeJsonParse, type CommandRunner } from '../lib/exec.ts'
import type {
  EvidenceItem,
  InboxSnapshot,
  InstalledAgentInfo,
  InstalledModelInfo,
  LearnedRuleDecideInput,
  LearnedRuleItem,
  OrcaConfigData,
  ProposalDecideInput,
  ProposalItem,
  RoutingData,
  RoutingSaveInput,
  RoutingSaveResult,
  RoutingSnapshot,
  WorkspaceSnapshot,
} from '../protocol.ts'

const PROPOSAL_ID_RE = /^[a-z0-9_-]{1,64}$/i
const EVIDENCE_DIR_RE = /^evidence_(.+)$/

type UnknownRecord = Record<string, unknown>
const isRecord = (v: unknown): v is UnknownRecord => typeof v === 'object' && v !== null && !Array.isArray(v)
const asNonEmpty = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null)
const isPos = (v: unknown): boolean => typeof v === 'number' && Number.isFinite(v) && v > 0
const isNonNeg = (v: unknown): boolean => typeof v === 'number' && Number.isFinite(v) && v >= 0
const isPct = (v: unknown): boolean => typeof v === 'number' && Number.isFinite(v) && v >= 1 && v <= 100
const isTier = (v: unknown): boolean => typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 4

function workspaceGuardError(workspace: WorkspaceSnapshot): string | null {
  if (!workspace.path) return 'No active workspace path.'
  if (!workspace.isLocal) return 'Orca AI-DLC scripts require a local workspace.'
  if (!workspace.hasAidlc) return 'Active workspace does not have Orca AI-DLC initialized.'
  return null
}

function parseModelEfforts(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const efforts: string[] = []
  for (const item of raw) {
    if (typeof item === 'string' && item.trim()) efforts.push(item.trim())
    else if (isRecord(item)) {
      const val = asNonEmpty(item.value)
      if (val) efforts.push(val)
    }
  }
  return efforts
}

function parseInstalledAgents(installedStdout: string, modelsStdout: string): InstalledAgentInfo[] {
  const modelsByAgent = new Map<string, string[]>()
  const detailsByAgent = new Map<string, InstalledModelInfo[]>()
  const parsedModels = safeJsonParse<unknown>(modelsStdout)
  if (parsedModels.ok && isRecord(parsedModels.value)) {
    const raw = parsedModels.value.result
    const list = Array.isArray(raw) ? raw : isRecord(raw) && Array.isArray(raw.agents) ? raw.agents : []
    for (const entry of list) {
      if (!isRecord(entry) || !Array.isArray(entry.models)) continue
      const agentId = asNonEmpty(entry.agent)
      if (!agentId) continue
      const ids: string[] = []
      const details: InstalledModelInfo[] = []
      for (const m of entry.models) {
        if (!isRecord(m)) continue
        const id = asNonEmpty(m.id)
        if (!id) continue
        ids.push(id)
        details.push({ id, label: asNonEmpty(m.label) ?? id, efforts: parseModelEfforts(m.efforts) })
      }
      modelsByAgent.set(agentId, ids)
      detailsByAgent.set(agentId, details)
    }
  }
  const parsedInstalled = safeJsonParse<unknown>(installedStdout)
  if (!parsedInstalled.ok || !isRecord(parsedInstalled.value)) return []
  const raw = parsedInstalled.value.result
  const items = isRecord(raw) && Array.isArray(raw.agents) ? raw.agents : Array.isArray(raw) ? raw : []
  const installed: InstalledAgentInfo[] = []
  for (const item of items) {
    if (!isRecord(item)) continue
    const id = asNonEmpty(item.id)
    if (!id) continue
    installed.push({
      id,
      name: asNonEmpty(item.name) ?? id,
      models: modelsByAgent.get(id) ?? [],
      modelDetails: detailsByAgent.get(id) ?? [],
    })
  }
  return installed
}

export async function loadRouting(
  workspace: WorkspaceSnapshot,
  runner: CommandRunner = execCommand
): Promise<RoutingSnapshot> {
  const guardError = workspaceGuardError(workspace)
  if (guardError || !workspace.path) {
    return { routing: null, config: null, installed: [], error: guardError ?? 'No active workspace path.' }
  }
  const errors: string[] = []
  let routing: RoutingData | null = null
  try {
    const parsed = safeJsonParse<unknown>(readFileSync(path.join(workspace.path, '.agents', 'routing.json'), 'utf8'))
    if (parsed.ok && isRecord(parsed.value)) routing = parsed.value as unknown as RoutingData
    else errors.push(parsed.ok ? 'Invalid .agents/routing.json format.' : `Invalid .agents/routing.json: ${parsed.error}`)
  } catch (err) {
    errors.push(err instanceof Error ? err.message : String(err))
  }

  let config: OrcaConfigData | null = null
  const configPath = path.join(workspace.path, '.orca', 'config.json')
  if (existsSync(configPath)) {
    try {
      const parsed = safeJsonParse<unknown>(readFileSync(configPath, 'utf8'))
      if (parsed.ok && isRecord(parsed.value) && isRecord(parsed.value.orchestration)) {
        const orch = parsed.value.orchestration
        config = {
          defaultLead: typeof orch.defaultLead === 'string' ? orch.defaultLead : '',
          agents: isRecord(orch.agents) ? (orch.agents as OrcaConfigData['agents']) : {},
        }
      } else if (!parsed.ok) {
        errors.push(`Invalid .orca/config.json: ${parsed.error}`)
      }
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err))
    }
  }

  const [installedRes, modelsRes] = await Promise.all([
    runner('orca', ['agent', 'installed', '--json'], { cwd: workspace.path }),
    runner('orca', ['agent', 'models', '--json'], { cwd: workspace.path }),
  ])
  const installed = installedRes.ok ? parseInstalledAgents(installedRes.stdout, modelsRes.ok ? modelsRes.stdout : '') : []
  return { routing, config, installed, error: errors.length > 0 ? errors.join('; ') : null }
}

export function validateRoutingInput(input: RoutingSaveInput): string | null {
  const r = input.routing
  if (!isPos(r.quota_cooldown_minutes)) return 'quota_cooldown_minutes must be a positive number.'
  if (!isPos(r.auth_cooldown_minutes)) return 'auth_cooldown_minutes must be a positive number.'
  if (!isPos(r.worker_timeout_minutes)) return 'worker_timeout_minutes must be a positive number.'
  if (!isPos(r.verify_timeout_minutes)) return 'verify_timeout_minutes must be a positive number.'
  if (!isNonNeg(r.worker_idle_minutes)) return 'worker_idle_minutes must be a non-negative number.'
  if (!isPct(r.quota_threshold_percent)) return 'quota_threshold_percent must be between 1 and 100.'
  if (!isPct(r.quota_band_percent)) return 'quota_band_percent must be between 1 and 100.'
  if (!isPos(r.max_binary_file_kb)) return 'max_binary_file_kb must be a positive number.'
  if (!isNonNeg(r.record_keep_runs)) return 'record_keep_runs must be a non-negative number.'
  if (!isRecord(r.providers) || Object.keys(r.providers).length === 0) return 'providers must contain at least one provider.'
  if (!Array.isArray(r.catalog)) return 'catalog must be a list.'
  for (const entry of r.catalog) {
    if (!entry.agent.trim()) return 'catalog entries must have a non-empty agent.'
    if (!entry.provider.trim()) return 'catalog entries must have a non-empty provider.'
    if (!isTier(entry.tier)) return `catalog entry ${entry.agent} must have an integer tier between 1 and 4.`
  }
  if (!isRecord(r.complexity_map)) return 'complexity_map must be an object.'
  for (const [level, rule] of Object.entries(r.complexity_map)) {
    if (!isTier(rule.target_tier)) return `complexity_map.${level}.target_tier must be an integer between 1 and 4.`
    if (!rule.effort.trim()) return `complexity_map.${level}.effort must be non-empty.`
  }
  return null
}

export async function saveRouting(workspace: WorkspaceSnapshot, input: RoutingSaveInput): Promise<RoutingSaveResult> {
  const guardError = workspaceGuardError(workspace)
  if (guardError || !workspace.path) return { ok: false, error: guardError ?? 'No active workspace path.' }
  const validationError = validateRoutingInput(input)
  if (validationError) return { ok: false, error: validationError }
  try {
    const routingPath = path.join(workspace.path, '.agents', 'routing.json')
    mkdirSync(path.dirname(routingPath), { recursive: true })
    writeFileSync(routingPath, JSON.stringify(input.routing, null, 2) + '\n', 'utf8')
    if (input.config !== undefined) {
      const configPath = path.join(workspace.path, '.orca', 'config.json')
      let existing: UnknownRecord = {}
      if (existsSync(configPath)) {
        const parsed = safeJsonParse<unknown>(readFileSync(configPath, 'utf8'))
        if (parsed.ok && isRecord(parsed.value)) existing = parsed.value
      }
      mkdirSync(path.dirname(configPath), { recursive: true })
      writeFileSync(configPath, JSON.stringify({ ...existing, orchestration: input.config }, null, 2) + '\n', 'utf8')
    }
    return { ok: true, error: null }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

function scanEvidenceDirs(workspacePath: string): EvidenceItem[] {
  const agentsDir = path.join(workspacePath, '.agents')
  if (!existsSync(agentsDir)) return []
  const items: EvidenceItem[] = []
  try {
    for (const entry of readdirSync(agentsDir, { withFileTypes: true })) {
      const match = entry.isDirectory() ? entry.name.match(EVIDENCE_DIR_RE) : null
      if (!match) continue
      const dirPath = path.resolve(agentsDir, entry.name)
      const files = readdirSync(dirPath, { withFileTypes: true }).filter((f) => f.isFile()).map((f) => f.name).sort()
      items.push({ ticket: match[1], dir: dirPath, files })
    }
  } catch {
    return items
  }
  return items.sort((a, b) => a.ticket.localeCompare(b.ticket))
}

function normalizeExample(entry: unknown): string | null {
  if (typeof entry === 'string') return entry
  if (!isRecord(entry)) return null
  const text = typeof entry.text === 'string' ? entry.text : ''
  const ticket = typeof entry.ticket === 'string' ? entry.ticket : ''
  return !text && !ticket ? null : ticket ? `${ticket}: ${text}` : text
}

export async function loadInbox(
  workspace: WorkspaceSnapshot,
  includeDecided = false,
  runner: CommandRunner = execCommand
): Promise<InboxSnapshot> {
  const guardError = workspaceGuardError(workspace)
  if (guardError || !workspace.path) {
    return { proposals: [], rules: [], evidence: [], error: guardError ?? 'No active workspace path.' }
  }
  const suffix = includeDecided ? ['--all'] : []
  const [propRes, ruleRes] = await Promise.all([
    runner('python3', ['.agents/scripts/proposals.py', '--json', ...suffix], { cwd: workspace.path }),
    runner('python3', ['.agents/scripts/learn_rules.py', '--json', ...suffix], { cwd: workspace.path }),
  ])
  const errors: string[] = []
  const proposals: ProposalItem[] = []
  if (!propRes.ok) {
    errors.push((propRes.stderr || propRes.stdout || 'Failed to run proposals.py').trim())
  } else {
    const parsed = safeJsonParse<unknown>(propRes.stdout)
    if (!parsed.ok || !Array.isArray(parsed.value)) {
      errors.push(parsed.ok ? 'Invalid proposals.py JSON output.' : `Invalid proposals.py JSON: ${parsed.error}`)
    } else {
      for (const raw of parsed.value) {
        if (!isRecord(raw)) continue
        proposals.push({
          id: String(raw.id ?? ''),
          ticket: String(raw.ticket ?? ''),
          role: String(raw.role ?? ''),
          text: String(raw.text ?? ''),
          decision: asNonEmpty(raw.decision),
          note: asNonEmpty(raw.note),
        })
      }
    }
  }

  const rules: LearnedRuleItem[] = []
  if (!ruleRes.ok) {
    errors.push((ruleRes.stderr || ruleRes.stdout || 'Failed to run learn_rules.py').trim())
  } else {
    const parsed = safeJsonParse<unknown>(ruleRes.stdout)
    if (!parsed.ok || !isRecord(parsed.value) || !Array.isArray(parsed.value.groups)) {
      errors.push(parsed.ok ? 'Invalid learn_rules.py JSON output.' : `Invalid learn_rules.py JSON: ${parsed.error}`)
    } else {
      for (const g of parsed.value.groups) {
        if (!isRecord(g)) continue
        const tickets = Array.isArray(g.tickets) ? g.tickets.map(String) : []
        const examples = Array.isArray(g.examples)
          ? g.examples.map(normalizeExample).filter((x): x is string => x !== null)
          : []
        rules.push({
          kind: String(g.kind ?? ''),
          tickets,
          count: typeof g.count === 'number' ? g.count : tickets.length,
          examples,
          decision: asNonEmpty(g.decision) ?? (g.decided === true ? 'decided' : null),
          where: asNonEmpty(g.where),
        })
      }
    }
  }

  return { proposals, rules, evidence: scanEvidenceDirs(workspace.path), error: errors.length > 0 ? errors.join('; ') : null }
}

export async function decideProposal(
  workspace: WorkspaceSnapshot,
  input: ProposalDecideInput,
  runner: CommandRunner = execCommand
): Promise<{ ok: boolean; output: string }> {
  const guardError = workspaceGuardError(workspace)
  if (guardError || !workspace.path) return { ok: false, output: guardError ?? 'No active workspace path.' }
  if (!PROPOSAL_ID_RE.test(input.id)) return { ok: false, output: `Invalid proposal id: ${input.id}` }
  if (input.decision !== 'accepted' && input.decision !== 'rejected') {
    return { ok: false, output: `Invalid proposal decision: ${String(input.decision)}` }
  }
  const args = ['.agents/scripts/proposals.py', '--decide', input.id, '--decision', input.decision, '--note', input.note]
  const res = await runner('python3', args, { cwd: workspace.path })
  return { ok: res.ok, output: (res.stdout + res.stderr).trim() }
}

export async function decideLearnedRule(
  workspace: WorkspaceSnapshot,
  input: LearnedRuleDecideInput,
  runner: CommandRunner = execCommand
): Promise<{ ok: boolean; output: string }> {
  const guardError = workspaceGuardError(workspace)
  if (guardError || !workspace.path) return { ok: false, output: guardError ?? 'No active workspace path.' }
  if (!input.kind || /\s/.test(input.kind)) return { ok: false, output: `Invalid learned rule kind: ${input.kind}` }
  if (input.decision !== 'added' && input.decision !== 'dismissed') {
    return { ok: false, output: `Invalid learned rule decision: ${String(input.decision)}` }
  }
  if (input.decision === 'added' && !input.where.trim()) {
    return { ok: false, output: 'Target file (--where) is required when decision is added.' }
  }
  const args = [
    '.agents/scripts/learn_rules.py', '--decide', input.kind, '--decision', input.decision,
    '--where', input.where, '--note', input.note,
  ]
  const res = await runner('python3', args, { cwd: workspace.path })
  return { ok: res.ok, output: (res.stdout + res.stderr).trim() }
}
