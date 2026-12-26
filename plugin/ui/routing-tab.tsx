import {
  Badge, Box, Button, Callout, Card, Collapsible, EmptyState, Grid, Input, Row, Select, Slider, Skeleton, Stack, Switch, Table, Text,
  type TableColumn, type TableRow,
} from 'orca'
import type {
  AgentConfigEntry, CatalogEntry, InstalledAgentInfo, InstalledModelInfo,
  OrcaConfigData, RoutingData, RoutingSnapshot,
} from '../protocol.ts'

export type AddModelFormState = {
  orcaAgent: string
  modelId: string
  alias: string
  tier: string
}

export type RoutingTabProps = {
  snapshot: RoutingSnapshot | null
  draft: RoutingData | null
  configDraft?: OrcaConfigData | null
  numericDrafts?: Record<string, string>
  addModelForm?: AddModelFormState
  removeAgent?: string
  loading: boolean
  saving: boolean
  saveMessage: string | null
  onChangeDraft: (next: RoutingData) => void
  onChangeConfigDraft?: (next: OrcaConfigData) => void
  onChangeNumericDraft?: (key: string, value: string) => void
  onChangeAddModelForm?: (next: AddModelFormState) => void
  onChangeRemoveAgent?: (agent: string) => void
  onCommitRouting?: (nextRouting: RoutingData, nextConfig: OrcaConfigData, message: string) => void
  onSyncNotice?: (message: string) => void
  onSave: () => void
  onReload: () => void
}

const COMPLEXITY_LEVELS = ['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'] as const
const TIER_OPTIONS = ['1', '2', '3', '4'].map((value) => ({ value, label: `Tier ${value}` }))
const EFFORT_OPTIONS = ['low', 'medium', 'high', 'xhigh', 'max'].map((value) => ({ value, label: value }))
const SPEC_REVIEW_OPTIONS = ['LOW', 'MEDIUM', 'HIGH', 'CRITICAL', 'never'].map((value) => ({ value, label: value }))

const AGENT_TO_PROVIDER: Record<string, string> = {
  claude: 'anthropic',
  codex: 'openai',
  antigravity: 'google',
}

const CATALOG_COLUMNS: readonly TableColumn[] = [
  { key: 'agent', label: 'Agent', width: 'xs' },
  { key: 'provider', label: 'Provider', width: 'sm' },
  { key: 'tier', label: 'Tier', align: 'end', width: 'xs' },
  { key: 'model', label: 'Model', width: 'auto', minWidth: 'md' },
  { key: 'installed', label: 'Installed', width: 'xs' },
]

function toggleProviderGroup(draft: RoutingData, provider: string): RoutingData {
  const isPayg = draft.provider_groups.payg.includes(provider)
  const subscription = draft.provider_groups.subscription.filter((item) => item !== provider)
  const payg = draft.provider_groups.payg.filter((item) => item !== provider)
  if (isPayg) subscription.push(provider)
  else payg.push(provider)
  return { ...draft, provider_groups: { subscription, payg } }
}

function isCatalogEntryInstalled(
  entry: CatalogEntry,
  config: OrcaConfigData | null,
  installedList: InstalledAgentInfo[]
): boolean {
  const agentConfig = config?.agents[entry.agent]
  if (!agentConfig) return false
  const installed = installedList.find((item) => item.id === agentConfig.orca_agent)
  return Boolean(installed && installed.models.includes(agentConfig.model))
}

function toCatalogRow(
  entry: CatalogEntry,
  index: number,
  config: OrcaConfigData | null,
  installedList: InstalledAgentInfo[]
): TableRow {
  return {
    key: `${entry.agent}:${entry.provider}:${index}`,
    cells: {
      agent: entry.agent,
      provider: entry.provider,
      tier: entry.tier,
      model: config?.agents[entry.agent]?.model ?? '-',
      installed: isCatalogEntryInstalled(entry, config, installedList) ? 'ok' : 'missing',
    },
  }
}

function parsePositiveInt(raw: string): number | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  const num = Number(trimmed)
  return Number.isFinite(num) && num > 0 ? num : null
}

function parseNonNegInt(raw: string): number | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  const num = Number(trimmed)
  return Number.isFinite(num) && num >= 0 ? num : null
}

function getLiveModelsForAgent(agentInfo: InstalledAgentInfo | undefined): InstalledModelInfo[] {
  if (!agentInfo) return []
  if (agentInfo.modelDetails && agentInfo.modelDetails.length > 0) return agentInfo.modelDetails
  return agentInfo.models.map((id) => ({ id, label: id, efforts: ['low', 'medium', 'high'] }))
}

const VENDOR_PREFIXES = new Set(['claude', 'gpt', 'gemini', 'openai', 'anthropic', 'google', 'pro'])
const VERSION_TOKEN_RE = /^(?:v?\d+(?:\.\d+)*|\d{8}|preview|latest)$/

export function extractModelVersion(modelId: string): number[] {
  const nums: number[] = []
  for (const part of modelId.toLowerCase().split(/[-_/]/)) {
    const cleaned = part.startsWith('v') && /^\d/.test(part.slice(1)) ? part.slice(1) : part
    if (/^\d{8}$/.test(cleaned)) continue
    if (/^\d+(?:\.\d+)*$/.test(cleaned)) {
      for (const seg of cleaned.split('.')) {
        const n = Number(seg)
        if (Number.isFinite(n)) nums.push(n)
      }
    }
  }
  return nums
}

export function compareVersions(a: number[], b: number[]): number {
  const len = Math.max(a.length, b.length)
  for (let i = 0; i < len; i += 1) {
    const va = a[i] ?? 0
    const vb = b[i] ?? 0
    if (va !== vb) return va - vb
  }
  return a.length - b.length
}

export function defaultAliasFromModel(modelId: string): string {
  const raw = modelId.toLowerCase().replace(/^[^/]+\//, '')
  const tokens = raw.split(/[-_]+/).filter(Boolean)
  const words = tokens.filter((t) => !VERSION_TOKEN_RE.test(t) && !VENDOR_PREFIXES.has(t))
  if (words.length > 0) return words.join('-')
  const nonVersion = tokens.filter((t) => !VERSION_TOKEN_RE.test(t))
  return nonVersion.length > 0 ? nonVersion.join('-') : raw.replace(/[^a-z0-9-]+/g, '-')
}

function inferTierFromModel(modelId: string): number {
  const lower = modelId.toLowerCase()
  if (lower.includes('fable') || lower.includes('astra') || lower.includes('carbon') || lower.includes('orchestrator')) return 1
  if (lower.includes('opus') || lower.includes('sol') || lower.includes('neon')) return 2
  if (lower.includes('sonnet') || lower.includes('terra') || lower.includes('hydrogen')) return 3
  if (lower.includes('haiku') || lower.includes('luna') || lower.includes('helium') || lower.includes('mini') || lower.includes('flash')) return 4
  return 2
}

const SYNC_AGENT_IDS = new Set(['claude', 'codex', 'antigravity'])

function isNativeModelForAgent(orcaAgent: string, modelId: string): boolean {
  const lower = modelId.toLowerCase()
  if (orcaAgent === 'antigravity') {
    if (lower.startsWith('claude-') || lower.startsWith('gpt-') || lower.includes('orchestrator')) return false
  }
  return true
}

export function syncLatestModels(
  draft: RoutingData,
  config: OrcaConfigData,
  installedList: InstalledAgentInfo[]
): { routing: RoutingData; config: OrcaConfigData; added: number; updated: number; removed: number } {
  const bestByAgentFamily = new Map<string, { orcaAgent: string; provider: string; alias: string; detail: InstalledModelInfo; version: number[] }>()
  for (const inst of installedList) {
    if (!SYNC_AGENT_IDS.has(inst.id)) continue
    const provider = AGENT_TO_PROVIDER[inst.id] ?? inst.id
    for (const detail of getLiveModelsForAgent(inst)) {
      if (!isNativeModelForAgent(inst.id, detail.id)) continue
      const alias = defaultAliasFromModel(detail.id)
      const version = extractModelVersion(detail.id)
      const key = `${inst.id}:${alias}`
      const prev = bestByAgentFamily.get(key)
      if (!prev || compareVersions(version, prev.version) > 0) {
        bestByAgentFamily.set(key, { orcaAgent: inst.id, provider, alias, detail, version })
      }
    }
  }

  const nextAgents: Record<string, AgentConfigEntry> = {}
  const nextCatalog: CatalogEntry[] = []
  const nextProviders = { ...draft.providers }
  const nextSub = [...draft.provider_groups.subscription]
  const nextPayg = [...draft.provider_groups.payg]
  const prevByAlias = new Map(draft.catalog.map((c) => [c.agent, { entry: c, cfg: config.agents[c.agent] }]))
  const keptAliases = new Set<string>()
  let added = 0
  let updated = 0

  for (const item of bestByAgentFamily.values()) {
    const { orcaAgent, provider, alias, detail } = item
    if (!(provider in nextProviders)) nextProviders[provider] = true
    if (!nextSub.includes(provider) && !nextPayg.includes(provider)) nextSub.push(provider)
    const existing = prevByAlias.get(alias)
    const efforts = detail.efforts.length > 0 ? detail.efforts : (existing?.cfg?.efforts ?? ['low', 'medium', 'high'])
    nextAgents[alias] = {
      ...(existing?.cfg ? { command_template: existing.cfg.command_template } : {}),
      provider,
      orca_agent: orcaAgent,
      model: detail.id,
      efforts,
    }
    const tier = existing?.entry.tier ?? inferTierFromModel(detail.id)
    nextCatalog.push({ agent: alias, provider, tier })
    keptAliases.add(alias)
    if (!existing) added += 1
    else if (existing.cfg?.model !== detail.id) updated += 1
  }

  let removed = 0
  for (const [alias] of prevByAlias) {
    if (!keptAliases.has(alias)) removed += 1
  }

  nextCatalog.sort((a, b) => a.tier - b.tier || a.provider.localeCompare(b.provider) || a.agent.localeCompare(b.agent))
  const nextLead = keptAliases.has(config.defaultLead) ? config.defaultLead : (nextCatalog[0]?.agent ?? config.defaultLead)
  return {
    routing: {
      ...draft,
      providers: nextProviders,
      provider_groups: { subscription: nextSub, payg: nextPayg },
      catalog: nextCatalog,
    },
    config: { defaultLead: nextLead, agents: nextAgents },
    added,
    updated,
    removed,
  }
}

export function RoutingTab({
  snapshot, draft, configDraft, numericDrafts, addModelForm, removeAgent,
  loading, saving, saveMessage,
  onChangeDraft, onChangeConfigDraft, onChangeNumericDraft, onChangeAddModelForm, onChangeRemoveAgent, onCommitRouting, onSyncNotice,
  onSave, onReload,
}: RoutingTabProps) {
  const isDirty = Boolean(snapshot && (JSON.stringify(draft) !== JSON.stringify(snapshot.routing) || JSON.stringify(configDraft ?? snapshot.config) !== JSON.stringify(snapshot.config)))
  const effectiveConfig = configDraft ?? snapshot?.config ?? null
  const installedList = snapshot?.installed ?? []
  const providerEntries = draft ? Object.entries(draft.providers) : []
  const catalogRows = draft ? draft.catalog.map((entry, idx) => toCatalogRow(entry, idx, effectiveConfig, installedList)) : []

  const getNumStr = (key: keyof RoutingData): string => {
    if (numericDrafts && key in numericDrafts) return numericDrafts[key]
    return draft ? String(draft[key]) : ''
  }

  const quotaCooldownInvalid = draft ? parsePositiveInt(getNumStr('quota_cooldown_minutes')) === null : false
  const authCooldownInvalid = draft ? parsePositiveInt(getNumStr('auth_cooldown_minutes')) === null : false
  const workerTimeoutInvalid = draft ? parsePositiveInt(getNumStr('worker_timeout_minutes')) === null : false
  const workerIdleInvalid = draft ? parseNonNegInt(getNumStr('worker_idle_minutes')) === null : false
  const hasNumericError = quotaCooldownInvalid || authCooldownInvalid || workerTimeoutInvalid || workerIdleInvalid

  const handleNumericInput = (
    key: 'quota_cooldown_minutes' | 'auth_cooldown_minutes' | 'worker_timeout_minutes' | 'worker_idle_minutes',
    raw: string,
    allowZero: boolean
  ) => {
    if (onChangeNumericDraft) onChangeNumericDraft(key, raw)
    if (!draft) return
    const parsed = allowZero ? parseNonNegInt(raw) : parsePositiveInt(raw)
    if (parsed !== null) onChangeDraft({ ...draft, [key]: parsed })
  }

  const installedWithModels = installedList.filter((item) => item.models.length > 0)
  const selectedAgentId = addModelForm?.orcaAgent || installedWithModels[0]?.id || ''
  const selectedAgentInfo = installedWithModels.find((item) => item.id === selectedAgentId)
  const liveModels = getLiveModelsForAgent(selectedAgentInfo)
  const selectedModelId = addModelForm?.modelId && liveModels.some((m) => m.id === addModelForm.modelId)
    ? addModelForm.modelId
    : (liveModels[0]?.id ?? '')
  const selectedTier = addModelForm?.tier || '2'
  const aliasValue = addModelForm?.alias ?? ''
  const selectedRemoveAgent = draft && draft.catalog.some((c) => c.agent === removeAgent)
    ? (removeAgent ?? '')
    : (draft?.catalog[0]?.agent ?? '')

  const handleRemoveModel = () => {
    if (!draft || !selectedRemoveAgent) return
    const nextCatalog = draft.catalog.filter((c) => c.agent !== selectedRemoveAgent)
    const nextRouting: RoutingData = { ...draft, catalog: nextCatalog }
    let nextConfig: OrcaConfigData | null = null
    if (effectiveConfig) {
      const nextAgents: Record<string, AgentConfigEntry> = {}
      for (const [k, v] of Object.entries(effectiveConfig.agents)) {
        if (k !== selectedRemoveAgent) nextAgents[k] = v
      }
      const nextLead = effectiveConfig.defaultLead === selectedRemoveAgent
        ? (nextCatalog[0]?.agent ?? '')
        : effectiveConfig.defaultLead
      nextConfig = { defaultLead: nextLead, agents: nextAgents }
    }
    onChangeDraft(nextRouting)
    if (nextConfig && onChangeConfigDraft) onChangeConfigDraft(nextConfig)
    if (onChangeRemoveAgent) onChangeRemoveAgent(nextCatalog[0]?.agent ?? '')
    if (nextConfig && onCommitRouting) {
      onCommitRouting(nextRouting, nextConfig, `Removed '${selectedRemoveAgent}' and saved routing.`)
    } else if (onSyncNotice) {
      onSyncNotice(`Removed '${selectedRemoveAgent}' from catalog. Click Save Routing to apply.`)
    }
  }

  const handleSyncModels = () => {
    if (!draft || !effectiveConfig || !onChangeConfigDraft) return
    const result = syncLatestModels(draft, effectiveConfig, installedList)
    onChangeConfigDraft(result.config)
    onChangeDraft(result.routing)
    const msg = `Synced latest models (+${result.added} new, ~${result.updated} upgraded, -${result.removed} removed)`
    if (onCommitRouting) onCommitRouting(result.routing, result.config, `${msg} and saved.`)
    else if (onSyncNotice) onSyncNotice(`${msg}. Click Save Routing to apply.`)
  }

  const handleAddLiveModel = () => {
    if (!draft || !effectiveConfig || !onChangeConfigDraft || !selectedAgentId || !selectedModelId) return
    const alias = (aliasValue.trim() || defaultAliasFromModel(selectedModelId)).replace(/\s+/g, '-')
    const provider = AGENT_TO_PROVIDER[selectedAgentId] ?? selectedAgentId
    const tier = Number(selectedTier)
    if (!Number.isInteger(tier) || tier < 1 || tier > 4) return
    const detail = liveModels.find((m) => m.id === selectedModelId)
    const efforts = detail && detail.efforts.length > 0 ? detail.efforts : ['low', 'medium', 'high']
    const nextAgents: Record<string, AgentConfigEntry> = {
      ...effectiveConfig.agents,
      [alias]: {
        provider,
        orca_agent: selectedAgentId,
        model: selectedModelId,
        efforts,
      },
    }
    const existingIdx = draft.catalog.findIndex((c) => c.agent === alias)
    const nextCatalog = [...draft.catalog]
    const nextEntry: CatalogEntry = { agent: alias, provider, tier }
    if (existingIdx >= 0) nextCatalog[existingIdx] = nextEntry
    else nextCatalog.push(nextEntry)
    const nextProviders = { ...draft.providers }
    if (!(provider in nextProviders)) nextProviders[provider] = true
    const inSub = draft.provider_groups.subscription.includes(provider)
    const inPayg = draft.provider_groups.payg.includes(provider)
    const nextGroups = !inSub && !inPayg
      ? { subscription: [...draft.provider_groups.subscription, provider], payg: [...draft.provider_groups.payg] }
      : draft.provider_groups
    const nextRouting: RoutingData = { ...draft, providers: nextProviders, provider_groups: nextGroups, catalog: nextCatalog }
    const nextConfig: OrcaConfigData = { ...effectiveConfig, agents: nextAgents }
    onChangeConfigDraft(nextConfig)
    onChangeDraft(nextRouting)
    if (onChangeAddModelForm) {
      onChangeAddModelForm({ orcaAgent: selectedAgentId, modelId: selectedModelId, alias: '', tier: selectedTier })
    }
    if (onCommitRouting) onCommitRouting(nextRouting, nextConfig, `Added '${alias}' and saved routing.`)
  }

  return (
    <Stack gap="md">
      <Row gap="sm" align="center" justify="between" wrap>
        <Row gap="xs" align="center" wrap>
          <Button size="sm" tone="accent" disabled={saving || !draft || hasNumericError} onPress={onSave}>Save Routing</Button>
          <Button size="sm" variant="outline" icon="refresh" disabled={loading} onPress={onReload}>Reload</Button>
        </Row>
        <Row gap="xs" align="center" wrap>
          {saveMessage ? <Text size="sm" tone={saveMessage.includes('saved') || saveMessage === 'Routing saved' ? 'success' : 'danger'}>{saveMessage}</Text> : null}
        </Row>
      </Row>

      {snapshot?.error ? <Callout tone="danger" title="Routing Error" icon="error"><Text>{snapshot.error}</Text></Callout> : null}
      {isDirty ? <Callout tone="warning" title="Unsaved routing changes" icon="warning"><Row gap="xs"><Button size="sm" disabled={saving || hasNumericError} onPress={onSave}>Save Routing</Button><Button size="sm" onPress={() => { if (snapshot?.routing) onChangeDraft(snapshot.routing); if (snapshot?.config && onChangeConfigDraft) onChangeConfigDraft(snapshot.config); if (snapshot?.routing && onChangeNumericDraft) for (const key of ['quota_cooldown_minutes', 'auth_cooldown_minutes', 'worker_timeout_minutes', 'worker_idle_minutes'] as const) onChangeNumericDraft(key, String(snapshot.routing[key])) }}>Discard</Button></Row></Callout> : null}
      {loading && !draft ? <Skeleton shape="block" lines={3} label="Loading routing" /> : null}
      {!loading && !draft ? (
        <EmptyState title="No routing configuration" description="Could not load .agents/routing.json." icon="settings" />
      ) : null}

      {draft ? (
        <Stack gap="md">
          <Card title="Providers">
            {providerEntries.length === 0 ? (
              <EmptyState title="No providers" description="No providers configured in routing.json." />
            ) : (
              <Stack gap="sm">
                {providerEntries.map(([provider, enabled]) => {
                  const group = draft.provider_groups.payg.includes(provider) ? 'payg' : 'subscription'
                  const nextGroup = group === 'subscription' ? 'payg' : 'subscription'
                  return (
                    <Row key={provider} gap="sm" align="center" justify="between" wrap>
                      <Text weight="semibold">{provider}</Text>
                      <Row gap="sm" align="center" wrap>
                        <Badge tone={group === 'subscription' ? 'accent' : 'warning'}>{group}</Badge>
                        <Button size="xs" variant="outline" onPress={() => onChangeDraft(toggleProviderGroup(draft, provider))}>
                          Move to {nextGroup}
                        </Button>
                        <Switch
                          label={enabled ? 'On' : 'Off'}
                          checked={enabled}
                          onChange={(checked) => onChangeDraft({ ...draft, providers: { ...draft.providers, [provider]: checked } })}
                        />
                      </Row>
                    </Row>
                  )
                })}
              </Stack>
            )}
          </Card>

          <Card title="Catalog (Tier 1-4)" description="Live-checked against orca agent models on this machine">
            <Stack gap="sm">
              {onChangeConfigDraft && installedWithModels.length > 0 ? (
                <Row gap="xs" align="center" justify="between" wrap>
                  <Text size="sm" muted>Detected {installedWithModels.reduce((sum, a) => sum + a.models.length, 0)} live model(s) from {installedWithModels.length} installed CLI(s)</Text>
                  <Button size="xs" variant="outline" icon="refresh" onPress={handleSyncModels}>
                    Sync Latest Models
                  </Button>
                </Row>
              ) : null}
              {catalogRows.length === 0 ? (
                <EmptyState title="Empty catalog" description="No agents are configured in the routing catalog." />
              ) : (
                <Stack gap="sm">
                  <Table label="Catalog" columns={CATALOG_COLUMNS} rows={catalogRows} />
                  {onChangeRemoveAgent ? (
                    <Collapsible title="Remove Model"><Row gap="sm" align="end" wrap>
                      <Select
                        label="Remove Model"
                        value={selectedRemoveAgent}
                        options={draft.catalog.map((c) => ({
                          value: c.agent,
                          label: `${c.agent} (${c.provider} · T${c.tier})`,
                        }))}
                        onChange={onChangeRemoveAgent}
                      />
                      <Button
                        size="xs"
                        variant="outline"
                        tone="danger"
                        icon="delete"
                        disabled={!selectedRemoveAgent}
                        onPress={handleRemoveModel}
                      >
                        Remove from Catalog
                      </Button>
                    </Row></Collapsible>
                  ) : null}
                </Stack>
              )}
              {onChangeConfigDraft && onChangeAddModelForm && installedWithModels.length > 0 ? (
                <Collapsible title="Add / Update Model from Live Orca List"><Stack gap="sm">
                  <Grid columns={2} gap="sm">
                    <Select
                      label="Orca Agent CLI"
                      value={selectedAgentId}
                      options={installedWithModels.map((a) => ({ value: a.id, label: `${a.name} (${a.id})` }))}
                      onChange={(value) => {
                        const agent = installedWithModels.find((a) => a.id === value)
                        const firstModel = agent?.models[0] ?? ''
                        onChangeAddModelForm({ orcaAgent: value, modelId: firstModel, alias: '', tier: selectedTier })
                      }}
                    />
                    <Select
                      label="Live Model"
                      value={selectedModelId}
                      options={liveModels.map((m) => ({ value: m.id, label: m.label === m.id ? m.id : `${m.label} (${m.id})` }))}
                      onChange={(value) =>
                        onChangeAddModelForm({ orcaAgent: selectedAgentId, modelId: value, alias: aliasValue, tier: selectedTier })
                      }
                    />
                    <Select
                      label="Target Tier"
                      value={selectedTier}
                      options={TIER_OPTIONS}
                      onChange={(value) =>
                        onChangeAddModelForm({ orcaAgent: selectedAgentId, modelId: selectedModelId, alias: aliasValue, tier: value })
                      }
                    />
                    <Input
                      label="Alias Name"
                      placeholder={selectedModelId ? defaultAliasFromModel(selectedModelId) : 'alias'}
                      value={aliasValue}
                      onChange={(value) =>
                        onChangeAddModelForm({ orcaAgent: selectedAgentId, modelId: selectedModelId, alias: value, tier: selectedTier })
                      }
                    />
                  </Grid>
                  <Row gap="xs">
                    <Button size="xs" tone="accent" icon="add" disabled={!selectedModelId} onPress={handleAddLiveModel}>
                      Add / Update in Catalog
                    </Button>
                  </Row>
                </Stack></Collapsible>
              ) : null}
            </Stack>
          </Card>

          <Card title="Complexity & Spec Review">
            <Stack gap="md">
              {COMPLEXITY_LEVELS.map((level) => {
                const rule = draft.complexity_map[level] ?? { target_tier: 2, effort: 'medium' }
                return (
                  <Box key={level} padding="xs" radius="sm" border><Row gap="sm" align="center" wrap>
                    <Badge tone={level === 'CRITICAL' ? 'danger' : level === 'HIGH' ? 'warning' : level === 'MEDIUM' ? 'accent' : 'neutral'}>
                      {level}
                    </Badge>
                    <Grid columns={2} gap="sm">
                      <Select
                        label={`${level} Tier`}
                        value={String(rule.target_tier)}
                        options={TIER_OPTIONS}
                        onChange={(value) => {
                          const targetTier = Number(value)
                          if (!Number.isInteger(targetTier)) return
                          onChangeDraft({ ...draft, complexity_map: { ...draft.complexity_map, [level]: { ...rule, target_tier: targetTier } } })
                        }}
                      />
                      <Select
                        label={`${level} Effort`}
                        value={rule.effort}
                        options={EFFORT_OPTIONS}
                        onChange={(value) =>
                          onChangeDraft({ ...draft, complexity_map: { ...draft.complexity_map, [level]: { ...rule, effort: value } } })
                        }
                      />
                    </Grid>
                  </Row></Box>
                )
              })}
              <Select
                label="Spec Review Required From"
                value={draft.spec_review.required_from}
                options={SPEC_REVIEW_OPTIONS}
                onChange={(value) => onChangeDraft({ ...draft, spec_review: { ...draft.spec_review, required_from: value } })}
              />
            </Stack>
          </Card>

          <Collapsible title="Thresholds & Timeouts" description="Quota, cooldowns, and worker limits" defaultOpen={hasNumericError}>
            <Stack gap="md">
              <Slider
                label="Quota Threshold (%)"
                min={1}
                max={100}
                step={1}
                showValue
                value={draft.quota_threshold_percent}
                onChange={(value) => onChangeDraft({ ...draft, quota_threshold_percent: value })}
              />
              <Slider
                label="Quota Band (%)"
                min={1}
                max={100}
                step={1}
                showValue
                value={draft.quota_band_percent}
                onChange={(value) => onChangeDraft({ ...draft, quota_band_percent: value })}
              />
              <Grid columns={2} gap="sm">
                <Input
                  label="Quota Cooldown (min)"
                  value={getNumStr('quota_cooldown_minutes')}
                  invalid={quotaCooldownInvalid}
                  onChange={(value) => handleNumericInput('quota_cooldown_minutes', value, false)}
                />
                <Input
                  label="Auth Cooldown (min)"
                  value={getNumStr('auth_cooldown_minutes')}
                  invalid={authCooldownInvalid}
                  onChange={(value) => handleNumericInput('auth_cooldown_minutes', value, false)}
                />
                <Input
                  label="Worker Timeout (min)"
                  value={getNumStr('worker_timeout_minutes')}
                  invalid={workerTimeoutInvalid}
                  onChange={(value) => handleNumericInput('worker_timeout_minutes', value, false)}
                />
                <Input
                  label="Worker Idle (min, 0 = off)"
                  value={getNumStr('worker_idle_minutes')}
                  invalid={workerIdleInvalid}
                  onChange={(value) => handleNumericInput('worker_idle_minutes', value, true)}
                />
              </Grid>
              {hasNumericError ? (
                <Text size="xs" tone="danger">Enter valid positive numbers (Worker Idle may be 0).</Text>
              ) : null}
              <Row gap="md" wrap>
                <Switch label="Orca Usage" checked={draft.orca_usage} onChange={(checked) => onChangeDraft({ ...draft, orca_usage: checked })} />
                <Switch label="Auth Watch" checked={draft.auth_watch} onChange={(checked) => onChangeDraft({ ...draft, auth_watch: checked })} />
              </Row>
            </Stack>
          </Collapsible>
        </Stack>
      ) : null}
    </Stack>
  )
}
