import { Badge, Button, Card, EmptyState, Input, Row, Spinner, Stack, Switch, Text, type Tone } from 'orca'
import type { InboxSnapshot, LearnedRuleDecideInput, ProposalDecideInput } from '../protocol.ts'

export type InboxTabProps = {
  inbox: InboxSnapshot | null
  includeDecided: boolean
  loading: boolean
  busyKey: string | null
  notes: Record<string, string>
  ruleWhere: Record<string, string>
  onToggleIncludeDecided: (next: boolean) => void
  onNoteChange: (key: string, value: string) => void
  onRuleWhereChange: (kind: string, value: string) => void
  onDecideProposal: (input: ProposalDecideInput) => void
  onDecideRule: (input: LearnedRuleDecideInput) => void
  onOpenFile: (filePath: string) => void
  onRefresh: () => void
}

function decisionTone(decision: string): Tone {
  if (decision === 'accepted' || decision === 'added') return 'success'
  if (decision === 'rejected' || decision === 'dismissed') return 'danger'
  return 'neutral'
}

function joinPath(dir: string, file: string): string {
  const cleanDir = dir.endsWith('/') ? dir.slice(0, -1) : dir
  const cleanFile = file.startsWith('/') ? file.slice(1) : file
  return `${cleanDir}/${cleanFile}`
}

export function InboxTab({
  inbox, includeDecided, loading, busyKey, notes, ruleWhere,
  onToggleIncludeDecided, onNoteChange, onRuleWhereChange,
  onDecideProposal, onDecideRule, onOpenFile, onRefresh,
}: InboxTabProps) {
  const proposals = inbox?.proposals ?? []
  const rules = inbox?.rules ?? []
  const evidence = inbox?.evidence ?? []

  return (
    <Stack gap="md">
      <Row gap="sm" align="center" justify="between" wrap>
        <Switch label="Show decided" checked={includeDecided} onChange={onToggleIncludeDecided} />
        <Button size="sm" variant="outline" icon="refresh" disabled={loading} onPress={onRefresh}>Refresh</Button>
      </Row>

      {loading && !inbox ? <Spinner label="Loading inbox" /> : null}
      {inbox?.error ? (
        <Card title="Inbox Error"><Text tone="danger">{inbox.error}</Text></Card>
      ) : null}

      <Card title="Worker Proposals">
        {proposals.length === 0 ? (
          <EmptyState title="No worker proposals" description="No proposals are awaiting review." icon="lightbulb" />
        ) : (
          <Stack gap="md">
            {proposals.map((item) => {
              const disabled = busyKey === item.id || Boolean(item.decision)
              const noteValue = notes[item.id] ?? ''
              return (
                <Stack key={item.id} gap="xs">
                  <Row gap="xs" align="center" justify="between" wrap>
                    <Row gap="xs" align="center" wrap>
                      <Text weight="semibold">{item.ticket}</Text>
                      <Badge tone="neutral">{item.role}</Badge>
                      <Text muted size="sm">{item.id}</Text>
                    </Row>
                    {item.decision ? <Badge tone={decisionTone(item.decision)}>{item.decision}</Badge> : null}
                  </Row>
                  <Text>{item.text}</Text>
                  {item.note ? <Text muted size="sm">Note: {item.note}</Text> : null}
                  <Input
                    label={`Note for ${item.id}`}
                    labelHidden
                    placeholder="Decision note"
                    value={noteValue}
                    disabled={disabled}
                    onChange={(value) => onNoteChange(item.id, value)}
                  />
                  <Row gap="xs" wrap>
                    <Button size="xs" tone="success" disabled={disabled} onPress={() => onDecideProposal({ id: item.id, decision: 'accepted', note: noteValue })}>
                      Accept
                    </Button>
                    <Button size="xs" tone="danger" variant="outline" disabled={disabled} onPress={() => onDecideProposal({ id: item.id, decision: 'rejected', note: noteValue })}>
                      Reject
                    </Button>
                  </Row>
                </Stack>
              )
            })}
          </Stack>
        )}
      </Card>

      <Card title="Learned Rules">
        {rules.length === 0 ? (
          <EmptyState title="No learned rules" description="No repeated failure kinds require action." icon="book" />
        ) : (
          <Stack gap="md">
            {rules.map((item) => {
              const disabled = busyKey === item.kind || Boolean(item.decision)
              const whereValue = ruleWhere[item.kind] ?? 'docs/ARCHITECTURE.md'
              const noteValue = notes[item.kind] ?? ''
              return (
                <Stack key={item.kind} gap="xs">
                  <Row gap="xs" align="center" justify="between" wrap>
                    <Row gap="xs" align="center" wrap>
                      <Text weight="semibold">{item.kind}</Text>
                      <Badge tone="accent">{item.count} {item.count === 1 ? 'ticket' : 'tickets'}</Badge>
                    </Row>
                    {item.decision ? <Badge tone={decisionTone(item.decision)}>{item.decision}</Badge> : null}
                  </Row>
                  {item.examples.slice(0, 3).map((example, idx) => (
                    <Text key={`${item.kind}:${idx}`} muted size="sm">{example}</Text>
                  ))}
                  <Row gap="sm" wrap>
                    <Input
                      label={`Target file (${item.kind})`}
                      placeholder="docs/ARCHITECTURE.md"
                      value={whereValue}
                      disabled={disabled}
                      onChange={(value) => onRuleWhereChange(item.kind, value)}
                    />
                    <Input
                      label={`Note (${item.kind})`}
                      placeholder="Decision note"
                      value={noteValue}
                      disabled={disabled}
                      onChange={(value) => onNoteChange(item.kind, value)}
                    />
                  </Row>
                  <Row gap="xs" wrap>
                    <Button size="xs" tone="success" disabled={disabled} onPress={() => onDecideRule({ kind: item.kind, decision: 'added', where: whereValue, note: noteValue })}>
                      Add Rule
                    </Button>
                    <Button size="xs" tone="danger" variant="outline" disabled={disabled} onPress={() => onDecideRule({ kind: item.kind, decision: 'dismissed', where: whereValue, note: noteValue })}>
                      Dismiss
                    </Button>
                  </Row>
                </Stack>
              )
            })}
          </Stack>
        )}
      </Card>

      <Card title="Visual Evidence">
        {evidence.length === 0 ? (
          <EmptyState title="No visual evidence" description="No Playwright evidence folders were found." icon="folder" />
        ) : (
          <Stack gap="md">
            {evidence.map((item) => (
              <Stack key={`${item.ticket}:${item.dir}`} gap="xs">
                <Text weight="semibold">{item.ticket}</Text>
                {item.files.length === 0 ? (
                  <Text muted size="sm">No files in evidence folder.</Text>
                ) : (
                  <Row gap="xs" wrap>
                    {item.files.map((file) => (
                      <Button key={file} size="xs" variant="outline" icon="file" onPress={() => onOpenFile(joinPath(item.dir, file))}>
                        {file}
                      </Button>
                    ))}
                  </Row>
                )}
              </Stack>
            ))}
          </Stack>
        )}
      </Card>
    </Stack>
  )
}
