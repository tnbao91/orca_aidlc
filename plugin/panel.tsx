import { atom, read, set, update, plugin, Stack, Row, Text, Heading, Badge, Card, Callout, IconButton, Progress, Tabs, Tab, Button, Input, Select, Collapsible, Spinner, EmptyState, type PanelContext } from 'orca'
import type {
  WorkspaceSnapshot, BoardData, UsageSnapshot, ModelLedgerSummary, ModelLedgerFilter,
  LedgerRun, RoutingSnapshot, RoutingData, OrcaConfigData, InboxSnapshot, InitInput,
  JobDoneEvent, JobStartResult, ProposalDecideInput, LearnedRuleDecideInput, LiveSyncSnapshot,
} from './protocol.ts'
import { BoardTab } from './ui/board-tab.tsx'
import { RoutingTab, type AddModelFormState } from './ui/routing-tab.tsx'
import { InboxTab } from './ui/inbox-tab.tsx'
import { SetupTab } from './ui/setup-tab.tsx'

type Section = 'board' | 'ledger' | 'usage' | 'routing' | 'inbox' | 'setup'
const activeTab = atom<Section>('activeTab', 'board', { persist: 'workspace' })
const workspace = atom<WorkspaceSnapshot | null>(null)
const board = atom<BoardData | null>(null)
const boardLoading = atom(false)
const liveSync = atom<LiveSyncSnapshot | null>(null)
const usage = atom<UsageSnapshot | null>(null)
const ledger = atom<ModelLedgerSummary | null>(null)
const ledgerFilter = atom<ModelLedgerFilter>({})
const ledgerSinceDraft = atom('')
const cooldownMessage = atom<string | null>(null)
const ledgerLoading = atom(false)
const ledgerError = atom<string | null>(null)
let workspaceGeneration = 0
let inboxRequest = 0
let ledgerRequest = 0
const clearingProvider = atom<string | null>(null)
const routingSnapshot = atom<RoutingSnapshot | null>(null)
const routingDraft = atom<RoutingData | null>(null)
const routingConfigDraft = atom<OrcaConfigData | null>(null)
const routingNumDrafts = atom<Record<string, string>>({})
const addModelForm = atom<AddModelFormState>({ orcaAgent: '', modelId: '', alias: '', tier: '2' })
const removeAgent = atom('')
const routingLoading = atom(false)
const routingSaving = atom(false)
const routingSaveMessage = atom<string | null>(null)
const inbox = atom<InboxSnapshot | null>(null)
const includeDecided = atom('includeDecided', true, { persist: 'plugin' })
const inboxLoading = atom(false)
const inboxBusyKey = atom<string | null>(null)
const inboxNotes = atom<Record<string, string>>({})
const inboxRuleWhere = atom<Record<string, string>>({})
const inboxDecisionError = atom<string | null>(null)
const inboxLockedIds = atom<Record<string, boolean>>({})
const initForm = atom<InitInput>({ mode: 'check', folder: '.' })
const activeJobId = atom<string | null>(null)
const jobOutput = atom('')
const lastJob = atom<JobDoneEvent | null>(null)
const bannerMessage = atom<string | null>(null)

function errorMessage(error: unknown): string { return error instanceof Error ? error.message : String(error) }
function run(action: () => Promise<void>): void { void action().catch((error: unknown) => set(bannerMessage, errorMessage(error))) }
async function loadBoard(): Promise<void> {
  const generation = workspaceGeneration
  set(boardLoading, true)
  try {
    const [nextBoard, nextUsage, nextLiveSync] = await Promise.all([plugin.request('board.load', undefined), plugin.request('usage.load', undefined), plugin.request('orca.liveSync', undefined).catch(() => null)])
    if (generation === workspaceGeneration) { set(board, nextBoard); set(usage, nextUsage); set(liveSync, nextLiveSync) }
  } finally { if (generation === workspaceGeneration) set(boardLoading, false) }
}
async function loadLedgerOnly(): Promise<void> {
  const generation = workspaceGeneration
  const request = ++ledgerRequest
  set(ledgerLoading, true); set(ledgerError, null)
  try {
    const result = await plugin.request('ledger.load', read(ledgerFilter))
    if (generation === workspaceGeneration && request === ledgerRequest) set(ledger, result)
  } catch (error) {
    if (generation === workspaceGeneration && request === ledgerRequest) set(ledgerError, errorMessage(error))
  } finally { if (generation === workspaceGeneration && request === ledgerRequest) set(ledgerLoading, false) }
}
function seedNumericDrafts(data: RoutingData | null): Record<string, string> {
  if (!data) return {}
  return {
    quota_cooldown_minutes: String(data.quota_cooldown_minutes),
    auth_cooldown_minutes: String(data.auth_cooldown_minutes),
    worker_timeout_minutes: String(data.worker_timeout_minutes),
    worker_idle_minutes: String(data.worker_idle_minutes),
  }
}
async function loadRouting(): Promise<void> {
  set(routingLoading, true)
  try {
    const result = await plugin.request('routing.load', undefined)
    set(routingSnapshot, result)
    set(routingDraft, result.routing)
    set(routingConfigDraft, result.config)
    set(routingNumDrafts, seedNumericDrafts(result.routing))
  } finally { set(routingLoading, false) }
}
async function loadInbox(manual = false): Promise<void> {
  const generation = workspaceGeneration
  const request = ++inboxRequest
  set(inboxLoading, true)
  try {
    const result = await plugin.request('inbox.load', { includeDecided: read(includeDecided) })
    if (generation !== workspaceGeneration || request !== inboxRequest) return
    if (read(inbox)?.interactive && !result.interactive) {
      throw new Error(result.error || 'Interactive Inbox unavailable. Refresh to retry.')
    }
    set(inbox, result)
    if (manual && result.error === null) {
      set(inboxLockedIds, {})
      set(inboxDecisionError, null)
    }
  } catch (error) {
    if (generation === workspaceGeneration && request === inboxRequest) {
      update(inbox, (previous) => ({
        ...(previous ?? { proposals: [], rules: [], evidence: [] }),
        error: errorMessage(error) || 'Inbox load failed. Refresh to retry.',
      }))
    }
  } finally {
    if (generation === workspaceGeneration && request === inboxRequest) set(inboxLoading, false)
  }
}
function resetWorkspace(): void {
  workspaceGeneration++
  set(inbox, null)
  set(inboxNotes, {})
  set(inboxRuleWhere, {})
  set(inboxBusyKey, null)
  set(inboxDecisionError, null)
  set(inboxLockedIds, {})
  set(ledger, null)
  set(ledgerFilter, {})
  set(ledgerSinceDraft, '')
  set(ledgerError, null)
  set(board, null)
  set(liveSync, null)
  set(usage, null)
  if (read(activeTab) === 'usage') set(activeTab, 'ledger')
}
async function loadActive(): Promise<void> {
  const tab = read(activeTab)
  if (tab === 'board') await loadBoard()
  else if (tab === 'ledger' || tab === 'usage') { if (tab === 'usage') set(activeTab, 'ledger'); await loadLedgerOnly() }
  else if (tab === 'routing') await loadRouting()
  else if (tab === 'inbox') await loadInbox(false)
}
async function loadWorkspaceAndActiveTab(signal: AbortSignal): Promise<void> {
  const generation = workspaceGeneration
  const next = await plugin.request('workspace.info', undefined)
  if (signal.aborted || generation !== workspaceGeneration) return
  resetWorkspace()
  set(workspace, next)
  await loadActive()
}
export function setup(ctx: PanelContext): void {
  if (read(activeTab) === 'usage') set(activeTab, 'ledger')
  ctx.subscriptions.push(plugin.on('workspace.updated', (next) => { resetWorkspace(); set(workspace, next); run(loadActive) }))
  ctx.subscriptions.push(plugin.on('job.progress', (event) => { if (event.jobId === read(activeJobId)) update(jobOutput, (value) => value + event.chunk) }))
  ctx.subscriptions.push(plugin.on('job.done', (event) => {
    if (event.jobId !== read(activeJobId)) return
    set(activeJobId, null); set(lastJob, event)
    if (!read(jobOutput)) set(jobOutput, event.output)
    run(async () => {
      await loadBoard()
    })
  }))
  let refreshTimer: ReturnType<typeof setTimeout> | undefined
  const clearRefresh = () => { if (refreshTimer !== undefined) clearTimeout(refreshTimer); refreshTimer = undefined }
  ctx.signal.addEventListener('abort', clearRefresh, { once: true })
  ctx.subscriptions.push({ dispose: () => { clearRefresh(); ctx.signal.removeEventListener('abort', clearRefresh) } })
  ctx.subscriptions.push(plugin.on('board.refresh', () => {
    if (!read(ctx.visible) || !['board', 'inbox'].includes(read(activeTab))) return
    clearRefresh()
    refreshTimer = setTimeout(() => { refreshTimer = undefined; if (read(ctx.visible) && ['board', 'inbox'].includes(read(activeTab))) run(loadActive) }, 250)
  }))
  ctx.subscriptions.push(plugin.on('board.alert', (event) => set(bannerMessage, event.message)))
  run(() => loadWorkspaceAndActiveTab(ctx.signal))
}
function openFile(path: string): void { run(async () => { const result = await plugin.request('file.open', { path }); if (!result.ok) set(bannerMessage, result.error ?? 'Could not open file') }) }
function focusTerminal(terminalId: string): void { run(async () => { const result = await plugin.request('orca.focusTerminal', { terminalId }); if (!result.ok) set(bannerMessage, result.error ?? 'Could not focus terminal') }) }
function openWorkspace(workspaceId: string): void { run(async () => { const result = await plugin.request('orca.openWorkspace', { workspaceId }); if (!result.ok) set(bannerMessage, result.error ?? 'Could not open workspace') }) }
function clearCooldown(provider: string): void { run(async () => {
  set(clearingProvider, provider)
  set(cooldownMessage, null)
  try {
    const result = await plugin.request('usage.clearCooldown', { provider })
    set(cooldownMessage, result.output || (result.ok ? `Cleared cooldown for ${provider}.` : `Failed to clear ${provider}.`))
    if (!result.ok) set(bannerMessage, result.output)
    set(usage, await plugin.request('usage.load', undefined))
  } finally { set(clearingProvider, null) }
}) }
function saveRouting(): void { run(async () => {
  const draft = read(routingDraft)
  if (!draft) return
  const cfg = read(routingConfigDraft)
  set(routingSaving, true)
  try {
    const result = await plugin.request('routing.save', cfg ? { routing: draft, config: cfg } : { routing: draft })
    set(routingSaveMessage, result.ok ? 'Routing saved' : result.error ?? 'Save failed')
    if (result.ok) await loadRouting()
  } finally { set(routingSaving, false) }
}) }
function commitRouting(nextRouting: RoutingData, nextConfig: OrcaConfigData, successMessage: string): void { run(async () => {
  set(routingSaving, true)
  try {
    const result = await plugin.request('routing.save', { routing: nextRouting, config: nextConfig })
    set(routingSaveMessage, result.ok ? successMessage : result.error ?? 'Save failed')
    if (result.ok) await loadRouting()
  } finally { set(routingSaving, false) }
}) }
function submitDecision(lockKey: string, request: () => Promise<{ ok: boolean; output: string }>): void {
  if (read(inboxLoading) || read(inbox)?.error !== null || read(inboxBusyKey) !== null || read(inboxLockedIds)[lockKey]) return
  run(async () => {
    const generation = workspaceGeneration
    set(inboxBusyKey, lockKey)
    try {
      const result = await request()
      if (generation !== workspaceGeneration) return
      if (!result.ok) {
        set(inboxDecisionError, result.output || 'Decision failed. Refresh and retry.')
        update(inboxLockedIds, (curr) => ({ ...curr, [lockKey]: true }))
        return
      }
      await Promise.all([loadInbox(false), loadBoard()])
    } catch (error) {
      if (generation !== workspaceGeneration) return
      set(inboxDecisionError, errorMessage(error))
      update(inboxLockedIds, (curr) => ({ ...curr, [lockKey]: true }))
    } finally {
      if (generation === workspaceGeneration) set(inboxBusyKey, null)
    }
  })
}
function decideProposal(input: ProposalDecideInput): void {
  submitDecision(input.interactive?.itemId ?? input.id, () => plugin.request('inbox.decideProposal', input))
}
function decideRule(input: LearnedRuleDecideInput): void {
  submitDecision(input.interactive?.itemId ?? input.kind, () => plugin.request('inbox.decideRule', input))
}
function startJob(start: () => Promise<JobStartResult>): void { run(async () => { const result = await start(); set(activeJobId, result.jobId); set(jobOutput, ''); set(lastJob, null) }) }
function changeTab(value: string): void {
  if (value !== 'board' && value !== 'ledger' && value !== 'routing' && value !== 'inbox' && value !== 'setup') return
  set(activeTab, value); run(loadActive)
}

function formatRate(passed: number, failed: number): string {
  const total = passed + failed
  return total > 0 ? `${Math.round((100 * passed) / total)}%` : '—'
}
function formatFirstPass(passed: number, judged: number): string {
  return judged > 0 ? `${passed}/${judged} (${Math.round((100 * passed) / judged)}%)` : `${passed}/${judged} (—)`
}
function formatSeconds(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return '—'
  if (value === 0) return '0s'
  if (value < 1) return `${Number(value.toFixed(1))}s`
  const total = Math.round(value)
  if (total < 60) return `${total}s`
  const mins = Math.floor(total / 60)
  const rem = total % 60
  return rem > 0 ? `${mins}m${String(rem).padStart(2, '0')}s` : `${mins}m`
}
function formatTokens(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return '—'
  return Math.round(value).toLocaleString('en-US')
}
function formatUsd(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return '—'
  if (value === 0) return '$0.00'
  return value < 0.01 ? `$${value.toFixed(4)}` : `$${value.toFixed(2)}`
}
function groupHistoryByTicket(history: LedgerRun[]): Array<[string, LedgerRun[]]> {
  const byTicket = new Map<string, LedgerRun[]>()
  for (const entry of history) {
    const list = byTicket.get(entry.ticket)
    if (list) list.push(entry)
    else byTicket.set(entry.ticket, [entry])
  }
  return Array.from(byTicket.entries())
}

function attemptLabel(entry: LedgerRun): string {
  if (entry.role !== 'implement') return `Attempt #${entry.attempt}`
  const judged = ['passed', 'gate_failed', 'verify_failed'].includes(entry.outcome)
  const retry = entry.attempt > 1 || (!entry.firstAttempt && (judged || entry.failures > 0))
  return retry ? 'Rework' : 'Initial'
}

function LedgerTab() {
  const data = read(ledger)
  const filter = read(ledgerFilter)
  const loading = read(ledgerLoading)
  const error = read(ledgerError) ?? data?.error ?? null
  const changeFilter = (next: ModelLedgerFilter) => {
    const clean: ModelLedgerFilter = {}
    if (next.role) clean.role = next.role
    if (next.since && next.since.trim()) clean.since = next.since.trim()
    set(ledgerFilter, clean)
    set(ledger, null)
    run(loadLedgerOnly)
  }
  const applySince = () => changeFilter({ ...filter, since: read(ledgerSinceDraft).trim() || undefined })
  const groupedHistory = data?.history ? groupHistoryByTicket(data.history) : null
  const totalLabel = filter.role || filter.since ? 'Filtered subtotal' : 'Total time'

  return (
    <Stack gap="md">
      <Row gap="sm" align="end" wrap>
        <Select
          label="Role"
          value={filter.role ?? 'all'}
          options={[
            { value: 'all', label: 'All' },
            { value: 'review', label: 'Review' },
            { value: 'implement', label: 'Implement' },
            { value: 'audit', label: 'Audit' },
          ]}
          onChange={(value) => changeFilter({ ...filter, role: value === 'review' || value === 'implement' || value === 'audit' ? value : undefined })}
        />
        <Input
          label="Since"
          placeholder="YYYY-MM-DD"
          value={read(ledgerSinceDraft)}
          onChange={(value) => set(ledgerSinceDraft, value)}
          onSubmit={applySince}
        />
        <Button size="sm" variant="outline" disabled={loading} onPress={applySince}>Apply</Button>
        <Button size="sm" variant="outline" icon="refresh" disabled={loading} onPress={() => run(loadLedgerOnly)}>Refresh</Button>
      </Row>

      {loading ? <Spinner label="Loading ledger" /> : null}
      {error ? (
        <Card title="Ledger Error"><Text tone="danger">{error}</Text></Card>
      ) : null}

      {data && data.rows.length === 0 ? (
        <Card title="Model Overview">
          <EmptyState title="No ledger runs found" description="No runs matched the current filters." icon="bar-chart-3" />
        </Card>
      ) : null}

      {data?.rows.map((row) => {
        const reviewCount = row.reviewRuns ?? ((row.reviewOk ?? 0) + (row.reviewNeedsWork ?? 0))
        const implCount = row.implRuns ?? (row.implPassed + row.implFailed)
        const auditCount = row.auditRuns ?? (row.auditPassed + row.auditFailed)
        const implVerdicts = row.implPassed + row.implFailed
        const m = row.metrics
        const problemsText = Object.entries(row.problems).map(([key, value]) => `${key}: ${value}`).join(', ') || 'none'
        return (
          <Card key={`${row.provider}:${row.agent}:${row.model}`} title={row.model}>
            <Stack gap="xs">
              <Text size="sm" weight="medium">
                {`${row.runs} ${row.runs === 1 ? 'run' : 'runs'} · Review ${reviewCount} / Impl ${implCount} / Audit ${auditCount}`}
              </Text>
              <Text size="sm">
                {`Total time: ${formatSeconds(m?.totalSeconds)} · Verdict median: ${formatSeconds(row.medianSeconds)}`}
              </Text>
              <Text size="sm">
                {`Tokens: ${formatTokens(m?.totalTokens)} (${m ? `${m.tokenRuns}/${row.runs} runs` : 'unavailable'}) · USD: ${formatUsd(m?.costUsd)} (${m ? `${m.costRuns}/${row.runs} runs` : 'unavailable'})`}
              </Text>
              <Text muted size="sm">{`Problems: ${problemsText}`}</Text>
              <Collapsible title="Implementation">
                <Stack gap="xs">
                  <Text size="sm">{`Gate: ${row.implPassed} passed, ${row.implFailed} failed (${formatRate(row.implPassed, row.implFailed)})`}</Text>
                  <Text size="sm">{`Audits of own work: ${m ? `${m.auditedPassed} passed, ${m.auditedFailed} failed (${formatRate(m.auditedPassed, m.auditedFailed)})` : '—'}`}</Text>
                  <Text size="sm">{`First pass: ${m ? formatFirstPass(m.firstPass, m.firstJudged) : '—'}`}</Text>
                  <Text size="sm">{`Impl median: ${formatSeconds(m?.implMedianSeconds)} · P90: ${formatSeconds(m?.implP90Seconds)}`}</Text>
                  <Text size="sm">{`Median tokens/impl: ${formatTokens(m?.implMedianTokens)} (${m ? `${m.implTokenRuns}/${implVerdicts} runs` : 'unavailable'})`}</Text>
                  <Text size="sm">{`Cost/impl: ${formatUsd(m?.implCostPerRun)} (${m ? `${m.implCostRuns}/${implVerdicts} runs` : 'unavailable'})`}</Text>
                  {!m ? <Text muted size="sm">Detailed metrics unavailable for legacy summary.</Text> : null}
                </Stack>
              </Collapsible>
            </Stack>
          </Card>
        )
      })}

      <Card title="History">
        <Stack gap="md">
          {groupedHistory === null ? (
            <Text muted size="sm">History unavailable for legacy summary.</Text>
          ) : groupedHistory.length === 0 ? (
            <Text muted size="sm">No run history recorded.</Text>
          ) : (
            groupedHistory.map(([ticket, runs]) => {
              const secValues = runs.map((entry) => entry.seconds).filter((v): v is number => v != null && Number.isFinite(v))
              const tokValues = runs.map((entry) => entry.usage?.total).filter((v): v is number => v != null && Number.isFinite(v))
              const costValues = runs.map((entry) => entry.usage?.costUsd).filter((v): v is number => v != null && Number.isFinite(v))
              const totalSec = secValues.length > 0 ? secValues.reduce((sum, v) => sum + v, 0) : null
              const totalTok = tokValues.length > 0 ? tokValues.reduce((sum, v) => sum + v, 0) : null
              const totalCost = costValues.length > 0 ? costValues.reduce((sum, v) => sum + v, 0) : null
              return (
                <Stack key={ticket} gap="xs">
                  <Row gap="xs" align="center" justify="between" wrap>
                    <Text weight="semibold">{ticket}</Text>
                    <Badge tone="neutral">{`${runs.length} ${runs.length === 1 ? 'run' : 'runs'}`}</Badge>
                  </Row>
                  <Text muted size="sm">
                    {`${totalLabel}: ${formatSeconds(totalSec)} (${secValues.length}/${runs.length}) · Tokens: ${formatTokens(totalTok)} (${tokValues.length}/${runs.length}) · USD: ${formatUsd(totalCost)} (${costValues.length}/${runs.length})`}
                  </Text>
                  {runs.map((entry) => (
                    <Collapsible
                      key={entry.run}
                      title={`${entry.role} · ${entry.model} · ${attemptLabel(entry)} · ${entry.outcome}`}
                    >
                      <Stack gap="xs">
                        <Text size="sm">{`Effort: ${entry.effort || '—'} · Attempt #${entry.attempt}`}</Text>
                        <Text size="sm">{`Duration: ${formatSeconds(entry.seconds)} · Outcome: ${entry.outcome} · Audit: ${entry.auditOutcome ?? '—'}`}</Text>
                        {entry.usage ? (
                          <Text size="sm">
                            {`Usage (${entry.usage.source}): Input ${formatTokens(entry.usage.input)} · Cached ${formatTokens(entry.usage.cached)} · Output ${formatTokens(entry.usage.output)} · Total ${formatTokens(entry.usage.total)} · USD ${formatUsd(entry.usage.costUsd)}`}
                          </Text>
                        ) : (
                          <Text muted size="sm">Usage: unavailable</Text>
                        )}
                      </Stack>
                    </Collapsible>
                  ))}
                </Stack>
              )
            })
          )}
        </Stack>
      </Card>
    </Stack>
  )
}

export default function Panel() {
  const ws = read(workspace)
  const banner = read(bannerMessage)
  const currentBoard = read(board)
  const selectedTab = read(activeTab) === 'usage' ? 'ledger' : read(activeTab)
  return <Stack gap="md">
    <Row gap="sm" align="center" wrap><Heading level={2}>{ws?.name ?? 'Orca AI-DLC'}</Heading>{ws?.branch && ws.branch !== ws.name ? <Badge>{ws.branch}</Badge> : null}<Badge tone={ws?.isLocal === false ? 'warning' : ws?.hasAidlc ? 'success' : 'neutral'}>{ws?.isLocal === false ? 'Remote' : ws?.hasAidlc ? 'AI-DLC' : 'Not initialized'}</Badge><IconButton icon="refresh" label="Refresh" onPress={() => run(loadActive)} /></Row>
    {currentBoard && currentBoard.tickets.length > 0 ? <Stack gap="xs"><Progress label="Batch progress" value={Math.round(100 * currentBoard.counts.done / currentBoard.tickets.length)} /><Text size="sm">{`${currentBoard.counts.done}/${currentBoard.tickets.length} done · ${currentBoard.counts.running} running · ${currentBoard.counts.needs_you} needs you`}</Text></Stack> : null}
    {ws?.notice || banner ? <Callout tone={ws?.isLocal === false ? "warning" : "accent"} title="Notice" icon="info"><Stack gap="sm">{ws?.notice ? <Text>{ws.notice}</Text> : null}{banner ? <Row gap="sm" align="center" justify="between"><Text>{banner}</Text><Button size="xs" onPress={() => set(bannerMessage, null)}>Dismiss</Button></Row> : null}</Stack></Callout> : null}
    <Tabs label="Orca AI-DLC sections" value={selectedTab} onChange={changeTab}>
      <Tab value="board" icon="layers" label="Board"><BoardTab liveSync={read(liveSync)} accounts={read(usage)?.accounts ?? []} onFocusTerminal={focusTerminal} onOpenWorkspace={openWorkspace} onOpenInbox={() => changeTab('inbox')} board={read(board)} cooldowns={read(usage)?.cooldowns ?? []} cooldownMessage={read(cooldownMessage)} clearingProvider={read(clearingProvider)} loading={read(boardLoading)} onRefresh={() => run(loadBoard)} onOpenFile={openFile} onClearCooldown={clearCooldown} /></Tab>
      <Tab value="ledger" icon="bar-chart-3" label="Model Ledger"><LedgerTab /></Tab>
      <Tab value="routing" icon="settings" label="Routing"><RoutingTab snapshot={read(routingSnapshot)} draft={read(routingDraft)} configDraft={read(routingConfigDraft)} numericDrafts={read(routingNumDrafts)} addModelForm={read(addModelForm)} removeAgent={read(removeAgent)} loading={read(routingLoading)} saving={read(routingSaving)} saveMessage={read(routingSaveMessage)} onChangeDraft={(next) => set(routingDraft, next)} onChangeConfigDraft={(next) => set(routingConfigDraft, next)} onChangeNumericDraft={(key, value) => update(routingNumDrafts, (curr) => ({ ...curr, [key]: value }))} onChangeAddModelForm={(next) => set(addModelForm, next)} onChangeRemoveAgent={(agent) => set(removeAgent, agent)} onCommitRouting={commitRouting} onSyncNotice={(msg) => set(routingSaveMessage, msg)} onSave={saveRouting} onReload={() => run(loadRouting)} /></Tab>
      <Tab value="inbox" icon="bell" label="Inbox"><InboxTab inbox={read(inbox)} includeDecided={read(includeDecided)} loading={read(inboxLoading)} busyKey={read(inboxBusyKey)} notes={read(inboxNotes)} ruleWhere={read(inboxRuleWhere)} decisionError={read(inboxDecisionError)} lockedKeys={read(inboxLockedIds)} onToggleIncludeDecided={(next) => { set(includeDecided, next); run(() => loadInbox(false)) }} onNoteChange={(key, value) => update(inboxNotes, (current) => ({ ...current, [key]: value }))} onRuleWhereChange={(key, value) => update(inboxRuleWhere, (current) => ({ ...current, [key]: value }))} onDecideProposal={decideProposal} onDecideRule={decideRule} onOpenFile={openFile} onRefresh={() => run(() => loadInbox(true))} /></Tab>
      <Tab value="setup" icon="wrench" label="Setup"><SetupTab workspacePath={ws?.path ?? null} hasAidlc={ws?.hasAidlc ?? false} initForm={read(initForm)} jobRunning={read(activeJobId) !== null} jobOutput={read(jobOutput)} lastJob={read(lastJob)} onInitFormChange={(next) => set(initForm, next)} onRunInit={() => startJob(() => plugin.request('ops.init', read(initForm)))} onOpenFile={openFile} /></Tab>
    </Tabs>
  </Stack>
}
