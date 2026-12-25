import { defineCheck } from 'orca/testing'
import type { WorkspaceSnapshot, BoardTicket, BoardData, RoutingData } from './protocol.ts'

const local: WorkspaceSnapshot = { workspaceId: 'ws', name: 'Project', branch: 'feature', path: '/project', hostId: null, isLocal: true, hasAidlc: true, notice: null }
const ticket: BoardTicket = { id: 'T-01', title: 'Build foundation', column: 'running', status: 'RUNNING', role: 'implement', agent: 'agent', provider: 'provider', failures: 0, dependsOn: [], blockedReason: null, proposalsCount: 0, handoffPath: null, reviewPath: null, evidenceDir: null, updatedAt: null }
const routing: RoutingData = { providers: { provider: true }, catalog: [], provider_groups: { subscription: ['provider'], payg: [] }, quota_cooldown_minutes: 30, auth_cooldown_minutes: 30, auth_watch: true, auth_settle_seconds: 5, worker_idle_minutes: 5, worker_timeout_minutes: 30, verify_timeout_minutes: 5, complexity_map: {}, orca_usage: true, quota_threshold_percent: 80, quota_band_percent: 5, max_binary_file_kb: 100, spec_review: { required_from: 'MEDIUM', tier: 1, effort: 'medium' }, record_runs: true, record_keep_runs: 100 }
function requests(workspace: WorkspaceSnapshot, tickets: BoardTicket[], proposal = false) {
  const board: BoardData = { workspace, generatedAt: '2026-01-01', counts: { running: tickets.filter((t) => t.column === 'running').length, needs_you: tickets.filter((t) => t.column === 'needs_you').length, waiting_lead: 0, pending: 0, done: 0 }, tickets, health: [], error: null }
  return {
    'workspace.info': workspace, 'board.load': board,
    'usage.load': { thresholdPercent: 80, accounts: [], cooldowns: [], updatedAt: '2026-01-01', error: null },
    'usage.clearCooldown': { ok: true, output: '' }, 'ledger.load': { rows: [], totalRuns: 0, error: null },
    'routing.load': { routing, config: null, installed: [], error: null }, 'routing.save': { ok: true, error: null },
    'inbox.load': { proposals: proposal ? [{ id: 'p1', ticket: 'T-01', role: 'implement', text: 'Improve rule', decision: null, note: null }] : [], rules: [], evidence: [], error: null },
    'inbox.decideProposal': { ok: true, output: '' }, 'inbox.decideRule': { ok: true, output: '' }, 'file.open': { ok: true, error: null },
    'ops.init': { jobId: 'job', kind: 'init' as const }, 'ops.upgradePlan': { ok: true, currentCommit: null, items: [], diff: '', rawOutput: '', error: null },
    'ops.upgradeApply': { jobId: 'job', kind: 'upgrade_apply' as const }, 'ops.bisect': { jobId: 'job', kind: 'bisect' as const },
  }
}
const remote = { ...local, isLocal: false, notice: 'Remote workspace is read only' }
export default defineCheck({
  populated: { requests: requests(local, [ticket], true) },
  needsYou: { requests: requests(local, [{ ...ticket, column: 'needs_you', status: 'BLOCKED', blockedReason: 'Waiting', proposalsCount: 1 }], true) },
  empty: { requests: requests(local, []) },
  remote: { requests: requests(remote, []) },
})
