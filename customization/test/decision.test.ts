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

test('one open reserved review blocks adoption even if every measured case is correct', () => {
  const original = [pair('已测', 'validation', 'pass')]
  const pendingReviews = [2]
  assert.equal(originalSummary(original).decision, 'keep')
  assert.equal(resultSummary([fixed, fresh]).decision, 'adopt')
  for (const result of [
    originalSummary(original, 'independent', undefined, { pendingReviews }),
    resultSummary([fixed, fresh], 'independent', undefined, undefined, { pendingReviews }),
  ]) {
    assert.equal(result.decision, 'no_selection')
    assert.equal(result.assessment.fulfillment, 'unverified')
    assert.match(result.limitations.join(''), /1 份预留输入/)
  }
})

test('an inapplicable change requirement is neutral and cannot establish success by itself', () => {
  const changedOnly: RequirementCoverage = {
    requirement: 'new components', source: 'goal', kinds: ['artifact'], checks: [],
    independent: [], status: 'not_applicable',
  }
  const applicable: RequirementCoverage = {
    ...changedOnly, requirement: 'existing manifest', status: 'passed',
  }
  const alone = originalSummary([], 'independent', [changedOnly])
  assert.equal(alone.decision, 'no_selection')
  assert.equal(alone.assessment.fulfillment, 'unverified')
  assert.equal(originalSummary([], 'independent', [applicable, changedOnly]).decision, 'keep')
})

test('retained repeats can refute a result independently of plan credit', () => {
  const row = structuredClone(fresh)
  const repeat: Comparison = {
    ...row, executionIds: { candidate: 'another' }, original: undefined, originalVerdict: undefined,
    candidateVerdict: { status: 'fail', reason: 'disputed' },
  }
  row.repetitions = [repeat]
  assert.equal(resultSummary([row]).assessment.fulfillment, 'unverified')
  assert.equal(resultSummary([row]).decision, 'no_selection')
  repeat.candidate = { ...row.candidate!, output: 'wrong' }
  assert.equal(resultSummary([row]).assessment.fulfillment, 'unmet')
  assert.equal(resultSummary([row]).decision, 'no_selection')
})

test('the conclusion cannot imply all tasks passed when a public result is unresolved', () => {
  const incomplete = pair('unresolved', 'development', 'pass', 'uncertain')
  const summary = resultSummary([control, incomplete, fresh])
  assert.equal(summary.decision, 'no_selection')
  assert.match(summary.conclusion, /通过 2 项，未通过 0 项，未核实 1 项/)
  assert.doesNotMatch(summary.conclusion, /2 \/ 2/)
})

test('trial records observations without endorsing a candidate or an unchanged baseline', () => {
  for (const summarize of [resultSummary, originalSummary]) {
    const observed = summarize([control], 'trial')
    assert.equal(observed.decision, 'no_selection')
    assert.match(observed.conclusion, /仅试用/)
    const ungraded = summarize(
      [{ ...fixed, originalVerdict: undefined, candidateVerdict: undefined }],
      'trial',
    )
    assert.equal(ungraded.checked, 0)
    assert.equal(ungraded.passed, 0)
    assert.doesNotMatch(ungraded.conclusion, /通过|改善/)
  }
})

test('specified checks judge user requirements, including an intentional retest, without claiming improvement', () => {
  const repeated: Comparison = { ...fresh, source: 'history', review: { status: 'overlap', reason: '重复' } }
  const optional: Comparison = { ...pair('猜测', 'development', 'fail', 'fail'), source: 'agent' }
  const result = resultSummary([fixed, repeated, optional], 'specified')
  assert.equal(result.decision, 'adopt')
  assert.equal(result.checked, 2)
  assert.match(result.conclusion, /指定要求/)
  assert.match(result.limitations.join(''), /指定范围外另有未通过/)
  assert.equal(result.assessment.independentGains, 0)
  assert.doesNotMatch(result.conclusion, /独立|提升|泛化/)
  assert.equal(resultSummary([optional], 'specified').decision, 'no_selection')
  assert.equal(
    resultSummary([fixed, pair('遗漏', 'validation', 'fail', 'fail')], 'specified').decision,
    'no_selection',
  )
  assert.equal(originalSummary([pair('达标', 'development', 'pass')], 'specified').decision, 'keep')
  assert.equal(originalSummary([fixed], 'specified').decision, 'no_selection')
})

test('repair requires the original public failure and a distinct passing control', () => {
  assert.equal(resultSummary([fixed, control], 'repair').decision, 'adopt')
  const missing = resultSummary([fixed], 'repair')
  assert.equal(missing.decision, 'no_selection')
  assert.match(missing.conclusion, /另提供.*已通过/)
  assert.equal(resultSummary([fixed, { ...control, check: fixed.check }], 'repair').decision, 'no_selection')
  assert.equal(
    resultSummary([pair('已通过', 'development', 'pass'), fixed, control], 'repair').decision,
    'no_selection',
  )
  const loss = resultSummary([fixed, control, pair('旧任务', 'regression', 'pass', 'fail')], 'repair')
  assert.equal(loss.decision, 'no_selection')
  assert.match(loss.limitations.join(''), /退步/)
  assert.equal(originalSummary([control], 'repair').decision, 'no_selection')
})

test('a legacy aggregate read flag cannot change the assessment of a measured improvement', () => {
  assert.deepEqual(resultSummary([fixed, fresh]), resultSummary([fixed, fresh], 'independent'))
  assert.equal(resultSummary([fixed, fresh]).decision, 'adopt')
  const tied = pair('未改善', 'validation', 'pass')
  const unread = { ...fresh, candidate: { ...fresh.candidate!, skillRead: false } }
  assert.equal(resultSummary([fixed, tied]).decision, 'no_selection')
  assert.deepEqual(resultSummary([fixed, tied, unread]), resultSummary([fixed, tied, fresh]))
  assert.equal(resultSummary([fixed, tied, unread]).assessment.contribution, 'unverified')
  assert.equal(resultSummary([fixed, { ...fresh, review: undefined }]).decision, 'no_selection')
  assert.equal(resultSummary([fixed, { ...fresh, source: 'history' }]).decision, 'no_selection')
  assert.equal(
    resultSummary([fixed, { ...fresh, review: { status: 'overlap', reason: '重复' } }]).decision,
    'no_selection',
  )
  assert.equal(originalSummary([control, tied]).decision, 'keep')
  assert.equal(originalSummary([control]).decision, 'no_selection')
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

test('a gain must be attributable to an independently checked requirement on that task', () => {
  const mixed = grouped('mixed', ['fail', 'pass'], ['pass', 'pass'])
  const control = grouped('another', ['pass', 'pass'], ['pass', 'pass'])
  control.review!.independentCoverage = ['identifier']
  assert.equal(resultSummary([mixed, control]).decision, 'no_selection')
  delete mixed.originalVerdict!.findings
  assert.equal(resultSummary([mixed, control]).decision, 'no_selection')
  const improved = grouped('gain', ['pass', 'fail'], ['pass', 'pass'])
  improved.candidateVerdict!.findings!.reverse()
  assert.equal(resultSummary([improved, control]).decision, 'adopt')
  improved.review!.independentCoverage = []
  assert.equal(resultSummary([improved, control]).decision, 'no_selection')
})

test('a withdrawn criterion requires a replacement without erasing any valid counterexample', () => {
  const partial = grouped('first', ['uncertain', 'fail'], ['uncertain', 'pass'])
  partial.reassessment = { outcome: 'invalid', reason: 'PRIVATE', affected: ['identifier'] }
  assert.equal(resultSummary([partial]).decision, 'no_selection')
  const replacement = grouped('another', ['fail', 'pass'], ['pass', 'pass'])
  assert.equal(resultSummary([partial, replacement]).decision, 'no_selection')
  replacement.review!.independentCoverage = ['identifier']
  const result = resultSummary([partial, replacement])
  assert.equal(result.decision, 'adopt')
  assert.equal(result.checked, 2)
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE|identifier/)
  partial.candidateVerdict = grouped('other', [], ['uncertain', 'fail']).candidateVerdict
  assert.equal(resultSummary([partial, replacement]).decision, 'no_selection')
  partial.reassessment.outcome = 'unresolved'
  assert.equal(resultSummary([partial, replacement]).decision, 'no_selection')
})

test('a fully retired task has no score and cannot be replaced by an unrelated improvement', () => {
  const retired = pair('withdrawn', 'validation', 'uncertain', 'uncertain')
  retired.review!.covers = ['identifier']
  retired.reassessment = { outcome: 'invalid', reason: 'PRIVATE', affected: ['identifier'] }
  const replacement = grouped('another', ['fail', 'fail'], ['pass', 'pass'])
  assert.equal(resultSummary([retired, replacement]).decision, 'no_selection')
  replacement.review!.independentCoverage = ['identifier', 'amount']
  const summary = resultSummary([retired, replacement])
  assert.equal(summary.checked, 1)
  assert.equal(summary.passed, 1)
  assert.equal(summary.decision, 'adopt')
  replacement.reassessment = { outcome: 'unresolved', reason: 'PRIVATE' }
  assert.equal(resultSummary([retired, replacement]).decision, 'no_selection')
})

test('exact file replays are blocked and distinct bytes require review of the actual condition', () => {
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
    assert.equal(resultSummary([previous, task('validation', first)]).decision, 'no_selection')
    assert.equal(resultSummary([previous, { ...changed, review: undefined }]).decision, 'no_selection')
    assert.equal(resultSummary([previous, changed]).decision, 'adopt')
    changed.review = { status: 'overlap', reason: 'Equivalent for the requested operation.' }
    const result = resultSummary([previous, changed])
    assert.equal(result.decision, 'no_selection')
    assert.match(result.limitations.join(''), /未用新任务验证/)
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE|001/)
  }
})

test('questionable or incomplete evidence for the submitted answer never qualifies', () => {
  for (const policy of ['independent', 'specified', 'repair'] as const) {
    for (const invalid of [
      { ...fresh, error: 'PRIVATE' },
      { ...fresh, candidateVerdict: undefined },
      pair('缺测', 'validation', 'pass', 'uncertain'),
      { ...fresh, review: { status: 'clarify' as const, reason: 'PRIVATE' } },
    ]) {
      const result = resultSummary([fixed, control, invalid], policy)
      assert.equal(result.decision, 'no_selection')
      assert.doesNotMatch(JSON.stringify(result), /PRIVATE/)
    }
    assert.equal(resultSummary([], policy).decision, 'no_selection')
    assert.equal(resultSummary([pair('移除', 'ablation'), fixed, fresh], policy).decision, 'no_selection')
  }
})

const shared: Skill = { name: 'common', markdown: 'Common guidance.', summary: 'common' }
const rule: Skill = { name: 'rule', markdown: 'An extra rule.', summary: 'rule' }
const setup = { baseline: [shared], candidate: [shared, rule] }

test('a specified target can be met even if only the baseline judgment is missing', () => {
  for (const row of [
    { ...fresh, originalVerdict: undefined },
    pair('inconclusive', 'validation', 'uncertain'),
  ]) {
    const result = resultSummary([row], 'specified', undefined, setup)
    assert.equal(result.decision, 'adopt')
    assert.equal(result.assessment.fulfillment, 'met')
    assert.equal(result.assessment.comparison, 'inconclusive')
    assert.equal(result.assessment.gains, 0)
    for (const policy of ['independent', 'repair'] as const)
      assert.equal(resultSummary([fixed, control, row], policy, undefined, setup).decision, 'no_selection')
  }
})

test('a selected-only verification cannot endorse an unmeasured starting version', () => {
  const row = { ...fresh, original: undefined, originalVerdict: undefined, planId: 'V1', candidateOnly: true }
  const result = resultSummary([row], 'independent', undefined, setup)
  assert.equal(result.assessment.fulfillment, 'met')
  assert.equal(result.assessment.comparison, 'inconclusive')
  assert.doesNotMatch(result.conclusion, /保留起始版本/)
})

test('an identical deployment cannot turn sampling variation into a reason to change versions', () => {
  for (const [candidate, scope] of [
    [[{ ...shared, summary: 'new summary' }], 'unchanged'],
    [[{ ...shared, origin: { id: 'new/common@1', version: '1' } }], 'sourceOnly'],
  ] as const) {
    for (const policy of ['independent', 'repair', 'specified'] as const) {
      const result = resultSummary([fixed, control, fresh], policy, undefined, {
        baseline: [shared],
        candidate: [...candidate],
      })
      assert.equal(result.decision, 'no_selection')
      assert.equal(result.assessment.next?.action, 'finish')
      assert.equal(result.assessment.baseline, 'unmet')
      assert.ok(result.assessment.gaps?.length)
      const { next, baseline, gaps, ...facts } = result.assessment
      assert.deepEqual(facts, {
        fulfillment: policy === 'repair' ? 'unverified' : 'met',
        comparison: 'repeat',
        scope,
        contribution: 'unchanged',
        gains: 0,
        losses: 0,
        independentGains: 0,
      })
      assert.doesNotMatch(JSON.stringify(result), /PRIVATE|new\/common/)
    }
  }
})

test('a public fix, a new tie and a new gain answer different questions', () => {
  const tied = pair('new', 'validation', 'pass')
  const result = resultSummary([fixed, tied], 'independent', undefined, setup)
  assert.equal(result.assessment.fulfillment, 'met')
  assert.equal(result.assessment.gains, 1)
  assert.equal(result.assessment.independentGains, 0)
  assert.match(result.conclusion, /公开试用.*独立核对已达标.*尚未确认/)
  const noGain = resultSummary([control, tied], 'independent', undefined, setup)
  assert.equal(noGain.assessment.fulfillment, 'met')
  assert.equal(noGain.assessment.comparison, 'tie')
  assert.equal(noGain.decision, 'keep')
  assert.match(noGain.conclusion, /保留起始版本/)
  assert.equal(resultSummary([fixed], 'independent', undefined, setup).assessment.fulfillment, 'unverified')
  assert.equal(originalSummary([tied]).assessment.comparison, 'notCompared')
  assert.equal(resultSummary([fresh], 'trial').assessment.fulfillment, 'notAssessed')
})

test('only observations of a changed component on the improved pair count as contribution evidence', () => {
  const gain = structuredClone(fresh)
  gain.candidate!.skillReads = ['common']
  const tied = pair('another', 'validation', 'pass')
  tied.candidate!.skillReads = ['rule']
  const summary = () => resultSummary([gain, tied], 'independent', undefined, setup)
  assert.equal(summary().assessment.contribution, 'unverified')
  assert.equal(summary().assessment.independentGains, 1)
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
    resultSummary([gain], 'independent', undefined, {
      baseline: setup.candidate,
      candidate: setup.baseline,
    })
  assert.equal(result().decision, 'adopt')
  assert.equal(result().assessment.contribution, 'unverified')
  gain.original!.skillReads = ['rule']
  assert.equal(result().assessment.contribution, 'observed')
  assert.equal(result().assessment.comparison, 'gain')
})

test('reordering active project instructions changes the deployment even with matching component bytes', () => {
  const first = { ...shared, kind: 'instruction' as const }
  const second = { ...rule, kind: 'instruction' as const }
  const result = resultSummary([fresh], 'independent', undefined, {
    baseline: [first, second],
    candidate: [second, first],
  })
  assert.equal(result.assessment.scope, 'joint')
  assert.equal(result.assessment.comparison, 'gain')
  const noFix = resultSummary([pair('same', 'development', 'pass')], 'repair', undefined, setup)
  assert.equal(noFix.assessment.fulfillment, 'unverified')
})

test('mixed requirement movements remain visible and block a positive recommendation', () => {
  const row = grouped('mixed', ['pass', 'fail'], ['fail', 'pass'])
  const result = resultSummary([row], 'independent', undefined, setup)
  assert.equal(result.decision, 'no_selection')
  assert.equal(result.assessment.fulfillment, 'unmet')
  assert.equal(result.assessment.comparison, 'mixed')
  assert.equal(result.assessment.independentGains, 1)
  assert.equal(result.assessment.losses, 1)
  assert.deepEqual(result.assessment.requirements, { fixed: 1, regressed: 1, unchanged: 0, unknown: 0 })
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE|identifier|amount/)
})

test('aggregate failure never attributes a fix to every covered requirement', () => {
  const row = grouped('two unlocated outcomes', ['fail', 'pass'], ['pass', 'pass'])
  delete row.originalVerdict!.findings
  const result = resultSummary([row], 'independent', undefined, setup)
  assert.equal(result.assessment.independentGains, 0)
  assert.deepEqual(result.assessment.requirements, { fixed: 0, regressed: 0, unchanged: 0, unknown: 2 })
  assert.equal(result.decision, 'no_selection')
})

test('feedback and private diagnostic results can measure a repair but cannot establish final gains', () => {
  const gain = grouped('diagnosis', ['pass', 'fail'], ['pass', 'pass'])
  for (const row of [gain, { ...gain, usedInReview: [1] }]) {
    const result = resultSummary([row], 'independent', undefined, setup, {
      acceptance: {
        id: 'private', startedAt: 0, updatedAt: 1, candidate: 1, conditions: [], cases: [],
        proofs: [], notes: [], status: 'completed',
        basis: { purpose: row.usedInReview ? 'final' : 'diagnostic', objectives: [], tradeoffs: [], conditions: [], at: 0 },
      },
    })
    assert.equal(result.assessment.gains, 1)
    assert.equal(result.assessment.independentGains, 0)
    assert.equal(result.assessment.fulfillment, 'unverified')
    assert.equal(result.decision, 'no_selection')
  }
})
