import assert from 'node:assert/strict'
import { describe, mount, test } from 'orca/testing'
import type {
  BisectInput, InboxSnapshot, InitInput, JobDoneEvent, LearnedRuleDecideInput,
  ProposalDecideInput, RoutingData, RoutingSnapshot, UpgradePlanResult,
} from '../protocol.ts'
import { InboxTab } from './inbox-tab.tsx'
import { RoutingTab } from './routing-tab.tsx'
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

    await panel.toggle({ type: 'Switch', label: 'anthropic' })
    await panel.press({ type: 'Button', text: 'Save Routing' })

    assert.equal(drafts.length, 1)
    assert.equal(drafts[0].providers.anthropic, false)
    assert.equal(saved, 1)
    assert.deepEqual(panel.warnings, [])
    assert.deepEqual(panel.errors, [])
    await panel.unmount()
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
        includeDecided={false}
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
  test('runs init, upgrade plan/apply, bisect, and opens upgrade conflict file', async () => {
    const initForm: InitInput = { mode: 'new', folder: '/repo/demo', github: true }
    const bisectForm: BisectInput = { cmd: 'npm test', setup: 'npm ci', base: 'main', runs: 2 }
    const upgradePlan: UpgradePlanResult = {
      ok: true, currentCommit: 'abc1234',
      items: [{ action: 'update', path: '.agents/scripts/dispatch.py', why: 'New routing fix' }],
      diff: '--- a/file\n+++ b/file', rawOutput: 'ok', error: null,
    }
    const lastJob: JobDoneEvent = {
      jobId: 'job-1', kind: 'upgrade_apply', ok: true, code: 0,
      output: 'Applied with conflicts', conflicts: ['AGENTS.md.upgrade-new'], resultJson: null,
    }

    let initRuns = 0
    const planDiffs: boolean[] = []
    let applyRuns = 0
    let bisectRuns = 0
    const openedFiles: string[] = []

    const panel = await mount(() => (
      <SetupTab
        workspacePath="/repo/demo"
        hasAidlc
        initForm={initForm}
        upgradePlan={upgradePlan}
        bisectForm={bisectForm}
        jobRunning={false}
        jobOutput="Applied with conflicts"
        lastJob={lastJob}
        onInitFormChange={() => {}}
        onRunInit={() => { initRuns += 1 }}
        onRunUpgradePlan={(diff) => { planDiffs.push(diff) }}
        onRunUpgradeApply={() => { applyRuns += 1 }}
        onBisectFormChange={() => {}}
        onRunBisect={() => { bisectRuns += 1 }}
        onOpenFile={(filePath) => { openedFiles.push(filePath) }}
      />
    ))

    assert.deepEqual(panel.warnings, [])
    assert.deepEqual(panel.errors, [])
    assert.ok(panel.find({ type: 'Table', label: 'Upgrade Plan' }))

    await panel.press({ type: 'Button', text: 'Run Init' })
    await panel.press({ type: 'Button', text: 'Check Plan' })
    await panel.press({ type: 'Button', text: 'Apply Upgrade' })
    await panel.press({ type: 'Button', text: 'Run Bisect' })
    await panel.press({ type: 'Button', text: 'AGENTS.md.upgrade-new' })

    assert.equal(initRuns, 1)
    assert.deepEqual(planDiffs, [false])
    assert.equal(applyRuns, 1)
    assert.equal(bisectRuns, 1)
    assert.deepEqual(openedFiles, ['AGENTS.md.upgrade-new'])
    assert.deepEqual(panel.warnings, [])
    assert.deepEqual(panel.errors, [])
    await panel.unmount()
  })
})
