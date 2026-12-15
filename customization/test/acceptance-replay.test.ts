import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Comparison, Run } from '../contract.ts'
import { prepareAcceptance } from '../src/acceptance.ts'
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
import { evaluationFile } from '../src/acceptance-resources.ts'
import { resultSummary } from '../src/decision.ts'
import { requestRevision } from '../src/review-round.ts'

function fixture() {
  const run: Run = {
    id: 'run',
    title: 'synthetic',
    createdAt: 1,
    updatedAt: 1,
    mode: 'offline',
    stage: 'validating',
    planner: 'fixture',
    actor: 'fixture',
    harnessVersion: '1',
    activities: [],
    selectedAttempt: 2,
    goal: '保留业务编号。按类型分流。',
  }
  const space = workspace(run, false)
  const conditions = addConditions(
    run,
    space,
    ['保留业务编号', '按类型分流'].map((requirement) => ({
      kind: 'behavior',
      requirement,
      method: 'private-method',
      description: 'private-scope',
    })),
  )
  function measure(prompt: string, status: 'pass' | 'fail', count = 1): Comparison {
    return {
      kind: 'validation',
      source: 'history',
      check: { label: prompt, prompt, purpose: prompt, expected: 'private-key', match: 'exact' },
      review: {
        status: 'accept',
        reason: 'private-review',
        covers: conditions.slice(0, count).map(conditionTitle),
      },
      candidateVerdict: { status, reason: 'private-verdict' },
    }
  }
  return { run, space, measure }
}

function opinion(id: string, status: 'passed' | 'failed', proof: string) {
  return { id, status, proofIds: [proof], reason: 'private-assessment' }
}

test('a new condition in a mixed batch never upgrades replay-only evidence for a different condition', () => {
  const { run, space, measure } = fixture()
  const mixed = measure('private-mixed', 'pass', 2)
  mixed.source = 'agent'
  mixed.review!.independentCoverage = [conditionTitle(space.conditions[1])]
  run.comparisons = [mixed]
  space.cases.push({ id: 'T1', purpose: 'mixed', conditionIds: ['C1', 'C2'], draft: {}, comparison: 1 })
  recordResults(run, space)
  const [proof] = proofIndex(run, space)
  assert.deepEqual(proof.conditionIds, ['C1', 'C2'])
  assert.deepEqual(proof.independentFor, ['C2'])
  assert.deepEqual(proof.usableFor, ['C2'])
  const result = assessConditions(
    run,
    space,
    [opinion('C1', 'passed', proof.id), opinion('C2', 'passed', proof.id)],
    'record',
  )
  assert.deepEqual(result.saved, ['C2'])
  assert.deepEqual(result.pending, ['C1'])
  const coverage = acceptanceCoverage(run, space)
  assert.deepEqual(
    coverage.map((c) => c.checks),
    [[1], [1]],
  )
  assert.deepEqual(
    coverage.map((c) => c.independent),
    [[], [1]],
  )
  space.proofs[0].status = 'fail'
  assert.deepEqual(proofIndex(run, space)[0].usableFor, ['C1', 'C2'])
})

test('remaining conditions account for earlier independent checks and survive a restart', async (t) => {
  const { run, space, measure } = fixture()
  run.comparisons = []
  const tool = (current: Run) =>
    caseTool(
      current,
      current.acceptance!,
      {
        async checkIndependent({ purpose, requirements }) {
          const row = measure(purpose, 'pass', 2)
          row.source = 'agent'
          row.review!.independentCoverage = [requirements.at(-1)!]
          return row
        },
        async execute() {
          throw new Error('unexpected repeat execution')
        },
      },
      t.signal,
      () => {},
      'fixture',
    )
  const conditionIds = space.conditions.map((c) => c.id)
  const first = await tool(run).execute({ purpose: '编号组合', conditionIds: ['C1'] })
  assert.deepEqual((first as { remainingConditions: string[] }).remainingConditions, [])
  const resumed: Run = JSON.parse(JSON.stringify(run))
  const second = await tool(resumed).execute({ purpose: '新类别和已有编号', conditionIds })
  assert.deepEqual((second as { remainingConditions: string[] }).remainingConditions, [])
  assert.deepEqual(
    proofIndex(resumed, resumed.acceptance!).map((p) => p.independentFor),
    [['C1'], ['C2']],
  )
})

test('an independent gain elsewhere cannot turn a finite replay into an endorsement', () => {
  const { run, space, measure } = fixture()
  const mixed = measure('private-mixed', 'pass', 2)
  mixed.source = 'agent'
  mixed.originalVerdict = { status: 'fail', reason: 'original missed the new requirement' }
  mixed.candidate = { output: 'private-key', skillRead: true, durationMs: 1 }
  mixed.review!.independentCoverage = [conditionTitle(space.conditions[1])]
  run.comparisons = [mixed]
  space.cases.push({ id: 'T1', purpose: 'mixed', conditionIds: ['C1', 'C2'], draft: {}, comparison: 1 })
  recordResults(run, space)
  const known = { ...opinion('C1', 'passed', 'V2P1'), status: 'no_new_case' }
  assert.match(assessConditions(run, space, [{ ...known, id: 'C2' }], 'record').error!, /独立实测/)
  const result = assessConditions(run, space, [known, opinion('C2', 'passed', 'V2P1')], 'complete')
  assert.equal(result.error, undefined)
  const coverage = acceptanceCoverage(run, space)
  assert.deepEqual(
    coverage.map((c) => c.status),
    ['unverified', 'passed'],
  )
  assert.deepEqual(
    coverage.map((c) => c.independent),
    [[], [1]],
  )
  assert.equal(resultSummary(run.comparisons).decision, 'recommend')
  assert.equal(resultSummary(run.comparisons, 'independent', coverage).decision, 'review')
})

test('stopping with known cases requires measured evidence and reopens on a new counterexample', () => {
  const { run, space, measure } = fixture()
  const limited = { ...opinion('C1', 'passed', 'V2P1'), status: 'no_new_case' }
  run.comparisons = [measure('private-old', 'pass')]
  recordResults(run, space)
  assert.match(assessConditions(run, space, [{ ...limited, proofIds: [] }], 'record').error!, /missing/)
  assert.match(assessConditions(run, space, [{ ...limited, id: 'C2' }], 'record').error!, /本项复测/)
  assert.deepEqual(assessConditions(run, space, [limited], 'record').saved, ['C1'])
  const restored: Run = JSON.parse(JSON.stringify(run))
  const active = workspace(restored, false)
  assert.equal(assessConditions(restored, active, [], 'revise').error, undefined)
  assert.equal(active.conditions[0].noNewCase, true)
  restored.comparisons!.push(measure('private-failing-replay', 'fail'))
  recordResults(restored, active)
  const outcome = assessConditions(restored, active, [], 'complete')
  assert.match(outcome.error!, /C1 .*反例/)
  assert.deepEqual(outcome.pending, ['C1', 'C2'])
  assert.equal(active.conditions[0].noNewCase, undefined)
  assert.deepEqual(assessConditions(restored, active, [opinion('C1', 'failed', 'V2P2')], 'revise').saved, [
    'C1',
  ])
  assert.equal(active.conditions[0].status, 'failed')
})

test('a later inspection can cite the same answer calculation and retains linked counterexamples on resume', () => {
  const { run, space, measure } = fixture()
  run.comparisons = [measure('old', 'pass'), measure('counterexample', 'fail'), measure('other', 'pass')]
  recordResults(run, space)
  const observation = { at: 1, summary: 'checked answer', comparison: 1, conditionIds: ['C2'] }
  space.proofs.push(
    { ...observation, id: 'read', kind: 'inspect_execution', status: 'uncertain' },
    { ...observation, id: 'calc', kind: 'verify_python', status: 'pass' },
    { ...observation, id: 'other', kind: 'verify_python', status: 'pass', comparison: 3 },
  )
  const known = { id: 'C2', status: 'no_new_case', reason: '已有答案', proofIds: ['read', 'calc'] }
  for (const proofIds of [['calc'], ['read', 'other']])
    assert.ok(assessConditions(run, space, [{ ...known, proofIds }], 'record').error)
  assert.match(assessConditions(run, space, [known], 'record', 2).error!, /已看到/)
  assert.deepEqual(assessConditions(run, space, [known], 'record').saved, ['C2'])
  assert.deepEqual(space.conditions[1].proofIds, ['read', 'calc', space.proofs[0].id])
  const resumed: Run = JSON.parse(JSON.stringify(run))
  const active = workspace(resumed, false)
  assert.equal(assessConditions(resumed, active, [], 'revise').error, undefined)
  active.proofs.push({
    ...observation,
    id: 'later',
    kind: 'inspect_execution',
    status: 'uncertain',
    comparison: 2,
  })
  assert.match(assessConditions(resumed, active, [], 'revise').error!, /C2 .*反例/)
  assert.equal(active.conditions[1].noNewCase, undefined)
  assert.equal(active.conditions[0].status, 'missing')
})

test('a late inspection requires a measured passing answer with an undisputed result', () => {
  const { run, space, measure } = fixture()
  const disputed = measure('disputed', 'pass')
  disputed.review!.status = 'revise'
  run.comparisons = [
    disputed,
    { ...measure('ungraded', 'pass'), candidateVerdict: undefined },
    { ...measure('interrupted', 'pass'), error: 'interrupted' },
    { ...measure('public failure', 'fail'), kind: 'development', source: 'user' },
  ]
  recordResults(run, space)
  for (const comparison of [1, 2, 3, 4]) {
    const id = 'read' + comparison
    space.proofs.push({
      id,
      at: 1,
      summary: 'answer',
      comparison,
      kind: 'inspect_execution',
      status: 'uncertain',
      conditionIds: ['C2'],
    })
    const known = { id: 'C2', status: 'no_new_case', reason: '已核对答卷', proofIds: [id] }
    assert.match(assessConditions(run, space, [known], 'record').error!, /公开试用/)
    assert.equal(space.conditions[1].noNewCase, undefined)
    const reported = assessConditions(run, space, [opinion('C2', 'failed', id)], 'record')
    if (comparison < 4) assert.match(reported.error!, /没有失败证据/)
    else {
      assert.deepEqual(reported.saved, ['C2'])
      assert.deepEqual(acceptanceCoverage(run, space)[1].independent, [])
    }
  }
})

test('a failed replay refutes a fresh pass for the same condition and returns only its public requirement', () => {
  const { run, space, measure } = fixture()
  run.comparisons = [measure('private-old', 'fail'), { ...measure('private-new', 'pass'), source: 'agent' }]
  space.cases.push({ id: 'T1', purpose: 'private-new', conditionIds: ['C1'], draft: {}, comparison: 2 })
  recordResults(run, space)
  const [replay, fresh] = proofIndex(run, space)
  assert.equal(replay.independent, false)
  assert.deepEqual(replay.usableFor, ['C1'])
  assert.equal(fresh.independent, true)
  const pass = assessConditions(run, space, [opinion('C1', 'passed', fresh.id)], 'record')
  assert.match(pass.error!, /有未通过的实测/)
  const failure = assessConditions(run, space, [opinion('C1', 'failed', replay.id)], 'record')
  assert.deepEqual(failure.saved, ['C1'])
  const coverage = acceptanceCoverage(run, space)[0]
  assert.equal(coverage.status, 'failed')
  assert.deepEqual(coverage.checks, [1, 2])
  assert.deepEqual(coverage.independent, [2])
  assert.ok(requestRevision(run))
  const feedback = run.rounds![0].feedback
  assert.match(feedback, /保留业务编号/)
  assert.doesNotMatch(feedback, /private-|按类型分流/)
})

test('a reviewed repeat can block a pass without earning fresh coverage', () => {
  const { run, space, measure } = fixture()
  const repeated = measure('repeat', 'fail')
  repeated.source = 'user'
  repeated.review!.status = 'overlap'
  run.comparisons = [repeated, { ...measure('other', 'pass'), source: 'user' }]
  recordResults(run, space)
  const [repeat, fresh] = proofIndex(run, space)
  assert.deepEqual(repeat.independentFor, [])
  assert.match(assessConditions(run, space, [opinion('C1', 'passed', fresh.id)], 'record').error!, /未通过/)
  const failed = assessConditions(run, space, [opinion('C1', 'failed', repeat.id)], 'record')
  assert.deepEqual(failed.saved, ['C1'])
  assert.deepEqual(acceptanceCoverage(run, space)[0].independent, [2])
})

test('an unseen failure cannot trigger early revision or override a question for the user', () => {
  const { run, space, measure } = fixture()
  run.comparisons = [measure('private-old', 'fail')]
  recordResults(run, space)
  const question = { id: 'C1', status: 'clarify', reason: '需要用户确认优先级', proofIds: [] }
  const unseen = assessConditions(run, space, [question], 'revise', 0)
  assert.match(unseen.error!, /先查看结果/)
  assert.equal(space.conditions[0].status, 'missing')
  assert.deepEqual(assessConditions(run, space, [question], 'record').saved, ['C1'])
  assert.equal(space.conditions[0].status, 'clarify')
})

test('a passing replay stays linked but cannot establish independent behavior', () => {
  const { run, space, measure } = fixture()
  run.comparisons = [measure('private-old', 'pass')]
  recordResults(run, space)
  const [replay] = proofIndex(run, space)
  assert.deepEqual(replay.conditionIds, ['C1'])
  assert.deepEqual(replay.usableFor, [])
  const result = assessConditions(run, space, [opinion('C1', 'passed', replay.id)], 'record')
  assert.match(result.error!, /独立任务/)
  assert.deepEqual(acceptanceCoverage(run, space)[0].independent, [])
})

test('public regressions, disputed checks and execution errors cannot refute a condition', () => {
  const { run, space, measure } = fixture()
  const disputed = measure('private-disputed', 'fail')
  disputed.review!.status = 'revise'
  run.comparisons = [
    { ...measure('public', 'fail'), kind: 'regression' },
    disputed,
    { ...measure('private-error', 'fail'), error: 'interrupted' },
  ]
  recordResults(run, space)
  assert.ok(proofIndex(run, space).every((proof) => !proof.usableFor.length))
})

test('a failed combined replay leaves attribution to the evaluator', () => {
  const { run, space, measure } = fixture()
  run.comparisons = [measure('private-old', 'fail', 2), { ...measure('private-new', 'pass'), source: 'user' }]
  recordResults(run, space)
  const [replay, fresh] = proofIndex(run, space)
  const results = [opinion('C1', 'passed', fresh.id), opinion('C2', 'failed', replay.id)]
  assert.deepEqual(assessConditions(run, space, results, 'complete'), { saved: ['C1', 'C2'], pending: [] })
  assert.deepEqual(
    space.conditions.map((c) => c.status),
    ['passed', 'failed'],
  )
})

test('withdrawing attribution reopens a separate pass until the same failure is located', () => {
  const { run, space, measure } = fixture()
  run.comparisons = [measure('combined', 'fail', 2), { ...measure('new', 'pass'), source: 'user' }]
  recordResults(run, space)
  const ok = opinion('C1', 'passed', 'V2P2')
  const defect = opinion('C2', 'failed', 'V2P1')
  const uncertain = { ...defect, status: 'unverified' }
  assert.deepEqual(assessConditions(run, space, [ok, uncertain], 'record').saved, ['C2'])
  assert.deepEqual(assessConditions(run, space, [defect, ok], 'record').pending, [])
  const resumed: Run = JSON.parse(JSON.stringify(run))
  const active = workspace(resumed, false)
  const correction = assessConditions(resumed, active, [uncertain], 'record')
  assert.deepEqual(correction.saved, ['C2'])
  assert.deepEqual(correction.pending, ['C1'])
  assert.match(correction.error!, /C1 有未通过/)
  assert.equal(active.conditions[0].reason, undefined)
  assert.equal(active.conditions[1].status, 'unverified')
  assert.deepEqual(assessConditions(resumed, active, [ok, defect], 'complete').pending, [])
  const rejected = assessConditions(resumed, active, [{ ...defect, proofIds: ['invalid'] }], 'complete')
  assert.deepEqual(rejected.pending, ['C1', 'C2'])
  assert.equal(resumed.comparisons![0].candidateVerdict!.status, 'fail')
  assert.equal(
    resultSummary(resumed.comparisons!, 'independent', acceptanceCoverage(resumed, active)).decision,
    'review',
  )
})

test('reselecting a reviewed version retains private preparation without rewriting the locked assessment', async (t) => {
  const { run, space, measure } = fixture()
  run.comparisons = [measure('private-old', 'fail')]
  recordResults(run, space)
  assessConditions(run, space, [opinion('C1', 'failed', 'V2P1')], 'record')
  space.notes.push('prior note')
  space.status = 'completed'
  assert.ok(requestRevision(run))
  const archived = JSON.stringify(run.rounds![0])

  await prepareAcceptance({
    run,
    request: { model: { model: 'fixture', apiKey: 'offline-key', baseUrl: '' }, signal: t.signal },
    log: () => {},
    async session({ tools }) {
      const call = (name: string, args: Record<string, unknown>) =>
        tools.find((tool) => tool.name === name)!.execute(args)
      await call('save_note', { note: 'private-prep' })
      await call('save_evaluation_file', { name: 'prep.csv', content: 'id,quantity\n00072,9' })
      await call('add_conditions', {
        conditions: [{ requirement: '按类型分流', description: 'new', method: 'read', kind: 'artifact' }],
      })
      await call('submit_assessment', { summary: 'private-summary' })
    },
  })
  const file = run.acceptance!.resources!.files[0]
  const resumed: Run = JSON.parse(JSON.stringify(run))
  resumed.comparisons = [measure('private-old', 'fail')]
  const foreign = structuredClone(resumed)
  foreign.acceptance!.resources!.projectId = 'other'
  const isolated = workspace(foreign, false)
  assert.equal(evaluationFile(isolated, file.id), undefined)
  assert.deepEqual(isolated.notes, ['prior note'])
  const restored = workspace(resumed, false)
  assert.equal(restored.status, 'completed')
  assert.deepEqual(restored.notes, ['prior note', 'private-prep', 'private-summary'])
  assert.equal(evaluationFile(restored, file.id)?.content, file.content)
  assert.deepEqual(restored.conditions, space.conditions)
  assert.deepEqual(restored.proofs, space.proofs)
  assert.equal(JSON.stringify(resumed.rounds![0]), archived)
})
