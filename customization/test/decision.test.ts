import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Comparison, Skill, Verdict } from '../contract.ts'
import { originalSummary, resultSummary } from '../src/decision.ts'
import type { RequirementCoverage } from '../src/evaluation-contract.ts'

function pair(
  prompt: string,
  kind: Comparison['kind'] = 'development',
  before: Verdict['status'] = 'fail',
  after: Verdict['status'] = 'pass',
): Comparison {
  return {
    kind,
    source: 'user',
    review: { status: 'accept', reason: 'checked' },
    check: { prompt, label: 'demo', expected: 'PRIVATE', purpose: 'demo', match: 'exact' },
    original: { output: 'before', durationMs: 1, skillRead: null },
    candidate: { output: 'after', durationMs: 2, skillRead: true },
    originalVerdict: { status: before, reason: 'before' },
    candidateVerdict: { status: after, reason: 'after' },
  }
}

const fixed = pair('已知问题')
const control = pair('对照', 'regression', 'pass')
const fresh = pair('新场景', 'validation')

function requested(row: Comparison) {
  return {
    trial: { ...row, kind: 'development' as const, caseId: 'main', materialGroupId: 'development-inputs' },
    plans: { trialId: 'main', trial: row.check.prompt },
  }
}

test('an inapplicable change requirement is neutral and cannot establish success by itself', () => {
  const changedOnly: RequirementCoverage = {
    requirement: 'new components', source: 'goal', kinds: ['artifact'], checks: [],
    independent: [], status: 'not_applicable',
  }
  const applicable: RequirementCoverage = {
    ...changedOnly, requirement: 'existing manifest', status: 'passed',
  }
  const alone = originalSummary([], [changedOnly])
  assert.equal(alone.assessment.fulfillment, 'unverified')
  assert.equal(originalSummary([], [applicable, changedOnly]).assessment.fulfillment, 'met')
})

test('retained repeats can refute a result independently of plan credit', () => {
  const row = structuredClone(fresh)
  const repeat: Comparison = {
    ...row, executionIds: { candidate: 'another' }, original: undefined, originalVerdict: undefined,
    candidateVerdict: { status: 'fail', reason: 'disputed' },
  }
  row.repetitions = [repeat]
  assert.equal(resultSummary([row]).assessment.fulfillment, 'unverified')
  repeat.candidate = { ...row.candidate!, output: 'wrong' }
  assert.equal(resultSummary([row]).assessment.fulfillment, 'unmet')
})

test('the conclusion cannot imply all tasks passed when a public result is unresolved', () => {
  const incomplete = pair('unresolved', 'development', 'pass', 'uncertain')
  const summary = resultSummary([control, incomplete, fresh])
  assert.match(summary.conclusion, /通过 2 项，未通过 0 项，未核实 1 项/)
  assert.doesNotMatch(summary.conclusion, /2 \/ 2/)
})

test('recorded observations remain ungraded with or without a reference', () => {
  for (const summarize of [resultSummary, originalSummary]) {
    const trial = { ...fixed, observeOnly: true as const, originalVerdict: undefined, candidateVerdict: undefined }
    const ungraded = summarize([trial])
    assert.equal(ungraded.checked, 0)
    assert.equal(ungraded.passed, 0)
    assert.equal(ungraded.assessment.fulfillment, 'notAssessed')
    assert.equal(ungraded.assessment.observations!.selected.first.unverified, 0)
    assert.equal('decision' in ungraded, false)
    assert.equal('eligible' in ungraded, false)
    assert.equal('recommendation' in ungraded.assessment, false)
    assert.doesNotMatch(ungraded.conclusion, /通过|改善/)
  }
})

test('specified checks only assess commissioned tasks even if other examples have user or historical provenance', () => {
  const { trial, plans } = requested(fixed)
  const repeated: Comparison = { ...fresh, source: 'history', review: { status: 'overlap', reason: '重复' } }
  const optional: Comparison = { ...pair('猜测', 'development', 'fail', 'fail'), source: 'agent' }
  const result = resultSummary([trial, repeated, optional, fresh], undefined, setup, plans)
  assert.equal(result.checked, 4)
  assert.match(result.limitations.join(''), /指定案例/)
  assert.match(result.limitations.join(''), /探索性检查.*未通过/)
  assert.doesNotMatch(result.conclusion, /独立|提升|泛化/)
  assert.equal(resultSummary([optional]).assessment.fulfillment, 'notAssessed')
  assert.equal(resultSummary([optional], undefined, setup, plans).assessment.fulfillment, 'unverified')
  const passed = requested(pair('达标', 'development', 'pass'))
  assert.equal(originalSummary([passed.trial], undefined, passed.plans).assessment.fulfillment, 'met')
  assert.equal(originalSummary([trial], undefined, plans).assessment.fulfillment, 'unmet')
})

test('a duty assigned to the starting version alone cannot leave the candidate with a missing grade', () => {
  const { trial, plans } = requested(pair('核对起始版', 'development', 'pass'))
  const row = { ...trial, originalOnly: true, candidate: undefined, candidateVerdict: undefined }
  const result = resultSummary([row], undefined, setup, { ...plans, trialSide: 'original' })
  assert.equal(result.assessment.baseline, 'met')
  assert.equal(result.assessment.fulfillment, 'notAssessed')
  assert.deepEqual(result.assessment.gaps, [])
})

test('repair binds one original fault by stable task identity and reports other measurements separately', () => {
  const { trial, plans } = requested(fixed)
  const repair = (rows: Comparison[], id = 'main') => resultSummary(rows, undefined, setup, {
    ...plans, trialSide: 'both', repairTargetCaseId: id,
  })
  assert.equal(repair([fixed]).assessment.reportedFailure?.comparable, false)
  assert.equal(repair([trial, control], 'missing').assessment.reportedFailure?.comparable, false)
  assert.deepEqual(repair([control, trial]).assessment.reportedFailure, {
    caseId: 'main', original: 'fail', candidate: 'pass', comparable: true, otherInputsBothPassed: 1,
  })
  assert.equal(repair([trial, trial]).assessment.reportedFailure?.comparable, false)
  const replacement = { ...trial, check: { ...trial.check, fileTask: { inputs: { 'new.txt': 'other' }, outputs: {} } } }
  assert.equal(repair([replacement]).assessment.reportedFailure?.comparable, false)
  assert.equal(repair([replacement]).assessment.reportedFailure?.candidate, 'missing')
  assert.doesNotMatch(repair([trial]).conclusion, /已修复|得到修复/)
  assert.equal(repair([trial, { ...control, check: fixed.check }]).assessment.reportedFailure?.otherInputsBothPassed, 0)
  const loss = repair([trial, pair('regression', 'development', 'pass', 'fail')])
  assert.equal(loss.assessment.losses, 1)
  assert.match(loss.limitations.join(''), /退步/)
  assert.equal(originalSummary([trial], undefined, { ...plans, repairTargetCaseId: 'main' }).assessment.reportedFailure?.comparable, false)
})

test('a legacy aggregate read flag cannot change the assessment of a measured improvement', () => {
  const tied = pair('未改善', 'validation', 'pass')
  const unread = { ...fresh, candidate: { ...fresh.candidate!, skillRead: false } }
  assert.deepEqual(resultSummary([fixed, tied, unread]), resultSummary([fixed, tied, fresh]))
  assert.equal(resultSummary([fixed, tied, unread]).assessment.contribution, 'unverified')
  assert.match(resultSummary([fixed, { ...fresh, review: undefined }]).limitations.join(''), /结果仅覆盖本次任务/)
  assert.doesNotMatch(originalSummary([control]).limitations.join(''), /独立验收尚未完成/)
})

function grouped(prompt: string, before: Verdict['status'][], after: Verdict['status'][]): Comparison {
  const covers = ['identifier', 'amount']
  const grade = (statuses: Verdict['status'][]): Verdict => ({
    status: statuses.includes('fail') ? 'fail' : statuses.includes('uncertain') ? 'uncertain' : 'pass',
    findings: statuses.map((status, i) => ({ requirement: covers[i], status, reason: 'PRIVATE' })),
    reason: 'PRIVATE',
  })
  return {
    ...pair(prompt, 'validation'),
    review: { status: 'accept', reason: 'checked', covers, independentCoverage: ['amount'] },
    originalVerdict: grade(before),
    candidateVerdict: grade(after),
  }
}

test('input origin labels do not decide the observed changes on the pair', () => {
  const mixed = grouped('mixed', ['fail', 'pass'], ['pass', 'pass'])
  const result = resultSummary([mixed]).assessment
  assert.equal(result.gains, 1)
  assert.equal(result.requirements?.fixed, 1)
  assert.equal('independentGains' in result, false)
  mixed.review!.independentCoverage = []
  assert.deepEqual(resultSummary([mixed]).assessment.requirements, result.requirements)
})

test('file replays retain their grades without disclosing input data or inferring generalization', () => {
  for (const [path, first, second] of [
    ['data.csv', 'id,n\n001,1\n', '"id",n\r\n"001",1\r\n'],
    ['rates.json', '{"a":1,"b":2}', '{"b":2.00,"a":10e-1}'],
  ]) {
    const task = (kind: Comparison['kind'], raw: string) => {
      const row = pair('检查原始数据的排版', kind)
      row.check.fileTask = { inputs: { [path]: raw }, outputs: { 'total.txt': 'PRIVATE' } }
      return row
    }
    const previous = task('development', first)
    const changed = task('validation', second)
    assert.equal(resultSummary([previous, changed]).assessment.observations?.selected.first.passed, 2)
    changed.review = { status: 'overlap', reason: 'Equivalent for the requested operation.' }
    const result = resultSummary([previous, changed])
    assert.match(result.limitations.join(''), /结果仅覆盖本次任务/)
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE|001/)
  }
})

test('questionable or incomplete evidence for the submitted answer never qualifies', () => {
  for (const invalid of [
    { ...fresh, error: 'PRIVATE' },
    { ...fresh, candidateVerdict: undefined },
    pair('缺测', 'validation', 'pass', 'uncertain'),
    { ...fresh, review: { status: 'clarify' as const, reason: 'PRIVATE' } },
  ]) {
    const { trial, plans } = requested(invalid)
    const result = resultSummary([fixed, control, trial], undefined, setup, plans)
    assert.equal(result.assessment.fulfillment, 'unverified')
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE/)
  }
})

const shared: Skill = { name: 'common', markdown: 'Common guidance.', summary: 'common' }
const rule: Skill = { name: 'rule', markdown: 'An extra rule.', summary: 'rule' }
const setup = { baseline: [shared], candidate: [shared, rule] }

test('unlinked experiments retain counterexamples without creating obligations', () => {
  const positive = { ...pair('primary'), source: 'agent' as const }
  const negative = { ...pair('extra', 'development', 'pass', 'fail'), source: 'reviewer' as const }
  const open = { ...pair('incomplete', 'development', 'uncertain', 'pass'), source: 'agent' as const }
  const plans = { deliveryReview: false }
  const result = (...rows: Comparison[]) => resultSummary(rows, undefined, setup, plans)
  const scoped = result(positive, negative, open)
  assert.equal(scoped.assessment.fulfillment, 'notAssessed')
  assert.equal(scoped.assessment.losses, 1)
  assert.equal(scoped.assessment.unverifiedPairs, 1)
  assert.match(scoped.limitations.join(''), /退步/)
  assert.doesNotMatch(scoped.conclusion, /达标|约定检查已通过|通过本次独立核对/)

  const unstable = { ...positive, repetitions: [{
    ...positive, executionIds: { candidate: 'second' }, original: undefined, originalVerdict: undefined,
    candidate: { ...positive.candidate!, output: 'changed' }, candidateVerdict: negative.candidateVerdict,
  }] }
  assert.equal(result(unstable).assessment.observations?.selected.repeats.failed, 1)
})

test('a scored probe cannot replace a missing user case or complete a pending delivery review', () => {
  const extra = { ...pair('unrelated'), source: 'agent' as const }
  const { trial, plans } = requested(fixed)
  const input = { ...plans, deliveryReview: false }
  const missing = resultSummary([extra], undefined, setup, input)
  assert.equal(missing.assessment.fulfillment, 'unverified')
  assert.match(missing.assessment.gapDetails!.selected.join(''), /尚无必检要求的确定结果/)
  const done = resultSummary([trial], undefined, setup, input)
  assert.equal(done.assessment.fulfillment, 'met')
  const pending = resultSummary([trial], undefined, setup, { ...input, deliveryReview: true })
  assert.equal(pending.assessment.fulfillment, 'unverified')
  assert.doesNotMatch(pending.conclusion, /已达标|通过本次独立核对|建议在已核实/)
})

test('a specified target can be met even if only the baseline judgment is missing', () => {
  for (const row of [
    { ...fresh, originalVerdict: undefined },
    pair('inconclusive', 'validation', 'uncertain'),
  ]) {
    const { trial, plans } = requested(row)
    const result = resultSummary([trial], undefined, setup, plans)
    assert.equal(result.assessment.fulfillment, 'met')
    assert.equal(result.assessment.comparison, 'inconclusive')
    assert.equal(result.assessment.gains, 0)
    const partial = resultSummary([fixed, control, row], undefined, setup)
    assert.equal(partial.assessment.unverifiedPairs, 1)
  }
})

test('a selected-only verification cannot endorse an unmeasured starting version', () => {
  const row = { ...fresh, original: undefined, originalVerdict: undefined, candidateOnly: true }
  const result = resultSummary([row], undefined, setup)
  assert.equal(result.assessment.fulfillment, 'met')
  assert.equal(result.assessment.comparison, 'inconclusive')
  assert.doesNotMatch(result.conclusion, /保留起始版本/)
})

test('an identical deployment cannot turn sampling variation into a reason to change versions', () => {
  for (const [candidate, scope] of [
    [[{ ...shared, summary: 'new summary' }], 'unchanged'],
    [[{ ...shared, origin: { id: 'new/common@1', version: '1' } }], 'sourceOnly'],
  ] as const) {
    const { trial, plans } = requested(fixed)
    const result = resultSummary([trial, control, fresh], undefined, {
      baseline: [shared], candidate: [...candidate],
    }, plans)
    assert.equal(result.assessment.baseline, 'unmet')
    assert.ok(result.assessment.gapDetails?.baseline.length)
    assert.deepEqual(result.assessment.gapDetails?.selected, [])
    assert.equal(result.assessment.observations?.selected.first.passed, 3)
    assert.equal(result.assessment.comparison, 'repeat')
    assert.equal(result.assessment.scope, scope)
    assert.equal(result.assessment.contribution, 'unchanged')
    assert.equal(result.assessment.gains, 0)
    assert.equal(result.assessment.losses, 0)
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE|new\/common/)
  }
})

test('a public fix, a new tie and a new gain answer different questions', () => {
  const tied = pair('new', 'validation', 'pass')
  const result = resultSummary([fixed, tied], undefined, setup)
  assert.equal(result.assessment.fulfillment, 'met')
  assert.equal(result.assessment.gains, 1)
  assert.equal(result.assessment.publicGains, 1)
  assert.doesNotMatch(result.conclusion, /独立核对已达标/)
  const noGain = resultSummary([control, tied], undefined, setup)
  assert.equal(noGain.assessment.fulfillment, 'met')
  assert.equal(noGain.assessment.comparison, 'tie')
  assert.equal('decision' in noGain, false)
  const devOnly = resultSummary([fixed], undefined, setup)
  assert.doesNotMatch(devOnly.limitations.join(''), /独立验收尚未完成/)
  assert.equal(originalSummary([tied]).assessment.comparison, 'notCompared')
  assert.equal(resultSummary([fresh]).assessment.gains, 1)
})

test('only observations of a changed component on the improved pair count as contribution evidence', () => {
  const gain = structuredClone(fresh)
  gain.candidate!.skillReads = ['common']
  const tied = pair('another', 'validation', 'pass')
  tied.candidate!.skillReads = ['rule']
  const summary = () => resultSummary([gain, tied], undefined, setup)
  assert.equal(summary().assessment.contribution, 'unverified')
  assert.equal(summary().assessment.gains, 1)
  gain.candidate!.executions = [{ component: 'rule', entry: 'tool.py', kind: 'python', status: 'failed' }]
  assert.equal(summary().assessment.contribution, 'unverified')
  gain.candidate!.executions[0].status = 'succeeded'
  assert.equal(summary().assessment.contribution, 'observed')
  gain.candidate!.executions = []
  gain.candidate!.skillReads = ['rule']
  assert.equal(summary().assessment.contribution, 'observed')
})

test('removing interference may help without a candidate-side call', () => {
  const gain = structuredClone(fresh)
  gain.candidate!.skillRead = false
  const result = () =>
    resultSummary([gain], undefined, {
      baseline: setup.candidate,
      candidate: setup.baseline,
    })
  assert.equal(result().assessment.contribution, 'unverified')
  gain.original!.skillReads = ['rule']
  assert.equal(result().assessment.contribution, 'observed')
  assert.equal(result().assessment.comparison, 'gain')
})

test('reordering active project instructions changes the deployment even with matching component bytes', () => {
  const first = { ...shared, kind: 'instruction' as const }
  const second = { ...rule, kind: 'instruction' as const }
  const result = resultSummary([fresh], undefined, {
    baseline: [first, second],
    candidate: [second, first],
  })
  assert.equal(result.assessment.scope, 'joint')
  assert.equal(result.assessment.comparison, 'gain')
  const { trial, plans } = requested(pair('same', 'development', 'pass'))
  const noFix = resultSummary([trial], undefined, setup, { ...plans, trialSide: 'both', repairTargetCaseId: 'main' })
  assert.equal(noFix.assessment.fulfillment, 'met')
  assert.equal(noFix.assessment.reportedFailure?.original, 'pass')
})

test('mixed requirement movements remain visible at task and condition level', () => {
  const row = grouped('mixed', ['pass', 'fail'], ['fail', 'pass'])
  const result = resultSummary([row], undefined, setup)
  assert.equal(result.assessment.fulfillment, 'unmet')
  assert.equal(result.assessment.comparison, 'mixed')
  assert.equal(result.assessment.losses, 1)
  assert.deepEqual(result.assessment.requirements, { fixed: 1, regressed: 1, unchanged: 0, unknown: 0 })
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE|identifier|amount/)
})

test('aggregate failure never attributes a fix to every covered requirement', () => {
  const row = grouped('two unlocated outcomes', ['fail', 'pass'], ['pass', 'pass'])
  delete row.originalVerdict!.findings
  const result = resultSummary([row], undefined, setup)
  assert.deepEqual(result.assessment.requirements, { fixed: 0, regressed: 0, unchanged: 0, unknown: 2 })
})

test('a development diagnostic cannot establish an independent improvement', () => {
  const row = { ...grouped('diagnosis', ['pass', 'fail'], ['pass', 'pass']), kind: 'development' as const }
  const result = resultSummary([row], undefined, setup, {
    acceptance: {
      id: 'review', startedAt: 0, updatedAt: 1, candidate: 1, conditions: [], cases: [],
      proofs: [], notes: [], status: 'completed',
    },
  })
  assert.equal(result.assessment.gains, 1)
  assert.match(result.limitations.join(''), /结果仅覆盖本次任务/)
})
