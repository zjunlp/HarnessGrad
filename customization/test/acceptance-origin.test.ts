import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Check, Comparison, Run } from '../contract.ts'
import { acceptanceCoverage, addConditions, assessConditions, proofIndex, recordResults, workspace } from '../src/acceptance-evidence.ts'
import { conditionTitle } from '../src/acceptance-contract.ts'
import { effectiveStatus } from '../src/assessment-score.ts'
import { resultSummary } from '../src/decision.ts'
import { designTool } from '../src/designer.ts'
import { contrastStatus, independentCases, independentRequirements } from '../src/evidence-overlap.ts'
import { prepareGrading, evaluateAnswers } from '../src/evaluation/engine.ts'
import { Records } from '../src/records.ts'
import { reviewTask } from '../src/task-review.ts'
import { trials } from '../src/trials.ts'
import { reviewFileProbe } from '../src/file-probes.ts'
import { SubmissionIssue } from '../src/planner.ts'

const goal = '按站号排序'
const context = {
  model: { apiKey: 'synthetic', baseUrl: '', model: 'offline' },
  signal: new AbortController().signal,
}
const accepted = { issues: [] }
const ordered = 'station\nA\nB\n'
const swapped = 'station\nB\nA\n'
const outputs = { 'events.csv': ordered, 'stations.csv': ordered }
function check(rows: string): Check {
  return {
    label: 'events', purpose: goal, prompt: '处理附件', expected: '', match: 'exact',
    fileTask: { inputs: { 'raw.csv': rows }, outputs },
  }
}
const source = 'inputs/raw.csv'

test('origins validate current check sources and line bounds and preserve declared provenance', async () => {
  const previous = [check('station,rev\nA,1\nA,2\n')]
  const current = check('station,rev\nA,2\nB,1\nA,1\nC,1\n')
  const requirements = ['latest revision', 'new station', 'transformed', 'unknown']
  const origins = [
    { requirement: 1, method: 'reused', records: [{ source, lines: [2, 4] }] },
    { requirement: 2, method: 'original', records: [{ source, lines: [3, 5] }] },
    { requirement: 3, method: 'derived', records: [{ source, lines: [3] }] },
    { requirement: 4, method: 'unknown' },
  ]
  const review = (entries: unknown) =>
    reviewFileProbe({ ...context, goal, previous, requirements, check: current }, async ({ tool }) => {
      assert.ok(!(tool.parameters.required as string[]).includes('origins'))
      return {
        ...accepted, origins: entries,
      }
    })
  const result = await review(origins)
  assert.deepEqual(result.independentCoverage, ['new station'])
  assert.deepEqual(result.origins?.map((o) => o.method), ['reused', 'original', 'derived', 'unknown'])
  assert.match(result.origins![0].records[0].digest, /^[0-9a-f]{64}$/)
  assert.doesNotMatch(JSON.stringify(result.origins), /A,1|A,2/)
  for (const invalid of [
    [...origins, origins[0]],
    [{ ...origins[0], records: [{ source: 'outputs/events.csv', lines: [1] }] }],
    [{ ...origins[0], records: [{ source, lines: [1000] }] }],
  ]) await assert.rejects(review(invalid), SubmissionIssue)
})

test('a reviewed change of order can verify an order-dependent rule, without claiming new samples', async () => {
  const previous = [check('token,action\nA,pay\nA,cancel\n')]
  const current = check('token,action\nA,cancel\nA,pay\n')
  const requirements = ['process events in arrival order']
  const transformation = 'Cancel precedes payment. Ignoring event order gives the same result for both cases.'
  const original = { requirement: 1, method: 'derived', records: [{ source, lines: [2, 3] }] }
  const review = (origin: object) => reviewFileProbe(
    { ...context, goal, previous, requirements, check: current }, async () => ({ issues: [], origins: [origin] }),
  )
  assert.deepEqual((await review(original)).independentCoverage, [])
  const result = await review({ ...original, transformation })
  assert.deepEqual(result.independentCoverage, requirements)
  assert.equal(result.origins![0].method, 'derived')
  assert.equal(result.origins![0].transformation, transformation)
  assert.deepEqual((await review({ ...original, independent: false, transformation })).independentCoverage, [])
  await assert.rejects(review({ ...original, method: 'original', transformation }), SubmissionIssue)
})

function fixture() {
  const run: Run = {
    id: 'offline', title: 'offline', createdAt: 0, updatedAt: 0, mode: 'offline',
    stage: 'validating', planner: 'fixture', actor: 'fixture', harnessVersion: 'fixture',
    activities: [], selectedAttempt: 1, goal, policy: 'independent', deliveryReview: true, comparisons: [],
  }
  const space = workspace(run)
  const [condition] = addConditions(run, space, [
    { scope: 'required', kind: 'behavior', requirement: goal, description: '事件表', method: '按文件核对' },
  ])
  return { run, space, title: conditionTitle(condition) }
}

const target = '@file:events.csv'
async function compare(title: string, variant: 'same' | 'joint' | 'other' | 'isolated') {
  const task = check(variant === 'same' ? ordered : swapped)
  const wrong = {
    'events.csv': variant === 'other' ? ordered : swapped,
    'stations.csv': ['joint', 'other'].includes(variant) ? swapped : ordered,
  }
  const review = await reviewFileProbe(
    {
      ...context, check: task, goal, requirements: [title], previous: [], fixedRequirements: [1],
    },
    async () => ({
      ...accepted,
      origins: [{
        requirement: 1, method: 'original', delivery: target, records: [{ source, lines: [2, 3] }],
      }],
      contrasts: [{
        requirement: 1, hypothesis: variant === 'isolated' ? 'use first occurrence' : 'keep input sequence',
        derivation: variant === 'same' ? 'A before B either way' : 'B before A if unsorted',
        criterion: target, positive: 1, negative: variant === 'same' ? 1 : 2,
      }],
      controls: [
        { name: 'positive', artifacts: outputs, expected: { [target]: 'pass' } },
        { name: 'negative', artifacts: wrong, expected: {
          [variant === 'other' ? '@file:stations.csv' : target]: 'fail',
        } },
      ],
    }),
  )
  const row: Comparison = {
    check: task, review, kind: 'validation', source: 'user',
    original: { output: '', durationMs: 1, skillRead: null, artifacts: wrong },
    candidate: { output: '', durationMs: 1, skillRead: true, artifacts: outputs },
  }
  const grading = await prepareGrading(row, context)
  assert.equal(grading.status, 'validated', grading.reason)
  const [before, after] = await evaluateAnswers(row, ['original', 'candidate'], context)
  row.originalVerdict = before
  row.candidateVerdict = after
  assert.equal(before.status, 'fail')
  assert.equal(after.status, 'pass')
  return row
}

test('optional controls report actual detection independently of a measured answer', async () => {
  const { run, space, title } = fixture()
  const summary = (rows: Comparison[]) => resultSummary(rows, undefined, undefined, {
    ...run, acceptance: {
      ...space, status: 'completed', conditions: space.conditions.map(c => ({ ...c, status: 'passed' })),
    },
  })
  for (const variant of ['same', 'joint', 'other', 'isolated'] as const) {
    const row = await compare(title, variant)
    const origin = row.review!.origins![0]
    const status = contrastStatus(row, origin, origin.contrasts![0])
    assert.equal(status, variant === 'joint' ? 'joint' : variant === 'isolated' ? 'verified' : 'indistinguishable')
    assert.deepEqual(independentRequirements(row), [title])
    assert.equal(summary([row]).assessment.fulfillment, 'met')
    if (variant === 'same' || variant === 'isolated') run.comparisons!.push(row)
  }
  const [weak, strong] = run.comparisons!
  const generic = structuredClone(strong)
  delete generic.review!.origins![0].contrasts
  const incomplete = summary([weak, generic])
  assert.equal(incomplete.assessment.fulfillment, 'met')
  assert.doesNotMatch(JSON.stringify(incomplete), /events\.csv|use first occurrence|keep input sequence|order by input|input[s]?\/raw/)
  recordResults(run, space)
  const proofs = proofIndex(run, space)
  assert.deepEqual(proofs[0].passedFor, ['C1'])
  assert.deepEqual(proofs[1].passedFor, ['C1'])
  assert.equal(assessConditions(run, space, [
    { id: 'C1', reason: 'second case distinguishes order', proofIds: [proofs[1].id], status: 'passed' },
  ], 'complete').error, undefined)
  space.status = 'completed'
  const coverage = acceptanceCoverage(run, space)
  assert.deepEqual(coverage[0].independent, [1, 2])
  assert.deepEqual(space.conditions[0].contrasts?.map((item) => item.status), ['indistinguishable', 'verified'])
})

test('a fixed binding respects an explicit independence veto even for a repeated instruction', async t => {
  const records = new Records(':memory:')
  t.after(() => records.close())
  const unavailable = async () => assert.fail('Unexpected model call')
  for (const method of ['original', 'reused']) for (const veto of [true, false]) {
    const { run, space, title } = fixture()
    space.conditions[0].verification = 'fixed'
    const runner = trials(run, undefined, records, {
      actors: {}, designTool, designChecks: unavailable, grade: unavailable, session: unavailable,
      createTask: async () => ({ ...check(swapped), expected: '按站号交付两份排序文件' }),
      reviewTask: args => reviewTask(args, async () => ({
        issues: [], origins: [{
          requirement: 1, method, records: [{ source, lines: [2, 3] }], delivery: target,
          ...(veto && { independent: false }),
        }],
      })),
    }, context, () => {})
    const row = await runner.checkIndependent({ reviewDraft: true, purpose: goal, requirements: [title], prior: [], draft: {} })
    assert.equal(row.grading?.status, 'validated')
    assert.deepEqual(independentRequirements(row, space.conditions, 'preflight'), veto ? [] : [title])
    row.candidate = { output: '', durationMs: 1, artifacts: outputs, skillRead: true }
    ;[row.candidateVerdict] = await evaluateAnswers(row, ['candidate'], context)
    assert.equal(effectiveStatus(row, 'candidate', title), 'pass')
    assert.deepEqual(independentRequirements(row, space.conditions), veto ? [] : [title])
    if (veto && method === 'original') {
      delete row.review!.origins![0].independent
      delete row.grading
      await prepareGrading(row, context)
      assert.deepEqual(independentRequirements(row, space.conditions, 'preflight'), [])
    }
  }
})

test('a fixed file and an equivalent named criterion attribute only their own measured change', async () => {
  const path = 'events.txt'
  const expected = { [path]: 'AB', 'other.txt': 'ok' }
  for (const explicit of [false, true]) for (const sibling of [false, true]) {
    const { run, space, title } = fixture()
    space.conditions[0].verification = 'fixed'
    const delivery = explicit ? 'order' : '@file:' + path
    const task: Check = {
      ...check(swapped), fileTask: { inputs: { 'raw.csv': swapped }, outputs: expected },
      ...(explicit && { scoring: { criteria: [{ id: delivery, kind: 'text', path, expected: 'AB', requirement: title }] } }),
    }
    const review = await reviewFileProbe({
      ...context, goal, check: task, previous: [], requirements: [title], fixedRequirements: [1],
    }, async () => ({
      issues: [], origins: [{ requirement: 1, method: 'original', records: [{ source, lines: [2, 3] }], delivery }],
    }))
    const wrong = { ...expected, [sibling ? 'other.txt' : path]: 'wrong' }
    const row: Comparison = {
      kind: 'validation', source: 'agent', check: task, review,
      original: { output: '', durationMs: 1, artifacts: wrong, skillRead: false },
      candidate: { output: '', durationMs: 1, artifacts: expected, skillRead: true },
    }
    await prepareGrading(row, context)
    ;[row.originalVerdict, row.candidateVerdict] = await evaluateAnswers(row, ['original', 'candidate'], context)
    assert.equal(effectiveStatus(row, 'original', title), sibling ? 'pass' : 'fail')
    assert.equal(effectiveStatus(row, 'candidate', title), 'pass')
    run.comparisons!.push(row)
    space.cases.push({ id: 'T1', purpose: goal, comparison: 1, conditionIds: ['C1'], draft: {} })
    recordResults(run, space)
    assert.equal(assessConditions(run, space, [
      { id: 'C1', reason: 'Check events', status: 'passed', proofIds: [proofIndex(run, space)[0].id] },
    ], 'complete').error, undefined)
    space.status = 'completed'
    const summary = resultSummary([row], acceptanceCoverage(run, space), undefined, run)
    assert.equal(summary.assessment.requirements?.fixed, sibling ? 0 : 1)
    if (!explicit && !sibling) {
      const shared = structuredClone(row)
      shared.review!.origins!.push({ ...review.origins![0], requirement: 'second rule' })
      assert.equal(effectiveStatus(shared, 'original', title), 'uncertain')
      row.originalVerdict.findings = row.originalVerdict.findings!.filter(item => item.id !== delivery)
      assert.equal(effectiveStatus(row, 'original', title), 'uncertain')
      assert.deepEqual(independentRequirements(row, space.conditions, 'original'), [])
    }
  }
})

test('fixed conventions use the reviewed output of a fresh case and cannot reclassify a reused scenario', async () => {
  const { title, space } = fixture()
  const row = await compare(title, 'isolated')
  const review = await reviewFileProbe({
    ...context, goal, check: row.check, previous: [check(ordered)], requirements: [title], fixedRequirements: [1],
  }, async () => ({
    ...accepted,
    origins: [{ requirement: 1, method: 'reused', records: [{ source: 'prompt', lines: [1] }], delivery: target }],
  }))
  row.review = review
  // Replacing the mapping after grading cannot authorize the existing scores.
  assert.deepEqual(independentRequirements(row, [{ ...space.conditions[0], verification: 'fixed' }]), [])
  delete row.grading
  await prepareGrading(row, context)
  ;[row.originalVerdict, row.candidateVerdict] = await evaluateAnswers(row, ['original', 'candidate'], context)
  assert.equal(review.origins![0].method, 'reused')
  assert.deepEqual(independentRequirements(row, space.conditions), [])
  space.conditions[0].verification = 'fixed'
  assert.deepEqual(independentRequirements(row, space.conditions), [title])
  assert.deepEqual(independentRequirements(row, space.conditions, 'original'), [title])
  const earlier = await compare(title, 'joint')
  earlier.review!.independentCoverage = []
  earlier.review!.origins![0].method = 'reused'
  assert.deepEqual(independentRequirements(earlier, space.conditions, 'preflight'), [])
  assert.deepEqual(independentRequirements(earlier, space.conditions, 'candidate'), [])
  const changed = structuredClone(row)
  changed.candidate!.artifacts = { 'stations.csv': ordered }
  assert.deepEqual(independentRequirements(changed, space.conditions, 'candidate'), [])
  const draft = structuredClone(row)
  delete draft.candidate
  delete draft.candidateVerdict
  assert.deepEqual(independentRequirements(draft, space.conditions, 'candidate'), [])
  assert.deepEqual(independentRequirements(draft, space.conditions, 'preflight'), [title])
  assert.equal(independentCases([{ ...row, kind: 'development' }, row]).has(row), false)
  assert.deepEqual(independentRequirements({ ...row, source: 'history' }, space.conditions), [])
  assert.deepEqual(independentRequirements({ ...row, error: 'unconfirmed' }, space.conditions), [])
  row.review!.origins![0].delivery = '@file:not-delivered.csv'
  assert.deepEqual(independentRequirements(row, space.conditions), [])
})

test('the inventory cannot see a content swap and a whole-delivery rejection never isolates it', async () => {
  const { title } = fixture()
  const { check, review } = await compare(title, 'isolated')
  const row: Comparison = { kind: 'validation', source: 'user', check, review }
  const [good, bad] = review!.controls!
  good.expected = { Q1: 'pass', '@delivery': 'pass' }
  bad.expected = { Q1: 'fail', '@delivery': 'pass' }
  const origin = review!.origins![0]
  const status = async (criterion: string) => {
    const link = origin.contrasts![0]
    link.criterion = criterion
    delete row.grading
    assert.equal((await prepareGrading(row, context)).status, 'validated')
    return contrastStatus(row, origin, link)
  }
  assert.equal(await status('@delivery'), 'indistinguishable')
  assert.equal(await status('Q1'), 'joint')
  assert.equal(await status(target), 'unverified')
})
