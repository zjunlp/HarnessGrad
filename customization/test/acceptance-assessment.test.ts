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
  }
}

function task(
  id = 'first', before: Verdict['status'] = 'pass', after: Verdict['status'] = 'pass',
): Comparison {
  return {
    kind: 'validation', source: 'user',
    check: { label: 'PRIVATE', inputSource: 'user', prompt: 'PRIVATE ' + id, expected: 'PRIVATE', match: 'exact', purpose: 'PRIVATE',
      requirements: [conditionTitle(condition)] },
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
    const row = task()
    if (method === 'selected') row.candidateOnly = true
    delete row.original
    delete row.originalVerdict
    const before = structuredClone(acceptance)
    const result = resultSummary([row], undefined, setup, { acceptance })
    assert.equal(result.assessment.fulfillment, 'met')
    assert.equal(result.assessment.baseline, 'unverified')
    assert.equal(result.assessment.comparison, 'inconclusive')
    assert.equal(result.assessment.observations?.baseline?.first.unmeasured, method === 'paired' ? 1 : 0)
    assert.equal(result.assessment.observations?.selected.first.passed, 1)
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE|建议保留/)
    assert.deepEqual(acceptance, before)
  }
})

test('a paired gain survives a separate single-side check with an unmeasured comparator', () => {
  const acceptance = workspace()
  const first = task('first', 'fail')
  const second = { ...task('second'), candidateOnly: true, original: undefined, originalVerdict: undefined }
  const result = () => resultSummary([first, second], undefined, setup, { acceptance })
  assert.equal(result().assessment.gains, 1)
  assert.deepEqual(result().assessment.gapDetails!.comparison, [])
  second.candidateOnly = false
  assert.equal(result().assessment.fulfillment, 'met')
  assert.equal(result().assessment.baseline, 'unmet')
  assert.equal(result().assessment.gains, 1)
  assert.equal(result().assessment.unverifiedPairs, 1)
  assert.ok(result().assessment.gaps!.length)
})

test('an optional exploration reports a regression and cannot conceal a hard counterexample', () => {
  const acceptance = workspace()
  const extra: Comparison = {
    ...task('extra', 'pass', 'fail'), kind: 'development', source: 'agent',
    review: { status: 'accept', reason: 'PRIVATE' },
  }
  extra.check.inputSource = 'agent'
  delete extra.check.requirements
  const result = () => resultSummary([task(), extra], undefined, setup, { acceptance })
  assert.equal(result().assessment.fulfillment, 'met')
  assert.equal(result().assessment.losses, 1)
  assert.deepEqual(result().assessment.gapDetails!.comparison, [])
  assert.match(result().limitations.join(''), /探索性检查.*未通过 1 项/)
  extra.review!.covers = [conditionTitle(condition)]
  extra.check.requirements = extra.review!.covers
  assert.equal(result().assessment.fulfillment, 'unmet')
  assert.ok(result().assessment.gaps!.length)
  delete extra.review!.covers
  delete extra.check.requirements
  extra.source = 'user'
  extra.check.inputSource = 'user'
  assert.equal(result().assessment.fulfillment, 'met')
  extra.materialGroupId = 'development-inputs'
  extra.caseId = 'extra'
  const supplied = (trialMandatory: boolean) => resultSummary([task(), extra], undefined, setup, {
    acceptance, trial: extra.check.prompt, trialId: extra.caseId, trialMandatory,
  })
  assert.equal(supplied(true).assessment.fulfillment, 'unmet')
  assert.equal(supplied(false).assessment.fulfillment, 'met')
  extra.review!.covers = [conditionTitle(condition)]
  assert.equal(supplied(false).assessment.fulfillment, 'unmet')
})

test('checked failures outrank uncertain findings and missing evidence while preserving each gap', () => {
  const missing: RequirementCoverage = {
    requirement: 'PRIVATE', source: 'goal', checks: [], independent: [], kinds: ['research'], status: 'missing',
  }
  const result = resultSummary([task('broken', 'pass', 'fail'), task('open', 'pass', 'uncertain')],
    [missing], setup)
  assert.equal(result.assessment.fulfillment, 'unmet')
  assert.equal(result.assessment.baseline, 'unverified')
  assert.equal(result.assessment.losses, 1)
  assert.match(result.conclusion, /任务未通过/)
  const gaps = result.assessment.gaps!.join('')
  for (const reason of [/未通过/, /尚未核实/, /缺测/]) assert.match(gaps, reason)
  assert.match(result.limitations.join(''), /退步/)
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE/)
})

test('the baseline has its own record of incomplete and verified evidence', () => {
  const row = task('loss', 'pass', 'fail')
  const loss = resultSummary([row], undefined, setup)
  assert.equal(loss.assessment.baseline, 'met')
  const inspected: RequirementCoverage = {
    requirement: 'PRIVATE', source: 'goal', checks: [], independent: [], kinds: ['artifact'], status: 'passed',
  }
  const mixed = resultSummary([row], [inspected], setup)
  assert.equal(mixed.assessment.baseline, 'unverified')
  const original = originalSummary([], [inspected])
  assert.equal(original.assessment.baseline, 'met')
  const stale = task()
  delete stale.original
  assert.equal(originalSummary([stale]).assessment.baseline, 'unverified')
  assert.equal(resultSummary([stale]).assessment.gains, 0)
})

test('an observed missing mandatory artifact refutes completion despite an unfinished opinion', () => {
  const acceptance = workspace()
  acceptance.candidate = 0
  acceptance.conditions = [{ ...condition, kind: 'artifact', status: 'missing', artifactScope: 'required' }]
  acceptance.proofs.push({
    id: 'P1', kind: 'inspect_component', at: 2, status: 'uncertain', summary: 'PRIVATE',
    artifact: { subject: 'inventory', count: 0, changed: false }, conditionIds: ['C1'],
  })
  const result = () => originalSummary([], undefined, { acceptance })
  assert.equal(result().assessment.fulfillment, 'unmet')
  assert.doesNotMatch(JSON.stringify(result()), /PRIVATE/)
  delete acceptance.proofs[0].artifact!.count
  assert.equal(result().assessment.fulfillment, 'unverified')
})

test('a stability receipt belongs to one version and a pending extra repeat is visible', () => {
  const acceptance = workspace()
  acceptance.conditions[0].verification = 'stability'
  const row = task()
  const repeat = { ...row, original: undefined, originalVerdict: undefined, executionIds: { candidate: 'repeat' } }
  row.repetitions = [repeat]
  const result = () => resultSummary([row], undefined, setup, { acceptance })
  assert.equal(result().assessment.fulfillment, 'met')
  assert.equal(result().assessment.baseline, 'unverified')
  assert.deepEqual(result().assessment.gapDetails!.comparison, [])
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

test('optional repeats stay visible without changing the specified result', () => {
  const row = task()
  delete row.original
  delete row.originalVerdict
  const extra = { ...task('extra'), kind: 'development' as const, source: 'agent' as const }
  const bad = { ...extra, candidate: { ...extra.candidate!, output: 'PRIVATE bad' },
    candidateVerdict: { status: 'fail' as const, reason: 'PRIVATE' }, executionIds: { candidate: 'second' } }
  const trial = { ...row, kind: 'development' as const, caseId: 'trial', materialGroupId: 'development-inputs' }
  const result = resultSummary([trial, { ...extra, repetitions: [bad] }], undefined, setup,
    { trialId: trial.caseId, trial: trial.check.prompt })
  assert.equal(result.assessment.fulfillment, 'met')
  assert.equal(result.assessment.baseline, 'unverified')
  assert.equal(result.checked, 2)
  assert.equal(result.assessment.observations?.selected.repeats.failed, 1)
  assert.equal(result.assessment.gains, 0)
})

test('only a completed review of the selected version can verify its registered conditions', () => {
  const acceptance = workspace()
  const candidate = task('new', 'fail')
  const result = () => resultSummary([candidate], undefined, setup, { acceptance, selectedAttempt: 1 })
  assert.deepEqual(result().assessment.gapDetails!.comparison, [])
  acceptance.status = 'running'
  assert.equal(result().assessment.fulfillment, 'unverified')
  assert.ok(result().assessment.gaps!.length)
  acceptance.status = 'completed'
  acceptance.candidate = 2
  assert.equal(result().assessment.fulfillment, 'unverified')
  acceptance.candidate = 1
  acceptance.conditions.push({ ...condition, id: 'C2', kind: 'source', status: 'missing' })
  assert.equal(result().assessment.fulfillment, 'unverified')
  assert.doesNotMatch(JSON.stringify(result()), /PRIVATE/)
})

test('repair uses the actual paired result even when the task originated as a single-version trial', () => {
  const target = { ...task('target', 'fail'), kind: 'development' as const, candidateOnly: true,
    source: 'user' as const, caseId: 'fault', materialGroupId: 'development-inputs' }
  const control = { ...task('control'), kind: 'regression' as const }
  const result = resultSummary([target, control], undefined, setup, { trial: target.check.prompt, trialId: 'fault', repairTargetCaseId: 'fault', trialSide: 'both' })
  assert.equal(result.assessment.baseline, 'unmet')
  assert.equal(result.assessment.fulfillment, 'met')
})

test('explicit daily wording is reported separately from the reviewer’s assessment', () => {
  const acceptance = workspace()
  const row = task('detailed')
  const dailyRequest = '按惯例标引'
  const result = () => resultSummary([row], undefined, setup, { acceptance, dailyRequest })
  assert.match(result().limitations.join(''), /日常请求尚未按原话实测/)
  row.check.prompt = dailyRequest
  assert.doesNotMatch(result().limitations.join(''), /日常请求尚未按原话实测/)
  acceptance.conditions[0].dailyRequest = dailyRequest
  assert.deepEqual(result().assessment.gapDetails!.comparison, [])
})

test('single-side intent avoids forcing an unrequested comparator yet counts actual paired facts when both sides run', () => {
  const paired = { ...task('main', 'fail', 'pass'), kind: 'development' as const, caseId: 'main', materialGroupId: 'development-inputs' }
  const commission = { trial: paired.check.prompt, trialId: paired.caseId, deliveryReview: false }
  const baselineProbe: Comparison = {
    ...task('probe', 'pass', 'pass'),
    kind: 'development',
    source: 'reviewer',
    originalOnly: true,
    candidate: undefined,
    candidateVerdict: undefined,
  }
  const single = resultSummary([paired, baselineProbe], undefined, setup, commission)
  assert.equal(single.assessment.fulfillment, 'met')
  assert.equal(single.assessment.observations?.selected.first.passed, 1)
  assert.equal(single.assessment.observations?.selected.first.unmeasured, 0)
  assert.equal(single.assessment.unpaired, 1)
  assert.equal(single.assessment.unverifiedPairs, 0)
  assert.match(single.limitations.join(''), /仅测起始版/)

  // Once the other side is actually measured on that row, its real failure and pair loss MUST count.
  const measuredLater: Comparison = {
    ...baselineProbe,
    candidate: { output: 'PRIVATE bad', durationMs: 2, skillRead: true },
    candidateVerdict: { status: 'fail', reason: 'PRIVATE' },
  }
  const both = resultSummary([paired, measuredLater], undefined, setup, commission)
  assert.equal(both.assessment.fulfillment, 'met')
  assert.equal(both.assessment.observations?.selected.first.failed, 1)
  assert.equal(both.assessment.losses, 1)
  assert.equal(both.assessment.paired, 2)
  assert.equal(both.assessment.unpaired, 0)
  assert.match(both.limitations.join(''), /探索性检查.*未通过 1 项/)

  // A measured reviewer experiment can establish a paired gain on the
  // attempted case even when it was never a commissioned requirement.
  const candOriginated: Comparison = {
    ...task('cand-first', 'fail', 'pass'),
    kind: 'development',
    source: 'reviewer',
    candidateOnly: true,
  }
  const candBoth = resultSummary([candOriginated], undefined, setup, { deliveryReview: false })
  assert.equal(candBoth.assessment.baseline, 'notAssessed')
  assert.equal(candBoth.assessment.fulfillment, 'notAssessed')
  assert.equal(candBoth.assessment.observations?.baseline?.first.failed, 1)
  assert.equal(candBoth.assessment.gains, 1)
  assert.equal(candBoth.assessment.paired, 1)
})
