import {
  Badge, Button, Card, Code, Collapsible, Input, Row, Select, Spinner, Stack, Switch, Table, Text,
  type TableColumn, type TableRow,
} from 'orca'
import type { BisectInput, InitInput, JobDoneEvent, UpgradePlanItem, UpgradePlanResult } from '../protocol.ts'

export type SetupTabProps = {
  workspacePath: string | null
  hasAidlc: boolean
  initForm: InitInput
  upgradePlan: UpgradePlanResult | null
  bisectForm: BisectInput
  jobRunning: boolean
  jobOutput: string
  lastJob: JobDoneEvent | null
  onInitFormChange: (next: InitInput) => void
  onRunInit: () => void
  onRunUpgradePlan: (diff: boolean) => void
  onRunUpgradeApply: () => void
  onBisectFormChange: (next: BisectInput) => void
  onRunBisect: () => void
  onOpenFile: (filePath: string) => void
}

const INIT_MODE_OPTIONS = ['new', 'add', 'check', 'fix'].map((value) => ({ value, label: value }))

const UPGRADE_COLUMNS: readonly TableColumn[] = [
  { key: 'action', label: 'Action' },
  { key: 'path', label: 'Path' },
  { key: 'why', label: 'Why' },
]

function parseInitMode(value: string): InitInput['mode'] {
  if (value === 'new' || value === 'add' || value === 'check' || value === 'fix') return value
  return 'check'
}

function parseOptionalPositiveInt(raw: string): number | undefined {
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  const num = Number(trimmed)
  return Number.isInteger(num) && num > 0 ? num : undefined
}

function toUpgradeRow(item: UpgradePlanItem, index: number): TableRow {
  return {
    key: `${item.action}:${item.path}:${index}`,
    cells: { action: item.action, path: item.path, why: item.why },
  }
}

export function SetupTab({
  workspacePath, hasAidlc, initForm, upgradePlan, bisectForm, jobRunning, jobOutput, lastJob,
  onInitFormChange, onRunInit, onRunUpgradePlan, onRunUpgradeApply,
  onBisectFormChange, onRunBisect, onOpenFile,
}: SetupTabProps) {
  const upgradeDisabled = jobRunning || !hasAidlc
  const bisectDisabled = jobRunning || !hasAidlc || !bisectForm.cmd.trim()
  const conflicts = lastJob?.conflicts ?? []

  return (
    <Stack gap="md">
      <Card title="Init & Doctor">
        <Stack gap="sm">
          <Row gap="sm" align="end" wrap>
            <Select
              label="Mode"
              value={initForm.mode}
              options={INIT_MODE_OPTIONS}
              disabled={jobRunning}
              onChange={(value) => onInitFormChange({ ...initForm, mode: parseInitMode(value) })}
            />
            <Input
              label="Folder"
              placeholder={workspacePath ?? '/path/to/repo'}
              value={initForm.folder}
              disabled={jobRunning}
              onChange={(value) => onInitFormChange({ ...initForm, folder: value })}
            />
          </Row>
          {initForm.mode === 'new' ? (
            <Switch
              label="Create GitHub repository"
              checked={Boolean(initForm.github)}
              disabled={jobRunning}
              onChange={(checked) => onInitFormChange({ ...initForm, github: checked })}
            />
          ) : null}
          <Row gap="xs">
            <Button size="sm" tone="accent" icon="play" disabled={jobRunning} onPress={onRunInit}>Run Init</Button>
          </Row>
        </Stack>
      </Card>

      <Card title="Template Upgrade">
        <Stack gap="sm">
          <Text muted size="sm">Current commit: {upgradePlan?.currentCommit ?? 'unknown'}</Text>
          <Row gap="xs" wrap>
            <Button size="sm" variant="outline" disabled={upgradeDisabled} onPress={() => onRunUpgradePlan(false)}>Check Plan</Button>
            <Button size="sm" variant="outline" disabled={upgradeDisabled} onPress={() => onRunUpgradePlan(true)}>Plan + Diff</Button>
            <Button size="sm" tone="accent" disabled={upgradeDisabled} onPress={onRunUpgradeApply}>Apply Upgrade</Button>
          </Row>
          {upgradePlan?.error ? <Text tone="danger" size="sm">{upgradePlan.error}</Text> : null}
          {upgradePlan ? (
            <Stack gap="sm">
              <Table label="Upgrade Plan" columns={UPGRADE_COLUMNS} rows={upgradePlan.items.map(toUpgradeRow)} emptyText="Already up to date." />
              <Collapsible title="Upgrade Diff">
                <Code block>{upgradePlan.diff || 'No diff available.'}</Code>
              </Collapsible>
            </Stack>
          ) : null}
          {conflicts.length > 0 ? (
            <Stack gap="xs">
              <Text tone="warning" weight="medium" size="sm">Conflict files</Text>
              <Row gap="xs" wrap>
                {conflicts.map((conflictPath) => (
                  <Button key={conflictPath} size="xs" variant="outline" tone="warning" icon="file" onPress={() => onOpenFile(conflictPath)}>
                    {conflictPath}
                  </Button>
                ))}
              </Row>
            </Stack>
          ) : null}
        </Stack>
      </Card>

      <Card title="Find Bad Ticket (Bisect)">
        <Stack gap="sm">
          <Input
            label="Command"
            placeholder="npm test"
            value={bisectForm.cmd}
            disabled={jobRunning || !hasAidlc}
            onChange={(value) => onBisectFormChange({ ...bisectForm, cmd: value })}
          />
          <Row gap="sm" wrap>
            <Input
              label="Setup (optional)"
              placeholder="npm ci"
              value={bisectForm.setup ?? ''}
              disabled={jobRunning || !hasAidlc}
              onChange={(value) => onBisectFormChange({ ...bisectForm, setup: value.trim() ? value : undefined })}
            />
            <Input
              label="Base ref (optional)"
              placeholder="main"
              value={bisectForm.base ?? ''}
              disabled={jobRunning || !hasAidlc}
              onChange={(value) => onBisectFormChange({ ...bisectForm, base: value.trim() ? value : undefined })}
            />
            <Input
              label="Runs (optional)"
              placeholder="1"
              value={bisectForm.runs !== undefined ? String(bisectForm.runs) : ''}
              disabled={jobRunning || !hasAidlc}
              onChange={(value) => onBisectFormChange({ ...bisectForm, runs: parseOptionalPositiveInt(value) })}
            />
          </Row>
          <Row gap="xs">
            <Button size="sm" tone="accent" icon="search" disabled={bisectDisabled} onPress={onRunBisect}>Run Bisect</Button>
          </Row>
        </Stack>
      </Card>

      {jobRunning || jobOutput ? (
        <Card title="Live Output">
          <Stack gap="sm">
            {jobRunning ? <Spinner label="Running job" /> : null}
            {!jobRunning && lastJob ? (
              <Row gap="xs" align="center">
                <Badge tone={lastJob.ok ? 'success' : 'danger'}>
                  {lastJob.ok ? `Succeeded (exit ${lastJob.code})` : `Failed (exit ${lastJob.code})`}
                </Badge>
              </Row>
            ) : null}
            <Code block>{jobOutput}</Code>
          </Stack>
        </Card>
      ) : null}
    </Stack>
  )
}
