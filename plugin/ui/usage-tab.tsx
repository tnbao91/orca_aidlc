import {
  Badge, Button, Card, EmptyState, Grid, Heading, Input, Progress, RelativeTime,
  Row, Select, Spinner, Stack, Switch, Table, Text, type TableColumn, type TableRow,
} from 'orca'
import type {
  ModelLedgerFilter, ModelLedgerRow, ModelLedgerSummary,
  ProviderAccountUsage, ProviderCooldown, UsageSnapshot,
} from '../protocol.ts'

export type UsageTabProps = {
  usage: UsageSnapshot | null
  ledger: ModelLedgerSummary | null
  filter: ModelLedgerFilter
  sinceDraft?: string
  showUninstalled?: boolean
  cooldownMessage?: string | null
  loading: boolean
  clearingProvider: string | null
  onRefresh: () => void
  onClearCooldown: (provider: string) => void
  onFilterChange: (next: ModelLedgerFilter) => void
  onSinceDraftChange?: (value: string) => void
  onToggleShowUninstalled?: (next: boolean) => void
}

const ROLE_OPTIONS = [
  { value: 'all', label: 'All' },
  { value: 'implement', label: 'implement' },
  { value: 'audit', label: 'audit' },
  { value: 'review', label: 'review' },
] as const

const LEDGER_COLUMNS: readonly TableColumn[] = [
  { key: 'model', label: 'Model' },
  { key: 'provider', label: 'Provider' },
  { key: 'runs', label: 'Runs', align: 'end' },
  { key: 'impl', label: 'Impl (P/F)', align: 'end' },
  { key: 'audit', label: 'Audit (P/F)', align: 'end' },
  { key: 'median', label: 'Median', align: 'end' },
  { key: 'problems', label: 'Problems' },
]

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/

function parseLedgerRole(value: string): ModelLedgerFilter['role'] {
  if (value === 'implement' || value === 'audit' || value === 'review') return value
  return undefined
}

function buildCleanFilter(role: ModelLedgerFilter['role'], since: string | undefined): ModelLedgerFilter {
  const next: ModelLedgerFilter = {}
  if (role) next.role = role
  if (since && since.trim()) next.since = since.trim()
  return next
}

function parseTimestamp(value: string | null): number | null {
  if (!value) return null
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : null
}

function formatProblems(problems: Record<string, number>): string {
  const entries = Object.entries(problems).filter(([, count]) => count > 0)
  return entries.length === 0 ? '-' : entries.map(([kind, count]) => `${kind}: ${count}`).join(', ')
}

function toLedgerTableRow(row: ModelLedgerRow): TableRow {
  return {
    key: `${row.provider}:${row.agent}:${row.model}`,
    cells: {
      model: row.model,
      provider: row.provider,
      runs: row.runs,
      impl: `${row.implPassed}/${row.implFailed}`,
      audit: `${row.auditPassed}/${row.auditFailed}`,
      median: row.medianSeconds === null ? '-' : `${row.medianSeconds}s`,
      problems: formatProblems(row.problems),
    },
  }
}

function AccountQuotaCard({ account }: { account: ProviderAccountUsage }) {
  return (
    <Stack gap="xs">
      <Row gap="sm" align="center" justify="between" wrap>
        <Row gap="xs" align="center" wrap>
          <Heading level={3}>{account.provider} ({account.agent})</Heading>
          {account.installed === false ? <Badge tone="neutral">CLI not installed</Badge> : null}
        </Row>
        {account.error ? (
          <Badge tone="danger">{account.error}</Badge>
        ) : account.signedIn ? (
          <Badge tone="success">Signed in</Badge>
        ) : (
          <Badge tone="warning">Signed out</Badge>
        )}
      </Row>
      {account.windows.length === 0 ? (
        <Text muted size="sm">No quota windows reported.</Text>
      ) : (
        <Stack gap="xs">
          {account.windows.map((win) => {
            const resetAt = parseTimestamp(win.resetsAt)
            return (
              <Stack key={`${account.provider}:${account.agent}:${win.label}`} gap="xs">
                <Row gap="sm" align="center" justify="between" wrap>
                  <Text size="sm" tone={win.nearLimit ? 'danger' : 'neutral'}>
                    {win.label}: {win.percent}%
                  </Text>
                  {resetAt !== null ? (
                    <Row gap="xs" align="center">
                      <Text muted size="sm">Resets</Text>
                      <RelativeTime at={resetAt} muted />
                    </Row>
                  ) : null}
                </Row>
                <Progress label={`${account.provider} ${win.label}`} value={win.percent} />
              </Stack>
            )
          })}
        </Stack>
      )}
    </Stack>
  )
}

function CooldownRow({
  item,
  clearingProvider,
  onClearCooldown,
}: {
  item: ProviderCooldown
  clearingProvider: string | null
  onClearCooldown: (provider: string) => void
}) {
  const hasCooldown = Boolean(item.quotaUntil || item.authUntil)
  const lastUsedAt = parseTimestamp(item.lastUsed)
  return (
    <Stack gap="xs">
      <Row gap="sm" align="center" justify="between" wrap>
        <Row gap="xs" align="center" wrap>
          <Text weight="semibold">{item.provider}</Text>
          <Badge tone={hasCooldown ? 'warning' : 'success'}>{hasCooldown ? 'Cooling down' : 'Ready'}</Badge>
          <Text muted size="sm">{item.dispatches} dispatches</Text>
          {lastUsedAt !== null ? (
            <Row gap="xs" align="center">
              <Text muted size="sm">Last used</Text>
              <RelativeTime at={lastUsedAt} muted />
            </Row>
          ) : null}
          {item.quotaUntil ? <Badge tone="warning">Quota until {item.quotaUntil}</Badge> : null}
          {item.authUntil ? <Badge tone="danger">Auth until {item.authUntil}</Badge> : null}
        </Row>
        <Button
          size="xs"
          variant="outline"
          disabled={clearingProvider === item.provider}
          onPress={() => onClearCooldown(item.provider)}
        >
          {clearingProvider === item.provider ? 'Clearing...' : 'Clear Cooldown'}
        </Button>
      </Row>
      {item.authError ? <Text tone="danger" size="sm">{item.authError}</Text> : null}
    </Stack>
  )
}

export function UsageTab({
  usage, ledger, filter, sinceDraft, showUninstalled = false, cooldownMessage,
  loading, clearingProvider, onRefresh, onClearCooldown, onFilterChange,
  onSinceDraftChange, onToggleShowUninstalled,
}: UsageTabProps) {
  const allAccounts = usage?.accounts ?? []
  const visibleAccounts = showUninstalled
    ? allAccounts
    : allAccounts.filter((account) => account.installed !== false)
  const hiddenCount = allAccounts.length - visibleAccounts.length
  const cooldowns = usage?.cooldowns ?? []
  const ledgerRows = ledger?.rows ?? []
  const effectiveSince = sinceDraft !== undefined ? sinceDraft : (filter.since ?? '')
  const trimmedSince = effectiveSince.trim()
  const sinceInvalid = trimmedSince.length > 0 && !DATE_RE.test(trimmedSince)

  const applySince = () => {
    if (sinceInvalid) return
    onFilterChange(buildCleanFilter(filter.role, trimmedSince || undefined))
  }

  return (
    <Stack gap="md">
      <Row gap="sm" align="center" justify="between" wrap>
        <Text muted size="sm">
          {usage ? `Quota threshold: ${usage.thresholdPercent}%` : 'Provider usage and model ledger'}
        </Text>
        <Row gap="sm" align="center" wrap>
          {onToggleShowUninstalled ? (
            <Switch
              label="Show uninstalled"
              checked={showUninstalled}
              onChange={onToggleShowUninstalled}
            />
          ) : null}
          <Button size="sm" variant="outline" icon="refresh" disabled={loading} onPress={onRefresh}>
            Refresh
          </Button>
        </Row>
      </Row>

      {loading && !usage && !ledger ? <Spinner label="Loading usage" /> : null}

      {usage?.error ? (
        <Card title="Usage Error">
          <Text tone="danger">{usage.error}</Text>
        </Card>
      ) : null}

      <Card title="Subscription Quota">
        {visibleAccounts.length === 0 ? (
          <EmptyState
            title="No subscription quota data"
            description={hiddenCount > 0 ? `${hiddenCount} uninstalled provider(s) hidden.` : 'No provider account usage was reported.'}
          />
        ) : (
          <Stack gap="md">
            {hiddenCount > 0 ? (
              <Text muted size="sm">{hiddenCount} uninstalled provider(s) hidden. Enable "Show uninstalled" to view all.</Text>
            ) : null}
            {(() => {
              const withQuota = visibleAccounts.filter((a) => a.windows.length > 0)
              const withoutQuota = visibleAccounts.filter((a) => a.windows.length === 0)
              return (
                <Stack gap="md">
                  {withQuota.length > 0 ? (
                    <Stack gap="md">
                      <Text size="sm" weight="semibold">Active Quota ({withQuota.length})</Text>
                      {withQuota.map((account) => (
                        <AccountQuotaCard key={`${account.provider}:${account.agent}`} account={account} />
                      ))}
                    </Stack>
                  ) : null}
                  {withoutQuota.length > 0 ? (
                    <Stack gap="md">
                      <Text size="sm" weight="semibold" muted>No Quota Reported ({withoutQuota.length})</Text>
                      {withoutQuota.map((account) => (
                        <AccountQuotaCard key={`${account.provider}:${account.agent}`} account={account} />
                      ))}
                    </Stack>
                  ) : null}
                </Stack>
              )
            })()}
          </Stack>
        )}
      </Card>

      <Card title="Dispatch Cooldowns">
        <Stack gap="sm">
          {cooldownMessage ? <Text size="sm" tone="accent">{cooldownMessage}</Text> : null}
          {cooldowns.length === 0 ? (
            <EmptyState title="No dispatch history yet" description="Provider dispatch counts and cooldowns appear here after running tickets." />
          ) : (
            <Stack gap="md">
              {cooldowns.map((item) => (
                <CooldownRow
                  key={item.provider}
                  item={item}
                  clearingProvider={clearingProvider}
                  onClearCooldown={onClearCooldown}
                />
              ))}
            </Stack>
          )}
        </Stack>
      </Card>

      <Card title="Model Ledger">
        <Stack gap="md">
          {ledger?.error ? <Text tone="danger">{ledger.error}</Text> : null}
          <Grid columns={2} gap="sm">
            <Select
              label="Role"
              value={filter.role ?? 'all'}
              options={ROLE_OPTIONS}
              onChange={(value) => onFilterChange(buildCleanFilter(parseLedgerRole(value), filter.since))}
            />
            <Input
              label="Since"
              placeholder="YYYY-MM-DD"
              value={effectiveSince}
              invalid={sinceInvalid}
              onChange={(value) => {
                if (onSinceDraftChange) {
                  onSinceDraftChange(value)
                  if (!value.trim() && filter.since) onFilterChange(buildCleanFilter(filter.role, undefined))
                } else {
                  const trimmed = value.trim()
                  if (!trimmed || DATE_RE.test(trimmed)) {
                    onFilterChange(buildCleanFilter(filter.role, trimmed || undefined))
                  }
                }
              }}
              onSubmit={applySince}
            />
          </Grid>
          {onSinceDraftChange ? (
            <Row gap="xs" align="center" wrap>
              <Button size="xs" variant="outline" disabled={sinceInvalid} onPress={applySince}>Apply Date</Button>
              {trimmedSince ? (
                <Button
                  size="xs"
                  variant="ghost"
                  onPress={() => {
                    onSinceDraftChange('')
                    onFilterChange(buildCleanFilter(filter.role, undefined))
                  }}
                >
                  Clear Date
                </Button>
              ) : null}
              {sinceInvalid ? <Text size="xs" tone="danger">Use YYYY-MM-DD format</Text> : null}
            </Row>
          ) : null}
          {ledgerRows.length === 0 ? (
            <EmptyState title="No ledger runs" description="No model runs match the current filter." />
          ) : (
            <Table label="Model Ledger" columns={LEDGER_COLUMNS} rows={ledgerRows.map(toLedgerTableRow)} />
          )}
        </Stack>
      </Card>
    </Stack>
  )
}
