import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Comparison, Run } from '../contract.ts'
import { acceptanceCoverage, workspace } from '../src/acceptance-evidence.ts'
import { originalSummary, resultSummary } from '../src/decision.ts'
import type { RequirementCoverage } from '../src/evaluation-contract.ts'

function measured(kind: 'development' | 'validation'): Comparison {
  return {
    kind,
    source: 'user',
    check: { label: kind, prompt: kind, expected: 'PRIVATE', purpose: kind, match: 'exact' },
    review: { status: 'accept', reason: 'checked' },
    original: { output: 'before', durationMs: 1, skillRead: false },
    originalVerdict: { status: 'fail', reason: 'before' },
    candidateVerdict: { status: 'pass', reason: 'after' },
    candidate: { output: 'PRIVATE', durationMs: 1, skillRead: true },
  }
}

const trial = measured('development')
const validation = measured('validation')
const linked: RequirementCoverage = {
  requirement: 'PRIVATE',
  source: 'goal',
  checks: [1],
  independent: [],
  status: 'passed',
}

test('offline script and execution checks can refer to public tasks without a coverage warning', () => {
  const run: Run = {
    id: 'example',
    title: 'example',
    goal: 'PRIVATE task. PRIVATE script.',
    createdAt: 0,
    updatedAt: 0,
    mode: 'offline',
    stage: 'validating',
    planner: 'fixture',
    actor: 'fixture',
    harnessVersion: 'fixture',
    activities: [],
    selectedAttempt: 1,
    comparisons: [
      trial,
      {
        ...validation,
        review: {
          status: 'accept',
          reason: 'The new input checks the expected answer.',
          covers: ['PRIVATE task.（answer）'],
          novelCoverage: [],
        },
      },
    ],
  }
  const space = workspace(run)
  const condition = { requirement: 'PRIVATE script.', method: 'PRIVATE', status: 'passed' } as const
  space.conditions = [
    { ...condition, id: 'C1', kind: 'artifact', description: 'offline', proofIds: ['P1'] },
    { ...condition, id: 'C2', kind: 'execution', description: 'invoked', proofIds: ['P2'] },
    {
      ...condition,
      requirement: 'PRIVATE task.',
      id: 'C3',
      kind: 'behavior',
      description: 'answer',
      proofIds: ['P3'],
    },
  ]
  space.proofs = [
    { id: 'P1', at: 0, kind: 'inspect_component', status: 'pass', conditionIds: ['C1'], summary: 'PRIVATE' },
    {
      id: 'P2',
      at: 0,
      kind: 'inspect_records',
      status: 'uncertain',
      comparison: 1,
      conditionIds: ['C2'],
      summary: 'PRIVATE',
    },
    {
      id: 'P3',
      at: 0,
      kind: 'comparison',
      status: 'pass',
      comparison: 2,
      conditionIds: ['C3'],
      summary: 'PRIVATE',
    },
  ]
  const coverage = acceptanceCoverage(run, space)
  assert.equal(coverage.length, 2)
  assert.deepEqual(coverage[0].checks, [1])
  assert.deepEqual(coverage[0].independent, [])
  assert.deepEqual(coverage[0].kinds, ['artifact', 'execution'])
  assert.deepEqual(coverage[1].independent, [2])
  const summary = resultSummary(run.comparisons!, 'independent', coverage)
  assert.ok(summary.eligible.includes('adopt'))
  assert.doesNotMatch(JSON.stringify(summary), /已有场景|缺少独立验证|PRIVATE/)

  space.conditions[1].status = 'unverified'
  const incomplete = resultSummary(run.comparisons!, 'independent', acceptanceCoverage(run, space))
  assert.ok(!incomplete.eligible.includes('adopt'))
  assert.match(incomplete.limitations.join(''), /1 项要求缺测或未能核实/)
  assert.match(incomplete.conclusion, /首答通过.*1 项要求缺测或未能核实，涉及交付物或实现、执行过程/)
  assert.doesNotMatch(JSON.stringify(incomplete), /PRIVATE/)
})

test('case warnings apply to behavior requirements and mixed requirements that include behavior', () => {
  const coverage: RequirementCoverage[] = [
    { ...linked, kinds: ['behavior'] },
    { ...linked, kinds: ['source'] },
    { ...linked, kinds: ['research'] },
    { ...linked, kinds: ['execution'] },
    { ...linked, kinds: ['artifact'] },
    { ...linked, kinds: ['artifact', 'behavior'] },
    { ...linked, kinds: ['behavior'], checks: [2], independent: [2] },
  ]
  for (const summarize of [originalSummary, resultSummary]) {
    const summary = summarize([trial, validation], 'independent', coverage)
    assert.match(summary.limitations.join(''), /2 项行为要求只在已有场景核对过/)
    const filesOnly = summarize([trial], 'independent', [{ ...linked, kinds: ['artifact'] }])
    assert.equal(filesOnly.decision, 'no_selection')
    assert.equal(filesOnly.assessment.fulfillment, summarize === originalSummary ? 'unmet' : 'met')
    assert.match(filesOnly.limitations.join(''), /核对范围限于所列实物或记录/)
    assert.doesNotMatch(filesOnly.limitations.join(''), /只在已有场景核对过/)
  }
})

test('verified non-behavior conditions need no invented task but cannot hide a counterexample', () => {
  const coverage = [{ ...linked, kinds: ['source', 'artifact', 'execution'] }] satisfies RequirementCoverage[]
  const inspected = resultSummary([], 'independent', coverage)
  assert.equal(inspected.assessment.fulfillment, 'met')
  assert.equal(inspected.assessment.comparison, 'inconclusive')
  assert.ok(inspected.eligible.includes('adopt'))
  assert.equal(inspected.assessment.gains, 0)
  const failed = { ...trial, candidateVerdict: { status: 'fail' as const, reason: 'wrong' } }
  assert.equal(resultSummary([failed], 'independent', coverage).assessment.fulfillment, 'unmet')
  const pending = { ...trial, candidateVerdict: undefined }
  assert.equal(resultSummary([pending], 'independent', coverage).assessment.fulfillment, 'unverified')
  const behavior = [{ ...linked, kinds: ['behavior'] }] satisfies RequirementCoverage[]
  assert.equal(resultSummary([], 'independent', behavior).assessment.fulfillment, 'unverified')
})

test('unrelated independent improvement cannot supply independent gain credit for another condition', () => {
  const unrelated: Comparison = {
    ...validation,
    review: { status: 'accept', reason: 'different requirement', covers: [] },
  }
  assert.equal(resultSummary([trial, unrelated]).assessment.independentGains, 0)
  assert.match(resultSummary([trial, unrelated]).limitations.join(''), /未追加独立新验证任务/)
  assert.equal(resultSummary([trial, unrelated], 'independent', [linked]).assessment.independentGains, 0)
  assert.match(resultSummary([trial, unrelated], 'independent', [linked]).limitations.join(''), /只在已有场景核对过/)
  const checked = { ...linked, checks: [2], independent: [2] }
  assert.equal(resultSummary([trial, unrelated], 'independent', [checked]).assessment.independentGains, 0)
})
