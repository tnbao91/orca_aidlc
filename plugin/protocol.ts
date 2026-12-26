export type LiveAgentInfo = {
  terminalId: string | null; title: string | null; agent: string | null
  state: 'working' | 'blocked' | 'waiting' | 'done'; stateStartedAt: number
  sessionId: string | null; taskTitle: string | null
}

export type LiveWorktreeInfo = {
  workspaceId: string; name: string; branch: string | null; path: string
  state: 'working' | 'permission' | 'done' | 'active' | 'inactive' | null
  unread: boolean; terminalCount: number
}

export type LiveSyncSnapshot = { agents: LiveAgentInfo[]; worktrees: LiveWorktreeInfo[]; updatedAt: string }

export type WorkspaceSnapshot = {
  workspaceId: string | null
  name: string
  branch: string | null
  path: string | null
  hostId: string | null
  isLocal: boolean
  hasAidlc: boolean
  notice: string | null
}

export type BoardColumn = 'running' | 'needs_you' | 'waiting_lead' | 'pending' | 'done'

export type BoardTicket = {
  id: string
  title: string
  column: BoardColumn
  status: string
  role: string | null
  agent: string | null
  provider: string | null
  failures: number
  dependsOn: string[]
  blockedReason: string | null
  proposalsCount: number
  handoffPath: string | null
  reviewPath: string | null
  evidenceDir: string | null
  updatedAt: string | null
}

export type HealthItem = { kind: 'ok' | 'warn' | 'fail'; label: string; detail: string }

export type BoardData = {
  workspace: WorkspaceSnapshot
  generatedAt: string
  counts: Record<BoardColumn, number>
  tickets: BoardTicket[]
  health: HealthItem[]
  error: string | null
}

export type UsageWindow = {
  label: string
  percent: number
  resetsAt: string | null
  nearLimit: boolean
}

export type ProviderAccountUsage = {
  provider: string
  agent: string
  maxPercent: number | null
  windows: UsageWindow[]
  signedIn: boolean
  installed?: boolean
  error: string | null
}

export type ProviderCooldown = {
  provider: string
  dispatches: number
  lastUsed: string | null
  quotaUntil: string | null
  authUntil: string | null
  authError: string | null
}

export type UsageSnapshot = {
  thresholdPercent: number
  accounts: ProviderAccountUsage[]
  cooldowns: ProviderCooldown[]
  updatedAt: string
  error: string | null
}

export type ModelLedgerFilter = { role?: 'implement' | 'audit' | 'review'; since?: string }

export type LedgerUsage = {
  source: 'ledger' | 'codex'
  input: number | null; cached: number | null; output: number | null; total: number | null; costUsd: number | null
}

export type LedgerRun = {
  run: string; ticket: string; agent: string; orcaAgent: string; model: string; provider: string
  role: 'review' | 'implement' | 'audit'; effort: string; started: string; ended: string | null
  firstAttempt: boolean; outcome: string; seconds: number | null; attempt: number; failures: number
  dispatch: string | null; auditOutcome: string | null; usage: LedgerUsage | null
}

export type LedgerMetrics = {
  totalSeconds: number | null; implMedianSeconds: number | null; implP90Seconds: number | null
  totalTokens: number | null; implMedianTokens: number | null; costUsd: number | null; implCostPerRun: number | null
  tokenRuns: number; costRuns: number; implTokenRuns: number; implCostRuns: number
  auditedPassed: number; auditedFailed: number; firstPass: number; firstJudged: number
}

export type ModelLedgerRow = {
  model: string
  agent: string
  provider: string
  runs: number
  implRuns?: number
  implPassed: number
  implFailed: number
  auditRuns?: number
  auditPassed: number
  auditFailed: number
  reviewRuns?: number
  reviewOk?: number
  reviewNeedsWork?: number
  medianSeconds: number | null
  problems: Record<string, number>
  metrics?: LedgerMetrics
}

export type ModelLedgerSummary = {
  rows: ModelLedgerRow[]
  totalRuns: number
  error: string | null
  history?: LedgerRun[]
}

export type AgentConfigEntry = {
  provider: string
  orca_agent: string
  model: string
  efforts: string[]
  command_template?: string
}

export type OrcaConfigData = {
  defaultLead: string
  agents: Record<string, AgentConfigEntry>
}

export type CatalogEntry = { agent: string; provider: string; tier: number }
export type ComplexityRule = { target_tier: number; effort: string }
export type SpecReviewConfig = { required_from: string; tier: number; effort: string }

export type RoutingData = {
  providers: Record<string, boolean>
  catalog: CatalogEntry[]
  provider_groups: { subscription: string[]; payg: string[] }
  quota_cooldown_minutes: number
  auth_cooldown_minutes: number
  auth_watch: boolean
  auth_settle_seconds: number
  worker_idle_minutes: number
  worker_timeout_minutes: number
  verify_timeout_minutes: number
  complexity_map: Record<string, ComplexityRule>
  orca_usage: boolean
  quota_threshold_percent: number
  quota_band_percent: number
  max_binary_file_kb: number
  spec_review: SpecReviewConfig
  record_runs: boolean
  record_keep_runs: number
}

export type InstalledModelInfo = { id: string; label: string; efforts: string[] }

export type InstalledAgentInfo = {
  id: string
  name: string
  models: string[]
  modelDetails?: InstalledModelInfo[]
}

export type RoutingSnapshot = {
  routing: RoutingData | null
  config: OrcaConfigData | null
  installed: InstalledAgentInfo[]
  error: string | null
}

export type RoutingSaveInput = { routing: RoutingData; config?: OrcaConfigData }
export type RoutingSaveResult = { ok: boolean; error: string | null }
export type RoutingWorkspaceIdentity = { path: string; branch: string }
export type RoutingPanelSnapshot = RoutingSnapshot & { identity: RoutingWorkspaceIdentity | null }
export type RoutingPanelSaveInput = RoutingSaveInput & { identity: RoutingWorkspaceIdentity }

export type ProposalItem = {
  id: string
  ticket: string
  role: string
  text: string
  decision: string | null
  note: string | null
}

export type LearnedRuleItem = {
  kind: string
  tickets: string[]
  count: number
  examples: string[]
  decision: string | null
  where: string | null
}

export type EvidenceItem = { ticket: string; dir: string; files: string[] }

export type InboxAction = 'apply' | 'defer' | 'reject' | 'discuss' | 'approve-rule' | 'dismiss' | 'approve-visual'

export type InboxDecision = {
  itemId: string
  root: string
  branch: string
  session: string | null
  action: InboxAction
  note: string
  where?: string
}

export type InboxStatus = 'approved' | 'deferred' | 'rejected' | 'discussing' | 'applying' | 'verifying' | 'applied' | 'failed'
export type InboxDelivery = 'queued' | 'uncertain' | 'delivered'

export type InboxRecord = InboxDecision & {
  ticket: string | null
  status: InboxStatus
  delivery: InboxDelivery
  result: string | null
  error: string | null
  commit: string | null
}

export type InboxCheckpoint = {
  session: string
  ticket: string
  phase: string
  role: string | null
  reason: string | null
  evidence: string[]
}

export type InboxItem = {
  itemId: string
  session: string | null
  ticket: string | null
  actions: InboxAction[]
  evidence: string[]
}

export type InboxState = {
  root: string
  branch: string
  records: InboxRecord[]
  checkpoints: InboxCheckpoint[]
  sessions: string[]
  itemIds: string[]
  items?: InboxItem[]
}

export type InboxResponse = { ok: true; state: InboxState } | { ok: false; error: string }

export type InboxSnapshot = {
  proposals: ProposalItem[]
  rules: LearnedRuleItem[]
  evidence: EvidenceItem[]
  error: string | null
  interactive?: InboxState
}

export type ProposalDecideInput = { id: string; decision: 'accepted' | 'rejected'; note: string; interactive?: InboxDecision }
export type LearnedRuleDecideInput = {
  kind: string
  decision: 'added' | 'dismissed'
  where: string
  note: string
  interactive?: InboxDecision
}

export type InitInput = {
  mode: 'new' | 'add' | 'check' | 'fix'
  folder: string
  github?: boolean
  source?: string
  ref?: string
}

export type UpgradePlanItem = { action: string; path: string; why: string }

export type UpgradePlanResult = {
  ok: boolean
  currentCommit: string | null
  items: UpgradePlanItem[]
  diff: string
  rawOutput: string
  error: string | null
}

export type BisectInput = { cmd: string; setup?: string; base?: string; runs?: number }
export type JobStartResult = { jobId: string; kind: 'init' | 'upgrade_apply' | 'bisect' }

export type JobProgressEvent = {
  jobId: string
  kind: 'init' | 'upgrade_apply' | 'bisect'
  stream: 'stdout' | 'stderr' | 'status'
  chunk: string
}

export type JobDoneEvent = {
  jobId: string
  kind: 'init' | 'upgrade_apply' | 'bisect'
  ok: boolean
  code: number
  output: string
  conflicts: string[]
  resultJson: Record<string, unknown> | null
}

declare module 'orca' {
  interface PluginRequests {
    'orca.liveSync': { input: undefined; output: LiveSyncSnapshot }
    'orca.focusTerminal': { input: { terminalId: string }; output: { ok: boolean; error: string | null } }
    'orca.openWorkspace': { input: { workspaceId: string }; output: { ok: boolean; error: string | null } }
    'workspace.info': { input: undefined; output: WorkspaceSnapshot }
    'board.load': { input: undefined; output: BoardData }
    'usage.load': { input: undefined; output: UsageSnapshot }
    'usage.clearCooldown': { input: { provider: string }; output: { ok: boolean; output: string } }
    'ledger.load': { input: ModelLedgerFilter | undefined; output: ModelLedgerSummary }
    'routing.load': { input: undefined; output: RoutingPanelSnapshot }
    'routing.save': { input: RoutingPanelSaveInput; output: RoutingSaveResult }
    'inbox.load': { input: { includeDecided?: boolean } | undefined; output: InboxSnapshot }
    'inbox.decideProposal': { input: ProposalDecideInput; output: { ok: boolean; output: string } }
    'inbox.decideRule': { input: LearnedRuleDecideInput; output: { ok: boolean; output: string } }
    'file.open': { input: { path: string }; output: { ok: boolean; error: string | null } }
    'ops.init': { input: InitInput; output: JobStartResult }
    'ops.upgradePlan': {
      input: { diff?: boolean; source?: string; ref?: string } | undefined
      output: UpgradePlanResult
    }
    'ops.upgradeApply': {
      input: { source?: string; ref?: string } | undefined
      output: JobStartResult
    }
    'ops.bisect': { input: BisectInput; output: JobStartResult }
  }

  interface PluginPanelEvents {
    'workspace.updated': WorkspaceSnapshot
    'job.progress': JobProgressEvent
    'job.done': JobDoneEvent
    'board.refresh': { reason: 'agent_status' | 'workspace_changed' }
    'board.alert': { ticketId: string; status: string; message: string }
  }
}
