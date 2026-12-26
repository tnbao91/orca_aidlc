import { describe, test, mount, mockHost } from 'orca/testing'
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import * as panelModule from './panel.tsx'
import scenarios from './panel.check.ts'
import { InboxTab } from './ui/inbox-tab.tsx'
import type {
  InboxAction, InboxSnapshot, LearnedRuleDecideInput, ModelLedgerFilter,
  ModelLedgerSummary, ProposalDecideInput, WorkspaceSnapshot,
} from './protocol.ts'

type PluginReqCall = { name: string; input?: unknown }

function pluginRequests(host: ReturnType<typeof mockHost>, name?: string): PluginReqCall[] {
  const all = host.callsOf('plugin.request') as PluginReqCall[]
  return name ? all.filter((call) => call.name === name) : all
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

describe('panel', () => {
  test('loads and switches tabs without warnings', async () => {
    const host = mockHost({ requests: scenarios.populated.requests })
    const panel = await mount(panelModule, { host })
    assert.ok(panel.find({ text: 'Build foundation' }))
    assert.equal(host.callsOf('plugin.request').length >= 2, true)
    const tabs = panel.findAll({ type: 'Tab' }).map((el) => ({ value: el.props.value, label: el.props.label }))
    assert.deepEqual(tabs, [
      { value: 'board', label: 'Board' },
      { value: 'ledger', label: 'Model Ledger' },
      { value: 'routing', label: 'Routing' },
      { value: 'inbox', label: 'Inbox' },
      { value: 'setup', label: 'Setup' },
    ])
    assert.equal(panel.find({ text: 'Usage' }), null)
    for (const value of ['ledger', 'routing', 'inbox', 'setup']) {
      await panel.select({ label: 'Orca AI-DLC sections' }, value)
      assert.equal(panel.valueOf({ label: 'Orca AI-DLC sections' }), value)
    }
    const calls = JSON.stringify(host.calls)
    for (const method of ['workspace.info', 'board.load', 'usage.load', 'ledger.load', 'routing.load', 'inbox.load']) assert.ok(calls.includes(method), method)
    assert.equal(panel.warnings.length, 0)
    assert.equal(panel.errors.length, 0)
    await panel.unmount()
  })

  test('interactive proposal actions send exact ProposalDecideInput payloads and refresh inbox and board', async () => {
    const cases: Array<[string, InboxAction, 'accepted' | 'rejected']> = [
      ['Approve & Apply', 'apply', 'accepted'],
      ['Accept for Later', 'defer', 'accepted'],
      ['Reject', 'reject', 'rejected'],
      ['Discuss', 'discuss', 'accepted'],
    ]
    for (const [label, action, decision] of cases) {
      const host = mockHost({ requests: scenarios.interactiveInbox.requests })
      const panel = await mount(panelModule, { host, persisted: scenarios.interactiveInbox.persisted })
      assert.ok(panel.find({ text: 'Delivery: queued' }))
      assert.ok(panel.find({ text: 'Progress: approved' }))
      assert.ok(panel.find({ text: 'Approved only — waiting for Lead apply and verification (not yet applied).' }))
      assert.ok(panel.find({ text: 'Progress: applied' }))
      assert.ok(panel.find({ text: 'Applied and verified.' }))
      assert.ok(panel.find({ text: 'Action: Approve & Apply' }))
      assert.ok(panel.find({ text: 'Note: Apply in next cycle' }))
      assert.ok(panel.find({ text: 'Require explicit retry totals on ledger ticket groups' }))
      if (action === 'apply' && process.env.ORCA_CAPTURE_T05) {
        writeFileSync('.agents/evidence_s_7e3d91_T-05/inbox-tree.json', JSON.stringify(panel.tree()))
      }
      await panel.type({ label: 'Note for proposal:p1' }, `note-${action}`, { replace: true })
      const beforeInbox = pluginRequests(host, 'inbox.load').length
      const beforeBoard = pluginRequests(host, 'board.load').length
      await panel.press({ type: 'Button', text: label })
      const decideCalls = pluginRequests(host, 'inbox.decideProposal')
      assert.equal(decideCalls.length, 1)
      assert.deepEqual(decideCalls[0].input, {
        id: 'p1',
        decision,
        note: `note-${action}`,
        interactive: {
          itemId: 'proposal:p1',
          session: 's_123abc',
          root: '/project',
          branch: 'feature',
          action,
          note: `note-${action}`,
        },
      })
      assert.equal(pluginRequests(host, 'inbox.load').length, beforeInbox + 1)
      assert.equal(pluginRequests(host, 'board.load').length, beforeBoard + 1)
      assert.equal(panel.warnings.length, 0)
      assert.equal(panel.errors.length, 0)
      await panel.unmount()
    }
  })

  test('rule and visual actions validate where, filter unlisted actions, and match proposals by id and ticket', async () => {
    const cases: [string, string, InboxAction][] = [
      ['Approve Rule', 'rule:missing', 'approve-rule'],
      ['Dismiss', 'rule:missing', 'dismiss'],
      ['Discuss', 'rule:missing', 'discuss'],
      ['Approve Visual', 'visual:s_123abc_T-01', 'approve-visual'],
      ['Discuss', 'visual:s_123abc_T-01', 'discuss'],
    ]
    for (const [label, itemId, action] of cases) {
      const rules: LearnedRuleDecideInput[] = []
      const proposals: ProposalDecideInput[] = []
      const snapshot: InboxSnapshot = {
        proposals: [],
        rules: itemId.startsWith('rule:') ? [{ kind: 'missing', tickets: ['T-01'], count: 1, examples: ['Example'], decision: null, where: null }] : [],
        evidence: [],
        error: null,
        interactive: {
          root: '/project', branch: 'feature', sessions: ['s_123abc'], itemIds: [itemId], records: [], checkpoints: [],
          items: [{ itemId, session: 's_123abc', ticket: 'T-01', actions: [action, 'invalid-action' as InboxAction], evidence: [] }],
        },
      }
      const panel = await mount(() => (
        <InboxTab
          inbox={snapshot}
          includeDecided={false}
          loading={false}
          busyKey={null}
          notes={{ [itemId]: 'note' }}
          ruleWhere={{ [itemId]: '.agents/presets/playable/slop_rules.json' }}
          onToggleIncludeDecided={() => {}}
          onNoteChange={() => {}}
          onRuleWhereChange={() => {}}
          onDecideProposal={(input) => proposals.push(input)}
          onDecideRule={(input) => rules.push(input)}
          onOpenFile={() => {}}
          onRefresh={() => {}}
        />
      ))
      assert.equal(panel.find({ text: 'invalid-action' }), null)
      await panel.press({ type: 'Button', text: label })
      const interactive = {
        itemId, root: '/project', branch: 'feature', session: 's_123abc', action, note: 'note',
        ...(action === 'approve-rule' ? { where: '.agents/presets/playable/slop_rules.json' } : {}),
      }
      if (itemId.startsWith('rule:')) {
        assert.deepEqual(rules, [{
          kind: 'missing',
          decision: action === 'dismiss' ? 'dismissed' : 'added',
          where: '.agents/presets/playable/slop_rules.json',
          note: 'note',
          interactive,
        }])
      } else {
        assert.deepEqual(proposals, [{ id: itemId, decision: 'accepted', note: 'note', interactive }])
      }
      assert.equal(panel.warnings.length, 0)
      assert.equal(panel.errors.length, 0)
      await panel.unmount()
    }

    const blockedRules: LearnedRuleDecideInput[] = []
    const invalidWhereSnap: InboxSnapshot = {
      proposals: [
        { id: 'dup', ticket: 'T-99', role: 'audit', text: 'Wrong ticket text', decision: null, note: null },
        { id: 'dup', ticket: 'T-01', role: 'implement', text: 'Right ticket text', decision: null, note: null },
      ],
      rules: [],
      evidence: [],
      error: null,
      interactive: {
        root: '/project', branch: 'feature', sessions: ['s_123abc'], itemIds: ['rule:no-meta', 'proposal:dup'], records: [], checkpoints: [],
        items: [
          { itemId: 'rule:no-meta', session: null, ticket: null, actions: ['approve-rule'], evidence: [] },
          { itemId: 'proposal:dup', session: 's_123abc', ticket: 'T-01', actions: ['apply'], evidence: [] },
        ],
      },
    }
    const invalidPanel = await mount(() => (
      <InboxTab
        inbox={invalidWhereSnap}
        includeDecided={false}
        loading={false}
        busyKey={null}
        notes={{}}
        ruleWhere={{ 'rule:no-meta': '../etc/passwd' }}
        onToggleIncludeDecided={() => {}}
        onNoteChange={() => {}}
        onRuleWhereChange={() => {}}
        onDecideProposal={() => {}}
        onDecideRule={(input) => blockedRules.push(input)}
        onOpenFile={() => {}}
        onRefresh={() => {}}
      />
    ))
    assert.ok(invalidPanel.find({ label: 'Target file (rule:no-meta)' }))
    assert.ok(invalidPanel.find({ text: /Target file must be docs\/ARCHITECTURE\.md/ }))
    assert.equal(invalidPanel.find({ type: 'Button', text: 'Approve Rule' })?.disabled, true)
    assert.ok(invalidPanel.find({ text: 'Right ticket text' }))
    assert.equal(invalidPanel.find({ text: 'Wrong ticket text' }), null)
    assert.equal(blockedRules.length, 0)
    await invalidPanel.unmount()
  })

  test('interactive inbox enforces Show decided visibility, record details, and duplicate-card prevention', async () => {
    const queued = { session: 's_123abc', root: '/project', branch: 'feature', delivery: 'queued', note: '', result: null, error: null, commit: null } as const
    const delivered = { ...queued, delivery: 'delivered' } as const
    const snapshot: InboxSnapshot = {
      proposals: [
        { id: 'p-dup', ticket: 'T-01', role: 'implement', text: 'Duplicate guard proposal', decision: null, note: null },
        { id: 'p-disc', ticket: 'T-02', role: 'audit', text: 'Discussing proposal', decision: null, note: null },
      ],
      rules: [
        { kind: 'slop-rule', tickets: ['T-04'], count: 2, examples: ['T-04: Avoid bare any'], decision: null, where: null },
      ],
      evidence: [],
      error: null,
      interactive: {
        root: '/project', branch: 'feature', sessions: ['s_123abc'],
        itemIds: ['proposal:p-dup', 'proposal:p-disc'],
        items: [
          { itemId: 'proposal:p-dup', session: 's_123abc', ticket: 'T-01', actions: ['apply'], evidence: [] },
          { itemId: 'proposal:p-disc', session: 's_123abc', ticket: 'T-02', actions: ['apply', 'reject'], evidence: [] },
        ],
        checkpoints: [],
        records: [
          { ...delivered, ticket: 'T-01', itemId: 'proposal:p-dup', action: 'apply', status: 'applying', note: 'In progress note' },
          { ...delivered, ticket: 'T-02', itemId: 'proposal:p-disc', action: 'discuss', status: 'discussing',
            note: 'Need details', result: 'Lead replied', error: 'Follow-up pending' },
          { ...queued, ticket: 'T-07', itemId: 'proposal:later', action: 'defer', status: 'deferred' },
          { ...queued, ticket: 'T-08', itemId: 'proposal:no', action: 'reject', status: 'rejected' },
          { ...queued, ticket: null, session: null, itemId: 'rule:skip', action: 'dismiss', status: 'rejected' },
          { ...queued, ticket: null, session: null, itemId: 'rule:slop-rule', action: 'approve-rule', status: 'failed',
            delivery: 'uncertain', note: 'Add rule', where: 'docs/ARCHITECTURE.md', error: 'Delivery uncertain' },
          { ...delivered, ticket: 'T-05', itemId: 'proposal:p-def', action: 'defer', status: 'deferred', note: 'Backlog item' },
          { ...delivered, ticket: 'T-06', itemId: 'proposal:p-done', action: 'apply', status: 'applied',
            note: 'Shipped', result: 'Verified green', commit: 'deadbeef' },
        ],
      },
    }
    const host = mockHost({
      requests: { ...scenarios.interactiveInbox.requests, 'inbox.load': snapshot },
    })
    const panel = await mount(panelModule, {
      host,
      persisted: { workspace: { activeTab: 'inbox' }, plugin: { includeDecided: false } },
    })
    assert.equal(panel.findAll({ text: /proposal:p-dup/ }).length, 1)
    assert.equal(panel.findAll({ text: /proposal:p-disc/ }).length, 1)
    assert.ok(panel.find({ text: 'Progress: applying' }))
    assert.ok(panel.find({ text: 'Progress: discussing' }))
    for (const text of ['Action: Discuss', 'Note: Need details', 'Result: Lead replied', 'Follow-up pending',
      'T-07 · proposal:later', 'T-08 · proposal:no', 'rule:skip']) assert.ok(panel.find({ text }), text)
    assert.equal(panel.findAll({ text: 'Delivery: queued' }).length, 3)
    assert.ok(panel.find({ text: 'Delivery: uncertain' }))
    assert.ok(panel.find({ text: 'Progress: failed' }))
    assert.ok(panel.find({ text: 'Target: docs/ARCHITECTURE.md' }))
    assert.ok(panel.find({ text: 'T-04: Avoid bare any' }))
    assert.equal(panel.find({ text: /proposal:p-def/ }), null)
    assert.equal(panel.find({ text: /proposal:p-done/ }), null)

    await panel.toggle({ type: 'Switch', label: 'Show decided' })
    assert.ok(panel.find({ text: /proposal:p-def/ }))
    assert.ok(panel.find({ text: /proposal:p-done/ }))
    assert.ok(panel.find({ text: 'Progress: deferred' }))
    assert.ok(panel.find({ text: 'Commit: deadbeef' }))
    assert.equal(panel.warnings.length, 0)
    assert.equal(panel.errors.length, 0)
    await panel.unmount()
  })

  test('legacy inbox renders record-only cards while interactive load error suppresses legacy cards', async () => {
    const legacyHost = mockHost({ requests: scenarios.populated.requests })
    const legacyPanel = await mount(panelModule, {
      host: legacyHost,
      persisted: { workspace: { activeTab: 'inbox' } },
    })
    assert.ok(legacyPanel.find({ label: 'Worker Proposals (legacy record-only)' }))
    assert.ok(legacyPanel.find({ label: 'Learned Rules (legacy record-only)' }))
    await legacyPanel.press({ type: 'Button', text: 'Accept' })
    const legacyCall = pluginRequests(legacyHost, 'inbox.decideProposal')[0]
    assert.deepEqual(legacyCall.input, { id: 'p1', decision: 'accepted', note: '' })
    await legacyPanel.unmount()

    const errorHost = mockHost({
      requests: {
        ...scenarios.populated.requests,
        'inbox.load': { proposals: [], rules: [], evidence: [], error: 'Invalid or mismatched Inbox state. Refresh and retry.' },
      },
    })
    const errorPanel = await mount(panelModule, {
      host: errorHost,
      persisted: { workspace: { activeTab: 'inbox' } },
    })
    assert.ok(errorPanel.find({ text: 'Invalid or mismatched Inbox state. Refresh and retry.' }))
    assert.equal(errorPanel.find({ label: 'Worker Proposals (legacy record-only)' }), null)
    assert.equal(errorPanel.find({ label: 'Learned Rules (legacy record-only)' }), null)
    assert.equal(errorPanel.warnings.length, 0)
    assert.equal(errorPanel.errors.length, 0)
    await errorPanel.unmount()
  })

  test('successful write followed by a rejected reload blocks stale actions through invalid refreshes', async () => {
    const { requests, persisted } = scenarios.interactiveInbox
    const snapshot = requests['inbox.load']
    const responses = [snapshot, null, { ...snapshot, error: 'Invalid snapshot' }, scenarios.populated.requests['inbox.load'], snapshot]
    const host = mockHost({ requests: { ...requests, 'inbox.load': () => {
      const next = responses.shift()
      if (!next) throw new Error('Reload rejected')
      return next
    } } })
    const panel = await mount(panelModule, { host, persisted })
    const approve = { type: 'Button', text: 'Approve & Apply' }
    await panel.press(approve)
    assert.ok(panel.find({ text: /Reload rejected/ }))
    assert.equal(panel.find(approve)?.disabled, true)
    await panel.press({ text: 'Refresh' })
    assert.ok(panel.find({ text: 'Invalid snapshot' }))
    assert.equal(panel.find(approve)?.disabled, true)
    await panel.press({ text: 'Refresh' })
    assert.equal(panel.find({ type: 'Button', text: 'Accept' }), null)
    assert.ok(panel.find({ label: 'Inbox Error' }))
    await panel.press({ text: 'Refresh' })
    assert.equal(panel.find(approve)?.disabled, false)
    assert.equal(panel.find({ label: 'Inbox Error' }), null)
    assert.equal(pluginRequests(host, 'inbox.decideProposal').length, 1)
    await panel.unmount()
  })

  test('failed interactive decision shows inline error, locks item until manual Refresh succeeds', async () => {
    let failLoad = false
    const snapshot = scenarios.interactiveInbox.requests['inbox.load']
    const host = mockHost({
      requests: {
        ...scenarios.interactiveInbox.requests,
        'inbox.load': () => failLoad ? { ...snapshot, error: 'Refresh failed' } : snapshot,
        'inbox.decideProposal': { ok: false, output: 'Inbox item is stale. Refresh and retry.' },
      },
    })
    const panel = await mount(panelModule, { host, persisted: scenarios.interactiveInbox.persisted })
    await panel.press({ type: 'Button', text: 'Approve & Apply' })
    assert.ok(panel.find({ text: 'Inbox item is stale. Refresh and retry.' }))
    assert.ok(panel.find({ text: 'Locked — Refresh required' }))
    assert.equal(panel.find({ type: 'Button', text: 'Approve & Apply' })?.disabled, true)
    assert.equal(pluginRequests(host, 'inbox.decideProposal').length, 1)

    failLoad = true
    await panel.press({ text: 'Refresh' })
    assert.ok(panel.find({ text: /Refresh failed/ }))
    assert.ok(panel.find({ text: 'Locked — Refresh required' }))
    failLoad = false
    await panel.toggle({ label: 'Show decided' })
    assert.ok(panel.find({ text: 'Inbox item is stale. Refresh and retry.' }))
    assert.equal(panel.find({ text: 'Approve & Apply' })?.disabled, true)
    await panel.press({ type: 'Button', text: 'Refresh' })
    assert.equal(panel.find({ text: 'Locked — Refresh required' }), null)
    assert.equal(panel.find({ text: 'Inbox item is stale. Refresh and retry.' }), null)
    assert.equal(panel.find({ type: 'Button', text: 'Approve & Apply' })?.disabled, false)
    assert.equal(panel.warnings.length, 0)
    assert.equal(panel.errors.length, 0)
    await panel.unmount()
  })

  test('evidence paths handle trailing slash roots, traversal blocking, and copyable out-of-workspace paths', async () => {
    const opened: string[] = []
    const localAbs = '/project/.agents/evidence_s_123abc_T-01/local.png'
    const localRel = '.agents/evidence_s_123abc_T-01/rel.png'
    const externalAbs = '/git-common/aidlc-scheduler/s_123abc/worktrees/T-01/.agents/evidence/ext.png'
    const traversalAbs = '/project/../etc/passwd'
    const traversalRel = '../secret.png'
    const snapshot: InboxSnapshot = {
      proposals: [], rules: [], evidence: [], error: null,
      interactive: {
        root: '/project/', branch: 'feature', sessions: ['s_123abc'], itemIds: ['visual:s_123abc_T-01'], records: [], checkpoints: [],
        items: [{
          itemId: 'visual:s_123abc_T-01', session: 's_123abc', ticket: 's_123abc_T-01',
          actions: ['approve-visual'], evidence: [localAbs, localRel, externalAbs, traversalAbs, traversalRel],
        }],
      },
    }
    const panel = await mount(() => (
      <InboxTab
        inbox={snapshot}
        includeDecided={false}
        loading={false}
        busyKey={null}
        notes={{}}
        ruleWhere={{}}
        onToggleIncludeDecided={() => {}}
        onNoteChange={() => {}}
        onRuleWhereChange={() => {}}
        onDecideProposal={() => {}}
        onDecideRule={() => {}}
        onOpenFile={(filePath) => opened.push(filePath)}
        onRefresh={() => {}}
      />
    ))
    const openButtons = panel.findAll({ type: 'Button', text: 'Open' })
    assert.equal(openButtons.length, 2)
    await panel.press(openButtons[0])
    await panel.press(openButtons[1])
    assert.deepEqual(opened, [localAbs, localRel])
    assert.ok(panel.find({ text: externalAbs }))
    assert.ok(panel.find({ text: /External path/ }))
    assert.equal(panel.warnings.length, 0)
    assert.equal(panel.errors.length, 0)
    await panel.unmount()
  })

  test('late workspace.info cannot overwrite a workspace update or clear its draft', async () => {
    const { requests, persisted } = scenarios.interactiveInbox
    const startup = deferred<WorkspaceSnapshot>()
    const host = mockHost({ requests: { ...requests, 'workspace.info': () => startup.promise } })
    let start!: () => void
    const panel = await mount({ default: panelModule.default, setup(ctx) { start = () => panelModule.setup(ctx) } }, { host, persisted })
    start()
    const updated = panel.post('workspace.updated', { ...requests['workspace.info'], workspaceId: 'new', name: 'New project' })
    await new Promise<void>((resolve) => setImmediate(resolve))
    const note = { label: 'Note for proposal:p1' }
    const typed = panel.type(note, 'new draft')
    startup.resolve(requests['workspace.info'])
    await Promise.all([typed, updated])
    assert.ok(panel.find({ text: 'New project' }))
    assert.equal(panel.valueOf(note), 'new draft')
    assert.equal(pluginRequests(host, 'inbox.load').length, 1)
    await panel.unmount()
  })

  test('workspace switch resets drafts and ignores stale inbox and ledger responses', async () => {
    const slowInbox = deferred<InboxSnapshot>()
    const slowInboxStarted = deferred<void>()
    const freshInboxDone = deferred<void>()
    const slowLedger = deferred<ModelLedgerSummary>()
    const slowLedgerStarted = deferred<void>()
    const freshLedgerDone = deferred<void>()
    let wsCalls = 0, inboxCalls = 0, ledgerCalls = 0
    const wsA: WorkspaceSnapshot = { workspaceId: 'ws-a', name: 'Workspace A', branch: 'main', path: '/a', hostId: null, isLocal: true, hasAidlc: true, notice: null }
    const wsB: WorkspaceSnapshot = { workspaceId: 'ws-b', name: 'Workspace B', branch: 'feat', path: '/b', hostId: null, isLocal: true, hasAidlc: true, notice: null }
    const freshInbox: InboxSnapshot = {
      proposals: [{ id: 'p1', ticket: 'T-B', role: 'implement', text: 'Fresh B proposal', decision: null, note: null }],
      rules: [], evidence: [], error: null,
      interactive: { root: '/b', branch: 'feat', sessions: ['s_bbbbbb'], itemIds: ['proposal:p1'], records: [], checkpoints: [], items: [{ itemId: 'proposal:p1', session: 's_bbbbbb', ticket: 'T-B', actions: ['apply'], evidence: [] }] },
    }
    const freshLedger: ModelLedgerSummary = {
      rows: [{ model: 'Fresh B Model', agent: 'b', provider: 'p', runs: 1, implRuns: 1, implPassed: 1, implFailed: 0, auditRuns: 0, auditPassed: 0, auditFailed: 0, reviewRuns: 0, medianSeconds: 10, problems: {} }],
      totalRuns: 1, error: null,
    }
    const host = mockHost({
      requests: {
        ...scenarios.interactiveInbox.requests,
        'workspace.info': () => (wsCalls++ === 0 ? wsA : wsB),
        'inbox.load': () => {
          inboxCalls += 1
          if (inboxCalls === 1) return scenarios.interactiveInbox.requests['inbox.load']
          if (inboxCalls === 2) { slowInboxStarted.resolve(); return slowInbox.promise }
          freshInboxDone.resolve()
          return freshInbox
        },
        'ledger.load': () => {
          ledgerCalls += 1
          if (ledgerCalls === 1) { slowLedgerStarted.resolve(); return slowLedger.promise }
          freshLedgerDone.resolve()
          return freshLedger
        },
      },
    })
    const panel = await mount(panelModule, { host, persisted: scenarios.interactiveInbox.persisted })
    await panel.type({ label: 'Note for proposal:p1' }, 'draft-from-A', { replace: true })
    assert.equal(panel.valueOf({ label: 'Note for proposal:p1' }), 'draft-from-A')
    const refreshPromise = panel.press({ type: 'Button', text: 'Refresh' })
    await slowInboxStarted.promise
    const wsBPromise = panel.post('workspace.updated', wsB)
    await freshInboxDone.promise
    slowInbox.resolve({ proposals: [{ id: 'pStale', ticket: 'T-OLD', role: 'implement', text: 'Stale A proposal', decision: null, note: null }], rules: [], evidence: [], error: null })
    await Promise.all([refreshPromise, wsBPromise])
    assert.ok(panel.find({ text: 'Fresh B proposal' }))
    assert.equal(panel.find({ text: 'Stale A proposal' }), null)
    assert.equal(panel.valueOf({ label: 'Note for proposal:p1' }), '')

    const selectLedger = panel.select({ label: 'Orca AI-DLC sections' }, 'ledger')
    await slowLedgerStarted.promise
    const wsCPromise = panel.post('workspace.updated', { ...wsB, name: 'Workspace C', workspaceId: 'ws-c' })
    await freshLedgerDone.promise
    slowLedger.resolve({ rows: [{ model: 'Stale Ledger Model', agent: 'old', provider: 'p', runs: 1, implPassed: 0, implFailed: 1, auditPassed: 0, auditFailed: 0, medianSeconds: 1, problems: {} }], totalRuns: 1, error: null })
    await Promise.all([selectLedger, wsCPromise])
    assert.ok(panel.find({ label: 'Fresh B Model' }))
    assert.equal(panel.find({ label: 'Stale Ledger Model' }), null)
    await panel.unmount()
  })

  test('migrates obsolete persisted usage tab to ledger at startup and after workspace.updated', async () => {
    const host = mockHost({ requests: scenarios.modelLedger.requests })
    const panel = await mount(panelModule, {
      host,
      persisted: { workspace: { activeTab: 'usage' } },
    })
    assert.equal(panel.valueOf({ label: 'Orca AI-DLC sections' }), 'ledger')
    assert.equal(panel.persisted.workspace.activeTab, 'ledger')
    assert.ok(pluginRequests(host, 'ledger.load').length >= 1)
    assert.ok(panel.find({ label: 'Example model' }))
    assert.ok(panel.find({ type: 'Table', label: 'Model comparison' }))
    assert.ok(panel.findAll({ type: 'KeyValue' }).length >= 4)
    await panel.press({ type: 'Button', text: 'Export JSON' })
    assert.equal(host.callsOf('files.saveAs').length, 1)
    assert.deepEqual(JSON.parse((host.callsOf('files.saveAs')[0] as { data: string }).data), scenarios.modelLedger.requests['ledger.load'])

    const before = pluginRequests(host, 'ledger.load').length
    await panel.post('workspace.updated', {
      workspaceId: 'ws-2', name: 'Project 2', branch: 'dev', path: '/project-2',
      hostId: null, isLocal: true, hasAidlc: true, notice: null,
    })
    assert.equal(panel.valueOf({ label: 'Orca AI-DLC sections' }), 'ledger')
    assert.equal(pluginRequests(host, 'ledger.load').length, before + 1)
    assert.equal(panel.warnings.length, 0)
    assert.equal(panel.errors.length, 0)
    await panel.unmount()
  })

  test('Model Ledger filters, implementation usage coverage, ticket retry totals, and legacy/zero/null values', async () => {
    const receivedFilters: Array<ModelLedgerFilter | undefined> = []
    const summary = scenarios.modelLedger.requests['ledger.load']
    const host = mockHost({
      requests: {
        ...scenarios.modelLedger.requests,
        'ledger.load': (input) => {
          receivedFilters.push(input)
          const history = summary.history?.filter((run) =>
            (!input?.since || run.started >= input.since) && (!input?.role || run.role === input.role))
          return { ...summary, history }
        },
      },
    })
    const panel = await mount(panelModule, { host, persisted: scenarios.modelLedger.persisted })
    assert.ok(panel.find({ label: 'Example model' }))
    assert.ok(panel.find({ text: 's_123abc_T-01' }))
    assert.ok(panel.find({ text: '2 runs' }))
    assert.ok(panel.find({ text: 'Total time: 1m45s (2/2) · Tokens: 1,400 (2/2) · USD: $0.05 (1/2)' }))
    assert.equal(panel.findAll({ type: 'Text', text: /Review 0 \/ Impl/ }).length, 0)
    await panel.toggle({ type: 'Collapsible', label: 'Implementation' })
    const kv = panel.findAll({ type: 'KeyValue' }).flatMap((node) => node.props.items as Array<{ label: string; value: unknown }>)
    assert.deepEqual(kv.find((item) => item.label === 'Gate rate')?.value, '2 passed, 1 failed (67%)')
    assert.deepEqual(kv.find((item) => item.label === 'Audits of own work')?.value, '2 passed, 0 failed (100%)')
    assert.deepEqual(kv.find((item) => item.label === 'First pass')?.value, '1/2 (50%)')
    assert.deepEqual(kv.find((item) => item.label === 'Median tokens/impl')?.value, '600 (3/3 runs)')
    assert.deepEqual(kv.find((item) => item.label === 'Cost/impl')?.value, '$0.07 (2/3 runs)')
    if (process.env.ORCA_CAPTURE_T05) {
      writeFileSync('.agents/evidence_s_7e3d91_T-05/ledger-tree.json', JSON.stringify(panel.tree()))
    }

    await panel.select({ label: 'Role' }, 'implement')
    assert.deepEqual(receivedFilters.at(-1), { role: 'implement' })
    assert.ok(panel.find({ text: /Filtered subtotal.*1m45s/ }))
    await panel.type({ label: 'Since' }, '2026-01-02', { replace: true })
    await panel.press({ type: 'Button', text: 'Apply' })
    assert.deepEqual(receivedFilters.at(-1), { role: 'implement', since: '2026-01-02' })
    assert.equal(panel.find({ label: /gate_failed/ }), null)
    assert.ok(panel.find({ label: 'implement · Example model · Rework · passed' }))
    await panel.select({ label: 'Role' }, 'all')
    assert.deepEqual(receivedFilters.at(-1), { since: '2026-01-02' })
    assert.ok(panel.find({ text: 'Filtered subtotal: 1m05s (1/1) · Tokens: 900 (1/1) · USD: — (0/1)' }))
    await panel.unmount()

    const missing = {
      ticket: 's_000000_T-02', agent: 'legacy', orcaAgent: 'legacy', model: 'Legacy Model', provider: 'p', effort: 'medium',
      started: '2026-01-01T01:00:00Z', ended: null, firstAttempt: false, seconds: null, attempt: 1,
      failures: 0, dispatch: null, auditOutcome: null, usage: null,
    }
    const legacyAndZeroSummary: ModelLedgerSummary = {
      rows: [
        {
          model: 'Legacy Model', agent: 'legacy', provider: 'p', runs: 5,
          implPassed: 2, implFailed: 1, auditPassed: 1, auditFailed: 0, reviewOk: 1, reviewNeedsWork: 0,
          medianSeconds: null, problems: {},
        },
        {
          model: 'Zero Metrics Model', agent: 'zero', provider: 'p', runs: 1,
          implRuns: 1, implPassed: 0, implFailed: 0, auditRuns: 0, auditPassed: 0, auditFailed: 0, reviewRuns: 0,
          medianSeconds: 0, problems: {},
          metrics: {
            totalSeconds: 0, implMedianSeconds: 0, implP90Seconds: 0,
            totalTokens: 0, implMedianTokens: 0, costUsd: 0, implCostPerRun: 0,
            tokenRuns: 1, costRuns: 1, implTokenRuns: 1, implCostRuns: 1,
            auditedPassed: 0, auditedFailed: 0, firstPass: 0, firstJudged: 0,
          },
        },
      ],
      totalRuns: 6,
      error: null,
      history: [
        {
          run: 'r-zero', ticket: 's_000000_T-01', agent: 'zero', orcaAgent: 'zero',
          model: 'Zero Metrics Model', provider: 'p', role: 'implement', effort: 'low',
          started: '2026-01-01T00:00:00Z', ended: '2026-01-01T00:00:00Z', firstAttempt: true,
          outcome: 'passed', seconds: 0, attempt: 1, failures: 0, dispatch: null, auditOutcome: null,
          usage: { source: 'ledger', input: 0, cached: 0, output: 0, total: 0, costUsd: 0 },
        },
        { ...missing, run: 'review', role: 'review', outcome: 'spec_ok' },
        { ...missing, run: 'initial', role: 'implement', outcome: 'running' },
        { ...missing, run: 'audit', role: 'audit', outcome: 'audit_passed' },
      ],
    }
    const edgePanel = await mount(panelModule, {
      host: mockHost({ requests: { ...scenarios.modelLedger.requests, 'ledger.load': legacyAndZeroSummary } }),
      persisted: scenarios.modelLedger.persisted,
    })
    const edgeKvs = () => edgePanel.findAll({ type: 'KeyValue' }).flatMap((node) => node.props.items as Array<{ label: string; value: unknown }>)
    assert.equal(edgeKvs().find((item) => item.label === 'Runs & Roles')?.value, '5 runs · Review 1 / Impl 3 / Audit 1')
    await edgePanel.sort({ label: 'Model comparison' }, 'runs')
    assert.deepEqual(edgePanel.rowsOf({ label: 'Model comparison' }), ['p:zero:Zero Metrics Model', 'p:legacy:Legacy Model'])
    await edgePanel.selectRows({ label: 'Model comparison' }, ['p:zero:Zero Metrics Model'])
    assert.equal(edgeKvs().find((item) => item.label === 'Total time')?.value, '0s')
    assert.equal(edgeKvs().find((item) => item.label === 'Verdict median')?.value, '0s')
    assert.equal(edgeKvs().find((item) => item.label === 'Tokens')?.value, '0 (1/1 runs)')
    assert.equal(edgeKvs().find((item) => item.label === 'USD')?.value, '$0.00 (1/1 runs)')
    assert.ok(edgePanel.find({ text: 'Total time: 0s (1/1) · Tokens: 0 (1/1) · USD: $0.00 (1/1)' }))
    assert.ok(edgePanel.find({ text: 'Total time: — (0/3) · Tokens: — (0/3) · USD: — (0/3)' }))
    for (const role of ['review', 'audit']) assert.ok(edgePanel.find({ label: new RegExp('^' + role + ' · Legacy Model · Attempt #1') }))
    assert.ok(edgePanel.find({ label: 'implement · Legacy Model · Initial · running' }))
    assert.equal(edgePanel.find({ label: /Rework/ }), null)
    await edgePanel.selectRows({ label: 'Model comparison' }, ['p:legacy:Legacy Model'])
    const implToggles = edgePanel.findAll({ type: 'Collapsible', label: 'Implementation' })
    await edgePanel.toggle(implToggles[0])
    assert.ok(edgePanel.find({ text: 'Detailed metrics unavailable for legacy summary.' }))
    assert.equal(edgePanel.warnings.length, 0)
    assert.equal(edgePanel.errors.length, 0)
    await edgePanel.unmount()

    const noHistoryPanel = await mount(panelModule, {
      host: mockHost({
        requests: {
          ...scenarios.modelLedger.requests,
          'ledger.load': { rows: legacyAndZeroSummary.rows.slice(0, 1), totalRuns: 5, error: null },
        },
      }),
      persisted: scenarios.modelLedger.persisted,
    })
    assert.ok(noHistoryPanel.find({ text: 'History unavailable for legacy summary.' }))
    const kpis = noHistoryPanel.findAll({ type: 'KeyValue' }).flatMap((node) => node.props.items as Array<{ label: string; value: unknown }>)
    assert.equal(kpis.find((item) => item.label === 'Total Cost (USD)')?.value, '—')
    assert.equal(kpis.find((item) => item.label === 'Total Tokens')?.value, '—')
    await noHistoryPanel.unmount()
  })

  test('displays job progress and completion', async () => {
    const panel = await mount(panelModule, { host: mockHost({ requests: scenarios.populated.requests }) })
    await panel.select({ label: 'Orca AI-DLC sections' }, 'setup')
    await panel.press({ text: 'Run Init' })
    await panel.post('job.progress', { jobId: 'job', kind: 'init', stream: 'stdout', chunk: 'Working' })
    assert.ok(panel.find({ text: 'Working' }))
    await panel.post('job.done', { jobId: 'job', kind: 'init', ok: true, code: 0, output: 'Working', conflicts: [], resultJson: null })
    assert.ok(panel.find({ text: 'Succeeded (exit 0)' }))
    assert.equal(panel.errors.length, 0)
    assert.equal(panel.warnings.length, 0)
    await panel.unmount()
  })

  test('shows remote notice', async () => {
    const panel = await mount(panelModule, { host: mockHost({ requests: scenarios.remote.requests }) })
    assert.ok(panel.find({ text: 'Remote workspace is read only' }))
    assert.equal(panel.errors.length, 0)
    assert.equal(panel.warnings.length, 0)
    await panel.unmount()
  })
})
