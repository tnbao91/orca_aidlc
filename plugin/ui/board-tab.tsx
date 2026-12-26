import { atom, read, set, Badge, Box, Button, Callout, Card, Collapsible, EmptyState, Grid, Progress, RelativeTime, Row, Skeleton, Stack, Text, type Tone } from 'orca'
import type { BoardColumn, BoardData, BoardTicket, HealthItem, LiveAgentInfo, LiveSyncSnapshot, ProviderAccountUsage, ProviderCooldown } from '../protocol.ts'

export type BoardTabProps = {
  board: BoardData | null
  cooldowns?: ProviderCooldown[]
  cooldownMessage?: string | null
  clearingProvider?: string | null
  liveSync?: LiveSyncSnapshot | null
  accounts?: ProviderAccountUsage[]
  loading: boolean
  onRefresh: () => void
  onOpenFile: (filePath: string) => void
  onClearCooldown?: (provider: string) => void
  onFocusTerminal?: (terminalId: string) => void
  onOpenWorkspace?: (workspaceId: string) => void
  onOpenInbox?: () => void
}

const selectedStatus = atom<BoardColumn | null>(null)
const COLUMNS: readonly { key: BoardColumn; label: string; tone: Tone }[] = [
  { key: 'needs_you', label: 'Needs you', tone: 'danger' },
  { key: 'running', label: 'Running', tone: 'accent' },
  { key: 'waiting_lead', label: 'Waiting Lead', tone: 'warning' },
  { key: 'pending', label: 'Pending', tone: 'neutral' },
  { key: 'done', label: 'Done', tone: 'success' },
]

function parseTimestamp(value: string | null): number | null {
  if (!value) return null
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : null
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

function matchAgent(ticket: BoardTicket, agents: LiveAgentInfo[]): LiveAgentInfo | undefined {
  return agents.find((agent) => [agent.taskTitle, agent.title].some((title) => title && (title === ticket.title || title.split(/[^a-zA-Z0-9-]+/).includes(ticket.id))))
}

function TicketRow({ ticket, agent, onOpenFile, onFocusTerminal, onOpenInbox }: {
  ticket: BoardTicket; agent?: LiveAgentInfo; onOpenFile: (path: string) => void
  onFocusTerminal?: (id: string) => void; onOpenInbox?: () => void
}) {
  const meta = [ticket.provider && `provider: ${ticket.provider}`, ticket.agent && `agent: ${ticket.agent}`, ticket.role && `role: ${ticket.role}`, ticket.failures > 0 && `failures: ${ticket.failures}`].filter(Boolean)
  return <Box padding="sm" radius="md" border={ticket.column === 'needs_you' ? 'danger' : ticket.column === 'running' ? 'accent' : true} background="card">
    <Stack gap="xs">
      <Row gap="sm" align="center" justify="between" wrap>
        <Row gap="xs" align="center" wrap><Text weight="semibold">{ticket.id}</Text><Text>{ticket.title}</Text></Row>
        <Row gap="xs" align="center" wrap>
          {ticket.proposalsCount > 0 ? <Button size="xs" variant="outline" onPress={() => onOpenInbox?.()}>{ticket.proposalsCount} proposals</Button> : null}
          <Badge tone={statusTone(ticket)}>{ticket.status || ticket.column}</Badge>
        </Row>
      </Row>
      {meta.length ? <Text muted size="sm">{meta.join(' · ')}</Text> : null}
      {ticket.dependsOn.length ? <Badge tone="warning">Waiting on: {ticket.dependsOn.join(', ')}</Badge> : null}
      {ticket.blockedReason ? <Text tone="danger" size="sm">{ticket.blockedReason}</Text> : null}
      {agent ? <Row gap="xs" align="center" wrap><Badge tone="accent">{agent.state}</Badge><RelativeTime at={agent.stateStartedAt} format="duration" muted />{agent.terminalId ? <Button size="xs" variant="outline" icon="terminal" onPress={() => onFocusTerminal?.(agent.terminalId!)}>Focus Terminal</Button> : null}</Row> : null}
      <Row gap="xs" align="center" wrap>
        {ticket.handoffPath ? <Button size="xs" variant="outline" icon="file" onPress={() => onOpenFile(ticket.handoffPath!)}>Handoff</Button> : null}
        {ticket.reviewPath ? <Button size="xs" variant="outline" icon="file-text" onPress={() => onOpenFile(ticket.reviewPath!)}>Review</Button> : null}
        {ticket.evidenceDir ? <Button size="xs" variant="outline" icon="folder" onPress={() => onOpenFile(ticket.evidenceDir!)}>Evidence</Button> : null}
      </Row>
    </Stack>
  </Box>
}

export function BoardTab({ board, cooldowns = [], cooldownMessage, clearingProvider = null, liveSync, accounts = [], loading, onRefresh, onOpenFile, onClearCooldown, onFocusTerminal, onOpenWorkspace, onOpenInbox }: BoardTabProps) {
  const counts = board?.counts ?? { running: 0, needs_you: 0, waiting_lead: 0, pending: 0, done: 0 }
  const selected = read(selectedStatus)
  const hasAlert = cooldowns.some((item) => item.quotaUntil || item.authUntil) || accounts.some((account) => account.windows.some((win) => win.nearLimit)) || (board?.health.some((item) => item.kind !== 'ok') ?? false)
  const worktrees = liveSync?.worktrees.filter((item) => item.workspaceId !== board?.workspace.workspaceId && item.state !== 'inactive') ?? []
  return <Stack gap="md">
    <Grid columns={5} gap="xs">{COLUMNS.map((col) => <Box key={col.key} padding="xs" radius="md" border={selected === col.key ? col.tone : true} background={selected === col.key ? 'muted' : 'card'}><Button size="xs" variant="ghost" onPress={() => set(selectedStatus, selected === col.key ? null : col.key)}>{`${col.label}: ${counts[col.key]}`}</Button></Box>)}</Grid>
    <Button size="sm" variant="outline" icon="refresh" disabled={loading} onPress={onRefresh}>Refresh</Button>
    {loading && !board ? <Skeleton shape="block" lines={3} label="Loading board" /> : null}
    {board?.error ? <Callout tone="danger" title="Board Error" icon="error"><Text>{board.error}</Text></Callout> : null}
    {worktrees.length ? <Row gap="xs" align="center" wrap><Text weight="semibold">Active Worktrees</Text>{worktrees.map((item) => <Button key={item.workspaceId} size="xs" variant="outline" onPress={() => onOpenWorkspace?.(item.workspaceId)}>Open Worktree: {item.name}</Button>)}</Row> : null}
    {board && board.tickets.length === 0 ? <EmptyState title="No tickets" description="No tickets were found in docs/BOARD.json or active dispatch state." icon="layers" /> : null}
    {board ? COLUMNS.map((col) => {
      const items = board.tickets.filter((ticket) => ticket.column === col.key)
      if (!items.length || (selected && selected !== col.key)) return null
      const content = <Stack gap="sm">{items.map((ticket) => <TicketRow key={ticket.id} ticket={ticket} agent={matchAgent(ticket, liveSync?.agents ?? [])} onOpenFile={onOpenFile} onFocusTerminal={onFocusTerminal} onOpenInbox={onOpenInbox} />)}</Stack>
      return col.key === 'done' ? <Collapsible key={col.key} title={`Done (${items.length})`} defaultOpen={items.length <= 3}>{content}</Collapsible> : <Card key={col.key} title={`${col.label} (${items.length})`}>{content}</Card>
    }) : null}
    <Collapsible title="System Status" description={`${cooldowns.length} providers · ${accounts.length} accounts · ${board?.health.length ?? 0} checks`} defaultOpen={hasAlert}>
      <Stack gap="sm">
        <Text weight="semibold">Dispatch Cooldowns</Text>
        {cooldownMessage ? <Text size="sm" tone="accent">{cooldownMessage}</Text> : null}
        {cooldowns.length === 0 ? <EmptyState title="No dispatch history yet" description="Provider dispatch counts and cooldowns appear here after running tickets." /> : cooldowns.map((item) => <CooldownRow key={item.provider} item={item} clearingProvider={clearingProvider} onClearCooldown={onClearCooldown ?? (() => {})} />)}
        {accounts.filter((account) => account.windows.length > 0).map((account) => <Stack key={`${account.provider}:${account.agent}`} gap="xs">{account.windows.map((win) => <Progress key={win.label} label={`${account.provider} ${win.label}`} value={win.percent} />)}</Stack>)}
        <Text weight="semibold">Quick Health</Text>
        {board?.health.map((item, idx) => <Row key={`${item.kind}-${item.label}-${idx}`} gap="sm" align="center" wrap><Badge tone={healthTone(item.kind)}>{item.kind.toUpperCase()}</Badge><Text weight="medium">{item.label}</Text>{item.detail ? <Text muted size="sm">{item.detail}</Text> : null}</Row>)}
      </Stack>
    </Collapsible>
  </Stack>
}
