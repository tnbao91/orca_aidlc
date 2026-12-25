import {
  Badge, Button, Card, EmptyState, Heading, Input, Progress, RelativeTime,
  Row, Select, Spinner, Stack, Table, Text, type TableColumn, type TableRow,
} from 'orca'
import type {
  ModelLedgerFilter, ModelLedgerRow, ModelLedgerSummary,
  ProviderAccountUsage, ProviderCooldown, UsageSnapshot,
} from '../protocol.ts'

export type UsageTabProps = {
  usage: UsageSnapshot | null
  ledger: ModelLedgerSummary | null
  filter: ModelLedgerFilter
  loading: boolean
  clearingProvider: string | null
  onRefresh: () => void
  onClearCooldown: (provider: string) => void
  onFilterChange: (next: ModelLedgerFilter) => void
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

function parseLedgerRole(value: string): ModelLedgerFilter['role'] {
  if (value === 'implement' || value === 'audit' || value === 'review') return value
  return undefined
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
        <Heading level={3}>{account.provider} ({account.agent})</Heading>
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
  return (
    <Stack gap="xs">
      <Row gap="sm" align="center" justify="between" wrap>
        <Row gap="xs" align="center" wrap>
          <Text weight="semibold">{item.provider}</Text>
          <Text muted size="sm">{item.dispatches} dispatches</Text>
          {item.quotaUntil ? <Badge tone="warning">Quota until {item.quotaUntil}</Badge> : null}
          {item.authUntil ? <Badge tone="danger">Auth until {item.authUntil}</Badge> : null}
        </Row>
        <Button
          size="xs"
          variant="outline"
          disabled={clearingProvider === item.provider}
          onPress={() => onClearCooldown(item.provider)}
        >
          Clear Cooldown
        </Button>
      </Row>
      {item.authError ? <Text tone="danger" size="sm">{item.authError}</Text> : null}
    </Stack>
  )
}

export function UsageTab({
  usage, ledger, filter, loading, clearingProvider, onRefresh, onClearCooldown, onFilterChange,
}: UsageTabProps) {
  const accounts = usage?.accounts ?? []
  const cooldowns = usage?.cooldowns ?? []
  const ledgerRows = ledger?.rows ?? []

  return (
    <Stack gap="md">
      <Row gap="sm" align="center" justify="between" wrap>
        <Text muted size="sm">
          {usage ? `Quota threshold: ${usage.thresholdPercent}%` : 'Provider usage and model ledger'}
        </Text>
        <Button size="sm" variant="outline" icon="refresh" disabled={loading} onPress={onRefresh}>
          Refresh
        </Button>
      </Row>

      {loading && !usage && !ledger ? <Spinner label="Loading usage" /> : null}

      {usage?.error ? (
        <Card title="Usage Error">
          <Text tone="danger">{usage.error}</Text>
        </Card>
      ) : null}

      <Card title="Subscription Quota">
        {accounts.length === 0 ? (
          <EmptyState title="No subscription quota data" description="No provider account usage was reported." />
        ) : (
          <Stack gap="md">
            {accounts.map((account) => (
              <AccountQuotaCard key={`${account.provider}:${account.agent}`} account={account} />
            ))}
          </Stack>
        )}
      </Card>

      <Card title="Dispatch Cooldowns">
        {cooldowns.length === 0 ? (
          <EmptyState title="No dispatch cooldowns" description="No provider cooldown entries are active." />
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
      </Card>

      <Card title="Model Ledger">
        <Stack gap="md">
          {ledger?.error ? <Text tone="danger">{ledger.error}</Text> : null}
          <Row gap="sm" align="end" wrap>
            <Select
              label="Role"
              value={filter.role ?? 'all'}
              options={ROLE_OPTIONS}
              onChange={(value) => onFilterChange({ ...filter, role: parseLedgerRole(value) })}
            />
            <Input
              label="Since"
              placeholder="YYYY-MM-DD"
              value={filter.since ?? ''}
              onChange={(value) => onFilterChange({ ...filter, since: value.trim() ? value : undefined })}
            />
          </Row>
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
