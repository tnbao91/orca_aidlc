import { Badge, Button, Card, Collapsible, EmptyState, Row, Spinner, Stack, Text, type Tone } from 'orca'
import type { BoardColumn, BoardData, BoardTicket, HealthItem } from '../protocol.ts'

export type BoardTabProps = {
  board: BoardData | null
  loading: boolean
  onRefresh: () => void
  onOpenFile: (filePath: string) => void
}

const COLUMNS: readonly { key: BoardColumn; label: string; tone: Tone }[] = [
  { key: 'running', label: 'Running', tone: 'accent' },
  { key: 'needs_you', label: 'Needs you', tone: 'warning' },
  { key: 'waiting_lead', label: 'Waiting Lead', tone: 'accent' },
  { key: 'pending', label: 'Pending', tone: 'neutral' },
  { key: 'done', label: 'Done', tone: 'success' },
]

function healthTone(kind: HealthItem['kind']): Tone {
  if (kind === 'ok') return 'success'
  if (kind === 'warn') return 'warning'
  return 'danger'
}

function statusTone(status: string): Tone {
  const upper = status.toUpperCase()
  if (upper === 'DONE' || upper === 'PASSED') return 'success'
  if (upper === 'BLOCKED' || upper === 'FAILED') return 'danger'
  if (upper === 'PENDING_USER_REVIEW' || upper === 'WAITING_LEAD') return 'warning'
  if (upper === 'IN_PROGRESS' || upper === 'RUNNING') return 'accent'
  return 'neutral'
}

function formatTicketMeta(ticket: BoardTicket): string {
  const parts: string[] = []
  if (ticket.provider) parts.push(`provider: ${ticket.provider}`)
  if (ticket.agent) parts.push(`agent: ${ticket.agent}`)
  if (ticket.role) parts.push(`role: ${ticket.role}`)
  if (ticket.failures > 0) parts.push(`failures: ${ticket.failures}`)
  return parts.join(' | ')
}

function TicketRow({ ticket, onOpenFile }: { ticket: BoardTicket; onOpenFile: (filePath: string) => void }) {
  const meta = formatTicketMeta(ticket)
  const actions: { label: string; icon: 'file-text' | 'file' | 'folder'; path: string }[] = []
  if (ticket.handoffPath) actions.push({ label: 'Handoff', icon: 'file-text', path: ticket.handoffPath })
  if (ticket.reviewPath) actions.push({ label: 'Review', icon: 'file', path: ticket.reviewPath })
  if (ticket.evidenceDir) actions.push({ label: 'Evidence', icon: 'folder', path: ticket.evidenceDir })

  return (
    <Stack gap="xs">
      <Row gap="sm" align="center" justify="between" wrap>
        <Row gap="xs" align="center" wrap>
          <Text weight="semibold">{ticket.id}</Text>
          <Text>{ticket.title}</Text>
        </Row>
        <Row gap="xs" align="center" wrap>
          <Badge tone={statusTone(ticket.status)}>{ticket.status}</Badge>
          {ticket.proposalsCount > 0 ? (
            <Badge tone="warning">
              {ticket.proposalsCount} {ticket.proposalsCount === 1 ? 'proposal' : 'proposals'}
            </Badge>
          ) : null}
        </Row>
      </Row>
      {meta ? <Text muted size="sm">{meta}</Text> : null}
      {ticket.blockedReason ? <Text tone="danger" size="sm">{ticket.blockedReason}</Text> : null}
      {actions.length > 0 ? (
        <Row gap="xs" wrap>
          {actions.map((action) => (
            <Button key={action.label} size="xs" variant="outline" icon={action.icon} onPress={() => onOpenFile(action.path)}>
              {action.label}
            </Button>
          ))}
        </Row>
      ) : null}
    </Stack>
  )
}

export function BoardTab({ board, loading, onRefresh, onOpenFile }: BoardTabProps) {
  const counts = board?.counts ?? { running: 0, needs_you: 0, waiting_lead: 0, pending: 0, done: 0 }
  const hasHealthIssue = board?.health.some((item) => item.kind === 'fail' || item.kind === 'warn') ?? false

  return (
    <Stack gap="md">
      <Row gap="sm" align="center" justify="between" wrap>
        <Row gap="xs" align="center" wrap>
          {COLUMNS.map((col) => (
            <Badge key={col.key} tone={counts[col.key] > 0 ? col.tone : 'neutral'}>
              {col.label}: {counts[col.key]}
            </Badge>
          ))}
        </Row>
        <Button size="sm" variant="outline" icon="refresh" disabled={loading} onPress={onRefresh}>
          Refresh
        </Button>
      </Row>

      {loading && !board ? <Spinner label="Loading board" /> : null}

      {board?.error ? (
        <Card title="Board Error">
          <Text tone="danger">{board.error}</Text>
        </Card>
      ) : null}

      {board ? (
        <Collapsible title="Quick Health" defaultOpen={hasHealthIssue}>
          {board.health.length === 0 ? (
            <Text muted size="sm">No health checks reported.</Text>
          ) : (
            <Stack gap="xs">
              {board.health.map((item) => (
                <Row key={`${item.kind}:${item.label}`} gap="sm" align="center" wrap>
                  <Badge tone={healthTone(item.kind)}>{item.kind.toUpperCase()}</Badge>
                  <Text weight="medium" size="sm">{item.label}</Text>
                  <Text muted size="sm">{item.detail}</Text>
                </Row>
              ))}
            </Stack>
          )}
        </Collapsible>
      ) : null}

      {board && board.tickets.length === 0 ? (
        <EmptyState title="No tickets" description="No tickets were found in docs/BOARD.json." icon="layers" />
      ) : null}

      {board && board.tickets.length > 0
        ? COLUMNS.map((col) => {
            const items = board.tickets.filter((ticket) => ticket.column === col.key)
            if (items.length === 0) return null
            return (
              <Card key={col.key} title={`${col.label} (${items.length})`}>
                <Stack gap="md">
                  {items.map((ticket) => (
                    <TicketRow key={ticket.id} ticket={ticket} onOpenFile={onOpenFile} />
                  ))}
                </Stack>
              </Card>
            )
          })
        : null}
    </Stack>
  )
}
