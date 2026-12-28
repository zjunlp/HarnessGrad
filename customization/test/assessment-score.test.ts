import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Comparison, TaskReport, Verdict } from '../contract.ts'
import { effectiveStatus, findingStatus, pairedChecks, score } from '../src/assessment-score.ts'
import { comparablePairs } from '../src/acceptance/assessment/comparison.ts'
import { taskScope } from '../src/acceptance/assessment/fulfillment.ts'
import { evidenceResult, statusWithDisputes } from '../src/field/disputes.ts'
import type { FieldDispute } from '../src/field/types.ts'
import { evaluateAnswers, prepareGrading } from '../src/evaluation/engine.ts'
import { bindScoring } from '../src/evaluation/plan.ts'
import { reviewFileProbe } from '../src/file-probes.ts'
import { reviewedCheck } from '../src/protocol.ts'
import { digest, taskInput } from '../src/execution.ts'
import { compareEfficiency } from '../src/decision-efficiency.ts'
import { comparisonOutcome, metricPairs } from '../src/contrast-contract.ts'
import { independentRequirements } from '../src/evidence-overlap.ts'
import { originalSummary, resultSummary } from '../src/decision.ts'
import type { Criterion, Finding } from '../src/evaluation/types.ts'

const metric = { name: 'distance', unit: 'm', direction: 'lower' } as const
const methods: Criterion[] = [
  { id: 'route', kind: 'text', requirement: 'address', expected: 'North' },
  { id: 'offset', kind: 'python', requirement: 'address', script: 'measure', metric },
  { id: 'lookedUp', kind: 'python', requirement: 'process', script: 'lookup', trace: true },
]

async function filePair(service: boolean, mixed = false) {
  const outputs = { 'one.json': '[1]', 'two.json': '[2]' }
  const get = { method: 'GET', path: '/inventory' } as const
  const answer = (artifacts: typeof outputs) => ({
    output: '', artifacts, durationMs: 1, skillRead: false,
    ...(service && { service: { calls: [{ ...get, status: 200 }] } }),
  })
  const row: Comparison = {
    kind: 'development', source: 'user', check: {
      prompt: 'read and export', label: 'export', purpose: 'inventory', match: 'exact', expected: '',
      fileTask: {
        inputs: {}, outputs,
        ...(service && { service: { routes: [{ ...get, response: 'data', expect: 'required' }] } }),
      },
    },
    original: answer({ 'one.json': '[]', 'two.json': '[3]' }), candidate: answer(outputs),
    executionIds: { original: 'before', candidate: 'after' },
  }
  const sides = ['original', 'candidate'] as const
  const ctx = {
    model: { model: 'fixture', apiKey: 'offline', baseUrl: 'https://example.invalid' },
    signal: new AbortController().signal,
    receipts: sides.map(side => ({
      side, id: row.executionIds![side]!, status: 'completed' as const, scope: row.kind, revision: 1,
      task: 'exports', at: 0, version: side, input: taskInput(row.check), environment: 'fixture', components: 'fixtures',
      answerDigest: digest(row[side]),
      receipt: { complete: true, cleanupPending: false, version: side, sessionId: side, operationId: side,
        attemptId: side, requestDigest: 'a', evidenceDigest: 'b' },
    })),
  }
  if (mixed) {
    row.check.match = 'rubric'
    row.check.scoring = { criteria: [
      { id: 'second', kind: 'json', path: 'two.json', expected: '[2]', requirement: 'second export' },
    ] }
    row.review = await reviewFileProbe({
      ...ctx, check: row.check, goal: 'read and export', previous: [], userProvided: true,
      requirements: ['files', 'read', 'first', 'second'], fixedRequirements: [1, 2, 3],
    }, async () => ({
      issues: [], criterionBindings: [{ id: 'second', requirement: 4 }],
      origins: ['@delivery', '@service', '@file:one.json', undefined].map((delivery, i) => ({
        requirement: i + 1, delivery, method: 'original', records: [{ source: 'prompt', lines: [1] }],
      })),
    }))
    row.check = reviewedCheck(row.check, row.review, true)
  }
  const plan = await prepareGrading(row, ctx)
  assert.equal(plan.status, 'validated', plan.reason)
  const [original, candidate] = await evaluateAnswers(row, [...sides], ctx)
  row.originalVerdict = original
  row.candidateVerdict = candidate
  return row
}

test('a reviewed host check and explicit criteria can measure different requirements on one answer', async () => {
  const row = await filePair(true, true)
  assert.deepEqual(row.review!.covers!.map(title => effectiveStatus(row, 'original', title)),
    ['pass', 'pass', 'fail', 'fail'])
  assert.deepEqual(row.review!.covers!.map(title => effectiveStatus(row, 'candidate', title)),
    ['pass', 'pass', 'pass', 'pass'])
  row.candidateVerdict!.binding!.integrity = 'unverified'
  assert.equal(effectiveStatus(row, 'candidate', 'read'), 'uncertain')
  row.review!.origins![2].delivery = '@file:two.json'
  assert.throws(() => bindScoring(row.check, row.review), /@file:two\.json/)
})

test('a delivery failure cannot repair the manifest or service, or count single-version cases as unknown changes', async () => {
  for (const service of [true, false]) {
    const row = await filePair(service)
    const checks = pairedChecks(row)
    assert.deepEqual(checks.map(c => [c.id, c.before, c.after, c.change]), [
      ['@file:one.json', 'fail', 'pass', 'fixed'],
      ['@file:two.json', 'fail', 'pass', 'fixed'],
      ['@delivery', 'pass', 'pass', 'unchanged'],
      ...(service ? [['@service', 'pass', 'pass', 'unchanged']] : []),
    ])
    for (const c of checks) assert.equal(effectiveStatus(row, 'original', c.label), c.before)
    const validation: Comparison = {
      ...row, kind: 'validation', check: { ...row.check, prompt: 'new export' },
      candidateOnly: true, original: undefined, originalVerdict: undefined,
      review: { status: 'accept', covers: ['ordering', 'stock'], reason: 'reviewed' },
    }
    const cases = [row, validation]
    assert.deepEqual(pairedChecks(validation), [])
    assert.deepEqual([...comparablePairs(taskScope(cases))], [row])
    const { assessment } = resultSummary(cases)
    assert.deepEqual(assessment.checks, { fixed: 2, regressed: 0, unchanged: service ? 2 : 1, unknown: 0 })
    assert.equal(assessment.requirements, undefined)
    assert.equal(assessment.publicPairs, 1)
    assert.equal(assessment.paired, 1)
    assert.equal(assessment.unpaired, 1)
    assert.deepEqual(assessment.gapDetails?.selected, [])
    assert.ok(assessment.gapDetails?.baseline.length)
    assert.doesNotMatch(JSON.stringify(assessment), /one\.json|two\.json|ordering|stock/)

    // A case-level coverage declaration cannot bind a content requirement.
    row.review = validation.review
    assert.equal(effectiveStatus(row, 'original', 'ordering'), 'uncertain')
    assert.equal(effectiveStatus(row, 'candidate', 'ordering'), 'uncertain')
    assert.equal(effectiveStatus(row, 'candidate', 'never reviewed'), 'uncertain')
    assert.deepEqual(resultSummary([row]).assessment.requirements,
      { fixed: 0, regressed: 0, unchanged: 0, unknown: 2 })
  }
})

test('missing, disputed or incomparable measurements never grant a check-level improvement', async () => {
  const files = await filePair(false)
  files.candidateVerdict!.findings!.pop()
  assert.equal(effectiveStatus(files, 'candidate'), 'uncertain')
  assert.deepEqual(pairedChecks(files), [])
  const row = await filePair(true)
  const removed = row.candidateVerdict!.findings!.pop()!
  assert.equal(effectiveStatus(row, 'candidate', removed.requirement), 'uncertain')
  assert.deepEqual(pairedChecks(row), [])
  row.candidateVerdict!.findings!.push(removed)
  row.originalVerdict!.findings!.at(-1)!.status = 'fail'
  assert.equal(comparisonOutcome(row), 'conflict')
  assert.deepEqual(pairedChecks(row), [])
  const invalid = sample()
  invalid.candidateVerdict!.version = 'later'
  assert.deepEqual(pairedChecks(invalid), [])
  const unknownVersion = sample()
  delete unknownVersion.candidateVerdict!.version
  assert.equal(comparisonOutcome(unknownVersion), 'unresolved')
})

test('a text case association needs a corresponding criterion or a reviewed literal binding', () => {
  const row: Comparison = {
    kind: 'validation', source: 'user',
    check: { label: 'code', prompt: 'encode', purpose: 'copy', match: 'exact', expected: '007' },
    review: { status: 'accept', reason: 'approved', covers: ['format'] },
    candidateVerdict: { status: 'pass', reason: 'literal match' },
  }
  assert.equal(effectiveStatus(row, 'candidate', 'format'), 'uncertain')
  row.check.requirements = ['format']
  assert.equal(effectiveStatus(row, 'candidate', 'format'), 'uncertain')
  row.check.inputSource = 'user'
  assert.equal(effectiveStatus(row, 'candidate', 'format'), 'pass')
  row.check.inputSource = 'agent'
  row.review!.literalBasis = 'Use this exact code.'
  assert.equal(effectiveStatus(row, 'candidate', 'format'), 'pass')
  row.check.requirements.push('order')
  assert.equal(effectiveStatus(row, 'candidate', 'format'), 'uncertain')
})

test('aggregate receipts cannot establish individual conditions, even when a case names them', async () => {
  const row = await filePair(false)
  row.review = { status: 'accept', reason: 'approved', covers: ['format', 'order'] }
  delete row.originalVerdict!.findings
  delete row.candidateVerdict!.findings
  assert.equal(effectiveStatus(row, 'original'), 'fail')
  assert.equal(effectiveStatus(row, 'original', 'format'), 'uncertain')
  assert.equal(effectiveStatus(row, 'candidate', 'format'), 'uncertain')
  assert.equal(effectiveStatus(row, 'candidate', 'unreviewed'), 'uncertain')
  assert.deepEqual(pairedChecks(row), [])
})

function sample(): Comparison {
  const verdict = (status: 'pass' | 'fail', value: number): Verdict => ({
    status,
    version: 'v1',
    reason: 'private',
    findings: [
      { id: 'route', requirement: 'address', status: 'pass', reason: 'private' },
      { id: 'offset', requirement: 'address', status, reason: 'private', metric: { ...metric, value } },
      { id: 'lookedUp', requirement: 'process', status: 'pass', reason: 'private' },
    ],
  })
  return {
    kind: 'validation',
    source: 'user',
    check: {
      label: 'location',
      prompt: 'input',
      purpose: 'private',
      expected: 'private',
      match: 'rubric',
      scoring: { criteria: structuredClone(methods) },
    },
    grading: {
      version: 'v1',
      explicit: true,
      methods: structuredClone(methods),
      status: 'validated',
      checks: [],
    },
    review: { status: 'accept', reason: 'checked', covers: ['address', 'process'] },
    original: { output: 'old', durationMs: 2, skillRead: false },
    candidate: { output: 'new', durationMs: 1, skillRead: true },
    originalVerdict: verdict('fail', 12),
    candidateVerdict: verdict('pass', 9),
  }
}

test('a conflict remains unresolved on each side, without disclosing the input or the rule', () => {
  const row = sample()
  row.candidate!.output = row.original!.output
  assert.equal(comparisonOutcome(row), 'conflict')
  assert.equal(effectiveStatus(row, 'candidate', 'address'), 'uncertain')
  assert.equal(effectiveStatus(row, 'candidate', 'process'), 'pass')
  assert.deepEqual(metricPairs(row), [])
  const trial = { ...row, kind: 'development' as const, caseId: 'main', materialGroupId: 'development-inputs' }
  const plans = { trialId: trial.caseId, trial: trial.check.prompt }
  for (const summarize of [originalSummary, resultSummary]) {
    const result = summarize === resultSummary
      ? resultSummary([trial], undefined, undefined, plans)
      : originalSummary([trial], undefined, plans)
    assert.equal(result.passed, 0)
    assert.match(result.limitations.join(''), /冲突|争议/)
    assert.doesNotMatch(JSON.stringify(result), /private|address|input|offset/)
  }
  // Two failures with different errors are also inconsistent.
  row.candidateVerdict!.findings![0].status = 'fail'
  row.candidateVerdict!.status = 'fail'
  assert.equal(comparisonOutcome(row), 'conflict')
  row.candidateVerdict = structuredClone(row.originalVerdict)
  row.candidateVerdict!.findings![1].metric!.value++
  assert.equal(comparisonOutcome(row), 'conflict')
})

test('execution-dependent checks see only the declared kind and status, including in Console snapshots', () => {
  const row = sample()
  row.original!.output = row.candidate!.output
  row.originalVerdict = structuredClone(row.candidateVerdict)
  row.originalVerdict!.status = row.originalVerdict!.findings![2].status = 'fail'
  row.original!.executions = [{ component: 'A', kind: 'python', entry: 'X', status: 'failed' }]
  row.candidate!.executions = [{ component: 'B', kind: 'python', entry: 'Y', status: 'succeeded' }]
  for (const view of [row, { ...row, check: { ...row.check, scoring: undefined } }]) {
    assert.equal(comparisonOutcome(view), 'gain')
    assert.equal(resultSummary([view]).assessment.gains > 0, true)
    assert.equal(metricPairs(view)[0].delta, 0)
    view.candidate!.executions![0].status = 'failed'
    assert.equal(comparisonOutcome(view), 'conflict')
    assert.equal(effectiveStatus(view, 'candidate', 'address'), 'pass')
    assert.equal(metricPairs(view).length, 1)
    view.candidate!.executions![0].status = 'succeeded'
  }
  // The same trace difference cannot explain a conflicting text verdict.
  row.candidateVerdict!.findings![0].status = 'fail'
  assert.equal(comparisonOutcome(row), 'conflict')
})

test('only the file inspected by the criterion can explain a different outcome', () => {
  const row = sample()
  row.check.fileTask = { inputs: {}, outputs: { 'primary.txt': 'North', 'log.txt': 'OK' } }
  row.check.scoring!.criteria[0].path = row.grading!.methods[0].path = 'primary.txt'
  row.original!.artifacts = { 'primary.txt': 'North', 'log.txt': 'before' }
  row.candidate!.artifacts = { 'primary.txt': 'North', 'log.txt': 'after' }
  row.originalVerdict!.findings![0].status = 'fail'
  assert.equal(comparisonOutcome(row), 'conflict')
  row.original!.artifacts['primary.txt'] = 'South'
  assert.equal(comparisonOutcome(row), 'gain')
})

test('multiple named tests jointly verify a requirement and a missing or duplicated test cannot pass', () => {
  const row = sample()
  assert.equal(findingStatus(row.originalVerdict, 'address'), 'fail')
  assert.equal(effectiveStatus(row, 'candidate', 'address'), 'pass')
  assert.equal(resultSummary([row]).assessment.gains > 0, true)
  const parts = row.candidateVerdict!.findings!
  const deleted = parts.shift()!
  assert.equal(effectiveStatus(row, 'candidate', 'address'), 'uncertain')
  parts.push(deleted, deleted)
  assert.equal(effectiveStatus(row, 'candidate', 'address'), 'uncertain')
  parts.pop()
  assert.equal(score(row, row.candidateVerdict), 'pass')
  const omit = (f: Finding) => Object.assign(f, { outcome: 'not_applicable', status: 'uncertain' })
  omit(parts[0])
  assert.equal(comparisonOutcome(row), 'unresolved')
  omit(row.originalVerdict!.findings![1])
  assert.equal(comparisonOutcome(row), 'bothPass')
  assert.deepEqual(metricPairs(row), [])
  omit(parts[2])
  omit(row.originalVerdict!.findings![0])
  assert.equal(effectiveStatus(row, 'candidate', 'address'), undefined)
  assert.deepEqual(independentRequirements(row), ['process'])
})

test('failed controls and changed versions cannot authorize a decision or measurements', () => {
  const row = sample()
  for (const altered of [
    { ...row, grading: undefined },
    { ...row, grading: { ...row.grading!, status: 'error' } },
    { ...row, grading: { ...row.grading!, status: 'invalid' } },
    { ...row, grading: { ...row.grading!, version: 'different' } },
  ] satisfies Comparison[]) {
    assert.equal(resultSummary([altered]).assessment.gains > 0, false)
    assert.equal(comparisonOutcome(altered), 'unresolved')
    assert.deepEqual(metricPairs(altered), [])
  }
})

test('an implicit grader can still produce an overall verdict, including older exact matches', () => {
  const row = sample()
  delete row.check.scoring
  delete row.grading!.explicit
  delete row.originalVerdict!.findings
  delete row.candidateVerdict!.findings
  assert.equal(comparisonOutcome(row), 'gain')
  row.candidate!.output = row.original!.output
  assert.equal(comparisonOutcome(row), 'conflict')
  assert.equal(resultSummary([row]).assessment.gains > 0, false)
})

test('a changed grade for a repeated answer cannot be masked by a passing second candidate', () => {
  const a = sample(),
    b = sample()
  b.originalVerdict = structuredClone(a.candidateVerdict)
  b.candidate!.output = 'different'
  const summary = resultSummary([a, b])
  assert.equal(summary.passed, 0)
  assert.match(summary.conclusion, /冲突/)
  b.grading!.version = b.originalVerdict!.version = b.candidateVerdict!.version = 'new'
  assert.equal(resultSummary([a, b]).assessment.gains > 0, true)
})

test('a file manifest is graded independently of response text and the checks on delivered contents', () => {
  const row = sample()
  row.check.fileTask = { inputs: {}, outputs: { 'a.txt': 'A' } }
  row.original!.artifacts = row.candidate!.artifacts = { 'a.txt': 'A' }
  row.originalVerdict = structuredClone(row.candidateVerdict)
  row.originalVerdict!.status = 'fail'
  const item = { id: '@delivery', requirement: '交付文件清单', kind: 'files' } as const
  row.grading!.methods.push(item)
  row.originalVerdict!.findings!.push({ ...item, status: 'fail', reason: 'extra file' })
  row.candidateVerdict!.findings!.push({ ...item, status: 'pass', reason: 'complete' })
  assert.equal(comparisonOutcome(row), 'conflict')
  row.original!.extraArtifactCount = 1
  assert.equal(comparisonOutcome(row), 'gain')
  row.candidate!.extraArtifactCount = 1
  row.candidateVerdict!.findings!.at(-1)!.status = 'fail'
  assert.equal(effectiveStatus(row, 'candidate'), 'fail')
  assert.equal(resultSummary([row]).assessment.gains > 0, false)
})

function simulatorCase() {
  const row = sample()
  row.check.fileTask = { inputs: {}, outputs: {}, environment: 'lab' }
  const report = (status: 'pass' | 'fail'): TaskReport => ({
    id: 'lab', digest: 'launch-identity',
    components: [
      { id: 'robot', type: 'simulation', status, reason: 'private', calls: [],
        details: { resetDigest: 'start', actionDigest: status } },
      { id: 'other', type: 'custom', status, reason: 'private', calls: [],
        details: { resetDigest: 'other-initial-state' } },
      { id: 'repo', type: 'repository', status: 'pass', reason: 'private', calls: [] },
    ],
  })
  row.original!.environment = report('fail')
  row.candidate!.environment = report('pass')
  return row
}

test('paired reports require the same environment identity and all observed resets, allowing different actions', () => {
  const aligned = simulatorCase()
  assert.equal(comparisonOutcome(aligned), 'gain')
  assert.equal(metricPairs(aligned)[0]?.delta, -3)
  assert.equal(resultSummary([aligned]).assessment.gains, 1)
  for (const change of [
    (r: TaskReport) => { r.id = 'other' },
    (r: TaskReport) => { r.digest = 'changed' },
    (r: TaskReport) => { r.components[0].id = 'robot2' },
    (r: TaskReport) => { r.components[1].type = 'replacement' },
    (r: TaskReport) => { r.components[0].details!.resetDigest = 'new-physics' },
    (r: TaskReport) => { r.components[1].details!.resetDigest = 'new-physics' },
    (r: TaskReport) => { delete r.components[1].details },
    (r: TaskReport) => { r.components.pop() },
  ]) {
    const row = simulatorCase()
    change(row.candidate!.environment!)
    // Repeated delivery text under different initial conditions is not a
    // grading dispute. Each answer retains its own findings and status.
    row.candidate!.output = row.original!.output
    assert.equal(effectiveStatus(row, 'original'), 'fail')
    assert.equal(effectiveStatus(row, 'candidate'), 'pass')
    assert.equal(comparisonOutcome(row), 'unresolved')
    assert.deepEqual(metricPairs(row), [])
    const summary = resultSummary([row])
    assert.equal(summary.passed, 1)
    assert.equal(summary.assessment.comparison, 'inconclusive')
    assert.equal(summary.assessment.gains, 0)
    assert.equal(summary.assessment.losses, 0)
    assert.equal(summary.assessment.requirements?.fixed, 0)
    assert.equal(summary.assessment.requirements?.unknown, 2)
    assert.match(summary.limitations.join(''), /起始条件/)
    assert.doesNotMatch(JSON.stringify(summary), /launch-identity|new-physics|other-initial-state/)
    assert.equal(compareEfficiency([row], new Set([row]))[0].pairs, 0)
  }
})

test('missing simulation resets or reports cannot establish a pair, even for implicit grading', () => {
  const row = simulatorCase()
  delete row.grading
  delete row.check.scoring
  row.originalVerdict = { status: 'fail', reason: 'private' }
  row.candidateVerdict = { status: 'pass', reason: 'private' }
  assert.equal(comparisonOutcome(row), 'gain')
  for (const a of [row.original!, row.candidate!]) delete a.environment!.components[0].details
  assert.equal(comparisonOutcome(row), 'unresolved')
  delete row.original!.environment
  assert.equal(comparisonOutcome(row), 'unresolved')
  delete row.candidate!.environment
  assert.equal(comparisonOutcome(row), 'unresolved')
})

test('a matching replay contradicts only the affected measurement, including when a peer provided it', () => {
  const first = sample()
  const repeat = structuredClone(first)
  first.executionIds = { candidate: 'first', original: 'peer' }
  repeat.executionIds = { original: 'peer-repeat' }
  delete repeat.candidate
  delete repeat.candidateVerdict
  repeat.original = structuredClone(first.candidate)
  first.repetitions = [repeat]
  const run = { comparisons: [first] }
  const target = { comparison: 1, side: 'candidate' as const, executionId: 'first' }
  assert.equal(evidenceResult(run, target), 'uncertain')
  assert.equal(evidenceResult(run, { ...target, criterion: 'offset' }), undefined)
  assert.equal(evidenceResult(run, { ...target, criterion: 'route' }), 'pass')
  assert.equal(evidenceResult(run, { comparison: 1, side: 'original' }), 'fail')
  assert.equal(evidenceResult(run, { comparison: 1, side: 'original', repeat: 1 }), 'uncertain')
  repeat.original!.output = 'different'
  assert.equal(evidenceResult(run, target), 'pass')
  assert.equal(evidenceResult(run, { ...target, executionId: 'peer' }), undefined)
})

test('whole objections leave a single named criterion intact and local objections leave another failure intact', () => {
  const first = sample()
  first.executionIds = { candidate: 'first', original: 'peer' }
  const target = { comparison: 1, side: 'candidate' as const, executionId: 'first' }
  const dispute: FieldDispute = { cite: 'E1C', execution: 'first', link: { ...target, observation: 'grade' },
    reason: 'Review the whole answer' }
  first.grading!.methods = first.grading!.methods.slice(1, 2)
  first.candidateVerdict!.findings = first.candidateVerdict!.findings!.slice(1, 2)
  const run = { comparisons: [first] }
  assert.equal(evidenceResult(run, target, [dispute]), 'uncertain')
  assert.equal(evidenceResult(run, { ...target, criterion: 'offset' }, [dispute]), 'pass')
  assert.equal(statusWithDisputes([dispute])(first, 'candidate', 'address'), 'pass')
  const other = sample()
  other.executionIds = { original: 'first' }
  const objection = { ...dispute, criterion: 'route', link: { ...dispute.link, side: 'original' as const } }
  const read = statusWithDisputes([objection])
  assert.equal(read(other, 'original'), 'fail')
  assert.equal(read(other, 'original', 'address'), 'fail')
})
