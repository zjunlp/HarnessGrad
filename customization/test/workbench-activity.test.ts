import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Skill } from '../contract.ts'
import type { ExecutionTrace, TrialCall } from '../src/diagnosis-contract.ts'
import { savedActivity, workbenchActivity } from '../src/workbench-activity.ts'

const components: Skill[] = [
  { name: 'private-first', kind: 'instruction', summary: 'private-instruction', markdown: 'private-text' },
  { name: 'private-second', summary: 'private-material', markdown: 'private-text' },
]

test('workbench request counters follow the relay index across overlapping requests and repeated events', () => {
  const saved: number[] = []
  const journal = workbenchActivity(components, Date.now(), n => saved.push(n))
  journal.onActivity('private-payload', { request: 1, state: 'started' })
  journal.onActivity('private-payload', { request: 1, state: 'receiving' })
  journal.onActivity('private-payload', { request: 2, state: 'started' })
  journal.onActivity('private-payload', { request: 1, state: 'completed' })
  journal.onActivity('private-payload')
  assert.equal(journal.activity, '答题模型请求 2，等待响应')
  journal.onActivity('private-payload', { request: 2, state: 'failed' })
  assert.deepEqual(saved, [1, 2])
  assert.equal(journal.finish().requests, 2)
  assert.equal(journal.finish().tools, undefined)
  assert.doesNotMatch(journal.activity, /private-/)
})

test('workbench tool history is a bounded projection, including partial and unknown outcomes', () => {
  const journal = workbenchActivity(components, Date.now(), () => {})
  const trace: ExecutionTrace = {
    source: 'pi', capture: 'partial', gaps: ['private-reason'],
    calls: [
      { id: 1, kind: 'python', status: 'succeeded', command: 'private-code', entry: '/private-file' },
      { id: 2, kind: 'python', status: 'failed', issue: 'private-issue' },
      { id: 3, kind: 'mcp', status: 'unknown', component: 'private-service', entry: 'private-tool' },
      { id: 4, kind: 'private-tool' as TrialCall['kind'], status: 'failed' },
    ],
    reads: ['private-first', 'private-first', 'private-second', 'private-unknown'].map(component =>
      ({ component, status: 'confirmed' })),
  }
  journal.onTrace(trace)
  journal.onTrace(trace)
  const result = journal.finish()
  assert.equal(result.instructions, 1)
  assert.equal(result.resources, 1)
  assert.equal(result.capture, 'partial')
  assert.deepEqual(result.tools, [
    { kind: 'python', succeeded: 1, failed: 1, unknown: 0 },
    { kind: 'mcp', succeeded: 0, failed: 0, unknown: 1 },
    { kind: 'other', succeeded: 0, failed: 1, unknown: 0 },
  ])
  assert.doesNotMatch(JSON.stringify(result), /private-/)
  assert.deepEqual(savedActivity(JSON.stringify(result)), result)
  journal.onTrace({ ...trace, capture: 'unavailable' })
  assert.equal(journal.finish().tools, undefined)
})

test('missing or damaged workbench records cannot vouch for tool use or expose extra fields', () => {
  assert.equal(savedActivity(null), undefined)
  assert.equal(savedActivity('private-payload'), undefined)
  assert.deepEqual(savedActivity('{"requests":2}'), { requests: 2 })
  const row = {
    requests: 1, durationMs: 9, instructions: 0, resources: 0, capture: 'complete', entry: 'private-path',
    tools: [{ kind: 'read', args: 'private-data', succeeded: 1, failed: 0, unknown: 0 }],
  }
  assert.doesNotMatch(JSON.stringify(savedActivity(JSON.stringify(row))), /private-/)
  row.tools[0].kind = 'private-tool'
  assert.deepEqual(savedActivity(JSON.stringify(row)), { requests: 1, durationMs: 9 })
})
