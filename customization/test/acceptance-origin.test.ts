import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Check, Comparison, Run } from '../contract.ts'
import { acceptanceCoverage, addConditions, assessConditions, proofIndex, recordResults, workspace } from '../src/acceptance-evidence.ts'
import { conditionTitle } from '../src/acceptance-contract.ts'
import { resultSummary } from '../src/decision.ts'
import { contrastGaps, contrastStatus, independentCases, independentRequirements } from '../src/evidence-overlap.ts'
import { registerRisks, riskState, validateRiskControl } from '../src/acceptance-risks.ts'
import { createPlan, planGaps } from '../src/case-plan.ts'
import { prepareGrading, evaluateAnswers, diagnosticControls } from '../src/evaluation/engine.ts'
import { CheckIssue } from '../src/trials.ts'
import { reviewFileProbe } from '../src/file-probes.ts'
import { SubmissionIssue } from '../src/planner.ts'

const goal = '按站号排序'
const context = {
  model: { apiKey: 'synthetic', baseUrl: '', model: 'offline' },
  signal: new AbortController().signal,
}
const accepted = {
  evidence: 'accept', information: 'accept', independence: 'accept', answer: 'accept', format: 'accept',
}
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

test('reordering and mixing old revision records with new stations cannot refresh the revision check', async () => {
  const previous = [check('station,rev\nA,1\nA,2\n')]
  const current = check('station,rev\nA,2\nB,1\nA,1\nC,1\n')
  const requirements = ['latest revision', 'new station', 'transformed', 'unknown']
  const origins = [
    { requirement: 1, method: 'original', records: [{ source, lines: [2, 4] }] },
    { requirement: 2, method: 'original', records: [{ source, lines: [3, 5] }] },
    { requirement: 3, method: 'derived', records: [{ source, lines: [3] }] },
  ]
  const review = (entries: unknown) =>
    reviewFileProbe({ ...context, goal, previous, requirements, check: current }, async ({ tool }) => {
      assert.ok((tool.parameters.required as string[]).includes('origins'))
      return {
        ...accepted, covers: [1, 2, 3, 4], independentCoverage: [1, 2, 3, 4],
        novelCoverage: [], origins: entries,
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

function fixture() {
  const run: Run = {
    id: 'offline', title: 'offline', createdAt: 0, updatedAt: 0, mode: 'offline',
    stage: 'validating', planner: 'fixture', actor: 'fixture', harnessVersion: 'fixture',
    activities: [], selectedAttempt: 1, goal, policy: 'independent', comparisons: [],
  }
  const space = workspace(run, false)
  const [condition] = addConditions(run, space, [
    { kind: 'behavior', requirement: goal, description: '事件表', method: '按文件核对' },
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
      ...accepted, covers: [1], independentCoverage: [1], novelCoverage: [],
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

test('independence survives joint controls, but an isolated risk needs an isolated rejection on its target', async () => {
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
    assert.equal(summary([row]).decision, variant === 'isolated' ? 'adopt' : 'no_selection')
    assert.equal(riskState([row], 'candidate', space)[0].open, variant !== 'isolated')
    if (variant === 'same' || variant === 'isolated') run.comparisons!.push(row)
  }
  const [weak, strong] = run.comparisons!
  const generic = structuredClone(strong)
  delete generic.review!.origins![0].contrast
  const incomplete = summary([weak, generic])
  assert.equal(incomplete.decision, 'no_selection')
  assert.match(incomplete.conclusion, /错误假设/)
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
  assert.equal(resultSummary(run.comparisons!, 'independent', coverage, undefined, run).decision, 'adopt')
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
    ...accepted, covers: [1], independentCoverage: [1], novelCoverage: [],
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
  strong.usedInReview = [1]
  assert.equal(gap(), true)
})

test('supplemental controls isolate a joint rejection on its locked grader without changing either grade', async () => {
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
  assert.equal(state().status, 'verified')
  assert.equal(state().open, false)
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
  }
  const same = await compare(title, 'same', 'H1')
  space.resources.diagnostics = [{ ...extra, version: same.grading!.version }]
  assert.equal(riskState([same], 'candidate', space)[0].status, 'indistinguishable')
})

test('fixed conventions use the reviewed output of a fresh case and cannot reclassify a reused scenario', async () => {
  const { title, space } = fixture()
  const row = await compare(title, 'isolated')
  const review = await reviewFileProbe({
    ...context, goal, check: row.check, previous: [check(ordered)], requirements: [title], fixedRequirements: [1],
  }, async () => ({
    ...accepted, covers: [1], independentCoverage: [], novelCoverage: [],
    origins: [{ requirement: 1, method: 'original', records: [{ source: 'prompt', lines: [1] }], delivery: target }],
  }))
  row.review = review
  assert.equal(review.origins![0].method, 'reused')
  assert.deepEqual(independentRequirements(row, space.conditions), [])
  space.conditions[0].verification = 'fixed'
  assert.deepEqual(independentRequirements(row, space.conditions), [title])
  assert.deepEqual(independentRequirements(row, space.conditions, 'original'), [])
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
  assert.deepEqual(independentRequirements({ ...row, usedInReview: [1] }, space.conditions), [])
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
