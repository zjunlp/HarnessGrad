import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { InteractionEvent, InteractionEvidence } from '../src/environments/interaction-evidence.ts'
import { tryoutAudit } from '../src/tryout-audit.ts'

type Event = Omit<InteractionEvent, 'source' | 'seq'>
const attempt: Event = { request: 1, layer: 'tool', stage: 'attempted', tool: 'direct', method: 'GET', path: '/check' }
const dispatch: Event = { request: 1, layer: 'service', stage: 'dispatched', call: 1, method: 'GET', path: '/check' }
const accepted: Event = { ...dispatch, stage: 'accepted', status: 200 }
const written: Event = { ...dispatch, layer: 'state', stage: 'written', fromState: 3, toState: 3 }
const view: Event = { request: 1, layer: 'view', stage: 'observed', status: 200 }
const lost: Event = { request: 1, layer: 'tool', stage: 'unknown', reason: 'interrupted' }
function log(...events: Event[]): InteractionEvidence {
  return {
    schema: 'interaction-evidence-v1', reason: 'completed', gaps: [], unresolved: 0,
    coverage: [{ source: 'service', scope: 'local', status: 'complete', reason: 'completed' }],
    events: events.map((item, i) => ({ source: 'service', seq: i + 1, ...item })),
  }
}

test('interruption before dispatch, after dispatch and after a recorded assignment have distinct outcomes', () => {
  const outcome = (...events: Event[]) => {
    const projection = tryoutAudit({ ...log(...events), reason: 'cancelled' }, false, false)
    assert.equal(projection.coverage, 'partial')
    assert.equal(projection.requests.length, 1)
    return projection.requests[0].outcome
  }
  assert.equal(outcome(attempt, lost), 'unknown')
  assert.equal(outcome(attempt, dispatch), 'possible')
  assert.equal(outcome(attempt, dispatch, accepted, lost), 'possible')
  assert.equal(outcome(attempt, dispatch, accepted, written, lost), 'written')
  assert.equal(outcome(attempt, dispatch, { ...accepted, stage: 'rejected', status: 409 }), 'rejected')
  assert.equal(outcome(attempt, dispatch, accepted, view), 'accepted')
  const missing = tryoutAudit({ ...log(attempt, dispatch, accepted, view), gaps: [4] }, false, true)
  assert.equal(missing.coverage, 'partial')
  assert.equal(missing.requests[0].outcome, 'possible')
})

test('a concurrent rejection remains separate from the earlier request, with no disclosure of available controls', () => {
  const snapshot = { ...view, controls: [{ id: 44, enabled: true, writable: false }],
    available: [{ method: 'GET', path: '/unseen' }] }
  const evidence = log(attempt, { ...attempt, request: 2 }, {
    request: 2, layer: 'tool', stage: 'rejected', status: 409, reason: 'busy',
  }, dispatch, accepted, written, snapshot)
  const report = tryoutAudit(evidence, false, true)
  assert.deepEqual(report.requests, [
    { request: 1, tool: 'direct', method: 'GET', path: '/check', status: 200, outcome: 'written', fromState: 3, toState: 3 },
    { request: 2, tool: 'direct', method: 'GET', path: '/check', status: 409, outcome: 'rejected', reason: 'busy' },
  ])
  assert.doesNotMatch(JSON.stringify(report), /controls|available|unseen/)
})

test('a write needs a state event and a consistent local trace, never just a method, response or state label', () => {
  const ordinary = log(attempt, dispatch, accepted, view)
  assert.equal(tryoutAudit(ordinary, false, true, { calls: [], state: 'changed' }).requests[0].outcome, 'accepted')
  assert.equal(tryoutAudit(log({ ...attempt, method: 'POST' }), false, false).requests[0].outcome, 'unknown')
  assert.equal(tryoutAudit(log(attempt, dispatch, accepted, { ...written, layer: 'tool' }, view), false, true)
    .requests[0].outcome, 'accepted')
  const unavailable = { coverage: 'unavailable', requests: [] }
  assert.deepEqual(tryoutAudit(ordinary, true, true), unavailable)
  assert.deepEqual(tryoutAudit(log(attempt, dispatch, { ...accepted, request: 2 }), false, true), unavailable)
  assert.deepEqual(tryoutAudit(log(attempt, dispatch, { ...accepted, call: 2 }), false, true), unavailable)
  ordinary.events[2].source = 'web'
  assert.deepEqual(tryoutAudit(ordinary, false, true), unavailable)
})
