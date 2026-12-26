import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Comparison, Run } from '../contract.ts'
import { conditionTitle, type AcceptanceCondition } from '../src/acceptance-contract.ts'
import { addConditions, assessConditions, recordResults, workspace } from '../src/acceptance-evidence.ts'
import { verifyAcceptance } from '../src/acceptance.ts'
import { dispatchTool } from '../src/session-tools.ts'
import { recoveryAdvice } from '../src/acceptance/recovery/index.ts'

function fixture(kind: AcceptanceCondition['kind'] = 'behavior') {
  const run: Run = {
    id: 'run', title: 'synthetic', createdAt: 1, updatedAt: 1, mode: 'offline',
    stage: 'validating', planner: 'fixture', actor: 'fixture', harnessVersion: '1', activities: [],
    selectedAttempt: 1, goal: '保留编号，遵循顺序。', comparisons: [],
  }
  const space = workspace(run)
  const [condition] = addConditions(run, space, [
    { scope: 'required', kind, ...(kind === 'artifact' && { artifactScope: 'implementation' }), requirement: '保留编号', description: 'private-description', method: 'private-method' },
  ])
  if (kind === 'behavior') space.casePlan = {
    rationale: 'private-rationale',
    items: [{
      id: 'V1', purpose: 'private-purpose', capability: 'private-capability', method: 'paired',
      category: 'routine', count: 1, evidence: 'private-evidence', conditionIds: ['C1'],
    }],
  }
  function measure() {
    const row: Comparison = {
      kind: 'validation', source: 'agent', planId: 'V1', planSample: 1,
      check: { label: 'private', purpose: 'private', match: 'exact', prompt: 'private-input', expected: 'private-key' },
      review: { status: 'accept', reason: 'private', covers: [conditionTitle(condition)] },
      original: { output: 'private-original', skillRead: false, durationMs: 1 },
      candidate: { output: 'private-answer', skillRead: true, durationMs: 1 },
      originalVerdict: { status: 'pass', reason: 'private' }, candidateVerdict: { status: 'pass', reason: 'private' },
    }
    run.comparisons!.push(row)
    const comparison = run.comparisons!.length
    space.cases.push({ id: 'T' + comparison, purpose: 'private', planId: 'V1', planSample: 1, conditionIds: ['C1'], draft: {}, comparison })
    recordResults(run, space)
    return row
  }
  return { run, space, condition, measure }
}

test('advice targets only missing work, survives restart, and requires no fixed number of attempts', () => {
  const { run, space } = fixture()
  const opinion = { id: 'C1', status: 'unverified', reason: 'private-reason' }
  assessConditions(run, space, [opinion], 'complete')
  const saved = structuredClone(space.conditions)
  const advice = recoveryAdvice(run, space)!
  assert.equal(advice.noProgress, false)
  assert.equal(advice.next.action, 'collect_evidence')
  assert.equal(advice.recovery[0].tool, 'run_probe')
  assert.deepEqual(advice.recovery[0].args, { planId: 'V1', sample: 1, conditionIds: ['C1'] })
  assert.doesNotMatch(JSON.stringify(advice), /private/)
  assert.deepEqual(space.conditions, saved)
  assert.deepEqual(run.comparisons, [])
  const resumed: Run = JSON.parse(JSON.stringify(run))
  const restored = resumed.acceptance!
  assessConditions(resumed, restored, [{ ...opinion, reason: '改写同一意见' }], 'complete')
  assert.equal(recoveryAdvice(resumed, restored)?.noProgress, true)
  assert.equal(recoveryAdvice(resumed, restored, '无法再取得允许使用的新样本'), undefined)
  assert.equal(restored.conditions[0].status, 'unverified')
  assert.equal(restored.recoveryKey, undefined)
})

test('confirmed first measurements are retained when a later sample or stability evidence is missing', () => {
  const { run, space, measure } = fixture()
  space.casePlan!.items[0].count = 2
  measure()
  const result = assessConditions(run, space, [{ id: 'C1', status: 'passed', reason: '已核对', proofIds: ['V1P1'] }], 'complete')
  assert.equal(result.error, undefined)
  const saved = structuredClone(space.proofs)
  assert.equal(recoveryAdvice(run, space)?.recovery[0].args.sample, 2)
  space.casePlan!.items[0].count = 1
  space.casePlan!.items[0].repeats = 3
  const advice = recoveryAdvice(run, space)!
  assert.equal(advice.recovery[0].tool, 'repeat_probe')
  assert.deepEqual(advice.recovery[0].args, { comparison: 1, total: 3 })
  assert.deepEqual(space.proofs, saved)
  assert.equal(run.comparisons!.length, 1)
  assert.equal(space.conditions[0].status, 'passed')
})

test('a disputed criterion is surfaced once and stops re-prompting once reassessment is recorded', () => {
  const { run, space, measure } = fixture()
  const row = measure()
  row.candidateVerdict = { status: 'uncertain', reason: 'private', invalidCriterion: 'private' }
  space.proofs[0].status = 'uncertain'
  const advise = () => recoveryAdvice(run, space)
  const initial = advise()!
  assert.equal(initial.next.action, 'resolve_dispute')
  assert.equal(initial.recovery[0].tool, 'acceptance_state')
  assert.deepEqual(initial.recovery[0].args, { proofId: 'V1P1' })
  row.reassessment = { outcome: 'unresolved', reason: 'private' }
  assert.equal(advise(), undefined)
  row.reassessment.outcome = 'invalid'
  const withdrawn = advise()!
  assert.equal(withdrawn.next.action, 'resolve_dispute')
  assert.equal(withdrawn.recovery[0].tool, 'run_probe')
  assert.equal(row.originalVerdict?.status, 'pass')
  assert.equal(row.candidateVerdict.status, 'uncertain')
  assert.doesNotMatch(JSON.stringify(withdrawn), /private/)
})

test('execution gaps reuse the selected answer and stop when no readable record exists', () => {
  const { run, space, measure, condition } = fixture('execution')
  condition.status = 'error'
  condition.reason = '缺失执行回执'
  assert.equal(recoveryAdvice(run, space), undefined)
  const row = measure()
  const advice = recoveryAdvice(run, space)!
  assert.equal(advice.next.action, 'repair_execution')
  assert.equal(advice.recovery[0].tool, 'inspect_records')
  assert.deepEqual(advice.recovery[0].args, { comparison: 1, conditionIds: ['C1'] })
  row.kind = 'development'
  row.candidate!.environment = { id: 'private-profile', digest: 'private-digest', components: [] }
  const publicAdvice = recoveryAdvice(run, space)!
  assert.equal(publicAdvice.recovery[0].tool, 'inspect_records')
  assert.doesNotMatch(JSON.stringify(publicAdvice), /private/)
  condition.stopReason = '执行回执未记录读取内容'
  assert.equal(recoveryAdvice(run, space), undefined)
})

test('only a previously uncited counterexample needs inspection, without collecting more answers', () => {
  const { run, space, measure } = fixture()
  const row = measure()
  row.candidateVerdict!.status = 'fail'
  space.proofs[0].status = 'fail'
  const advice = recoveryAdvice(run, space)!
  assert.equal(advice.recovery[0].tool, 'acceptance_state')
  assert.deepEqual(advice.recovery[0].args, { proofId: 'V1P1' })
  assessConditions(run, space, [{ id: 'C1', status: 'failed', reason: '已定位', proofIds: ['V1P1'] }], 'complete')
  assert.equal(recoveryAdvice(run, space), undefined)
})

test('a repeated final opinion records no progress and cannot implicitly end testing', () => {
  const { run, space } = fixture('artifact')
  const opinion = { id: 'C1', status: 'unverified', reason: '当前文件不能核实运行时内容。' }
  assessConditions(run, space, [opinion], 'complete')
  assert.equal(recoveryAdvice(run, space)?.recovery[0].tool, 'inspect_component')
  assessConditions(run, space, [], 'complete')
  assert.equal(recoveryAdvice(run, space)?.noProgress, true)
  assert.equal(space.conditions[0].status, 'unverified')
  assert.equal(space.conditions[0].stopReason, undefined)
  assert.equal(recoveryAdvice(run, space, opinion.reason), undefined)
  const planned = fixture()
  assessConditions(planned.run, planned.space, [opinion], 'complete')
  assert.equal(recoveryAdvice(planned.run, planned.space)?.noProgress, false)
  assert.equal(recoveryAdvice(planned.run, planned.space)?.noProgress, true)
  assert.equal(planned.space.conditions[0].stopReason, undefined)
  assert.equal(planned.space.casePlan?.stopReason, undefined)
})

test('inaccessible implementation and absent author research are limitations, not requests to gather again', () => {
  const { run, space, condition } = fixture('artifact')
  condition.artifactScope = 'internal'
  condition.reason = '无法检查底座内部实现。'
  assert.equal(recoveryAdvice(run, space), undefined)
  const research = fixture('research')
  research.condition.reason = '没有已留存的浏览记录。'
  assert.equal(recoveryAdvice(research.run, research.space), undefined)
})

test('final submission commits honest limitations without bouncing via recoveryAdvice', async () => {
  const { run, space } = fixture('artifact')
  run.policy = 'independent'
  run.deliveryReview = true
  run.skills = [{ name: 'fixture', summary: 'fixture', markdown: 'fixture' }]
  addConditions(run, space, [
    { scope: 'required', kind: 'artifact', artifactScope: 'implementation', requirement: '遵循顺序', description: 'private-order', method: 'private-method' },
  ])
  const reason = '保留的文件不包含底座执行时的编号处理。'
  const log: string[] = []
  await verifyAcceptance({
    run,
    request: { signal: new AbortController().signal, model: { model: 'fixture', baseUrl: '', apiKey: 'offline-key' } },
    log: message => log.push(message),
    session: async session => {
      const call = async (name: string, args: Record<string, unknown>) => {
        session.onModelActivity?.('started')
        session.onModelActivity?.('completed')
        const response = await dispatchTool(session, { kind: 'tool', name, args })
        return JSON.parse(response.output)
      }
      const { proof } = await call('inspect_component', { component: 'fixture', conditionIds: ['C2'] })
      await call('submit_assessment', {
        findings: [], limitations: [reason], disputes: [],
        results: [
          { id: 'C1', status: 'unverified', reason, stopReason: reason },
          { id: 'C2', status: 'passed', reason: '已查阅', proofIds: [proof.id] },
        ],
      })
      assert.equal(session.isDone(), true)
    },
  }, {
    async execute() { assert.fail('unexpected new answer') },
    async checkIndependent() { return assert.fail('unexpected new review') },
  })
  assert.deepEqual(space.conditions.map(c => c.status), ['unverified', 'passed'])
  assert.equal(space.conditions[0].stopReason, reason)
  assert.equal(space.proofs.length, 1)
  assert.doesNotMatch(log.join(' '), /private/)
})

test('replacement requests only missing evidence unless the plan requires a joint observation', () => {
  const { run, space, measure } = fixture()
  addConditions(run, space, [
    { scope: 'required', kind: 'behavior', requirement: '遵循顺序', description: 'private-order', method: 'private-method' },
  ])
  const group = space.casePlan!.items[0]
  group.conditionIds = ['C1', 'C2']
  measure()
  const verdict = assessConditions(run, space, [
    { id: 'C1', status: 'passed', proofIds: ['V1P1'], reason: '已核对' },
    { id: 'C2', status: 'missing', reason: '顺序未验证' },
  ], 'complete')
  assert.equal(verdict.error, undefined)
  const split = recoveryAdvice(run, space)!
  assert.deepEqual(split.recovery.map(r => r.conditionId), ['C2'])
  assert.deepEqual(split.recovery[0].args, { planId: 'V1', sample: 1, conditionIds: ['C2'] })
  assert.equal(split.recovery[0].tool, 'run_probe')
  group.together = true
  const joint = recoveryAdvice(run, space)!
  assert.deepEqual(joint.recovery[0].args, { planId: 'V1', sample: 1, conditionIds: ['C1', 'C2'] })
  assert.equal(joint.noProgress, false)
})

test('a new observation reopens the opportunity to check, reading it again does not', () => {
  const { run, space } = fixture('artifact')
  assessConditions(run, space, [{ id: 'C1', status: 'unverified', reason: '现有记录看不到具体内容。' }], 'complete')
  assert.equal(recoveryAdvice(run, space)?.noProgress, false)
  const evidence = {
    id: 'probe', at: 1, kind: 'recompute_records', status: 'pass' as const, conditionIds: ['C1'],
    summary: 'private', detail: 'private-analysis',
  }
  space.proofs.push(evidence)
  assert.equal(recoveryAdvice(run, space)?.noProgress, false)
  assert.equal(space.conditions[0].stopReason, undefined)
  space.proofs.push({ ...evidence, id: 'duplicate', at: 2 })
  assert.equal(recoveryAdvice(run, space)?.noProgress, true)
  assert.equal(space.conditions[0].stopReason, undefined)
})

test('all usable execution records and pending sample groups are offered without choosing one', () => {
  const task = fixture('execution')
  task.measure()
  task.measure()
  assert.deepEqual(recoveryAdvice(task.run, task.space)?.recovery.map(r => r.args.comparison), [1, 2])
  const { run, space } = fixture()
  space.casePlan!.items.push({ ...space.casePlan!.items[0], id: 'V2' })
  assert.deepEqual(recoveryAdvice(run, space)?.recovery.map(r => r.args.planId), ['V1', 'V2'])
  assert.equal(run.comparisons!.length, 0)
})

test('a stop does not hide any uncited failures', () => {
  const { run, space, measure } = fixture()
  for (const [index, row] of [measure(), measure()].entries()) {
    row.check.prompt += index
    row.candidateVerdict!.status = 'fail'
    space.proofs[index].status = 'fail'
  }
  const advice = recoveryAdvice(run, space, 'no more cases')
  assert.deepEqual(advice?.recovery.map(r => r.args.proofId), ['V1P1', 'V1P2'])
})
