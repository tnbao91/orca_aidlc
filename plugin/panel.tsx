import { atom, read, set, update, plugin, Stack, Row, Text, Heading, Badge, Card, Tabs, Tab, Button, type PanelContext } from 'orca'
import type {
  WorkspaceSnapshot, BoardData, UsageSnapshot, ModelLedgerSummary, ModelLedgerFilter,
  RoutingSnapshot, RoutingData, OrcaConfigData, InboxSnapshot, InitInput, UpgradePlanResult,
  BisectInput, JobDoneEvent, JobStartResult, ProposalDecideInput, LearnedRuleDecideInput,
} from './protocol.ts'
import { BoardTab } from './ui/board-tab.tsx'
import { UsageTab } from './ui/usage-tab.tsx'
import { RoutingTab, type AddModelFormState } from './ui/routing-tab.tsx'
import { InboxTab } from './ui/inbox-tab.tsx'
import { SetupTab } from './ui/setup-tab.tsx'

type Section = 'board' | 'usage' | 'routing' | 'inbox' | 'setup'
const activeTab = atom<Section>('board')
const workspace = atom<WorkspaceSnapshot | null>(null)
const board = atom<BoardData | null>(null)
const boardLoading = atom(false)
const usage = atom<UsageSnapshot | null>(null)
const ledger = atom<ModelLedgerSummary | null>(null)
const ledgerFilter = atom<ModelLedgerFilter>({})
const ledgerSinceDraft = atom('')
const showUninstalled = atom(false)
const cooldownMessage = atom<string | null>(null)
const usageLoading = atom(false)
const clearingProvider = atom<string | null>(null)
const routingSnapshot = atom<RoutingSnapshot | null>(null)
const routingDraft = atom<RoutingData | null>(null)
const routingConfigDraft = atom<OrcaConfigData | null>(null)
const routingNumDrafts = atom<Record<string, string>>({})
const addModelForm = atom<AddModelFormState>({ orcaAgent: '', modelId: '', alias: '', tier: '2' })
const routingLoading = atom(false)
const routingSaving = atom(false)
const routingSaveMessage = atom<string | null>(null)
const inbox = atom<InboxSnapshot | null>(null)
const includeDecided = atom(true)
const inboxLoading = atom(false)
const inboxBusyKey = atom<string | null>(null)
const inboxNotes = atom<Record<string, string>>({})
const inboxRuleWhere = atom<Record<string, string>>({})
const initForm = atom<InitInput>({ mode: 'check', folder: '.' })
const upgradePlan = atom<UpgradePlanResult | null>(null)
const upgradePlanLoading = atom(false)
const bisectForm = atom<BisectInput>({ cmd: '' })
const activeJobId = atom<string | null>(null)
const jobOutput = atom('')
const lastJob = atom<JobDoneEvent | null>(null)
const bannerMessage = atom<string | null>(null)

function errorMessage(error: unknown): string { return error instanceof Error ? error.message : String(error) }
function run(action: () => Promise<void>): void { void action().catch((error: unknown) => set(bannerMessage, errorMessage(error))) }
async function loadBoard(): Promise<void> {
  set(boardLoading, true)
  try { set(board, await plugin.request('board.load', undefined)) } finally { set(boardLoading, false) }
}
async function loadLedgerOnly(): Promise<void> {
  set(usageLoading, true)
  try { set(ledger, await plugin.request('ledger.load', read(ledgerFilter))) } finally { set(usageLoading, false) }
}
async function loadUsage(): Promise<void> {
  set(usageLoading, true)
  try {
    const [nextUsage, nextLedger] = await Promise.all([
      plugin.request('usage.load', undefined),
      plugin.request('ledger.load', read(ledgerFilter)),
    ])
    set(usage, nextUsage); set(ledger, nextLedger)
  } finally { set(usageLoading, false) }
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
async function loadInbox(): Promise<void> {
  set(inboxLoading, true)
  try { set(inbox, await plugin.request('inbox.load', { includeDecided: read(includeDecided) })) } finally { set(inboxLoading, false) }
}
async function loadActive(): Promise<void> {
  const tab = read(activeTab)
  if (tab === 'board') await loadBoard()
  else if (tab === 'usage') await loadUsage()
  else if (tab === 'routing') await loadRouting()
  else if (tab === 'inbox') await loadInbox()
}
async function loadWorkspaceAndActiveTab(signal: AbortSignal): Promise<void> {
  const next = await plugin.request('workspace.info', undefined)
  if (signal.aborted) return
  set(workspace, next)
  await loadActive()
}
export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(plugin.on('workspace.updated', (next) => { set(workspace, next); run(loadActive) }))
  ctx.subscriptions.push(plugin.on('job.progress', (event) => { if (event.jobId === read(activeJobId)) update(jobOutput, (value) => value + event.chunk) }))
  ctx.subscriptions.push(plugin.on('job.done', (event) => {
    if (event.jobId !== read(activeJobId)) return
    set(activeJobId, null); set(lastJob, event)
    if (!read(jobOutput)) set(jobOutput, event.output)
    run(async () => {
      await loadBoard()
      if (event.kind === 'upgrade_apply') set(upgradePlan, await plugin.request('ops.upgradePlan', { diff: false }))
    })
  }))
  ctx.subscriptions.push(plugin.on('board.alert', (event) => set(bannerMessage, event.message)))
  run(() => loadWorkspaceAndActiveTab(ctx.signal))
}
function openFile(path: string): void { run(async () => { const result = await plugin.request('file.open', { path }); if (!result.ok) set(bannerMessage, result.error ?? 'Could not open file') }) }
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
function decideProposal(input: ProposalDecideInput): void { run(async () => {
  set(inboxBusyKey, input.id)
  try { const result = await plugin.request('inbox.decideProposal', input); if (!result.ok) set(bannerMessage, result.output); await Promise.all([loadInbox(), loadBoard()]) } finally { set(inboxBusyKey, null) }
}) }
function decideRule(input: LearnedRuleDecideInput): void { run(async () => {
  set(inboxBusyKey, input.kind)
  try { const result = await plugin.request('inbox.decideRule', input); if (!result.ok) set(bannerMessage, result.output); await Promise.all([loadInbox(), loadBoard()]) } finally { set(inboxBusyKey, null) }
}) }
function startJob(start: () => Promise<JobStartResult>): void { run(async () => { const result = await start(); set(activeJobId, result.jobId); set(jobOutput, ''); set(lastJob, null) }) }
function changeTab(value: string): void {
  if (value !== 'board' && value !== 'usage' && value !== 'routing' && value !== 'inbox' && value !== 'setup') return
  set(activeTab, value); run(loadActive)
}
export default function Panel() {
  const ws = read(workspace)
  const banner = read(bannerMessage)
  return <Stack gap="md">
    <Row gap="sm" align="center" wrap><Heading level={1}>{ws?.name ?? 'Orca AI-DLC'}</Heading>{ws?.branch && ws.branch !== ws.name ? <Badge>{ws.branch}</Badge> : null}<Badge tone={ws?.isLocal === false ? 'warning' : ws?.hasAidlc ? 'success' : 'neutral'}>{ws?.isLocal === false ? 'Remote' : ws?.hasAidlc ? 'AI-DLC' : 'Not initialized'}</Badge></Row>
    {ws?.notice || banner ? <Card title="Notice"><Stack gap="sm">{ws?.notice ? <Text>{ws.notice}</Text> : null}{banner ? <Row gap="sm" align="center" justify="between"><Text>{banner}</Text><Button size="xs" onPress={() => set(bannerMessage, null)}>Dismiss</Button></Row> : null}</Stack></Card> : null}
    <Tabs label="Orca AI-DLC sections" value={read(activeTab)} onChange={changeTab}>
      <Tab value="board" label="Board"><BoardTab board={read(board)} loading={read(boardLoading)} onRefresh={() => run(loadBoard)} onOpenFile={openFile} /></Tab>
      <Tab value="usage" label="Usage & Models"><UsageTab usage={read(usage)} ledger={read(ledger)} filter={read(ledgerFilter)} sinceDraft={read(ledgerSinceDraft)} showUninstalled={read(showUninstalled)} cooldownMessage={read(cooldownMessage)} loading={read(usageLoading)} clearingProvider={read(clearingProvider)} onRefresh={() => run(loadUsage)} onClearCooldown={clearCooldown} onFilterChange={(next) => { set(ledgerFilter, next); run(loadLedgerOnly) }} onSinceDraftChange={(val) => set(ledgerSinceDraft, val)} onToggleShowUninstalled={(next) => set(showUninstalled, next)} /></Tab>
      <Tab value="routing" label="Routing"><RoutingTab snapshot={read(routingSnapshot)} draft={read(routingDraft)} configDraft={read(routingConfigDraft)} numericDrafts={read(routingNumDrafts)} addModelForm={read(addModelForm)} loading={read(routingLoading)} saving={read(routingSaving)} saveMessage={read(routingSaveMessage)} onChangeDraft={(next) => set(routingDraft, next)} onChangeConfigDraft={(next) => set(routingConfigDraft, next)} onChangeNumericDraft={(key, value) => update(routingNumDrafts, (curr) => ({ ...curr, [key]: value }))} onChangeAddModelForm={(next) => set(addModelForm, next)} onSyncNotice={(msg) => set(routingSaveMessage, msg)} onSave={saveRouting} onReload={() => run(loadRouting)} /></Tab>
      <Tab value="inbox" label="Inbox"><InboxTab inbox={read(inbox)} includeDecided={read(includeDecided)} loading={read(inboxLoading)} busyKey={read(inboxBusyKey)} notes={read(inboxNotes)} ruleWhere={read(inboxRuleWhere)} onToggleIncludeDecided={(next) => { set(includeDecided, next); run(loadInbox) }} onNoteChange={(key, value) => update(inboxNotes, (current) => ({ ...current, [key]: value }))} onRuleWhereChange={(key, value) => update(inboxRuleWhere, (current) => ({ ...current, [key]: value }))} onDecideProposal={decideProposal} onDecideRule={decideRule} onOpenFile={openFile} onRefresh={() => run(loadInbox)} /></Tab>
      <Tab value="setup" label="Setup & Upgrade"><SetupTab workspacePath={ws?.path ?? null} hasAidlc={ws?.hasAidlc ?? false} initForm={read(initForm)} upgradePlan={read(upgradePlan)} bisectForm={read(bisectForm)} jobRunning={read(activeJobId) !== null || read(upgradePlanLoading)} jobOutput={read(jobOutput)} lastJob={read(lastJob)} onInitFormChange={(next) => set(initForm, next)} onRunInit={() => startJob(() => plugin.request('ops.init', read(initForm)))} onRunUpgradePlan={(diff) => run(async () => { set(upgradePlanLoading, true); try { set(upgradePlan, await plugin.request('ops.upgradePlan', { diff }, { timeoutMs: 120_000 })) } finally { set(upgradePlanLoading, false) } })} onRunUpgradeApply={() => startJob(() => plugin.request('ops.upgradeApply', undefined))} onBisectFormChange={(next) => set(bisectForm, next)} onRunBisect={() => startJob(() => plugin.request('ops.bisect', read(bisectForm)))} onOpenFile={openFile} /></Tab>
    </Tabs>
  </Stack>
}
