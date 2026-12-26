import { atom, read, set, update, plugin, Stack, Row, Text, Heading, Badge, Callout, IconButton, Progress, Tabs, Tab, Button, type PanelContext } from 'orca'
import type {
  WorkspaceSnapshot, BoardData, UsageSnapshot, ModelLedgerSummary, ModelLedgerFilter,
  RoutingPanelSnapshot, RoutingData, RoutingSaveInput, OrcaConfigData, InboxSnapshot, InitInput,
  BisectInput, UpgradePlanResult, JobDoneEvent, JobStartResult, ProposalDecideInput, LearnedRuleDecideInput, LiveSyncSnapshot,
} from './protocol.ts'
import { BoardTab } from './ui/board-tab.tsx'
import { RoutingTab, type AddModelFormState } from './ui/routing-tab.tsx'
import { InboxTab } from './ui/inbox-tab.tsx'
import { LedgerTab } from './ui/ledger-tab.tsx'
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
let workspaceRequest = 0
let boardRequest = 0
let inboxRequest = 0
let ledgerRequest = 0
let routingRequest = 0
const clearingProvider = atom<string | null>(null)
const routingSnapshot = atom<RoutingPanelSnapshot | null>(null)
const routingDraft = atom<RoutingData | null>(null)
const routingConfigDraft = atom<OrcaConfigData | null>(null)
const routingNumDrafts = atom<Record<string, string>>({})
const emptyAddModelForm: AddModelFormState = { orcaAgent: '', modelId: '', alias: '', tier: '2' }
const addModelForm = atom(emptyAddModelForm)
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
const upgradePlan = atom<UpgradePlanResult | null>(null)
const upgradeLoading = atom(false)
const bisectForm = atom<BisectInput>({ cmd: '', setup: '' })
const activeJobId = atom<string | null>(null)
const jobOutput = atom('')
const lastJob = atom<JobDoneEvent | null>(null)
const bannerMessage = atom<string | null>(null)

function errorMessage(error: unknown): string { return error instanceof Error ? error.message : String(error) }
function run(action: () => Promise<void>): void { void action().catch((error: unknown) => set(bannerMessage, errorMessage(error))) }
function sameWorkspace(current: WorkspaceSnapshot | null, next: WorkspaceSnapshot): boolean {
  return current !== null && current.workspaceId === next.workspaceId && current.path === next.path &&
    current.branch === next.branch && current.hostId === next.hostId
}
async function loadBoard(): Promise<void> {
  const generation = workspaceGeneration
  const request = ++boardRequest
  const contextRequest = read(workspace) ? ++workspaceRequest : workspaceRequest
  const current = () => generation === workspaceGeneration && request === boardRequest
  set(boardLoading, true)
  try {
    const [nextBoard, nextUsage, nextLiveSync] = await Promise.all([plugin.request('board.load', undefined), plugin.request('usage.load', undefined), plugin.request('orca.liveSync', undefined).catch(() => null)])
    if (!current()) return
    if (contextRequest === workspaceRequest && sameWorkspace(read(workspace), nextBoard.workspace)) set(workspace, nextBoard.workspace)
    set(board, nextBoard); set(usage, nextUsage); set(liveSync, nextLiveSync)
  } finally { if (current()) set(boardLoading, false) }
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
function clearRoutingDraft(): void {
  set(routingSnapshot, null)
  set(routingDraft, null)
  set(routingConfigDraft, null)
  set(routingNumDrafts, {})
}
async function loadRouting(): Promise<void> {
  const generation = workspaceGeneration
  const request = ++routingRequest
  const current = () => generation === workspaceGeneration && request === routingRequest
  clearRoutingDraft()
  set(routingLoading, true)
  try {
    const result = await plugin.request('routing.load', undefined)
    if (!current()) return
    if (result.error !== null) throw new Error(result.error)
    const ws = read(workspace)
    if (result.routing && (!ws?.isLocal || !result.identity || result.identity.path !== ws.path || result.identity.branch !== ws.branch)) {
      throw new Error('Workspace context changed or is unavailable. Reload Routing to retry.')
    }
    set(routingSnapshot, result)
    set(routingDraft, result.routing)
    set(routingConfigDraft, result.config)
    set(routingNumDrafts, seedNumericDrafts(result.routing))
  } catch (error) {
    if (current()) set(routingSnapshot, { routing: null, config: null, installed: [], error: errorMessage(error), identity: null })
  } finally { if (current()) set(routingLoading, false) }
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
  clearRoutingDraft()
  set(addModelForm, emptyAddModelForm)
  set(removeAgent, '')
  set(routingLoading, false)
  set(routingSaving, false)
  set(routingSaveMessage, null)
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
  set(upgradePlan, null)
  set(upgradeLoading, false)
  set(bisectForm, { cmd: '', setup: '' })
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
  else if (tab === 'setup') await refreshWorkspace()
}
async function refreshWorkspace(signal?: AbortSignal): Promise<boolean> {
  const generation = workspaceGeneration
  const request = ++workspaceRequest
  const next = await plugin.request('workspace.info', undefined)
  if (signal?.aborted || generation !== workspaceGeneration || request !== workspaceRequest) return false
  if (!sameWorkspace(read(workspace), next)) resetWorkspace()
  set(workspace, next)
  return true
}
export function setup(ctx: PanelContext): void {
  if (read(activeTab) === 'usage') set(activeTab, 'ledger')
  ctx.subscriptions.push(plugin.on('workspace.updated', (next) => {
    resetWorkspace(); set(workspace, next)
    if (read(activeTab) !== 'setup') run(loadActive)
  }))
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
  run(async () => { if (await refreshWorkspace(ctx.signal) && read(activeTab) !== 'setup') await loadActive() })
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
async function submitRouting(input: RoutingSaveInput, successMessage: string): Promise<void> {
  const identity = read(routingSnapshot)?.identity
  if (!identity || !read(routingDraft) || read(routingSaving) || read(routingLoading)) return
  const generation = workspaceGeneration
  const request = routingRequest
  const current = () => generation === workspaceGeneration && request === routingRequest
  set(routingSaving, true)
  try {
    const result = await plugin.request('routing.save', { ...input, identity })
    if (!current()) return
    set(routingSaveMessage, result.ok ? successMessage : result.error ?? 'Save failed')
    if (result.ok) await loadRouting()
  } catch (error) {
    if (current()) set(routingSaveMessage, errorMessage(error))
  } finally { if (generation === workspaceGeneration) set(routingSaving, false) }
}
function saveRouting(): void {
  const routing = read(routingDraft)
  const config = read(routingConfigDraft)
  if (routing) void submitRouting(config ? { routing, config } : { routing }, 'Routing saved')
}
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
function checkUpgrade(): void { run(async () => {
  const generation = workspaceGeneration
  set(upgradeLoading, true)
  try { const result = await plugin.request('ops.upgradePlan', { diff: true }); if (generation === workspaceGeneration) set(upgradePlan, result) }
  finally { if (generation === workspaceGeneration) set(upgradeLoading, false) }
}) }
function changeTab(value: string): void {
  if (value !== 'board' && value !== 'ledger' && value !== 'routing' && value !== 'inbox' && value !== 'setup') return
  set(activeTab, value); run(loadActive)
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
      <Tab value="ledger" icon="bar-chart-3" label="Model Ledger"><LedgerTab data={read(ledger)} filter={read(ledgerFilter)} sinceDraft={read(ledgerSinceDraft)} loading={read(ledgerLoading)} error={read(ledgerError)} onFilter={(filter) => { set(ledgerFilter, filter); set(ledger, null); run(loadLedgerOnly) }} onSinceDraft={(value) => set(ledgerSinceDraft, value)} onRefresh={() => run(loadLedgerOnly)} /></Tab>
      <Tab value="routing" icon="settings" label="Routing"><RoutingTab snapshot={read(routingSnapshot)} draft={read(routingDraft)} configDraft={read(routingConfigDraft)} numericDrafts={read(routingNumDrafts)} addModelForm={read(addModelForm)} removeAgent={read(removeAgent)} loading={read(routingLoading)} saving={read(routingSaving)} saveMessage={read(routingSaveMessage)} onChangeDraft={(next) => set(routingDraft, next)} onChangeConfigDraft={(next) => set(routingConfigDraft, next)} onChangeNumericDraft={(key, value) => update(routingNumDrafts, (curr) => ({ ...curr, [key]: value }))} onChangeAddModelForm={(next) => set(addModelForm, next)} onChangeRemoveAgent={(agent) => set(removeAgent, agent)} onCommitRouting={(routing, config, message) => void submitRouting({ routing, config }, message)} onSyncNotice={(msg) => set(routingSaveMessage, msg)} onSave={saveRouting} onReload={() => run(loadRouting)} /></Tab>
      <Tab value="inbox" icon="bell" label="Inbox"><InboxTab inbox={read(inbox)} includeDecided={read(includeDecided)} loading={read(inboxLoading)} busyKey={read(inboxBusyKey)} notes={read(inboxNotes)} ruleWhere={read(inboxRuleWhere)} decisionError={read(inboxDecisionError)} lockedKeys={read(inboxLockedIds)} onToggleIncludeDecided={(next) => { set(includeDecided, next); run(() => loadInbox(false)) }} onNoteChange={(key, value) => update(inboxNotes, (current) => ({ ...current, [key]: value }))} onRuleWhereChange={(key, value) => update(inboxRuleWhere, (current) => ({ ...current, [key]: value }))} onDecideProposal={decideProposal} onDecideRule={decideRule} onOpenFile={openFile} onRefresh={() => run(() => loadInbox(true))} /></Tab>
      <Tab value="setup" icon="wrench" label="Setup"><SetupTab workspacePath={ws?.path ?? null} hasAidlc={ws?.hasAidlc ?? false} initForm={read(initForm)} jobRunning={read(activeJobId) !== null} jobOutput={read(jobOutput)} lastJob={read(lastJob)} upgradePlan={read(upgradePlan)} upgradeLoading={read(upgradeLoading)} bisectForm={read(bisectForm)} onCheckUpgrade={checkUpgrade} onApplyUpgrade={() => startJob(() => plugin.request('ops.upgradeApply', {}))} onBisectFormChange={(next) => set(bisectForm, next)} onRunBisect={() => startJob(() => plugin.request('ops.bisect', read(bisectForm)))} onInitFormChange={(next) => set(initForm, next)} onRunInit={() => startJob(() => plugin.request('ops.init', read(initForm)))} onOpenFile={openFile} /></Tab>
    </Tabs>
  </Stack>
}
