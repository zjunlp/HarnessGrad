import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Comparison } from '../contract.ts'
import { conditionTitle, type AcceptanceCondition, type AcceptanceSpace } from '../src/acceptance-contract.ts'
import { registerRisks, riskPreflight, riskState } from '../src/acceptance-risks.ts'
import { reviewFileProbe } from '../src/file-probes.ts'
import { CheckIssue } from '../src/trials.ts'
import { ReviewIssue } from '../src/review-session.ts'
import { evaluateAnswers, prepareGrading } from '../src/evaluation/engine.ts'

const ctx = {
  model: { apiKey: 'synthetic', baseUrl: '', model: 'offline' },
  signal: new AbortController().signal,
  grade: async () => assert.fail('unexpected model call'),
}
const conditions: AcceptanceCondition[] = ['alphabetical', 'first name'].map((requirement, i) => ({
  id: 'C' + (i + 1), kind: 'behavior', requirement, description: 'list', method: 'check', status: 'missing',
}))
const base = { purpose: 'required', conditionId: 'C1', scope: 'joint', hypothesis: 'keep input order' }
const names = 'names.csv'
const first = 'first.csv'
const changes = [
  { path: names, replace: 'name\nB\nA\n' },
  { path: first, replace: 'name\nB\n' },
]
const wrong = { changes, riskId: 'H1', derivation: 'Keeping input order puts B first.' }
const plan = { items: [{ conditionIds: ['C1', 'C2'] }, { conditionIds: ['C1'] }] }
function fixture(raw: unknown = [base]) {
  const space = { conditions } as AcceptanceSpace
  space.risks = registerRisks(space, raw, plan)
  return space
}

async function prepare(
  space: AcceptanceSpace, contrasts: unknown[], sequence = 'B\nA', planId = 'V1', pending: string[] = [],
) {
  const requirements = conditions.map(conditionTitle)
  const sorted = sequence.split('\n').sort()
  const row: Comparison = {
    planId, planSample: 1, kind: 'validation', source: 'user',
    check: {
      label: 'names', purpose: 'sort', prompt: 'Report sorted names and first name.', expected: '', match: 'exact',
      fileTask: {
        inputs: { 'raw.csv': 'name\n' + sequence + '\n' },
        outputs: { [names]: 'name\n' + sorted.join('\n') + '\n', [first]: 'name\n' + sorted[0] + '\n' },
      },
    },
  }
  row.review = await reviewFileProbe({
    ...ctx, check: row.check, goal: 'sort', previous: [], requirements,
    risks: space.risks?.map(risk => ({ ...risk, requirement: 1 })),
  }, async () => ({
    issues: [],
    origins: [1, 2].map(requirement => ({
      requirement, method: 'original', records: [{ source: 'inputs/raw.csv', lines: [2, 3] }],
    })),
    contrasts,
  }))
  if (pending.length) row.review.pendingEvidence = pending.map(riskId => ({ code: 'file', path: 'contrasts.0', riskId }))
  const record = await prepareGrading(row, ctx)
  assert.equal(record.status, 'validated', record.reason)
  return row
}

async function answer(row: Comparison) {
  row.original = { output: '', artifacts: row.check.fileTask!.outputs, durationMs: 1, skillRead: null }
  ;[row.originalVerdict] = await evaluateAnswers(row, ['original'], ctx)
  assert.equal(row.originalVerdict.status, 'pass')
  return row
}

test('each independent hypothesis is locked and must have its own evidence', async () => {
  const { hypothesis, ...rest } = base
  const raw = [{ ...rest, hypotheses: [hypothesis, 'descending order'], targetFiles: [names, first] }]
  const space = fixture(raw)
  assert.deepEqual(space.risks!.map(r => [r.id, r.hypothesis]), [['H1', hypothesis], ['H2', 'descending order']])
  assert.deepEqual(registerRisks(space, raw, plan), space.risks)
  for (const item of [
    { ...base, hypotheses: ['two'] }, { ...rest, hypotheses: [] }, { ...rest, hypotheses: ['dup', ' dup '] },
    { ...base, planIds: ['V3'] }, { ...base, conditionId: 'C2', planIds: ['V2'] },
    { ...base, targetFiles: [names], criterion: '@file:' + first },
    { ...base, purpose: 'exploratory', beforeReveal: true }, { ...base, beforeReveal: 'yes' },
    { ...base, change: 'content', criterion: '@delivery' }, { ...base, change: 'missing', criterion: '@file:' + names },
  ]) assert.throws(() => fixture([item]), CheckIssue)
  const state = (row: Comparison) => riskState([row], 'original', space)
  const single = await answer(await prepare(space, [wrong]))
  assert.deepEqual(state(single).map(r => r.status), ['joint', 'unverified'])
  const joint = await prepare(space, [wrong, {
    ...wrong, riskId: 'H2', derivation: 'Descending order also yields B then A.',
  }, { ...wrong, changes: [changes[0]] }])
  assert.equal(joint.review!.controls!.length, 3)
  assert.deepEqual(riskPreflight(joint, space), { conflicts: [], missing: [] })
  assert.ok(state(joint).every(r => r.open))
  await answer(joint)
  assert.deepEqual(state(joint).map(r => r.status), ['verified', 'joint'])
  assert.deepEqual(state(joint).map(r => r.checks.map(c => c.negative)), [[2, 3], [2]])
  assert.deepEqual(state(joint)[1].checks[0].targets, ['@file:' + names, '@file:' + first])
  assert.equal(state(joint).some(r => r.open), false)
})

test('a whole-answer rejection needs the original specific file checks and cannot isolate the cause', async () => {
  const space = fixture()
  const row = await answer(await prepare(space, [wrong]))
  const state = (r: Comparison, s = space) => riskState([r], 'original', s)[0]
  assert.equal(state(row).status, 'joint')
  assert.equal(state(row, fixture([{ ...base, scope: 'isolated' }])).open, true)
  for (const change of [
    (r: Comparison) => { delete r.grading!.riskBinding },
    (r: Comparison) => {
      for (const path of [names, first]) r.grading!.checks[1].actual['@file:' + path] = 'pass'
    },
    (r: Comparison) => { r.grading!.checks[1].source = 'author' },
    (r: Comparison) => { r.grading!.checks[1].actual['@delivery'] = 'fail' },
    (r: Comparison) => { r.review!.origins![0].contrast!.criterion = '@file:' + first },
    (r: Comparison) => { r.review!.origins![0].contrast!.targets = ['@file:' + names] },
    (r: Comparison) => { r.review!.controls![1].artifacts![first] = 'different' },
  ]) {
    const updated = structuredClone(row)
    change(updated)
    assert.equal(state(updated).open, true)
  }
  const pinned = fixture([{ ...base, targetFiles: [names] }])
  await assert.rejects(prepare(pinned, [{ ...wrong, changes: [changes[1]] }]), ReviewIssue)
  await assert.rejects(prepare(pinned, [{ ...wrong, changes: [changes[0]], criterion: '@file:' + first }]), ReviewIssue)
})

test('routine inputs never renew a witnessed risk, explicitly named groups each need a witness', async () => {
  for (const grouped of [true, false]) {
    const space = fixture([grouped ? { ...base, planIds: ['V1', 'V2'] } : base])
    const first = await answer(await prepare(space, [wrong]))
    const routine = await answer(await prepare(space, [], 'C\nD', 'V2'))
    const same = await answer(await prepare(space, [{ ...wrong, changes: [] }], 'E\nF', 'V2'))
    const state = (...rows: Comparison[]) => riskState(rows, 'original', space)[0]
    assert.deepEqual(riskPreflight(routine, space), { conflicts: [], missing: [] })
    assert.deepEqual(riskPreflight(same, space), { conflicts: [], missing: [] })
    assert.equal(state(first, routine, same).open, grouped)
    assert.equal(state(first, routine, same).checks.at(-1)?.status, 'indistinguishable')
    const next = await answer(await prepare(space, [{ ...wrong, changes: [
      { path: names, replace: 'name\nH\nG\n' }, { path: 'first.csv', replace: 'name\nH\n' },
    ] }], 'H\nG', 'V2'))
    assert.equal(state(first, routine, next, same).open, false)
  }
})

test('a missing target must actually be absent, not empty, replaced, or deleted alongside a sibling', async () => {
  const space = fixture([{
    ...base, scope: 'isolated', hypothesis: 'omit the list', criterion: '@delivery', targetFiles: [names],
  }])
  const omit = { riskId: 'H1', derivation: 'No list file was submitted.', supportsHypothesis: true,
    changes: [{ path: names, remove: true }] }
  const row = await answer(await prepare(space, [omit]))
  const state = riskState([row], 'original', space)[0]
  assert.equal(state.status, 'verified')
  assert.equal(state.hypothesisStatus, 'supported')
  assert.deepEqual(state.checks[0].changes, [{ path: names, kind: 'missing' }])
  assert.equal(state.checks[0].criterion, '@delivery')
  assert.equal(row.grading!.checks[1].actual['@delivery'], 'fail')
  assert.equal(row.originalVerdict?.status, 'pass')
  for (const edits of [
    [{ path: names, replace: '' }], [changes[0]], [{ path: first, remove: true }],
    [...omit.changes, { path: first, remove: true }],
  ]) await assert.rejects(prepare(space, [{ ...omit, changes: edits }]), ReviewIssue)

  const empty = fixture([{ ...base, change: 'empty', targetFiles: [names] }])
  const zero = await answer(await prepare(empty, [{ ...wrong, changes: [{ path: names, replace: '' }] }]))
  const reading = riskState([zero], 'original', empty)[0].checks[0]
  assert.deepEqual(reading.changes, [{ path: names, kind: 'empty' }])
  assert.equal(reading.criterion, '@file:' + names)
  assert.equal(zero.grading!.checks[1].actual['@delivery'], 'pass')
  await assert.rejects(prepare(empty, [omit]), ReviewIssue)
})

test('an observed file rejection and a business hypothesis have separate evidence', async () => {
  const space = fixture()
  const header = { ...wrong, changes: [{ path: names, replace: 'bad\nA\nB\n' }] }
  for (const [contrast, expected] of [
    [header, 'unassessed'],
    [{ ...header, supportsHypothesis: false }, 'unsupported'],
    [{ ...header, hypothesis: 'bad header', supportsHypothesis: true }, 'unassessed'],
    [{ ...wrong, supportsHypothesis: true }, 'supported'],
  ] as const) {
    const row = await answer(await prepare(space, [contrast]))
    const risk = riskState([row], 'original', space)[0]
    assert.equal(risk.hypothesisStatus, expected)
    assert.equal(row.review!.origins![0].contrast!.hypothesis, base.hypothesis)
    assert.equal(row.grading!.checks[1].actual['@file:' + names], 'fail')
  }
})

test('an equivalent sibling edit is recorded without manufacturing a second error', async () => {
  const space = fixture([{ ...base, scope: 'isolated', targetFiles: [names] }])
  const edits = [changes[0], { path: first, replace: 'name\n"A"\n' }]
  const row = await answer(await prepare(space, [{ ...wrong, changes: edits, supportsHypothesis: true }]))
  const state = riskState([row], 'original', space)[0]
  assert.equal(state.status, 'verified')
  assert.deepEqual(state.checks[0].targets, ['@file:' + names])
  assert.deepEqual(state.checks[0].changes, [
    { path: names, kind: 'content' }, { path: first, kind: 'equivalent' },
  ])
  assert.equal(row.grading!.checks[1].actual['@file:' + first], 'pass')
  const onlyEquivalent = fixture([{ ...base, purpose: 'exploratory' }])
  const equivalent = await answer(await prepare(onlyEquivalent, [{ ...wrong, changes: [edits[1]] }]))
  assert.equal(riskState([equivalent], 'original', onlyEquivalent)[0].status, 'indistinguishable')
  assert.equal(equivalent.grading!.checks[1].exploratory, true)
})
