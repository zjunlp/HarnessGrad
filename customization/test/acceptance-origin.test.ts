import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Check, Comparison, Run } from '../contract.ts'
import { acceptanceCoverage, addConditions, assessConditions, proofIndex, recordResults, workspace } from '../src/acceptance-evidence.ts'
import { conditionTitle } from '../src/acceptance-contract.ts'
import { selectionBasis } from '../src/acceptance/requirements/objectives.ts'
import { effectiveStatus } from '../src/assessment-score.ts'
import { resultSummary } from '../src/decision.ts'
import { designTool } from '../src/designer.ts'
import { contrastGaps, contrastStatus, independentCases, independentRequirements } from '../src/evidence-overlap.ts'
import { registerRisks, riskState, validateRiskControl } from '../src/acceptance-risks.ts'
import { createPlan, planGaps } from '../src/case-plan.ts'
import { prepareGrading, evaluateAnswers, diagnosticControls } from '../src/evaluation/engine.ts'
import { Records } from '../src/records.ts'
import { reviewTask } from '../src/task-review.ts'
import { CheckIssue, trials } from '../src/trials.ts'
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
      assert.ok((tool.parameters.required as string[]).includes('origins'))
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
const planned = {
  conditionId: 'C1', hypothesis: 'order by input', purpose: 'required', scope: 'isolated', criterion: target,
} as const
async function compare(title: string, variant: 'same' | 'joint' | 'other' | 'isolated', riskId?: string) {
  const task = check(variant === 'same' ? ordered : swapped)
  const wrong = {
    'events.csv': variant === 'other' ? ordered : swapped,
    'stations.csv': ['joint', 'other'].includes(variant) ? swapped : ordered,
  }
  const review = await reviewFileProbe(
    {
      ...context, check: task, goal, requirements: [title], previous: [],
      ...(riskId && { risks: [{ ...planned, id: 'H1', requirement: 1 }] }),
    },
    async () => ({
      ...accepted,
      origins: [{
        requirement: 1, method: 'original', records: [{ source, lines: [2, 3] }],
        contrast: {
          riskId, hypothesis: variant === 'isolated' ? 'use first occurrence' : 'keep input sequence',
          derivation: variant === 'same' ? 'A before B either way' : 'B before A if unsorted',
          criterion: target, positive: 1, negative: variant === 'same' ? 1 : 2,
        },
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

test('a reviewer-planned control can remain open without vetoing an independently measured requirement', async () => {
  const { run, space, title } = fixture()
  space.risks = registerRisks(space, [planned])
  const summary = (rows: Comparison[]) => resultSummary(rows, 'independent', undefined, undefined, {
    ...run, acceptance: {
      ...space, status: 'completed', conditions: space.conditions.map(c => ({ ...c, status: 'passed' })),
    },
  })
  for (const variant of ['same', 'joint', 'other', 'isolated'] as const) {
    const row = await compare(title, variant, 'H1')
    const status = contrastStatus(row, row.review!.origins![0])
    assert.equal(status, variant === 'joint' ? 'joint' : variant === 'isolated' ? 'verified' : 'indistinguishable')
    assert.deepEqual(independentRequirements(row), [title])
    assert.equal(summary([row]).assessment.fulfillment, 'met')
    assert.equal(summary([row]).eligible.includes('adopt'), true)
    assert.equal(summary([row]).assessment.recommendation, 'pending')
    assert.equal(riskState([row], 'candidate', space)[0].open, variant !== 'isolated')
    assert.equal(riskState([row], 'candidate', space)[0].hypothesisStatus, 'unassessed')
    if (variant === 'same' || variant === 'isolated') run.comparisons!.push(row)
  }
  const [weak, strong] = run.comparisons!
  const generic = structuredClone(strong)
  delete generic.review!.origins![0].contrast
  const incomplete = summary([weak, generic])
  assert.equal(incomplete.decision, 'no_selection')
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
  assert.equal(resultSummary(run.comparisons!, 'independent', coverage, undefined, run).eligible.includes('adopt'), true)
})

test('risk IDs are assigned at lock and checked against both the condition and criterion', async () => {
  const { space, title } = fixture()
  const second = { ...planned, purpose: 'exploratory', hypothesis: 'sort in descending order' }
  const risks = registerRisks(space, [planned, second])
  assert.deepEqual(risks.map((r) => r.id), ['H1', 'H2'])
  assert.equal(space.risks, undefined)
  space.risks = risks
  assert.deepEqual(registerRisks(space, [planned, second]), risks)
  for (const bad of [
    [], [{ ...planned, scope: 'joint' }], [{ ...planned, conditionId: 'C2' }],
    [{ ...planned, purpose: 'optional' }], [{ ...planned, status: 'verified' }],
  ]) assert.throws(() => registerRisks(space, bad), CheckIssue)
  await assert.rejects(compare(title, 'isolated', 'H99'), SubmissionIssue)
  const row = await compare(title, 'isolated', 'H1')
  assert.doesNotThrow(() => validateRiskControl(space, row, 'H1', target))
  assert.throws(() => validateRiskControl(space, row, 'H1', '@file:stations.csv'), CheckIssue)
  assert.throws(() => validateRiskControl(space, row, 'H99', target), CheckIssue)
  const review = (id: string, criterion: string, requirement: number) => reviewFileProbe({
    ...context, goal, check: row.check, previous: [], requirements: [title, 'other'],
    risks: risks.map((risk, i) => ({ ...risk, requirement: i ? requirement : 1 })),
  }, async () => ({
    ...accepted,
    controls: structuredClone(row.review!.controls!),
    origins: [{
      requirement: 1, method: 'original', records: [{ source, lines: [2, 3] }],
      contrast: row.review!.origins![0].contrast,
      additionalContrasts: [{ ...row.review!.origins![0].contrast, riskId: id, criterion }],
    }],
  }))
  assert.equal((await review('H1', target, 1)).origins![0].additionalContrasts, undefined)
  await assert.rejects(review('H2', target, 2), SubmissionIssue)
  await assert.rejects(review('H2', '@file:stations.csv', 1), SubmissionIssue)
  const valid = await review('H2', target, 1)
  assert.equal(valid.origins![0].additionalContrasts![0].riskId, 'H2')
})

test('required and exploratory scopes use measured controls, independent of their wording', async () => {
  const { title, space } = fixture()
  const row = await compare(title, 'joint', 'H1')
  const joint = { ...space, risks: registerRisks(space, [{ ...planned, scope: 'joint' }]) }
  const isolated = { ...space, risks: registerRisks(space, [planned]) }
  const exploratory = { ...space, risks: registerRisks(space, [{ ...planned, purpose: 'exploratory' }]) }
  const plan = createPlan({
    rationale: 'exercise station ordering', items: [{
      capability: 'ordering', purpose: 'distinguish unsorted stations', evidence: 'compare IDs',
      method: 'paired', category: 'targeted', count: 1, conditionIds: ['C1'],
    }],
  }, space.conditions)
  row.planId = 'V1'
  row.planSample = 1
  const measured = (sample: Comparison) => planGaps(plan, [sample], 1, isolated).progress.measured
  assert.equal(measured(row), 1)
  assert.equal(contrastGaps([row], 'candidate', joint).size, 0)
  assert.equal(contrastGaps([row], 'candidate', exploratory).size, 0)
  assert.deepEqual([...contrastGaps([row], 'candidate', isolated)], [title])
  assert.equal(riskState([row], 'candidate', joint)[0].status, 'joint')
  assert.equal(riskState([row], 'candidate', exploratory)[0].status, 'joint')
  const stale = structuredClone(row)
  stale.review!.controls![1].artifacts!['stations.csv'] = ordered
  assert.equal(riskState([stale], 'candidate', joint)[0].status, 'unverified')
  const partial = structuredClone(row)
  partial.grading!.checks.pop()
  assert.equal(riskState([partial], 'candidate', joint)[0].status, 'unverified')
  assert.deepEqual([...contrastGaps([partial], 'candidate', joint)], [title])
  delete partial.review!.origins![0].contrast
  assert.deepEqual([...contrastGaps([partial], 'candidate', joint)], [title])
  assert.equal(measured(partial), 1)
  assert.deepEqual([...contrastGaps([], 'candidate', joint)], [title])
  const unchecked = await compare(title, 'joint')
  assert.match(unchecked.review!.origins![0].contrast!.riskId!, /^X[a-f0-9]+$/)
  assert.equal(contrastGaps([unchecked], 'candidate', space).size, 0)
  assert.deepEqual([...contrastGaps([unchecked], 'candidate', isolated)], [title])
  const prior = structuredClone(unchecked)
  const old = prior.review!.origins![0].contrast!
  delete old.riskId
  delete old.exploratory
  assert.deepEqual([...contrastGaps([prior], 'candidate')], [title])
})

test('matching IDs cannot cancel a different grader, inapplicable finding or withdrawn measurement', async () => {
  const { title, space } = fixture()
  space.risks = registerRisks(space, [planned])
  const weak = await compare(title, 'same', 'H1')
  const strong = await compare(title, 'isolated', 'H1')
  const gap = () => contrastGaps([weak, strong], 'candidate', space).has(title)
  assert.equal(gap(), false)
  const method = strong.grading!.methods.find((m) => m.id === target)!
  const dependency = method.dependency!
  method.dependency = 'different-grading-implementation'
  assert.equal(gap(), true)
  weak.review!.origins![0].contrast!.hypothesis = strong.review!.origins![0].contrast!.hypothesis
  assert.equal(gap(), true)
  method.dependency = dependency
  assert.equal(gap(), false)
  const omitted = structuredClone(strong)
  omitted.candidateVerdict!.findings = [{
    id: target, requirement: title, outcome: 'not_applicable', status: 'uncertain', reason: 'outside scope',
  }]
  assert.equal(riskState([omitted], 'candidate', space)[0].status, 'not_applicable')
  assert.equal(contrastGaps([omitted], 'candidate', space).has(title), true)
  strong.reassessment = { outcome: 'invalid', reason: 'bad reference', affected: [title] }
  assert.equal(gap(), true)
  delete strong.reassessment
})

test('post-answer controls describe the locked grader without revising a joint pre-answer observation', async () => {
  const { title, space } = fixture()
  space.risks = registerRisks(space, [planned])
  const row = await compare(title, 'joint', 'H1')
  const saved = structuredClone(row)
  const tests = (await compare(title, 'isolated', 'H1')).review!.controls!
  const checks = await diagnosticControls(row, tests, context)
  const extra = {
    comparison: 1, version: row.grading!.version, at: 1, riskId: 'H1', criterion: target,
    positive: 1, negative: 2, derivation: 'same ordering error, station summary unchanged',
    tests, checks, status: 'validated' as const,
  }
  space.resources = {
    spaceId: space.id, runId: 'offline', projectId: 'offline', sources: [], findings: [],
    jobs: [], evidence: [], files: [], methods: [], applications: [], diagnostics: [extra],
  }
  const state = () => riskState([row], 'candidate', space)[0]
  assert.equal(state().status, 'joint')
  assert.equal(state().open, true)
  assert.equal(state().hypothesisStatus, 'unassessed')
  assert.deepEqual(state().checks.map((c) => c.status), ['joint', 'verified'])
  assert.deepEqual(structuredClone(row), saved)
  assert.equal(contrastStatus(row, row.review!.origins![0]), 'joint')
  const unrelated = structuredClone(tests)
  unrelated[1].artifacts!['events.csv'] = 'malformed'
  space.resources.diagnostics = [{
    ...extra, tests: unrelated, checks: await diagnosticControls(row, unrelated, context),
  }]
  assert.equal(state().open, true)
  for (const change of [
    { riskId: 'H2' }, { criterion: '@file:stations.csv' }, { comparison: 2 }, { negative: 3 },
    { version: 'old' }, { status: 'invalid' as const }, { checks: [] },
  ]) {
    space.resources.diagnostics = [{ ...extra, ...change }]
    assert.equal(state().open, true)
    assert.equal(state().checks.some(c => c.source === 'diagnostic' && c.status === 'verified'), false)
  }
  const same = await compare(title, 'same', 'H1')
  space.resources.diagnostics = [{ ...extra, version: same.grading!.version }]
  assert.equal(riskState([same], 'candidate', space)[0].status, 'indistinguishable')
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
    const row = await runner.checkIndependent({ purpose: goal, requirements: [title], prior: [], draft: {} })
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
    space.basis = { purpose: 'final', at: 1, conditions: ['C1'], ...selectionBasis(goal, space, { improvementIds: ['C1'] }) }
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
    const summary = resultSummary([row], 'independent', acceptanceCoverage(run, space), undefined, run)
    assert.equal(summary.assessment.independentGains, sibling ? 0 : 1)
    assert.equal(summary.assessment.requirements?.fixed, sibling ? 0 : 1)
    assert.equal(summary.eligible.includes('adopt'), !sibling)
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
  assert.deepEqual(independentRequirements(earlier, space.conditions, 'preflight'), [title])
  assert.deepEqual(independentRequirements(earlier, space.conditions, 'candidate'), [title])
  earlier.candidate!.artifacts = { 'stations.csv': ordered }
  assert.deepEqual(independentRequirements(earlier, space.conditions, 'candidate'), [])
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
  const { check, review } = await compare(title, 'isolated', 'H1')
  const row: Comparison = { kind: 'validation', source: 'user', check, review }
  const [good, bad] = review!.controls!
  good.expected = { Q1: 'pass', '@delivery': 'pass' }
  bad.expected = { Q1: 'fail', '@delivery': 'pass' }
  assert.equal((await prepareGrading(row, context)).status, 'validated')
  const origin = review!.origins![0]
  const status = (criterion: string) => contrastStatus(row, {
    ...origin, contrast: { ...origin.contrast!, criterion },
  })
  assert.equal(status('@delivery'), 'indistinguishable')
  assert.equal(status('Q1'), 'joint')
  assert.equal(status(target), 'unverified')
})
