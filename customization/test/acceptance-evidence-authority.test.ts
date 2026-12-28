import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Comparison, Run } from '../contract.ts'
import { conditionTitle, type AcceptanceCondition } from '../src/acceptance-contract.ts'
import {
  acceptanceCoverage, assessConditions, proofIndex, recordResults, workspace,
} from '../src/acceptance-evidence.ts'
import { digest } from '../src/execution.ts'

function fixture() {
  const run: Run = {
    id: 'receipt', title: 'fixture', goal: 'Emit both files. Use empty arrays.', mode: 'offline',
    createdAt: 1, updatedAt: 1, stage: 'validating', planner: 'test', actor: 'test',
    harnessVersion: 'test', activities: [], selectedAttempt: 1, comparisons: [],
  }
  const space = workspace(run)
  space.conditions = ['Emit both files.', 'Use empty arrays.'].map((requirement, i): AcceptanceCondition => ({
    id: 'C' + (i + 1), description: 'file check', requirement, kind: 'behavior', method: 'inspect', status: 'missing',
  }))
  const covers = space.conditions.map(conditionTitle)
  function measure(prompt: string) {
    const row: Comparison = {
      source: 'user', kind: 'validation',
      check: { prompt, label: prompt, purpose: prompt, expected: '[]', match: 'exact' },
      review: { status: 'accept', reason: 'checked', covers, independentCoverage: covers },
      candidate: { output: '[]', durationMs: 1, skillRead: null },
      candidateVerdict: {
        status: 'pass', reason: 'checked',
        findings: covers.map(requirement => ({ requirement, status: 'pass', reason: 'checked' })),
      },
    }
    run.comparisons!.push(row)
    recordResults(run, space)
    return row
  }
  const opinions = space.conditions.map(({ id }) => ({ id, status: 'passed', reason: 'checked delivery' }))
  return { run, space, measure, opinions }
}

test('one reviewed answer can support both covered conditions', () => {
  const { run, space, measure, opinions } = fixture()
  measure('empty')
  assert.deepEqual(proofIndex(run, space)[0].passedFor, ['C1', 'C2'])
  assert.deepEqual(assessConditions(run, space, opinions, 'complete').pending, [])
  assert.deepEqual(acceptanceCoverage(run, space).map(c => c.status), ['passed', 'passed'])

})

test('automatic references use the available measurements for each condition without changing earlier approvals', () => {
  const { run, space, measure, opinions } = fixture()
  const first = measure('initial')
  first.review!.independentCoverage = first.review!.covers!.slice(0, 1)
  assert.deepEqual(assessConditions(run, space, opinions, 'complete').pending, ['C2'])
  assert.deepEqual(space.conditions[0].proofIds, [space.proofs[0].id])
  measure('second')
  assert.deepEqual(assessConditions(run, space, [opinions[1]], 'complete').pending, [])
  assert.deepEqual(space.conditions[0].proofIds, [space.proofs[0].id])
  assert.deepEqual(space.conditions[1].proofIds, [space.proofs[1].id])
  assert.ok(assessConditions(run, space, [{ ...opinions[1], proofIds: ['V1P1'] }], 'record').error)
})

test('unknown and inapplicable findings carry no independent credit, even under a shared source clause', () => {
  for (const status of ['uncertain', 'not_applicable'] as const) {
    const { run, space, measure, opinions } = fixture()
    const row = measure('independent')
    space.conditions[1].requirementVersion = space.conditions[0].requirementVersion = 'shared'
    const finding = row.candidateVerdict!.findings![1]
    finding.status = 'uncertain'
    if (status === 'not_applicable') finding.outcome = status
    const [proof] = proofIndex(run, space)
    assert.deepEqual(proof.independentFor, ['C1'])
    assert.deepEqual(assessConditions(run, space, opinions, 'complete').pending, ['C2'])
    assert.deepEqual(acceptanceCoverage(run, space).map(c => c.status), ['unverified'])
  }
})

test('neither an unobserved process nor a single answer supports an execution or stability claim', () => {
  const { run, space, measure, opinions } = fixture()
  space.conditions[0].verification = 'stability'
  space.conditions[1].kind = 'execution'
  const row = measure('input')
  space.proofs.push({
    id: 'read', kind: 'inspect_records', status: 'uncertain', summary: 'answer',
    at: 2, comparison: 1, conditionIds: ['C2'], detail: JSON.stringify({ output: '[]' }),
  })
  assert.deepEqual(assessConditions(run, space, opinions, 'complete').pending, ['C1', 'C2'])
  row.repetitions = [{ ...structuredClone(row), executionIds: { candidate: 'new' } }]
  row.candidate!.skillRead = true
  space.proofs.push({ ...space.proofs[1], id: 'read2', detail: JSON.stringify({ skillRead: true }) })
  assert.deepEqual(assessConditions(run, space, opinions, 'complete').pending, [])
  assert.deepEqual(space.conditions[1].proofIds, ['read2'])
  assert.deepEqual(acceptanceCoverage(run, space)[0].independent, [1])
})

test('a retained grade cannot attest a different answer, side, or execution', () => {
  const { run, space, measure, opinions } = fixture()
  const row = measure('bound')
  row.executionIds = { candidate: 'run-1' }
  const binding = row.candidateVerdict!.binding = {
    side: 'candidate' as const, executionId: 'run-1', integrity: 'verified' as const,
    answerSha256: digest(row.candidate), observations: [],
  }
  assert.deepEqual(assessConditions(run, space, opinions, 'complete').pending, [])
  for (const change of [{ side: 'original' }, { executionId: 'other' }, { answerSha256: 'other' }]) {
    Object.assign(row.candidateVerdict!, { binding: { ...binding, ...change } })
    assert.deepEqual(proofIndex(run, space)[0].independentFor, [])
    assert.deepEqual(acceptanceCoverage(run, space).map(c => c.status), ['unverified', 'unverified'])
  }
})

test('joint approval needs a single cited proof showing all required behaviors independently', () => {
  const { run, space, measure, opinions } = fixture()
  space.conditions[1].sameInputAs = ['C1']
  const first = measure('one')
  first.review!.independentCoverage = [conditionTitle(space.conditions[1])]
  const second = measure('two')
  second.review!.independentCoverage = [conditionTitle(space.conditions[0])]
  const separate = assessConditions(run, space, opinions, 'complete')
  assert.match(separate.error ?? '', /同一次独立作答/)
  assert.deepEqual(separate.pending, ['C2'])
  measure('both')
  const joint = assessConditions(run, space, [opinions[1]], 'complete')
  assert.deepEqual(joint.pending, [])
  assert.deepEqual(space.conditions[1].proofIds, [space.proofs.at(-1)!.id])
})
