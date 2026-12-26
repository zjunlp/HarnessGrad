import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Comparison, Run, Verdict } from '../contract.ts'
import { conditionTitle } from '../src/acceptance-contract.ts'
import {
  acceptanceCoverage,
  addConditions,
  assessConditions,
  proofIndex,
  recordResults,
  workspace,
} from '../src/acceptance-evidence.ts'
import { prepareGrading, evaluateAnswers } from '../src/evaluation/engine.ts'
import { probes } from '../src/field/probes.ts'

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
    deliveryReview: true,
    comparisons: [],
  }
  const space = workspace(run)
  const covers = addConditions(
    run,
    space,
    fields.map((requirement) => ({ requirement, scope: 'required', kind: 'behavior', description: 'field', method: 'check' })),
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
  const tool = probes(
    run,
    { checkIndependent: async () => mixed, execute: async () => assert.fail('already graded') },
    () => {},
    t.signal,
  )[0]
  const result = await tool.execute({ purpose: 'mixed', conditionIds: space.conditions.map((c) => c.id) }) as { comparison: number; candidate: string }
  assert.equal(result.comparison, 1)
  assert.equal(result.candidate, 'fail')
  recordResults(run, space)
  const [proof] = proofIndex(run, space)
  assert.deepEqual(proof.passedFor, ['C1'])
  assert.deepEqual(proof.failedFor, ['C2'])
  assert.deepEqual(proof.unresolvedFor, ['C3'])
  assert.deepEqual(proof.independentFor, ['C1', 'C2'])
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
  const tool = probes(
    run,
    {
      async checkIndependent() {
        reviews++
        return reviewed
      },
      execute: async () => assert.fail('already measured'),
    },
    () => {},
    t.signal,
  )[0]
  const request = {
    purpose: 'daily',
    prompt: 'daily',
    expected: 'fields',
    match: 'exact',
    conditionIds: space.conditions.map((c) => c.id),
  }
  const result = await tool.execute(request)
  assert.deepEqual(await tool.execute(request), result)
  recordResults(run, space)
  assert.equal(reviews, 1)
  assert.equal(space.proofs.length, 1)
  const proof = proofIndex(run, space)[0]
  assert.deepEqual(proof.passedFor, ['C1', 'C2', 'C4'])
  assert.deepEqual(proof.failedFor, [])
  assert.deepEqual(proof.unresolvedFor, ['C3'])
  assert.ok(assessConditions(run, space, [opinion('C3', 'failed', proof.id)], 'record').error)
})

test('checking an answer again cannot extend independent coverage to a repeated field', () => {
  const { run, space, row } = fixture()
  run.comparisons = [row('mixed', undefined, 3)]
  recordResults(run, space)
  space.proofs.push({
    id: 'check',
    at: 2,
    kind: 'recompute_records',
    comparison: 1,
    status: 'pass',
    summary: 'checked header',
    conditionIds: ['C4'],
  })
  assert.ok(assessConditions(run, space, [opinion('C4', 'passed', 'check')], 'record').error)
  assert.deepEqual(acceptanceCoverage(run, space)[3].independent, [])
})

test('a later withdrawal preserves an earlier independent pass from another task', async (t) => {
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
  assert.deepEqual(proofIndex(run, space)[0].passedFor, ['C1'])
  assert.deepEqual(assessConditions(run, space, [report], 'complete').pending, [])
  assert.deepEqual(acceptanceCoverage(run, space)[0].independent, [1])
  const tool = probes(
    run,
    {
      checkIndependent: async ({ purpose }) => row(purpose, ['pass'], purpose === 'new' ? 1 : 0),
      execute: async () => assert.fail('already graded'),
    },
    () => {},
    t.signal,
  )[0]
  for (const purpose of ['repeat', 'new']) {
    await tool.execute({ purpose, conditionIds: ['C1'] })
    recordResults(run, space)
    assert.deepEqual(acceptanceCoverage(run, space)[0].independent, purpose === 'new' ? [1, 4] : [1])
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
    kind: 'recompute_records',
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
})

test('run_probe binds scoring to registered behavior IDs before observing either answer', async (t) => {
  const { run, space } = fixture(['code', 'amount'])
  space.conditions[0].kind = 'artifact'
  const title = conditionTitle(space.conditions[1])
  const request = {
    purpose: 'amount',
    prompt: 'return amount',
    expected: '3',
    match: 'exact',
    conditionIds: ['C2'],
    paired: true,
    scoring: { criteria: [{ id: 'value', requirement: 'C2', kind: 'text', expected: '3' }] },
  }
  const context = { signal: t.signal, model: { model: 'fixture', baseUrl: '', apiKey: 'offline' } }
  let reviews = 0
  const tool = probes(
    run,
    {
      grading: context,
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
    () => {},
    t.signal,
  )[0]
  const invalidCase = (args: Record<string, unknown>) =>
    tool.execute(args) as Promise<{ error: string }>
  const wrongCondition = await invalidCase({ ...structuredClone(request), purpose: 'wrong condition', conditionIds: ['C1'] })
  assert.match(wrongCondition.error, /behavior/)
  assert.match((await invalidCase({ ...structuredClone(request), purpose: 'empty', scoring: { criteria: [] } })).error, /判项/)
  assert.equal(reviews, 0)
  await tool.execute(structuredClone(request))
  recordResults(run, space)
  assert.deepEqual(proofIndex(run, space)[0].passedFor, ['C2'])
  await tool.execute(structuredClone(request))
  recordResults(run, space)
  const changed = structuredClone(request)
  changed.scoring.criteria[0].expected = '0'
  assert.match((await invalidCase(changed)).error, /scoring/)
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
  files.candidateVerdict = row('return files', ['pass', 'fail']).candidateVerdict
  const reports = [opinion('C1', 'passed', proof.id), opinion('C2', 'failed', proof.id)]
  assert.deepEqual(assessConditions(run, space, reports, 'complete').pending, [])
})
