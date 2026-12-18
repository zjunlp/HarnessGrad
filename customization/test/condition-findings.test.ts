import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Comparison, Run, Verdict } from '../contract.ts'
import { caseTool } from '../src/acceptance-cases.ts'
import { conditionTitle } from '../src/acceptance-contract.ts'
import {
  acceptanceCoverage,
  addConditions,
  assessConditions,
  proofIndex,
  recordResults,
  workspace,
} from '../src/acceptance-evidence.ts'
import { challengeTool } from '../src/challenge.ts'
import { prepareGrading, evaluateAnswers } from '../src/evaluation/engine.ts'
import { resultSummary } from '../src/decision.ts'
import { requestRevision, revisionOptions } from '../src/review-round.ts'

function fixture(fields = ['order', 'code', 'date', 'header']) {
  const run: Run = {
    id: 'run',
    title: 'synthetic',
    goal: fields.join(', '),
    createdAt: 1,
    updatedAt: 1,
    mode: 'offline',
    stage: 'validating',
    planner: 'fixture',
    actor: 'fixture',
    harnessVersion: '1',
    activities: [],
    selectedAttempt: 1,
    comparisons: [],
  }
  const space = workspace(run, false)
  const covers = addConditions(
    run,
    space,
    fields.map((requirement) => ({ requirement, kind: 'behavior', description: 'field', method: 'check' })),
  ).map(conditionTitle)
  function row(
    prompt: string,
    statuses: Verdict['status'][] = fields.map(() => 'pass'),
    independent = covers.length,
  ): Comparison {
    return {
      kind: 'validation',
      source: 'user',
      check: { prompt, label: prompt, purpose: prompt, expected: 'fields', match: 'rubric' },
      review: {
        status: 'accept',
        reason: 'reviewed',
        covers,
        independentCoverage: covers.slice(0, independent),
      },
      candidate: { output: 'result', durationMs: 1, skillRead: true },
      candidateVerdict: {
        status: statuses.includes('fail') ? 'fail' : statuses.includes('uncertain') ? 'uncertain' : 'pass',
        reason: 'graded',
        findings: statuses
          .map((status, i) => ({ requirement: covers[i], status, reason: fields[i] }))
          .reverse(),
      },
    }
  }
  return { run, space, row }
}

function opinion(id: string, status: string, proof: string) {
  return { id, status, reason: 'checked field', proofIds: [proof] }
}

test('a failed case retains independent passes and leaves uncertain and repeated fields open', async (t) => {
  const { run, space, row } = fixture()
  const mixed = row('mixed', ['pass', 'fail', 'uncertain', 'pass'], 3)
  mixed.source = 'agent'
  const tool = caseTool(
    run,
    space,
    { checkIndependent: async () => mixed, execute: async () => assert.fail('already graded') },
    t.signal,
    () => {},
    'fixture',
  )
  const result = await tool.execute({ purpose: 'mixed', conditionIds: space.conditions.map((c) => c.id) })
  const [proof] = proofIndex(run, space)
  assert.deepEqual(proof.passedFor, ['C1'])
  assert.deepEqual(proof.failedFor, ['C2'])
  assert.deepEqual(proof.unresolvedFor, ['C3'])
  assert.deepEqual((result as { remainingConditions: string[] }).remainingConditions, ['C3', 'C4'])
  const reports = ['passed', 'failed', 'unverified', 'unverified'].map((status, i) =>
    opinion(space.conditions[i].id, status, proof.id),
  )
  assert.equal(assessConditions(run, space, reports, 'complete').error, undefined)
  assert.deepEqual(
    acceptanceCoverage(run, space).map((c) => c.status),
    reports.map((c) => c.status),
  )
  for (const id of ['C1', 'C3', 'C4'])
    assert.ok(assessConditions(run, space, [opinion(id, 'failed', proof.id)], 'record').error)
})

test('locating one failure cannot clear a second counterexample after another task passes', () => {
  const { run, space, row } = fixture()
  run.comparisons = [row('first', ['fail', 'fail', 'pass', 'pass']), row('later')]
  recordResults(run, space)
  const [first, later] = proofIndex(run, space)
  const reports = [opinion('C1', 'failed', first.id), opinion('C2', 'passed', later.id)]
  assert.deepEqual(assessConditions(run, space, reports, 'record').saved, ['C1'])
  assert.equal(space.conditions[1].status, 'missing')
})

test('resubmitting an exact proposal reuses its reviewed rubric and leaves unresolved items open', async (t) => {
  const { run, space, row } = fixture()
  const reviewed = row('daily', ['pass', 'pass', 'uncertain', 'pass'])
  reviewed.source = 'agent'
  reviewed.check.requestedMatch = 'exact'
  let reviews = 0
  const tool = caseTool(
    run,
    space,
    {
      async checkIndependent() {
        reviews++
        return reviewed
      },
      execute: async () => assert.fail('already measured'),
    },
    t.signal,
    () => {},
    'fixture',
  )
  const request = {
    purpose: 'daily',
    prompt: 'daily',
    expected: 'fields',
    match: 'exact',
    conditionIds: space.conditions.map((c) => c.id),
  }
  const result = await tool.execute(request)
  assert.deepEqual(await tool.execute(request), result)
  assert.equal(reviews, 1)
  assert.equal(space.proofs.length, 1)
  assert.deepEqual((result as { remainingConditions: string[] }).remainingConditions, ['C3'])
  const proof = proofIndex(run, space)[0]
  assert.deepEqual(proof.passedFor, ['C1', 'C2', 'C4'])
  assert.deepEqual(proof.failedFor, [])
  assert.ok(assessConditions(run, space, [opinion('C3', 'failed', proof.id)], 'record').error)
})

test('checking an answer again cannot extend independent coverage to a repeated field', () => {
  const { run, space, row } = fixture()
  run.comparisons = [row('mixed', undefined, 3)]
  recordResults(run, space)
  space.proofs.push({
    id: 'check',
    at: 2,
    kind: 'verify_python',
    comparison: 1,
    status: 'pass',
    summary: 'checked header',
    conditionIds: ['C4'],
  })
  assert.ok(assessConditions(run, space, [opinion('C4', 'passed', 'check')], 'record').error)
  assert.deepEqual(acceptanceCoverage(run, space)[3].independent, [])
})

test('retiring a criterion preserves a diagnostic discrepancy without promoting it to a finding', () => {
  const { run, space, row } = fixture()
  const first = row('withdrawn')
  const title = conditionTitle(space.conditions[1])
  first.review!.covers = first.review!.independentCoverage = [title]
  first.candidateVerdict = { status: 'pass', reason: 'whole task' }
  const second = row('independent')
  second.original = { output: 'before', durationMs: 1, skillRead: false }
  second.originalVerdict = row('independent', ['fail', 'pass', 'pass', 'pass']).candidateVerdict
  run.comparisons = [first, second]
  recordResults(run, space)
  space.proofs.push({
    id: 'counterexample',
    at: 2,
    kind: 'verify_python',
    comparison: 1,
    status: 'fail',
    summary: 'wrong order',
    conditionIds: ['C1'],
  })
  assert.deepEqual(proofIndex(run, space)[2].unresolvedFor, ['C1'])
  first.reassessment = {
    outcome: 'invalid',
    reason: 'code criterion invalid',
    affected: [title],
    candidate: first.candidateVerdict,
  }
  first.candidateVerdict = { status: 'uncertain', reason: 'withdrawn' }
  first.originalVerdict = { status: 'uncertain', reason: 'withdrawn' }
  space.proofs[0].status = 'uncertain'
  const [retired, fresh, check] = proofIndex(run, space)
  assert.deepEqual(retired.usableFor, [])
  assert.deepEqual(check.failedFor, [])
  assert.deepEqual(check.unresolvedFor, ['C1'])
  assert.deepEqual(check.independentFor, [])
  delete first.reassessment.affected
  assert.deepEqual(proofIndex(run, space)[2].unresolvedFor, ['C1'])
  const reports = space.conditions.map((c) => opinion(c.id, 'passed', fresh.id))
  assert.deepEqual(assessConditions(run, space, reports, 'complete').pending, ['C1'])
  assert.equal(resultSummary(run.comparisons).decision, 'adopt')
  assert.equal(
    resultSummary(run.comparisons, 'independent', acceptanceCoverage(run, space)).decision,
    'no_selection',
  )
  const correction = opinion('C1', 'failed', check.id)
  assert.ok(assessConditions(run, space, [correction], 'complete').error)
  assert.equal(
    assessConditions(run, space, [{ ...correction, status: 'unverified' }], 'complete').error,
    undefined,
  )
  assert.equal(acceptanceCoverage(run, space)[0].status, 'unverified')
  assert.deepEqual(revisionOptions(run), [])
})

test('a withdrawn key leaves a diagnostic open but cannot send the answer back for revision', async (t) => {
  const { run, space, row } = fixture(['保留编号的前导零'])
  const first = row('输出编号 009', ['fail'])
  first.source = 'agent'
  first.check.requirements = first.review!.covers
  first.check.expected = '001'
  first.original = { output: '009', durationMs: 1, skillRead: false }
  first.originalVerdict = row('baseline', ['fail']).candidateVerdict
  first.candidate!.output = '9'
  run.comparisons = [first]
  space.cases.push({ id: 'T1', purpose: '编号', conditionIds: ['C1'], comparison: 1, draft: {} })
  recordResults(run, space)
  space.proofs.push({
    id: 'width',
    at: 2,
    kind: 'verify_python',
    comparison: 1,
    status: 'fail',
    summary: 'The answer lost two leading zeros.',
    detail: JSON.stringify({ code: 'print(len(output))', expected: '3\n', stdout: '1\n' }),
    conditionIds: ['C1'],
  })
  assert.deepEqual(proofIndex(run, space)[0].failedFor, ['C1'])
  assert.deepEqual(proofIndex(run, space)[1].failedFor, [])

  const challenge = challengeTool(
    run,
    space,
    { signal: t.signal, model: { model: 'fixture', baseUrl: '', apiKey: 'offline' } },
    () => {},
    async ({ tool }) => {
      if (tool.name === 'submit_derivation') return { lines: [1], ruleLines: [1], result: '009' }
      return {
        outcome: 'invalid',
        ruleLines: [1],
        expectedLines: [1],
        affected: [1],
        reason: '题目中的编号为 009。',
      }
    },
  )
  await challenge.execute({ comparison: 1 })
  assert.equal(first.reassessment?.outcome, 'invalid')
  assert.deepEqual(proofIndex(run, space)[1].unresolvedFor, ['C1'])

  const replacement = row('输出编号 002')
  replacement.source = 'agent'
  replacement.check.requirements = replacement.review!.covers
  replacement.check.expected = '002'
  replacement.candidate!.output = '002'
  replacement.original = { output: '2', durationMs: 1, skillRead: false }
  replacement.originalVerdict = row('baseline', ['fail']).candidateVerdict
  run.comparisons.push(replacement)
  space.cases.push({ id: 'T2', purpose: '补测编号', conditionIds: ['C1'], comparison: 2, draft: {} })
  recordResults(run, space)
  const fresh = proofIndex(run, space)[2]
  assert.deepEqual(fresh.passedFor, ['C1'])
  assert.equal(resultSummary(run.comparisons).decision, 'adopt')
  const result = assessConditions(run, space, [opinion('C1', 'passed', fresh.id)], 'complete')
  assert.deepEqual(result.pending, ['C1'])
  const coverage = acceptanceCoverage(run, space)
  assert.equal(resultSummary(run.comparisons, 'independent', coverage).decision, 'no_selection')
  assert.notEqual(coverage[0].status, 'passed')

  const correction = opinion('C1', 'failed', 'width')
  assert.ok(assessConditions(run, space, [correction], 'complete').error)
  assert.equal(
    assessConditions(run, space, [{ ...correction, status: 'unverified' }], 'complete').error,
    undefined,
  )
  assert.deepEqual(revisionOptions(run), [])
  space.status = 'completed'
  space.revision = [{ id: 'C1', cause: 'format' }]
  assert.equal(requestRevision(run), false)
})

test('a later withdrawal requires a new independent pass before the condition can be closed', async (t) => {
  const { run, space, row } = fixture(['amount'])
  const earlier = row('old')
  const withdrawn = row('void')
  withdrawn.reassessment = {
    outcome: 'invalid',
    affected: withdrawn.review!.covers,
    reason: 'key withdrawn',
    priorMeasurements: 2,
  }
  run.comparisons = [earlier, withdrawn]
  recordResults(run, space)
  const report = opinion('C1', 'passed', 'V1P1')
  assert.deepEqual(proofIndex(run, space)[0].passedFor, [])
  assert.deepEqual(assessConditions(run, space, [report], 'complete').pending, ['C1'])
  const tool = caseTool(
    run,
    space,
    {
      checkIndependent: async ({ purpose }) => row(purpose, ['pass'], purpose === 'new' ? 1 : 0),
      execute: async () => assert.fail('already graded'),
    },
    t.signal,
    () => {},
    'fixture',
  )
  for (const purpose of ['repeat', 'new']) {
    const result = await tool.execute({ purpose, conditionIds: ['C1'] })
    assert.deepEqual(
      (result as { remainingConditions: string[] }).remainingConditions,
      purpose === 'new' ? [] : ['C1'],
    )
  }
  const measured = opinion('C1', 'passed', 'V1P4')
  assert.equal(assessConditions(run, space, [measured], 'complete').error, undefined)
  assert.equal(acceptanceCoverage(run, space)[0].status, 'passed')
  run.comparisons[3].reassessment = { outcome: 'unresolved', reason: 'review pending' }
  assert.deepEqual(proofIndex(run, space)[3].passedFor, [])
  assert.equal(acceptanceCoverage(run, space)[0].status, 'unverified')
  assert.deepEqual(assessConditions(run, space, [], 'complete').pending, ['C1'])
})

test('the diagnostic does not reverse a measured failure or open an independent repair request', () => {
  const { run, space, row } = fixture(['amount'])
  run.comparisons = [row('answer', ['fail'])]
  recordResults(run, space)
  space.proofs.push({
    id: 'check',
    kind: 'verify_python',
    conditionIds: ['C1'],
    comparison: 1,
    status: 'pass',
    summary: 'one count matched',
    at: 3,
  })
  const index = proofIndex(run, space)
  assert.deepEqual(index[1].failedFor, [])
  assert.deepEqual(index[1].passedFor, [])
  assert.ok(assessConditions(run, space, [opinion('C1', 'passed', 'check')], 'record').error)
  assert.equal(
    assessConditions(run, space, [opinion('C1', 'failed', index[0].id)], 'complete').error,
    undefined,
  )
  assert.deepEqual(revisionOptions(run), [{ id: 'C1', cause: 'incorrect' }])
})

test('only a later independent review of the same requirement resolves a diagnostic mismatch', () => {
  const { run, space, row } = fixture(['amount', 'unit'])
  const example = row('receipt')
  example.check.requirements = example.review!.covers
  run.comparisons = [example]
  recordResults(run, space)
  space.proofs.push({
    id: 'diag',
    kind: 'verify_python',
    status: 'fail',
    comparison: 1,
    at: 10,
    conditionIds: ['C1'],
    summary: 'possible discrepancy',
  })
  const reports = ['C1', 'C2'].map((id) => opinion(id, 'passed', 'V1P1'))
  assert.deepEqual(assessConditions(run, space, reports, 'complete').pending, ['C1'])
  example.reassessment = { outcome: 'confirmed', reason: 'reviewed' }
  example.revisions = [
    {
      at: 11,
      status: 'upheld',
      reason: 'correct',
      dispute: { kind: 'grade', reason: 'unit', criterion: 'Q2' },
    },
  ]
  assert.deepEqual(assessConditions(run, space, reports, 'complete').pending, ['C1'])
  example.revisions[0].dispute!.criterion = 'Q1'
  example.revisions[0].at = 9
  assert.deepEqual(assessConditions(run, space, reports, 'complete').pending, ['C1'])
  example.revisions[0].at = 12
  assert.deepEqual(assessConditions(run, space, reports, 'complete').pending, [])
  assert.equal(space.proofs[1].status, 'fail')
  assert.deepEqual(proofIndex(run, space)[1].unresolvedFor, [])
})

test('run_case binds scoring to registered behavior IDs before observing either answer', async (t) => {
  const { run, space } = fixture(['code', 'amount'])
  space.conditions[0].kind = 'artifact'
  const title = conditionTitle(space.conditions[1])
  const request = {
    purpose: 'amount',
    prompt: 'return amount',
    expected: '3',
    match: 'exact',
    conditionIds: ['C2'],
    scoring: { criteria: [{ id: 'value', requirement: 'C2', kind: 'text', expected: '3' }] },
  }
  const context = { signal: t.signal, model: { model: 'fixture', baseUrl: '', apiKey: 'offline' } }
  let reviews = 0
  const tool = caseTool(
    run,
    space,
    {
      async checkIndependent({ check, requirements }) {
        reviews++
        assert.deepEqual(requirements, [title])
        assert.equal(check!.scoring!.criteria[0].requirement, title)
        const row: Comparison = {
          kind: 'validation',
          source: 'agent',
          check: check!,
          review: { status: 'accept', reason: 'declared', covers: [title], independentCoverage: [title] },
        }
        assert.equal((await prepareGrading(row, context)).status, 'validated')
        return row
      },
      async execute(row) {
        row.candidate = { output: '3', durationMs: 1, skillRead: true }
        row.original = { output: '0', durationMs: 1, skillRead: false }
        const [original, candidate] = await evaluateAnswers(row, ['original', 'candidate'], context)
        row.originalVerdict = original
        row.candidateVerdict = candidate
      },
    },
    t.signal,
    () => {},
    'fixture',
  )
  const invalid = structuredClone(request)
  invalid.scoring.criteria[0].requirement = 'C1'
  const invalidCase = (args: Record<string, unknown>) =>
    tool.execute(args) as Promise<{ error: string; issue?: { path: string } }>
  const wrongRequirement = await invalidCase({ ...invalid, purpose: 'wrong requirement' })
  assert.match(wrongRequirement.error, /behavior/)
  assert.equal(wrongRequirement.issue?.path, 'scoring.criteria.0.requirement')
  assert.match((await invalidCase({ ...request, purpose: 'empty', scoring: { criteria: [] } })).error, /判项/)
  assert.match((await invalidCase({ ...request, purpose: 'missing', match: undefined, expected: undefined })).error, /scoring/)
  assert.equal(reviews, 0)
  await tool.execute(request)
  assert.equal(request.scoring.criteria[0].requirement, 'C2')
  assert.deepEqual(proofIndex(run, space)[0].passedFor, ['C2'])
  await tool.execute(request)
  const changed = structuredClone(request)
  changed.scoring.criteria[0].expected = '0'
  assert.match((await invalidCase(changed)).error, /评分方案/)
  assert.equal(reviews, 1)
  assert.equal(space.proofs.length, 1)
})

test('a legacy file-set mismatch cannot be attributed to an unrelated file by a report', () => {
  const { run, space, row } = fixture(['one', 'two'])
  const files = row('return files')
  files.check.fileTask = { inputs: {}, outputs: { 'one.txt': 'ok', 'two.txt': 'ok' } }
  files.candidate!.artifacts = { 'one.txt': 'ok', 'two.txt': 'bad' }
  files.candidateVerdict = { status: 'fail', reason: 'two.txt mismatch' }
  run.comparisons = [files]
  recordResults(run, space)
  const proof = proofIndex(run, space)[0]
  assert.deepEqual(proof.unresolvedFor, ['C1', 'C2'])
  assert.ok(assessConditions(run, space, [opinion('C1', 'failed', proof.id)], 'record').error)
  assert.deepEqual(revisionOptions(run), [])
  files.candidateVerdict = row('return files', ['pass', 'fail']).candidateVerdict
  const reports = [opinion('C1', 'passed', proof.id), opinion('C2', 'failed', proof.id)]
  assert.deepEqual(assessConditions(run, space, reports, 'complete').pending, [])
  assert.deepEqual(revisionOptions(run), [{ id: 'C2', cause: 'incorrect' }])
})
