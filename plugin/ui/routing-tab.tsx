import {
  Badge, Button, Card, EmptyState, Input, Row, Select, Slider, Spinner, Stack, Switch, Table, Text,
  type TableColumn, type TableRow,
} from 'orca'
import type { CatalogEntry, RoutingData, RoutingSnapshot } from '../protocol.ts'

export type RoutingTabProps = {
  snapshot: RoutingSnapshot | null
  draft: RoutingData | null
  loading: boolean
  saving: boolean
  saveMessage: string | null
  onChangeDraft: (next: RoutingData) => void
  onSave: () => void
  onReload: () => void
}

const COMPLEXITY_LEVELS = ['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'] as const
const TIER_OPTIONS = ['1', '2', '3', '4'].map((value) => ({ value, label: `Tier ${value}` }))
const EFFORT_OPTIONS = ['low', 'medium', 'high', 'xhigh', 'max'].map((value) => ({ value, label: value }))
const SPEC_REVIEW_OPTIONS = ['LOW', 'MEDIUM', 'HIGH', 'CRITICAL', 'never'].map((value) => ({ value, label: value }))

const CATALOG_COLUMNS: readonly TableColumn[] = [
  { key: 'agent', label: 'Agent' },
  { key: 'provider', label: 'Provider' },
  { key: 'tier', label: 'Tier', align: 'end' },
  { key: 'model', label: 'Model' },
  { key: 'installed', label: 'Installed' },
]

function toggleProviderGroup(draft: RoutingData, provider: string): RoutingData {
  const isPayg = draft.provider_groups.payg.includes(provider)
  const subscription = draft.provider_groups.subscription.filter((item) => item !== provider)
  const payg = draft.provider_groups.payg.filter((item) => item !== provider)
  if (isPayg) subscription.push(provider)
  else payg.push(provider)
  return { ...draft, provider_groups: { subscription, payg } }
}

function isCatalogEntryInstalled(entry: CatalogEntry, snapshot: RoutingSnapshot | null): boolean {
  const agentConfig = snapshot?.config?.agents[entry.agent]
  if (!agentConfig || !snapshot) return false
  const installed = snapshot.installed.find((item) => item.id === agentConfig.orca_agent)
  return Boolean(installed && installed.models.includes(agentConfig.model))
}

function toCatalogRow(entry: CatalogEntry, index: number, snapshot: RoutingSnapshot | null): TableRow {
  return {
    key: `${entry.agent}:${entry.provider}:${index}`,
    cells: {
      agent: entry.agent,
      provider: entry.provider,
      tier: entry.tier,
      model: snapshot?.config?.agents[entry.agent]?.model ?? '-',
      installed: isCatalogEntryInstalled(entry, snapshot) ? 'ok' : 'missing',
    },
  }
}

function parseNumericField(raw: string, fallback: number): number {
  const trimmed = raw.trim()
  if (!trimmed) return fallback
  const num = Number(trimmed)
  return Number.isFinite(num) ? num : fallback
}

export function RoutingTab({
  snapshot, draft, loading, saving, saveMessage, onChangeDraft, onSave, onReload,
}: RoutingTabProps) {
  const providerEntries = draft ? Object.entries(draft.providers) : []
  const catalogRows = draft ? draft.catalog.map((entry, idx) => toCatalogRow(entry, idx, snapshot)) : []

  return (
    <Stack gap="md">
      <Row gap="sm" align="center" justify="between" wrap>
        <Row gap="xs" align="center" wrap>
          <Button size="sm" tone="accent" disabled={saving || !draft} onPress={onSave}>Save Routing</Button>
          <Button size="sm" variant="outline" icon="refresh" disabled={loading} onPress={onReload}>Reload</Button>
        </Row>
        <Row gap="xs" align="center" wrap>
          {saveMessage ? <Text size="sm" muted>{saveMessage}</Text> : null}
          {snapshot?.error ? <Text size="sm" tone="danger">{snapshot.error}</Text> : null}
        </Row>
      </Row>

      {loading && !draft ? <Spinner label="Loading routing" /> : null}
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
                      <Switch
                        label={provider}
                        checked={enabled}
                        onChange={(checked) => onChangeDraft({ ...draft, providers: { ...draft.providers, [provider]: checked } })}
                      />
                      <Row gap="xs" align="center">
                        <Badge tone={group === 'subscription' ? 'accent' : 'warning'}>{group}</Badge>
                        <Button size="xs" variant="outline" onPress={() => onChangeDraft(toggleProviderGroup(draft, provider))}>
                          Move to {nextGroup}
                        </Button>
                      </Row>
                    </Row>
                  )
                })}
              </Stack>
            )}
          </Card>

          <Card title="Catalog (Tier 1-4)">
            {catalogRows.length === 0 ? (
              <EmptyState title="Empty catalog" description="No agents are configured in the routing catalog." />
            ) : (
              <Table label="Catalog" columns={CATALOG_COLUMNS} rows={catalogRows} />
            )}
          </Card>

          <Card title="Complexity & Spec Review">
            <Stack gap="sm">
              {COMPLEXITY_LEVELS.map((level) => {
                const rule = draft.complexity_map[level] ?? { target_tier: 2, effort: 'medium' }
                return (
                  <Row key={level} gap="sm" align="end" wrap>
                    <Badge tone="neutral">{level}</Badge>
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
                  </Row>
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

          <Card title="Thresholds & Timeouts">
            <Stack gap="sm">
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
              <Row gap="sm" wrap>
                <Input
                  label="Quota Cooldown (min)"
                  value={String(draft.quota_cooldown_minutes)}
                  onChange={(value) => onChangeDraft({ ...draft, quota_cooldown_minutes: parseNumericField(value, draft.quota_cooldown_minutes) })}
                />
                <Input
                  label="Auth Cooldown (min)"
                  value={String(draft.auth_cooldown_minutes)}
                  onChange={(value) => onChangeDraft({ ...draft, auth_cooldown_minutes: parseNumericField(value, draft.auth_cooldown_minutes) })}
                />
                <Input
                  label="Worker Timeout (min)"
                  value={String(draft.worker_timeout_minutes)}
                  onChange={(value) => onChangeDraft({ ...draft, worker_timeout_minutes: parseNumericField(value, draft.worker_timeout_minutes) })}
                />
                <Input
                  label="Worker Idle (min)"
                  value={String(draft.worker_idle_minutes)}
                  onChange={(value) => onChangeDraft({ ...draft, worker_idle_minutes: parseNumericField(value, draft.worker_idle_minutes) })}
                />
              </Row>
              <Row gap="md" wrap>
                <Switch label="Orca Usage" checked={draft.orca_usage} onChange={(checked) => onChangeDraft({ ...draft, orca_usage: checked })} />
                <Switch label="Auth Watch" checked={draft.auth_watch} onChange={(checked) => onChangeDraft({ ...draft, auth_watch: checked })} />
              </Row>
            </Stack>
          </Card>
        </Stack>
      ) : null}
    </Stack>
  )
}
