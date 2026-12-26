import { Badge, Box, Button, Callout, Card, Code, EmptyState, Input, Markdown, Row, Skeleton, Stack, Switch, Text, Textarea, type Tone } from 'orca'
import type {
  InboxAction, InboxDelivery, InboxRecord, InboxSnapshot, InboxStatus,
  LearnedRuleDecideInput, LearnedRuleItem, ProposalDecideInput, ProposalItem,
} from '../protocol.ts'

export type InboxTabProps = {
  inbox: InboxSnapshot | null
  includeDecided: boolean
  loading: boolean
  busyKey: string | null
  notes: Record<string, string>
  ruleWhere: Record<string, string>
  decisionError?: string | null
  lockedKeys?: Readonly<Record<string, boolean>>
  onToggleIncludeDecided: (next: boolean) => void
  onNoteChange: (key: string, value: string) => void
  onRuleWhereChange: (kind: string, value: string) => void
  onDecideProposal: (input: ProposalDecideInput) => void
  onDecideRule: (input: LearnedRuleDecideInput) => void
  onOpenFile: (filePath: string) => void
  onRefresh: () => void
}

const RULE_WHERE_RE = /^(docs\/ARCHITECTURE\.md|\.agents\/presets\/[A-Za-z0-9_-]+\/slop_rules\.json)$/
const ALLOWED_ACTIONS_BY_KIND: Record<string, readonly InboxAction[]> = {
  proposal: ['apply', 'defer', 'reject', 'discuss'],
  rule: ['approve-rule', 'dismiss', 'discuss'],
  visual: ['approve-visual', 'discuss'],
}
const TERMINAL_STATUSES = new Set<InboxStatus>(['applied', 'rejected', 'deferred'])
const ACTION_LABELS: Record<InboxAction, string> = {
  apply: 'Approve & Apply', defer: 'Accept for Later', reject: 'Reject', discuss: 'Discuss',
  'approve-rule': 'Approve Rule', dismiss: 'Dismiss', 'approve-visual': 'Approve Visual',
}

export function isValidRuleWhere(value: string): boolean { return RULE_WHERE_RE.test(value) }
function decisionTone(decision: string): Tone {
  if (decision === 'accepted' || decision === 'added') return 'success'
  if (decision === 'rejected' || decision === 'dismissed') return 'danger'
  return 'neutral'
}
function deliveryTone(delivery: InboxDelivery): Tone {
  return delivery === 'delivered' ? 'success' : delivery === 'queued' ? 'warning' : 'danger'
}
function statusTone(status: InboxStatus): Tone {
  if (status === 'applied') return 'success'
  if (status === 'approved' || status === 'discussing') return 'warning'
  if (status === 'applying' || status === 'verifying') return 'accent'
  return status === 'rejected' || status === 'failed' ? 'danger' : 'neutral'
}
function actionTone(action: InboxAction): Tone {
  if (action === 'apply' || action === 'approve-rule' || action === 'approve-visual') return 'success'
  return action === 'reject' || action === 'dismiss' ? 'danger' : 'neutral'
}
function joinPath(dir: string, file: string): string {
  const cleanDir = dir.endsWith('/') ? dir.slice(0, -1) : dir
  const cleanFile = file.startsWith('/') ? file.slice(1) : file
  return `${cleanDir}/${cleanFile}`
}
function parseItemId(itemId: string): { kind: string; raw: string } {
  const idx = itemId.indexOf(':')
  return idx < 0 ? { kind: '', raw: itemId } : { kind: itemId.slice(0, idx), raw: itemId.slice(idx + 1) }
}
function normalizeSegments(raw: string): string[] | null {
  if (!raw || raw.includes('\0') || raw.includes('\\')) return null
  const parts = raw.split('/')
  return parts.some((part) => part === '..') ? null : parts.filter((part) => part !== '' && part !== '.')
}
export function isLocalEvidencePath(filePath: string, root: string): boolean {
  if (!filePath || filePath.includes('\0') || filePath.includes('\\')) return false
  if (filePath.startsWith('/')) {
    const cleanRoot = root.replace(/\/+$/, '')
    if (!cleanRoot.startsWith('/')) return false
    const rootSegs = normalizeSegments(cleanRoot)
    const pathSegs = normalizeSegments(filePath)
    if (!rootSegs || !pathSegs || rootSegs.length === 0 || pathSegs.length <= rootSegs.length) return false
    return rootSegs.every((seg, idx) => pathSegs[idx] === seg)
  }
  const relSegs = normalizeSegments(filePath)
  return relSegs !== null && relSegs.length > 0
}
function matchProposal(proposals: ProposalItem[], rawId: string, ticket: string | null): ProposalItem | undefined {
  return ticket ? proposals.find((entry) => entry.id === rawId && entry.ticket === ticket) : undefined
}
function matchRule(rules: LearnedRuleItem[], rawKind: string): LearnedRuleItem | undefined {
  return rules.find((entry) => entry.kind === rawKind)
}

function EvidenceRows({ paths, root, onOpenFile }: { paths: string[]; root: string; onOpenFile: (path: string) => void }) {
  if (paths.length === 0) return null
  return <Stack gap="xs">{paths.map((evPath) => isLocalEvidencePath(evPath, root) ? (
    <Row key={evPath} gap="xs" align="center" wrap>
      <Code>{evPath}</Code>
      <Button size="xs" variant="outline" icon="file" onPress={() => onOpenFile(evPath)}>Open</Button>
    </Row>
  ) : (
    <Stack key={evPath} gap="xs">
      <Text muted size="sm">{evPath.startsWith('/') ? 'External path (copy to inspect; outside workspace):' : 'Unsafe path (outside workspace):'}</Text>
      <Code>{evPath}</Code>
    </Stack>
  ))}</Stack>
}

function RecordDetails({ record }: { record: InboxRecord }) {
  return <Box padding="xs" radius="sm" background="muted"><Stack gap="xs">
    <Row gap="xs" align="center" wrap>
      <Badge tone={deliveryTone(record.delivery)}>Delivery: {record.delivery}</Badge>
      <Badge tone={statusTone(record.status)}>Progress: {record.status}</Badge>
      <Badge tone="neutral">Action: {ACTION_LABELS[record.action] ?? record.action}</Badge>
    </Row>
    {record.status === 'approved' ? <Text muted size="sm">Approved only — waiting for Lead apply and verification (not yet applied).</Text> : record.status === 'applied' ? <Text tone="success" size="sm">Applied and verified.</Text> : null}
    {record.where ? <Text size="sm">Target: {record.where}</Text> : null}
    {record.note ? <Text size="sm">Note: {record.note}</Text> : null}
    {record.result ? <Text size="sm">Result: {record.result}</Text> : null}
    {record.commit ? <Text size="sm">Commit: {record.commit}</Text> : null}
    {record.error ? <Text tone="danger" size="sm">{record.error}</Text> : null}
  </Stack></Box>
}

export function InboxTab({
  inbox, includeDecided, loading, busyKey, notes, ruleWhere,
  decisionError = null, lockedKeys = {},
  onToggleIncludeDecided, onNoteChange, onRuleWhereChange,
  onDecideProposal, onDecideRule, onOpenFile, onRefresh,
}: InboxTabProps) {
  const proposals = inbox?.proposals ?? []
  const rules = inbox?.rules ?? []
  const evidence = inbox?.evidence ?? []
  const state = inbox?.interactive
  const unavailable = loading || busyKey !== null || inbox?.error !== null
  const header = <Stack gap="sm">
    <Row gap="sm" align="center" justify="between" wrap>
      <Switch label="Show decided" checked={includeDecided} onChange={onToggleIncludeDecided} />
      <Button size="sm" variant="outline" icon="refresh" disabled={loading} onPress={onRefresh}>Refresh</Button>
    </Row>
    {decisionError || inbox?.error ? <Callout tone="danger" title="Inbox Error" icon="error"><Stack gap="xs">
      {decisionError ? <Text tone="danger">{decisionError}</Text> : null}
      {inbox?.error && inbox.error !== decisionError ? <Text tone="danger">{inbox.error}</Text> : null}
      <Button size="xs" variant="outline" icon="refresh" disabled={loading} onPress={onRefresh}>Refresh Inbox</Button>
    </Stack></Callout> : null}
  </Stack>

  if (state) {
    const recordsById = new Map<string, InboxRecord>()
    for (const record of state.records) { if (!recordsById.has(record.itemId)) recordsById.set(record.itemId, record) }
    const seenItemIds = new Set<string>()
    const actionableItems = (state.items ?? []).filter((item) => {
      if (seenItemIds.has(item.itemId)) return false
      seenItemIds.add(item.itemId)
      const record = recordsById.get(item.itemId)
      return !record || (record.status === 'discussing' && record.delivery !== 'uncertain')
    })
    const actionableIdSet = new Set(actionableItems.map((item) => item.itemId))
    const historyRecords = Array.from(recordsById.values()).filter((record) => !actionableIdSet.has(record.itemId))
    const visibleRecords = historyRecords.filter(
      (record) => includeDecided || record.delivery !== 'delivered' || !TERMINAL_STATUSES.has(record.status)
    )
    const hiddenDecidedCount = historyRecords.length - visibleRecords.length

    return (
      <Stack gap="md">
        {header}
        <Card title="Actionable decisions">
          <Stack gap="md">
            {actionableItems.length === 0 ? <EmptyState title="No actionable decisions" description="No decisions are awaiting review." icon="check" /> : null}
            {actionableItems.map((item) => {
              const { kind, raw } = parseItemId(item.itemId)
              const proposal = kind === 'proposal' ? matchProposal(proposals, raw, item.ticket) : undefined
              const rule = kind === 'rule' ? matchRule(rules, raw) : undefined
              const discussingRecord = recordsById.get(item.itemId)
              const allowedForKind = ALLOWED_ACTIONS_BY_KIND[kind] ?? []
              const validActions = Array.from(new Set(item.actions.filter((a): a is InboxAction => allowedForKind.includes(a))))
              const showsRuleWhere = validActions.includes('approve-rule')
              const note = notes[item.itemId] ?? ''
              const where = ruleWhere[item.itemId] ?? 'docs/ARCHITECTURE.md'
              const whereValid = isValidRuleWhere(where)
              const isStale = !state.itemIds.includes(item.itemId)
              const isLocked = Boolean(lockedKeys[item.itemId])
              const disabled = unavailable || isLocked || isStale
              return (
                <Box key={item.itemId} padding="sm" radius="md" border={isLocked ? "danger" : isStale ? "warning" : "accent"} background="card"><Stack gap="xs">
                  <Row gap="xs" align="center" justify="between" wrap>
                    <Text weight="semibold">{item.ticket ? `${item.ticket} · ${item.itemId}` : item.itemId}</Text>
                    {isLocked ? <Badge tone="danger">Locked — Refresh required</Badge> : isStale ? <Badge tone="warning">Stale — Refresh required</Badge> : null}
                  </Row>
                  {discussingRecord ? <RecordDetails record={discussingRecord} /> : null}
                  {proposal ? <Row gap="xs" align="center" wrap><Badge tone="neutral">{proposal.role}</Badge><Markdown content={proposal.text} /></Row> : null}
                  {rule ? <Box padding="xs" radius="sm" background="muted"><Stack gap="xs">{rule.examples.map((example, idx) => <Text key={`${item.itemId}:ex:${idx}`} muted size="sm">{example}</Text>)}</Stack></Box> : null}
                  {showsRuleWhere ? (
                    <Stack gap="xs">
                      <Input label={`Target file (${item.itemId})`} placeholder="docs/ARCHITECTURE.md" value={where} invalid={!whereValid} disabled={disabled} onChange={(value) => onRuleWhereChange(item.itemId, value)} />
                      {!whereValid ? <Text tone="danger" size="sm">Target file must be docs/ARCHITECTURE.md or .agents/presets/&lt;name&gt;/slop_rules.json.</Text> : null}
                    </Stack>
                  ) : null}
                  <EvidenceRows paths={item.evidence} root={state.root} onOpenFile={onOpenFile} />
                  <Textarea rows={2} label={`Note for ${item.itemId}`} placeholder="Decision note" value={note} disabled={disabled} onChange={(value) => onNoteChange(item.itemId, value)} />
                  <Row gap="xs" wrap>
                    {validActions.map((action) => {
                      const actionDisabled = disabled || (action === 'approve-rule' && !whereValid)
                      return (
                        <Button
                          key={action} size="xs" tone={actionTone(action)}
                          variant={action === 'apply' || action === 'approve-rule' || action === 'approve-visual' ? 'solid' : 'outline'}
                          disabled={actionDisabled}
                          onPress={() => {
                            if (actionDisabled || !allowedForKind.includes(action)) return
                            if (action === 'approve-rule' && !isValidRuleWhere(where)) return
                            const interactive = {
                              itemId: item.itemId, session: item.session, root: state.root, branch: state.branch, action, note,
                              ...(action === 'approve-rule' ? { where } : {}),
                            }
                            if (kind === 'rule') onDecideRule({ kind: raw, decision: action === 'dismiss' ? 'dismissed' : 'added', where, note, interactive })
                            else onDecideProposal({ id: kind === 'visual' ? item.itemId : raw, decision: action === 'reject' ? 'rejected' : 'accepted', note, interactive })
                          }}
                        >{ACTION_LABELS[action]}</Button>
                      )
                    })}
                  </Row>
                </Stack></Box>
              )
            })}
          </Stack>
        </Card>
        <Card title="Decision history">
          <Stack gap="md">
            {hiddenDecidedCount > 0 ? <Text muted size="sm">{hiddenDecidedCount} decided {hiddenDecidedCount === 1 ? 'item' : 'items'} hidden. Enable &quot;Show decided&quot; for deferred backlog and completed history.</Text> : null}
            {visibleRecords.length === 0 ? <Text muted size="sm">No decision history to show.</Text> : null}
            {visibleRecords.map((record) => {
              const { kind, raw } = parseItemId(record.itemId)
              const proposal = kind === 'proposal' ? matchProposal(proposals, raw, record.ticket) : undefined
              const rule = kind === 'rule' ? matchRule(rules, raw) : undefined
              return (
                <Box key={record.itemId} padding="sm" radius="md" border background="card"><Stack gap="xs">
                  <Text weight="semibold">{record.ticket ? `${record.ticket} · ${record.itemId}` : record.itemId}</Text>
                  <RecordDetails record={record} />
                  {proposal ? <Row gap="xs" align="center" wrap><Badge tone="neutral">{proposal.role}</Badge><Markdown content={proposal.text} /></Row> : null}
                  {rule ? <Box padding="xs" radius="sm" background="muted"><Stack gap="xs">{rule.examples.map((example, idx) => <Text key={`${record.itemId}:ex:${idx}`} muted size="sm">{example}</Text>)}</Stack></Box> : null}
                </Stack></Box>
              )
            })}
          </Stack>
        </Card>
      </Stack>
    )
  }

  if (inbox?.error && !proposals.length && !rules.length) return header

  return (
    <Stack gap="md">
      {header}
      {loading && !inbox ? <Skeleton shape="block" lines={3} label="Loading inbox" /> : null}

      <Card title="Worker Proposals (legacy record-only)">
        {proposals.length === 0 ? (
          <EmptyState title="No worker proposals" description="No proposals are awaiting review." icon="lightbulb" />
        ) : (
          <Stack gap="md">
            {proposals.map((item) => {
              const disabled = unavailable || Boolean(item.decision) || Boolean(lockedKeys[item.id])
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
                  <Textarea
                    rows={2}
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

      <Card title="Learned Rules (legacy record-only)">
        {rules.length === 0 ? (
          <EmptyState title="No learned rules" description="No repeated failure kinds require action." icon="book" />
        ) : (
          <Stack gap="md">
            {rules.map((item) => {
              const disabled = unavailable || Boolean(item.decision) || Boolean(lockedKeys[item.kind])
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
                  <Box padding="xs" radius="sm" background="muted"><Stack gap="xs">{item.examples.slice(0, 3).map((example, idx) => (
                    <Text key={`${item.kind}:${idx}`} muted size="sm">{example}</Text>
                  ))}</Stack></Box>
                  <Row gap="sm" wrap>
                    <Input
                      label={`Target file (${item.kind})`}
                      placeholder="docs/ARCHITECTURE.md"
                      value={whereValue}
                      disabled={disabled}
                      onChange={(value) => onRuleWhereChange(item.kind, value)}
                    />
                    <Textarea
                      rows={2}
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
