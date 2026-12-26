import assert from 'node:assert/strict'
import { describe, mount, test } from 'orca/testing'
import type {
  InboxSnapshot, InitInput, JobDoneEvent, LearnedRuleDecideInput,
  ProposalDecideInput, RoutingData, RoutingSnapshot,
} from '../protocol.ts'
import { InboxTab } from './inbox-tab.tsx'
import { RoutingTab, syncLatestModels } from './routing-tab.tsx'
import { SetupTab } from './setup-tab.tsx'

function makeRoutingData(): RoutingData {
  return {
    providers: { anthropic: true, google: false },
    catalog: [
      { agent: 'claude', provider: 'anthropic', tier: 2 },
      { agent: 'gemini', provider: 'google', tier: 1 },
    ],
    provider_groups: { subscription: ['anthropic'], payg: ['google'] },
    quota_cooldown_minutes: 30, auth_cooldown_minutes: 60, auth_watch: true, auth_settle_seconds: 15,
    worker_idle_minutes: 10, worker_timeout_minutes: 45, verify_timeout_minutes: 10,
    complexity_map: {
      LOW: { target_tier: 1, effort: 'low' }, MEDIUM: { target_tier: 2, effort: 'medium' },
      HIGH: { target_tier: 3, effort: 'high' }, CRITICAL: { target_tier: 4, effort: 'xhigh' },
    },
    orca_usage: true, quota_threshold_percent: 85, quota_band_percent: 15, max_binary_file_kb: 512,
    spec_review: { required_from: 'MEDIUM', tier: 2, effort: 'medium' },
    record_runs: true, record_keep_runs: 50,
  }
}

function makeRoutingSnapshot(routing: RoutingData): RoutingSnapshot {
  return {
    routing,
    config: {
      defaultLead: 'claude',
      agents: {
        claude: { provider: 'anthropic', orca_agent: 'claude', model: 'claude-sonnet-4', efforts: ['low', 'medium'] },
        gemini: { provider: 'google', orca_agent: 'gemini', model: 'gemini-2.5-pro', efforts: ['low', 'high'] },
      },
    },
    installed: [{ id: 'claude', name: 'Claude', models: ['claude-sonnet-4'] }],
    error: null,
  }
}

function makeInbox(): InboxSnapshot {
  return {
    proposals: [{
      id: 'prop-1', ticket: 's_1_T-04', role: 'implement',
      text: 'Allow helper utilities in plugin/lib', decision: null, note: null,
    }],
    rules: [{
      kind: 'missing-test', tickets: ['T-02', 'T-03'], count: 2,
      examples: ['T-02: Missing unit test for edge case'], decision: null, where: null,
    }],
    evidence: [{ ticket: 's_1_T-05', dir: '/repo/.agents/evidence_s_1_T-05', files: ['shot.png', 'trace.webm'] }],
    error: null,
  }
}

describe('RoutingTab', () => {
  test('toggles provider switch and triggers Save Routing with zero warnings or errors', async () => {
    const draft = makeRoutingData()
    const snapshot = makeRoutingSnapshot(draft)
    const drafts: RoutingData[] = []
    let saved = 0

    const panel = await mount(() => (
      <RoutingTab
        snapshot={snapshot}
        draft={draft}
        loading={false}
        saving={false}
        saveMessage="Ready"
        onChangeDraft={(next) => { drafts.push(next) }}
        onSave={() => { saved += 1 }}
        onReload={() => {}}
      />
    ))

    assert.deepEqual(panel.warnings, [])
    assert.deepEqual(panel.errors, [])
    assert.deepEqual(panel.rowsOf({ type: 'Table', label: 'Catalog' }), ['claude:anthropic:0', 'gemini:google:1'])

    await panel.toggle({ type: 'Switch', label: 'On' })
    await panel.press({ type: 'Button', text: 'Save Routing' })

    assert.equal(drafts.length, 1)
    assert.equal(drafts[0].providers.anthropic, false)
    assert.equal(saved, 1)
    assert.deepEqual(panel.warnings, [])
    assert.deepEqual(panel.errors, [])
    await panel.unmount()
  })

  test('removes a selected model from catalog and config', async () => {
    const draft = makeRoutingData()
    const snapshot = makeRoutingSnapshot(draft)
    const drafts: RoutingData[] = []
    const configs: NonNullable<RoutingSnapshot['config']>[] = []

    const panel = await mount(() => (
      <RoutingTab
        snapshot={snapshot}
        draft={draft}
        configDraft={snapshot.config}
        removeAgent="gemini"
        loading={false}
        saving={false}
        saveMessage={null}
        onChangeDraft={(next) => { drafts.push(next) }}
        onChangeConfigDraft={(next) => { configs.push(next) }}
        onChangeRemoveAgent={() => {}}
        onSave={() => {}}
        onReload={() => {}}
      />
    ))

    await panel.toggle({ type: 'Collapsible', label: 'Remove Model' })
    await panel.press({ type: 'Button', text: 'Remove from Catalog' })
    assert.deepEqual(drafts[0].catalog.map((c) => c.agent), ['claude'])
    assert.equal('gemini' in configs[0].agents, false)
    assert.deepEqual(panel.warnings, [])
    assert.deepEqual(panel.errors, [])
    await panel.unmount()
  })

  test('shows unsaved changes and discards routing and config drafts', async () => {
    const routing = makeRoutingData()
    const snapshot = makeRoutingSnapshot(routing)
    const changed = { ...routing, auth_watch: false }
    const drafts: RoutingData[] = []
    const configs: NonNullable<RoutingSnapshot['config']>[] = []
    const panel = await mount(() => <RoutingTab snapshot={snapshot} draft={changed} configDraft={snapshot.config} loading={false} saving={false} saveMessage={null} onChangeDraft={(value) => drafts.push(value)} onChangeConfigDraft={(value) => configs.push(value)} onSave={() => {}} onReload={() => {}} />)
    assert.ok(panel.find({ type: 'Callout', label: 'Unsaved routing changes' }))
    await panel.press({ type: 'Button', text: 'Discard' })
    assert.deepEqual(drafts, [routing])
    assert.deepEqual(configs, [snapshot.config])
    assert.deepEqual(panel.warnings, [])
    assert.deepEqual(panel.errors, [])
    await panel.unmount()
  })

  test('syncLatestModels picks highest version per model family with clean aliases', () => {
    const draft = makeRoutingData()
    const config = makeRoutingSnapshot(draft).config!
    const synced = syncLatestModels(draft, config, [
      {
        id: 'claude',
        name: 'Claude',
        models: ['claude-opus-5-6', 'claude-opus-5-5', 'claude-opus-4-8', 'claude-sonnet-5-6', 'claude-sonnet-5-5', 'claude-fable-5-2', 'claude-fable-5-1', 'claude-haiku-5-5', 'claude-haiku-4-5-20251001'],
      },
      {
        id: 'codex',
        name: 'Codex',
        models: ['gpt-6.3-astra', 'gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.1-sol', 'gpt-6.1-terra', 'gpt-6-luna', 'gpt-5.6-luna'],
      },
      {
        id: 'antigravity',
        name: 'Antigravity',
        models: ['gemini-4-carbon', 'gemini-4-neon', 'gemini-4-hydrogen', 'gemini-helium', 'claude-opus-5-5', 'gemini-pro-orchestrator'],
      },
    ])

    const byAgent = Object.fromEntries(synced.routing.catalog.map((c) => [c.agent, synced.config.agents[c.agent]?.model]))
    assert.deepEqual(byAgent, {
      fable: 'claude-fable-5-2',
      opus: 'claude-opus-5-6',
      sonnet: 'claude-sonnet-5-6',
      haiku: 'claude-haiku-5-5',
      astra: 'gpt-6.3-astra',
      sol: 'gpt-6.2-sol',
      terra: 'gpt-6.1-terra',
      luna: 'gpt-6-luna',
      carbon: 'gemini-4-carbon',
      neon: 'gemini-4-neon',
      hydrogen: 'gemini-4-hydrogen',
      helium: 'gemini-helium',
    })
  })
})

describe('InboxTab', () => {
  test('accepts proposal, dismisses learned rule, and opens evidence file', async () => {
    const inbox = makeInbox()
    const decidedProposals: ProposalDecideInput[] = []
    const decidedRules: LearnedRuleDecideInput[] = []
    const openedFiles: string[] = []

    const panel = await mount(() => (
      <InboxTab
        inbox={inbox}
        includeDecided={true}
        loading={false}
        busyKey={null}
        notes={{ 'prop-1': 'Looks good', 'missing-test': 'Covered elsewhere' }}
        ruleWhere={{ 'missing-test': 'docs/ARCHITECTURE.md' }}
        onToggleIncludeDecided={() => {}}
        onNoteChange={() => {}}
        onRuleWhereChange={() => {}}
        onDecideProposal={(input) => { decidedProposals.push(input) }}
        onDecideRule={(input) => { decidedRules.push(input) }}
        onOpenFile={(filePath) => { openedFiles.push(filePath) }}
        onRefresh={() => {}}
      />
    ))

    assert.deepEqual(panel.warnings, [])
    assert.deepEqual(panel.errors, [])

    await panel.press({ type: 'Button', text: 'Accept' })
    await panel.press({ type: 'Button', text: 'Dismiss' })
    await panel.press({ type: 'Button', text: 'shot.png' })

    assert.deepEqual(decidedProposals, [{ id: 'prop-1', decision: 'accepted', note: 'Looks good' }])
    assert.deepEqual(decidedRules, [{
      kind: 'missing-test', decision: 'dismissed', where: 'docs/ARCHITECTURE.md', note: 'Covered elsewhere',
    }])
    assert.deepEqual(openedFiles, ['/repo/.agents/evidence_s_1_T-05/shot.png'])
    assert.deepEqual(panel.warnings, [])
    assert.deepEqual(panel.errors, [])
    await panel.unmount()
  })
})

describe('SetupTab', () => {
  test('selects mode, previews upgrade and submits bisect', async () => {
    const modes: InitInput[] = []
    const forms: { cmd: string; setup?: string }[] = []
    let checked = 0
    let applied = 0
    let bisected = 0
    const panel = await mount(() => <SetupTab workspacePath="/repo" hasAidlc initForm={{ mode: 'check', folder: '.' }} jobRunning={false} jobOutput="" lastJob={null} upgradeLoading={false} upgradePlan={{ ok: true, currentCommit: 'abc', items: [{ action: 'update', path: 'a', why: 'new' }], diff: '+change', rawOutput: '', error: null }} bisectForm={{ cmd: 'npm test', setup: 'npm ci' }} onCheckUpgrade={() => { checked++ }} onApplyUpgrade={() => { applied++ }} onBisectFormChange={(value) => forms.push(value)} onRunBisect={() => { bisected++ }} onInitFormChange={(value) => modes.push(value)} onRunInit={() => {}} onOpenFile={() => {}} />)
    await panel.select({ type: 'RadioGroup', label: 'Mode' }, 'fix')
    await panel.press({ type: 'Button', text: 'Check Upgrade' })
    assert.ok(panel.find({ type: 'CodeView' }))
    await panel.press({ type: 'Button', text: 'Apply Upgrade' })
    await panel.toggle({ type: 'Collapsible', label: 'Find Bad Ticket (Bisect)' })
    await panel.type({ type: 'Input', label: 'Failing command' }, 'x', { replace: true })
    await panel.press({ type: 'Button', text: 'Run Bisect' })
    assert.equal(modes[0].mode, 'fix')
    assert.equal(forms.at(-1)?.cmd, 'x')
    assert.equal(checked, 1)
    assert.equal(applied, 1)
    assert.equal(bisected, 1)
    assert.deepEqual(panel.warnings, [])
    assert.deepEqual(panel.errors, [])
    await panel.unmount()
  })

  test('runs init and opens conflict file with zero warnings or errors', async () => {
    const initForm: InitInput = { mode: 'new', folder: '/repo/demo', github: true }
    const lastJob: JobDoneEvent = {
      jobId: 'job-1', kind: 'init', ok: true, code: 0,
      output: 'Initialized with conflicts', conflicts: ['AGENTS.md.upgrade-new'], resultJson: null,
    }

    let initRuns = 0
    const openedFiles: string[] = []

    const panel = await mount(() => (
      <SetupTab
        upgradePlan={null} upgradeLoading={false} bisectForm={{ cmd: '' }} onCheckUpgrade={() => {}} onApplyUpgrade={() => {}} onBisectFormChange={() => {}} onRunBisect={() => {}}
        workspacePath="/repo"
        hasAidlc={true}
        initForm={initForm}
        jobRunning={false}
        jobOutput="Initialized with conflicts"
        lastJob={lastJob}
        onInitFormChange={() => {}}
        onRunInit={() => { initRuns += 1 }}
        onOpenFile={(filePath) => { openedFiles.push(filePath) }}
      />
    ))

    assert.deepEqual(panel.warnings, [])
    assert.deepEqual(panel.errors, [])

    await panel.press({ type: 'Button', text: 'Run Init' })
    await panel.press({ type: 'Button', text: 'AGENTS.md.upgrade-new' })

    assert.equal(initRuns, 1)
    assert.deepEqual(openedFiles, ['AGENTS.md.upgrade-new'])
    assert.deepEqual(panel.warnings, [])
    assert.deepEqual(panel.errors, [])
    await panel.unmount()
  })
})
