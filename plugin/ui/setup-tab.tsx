import {
  Badge, Button, Card, Code, Grid, Input, Row, Select, Spinner, Stack, Switch, Text,
} from 'orca'
import type { InitInput, JobDoneEvent } from '../protocol.ts'

export type SetupTabProps = {
  workspacePath: string | null
  hasAidlc: boolean
  initForm: InitInput
  jobRunning: boolean
  jobOutput: string
  lastJob: JobDoneEvent | null
  onInitFormChange: (next: InitInput) => void
  onRunInit: () => void
  onOpenFile: (filePath: string) => void
}

const INIT_MODE_OPTIONS = [
  { value: 'check', label: 'check (Doctor)' },
  { value: 'fix', label: 'fix (Auto-clean routing)' },
  { value: 'add', label: 'add (Add to existing repo)' },
  { value: 'new', label: 'new (Create new project)' },
] as const

export function SetupTab({
  workspacePath, hasAidlc, initForm, jobRunning, jobOutput, lastJob,
  onInitFormChange, onRunInit, onOpenFile,
}: SetupTabProps) {
  const conflicts = lastJob?.conflicts ?? []

  return (
    <Stack gap="md">
      <Card title="Init & Doctor" description={workspacePath ?? 'No local workspace path'}>
        <Stack gap="sm">
          {initForm.mode === 'new' ? (
            <Grid columns={2} gap="sm">
              <Select
                label="Mode"
                value={initForm.mode}
                options={INIT_MODE_OPTIONS}
                disabled={jobRunning}
                onChange={(value) => {
                  if (value !== 'new' && value !== 'add' && value !== 'check' && value !== 'fix') return
                  onInitFormChange({ ...initForm, mode: value, folder: value === 'new' ? initForm.folder : '.' })
                }}
              />
              <Input
                label="New Project Folder"
                placeholder="~/my-new-project"
                value={initForm.folder}
                disabled={jobRunning}
                onChange={(value) => onInitFormChange({ ...initForm, folder: value })}
              />
            </Grid>
          ) : (
            <Select
              label="Mode"
              value={initForm.mode}
              options={INIT_MODE_OPTIONS}
              disabled={jobRunning}
              onChange={(value) => {
                if (value !== 'new' && value !== 'add' && value !== 'check' && value !== 'fix') return
                onInitFormChange({ ...initForm, mode: value, folder: value === 'new' ? '' : '.' })
              }}
            />
          )}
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

      {jobRunning || jobOutput ? (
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
            {jobOutput ? <Code block>{jobOutput}</Code> : null}
          </Stack>
        </Card>
      ) : null}
    </Stack>
  )
}
