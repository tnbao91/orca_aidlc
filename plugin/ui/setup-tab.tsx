import {
  Badge, Button, Callout, Card, CodeView, Collapsible, Input, RadioGroup, Row, Spinner, Stack, Switch, Text,
} from 'orca'
import type { BisectInput, InitInput, JobDoneEvent, UpgradePlanResult } from '../protocol.ts'

export type SetupTabProps = {
  workspacePath: string | null
  hasAidlc: boolean
  initForm: InitInput
  jobRunning: boolean
  jobOutput: string
  lastJob: JobDoneEvent | null
  upgradePlan: UpgradePlanResult | null
  upgradeLoading: boolean
  bisectForm: BisectInput
  onCheckUpgrade: () => void
  onApplyUpgrade: () => void
  onBisectFormChange: (next: BisectInput) => void
  onRunBisect: () => void
  onInitFormChange: (next: InitInput) => void
  onRunInit: () => void
  onOpenFile: (filePath: string) => void
}

const INIT_MODE_OPTIONS = [
  { value: 'check', label: 'check', description: 'Doctor' },
  { value: 'fix', label: 'fix', description: 'Auto-clean routing' },
  { value: 'add', label: 'add', description: 'Add to existing repo' },
  { value: 'new', label: 'new', description: 'Create new project' },
] as const

export function SetupTab({
  workspacePath, hasAidlc, initForm, jobRunning, jobOutput, lastJob,
  upgradePlan, upgradeLoading, bisectForm, onCheckUpgrade, onApplyUpgrade, onBisectFormChange, onRunBisect,
  onInitFormChange, onRunInit, onOpenFile,
}: SetupTabProps) {
  const conflicts = lastJob?.conflicts ?? []

  return (
    <Stack gap="md">
      <Card title="Init & Doctor" description={workspacePath ?? 'No local workspace path'}>
        <Stack gap="sm">
          <RadioGroup label="Mode" value={initForm.mode} options={INIT_MODE_OPTIONS} disabled={jobRunning} onChange={(value) => {
            if (value !== 'new' && value !== 'add' && value !== 'check' && value !== 'fix') return
            onInitFormChange({ ...initForm, mode: value, folder: value === 'new' ? '' : '.' })
          }} />
          {initForm.mode === 'new' ? <Input label="New Project Folder" placeholder="~/my-new-project" value={initForm.folder} disabled={jobRunning} onChange={(value) => onInitFormChange({ ...initForm, folder: value })} /> : null}
          {initForm.mode === 'new' ? (
            <Switch
              label="Create private GitHub repository (--github)"
              checked={Boolean(initForm.github)}
              disabled={jobRunning}
              onChange={(checked) => onInitFormChange({ ...initForm, github: checked })}
            />
          ) : null}
          <Row gap="xs" align="center" justify="between" wrap>
            <Button size="sm" tone="accent" icon="play" disabled={jobRunning} onPress={onRunInit}>
              Run Init
            </Button>
            <Badge tone={hasAidlc ? 'success' : 'neutral'}>{hasAidlc ? 'Orca AI-DLC initialized' : 'Not initialized'}</Badge>
          </Row>
          {conflicts.length > 0 ? (
            <Stack gap="xs">
              <Text size="sm" tone="warning">Merge conflicts (.upgrade-new):</Text>
              <Row gap="xs" wrap>
                {conflicts.map((conflictPath) => (
                  <Button key={conflictPath} size="xs" variant="outline" icon="file" onPress={() => onOpenFile(conflictPath)}>
                    {conflictPath}
                  </Button>
                ))}
              </Row>
            </Stack>
          ) : null}
        </Stack>
      </Card>

      <Card title="Template Upgrade"><Stack gap="sm">
        <Button size="sm" disabled={upgradeLoading || jobRunning || !hasAidlc} onPress={onCheckUpgrade}>Check Upgrade</Button>
        {upgradePlan ? <Stack gap="xs">
          <Text>Current commit: {upgradePlan.currentCommit ?? 'Unknown'}</Text>
          {upgradePlan.error ? <Callout tone="danger" title="Upgrade Error" icon="error"><Text>{upgradePlan.error}</Text></Callout> : null}
          {upgradePlan.items.map((item, index) => <Text key={`${item.path}:${index}`}>{item.action}: {item.path} — {item.why}</Text>)}
          {upgradePlan.diff ? <CodeView code={upgradePlan.diff} language="diff" maxHeight="md" wrap /> : null}
        </Stack> : null}
        <Button size="sm" disabled={jobRunning || !hasAidlc} onPress={onApplyUpgrade}>Apply Upgrade</Button>
      </Stack></Card>
      <Collapsible title="Find Bad Ticket (Bisect)" description="Locate the ticket commit that broke a failing command"><Stack gap="sm">
        <Input label="Failing command" value={bisectForm.cmd} disabled={jobRunning} onChange={(cmd) => onBisectFormChange({ ...bisectForm, cmd })} />
        <Input label="Setup command" value={bisectForm.setup ?? ''} disabled={jobRunning} onChange={(setup) => onBisectFormChange({ ...bisectForm, setup })} />
        <Button size="sm" disabled={jobRunning || !bisectForm.cmd.trim()} onPress={onRunBisect}>Run Bisect</Button>
      </Stack></Collapsible>
      {jobRunning || jobOutput || lastJob ? (
        <Card title="Live Output">
          <Stack gap="sm">
            <Row gap="xs" align="center" wrap>
              {jobRunning ? <Spinner label="Running job" /> : null}
              {lastJob ? (
                <Badge tone={lastJob.ok ? 'success' : 'danger'}>
                  {lastJob.ok ? `Succeeded (exit ${lastJob.code})` : `Failed (exit ${lastJob.code})`}
                </Badge>
              ) : null}
            </Row>
            {jobOutput ? <CodeView code={jobOutput} label="Live Output" maxHeight="md" wrap /> : null}
          </Stack>
        </Card>
      ) : null}
    </Stack>
  )
}
