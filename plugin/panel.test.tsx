import { describe, test, mount, mockHost } from 'orca/testing'
import assert from 'node:assert/strict'
import * as panelModule from './panel.tsx'
import scenarios from './panel.check.ts'

describe('panel', () => {
  test('loads and switches tabs without warnings', async () => {
    const host = mockHost({ requests: scenarios.populated.requests })
    const panel = await mount(panelModule, { host })
    assert.ok(panel.find({ text: 'Build foundation' }))
    assert.equal(host.callsOf('plugin.request').length >= 2, true)
    for (const value of ['usage', 'routing', 'inbox', 'setup']) {
      await panel.select({ label: 'Express AI-DLC sections' }, value)
      assert.equal(panel.valueOf({ label: 'Express AI-DLC sections' }), value)
    }
    const calls = JSON.stringify(host.calls)
    for (const method of ['workspace.info', 'board.load', 'usage.load', 'ledger.load', 'routing.load', 'inbox.load']) assert.ok(calls.includes(method), method)
    assert.equal(panel.warnings.length, 0)
    assert.equal(panel.errors.length, 0)
    await panel.unmount()
  })
  test('displays job progress and completion', async () => {
    const panel = await mount(panelModule, { host: mockHost({ requests: scenarios.populated.requests }) })
    await panel.select({ label: 'Express AI-DLC sections' }, 'setup')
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
