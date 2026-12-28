import { test } from 'node:test'
import assert from 'node:assert/strict'
import { study, type Entry, type Observation, type Scope, type Trial } from '../src/field/study.ts'
import { brief, review } from '../src/field/brief.ts'
import { desk } from '../src/field/desk.ts'

const observed = (check: string, patch: Partial<Observation> = {}): Observation =>
  ({ check, method: 'inventory', kind: 'measurement', outcome: 'pass', ref: 'private/object', detail: 'present', ...patch })
const trial = (id: string, patch: Partial<Trial> = {}): Entry => ({
  type: 'trial', trial: { id, subject: 'B', scenario: 't', family: 'g', source: 'heldOut',
    observations: [observed('a'), observed('b')], ...patch },
})
const request: Scope = { request: 'deliver both artifacts', subject: 'B',
  questions: ['a', 'b'].map(check => ({ check, methods: ['inventory'] })) }

test('the check selects the methods, not a global hierarchy and not a vote', () => {
  const events = [trial('t', { observations: [
    observed('a'), observed('b'),
    observed('a', { kind: 'judgment', outcome: 'fail', method: 'partial', detail: 'not visible' }),
  ] })]
  const see = study(events)
  const first = see(request)
  assert.equal(first.summary.pass, 1)
  assert.equal(first.evidence[0].findings[0].counter.length, 1)
  assert.equal(JSON.stringify(brief(first)).includes('private/object'), false)
  const second = see({ ...request, questions: [{ check: 'a', methods: ['inventory', 'partial'] }] })
  assert.equal(second.summary.conflict, 1)
  assert.equal(see({ ...request, questions: [{ check: 'a', methods: ['partial'] }] }).summary.fail, 1)
  assert.equal(review(first, { use: 'try', revision: first.revision, limitations: [], findings: [] }).exceptions.length, 1)
})

test('unmeasured, denied and failed attempts cannot be merged into one verdict', () => {
  const see = study([trial('1', { observations: [observed('a', { outcome: 'fail' })] }),
    trial('2', { observations: [observed('a', { outcome: 'unknown' })] }),
    trial('3', { observations: [observed('a', { ref: undefined }), observed('b')] })])
  const report = see({ ...request, scenarios: ['t', 'omitted'] })
  assert.deepEqual(report.missing, ['omitted'])
  assert.deepEqual(report.summary, { attempts: 3, scenarios: 1, priorExposure: 0, pass: 0, fail: 1, unknown: 2, conflict: 0 })
  assert.equal(report.evidence[0].findings[1].state, 'unknown')
  assert.equal(report.evidence[2].findings[0].used.length, 0)
})

test('changing two distinct findings on a saved answer requires neither a new attempt nor a whole-case dispute', () => {
  const events: Entry[] = [trial('t', { observations: [observed('a', { outcome: 'fail' }), observed('b', { outcome: 'fail' })] })]
  const report = study(events)(request)
  const first = report.evidence[0].facts
  const advice = { revision: report.revision, use: 'hold', limitations: [], findings: [{ text: 'missing', evidence: [first[0].id] }] }
  for (const [i, check] of ['a','b'].entries()) {
    events.push({ type: 'inspect', trial: 't', observation: observed(check), replaces: first[i].id, reason: 'check manifest' })
    assert.equal(study(events)(request).evidence[0].state, i === 0 ? 'fail' : 'pass')
  }
  const final = study(events)(request)
  assert.equal(final.summary.attempts, 1)
  assert.equal(report.evidence[0].state, 'fail')
  assert.equal(final.evidence[0].facts.length, 4)
  assert.equal(review(final, advice).state, 'stale')
  assert.equal(review(final, { ...advice, revision: final.revision }).state, 'invalid-citation')
  assert.throws(() => study([...events, events[1]]), /Duplicate/)
})

test('a counterexample withdraws a method on both sides and only for the affected question', () => {
  const events: Entry[] = [trial('a', { pair: 'p', subject: 'A', observations: [observed('a', { outcome: 'fail' }), observed('b')] }),
    trial('b', { pair: 'p' })]
  const scope = { ...request, against: 'A' }
  const { candidate, baseline, before, after } = study(events)(scope).pairs[0]
  assert.deepEqual({ candidate, baseline, before, after }, { candidate: 'b', baseline: 'a', before: 'fail', after: 'pass' })
  events.push({ type: 'withdraw', check: 'a', method: 'inventory', reason: 'known mismatch', ref: 'counterexample.bin' })
  const r = study(events)(scope)
  assert.equal(r.pairs[0].before, 'unknown')
  assert.equal(r.pairs[0].after, 'unknown')
  assert.ok(r.evidence.every(e => e.findings[1].state === 'pass'))
  const change = { type: 'inspect', trial: 'a', reason: 'different check',
    observation: observed('b'), replaces: r.evidence[0].facts[0].id } as const
  assert.throws(() => study([...events, change]), /same trial/)
})

test('additional failures invalidate prior advice even if not cited, unrelated measures do not', () => {
  const events: Entry[] = [trial('case')]
  const result = () => study(events)(request)
  const revision = result().revision
  const advice = { revision, use: 'trial only', limitations: [], findings: [{ text: 'seen', evidence: [result().evidence[0].facts[0].id] }] }
  events.push({ type: 'inspect', trial: 'case', reason: 'cost check', observation: observed('cost') })
  assert.equal(review(result(), advice).state, 'current')
  events.push(trial('new', { observations: [observed('a', { outcome: 'fail' })] }))
  const update = review(result(), advice)
  assert.equal(update.state, 'stale')
  assert.equal(update.advice, undefined)
  assert.ok(update.exceptions.some(e => e.trial === 'new' && e.state === 'fail'))
})

test('a repeated input is not a fresh task and a disclosed scenario stays useful for regression', () => {
  const events: Entry[] = [trial('1'), trial('2'), trial('3', { scenario: 'u', source: 'regression' })]
  const before = study(events)(request)
  assert.equal(before.summary.scenarios, 2)
  assert.equal(before.summary.priorExposure, 0)
  events.push({ type: 'expose', scenarios: ['t'], reason: 'development has seen the failure' })
  const updated = study(events)(request)
  assert.equal(updated.summary.priorExposure, 1)
  assert.equal(updated.summary.pass, 3)
  assert.notEqual(updated.revision, before.revision)
})

test('only unique matched pairs are compared, neither the last nor the best repeat wins', () => {
  const events: Entry[] = [trial('1', { pair: 'p' }), trial('2', { pair: 'p', subject: 'A' }), trial('3', { pair: 'p' }),
    trial('4', { pair: 'q', subject: 'A' }), trial('5', { pair: 'q', scenario: 'other' })]
  const report = study(events)({ ...request, against: 'A' })
  assert.equal(report.pairs.length, 0)
  assert.equal(report.unpaired.length, 5)
  assert.throws(() => study([...events, events[0]]), /Duplicate/)
})

test('empty observations and empty populations cannot create a success', () => {
  const r = study([])({ ...request, scenarios: ['never started'] })
  assert.deepEqual(r.missing, ['never started'])
  assert.equal(r.summary.pass, 0)
  assert.equal(study([trial('1', { observations: [] })])(request).summary.unknown, 1)
  assert.throws(() => study([])({ ...request, questions: [] }))
  assert.throws(() => study([])({ ...request, against: 'B' }))
})

test('a comparison must expose both the fix and the regression even when both overall states are fail', () => {
  const r = study([
    trial('original', { pair: 'one', subject: 'A', observations: [observed('a', { outcome: 'fail' }), observed('b')] }),
    trial('new', { pair: 'one', observations: [observed('a'), observed('b', { outcome: 'fail' })] }),
    trial('solo', { scenario: 'other' }),
  ])({ ...request, against: 'A', scenarios: ['t', 'other', 'unexecuted'] })
  assert.deepEqual(r.pairs[0].questions, [
    { check: 'a', before: 'fail', after: 'pass' },
    { check: 'b', before: 'pass', after: 'fail' },
  ])
  assert.deepEqual(brief(r).withoutControl, ['other', 'unexecuted'])
  assert.deepEqual(r.missing, ['unexecuted'])
})

test('prior exposure through another development version defeats a later held-out label', () => {
  const r = study([trial('known', { source: 'development', subject: 'A' }), trial('claimed-fresh')])(request)
  assert.equal(r.summary.pass, 1)
  assert.equal(r.summary.priorExposure, 1)
})

test('withdrawal does not leak a raw path into the reviewer view or count an ungrounded recommendation as cited', () => {
  const r = study([trial('test'), { type: 'withdraw', check: 'a', method: 'inventory',
    reason: 'mismatch', ref: '/private/test/a' }])(request)
  assert.ok(!JSON.stringify(brief(r)).includes('/private/'))
  const advice = { revision: r.revision, use: 'hold', limitations: [], findings: [] }
  assert.equal(review(r, advice).referenced, false)
  assert.throws(() => review(r, { ...advice, findings: [{ text: 'worked', evidence: [] }] }))
})

test('short references belong to one review and never rebind silently when the evidence order changes', () => {
  const initial = trial('internal-secret', { scenario: 'answer-in-case-name' })
  const report = study([initial])(request)
  const { view, bind } = desk(report)
  assert.doesNotMatch(JSON.stringify(view), /internal-secret|answer-in-case-name|private\/object/)
  const note = { use: 'trial', findings: [{ text: 'present', evidence: ['E1'] }], limitations: [] }
  const linked = bind(note)
  assert.equal(review(report, linked).referenced, true)
  assert.equal(linked.findings[0].evidence[0], report.evidence[0].facts[0].id)
  assert.throws(() => bind({ ...note, findings: [{ text: 'invented', evidence: ['E0'] }] }))
  const changed = study([trial('new'), initial])(request)
  assert.notEqual(desk(changed).bind(note).findings[0].evidence[0], linked.findings[0].evidence[0])
  assert.equal(review(changed, bind(note)).state, 'stale')
})

test('a diagnostic can influence advice without changing the verdict on a finite user request', () => {
  const check = study([trial('1', { observations: [observed('a'), observed('b', { outcome: 'fail' })] })])
  const r = check({ ...request, questions: [request.questions[0], { ...request.questions[1], contextOnly: true }] })
  assert.equal(r.summary.pass, 1)
  const { bind, view } = desk(r)
  const advice = bind({ use: 'scoped', findings: [{ text: 'risk', evidence: ['E2'] }], limitations: [] })
  assert.equal(view.trials[0].questions[1].contextOnly, true)
  assert.equal(review(r, advice).exceptions[0].contextOnly, true)
  assert.equal(review(check(request), advice).state, 'stale')
  assert.equal(check(request).summary.fail, 1)
  assert.throws(() => check({ ...request, questions: [{ ...request.questions[0], contextOnly: true }] }))
})

test('an independent reader can inspect only the bound evidence and detect substitution', async () => {
  const sha256 = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
  const r = study([trial('one', { observations: [observed('a', { sha256 }), observed('b')] })])(request)
  const { view, inspect } = desk(r)
  assert.equal(view.trials[0].questions[0].observations[0].inspectable, true)
  const load = async (trial: string, ref: string) => {
    assert.equal(trial, 'one')
    assert.equal(ref, 'private/object')
    return Buffer.from('abc')
  }
  assert.equal((await inspect('E1', load)).toString(), 'abc')
  await assert.rejects(inspect('E1', async () => Buffer.from('def')), /changed/)
  for (const name of ['E2', '../unknown', 'E3']) await assert.rejects(inspect(name, load), /not available/)
})
