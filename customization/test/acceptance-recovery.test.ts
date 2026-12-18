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
  const space = workspace(run, false)
  const [condition] = addConditions(run, space, [
    { kind, requirement: '保留编号', description: 'private-description', method: 'private-method' },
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
    space.cases.push({ id: 'T1', purpose: 'private', planId: 'V1', planSample: 1, conditionIds: ['C1'], draft: {}, comparison: 1 })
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
  assert.equal(advice.recovery[0].tool, 'run_case')
  assert.deepEqual(advice.recovery[0].args, { planId: 'V1', sample: 1, conditionIds: ['C1'] })
  assert.doesNotMatch(JSON.stringify(advice), /private/)
  assert.deepEqual(space.conditions, saved)
  assert.deepEqual(run.comparisons, [])
  const resumed: Run = JSON.parse(JSON.stringify(run))
  const restored = resumed.acceptance!
  assessConditions(resumed, restored, [{ ...opinion, reason: '改写同一意见' }], 'complete')
  assert.equal(recoveryAdvice(resumed, restored)?.noProgress, true)
  restored.cases.push({ id: 'T2', purpose: 'private', planId: 'V1', planSample: 1, conditionIds: ['C1'], draft: {} })
  const draft = recoveryAdvice(resumed, restored)!
  assert.equal(draft.noProgress, false)
  assert.equal(draft.recovery[0].tool, 'inspect_case')
  assert.deepEqual(draft.recovery[0].args, { case: 'T2' })
  assert.equal(recoveryAdvice(resumed, restored, '无法再取得允许使用的新样本'), undefined)
  assert.equal(restored.conditions[0].status, 'unverified')
  assert.equal(restored.recoveryKey, undefined)
})

test('a pending reserved input is resumed by its own index, with no access to its draft', () => {
  const { run, space } = fixture()
  space.casePlan!.items[0].reservedInputs = [2]
  run.pendingReviews = [2]
  const advice = recoveryAdvice(run, space)!
  assert.equal(advice.recovery[0].tool, 'review_reserved')
  assert.deepEqual(advice.recovery[0].args, { index: 2 })
  run.reservedDrafts = [{}, { reviewAttempt: {
    identity: 'private', revision: 1, fields: { body: 'private-prompt' }, seen: [], stopped: true,
    issue: { code: 'invalid', path: 'private', error: 'private-error' },
  } }]
  assert.equal(recoveryAdvice(run, space), undefined)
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
  assert.equal(advice.recovery[0].tool, 'repeat_case')
  assert.deepEqual(advice.recovery[0].args, { comparison: 1, total: 3 })
  assert.deepEqual(space.proofs, saved)
  assert.equal(run.comparisons!.length, 1)
  assert.equal(space.conditions[0].status, 'passed')
})

test('a disputed criterion is resumed once, never reissued after a ruling, and replaced only if withdrawn', () => {
  const { run, space, measure } = fixture()
  const row = measure()
  row.candidateVerdict = { status: 'uncertain', reason: 'private', invalidCriterion: 'private' }
  space.proofs[0].status = 'uncertain'
  const advise = () => recoveryAdvice(run, space)
  const initial = advise()!
  assert.equal(initial.next.action, 'resolve_dispute')
  assert.equal(initial.recovery[0].tool, 'challenge_criterion')
  assert.deepEqual(initial.recovery[0].args, { comparison: 1, kind: 'criterion' })
  row.reassessment = { outcome: 'unresolved', reason: 'private', pendingRuling: true }
  assert.deepEqual(advise()!.recovery[0].args, { comparison: 1 })
  delete row.reassessment.pendingRuling
  assert.equal(advise(), undefined)
  row.reassessment.outcome = 'invalid'
  const withdrawn = advise()!
  assert.equal(withdrawn.next.action, 'resolve_dispute')
  assert.equal(withdrawn.recovery[0].tool, 'run_case')
  assert.match(withdrawn.recovery[0].reason, /replacementReason/)
  assert.equal(row.originalVerdict?.status, 'pass')
  assert.equal(row.candidateVerdict.status, 'uncertain')
  assert.doesNotMatch(JSON.stringify(withdrawn), /private/)
})

test('diagnostic disagreement directs the reviewer to a paired grade check, never to speculative user feedback', () => {
  const { run, space, measure } = fixture()
  const row = measure()
  space.proofs.push({
    id: 'diagnostic', kind: 'verify_python', at: 2, comparison: 1,
    status: 'fail', summary: 'private', conditionIds: ['C1'],
  })
  assessConditions(run, space, [{ id: 'C1', status: 'clarify', reason: 'private' }], 'complete')
  const advice = recoveryAdvice(run, space)!
  assert.equal(advice.next.owner, 'evaluator')
  assert.equal(advice.next.action, 'resolve_dispute')
  assert.deepEqual(advice.recovery[0].args, { comparison: 1, kind: 'grade' })
  assert.equal(recoveryAdvice(run, space, '复核所需原始回执不可用'), undefined)
  delete row.original
  assert.equal(recoveryAdvice(run, space), undefined)
})

test('execution gaps reuse the selected answer and stop when no readable record exists', () => {
  const { run, space, measure, condition } = fixture('execution')
  condition.status = 'error'
  condition.reason = '缺失执行回执'
  assert.equal(recoveryAdvice(run, space), undefined)
  const row = measure()
  const advice = recoveryAdvice(run, space)!
  assert.equal(advice.next.action, 'repair_execution')
  assert.equal(advice.recovery[0].tool, 'inspect_execution')
  assert.deepEqual(advice.recovery[0].args, { comparison: 1, conditionIds: ['C1'] })
  row.sealed = true
  assert.equal(recoveryAdvice(run, space), undefined)
  delete row.sealed
  row.kind = 'development'
  row.candidate!.environment = { id: 'private-profile', digest: 'private-digest', components: [] }
  const publicAdvice = recoveryAdvice(run, space)!
  assert.match(publicAdvice.recovery[0].reason, /view=operations/)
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

test('a repeated final opinion can stop with its own reason but cannot close an unfinished plan', () => {
  const { run, space } = fixture('artifact')
  const opinion = { id: 'C1', status: 'unverified', reason: '当前文件不能核实运行时内容。' }
  assessConditions(run, space, [opinion], 'complete')
  assert.equal(recoveryAdvice(run, space)?.recovery[0].tool, 'inspect_component')
  assessConditions(run, space, [], 'complete')
  assert.equal(recoveryAdvice(run, space), undefined)
  assert.equal(space.conditions[0].status, 'unverified')
  assert.equal(space.conditions[0].stopReason, opinion.reason)
  const planned = fixture()
  assessConditions(planned.run, planned.space, [opinion], 'complete')
  assert.equal(recoveryAdvice(planned.run, planned.space)?.noProgress, false)
  assert.equal(recoveryAdvice(planned.run, planned.space)?.noProgress, true)
  assert.equal(planned.space.conditions[0].stopReason, undefined)
  assert.equal(planned.space.casePlan?.stopReason, undefined)
})

test('a sealed measurement goes to blind controls before any new answer or inspection', () => {
  const { run, space, condition, measure } = fixture()
  space.risks = [{
    id: 'H1', conditionId: 'C1', hypothesis: 'private-hypothesis', purpose: 'required', scope: 'isolated',
  }]
  const row = measure()
  delete row.original
  delete row.candidate
  delete row.originalVerdict
  delete row.candidateVerdict
  space.proofs = []
  row.review!.origins = [{
    requirement: conditionTitle(condition), method: 'original',
    records: [{ source: 'private', lines: [1], digest: 'private' }],
  }]
  row.review!.pendingEvidence = [{ code: 'missing', path: 'private', riskId: 'H1' }]
  row.grading = { status: 'validated', version: 'private-version', methods: [], checks: [] }
  row.seal = { binding: 'private-binding', risks: ['H1'], durations: {} }
  const advice = recoveryAdvice(run, space)!
  assert.equal(advice.recovery[0].tool, 'inspect_sealed')
  assert.deepEqual(advice.recovery[0].args, { comparison: 1 })
  assert.match(advice.recovery[0].reason, /complete_controls/)
  assert.doesNotMatch(JSON.stringify(advice), /private/)
  assert.equal(row.seal.binding, 'private-binding')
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

test('final submission suggests private next steps, saves siblings and stops on the same justified opinion', async () => {
  const { run, space } = fixture('artifact')
  run.skills = [{ name: 'fixture', summary: 'fixture', markdown: 'fixture' }]
  addConditions(run, space, [
    { kind: 'artifact', requirement: '遵循顺序', description: 'private-order', method: 'private-method' },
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
      const reply = await call('submit_assessment', {
        results: [
          { id: 'C1', status: 'unverified', reason },
          { id: 'C2', status: 'passed', reason: '已查阅', proofIds: [proof.id] },
        ],
      })
      assert.equal(session.isDone(), false)
      assert.deepEqual(reply.saved, ['C1', 'C2'])
      assert.deepEqual(reply.recovery.map((r: { conditionId: string }) => r.conditionId), ['C1'])
      assert.deepEqual(run.nextAction, reply.next)
      assert.doesNotMatch(JSON.stringify(reply.next), /C1|private|fixture|编号/)
      await call('submit_assessment', {})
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
    { kind: 'behavior', requirement: '遵循顺序', description: 'private-order', method: 'private-method' },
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
  assert.match(split.recovery[0].reason, /replacementReason/)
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
    id: 'probe', at: 1, kind: 'verify_python', status: 'pass' as const, conditionIds: ['C1'],
    summary: 'private', detail: 'private-analysis',
  }
  space.proofs.push(evidence)
  assert.equal(recoveryAdvice(run, space)?.noProgress, false)
  assert.equal(space.conditions[0].stopReason, undefined)
  space.proofs.push({ ...evidence, id: 'duplicate', at: 2 })
  assert.equal(recoveryAdvice(run, space), undefined)
  assert.equal(space.conditions[0].stopReason, space.conditions[0].reason)
})
