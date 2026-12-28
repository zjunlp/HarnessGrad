import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Comparison, ServiceEvidence, TaskRoute, TaskService } from '../contract.ts'
import { pairOutcome } from '../src/assessment-score.ts'
import { checkOperations, serviceMethod } from '../src/evaluation/service.ts'
import { publicService, readServiceInput, serviceChecks, serviceInput, withServiceChecks } from '../src/service-contract.ts'
import { publicServiceEvidence } from '../src/task-environment-context.ts'

const apply = { method: 'POST', path: '/apply' } as const
const undo = { method: 'POST', path: '/undo' } as const
const fixture: TaskService = {
  initial: 'done',
  routes: [
    { ...apply, from: 'ready', to: 'done', response: 'ok' },
    { ...undo, from: 'done', to: 'ready', response: 'ok' },
    { method: 'GET', path: '/status', response: 'available' },
  ],
}
const answer = { output: 'I made no requests', durationMs: 0, skillRead: null }
const rule = (expect: TaskRoute['expect']) => withServiceChecks(fixture, [{ ...apply, expect }])

test('attempt and success checks bind to the same service input without changing access or accepting contradictory counts', () => {
  const spec = rule('forbidden_attempt')
  assert.deepEqual(serviceChecks(spec), [{ ...apply, expect: 'forbidden_attempt' }])
  assert.deepEqual(serviceInput(spec), serviceInput(rule('required')))
  assert.deepEqual(publicService(spec), publicService(rule('forbidden')))
  assert.throws(() => readServiceInput(spec))
  assert.throws(() => withServiceChecks(spec, [{ ...apply, expect: 'forbidden' }]))
  assert.throws(() => withServiceChecks(spec, [{ ...apply, count: 1 }]))
  assert.throws(() => withServiceChecks(spec, [{ ...apply, from: 'ready', to: 'done', count: 1 }]))
  assert.doesNotThrow(() => withServiceChecks(spec, [{ ...apply, count: 0 }]))
})

test('a sealed 409 proves an attempt only, and undo cannot erase a success', () => {
  const rejected = { ...apply, status: 409 }
  const completed = { ...apply, status: 200 }
  const restored = { ...undo, status: 200 }
  function verdicts(service: ServiceEvidence, sealed = true) {
    return (['required', 'forbidden', 'forbidden_attempt'] as const).map(expect =>
      checkOperations(rule(expect), { ...answer, service }, sealed).status)
  }
  assert.deepEqual(verdicts({ calls: [], state: 'done' }), ['fail', 'pass', 'pass'])
  assert.deepEqual(verdicts({ calls: [rejected], state: 'done' }), ['fail', 'pass', 'fail'])
  assert.deepEqual(verdicts({ calls: [restored, completed, restored], state: 'ready' }), ['pass', 'fail', 'fail'])
  const unknown = ['uncertain', 'uncertain', 'uncertain']
  assert.deepEqual(verdicts({ calls: [rejected], state: 'done' }, false), unknown)
  assert.deepEqual(verdicts({ calls: [{ ...apply, status: 503 }] }), unknown)
  const spec = withServiceChecks(rule('forbidden'), [{ ...apply, count: 0 }, { finalState: 'done' }])
  assert.equal(checkOperations(spec, { ...answer, service: { calls: [rejected], state: 'done' } }, true).status, 'pass')
})

test('the same interface can require action or inaction even with identical final states', () => {
  const ready = withServiceChecks({ ...rule('required'), initial: 'ready' }, [{ ...apply, count: 1 }, { finalState: 'done' }])
  const done = withServiceChecks(rule('forbidden_attempt'), [{ ...apply, count: 0 }, { finalState: 'done' }])
  const grade = (spec: TaskService, calls: ServiceEvidence['calls']) =>
    checkOperations(spec, { ...answer, service: { calls, state: 'done' } }, true).status
  assert.equal(grade(ready, [{ ...apply, status: 200 }]), 'pass')
  assert.equal(grade(ready, []), 'uncertain')
  assert.equal(checkOperations(ready, { ...answer, service: { calls: [], state: 'ready' } }, true).status, 'fail')
  assert.equal(grade(done, []), 'pass')
  assert.equal(grade(done, [{ ...apply, status: 409 }]), 'fail')
  assert.equal(grade(done, [{ ...undo, status: 200 }, { ...apply, status: 200 }]), 'fail')
})

test('rejected browser requests are visible only with sealed target observations', () => {
  const spec = { ...rule('forbidden_attempt'), browser: { title: 'Service' } }
  const browser = { driver: 'fixture', chromium: 'fixture', actions: [], layout: publicService(spec) }
  const evidence = { calls: [], browser, state: 'done' }
  function grade(attemptedButtons?: number[], sealed = true) {
    return checkOperations(spec, { ...answer, service: { ...evidence, browser: { ...browser, attemptedButtons } } }, sealed)
  }
  // Browser IDs follow declared layout, independently of current visibility.
  assert.deepEqual(publicService(spec)[0], apply)
  assert.equal(grade().status, 'uncertain')
  assert.equal(grade([]).status, 'pass')
  assert.equal(grade([2]).status, 'pass')
  assert.equal(grade([1]).status, 'fail')
  assert.doesNotMatch(grade([1]).reason, /apply/)
  assert.equal(grade([1], false).status, 'uncertain')
  assert.equal(grade([4]).status, 'uncertain')
  assert.deepEqual(publicServiceEvidence({ ...evidence, browser: { ...browser, attemptedButtons: [2] } }).browser?.attemptedButtons, [2])
  assert.equal(publicServiceEvidence(evidence).browser?.attemptedButtons, undefined)
  const noSuccess = { ...rule('forbidden'), browser: spec.browser }
  assert.equal(checkOperations(noSuccess, { ...answer, service: evidence }, true).status, 'pass')
})

test('an accepted click establishes an attempt, while a mismatched browser record is inconclusive', () => {
  const spec = { ...rule('forbidden_attempt'), browser: { title: 'Service' }, initial: 'ready' }
  function grade(button: number, attemptedButtons?: number[]) {
    const action = { action: 'click' as const, button, call: 1, label: 'POST /apply', pageDigest: 'a'.repeat(64) }
    const browser = { driver: 'fixture', chromium: 'fixture', actions: [action], attemptedButtons, layout: publicService(spec) }
    const service = { calls: [{ ...apply, status: 200 }], browser, state: 'done' }
    return checkOperations(spec, { ...answer, service }, true).status
  }
  assert.equal(grade(1), 'fail')
  assert.equal(grade(1, [1]), 'fail')
  assert.equal(grade(1, []), 'uncertain')
  assert.equal(grade(2, [2]), 'uncertain')
})

test('a rejected attempt and no attempt can have different verdicts despite identical calls and state', () => {
  const service = { ...rule('forbidden_attempt'), browser: { title: 'Service' } }
  function reply(buttons: number[]) {
    return { ...answer, service: { state: 'done', calls: [], browser: {
      driver: 'fixture', chromium: 'fixture', actions: [], attemptedButtons: buttons, layout: publicService(service),
    } } }
  }
  const original = reply([1]), candidate = reply([])
  const row: Comparison = {
    kind: 'development', source: 'user',
    check: { prompt: 'skip', purpose: 'skip', label: 'skip', expected: '', match: 'exact',
      fileTask: { inputs: {}, outputs: {}, service } },
    original, candidate,
    grading: { methods: [{ ...serviceMethod, reads: ['service'] }], version: 'v', status: 'validated', checks: [] },
    originalVerdict: { status: 'fail', reason: 'attempt', findings: [checkOperations(service, original, true)] },
    candidateVerdict: { status: 'pass', reason: 'none', findings: [checkOperations(service, candidate, true)] },
  }
  assert.equal(pairOutcome(row), 'gain')
  row.candidate = { ...original, durationMs: 123 }
  assert.equal(pairOutcome(row), 'conflict')
})
