import { atom, read, set, host, Box, Callout, Grid, KeyValue, Skeleton, Separator, Table, Stack, Row, Text, Badge, Card, Button, Input, Select, Collapsible, EmptyState, type TableSort } from 'orca'
import type { ModelLedgerSummary, ModelLedgerFilter, LedgerRun } from '../protocol.ts'

type LedgerTabProps = { data: ModelLedgerSummary | null; filter: ModelLedgerFilter; sinceDraft: string; loading: boolean; error: string | null; onFilter: (filter: ModelLedgerFilter) => void; onSinceDraft: (value: string) => void; onRefresh: () => void }

function formatRate(passed: number, failed: number): string {
  const total = passed + failed
  return total > 0 ? `${Math.round((100 * passed) / total)}%` : '—'
}
function formatFirstPass(passed: number, judged: number): string {
  return judged > 0 ? `${passed}/${judged} (${Math.round((100 * passed) / judged)}%)` : `${passed}/${judged} (—)`
}
function formatSeconds(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return '—'
  if (value === 0) return '0s'
  if (value < 1) return `${Number(value.toFixed(1))}s`
  const total = Math.round(value)
  if (total < 60) return `${total}s`
  const mins = Math.floor(total / 60)
  const rem = total % 60
  return rem > 0 ? `${mins}m${String(rem).padStart(2, '0')}s` : `${mins}m`
}
function formatTokens(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return '—'
  return Math.round(value).toLocaleString('en-US')
}
function formatUsd(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return '—'
  if (value === 0) return '$0.00'
  return value < 0.01 ? `$${value.toFixed(4)}` : `$${value.toFixed(2)}`
}
function groupHistoryByTicket(history: LedgerRun[]): Array<[string, LedgerRun[]]> {
  const byTicket = new Map<string, LedgerRun[]>()
  for (const entry of history) {
    const list = byTicket.get(entry.ticket)
    if (list) list.push(entry)
    else byTicket.set(entry.ticket, [entry])
  }
  return Array.from(byTicket.entries())
}

function attemptLabel(entry: LedgerRun): string {
  if (entry.role !== 'implement') return `Attempt #${entry.attempt}`
  const judged = ['passed', 'gate_failed', 'verify_failed'].includes(entry.outcome)
  const retry = entry.attempt > 1 || (!entry.firstAttempt && (judged || entry.failures > 0))
  return retry ? 'Rework' : 'Initial'
}

const selectedModel = atom('')
const sortBy = atom<TableSort>({ column: 'model', direction: 'asc' })
const exportError = atom<string | null>(null)
const rowKey = (row: ModelLedgerSummary['rows'][number]) => `${row.provider}:${row.agent}:${row.model}`

export function LedgerTab({ data, filter, sinceDraft, loading, error: loadError, onFilter, onSinceDraft, onRefresh }: LedgerTabProps) {
  const error = loadError ?? data?.error ?? null
  const changeFilter = (next: ModelLedgerFilter) => {
    const clean: ModelLedgerFilter = {}
    if (next.role) clean.role = next.role
    if (next.since && next.since.trim()) clean.since = next.since.trim()
    onFilter(clean)
  }
  const applySince = () => changeFilter({ ...filter, since: sinceDraft.trim() || undefined })
  const groupedHistory = data?.history ? groupHistoryByTicket(data.history) : null
  const totalLabel = filter.role || filter.since ? 'Filtered subtotal' : 'Total time'
  const rows = data?.rows ?? []
  const selected = rows.find((row) => rowKey(row) === read(selectedModel)) ?? rows[0]
  const sort = read(sortBy)
  const values = (row: typeof rows[number]): Record<string, string | number | null> => ({ model: row.model, runs: row.runs, pass: row.implPassed + row.implFailed ? row.implPassed / (row.implPassed + row.implFailed) : null, first: row.metrics?.firstJudged ? row.metrics.firstPass / row.metrics.firstJudged : null, median: row.medianSeconds, cost: row.metrics && row.metrics.implCostRuns > 0 ? row.metrics.implCostPerRun : null })
  const ordered = [...rows].sort((a, b) => { const x = values(a)[sort.column]; const y = values(b)[sort.column]; if (x == null) return y == null ? 0 : 1; if (y == null) return -1; const result = typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y)); return sort.direction === 'asc' ? result : -result })
  const sum = (list: Array<number | null | undefined>) => { const present = list.filter((v): v is number => v != null && Number.isFinite(v)); return present.length ? present.reduce((a, b) => a + b, 0) : null }
  const firstPassed = rows.reduce((n, row) => n + (row.metrics?.firstPass ?? 0), 0)
  const firstJudged = rows.reduce((n, row) => n + (row.metrics?.firstJudged ?? 0), 0)
  const exportJson = () => { if (!data || !host.has('files.saveAs')) { set(exportError, 'Export is unavailable in this host.'); return } void host.call('files.saveAs', { suggestedName: 'model-ledger.json', mimeType: 'application/json', data: JSON.stringify(data, null, 2) }).then(() => set(exportError, null)).catch((error: unknown) => set(exportError, error instanceof Error ? error.message : String(error))) }


  return (
    <Stack gap="md">
      <Row gap="sm" align="end" wrap>
        <Select
          label="Role"
          value={filter.role ?? 'all'}
          options={[
            { value: 'all', label: 'All' },
            { value: 'review', label: 'Review' },
            { value: 'implement', label: 'Implement' },
            { value: 'audit', label: 'Audit' },
          ]}
          onChange={(value) => changeFilter({ ...filter, role: value === 'review' || value === 'implement' || value === 'audit' ? value : undefined })}
        />
        <Input
          label="Since"
          placeholder="YYYY-MM-DD"
          value={sinceDraft}
          onChange={(value) => onSinceDraft(value)}
          onSubmit={applySince}
        />
        <Button size="sm" variant="outline" disabled={loading} onPress={applySince}>Apply</Button>
        <Button size="sm" variant="outline" icon="refresh" disabled={loading} onPress={() => onRefresh()}>Refresh</Button>
        <Button size="sm" variant="outline" disabled={!data} onPress={exportJson}>Export JSON</Button>
      </Row>
      {read(exportError) ? <Callout tone="warning" title="Export unavailable"><Text>{read(exportError)}</Text></Callout> : null}

      {loading ? <Skeleton shape="block" lines={3} label="Loading ledger" /> : null}
      {error ? (
        <Callout tone="danger" title="Ledger Error" icon="error"><Text tone="danger">{error}</Text></Callout>
      ) : null}

      {data && data.rows.length === 0 ? (
        <Card title="Model Overview">
          <EmptyState title="No ledger runs found" description="No runs matched the current filters." icon="bar-chart-3" />
        </Card>
      ) : null}

      {data ? <Stack gap="sm">
        <Box padding="sm" radius="md" border background="muted"><Grid columns={4} minItemWidth="xs" gap="xs">
          <KeyValue items={[{ label: 'Total Runs', value: data.totalRuns }]} />
          <KeyValue items={[{ label: 'Total Cost (USD)', value: formatUsd(sum(rows.map((row) => row.metrics && row.metrics.costRuns > 0 ? row.metrics.costUsd : null))) }]} />
          <KeyValue items={[{ label: 'Total Tokens', value: formatTokens(sum(rows.map((row) => row.metrics && row.metrics.tokenRuns > 0 ? row.metrics.totalTokens : null))) }]} />
          <KeyValue items={[{ label: 'Global First-Pass Rate', value: formatFirstPass(firstPassed, firstJudged) }]} />
        </Grid></Box>
        <Table label="Model comparison" columns={[{ key: 'model', label: 'Model', sortable: true }, { key: 'runs', label: 'Runs', sortable: true }, { key: 'pass', label: 'Pass %', sortable: true }, { key: 'first', label: '1st Pass', sortable: true }, { key: 'median', label: 'Median', hideBelow: 'sm', sortable: true }, { key: 'cost', label: 'Cost/Impl', hideBelow: 'sm', sortable: true }]} rows={ordered.map((row) => ({ key: rowKey(row), cells: { model: row.model, runs: row.runs, pass: formatRate(row.implPassed, row.implFailed), first: row.metrics ? formatFirstPass(row.metrics.firstPass, row.metrics.firstJudged) : '—', median: formatSeconds(row.medianSeconds), cost: formatUsd(row.metrics && row.metrics.implCostRuns > 0 ? row.metrics.implCostPerRun : null) } }))} sort={sort} onSortChange={(next) => set(sortBy, next)} selectionMode="single" selected={selected ? [rowKey(selected)] : []} onSelectionChange={({ keys }) => set(selectedModel, keys[0] ?? '')} />
      </Stack> : null}
      {selected ? [selected].map((row) => {
        const reviewCount = row.reviewRuns ?? ((row.reviewOk ?? 0) + (row.reviewNeedsWork ?? 0))
        const implCount = row.implRuns ?? (row.implPassed + row.implFailed)
        const auditCount = row.auditRuns ?? (row.auditPassed + row.auditFailed)
        const implVerdicts = row.implPassed + row.implFailed
        const m = row.metrics
        const problemsText = Object.entries(row.problems).map(([key, value]) => `${key}: ${value}`).join(', ') || 'none'
        return (
          <Card key={`${row.provider}:${row.agent}:${row.model}`} title={row.model}>
            <Stack gap="xs">
              <KeyValue items={[{ label: 'Runs & Roles', value: `${row.runs} runs · Review ${reviewCount} / Impl ${implCount} / Audit ${auditCount}` }, { label: 'Total time', value: formatSeconds(m?.totalSeconds) }, { label: 'Verdict median', value: formatSeconds(row.medianSeconds) }, { label: 'Tokens', value: `${formatTokens(m?.totalTokens)} (${m ? `${m.tokenRuns}/${row.runs} runs` : 'unavailable'})` }, { label: 'USD', value: `${formatUsd(m?.costUsd)} (${m ? `${m.costRuns}/${row.runs} runs` : 'unavailable'})` }, { label: 'Problems', value: problemsText }]} />
              <Text size="sm" weight="medium">
                {`${row.runs} ${row.runs === 1 ? 'run' : 'runs'} · Review ${reviewCount} / Impl ${implCount} / Audit ${auditCount}`}
              </Text>
              <Text size="sm">
                {`Total time: ${formatSeconds(m?.totalSeconds)} · Verdict median: ${formatSeconds(row.medianSeconds)}`}
              </Text>
              <Text size="sm">
                {`Tokens: ${formatTokens(m?.totalTokens)} (${m ? `${m.tokenRuns}/${row.runs} runs` : 'unavailable'}) · USD: ${formatUsd(m?.costUsd)} (${m ? `${m.costRuns}/${row.runs} runs` : 'unavailable'})`}
              </Text>
              <Text muted size="sm">{`Problems: ${problemsText}`}</Text>
              <Collapsible title="Implementation">
                <Stack gap="xs">
                  <KeyValue items={[{ label: 'Gate rate', value: formatRate(row.implPassed, row.implFailed) }, { label: 'Audits of own work', value: m ? formatRate(m.auditedPassed, m.auditedFailed) : '—' }, { label: 'First pass', value: m ? formatFirstPass(m.firstPass, m.firstJudged) : '—' }, { label: 'Impl median & P90', value: `${formatSeconds(m?.implMedianSeconds)} / ${formatSeconds(m?.implP90Seconds)}` }, { label: 'Median tokens/impl', value: formatTokens(m?.implMedianTokens) }, { label: 'Cost/impl', value: formatUsd(m?.implCostPerRun) }]} />
                  <Text size="sm">{`Gate: ${row.implPassed} passed, ${row.implFailed} failed (${formatRate(row.implPassed, row.implFailed)})`}</Text>
                  <Text size="sm">{`Audits of own work: ${m ? `${m.auditedPassed} passed, ${m.auditedFailed} failed (${formatRate(m.auditedPassed, m.auditedFailed)})` : '—'}`}</Text>
                  <Text size="sm">{`First pass: ${m ? formatFirstPass(m.firstPass, m.firstJudged) : '—'}`}</Text>
                  <Text size="sm">{`Impl median: ${formatSeconds(m?.implMedianSeconds)} · P90: ${formatSeconds(m?.implP90Seconds)}`}</Text>
                  <Text size="sm">{`Median tokens/impl: ${formatTokens(m?.implMedianTokens)} (${m ? `${m.implTokenRuns}/${implVerdicts} runs` : 'unavailable'})`}</Text>
                  <Text size="sm">{`Cost/impl: ${formatUsd(m?.implCostPerRun)} (${m ? `${m.implCostRuns}/${implVerdicts} runs` : 'unavailable'})`}</Text>
                  {!m ? <Text muted size="sm">Detailed metrics unavailable for legacy summary.</Text> : null}
                </Stack>
              </Collapsible>
            </Stack>
          </Card>
        )
      }) : null}

      <Card title="History">
        <Stack gap="md">
          {groupedHistory === null ? (
            <Text muted size="sm">History unavailable for legacy summary.</Text>
          ) : groupedHistory.length === 0 ? (
            <Text muted size="sm">No run history recorded.</Text>
          ) : (
            groupedHistory.map(([ticket, runs]) => {
              const secValues = runs.map((entry) => entry.seconds).filter((v): v is number => v != null && Number.isFinite(v))
              const tokValues = runs.map((entry) => entry.usage?.total).filter((v): v is number => v != null && Number.isFinite(v))
              const costValues = runs.map((entry) => entry.usage?.costUsd).filter((v): v is number => v != null && Number.isFinite(v))
              const totalSec = secValues.length > 0 ? secValues.reduce((sum, v) => sum + v, 0) : null
              const totalTok = tokValues.length > 0 ? tokValues.reduce((sum, v) => sum + v, 0) : null
              const totalCost = costValues.length > 0 ? costValues.reduce((sum, v) => sum + v, 0) : null
              return (
                <Box key={ticket} padding="sm" radius="md" border background="card"><Stack gap="xs"><Separator />
                  <Row gap="xs" align="center" justify="between" wrap>
                    <Text weight="semibold">{ticket}</Text>
                    <Badge tone="neutral">{`${runs.length} ${runs.length === 1 ? 'run' : 'runs'}`}</Badge>
                  </Row>
                  <Text muted size="sm">
                    {`${totalLabel}: ${formatSeconds(totalSec)} (${secValues.length}/${runs.length}) · Tokens: ${formatTokens(totalTok)} (${tokValues.length}/${runs.length}) · USD: ${formatUsd(totalCost)} (${costValues.length}/${runs.length})`}
                  </Text>
                  <Text muted size="sm">{`Retries: ${runs.filter((entry) => entry.role === 'implement' && attemptLabel(entry) === 'Rework').length}`}</Text>
                  {runs.map((entry) => (
                    <Collapsible
                      key={entry.run}
                      title={`${entry.role} · ${entry.model} · ${attemptLabel(entry)} · ${entry.outcome}`}
                    >
                      <Stack gap="xs">
                        <Badge tone={entry.outcome.includes("fail") ? "danger" : entry.outcome.includes("pass") ? "success" : "neutral"}>{entry.outcome}</Badge>
                        <Text size="sm">{`Effort: ${entry.effort || '—'} · Attempt #${entry.attempt}`}</Text>
                        <Text size="sm">{`Duration: ${formatSeconds(entry.seconds)} · Outcome: ${entry.outcome} · Audit: ${entry.auditOutcome ?? '—'}`}</Text>
                        {entry.usage ? (
                          <Text size="sm">
                            {`Usage (${entry.usage.source}): Input ${formatTokens(entry.usage.input)} · Cached ${formatTokens(entry.usage.cached)} · Output ${formatTokens(entry.usage.output)} · Total ${formatTokens(entry.usage.total)} · USD ${formatUsd(entry.usage.costUsd)}`}
                          </Text>
                        ) : (
                          <Text muted size="sm">Usage: unavailable</Text>
                        )}
                      </Stack>
                    </Collapsible>
                  ))}
                </Stack></Box>
              )
            })
          )}
        </Stack>
      </Card>
    </Stack>
  )
}

