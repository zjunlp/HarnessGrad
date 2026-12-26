import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Comparison, Verdict } from '../contract.ts'
import { conditionTitle, type AcceptanceCondition, type AcceptanceSpace } from '../src/acceptance-contract.ts'
import { originalSummary, resultSummary } from '../src/decision.ts'
import type { RequirementCoverage } from '../src/evaluation-contract.ts'

const setup = { baseline: [], candidate: [{ name: 'rule', summary: 'rule', markdown: 'rule' }] }
const condition: AcceptanceCondition = {
  id: 'C1', kind: 'behavior', requirement: 'PRIVATE requirement', description: 'PRIVATE detail',
  method: 'PRIVATE method', status: 'passed',
}

function workspace(): AcceptanceSpace {
  return {
    id: 'PRIVATE', candidate: 1, startedAt: 1, updatedAt: 2, status: 'completed',
    cases: [], notes: [], conditions: [{ ...condition }], proofs: [],
    basis: { purpose: 'final', at: 1, objectives: [], tradeoffs: [], conditions: ['C1'] },
    casePlan: {
      rationale: 'PRIVATE',
      items: [{
        id: 'V1', purpose: 'PRIVATE', capability: 'PRIVATE', evidence: 'PRIVATE',
        method: 'paired', category: 'routine', count: 1, conditionIds: ['C1'],
      }],
    },
  }
}

function task(
  id = 'first', before: Verdict['status'] = 'pass', after: Verdict['status'] = 'pass',
): Comparison {
  return {
    kind: 'validation', source: 'user', planId: 'V1', planSample: 1,
    check: { label: 'PRIVATE', prompt: 'PRIVATE ' + id, expected: 'PRIVATE', match: 'exact', purpose: 'PRIVATE' },
    review: { status: 'accept', reason: 'PRIVATE', covers: [conditionTitle(condition)] },
    original: { output: 'PRIVATE original', durationMs: 1, skillRead: null },
    candidate: { output: 'PRIVATE candidate', durationMs: 2, skillRead: true },
    originalVerdict: { status: before, reason: 'PRIVATE' },
    candidateVerdict: { status: after, reason: 'PRIVATE' },
  }
}

test('a verified candidate is not a measurement of a skipped or missing baseline', () => {
  for (const method of ['selected', 'paired'] as const) {
    const acceptance = workspace()
    acceptance.casePlan!.items[0].method = method
    const row = task()
    if (method === 'selected') row.candidateOnly = true
    delete row.original
    delete row.originalVerdict
    const before = structuredClone(acceptance)
    const result = resultSummary([row], 'independent', undefined, setup, { acceptance })
    assert.equal(result.assessment.fulfillment, 'met')
    assert.equal(result.assessment.baseline, 'unverified')
    assert.equal(result.assessment.comparison, 'inconclusive')
    assert.ok(result.eligible.includes('adopt'))
    assert.ok(!result.eligible.includes('keep'))
    assert.equal(result.decision, 'no_selection')
    assert.equal(result.assessment.recommendation, 'pending')
    assert.equal(result.assessment.observations?.baseline?.first.unmeasured, 1)
    assert.equal(result.assessment.observations?.selected.first.passed, 1)
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE|建议保留/)
    assert.deepEqual(acceptance, before)
  }
})

test('a paired gain survives a separate single-side check with an unmeasured comparator', () => {
  const acceptance = workspace()
  const groups = acceptance.casePlan!.items
  groups.push({ ...groups[0], id: 'V2', method: 'selected' })
  const first = task('first', 'fail')
  const second = { ...task('second'), planId: 'V2', candidateOnly: true, original: undefined, originalVerdict: undefined }
  const result = () => resultSummary([first, second], 'independent', undefined, setup, { acceptance })
  assert.equal(result().assessment.independentGains, 1)
  assert.ok(result().eligible.includes('adopt'))
  groups[1].method = 'paired'
  assert.equal(result().assessment.fulfillment, 'met')
  assert.equal(result().assessment.baseline, 'unmet')
  assert.ok(result().eligible.includes('adopt'))
  assert.equal(result().assessment.unverifiedPairs, 1)
})

test('an unfinished discretionary group cannot veto independent evidence, while a commitment must be measured', () => {
  const acceptance = workspace()
  const plan = acceptance.casePlan!
  plan.version = 1
  const group = plan.items[0]
  Object.assign(group, { count: 2, planVersion: 1, committed: false })
  const result = () => resultSummary([task()], 'independent', undefined, setup, { acceptance })
  assert.equal(result().assessment.fulfillment, 'met')
  assert.match(result().limitations.join(''), /自拟实验/)
  group.committed = true
  group.commitmentQuote = '至少核对两个不同输入'
  assert.equal(result().assessment.fulfillment, 'unverified')
  assert.match(result().assessment.gaps!.join(''), /1 个不同输入/)
})

test('an optional exploration reports a regression and cannot conceal a hard counterexample', () => {
  const acceptance = workspace()
  const trialPlan = { rationale: 'PRIVATE', version: 1, items: [{
    ...acceptance.casePlan!.items[0], id: 'P1', category: 'exploratory' as const,
    conditionIds: undefined, committed: false, planVersion: 1,
  }] }
  const extra: Comparison = {
    ...task('extra', 'pass', 'fail'), kind: 'development', source: 'agent', planId: 'P1',
    review: { status: 'accept', reason: 'PRIVATE' },
  }
  const result = () => resultSummary([task(), extra], 'independent', undefined, setup, { acceptance, trialPlan })
  assert.equal(result().assessment.fulfillment, 'met')
  assert.equal(result().assessment.losses, 1)
  assert.ok(result().eligible.includes('adopt'))
  assert.match(result().limitations.join(''), /探索性检查.*未通过 1 项/)
  extra.review!.covers = [conditionTitle(condition)]
  assert.equal(result().assessment.fulfillment, 'unmet')
  assert.ok(!result().eligible.includes('adopt'))
  delete extra.review!.covers
  extra.source = 'user'
  assert.equal(result().assessment.fulfillment, 'unmet')
})

test('checked failures outrank uncertain findings and missing evidence while preserving each gap', () => {
  const missing: RequirementCoverage = {
    requirement: 'PRIVATE', source: 'goal', checks: [], independent: [], kinds: ['research'], status: 'missing',
  }
  const result = resultSummary([task('broken', 'pass', 'fail'), task('open', 'pass', 'uncertain')],
    'independent', [missing], setup)
  assert.equal(result.assessment.fulfillment, 'unmet')
  assert.equal(result.assessment.baseline, 'unverified')
  assert.equal(result.assessment.losses, 1)
  assert.match(result.conclusion, /任务未通过/)
  const gaps = result.assessment.gaps!.join('')
  for (const reason of [/未通过/, /尚未核实/, /缺测/]) assert.match(gaps, reason)
  assert.match(result.limitations.join(''), /退步/)
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE/)
})

test('baseline only earns keep from its own complete evidence', () => {
  const row = task('loss', 'pass', 'fail')
  const loss = resultSummary([row], 'independent', undefined, setup)
  assert.equal(loss.assessment.baseline, 'met')
  assert.ok(loss.eligible.includes('keep'))
  const inspected: RequirementCoverage = {
    requirement: 'PRIVATE', source: 'goal', checks: [], independent: [], kinds: ['artifact'], status: 'passed',
  }
  const mixed = resultSummary([row], 'independent', [inspected], setup)
  assert.equal(mixed.assessment.baseline, 'unverified')
  assert.ok(!mixed.eligible.includes('keep'))
  const original = originalSummary([], 'independent', [inspected])
  assert.equal(original.assessment.baseline, 'met')
  assert.ok(original.eligible.includes('keep'))
  const stale = task()
  delete stale.original
  assert.equal(originalSummary([stale]).assessment.baseline, 'unverified')
  assert.equal(resultSummary([stale]).assessment.gains, 0)
})

test('an observed missing mandatory artifact refutes completion despite an unfinished opinion', () => {
  const acceptance = workspace()
  acceptance.candidate = 0
  delete acceptance.casePlan
  acceptance.conditions = [{ ...condition, kind: 'artifact', status: 'missing', artifactScope: 'required' }]
  acceptance.proofs.push({
    id: 'P1', kind: 'inspect_component', at: 2, status: 'uncertain', summary: 'PRIVATE',
    artifact: { subject: 'inventory', count: 0, changed: false }, conditionIds: ['C1'],
  })
  const result = () => originalSummary([], 'independent', undefined, { acceptance })
  assert.equal(result().assessment.fulfillment, 'unmet')
  assert.doesNotMatch(JSON.stringify(result()), /PRIVATE/)
  delete acceptance.proofs[0].artifact!.count
  assert.equal(result().assessment.fulfillment, 'unverified')
})

test('a stability receipt belongs to one version and a pending extra repeat is visible', () => {
  const acceptance = workspace()
  acceptance.conditions[0].verification = 'stability'
  acceptance.casePlan!.items[0].repeats = 1
  const row = task()
  const repeat = { ...row, original: undefined, originalVerdict: undefined, executionIds: { candidate: 'repeat' } }
  row.repetitions = [repeat]
  const result = () => resultSummary([row], 'independent', undefined, setup, { acceptance })
  assert.equal(result().assessment.fulfillment, 'met')
  assert.equal(result().assessment.baseline, 'unverified')
  assert.ok(result().eligible.includes('adopt'))
  row.repeatRequests = [{ total: 2, reason: 'PRIVATE' }]
  assert.equal(result().assessment.fulfillment, 'met')
  assert.match(result().limitations.join(''), /追加/)
  repeat.candidate = { ...row.candidate!, output: 'PRIVATE wrong' }
  repeat.candidateVerdict = { status: 'fail', reason: 'PRIVATE' }
  assert.equal(result().assessment.fulfillment, 'unmet')
  assert.equal(result().assessment.observations?.selected.repeats.failed, 1)
  assert.equal(result().assessment.observations?.baseline?.repeats.failed, 0)
  assert.doesNotMatch(JSON.stringify(result()), /PRIVATE/)
})

test('the selected scope excludes extra agent repeats and permits specified checks without a comparator', () => {
  const row = task()
  delete row.original
  delete row.originalVerdict
  const extra = { ...task('extra'), kind: 'development' as const, source: 'agent' as const }
  const bad = { ...extra, candidate: { ...extra.candidate!, output: 'PRIVATE bad' },
    candidateVerdict: { status: 'fail' as const, reason: 'PRIVATE' }, executionIds: { candidate: 'second' } }
  const result = resultSummary([row, { ...extra, repetitions: [bad] }], 'specified', undefined, setup)
  assert.equal(result.assessment.fulfillment, 'met')
  assert.equal(result.assessment.baseline, 'unverified')
  assert.equal(result.checked, 1)
  assert.ok(result.eligible.includes('adopt'))
  assert.equal(result.assessment.independentGains, 0)
})

test('unverified selection goals cannot authorize a tie or an unrelated quality gain', () => {
  const acceptance = workspace()
  acceptance.basis!.objectives = ['PRIVATE other objective']
  const row = task()
  const result = () => resultSummary([row], 'independent', undefined, setup, { acceptance })
  assert.equal(result().assessment.baseline, 'met')
  assert.equal(result().assessment.fulfillment, 'met')
  assert.ok(!result().eligible.includes('adopt'))
  row.originalVerdict!.status = 'fail'
  assert.equal(result().assessment.independentGains, 1)
  assert.ok(!result().eligible.includes('adopt'))
  acceptance.basis!.objectives = [condition.requirement]
  assert.ok(result().eligible.includes('adopt'))
  acceptance.basis!.tradeoffs = ['PRIVATE unknown tradeoff']
  assert.ok(!result().eligible.includes('adopt'))
  assert.doesNotMatch(JSON.stringify(result()), /PRIVATE/)
})

test('only a completed review of the selected version can verify its registered conditions', () => {
  const acceptance = workspace()
  const candidate = task('new', 'fail')
  const result = () => resultSummary([candidate], 'independent', undefined, setup, { acceptance, selectedAttempt: 1 })
  assert.ok(result().eligible.includes('adopt'))
  acceptance.status = 'running'
  assert.equal(result().assessment.fulfillment, 'unverified')
  assert.ok(!result().eligible.includes('adopt'))
  acceptance.status = 'completed'
  acceptance.candidate = 2
  assert.equal(result().assessment.fulfillment, 'unverified')
  acceptance.candidate = 1
  acceptance.conditions.push({ ...condition, id: 'C2', kind: 'source', status: 'missing' })
  assert.equal(result().assessment.fulfillment, 'unverified')
  assert.doesNotMatch(JSON.stringify(result()), /PRIVATE/)
})

test('repair uses the actual paired result even when the task originated as a single-version trial', () => {
  const target = { ...task('target', 'fail'), kind: 'development' as const, candidateOnly: true }
  const control = { ...task('control'), kind: 'regression' as const }
  const result = resultSummary([target, control], 'repair', undefined, setup, { repairTarget: 1 })
  assert.equal(result.assessment.baseline, 'unmet')
  assert.equal(result.assessment.fulfillment, 'met')
  assert.ok(result.eligible.includes('adopt'))
})

test('public wording cannot pay for a locked improvement on a fresh pair', () => {
  const acceptance = workspace()
  acceptance.basis!.improvementIds = ['C1']
  acceptance.basis!.objectives = [condition.requirement]
  const first = { ...task('public', 'fail'), kind: 'development' as const, planId: 'P1' }
  const second = task('private')
  const result = () => resultSummary([first, second], 'independent', undefined, setup, { acceptance })
  for (const label of [conditionTitle(condition), 'Check ' + conditionTitle(condition)]) {
    first.review!.covers = [label]
    assert.equal(result().assessment.publicGains, 1)
    assert.equal(result().assessment.independentGains, 0)
    assert.ok(!result().eligible.includes('adopt'))
    assert.match(result().assessment.gaps!.join(''), /改善目标/)
  }
  second.originalVerdict!.status = 'fail'
  acceptance.proofs.push({ id: 'proof', at: 1, kind: 'comparison', summary: 'paired',
    conditionIds: ['C1'], comparison: 2, status: 'pass' })
  assert.ok(result().eligible.includes('adopt'))
  acceptance.proofs[0].conditionIds = []
  assert.ok(!result().eligible.includes('adopt'))
})

test('explicit daily use needs independent unassisted evidence even if the review omitted the trigger', () => {
  const acceptance = workspace()
  const row = task('detailed')
  const dailyRequest = '按惯例标引'
  const result = () => resultSummary([row], 'independent', undefined, setup, { acceptance, dailyRequest })
  assert.deepEqual(result().eligible, ['no_selection'])
  assert.match(result().assessment.gaps!.join(''), /日常请求/)
  row.check.prompt = dailyRequest
  assert.deepEqual(result().eligible, ['no_selection'])
  acceptance.conditions[0].dailyRequest = dailyRequest
  assert.ok(result().eligible.includes('adopt'))
})

test('each promised change requires its own paired gain even when two conditions quote one sentence', () => {
  const acceptance = workspace()
  const other = { ...condition, id: 'C2', description: 'second distinct condition' }
  acceptance.conditions.push(other)
  const basis = acceptance.basis!
  basis.conditions.push('C2')
  basis.objectives = [condition.requirement]
  acceptance.casePlan!.items.push({
    ...acceptance.casePlan!.items[0], id: 'V2', conditionIds: ['C2'],
  })
  const first = task('first', 'fail')
  const second = task('second')
  second.planId = 'V2'
  second.review!.covers = [conditionTitle(other)]
  const result = () => resultSummary([first, second], 'independent', undefined, setup, { acceptance })
  assert.equal(result().assessment.fulfillment, 'met')
  assert.ok(!result().eligible.includes('adopt'))
  basis.improvementIds = ['C1']
  assert.ok(result().eligible.includes('adopt'))
  basis.improvementIds.push('C2')
  assert.ok(!result().eligible.includes('adopt'))
  second.originalVerdict!.status = 'fail'
  assert.ok(result().eligible.includes('adopt'))
})

test('single-side intent avoids forcing an unrequested comparator yet counts actual paired facts when both sides run', () => {
  const paired = { ...task('main', 'fail', 'pass'), kind: 'development' as const, planId: undefined }
  const baselineProbe: Comparison = {
    ...task('probe', 'pass', 'pass'),
    kind: 'development',
    source: 'reviewer',
    planId: undefined,
    originalOnly: true,
    candidate: undefined,
    candidateVerdict: undefined,
  }
  const single = resultSummary([paired, baselineProbe], 'independent', undefined, setup, { deliveryReview: false })
  assert.equal(single.assessment.fulfillment, 'met')
  assert.equal(single.assessment.observations?.selected.first.passed, 1)
  assert.equal(single.assessment.observations?.selected.first.unmeasured, 1)
  assert.equal(single.assessment.unpaired, 1)
  assert.equal(single.assessment.unverifiedPairs, 0)
  assert.match(single.limitations.join(''), /仅测起始版/)

  // Once the other side is actually measured on that row, its real failure and pair loss MUST count.
  const measuredLater: Comparison = {
    ...baselineProbe,
    candidate: { output: 'PRIVATE bad', durationMs: 2, skillRead: true },
    candidateVerdict: { status: 'fail', reason: 'PRIVATE' },
  }
  const both = resultSummary([paired, measuredLater], 'independent', undefined, setup, { deliveryReview: false })
  assert.equal(both.assessment.fulfillment, 'unmet')
  assert.equal(both.assessment.losses, 1)
  assert.equal(both.assessment.paired, 2)
  assert.equal(both.assessment.unpaired, 0)
  assert.ok(!both.eligible.includes('adopt'))

  // Same for candidateOnly when baseline is later measured and fails: baseline cannot stay unverified/met.
  const candOriginated: Comparison = {
    ...task('cand-first', 'fail', 'pass'),
    kind: 'development',
    source: 'reviewer',
    planId: undefined,
    candidateOnly: true,
  }
  const candBoth = resultSummary([candOriginated], 'independent', undefined, setup, { deliveryReview: false })
  assert.equal(candBoth.assessment.baseline, 'unmet')
  assert.equal(candBoth.assessment.fulfillment, 'met')
  assert.equal(candBoth.assessment.gains, 1)
  assert.equal(candBoth.assessment.paired, 1)
})
