import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { ServiceCheck, ServiceEvent, TaskService } from '../contract.ts'
import { checkOperations } from '../src/evaluation/service.ts'
import { publicService, serviceInput, withServiceChecks } from '../src/service-contract.ts'

const a = { method: 'GET', path: '/alpha' } as const
const b = { method: 'GET', path: '/beta' } as const
const write = { method: 'POST', path: '/save' } as const
const base: TaskService = { routes: [a, b, write].map(op => ({ ...op, response: 'ok' })) }
const answer = { output: '', durationMs: 1, skillRead: null }
const events = (...xs: [typeof a | typeof b | typeof write, 'attempt' | 'success'][]): ServiceEvent[] =>
  xs.map(([op, event], i) => ({ ...op, event, sequence: i + 1 }))

test('all and any have different meanings and ordering checks every later action', () => {
  function grade(check: ServiceCheck, calls = [a, write, b]) {
    return checkOperations(withServiceChecks(base, [check]), { ...answer,
      service: { calls: calls.map(op => ({ ...op, status: 200 })) } }, true).status
  }
  assert.equal(grade({ kind: 'all', operations: [a, b], event: 'success' }, [a]), 'fail')
  assert.equal(grade({ kind: 'any', operations: [a, b], event: 'success' }, [b]), 'pass')
  const order: ServiceCheck = { kind: 'before', first: [a, b], then: [write], firstEvent: 'success', thenEvent: 'attempt' }
  assert.equal(grade(order), 'fail')
  assert.equal(grade(order, [a, b, write, write]), 'pass')
  assert.equal(grade(order, [write, a, b, write]), 'fail')
  assert.equal(grade({ ...order, firstMatch: 'any' }), 'pass')
  assert.equal(grade(order, []), 'pass') // Existence is a separate obligation.
  const counted = withServiceChecks(base, [{ kind: 'count', operation: write, event: 'attempt', count: 1 }])
  assert.equal(checkOperations(counted, { ...answer, service: {
    calls: [write, write].map(op => ({ ...op, status: 200 })),
    events: events([write, 'attempt'], [write, 'success']),
  } }, true).status, 'uncertain')
})

test('browser attempt counts and ordering need complete ordered evidence, including rejected requests', () => {
  const service = withServiceChecks({ ...base, browser: { title: 'Fixture' } }, [
    { kind: 'count', operation: write, event: 'attempt', count: 0 },
  ])
  const browser = { driver: 'fixture', chromium: 'fixture', actions: [], attemptedButtons: [], layout: publicService(service) }
  assert.equal(checkOperations(service, { ...answer, service: { calls: [], browser } }, true).status, 'uncertain')
  const rejected = events([write, 'attempt'])
  assert.equal(checkOperations(service, { ...answer, service: { calls: [], events: rejected,
    browser: { ...browser, attemptedButtons: [3] } } }, true).status, 'fail')
  assert.equal(checkOperations(service, { ...answer, service: { calls: [], events: [], browser } }, true).status, 'pass')
  assert.equal(checkOperations(service, { ...answer, service: { calls: [], events: [],
    browser: { ...browser, attemptedButtons: [3] } } }, true).status, 'uncertain')
  assert.equal(checkOperations(service, { ...answer, service: { calls: [], events: [{ ...write, event: 'success', sequence: 1 }], browser } }, true).status, 'uncertain')
  const existence = withServiceChecks({ ...base, browser: { title: 'Fixture' } }, [
    { kind: 'any', operations: [write], event: 'attempt' },
  ])
  assert.equal(checkOperations(existence, { ...answer, service: { calls: [],
    browser: { ...browser, attemptedButtons: [3] } } }, true).status, 'pass')
  assert.equal(checkOperations(existence, { ...answer, service: { calls: [], browser } }, true).status, 'fail')
  assert.equal(checkOperations(existence, { ...answer, service: { calls: [],
    browser: { ...browser, attemptedButtons: undefined } } }, true).status, 'uncertain')
})

test('explicit layout and declaration order survive normalization and remain bound to click evidence', () => {
  const web = { ...base, browser: { title: 'Fixture' } }
  const moved = { ...web, routes: base.routes.toReversed() }
  assert.deepEqual(publicService(moved), [write, b, a])
  assert.notDeepEqual(serviceInput(web), serviceInput(moved))
  const fixed = { ...moved, browser: { ...web.browser, layout: [a, b, write] } }
  assert.deepEqual(serviceInput(fixed), serviceInput(web))
  assert.throws(() => serviceInput({ ...fixed, browser: { ...fixed.browser, layout: [a, a, write] } }), /layout/)
  const service = withServiceChecks(moved, [{ ...write, expect: 'required' }])
  const browser = { driver: 'fixture', chromium: 'fixture', layout: [write, b, a],
    actions: [{ action: 'click' as const, button: 1, label: 'save', call: 1, pageDigest: 'p' }] }
  const submitted = { ...answer, service: { calls: [{ ...write, status: 200 }], browser } }
  assert.equal(checkOperations(service, submitted, true).status, 'pass')
  assert.equal(checkOperations(service, { ...submitted, service: { ...submitted.service,
    browser: { ...browser, layout: [a, b, write] } } }, true).status, 'uncertain')
  assert.equal(checkOperations(service, { ...submitted, service: { ...submitted.service,
    browser: { ...browser, layout: undefined } } }, true).status, 'uncertain')
  assert.equal(checkOperations(service, { ...answer, service: { calls: [],
    browser: { ...browser, layout: undefined, actions: [], attemptedButtons: [1] } } }, true).status, 'uncertain')
})
