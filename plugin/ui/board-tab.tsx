import {
  Badge, Button, Card, Collapsible, EmptyState, Grid, Input, RelativeTime,
  Row, Select, Separator, Spinner, Stack, Text, type Tone,
} from 'orca'
import type {
  BoardColumn, BoardData, BoardTicket, HealthItem, ModelLedgerFilter, ModelLedgerRow,
  ModelLedgerSummary, ProviderCooldown,
} from '../protocol.ts'

export type BoardTabProps = {
  board: BoardData | null
  cooldowns?: ProviderCooldown[]
  cooldownMessage?: string | null
  clearingProvider?: string | null
  ledger?: ModelLedgerSummary | null
  filter?: ModelLedgerFilter
  sinceDraft?: string
  loading: boolean
  onRefresh: () => void
  onOpenFile: (filePath: string) => void
  onClearCooldown?: (provider: string) => void
  onFilterChange?: (next: ModelLedgerFilter) => void
  onSinceDraftChange?: (value: string) => void
}

const COLUMNS: readonly { key: BoardColumn; label: string; tone: Tone }[] = [
  { key: 'running', label: 'Running', tone: 'accent' },
  { key: 'needs_you', label: 'Needs you', tone: 'danger' },
  { key: 'waiting_lead', label: 'Waiting Lead', tone: 'warning' },
  { key: 'pending', label: 'Pending', tone: 'neutral' },
  { key: 'done', label: 'Done', tone: 'success' },
]

const ROLE_OPTIONS = [
  { value: 'all', label: 'All' },
  { value: 'implement', label: 'implement' },
  { value: 'audit', label: 'audit' },
  { value: 'review', label: 'review' },
] as const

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

function formatDuration(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds)) return '-'
  const total = Math.round(seconds)
  if (total < 60) return `${total}s`
  const mins = Math.floor(total / 60)
  const rem = total % 60
  return rem > 0 ? `${mins}m ${String(rem).padStart(2, '0')}s` : `${mins}m`
}

function extractCleanModelId(row: ModelLedgerRow): string {
  const match = row.model.match(/\(([^)]+)\)/)
  if (match) {
    const inner = match[1]
    const slash = inner.indexOf('/')
    return slash >= 0 ? inner.slice(slash + 1) : inner
  }
  return row.model
}

function LedgerModelRow({ row }: { row: ModelLedgerRow }) {
  const modelId = extractCleanModelId(row)
  const problemEntries = Object.entries(row.problems).filter(([, count]) => count > 0)
  const implTotal = row.implPassed + row.implFailed
  const auditTotal = row.auditPassed + row.auditFailed
  const implTone: Tone = implTotal === 0 ? 'neutral' : row.implFailed === 0 ? 'success' : 'warning'
  const auditTone: Tone = auditTotal === 0 ? 'neutral' : row.auditFailed === 0 ? 'success' : 'warning'

  return (
    <Stack gap="xs">
      <Row gap="sm" align="center" justify="between" wrap>
        <Row gap="xs" align="center" wrap>
          <Text weight="semibold">{row.agent || modelId}</Text>
          {row.agent && modelId !== row.agent ? <Text muted size="sm">{modelId}</Text> : null}
        </Row>
        <Row gap="xs" align="center" wrap>
          <Badge tone="accent">{row.provider}</Badge>
          <Badge tone="neutral">{`${row.runs} ${row.runs === 1 ? 'run' : 'runs'}`}</Badge>
          {row.medianSeconds !== null ? (
            <Text muted size="sm">{formatDuration(row.medianSeconds)}</Text>
          ) : null}
        </Row>
      </Row>
      <Row gap="xs" align="center" wrap>
        <Badge tone={implTone}>{`Impl ${row.implPassed}/${row.implFailed}`}</Badge>
        <Badge tone={auditTone}>{`Audit ${row.auditPassed}/${row.auditFailed}`}</Badge>
        {problemEntries.map(([kind, count]) => (
          <Badge key={kind} tone="danger">{`${kind}: ${count}`}</Badge>
        ))}
      </Row>
    </Stack>
  )
}

function healthTone(kind: HealthItem['kind']): Tone {
  if (kind === 'ok') return 'success'
  if (kind === 'warn') return 'warning'
  return 'danger'
}

function statusTone(ticket: BoardTicket): Tone {
  if (ticket.column === 'done') return 'success'
  if (ticket.column === 'needs_you') return 'danger'
  if (ticket.column === 'running') return 'accent'
  if (ticket.column === 'waiting_lead') return 'warning'
  return 'neutral'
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

function TicketRow({ ticket, onOpenFile }: { ticket: BoardTicket; onOpenFile: (filePath: string) => void }) {
  const metaParts: string[] = []
  if (ticket.provider) metaParts.push(`provider: ${ticket.provider}`)
  if (ticket.agent) metaParts.push(`agent: ${ticket.agent}`)
  if (ticket.role) metaParts.push(`role: ${ticket.role}`)
  if (ticket.failures > 0) metaParts.push(`failures: ${ticket.failures}`)

  return (
    <Stack gap="xs">
      <Row gap="sm" align="center" justify="between" wrap>
        <Row gap="xs" align="center" wrap>
          <Text weight="semibold">{ticket.id}</Text>
          <Text>{ticket.title}</Text>
        </Row>
        <Row gap="xs" align="center" wrap>
          {ticket.proposalsCount > 0 ? (
            <Badge tone="warning">{ticket.proposalsCount} proposals</Badge>
          ) : null}
          <Badge tone={statusTone(ticket)}>{ticket.status || ticket.column}</Badge>
        </Row>
      </Row>
      {metaParts.length > 0 ? (
        <Text muted size="sm">{metaParts.join(' · ')}</Text>
      ) : null}
      {ticket.blockedReason ? (
        <Text tone="danger" size="sm">{ticket.blockedReason}</Text>
      ) : null}
      {ticket.handoffPath || ticket.reviewPath || ticket.evidenceDir ? (
        <Row gap="xs" align="center" wrap>
          {ticket.handoffPath ? (
            <Button size="xs" variant="outline" icon="file" onPress={() => onOpenFile(ticket.handoffPath!)}>
              Handoff
            </Button>
          ) : null}
          {ticket.reviewPath ? (
            <Button size="xs" variant="outline" icon="file-text" onPress={() => onOpenFile(ticket.reviewPath!)}>
              Review
            </Button>
          ) : null}
          {ticket.evidenceDir ? (
            <Button size="xs" variant="outline" icon="folder" onPress={() => onOpenFile(ticket.evidenceDir!)}>
              Evidence
            </Button>
          ) : null}
        </Row>
      ) : null}
    </Stack>
  )
}

export function BoardTab({
  board, cooldowns, cooldownMessage, clearingProvider = null, ledger, filter, sinceDraft,
  loading, onRefresh, onOpenFile, onClearCooldown, onFilterChange, onSinceDraftChange,
}: BoardTabProps) {
  const counts = board?.counts ?? { running: 0, needs_you: 0, waiting_lead: 0, pending: 0, done: 0 }
  const hasHealthIssue = board?.health.some((item) => item.kind === 'fail' || item.kind === 'warn') ?? false
  const ledgerRows = ledger?.rows ?? []
  const effectiveFilter = filter ?? {}
  const effectiveSince = sinceDraft !== undefined ? sinceDraft : (effectiveFilter.since ?? '')
  const trimmedSince = effectiveSince.trim()
  const sinceInvalid = trimmedSince.length > 0 && !DATE_RE.test(trimmedSince)

  const applySince = () => {
    if (sinceInvalid || !onFilterChange) return
    onFilterChange(buildCleanFilter(effectiveFilter.role, trimmedSince || undefined))
  }

  return (
    <Stack gap="md">
      <Row gap="sm" align="center" justify="between" wrap>
        <Row gap="xs" align="center" wrap>
          {COLUMNS.map((col) => (
            <Badge key={col.key} tone={col.tone}>
              {col.label}: {counts[col.key]}
            </Badge>
          ))}
        </Row>
        <Button size="sm" variant="outline" icon="refresh" disabled={loading} onPress={onRefresh}>
          Refresh
        </Button>
      </Row>

      {cooldowns !== undefined && onClearCooldown ? (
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
      ) : null}

      {ledger !== undefined && onFilterChange ? (
        <Card title="Model Ledger">
          <Stack gap="md">
            {ledger?.error ? <Text tone="danger">{ledger.error}</Text> : null}
            <Grid columns={2} gap="sm">
              <Select
                label="Role"
                value={effectiveFilter.role ?? 'all'}
                options={ROLE_OPTIONS}
                onChange={(value) => onFilterChange(buildCleanFilter(parseLedgerRole(value), effectiveFilter.since))}
              />
              <Input
                label="Since"
                placeholder="YYYY-MM-DD"
                value={effectiveSince}
                invalid={sinceInvalid}
                onChange={(value) => {
                  if (onSinceDraftChange) {
                    onSinceDraftChange(value)
                    if (!value.trim() && effectiveFilter.since) onFilterChange(buildCleanFilter(effectiveFilter.role, undefined))
                  } else {
                    const trimmed = value.trim()
                    if (!trimmed || DATE_RE.test(trimmed)) {
                      onFilterChange(buildCleanFilter(effectiveFilter.role, trimmed || undefined))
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
                      onFilterChange(buildCleanFilter(effectiveFilter.role, undefined))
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
              <Stack gap="sm">
                {ledgerRows.map((row, idx) => (
                  <Stack key={`${row.provider}:${row.agent}:${row.model}`} gap="sm">
                    {idx > 0 ? <Separator /> : null}
                    <LedgerModelRow row={row} />
                  </Stack>
                ))}
              </Stack>
            )}
          </Stack>
        </Card>
      ) : null}

      {loading && !board ? <Spinner label="Loading board" /> : null}

      {board?.error ? (
        <Card title="Board Error">
          <Text tone="danger">{board.error}</Text>
        </Card>
      ) : null}

      {board && board.health.length > 0 ? (
        <Collapsible
          title="Quick Health"
          description={`${board.health.length} checks`}
          defaultOpen={hasHealthIssue}
        >
          <Stack gap="xs">
            {board.health.map((item, idx) => (
              <Row key={`${item.kind}-${item.label}-${idx}`} gap="sm" align="center" wrap>
                <Badge tone={healthTone(item.kind)}>{item.kind.toUpperCase()}</Badge>
                <Text weight="medium">{item.label}</Text>
                {item.detail ? <Text muted size="sm">{item.detail}</Text> : null}
              </Row>
            ))}
          </Stack>
        </Collapsible>
      ) : null}

      {board ? (
        board.tickets.length === 0 ? (
          <EmptyState
            title="No tickets"
            description="No tickets were found in docs/BOARD.json or active dispatch state."
            icon="layers"
          />
        ) : (
          <Stack gap="md">
            {COLUMNS.map((col) => {
              const items = board.tickets.filter((t) => t.column === col.key)
              if (items.length === 0) return null
              return (
                <Card key={col.key} title={`${col.label} (${items.length})`}>
                  <Stack gap="md">
                    {items.map((ticket) => (
                      <TicketRow key={`${col.key}-${ticket.id}`} ticket={ticket} onOpenFile={onOpenFile} />
                    ))}
                  </Stack>
                </Card>
              )
            })}
          </Stack>
        )
      ) : null}
    </Stack>
  )
}
