import {
  Badge, Button, Card, EmptyState, Heading, Progress, RelativeTime,
  Row, Spinner, Stack, Switch, Text,
} from 'orca'
import type { ProviderAccountUsage, UsageSnapshot } from '../protocol.ts'

export type UsageTabProps = {
  usage: UsageSnapshot | null
  showUninstalled?: boolean
  loading: boolean
  onRefresh: () => void
  onToggleShowUninstalled?: (next: boolean) => void
}

function parseTimestamp(value: string | null): number | null {
  if (!value) return null
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : null
}

function AccountQuotaCard({ account }: { account: ProviderAccountUsage }) {
  return (
    <Card title={`${account.provider} (${account.agent})`}>
      <Stack gap="sm">
        <Row gap="xs" align="center" justify="between" wrap>
          {account.error ? (
            <Badge tone="danger">{account.error}</Badge>
          ) : account.signedIn ? (
            <Badge tone="success">Signed in</Badge>
          ) : (
            <Badge tone="warning">Signed out</Badge>
          )}
          {account.installed === false ? <Badge tone="neutral">CLI not installed</Badge> : null}
        </Row>
        {account.windows.length === 0 ? (
          <Text muted size="sm">No quota windows reported.</Text>
        ) : (
          <Stack gap="sm">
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
    </Card>
  )
}

export function UsageTab({
  usage, showUninstalled = false, loading, onRefresh, onToggleShowUninstalled,
}: UsageTabProps) {
  const allAccounts = usage?.accounts ?? []
  const visibleAccounts = showUninstalled
    ? allAccounts
    : allAccounts.filter((account) => account.installed !== false)
  const hiddenCount = allAccounts.length - visibleAccounts.length

  return (
    <Stack gap="md">
      <Row gap="sm" align="center" justify="between" wrap>
        <Text muted size="sm">
          {usage ? `Quota threshold: ${usage.thresholdPercent}%` : 'Provider subscription usage'}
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

      {loading && !usage ? <Spinner label="Loading usage" /> : null}

      {usage?.error ? (
        <Card title="Usage Error">
          <Text tone="danger">{usage.error}</Text>
        </Card>
      ) : null}

      {visibleAccounts.length === 0 ? (
        <Card title="Subscription Quota">
          <EmptyState
            title="No subscription quota data"
            description={hiddenCount > 0 ? `${hiddenCount} uninstalled provider(s) hidden.` : 'No provider account usage was reported.'}
          />
        </Card>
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
                  <Stack gap="sm">
                    <Heading level={2}>Active Quota ({withQuota.length})</Heading>
                    {withQuota.map((account) => (
                      <AccountQuotaCard key={`${account.provider}:${account.agent}`} account={account} />
                    ))}
                  </Stack>
                ) : null}
                {withoutQuota.length > 0 ? (
                  <Stack gap="sm">
                    <Heading level={2}>No Quota Reported ({withoutQuota.length})</Heading>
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
    </Stack>
  )
}
