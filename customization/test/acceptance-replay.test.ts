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
import { requestRevision, revisionOptions } from '../src/review-round.ts'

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
      candidate: { output: 'private-answer', durationMs: 1, skillRead: true },
      candidateVerdict: { status, reason: 'private-verdict' },
    }
  }
  return { run, space, measure }
}

function opinion(id: string, status: 'passed' | 'failed', proof: string) {
  return { id, status, proofIds: [proof], reason: 'private-assessment' }
}

test('restoring a review rebinds controls to the grader and diagnostic replays to the actual execution', () => {
  const { run, space, measure } = fixture()
  const row = measure('private', 'pass')
  row.executionIds = { candidate: 'execution' }
  row.grading = { version: 'g1', status: 'validated', methods: [], checks: [] }
  space.resources = {
    projectId: run.id, runId: run.id, spaceId: space.id,
    sources: [], evidence: [], findings: [], jobs: [], methods: [], files: [],
    diagnostics: [{ comparison: 1, version: 'g1', at: 1, checks: [], tests: [], status: 'validated' }],
    applications: [{
      id: 'grader', version: 1, at: 1, result: 'completed',
      replay: { comparison: 1, version: 'g1', executionId: 'execution', answerDigest: 'answer', outcomes: [] },
    }],
  }
  run.rounds = [{ candidate: 2, comparisons: [row], acceptance: space, feedback: 'review', at: 1 }]
  delete run.acceptance
  function restore(candidate: number, version: string, execution: string) {
    const current = structuredClone(run)
    current.selectedAttempt = candidate
    current.comparisons = [
      { ...measure('new', 'pass'), kind: 'development' },
      { ...row, grading: { ...row.grading!, version }, executionIds: { candidate: execution } },
    ]
    const resources = workspace(current, false).resources!
    return [resources.diagnostics?.[0]?.comparison, resources.applications[0]?.replay?.comparison]
  }
  assert.deepEqual(restore(2, 'g1', 'execution'), [2, 2])
  assert.deepEqual(restore(2, 'g1', 'other'), [2, undefined])
  assert.deepEqual(restore(2, 'g2', 'execution'), [undefined, undefined])
  assert.deepEqual(restore(3, 'g1', 'execution'), [undefined, undefined])
  assert.equal(space.resources.diagnostics![0].comparison, 1)
  assert.equal(space.resources.applications[0].replay!.comparison, 1)
})

test('independent coverage includes fixed requirements even when only one rule has a novel branch', () => {
  const { run, space, measure } = fixture()
  const mixed = measure('private-mixed', 'pass', 2)
  mixed.source = 'agent'
  mixed.review!.novelCoverage = [conditionTitle(space.conditions[1])]
  run.comparisons = [mixed]
  space.cases.push({ id: 'T1', purpose: 'mixed', conditionIds: ['C1', 'C2'], draft: {}, comparison: 1 })
  recordResults(run, space)
  const [proof] = proofIndex(run, space)
  assert.deepEqual(proof.conditionIds, ['C1', 'C2'])
  assert.deepEqual(proof.independentFor, ['C1', 'C2'])
  assert.deepEqual(proof.novelFor, ['C2'])
  assert.deepEqual(proof.usableFor, ['C1', 'C2'])
  const result = assessConditions(
    run,
    space,
    [opinion('C1', 'passed', proof.id), opinion('C2', 'passed', proof.id)],
    'record',
  )
  assert.deepEqual(result.saved, ['C1', 'C2'])
  assert.deepEqual(result.pending, [])
  const coverage = acceptanceCoverage(run, space)
  assert.deepEqual(
    coverage.map((c) => c.checks),
    [[1], [1]],
  )
  assert.deepEqual(
    coverage.map((c) => c.independent),
    [[1], [1]],
  )
  mixed.candidateVerdict!.status = 'fail'
  space.proofs[0].status = 'fail'
  assert.deepEqual(proofIndex(run, space)[0].usableFor, [])
  assert.deepEqual(proofIndex(run, space)[0].unresolvedFor, ['C1', 'C2'])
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
          row.review!.novelCoverage = [requirements.at(-1)!]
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
  const { proof } = second as { proof: ReturnType<typeof proofIndex>[number] }
  assert.deepEqual(proof.novelFor, ['C2'])
  assert.deepEqual(proof.independentFor, ['C1', 'C2'])
  assert.deepEqual(proof.usableFor, ['C1', 'C2'])
  assert.deepEqual(
    proofIndex(resumed, resumed.acceptance!).map((p) => p.independentFor),
    [['C1', 'C2'], ['C1', 'C2']],
  )
})

test('ending exploration and judging the same evidence are separate decisions', () => {
  const { run, space, measure } = fixture()
  const row = measure('private', 'pass', 2)
  row.source = 'agent'
  row.original = { output: 'before', durationMs: 1, skillRead: false }
  row.originalVerdict = { status: 'fail', reason: 'original missed the requirement' }
  row.review!.novelCoverage = []
  run.comparisons = [row]
  space.cases.push({ id: 'T1', purpose: 'private', conditionIds: ['C1', 'C2'], draft: {}, comparison: 1 })
  recordResults(run, space)
  const stopReason = '已核对全部约定的格式。'
  const item = { ...opinion('C1', 'passed', 'V2P1'), stopReason }
  const other = opinion('C2', 'passed', 'V2P1')
  for (const status of ['passed', 'unverified']) {
    const saved = assessConditions(run, space, [{ ...item, status }, other], 'complete')
    assert.equal(saved.error, undefined)
    assert.equal(space.conditions[0].stopReason, stopReason)
    const coverage = acceptanceCoverage(run, space)
    assert.equal(coverage[0].status, status)
    assert.deepEqual(coverage[0].independent, [1])
    const verdict = resultSummary(run.comparisons, 'independent', coverage)
    assert.equal(verdict.decision, status === 'passed' ? 'adopt' : 'no_selection')
  }
  assert.ok(assessConditions(run, space, [{ ...item, status: 'no_new_case' }], 'record').error)
})

test('stopping with known cases preserves the evidence link and reopens on a new counterexample', () => {
  const { run, space, measure } = fixture()
  const limited = { ...opinion('C1', 'passed', 'V2P1'), status: 'unverified', stopReason: '不再补测' }
  run.comparisons = [measure('private-old', 'pass')]
  recordResults(run, space)
  assert.match(assessConditions(run, space, [{ ...limited, stopReason: ' ' }], 'record').error!, /非空/)
  assert.match(assessConditions(run, space, [{ ...limited, id: 'C2' }], 'record').error!, /未关联/)
  assert.deepEqual(assessConditions(run, space, [limited], 'record').saved, ['C1'])
  const restored: Run = JSON.parse(JSON.stringify(run))
  const active = workspace(restored, false)
  assert.equal(assessConditions(restored, active, [], 'revise').error, undefined)
  assert.equal(active.conditions[0].stopReason, '不再补测')
  restored.comparisons!.push(measure('private-failing-replay', 'fail'))
  recordResults(restored, active)
  const outcome = assessConditions(restored, active, [], 'complete')
  assert.match(outcome.error!, /C1 .*反例/)
  assert.deepEqual(outcome.pending, ['C1', 'C2'])
  assert.equal(active.conditions[0].stopReason, undefined)
  assert.deepEqual(assessConditions(restored, active, [opinion('C1', 'failed', 'V2P2')], 'revise').saved, [
    'C1',
  ])
  assert.equal(active.conditions[0].status, 'failed')
})

test('a later inspection can cite the same calculation without changing the measured failure scope', () => {
  const { run, space, measure } = fixture()
  run.comparisons = [measure('old', 'pass'), measure('counterexample', 'fail'), measure('other', 'pass')]
  recordResults(run, space)
  const observation = { at: 1, summary: 'checked answer', comparison: 1, conditionIds: ['C2'] }
  space.proofs.push(
    { ...observation, id: 'read', kind: 'inspect_execution', status: 'uncertain' },
    { ...observation, id: 'calc', kind: 'verify_python', status: 'pass' },
    { ...observation, id: 'other', kind: 'verify_python', status: 'pass', comparison: 3 },
  )
  const known = {
    id: 'C2',
    status: 'unverified',
    stopReason: '不再补测',
    reason: '已有答案',
    proofIds: ['read', 'calc'],
  }
  for (const proofIds of [['calc'], ['read', 'other']])
    assert.ok(assessConditions(run, space, [{ ...known, status: 'passed', proofIds }], 'record').error)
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
  assert.equal(assessConditions(resumed, active, [], 'revise').error, undefined)
  assert.equal(active.conditions[1].stopReason, known.stopReason)
  assert.deepEqual(proofIndex(resumed, active)[1].failedFor, ['C1'])
  assert.deepEqual(proofIndex(resumed, active).at(-1)?.failedFor, [])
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
    const known = {
      id: 'C2',
      status: 'unverified',
      stopReason: '不再补测',
      reason: '已核对答卷',
      proofIds: [id],
    }
    assert.ok(assessConditions(run, space, [{ ...known, status: 'passed' }], 'record').error)
    assert.equal(space.conditions[1].stopReason, undefined)
    const reported = assessConditions(run, space, [opinion('C2', 'failed', id)], 'record')
    assert.match(reported.error!, /没有失败证据/)
    assert.deepEqual(acceptanceCoverage(run, space)[1].independent, [])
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
  space.status = 'completed'
  assert.equal(requestRevision(run), false)
  space.revision = [{ id: 'C1', cause: 'format' }]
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
  const previous = measure('private-old', 'pass')
  previous.review!.novelCoverage = [...previous.review!.covers!]
  run.comparisons = [previous]
  recordResults(run, space)
  const [replay] = proofIndex(run, space)
  assert.deepEqual(replay.conditionIds, ['C1'])
  assert.deepEqual(replay.usableFor, [])
  assert.deepEqual(replay.novelFor, [])
  const result = assessConditions(run, space, [opinion('C1', 'passed', replay.id)], 'record')
  assert.match(result.error!, /独立任务/)
  assert.deepEqual(acceptanceCoverage(run, space)[0].independent, [])
})

test('a reviewed private input without a completed measurement gives no independent coverage', () => {
  const { run, space, measure } = fixture()
  const row = measure('private', 'pass')
  row.source = 'user'
  row.error = 'interrupted'
  run.comparisons = [row]
  recordResults(run, space)
  const [proof] = proofIndex(run, space)
  assert.deepEqual(proof.conditionIds, ['C1'])
  assert.deepEqual(proof.independentFor, [])
  assert.deepEqual(proof.usableFor, [])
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

test('a combined score cannot be converted into a localized defect by an opinion', () => {
  const { run, space, measure } = fixture()
  run.comparisons = [measure('private-old', 'fail', 2), { ...measure('private-new', 'pass'), source: 'user' }]
  recordResults(run, space)
  const [replay, fresh] = proofIndex(run, space)
  const results = [opinion('C1', 'passed', fresh.id), opinion('C2', 'failed', replay.id)]
  assert.deepEqual(assessConditions(run, space, results, 'complete').pending, ['C1', 'C2'])
  assert.deepEqual(proofIndex(run, space)[0].failedFor, [])
  // Even a previously persisted attribution must be checked against the observations.
  Object.assign(space.conditions[1], { ...results[1], proofIds: [space.proofs[0].id] })
  assert.deepEqual(revisionOptions(run), [])
  assert.deepEqual(assessConditions(run, space, [], 'complete').pending, ['C1', 'C2'])
})

test('a compound failure is localized by findings, and losing them reopens affected opinions', () => {
  const { run, space, measure } = fixture()
  run.comparisons = [measure('combined', 'fail', 2), { ...measure('new', 'pass'), source: 'user' }]
  recordResults(run, space)
  const ok = opinion('C1', 'passed', 'V2P2')
  const defect = opinion('C2', 'failed', 'V2P1')
  const uncertain = { ...defect, status: 'unverified' }
  assert.deepEqual(assessConditions(run, space, [ok, uncertain], 'record').saved, ['C2'])
  const findings = space.conditions.map((c) => ({
    requirement: conditionTitle(c),
    status: c.id === 'C1' ? ('pass' as const) : ('fail' as const),
    reason: 'checked',
  }))
  run.comparisons[0].candidateVerdict!.findings = findings
  assert.deepEqual(assessConditions(run, space, [defect, ok], 'record').pending, [])
  const resumed: Run = JSON.parse(JSON.stringify(run))
  const active = workspace(resumed, false)
  delete resumed.comparisons![0].candidateVerdict!.findings
  const correction = assessConditions(resumed, active, [uncertain], 'record')
  assert.deepEqual(correction.saved, ['C2'])
  assert.deepEqual(correction.pending, ['C1'])
  assert.match(correction.error!, /C1 有未通过/)
  assert.equal(active.conditions[0].reason, undefined)
  assert.equal(active.conditions[1].status, 'unverified')
  resumed.comparisons![0].candidateVerdict!.findings = findings
  assert.deepEqual(assessConditions(resumed, active, [ok, defect], 'complete').pending, [])
  const rejected = assessConditions(resumed, active, [{ ...defect, proofIds: ['invalid'] }], 'complete')
  assert.deepEqual(rejected.pending, ['C2'])
  assert.equal(resumed.comparisons![0].candidateVerdict!.status, 'fail')
  assert.equal(
    resultSummary(resumed.comparisons!, 'independent', acceptanceCoverage(resumed, active)).decision,
    'no_selection',
  )
})

test('reselecting a reviewed version retains private preparation without rewriting the locked assessment', async (t) => {
  const { run, space, measure } = fixture()
  run.comparisons = [measure('private-old', 'fail')]
  recordResults(run, space)
  assessConditions(run, space, [opinion('C1', 'failed', 'V2P1')], 'record')
  space.notes.push('prior note')
  space.status = 'completed'
  space.revision = [{ id: 'C1', cause: 'incorrect' }]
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
