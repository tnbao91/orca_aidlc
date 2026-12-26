import { defineCheck } from 'orca/testing'
import type { WorkspaceSnapshot, BoardTicket, BoardData, RoutingData, InboxSnapshot, ModelLedgerSummary } from './protocol.ts'

const local: WorkspaceSnapshot = { workspaceId: 'ws', name: 'Project', branch: 'feature', path: '/project', hostId: null, isLocal: true, hasAidlc: true, notice: null }
const ticket: BoardTicket = { id: 'T-01', title: 'Build foundation', column: 'running', status: 'RUNNING', role: 'implement', agent: 'agent', provider: 'provider', failures: 0, dependsOn: [], blockedReason: null, proposalsCount: 0, handoffPath: null, reviewPath: null, evidenceDir: null, updatedAt: null }
const routing: RoutingData = { providers: { provider: true }, catalog: [], provider_groups: { subscription: ['provider'], payg: [] }, quota_cooldown_minutes: 30, auth_cooldown_minutes: 30, auth_watch: true, auth_settle_seconds: 5, worker_idle_minutes: 5, worker_timeout_minutes: 30, verify_timeout_minutes: 5, complexity_map: {}, orca_usage: true, quota_threshold_percent: 80, quota_band_percent: 5, max_binary_file_kb: 100, spec_review: { required_from: 'MEDIUM', tier: 1, effort: 'medium' }, record_runs: true, record_keep_runs: 100 }
function requests(workspace: WorkspaceSnapshot, tickets: BoardTicket[], proposal = false) {
  const board: BoardData = { workspace, generatedAt: '2026-01-01', counts: { running: tickets.filter((t) => t.column === 'running').length, needs_you: tickets.filter((t) => t.column === 'needs_you').length, waiting_lead: 0, pending: 0, done: 0 }, tickets, health: [], error: null }
  return {
    'workspace.info': workspace, 'board.load': board,
    'orca.liveSync': { agents: [{ terminalId: 'term-1', title: 'T-01', agent: 'agent', state: 'working' as const, stateStartedAt: 1767225600000, sessionId: null, taskTitle: 'T-01' }], worktrees: [{ workspaceId: 'other', name: 'Feature', branch: 'feature', path: '/other', state: 'working' as const, unread: false, terminalCount: 1 }], updatedAt: '2026-01-01' },
    'usage.load': { thresholdPercent: 80, accounts: [], cooldowns: [], updatedAt: '2026-01-01', error: null },
    'usage.clearCooldown': { ok: true, output: '' }, 'ledger.load': { rows: [], totalRuns: 0, error: null },
    'routing.load': { routing, config: null, installed: [], error: null, identity: workspace.path && workspace.branch ? { path: workspace.path, branch: workspace.branch } : null }, 'routing.save': { ok: true, error: null },
    'inbox.load': { proposals: proposal ? [{ id: 'p1', ticket: 'T-01', role: 'implement', text: 'Improve rule', decision: null, note: null }] : [], rules: [], evidence: [], error: null },
    'inbox.decideProposal': { ok: true, output: '' }, 'inbox.decideRule': { ok: true, output: '' }, 'file.open': { ok: true, error: null },
    'ops.init': { jobId: 'job', kind: 'init' as const }, 'ops.upgradePlan': { ok: true, currentCommit: null, items: [], diff: '', rawOutput: '', error: null },
    'ops.upgradeApply': { jobId: 'job', kind: 'upgrade_apply' as const }, 'ops.bisect': { jobId: 'job', kind: 'bisect' as const },
  }
}
const inboxRequests = requests(local, [ticket], true)
const interactiveInbox = {
  ...inboxRequests,
  'inbox.load': {
    proposals: [
      { id: 'p1', ticket: 'T-01', role: 'implement', text: 'Tighten schema validation for Inbox payloads', decision: null, note: null },
      { id: 'p2', ticket: 'T-02', role: 'audit', text: 'Require explicit retry totals on ledger ticket groups', decision: null, note: null },
      { id: 'p3', ticket: 'T-03', role: 'implement', text: 'Normalize trailing slashes on workspace root paths', decision: 'accepted', note: 'Verified in CI' },
    ],
    rules: [],
    evidence: [],
    error: null,
    interactive: {
      root: '/project',
      branch: 'feature',
      sessions: ['s_123abc'],
      itemIds: ['proposal:p1'],
      items: [
        { itemId: 'proposal:p1', session: 's_123abc', ticket: 'T-01', actions: ['apply', 'defer', 'reject', 'discuss'], evidence: [] },
      ],
      checkpoints: [],
      records: [
        {
          itemId: 'proposal:p2', session: 's_123abc', root: '/project', branch: 'feature',
          action: 'apply', note: 'Apply in next cycle', ticket: 'T-02',
          status: 'approved', delivery: 'queued', result: null, error: null, commit: null,
        },
        {
          itemId: 'proposal:p3', session: 's_123abc', root: '/project', branch: 'feature',
          action: 'apply', note: 'Verified in CI', ticket: 'T-03',
          status: 'applied', delivery: 'delivered', result: 'All 12 tests passed', error: null, commit: 'abc1234',
        },
      ],
    },
  } as InboxSnapshot,
}
const ledgerRequests = {
  ...requests(local, [ticket]),
  'ledger.load': {
    rows: [
      {
        model: 'Example model', agent: 'example', provider: 'provider', runs: 4,
        implRuns: 3, implPassed: 2, implFailed: 1, auditRuns: 1, auditPassed: 1, auditFailed: 0, reviewRuns: 0,
        medianSeconds: 45, problems: { gate_failed: 1 },
        metrics: {
          totalSeconds: 170, implMedianSeconds: 45, implP90Seconds: 65,
          totalTokens: 2100, implMedianTokens: 600, costUsd: 0.14, implCostPerRun: 0.07,
          tokenRuns: 3, costRuns: 2, implTokenRuns: 3, implCostRuns: 2,
          auditedPassed: 2, auditedFailed: 0, firstPass: 1, firstJudged: 2,
        },
      },
    ],
    totalRuns: 4,
    error: null,
    history: [
      {
        run: 'run-1', ticket: 's_123abc_T-01', agent: 'example', orcaAgent: 'example',
        model: 'Example model', provider: 'provider', role: 'implement', effort: 'medium',
        started: '2026-01-01T10:00:00Z', ended: '2026-01-01T10:00:40Z', firstAttempt: true,
        outcome: 'gate_failed', seconds: 40, attempt: 1, failures: 1, dispatch: null, auditOutcome: null,
        usage: { source: 'ledger', input: 400, cached: 100, output: 100, total: 500, costUsd: 0.05 },
      },
      {
        run: 'run-2', ticket: 's_123abc_T-01', agent: 'example', orcaAgent: 'example',
        model: 'Example model', provider: 'provider', role: 'implement', effort: 'high',
        started: '2026-01-02T10:05:00Z', ended: '2026-01-02T10:06:05Z', firstAttempt: false,
        outcome: 'passed', seconds: 65, attempt: 2, failures: 0, dispatch: null, auditOutcome: 'audit_passed',
        usage: { source: 'codex', input: 700, cached: 200, output: 200, total: 900, costUsd: null },
      },
    ],
  } as ModelLedgerSummary,
}
const remote = { ...local, isLocal: false, notice: 'Remote workspace is read only' }
export default defineCheck({
  interactiveInbox: { persisted: { workspace: { activeTab: 'inbox' } }, requests: interactiveInbox },
  modelLedger: { persisted: { workspace: { activeTab: 'ledger' } }, requests: ledgerRequests },
  populated: { requests: requests(local, [ticket], true) },
  needsYou: { requests: requests(local, [{ ...ticket, column: 'needs_you', status: 'BLOCKED', blockedReason: 'Waiting', proposalsCount: 1 }], true) },
  empty: { requests: requests(local, []) },
  remote: { requests: requests(remote, []) },
})
