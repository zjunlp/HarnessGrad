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

test('an inapplicable change requirement is neutral and cannot establish success by itself', () => {
  const changedOnly: RequirementCoverage = {
    requirement: 'new components', source: 'goal', kinds: ['artifact'], checks: [],
    independent: [], status: 'not_applicable',
  }
  const applicable: RequirementCoverage = {
    ...changedOnly, requirement: 'existing manifest', status: 'passed',
  }
  const alone = originalSummary([], 'independent', [changedOnly])
  assert.ok(!alone.eligible.includes('adopt'))
  assert.equal(alone.assessment.fulfillment, 'unverified')
  assert.ok(originalSummary([], 'independent', [applicable, changedOnly]).eligible.includes('keep'))
})

test('retained repeats can refute a result independently of plan credit', () => {
  const row = structuredClone(fresh)
  const repeat: Comparison = {
    ...row, executionIds: { candidate: 'another' }, original: undefined, originalVerdict: undefined,
    candidateVerdict: { status: 'fail', reason: 'disputed' },
  }
  row.repetitions = [repeat]
  assert.equal(resultSummary([row]).assessment.fulfillment, 'unverified')
  assert.ok(!resultSummary([row]).eligible.includes('adopt'))
  repeat.candidate = { ...row.candidate!, output: 'wrong' }
  assert.equal(resultSummary([row]).assessment.fulfillment, 'unmet')
  assert.ok(!resultSummary([row]).eligible.includes('adopt'))
})

test('the conclusion cannot imply all tasks passed when a public result is unresolved', () => {
  const incomplete = pair('unresolved', 'development', 'pass', 'uncertain')
  const summary = resultSummary([control, incomplete, fresh])
  assert.ok(!summary.eligible.includes('adopt'))
  assert.match(summary.conclusion, /通过 2 项，未通过 0 项，未核实 1 项/)
  assert.doesNotMatch(summary.conclusion, /2 \/ 2/)
})

test('trial records observations without endorsing a candidate or an unchanged baseline', () => {
  for (const summarize of [resultSummary, originalSummary]) {
    const observed = summarize([control], 'trial')
    assert.ok(!observed.eligible.includes('adopt'))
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
  assert.ok(result.eligible.includes('adopt'))
  assert.equal(result.checked, 2)
  assert.match(result.conclusion, /指定要求/)
  assert.match(result.limitations.join(''), /指定范围外另有未通过/)
  assert.equal(result.assessment.independentGains, 0)
  assert.doesNotMatch(result.conclusion, /独立|提升|泛化/)
  assert.ok(!resultSummary([optional], 'specified').eligible.includes('adopt'))
  assert.ok(!resultSummary([fixed, pair('遗漏', 'validation', 'fail', 'fail')], 'specified').eligible.includes('adopt'))
  assert.ok(originalSummary([pair('达标', 'development', 'pass')], 'specified').eligible.includes('keep'))
  assert.ok(!originalSummary([fixed], 'specified').eligible.includes('keep'))
})

test('repair needs an identified public fault, with separate evidence for preserved behavior', () => {
  const repair = (rows: Comparison[], repairTarget?: number, trial?: string) =>
    resultSummary(rows, 'repair', undefined, setup, { repairTarget, trial, recommendation: 'adopt' })
  const tasks = [pair('已通过', 'development', 'pass'), fixed, control]
  assert.equal(repair(tasks).assessment.repair?.status, 'unverified')
  assert.equal(repair(tasks, 1).decision, 'no_selection')
  assert.equal(repair(tasks, 2).decision, 'adopt')
  assert.deepEqual(repair(tasks, 2).assessment.repair, { status: 'verified', preservedCases: 2 })
  assert.equal(repair(tasks, undefined, fixed.check.prompt).decision, 'adopt')
  assert.equal(repair([fixed, fixed], undefined, fixed.check.prompt).decision, 'no_selection')
  const local = repair([fixed], 1)
  assert.equal(local.decision, 'adopt')
  assert.match(local.limitations.join(''), /其他能力是否保留尚未核实/)
  assert.equal(repair([fixed, { ...control, check: fixed.check }], 1).assessment.repair?.preservedCases, 0)
  const loss = repair([fixed, control, pair('旧任务', 'regression', 'pass', 'fail')], 1)
  assert.ok(!loss.eligible.includes('adopt'))
  assert.match(loss.limitations.join(''), /退步/)
  assert.ok(!originalSummary([control], 'repair').eligible.includes('keep'))
})

test('a legacy aggregate read flag cannot change the assessment of a measured improvement', () => {
  assert.deepEqual(resultSummary([fixed, fresh]), resultSummary([fixed, fresh], 'independent'))
  assert.ok(resultSummary([fixed, fresh]).eligible.includes('adopt'))
  const tied = pair('未改善', 'validation', 'pass')
  const unread = { ...fresh, candidate: { ...fresh.candidate!, skillRead: false } }
  assert.equal(resultSummary([fixed, tied]).assessment.independentGains, 0)
  assert.deepEqual(resultSummary([fixed, tied, unread]), resultSummary([fixed, tied, fresh]))
  assert.equal(resultSummary([fixed, tied, unread]).assessment.contribution, 'unverified')
  assert.equal(resultSummary([fixed, { ...fresh, review: undefined }]).assessment.independentGains, 0)
  assert.equal(resultSummary([fixed, { ...fresh, source: 'history' }]).assessment.independentGains, 0)
  assert.equal(resultSummary([fixed, { ...fresh, review: { status: 'overlap', reason: '重复' } }]).assessment.independentGains, 0)
  assert.match(resultSummary([fixed, { ...fresh, review: undefined }]).limitations.join(''), /未追加独立新验证任务/)
  assert.ok(originalSummary([control, tied]).eligible.includes('keep'))
  assert.equal(originalSummary([control]).assessment.independentGains, 0)
  assert.match(originalSummary([control]).limitations.join(''), /未追加独立新验证任务/)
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
  assert.equal(resultSummary([mixed, control]).assessment.independentGains, 0)
  delete mixed.originalVerdict!.findings
  assert.equal(resultSummary([mixed, control]).assessment.independentGains, 0)
  const improved = grouped('gain', ['pass', 'fail'], ['pass', 'pass'])
  improved.candidateVerdict!.findings!.reverse()
  assert.equal(resultSummary([improved, control]).assessment.independentGains, 1)
  improved.review!.independentCoverage = []
  assert.equal(resultSummary([improved, control]).assessment.independentGains, 0)
})

test('a withdrawn criterion requires a replacement without erasing any valid counterexample', () => {
  const partial = grouped('first', ['uncertain', 'fail'], ['uncertain', 'pass'])
  partial.reassessment = { outcome: 'invalid', reason: 'PRIVATE', affected: ['identifier'] }
  assert.ok(!resultSummary([partial]).eligible.includes('adopt'))
  const replacement = grouped('another', ['fail', 'pass'], ['pass', 'pass'])
  assert.ok(!resultSummary([partial, replacement]).eligible.includes('adopt'))
  replacement.review!.independentCoverage = ['identifier']
  const result = resultSummary([partial, replacement])
  assert.ok(result.eligible.includes('adopt'))
  assert.equal(result.checked, 2)
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE|identifier/)
  partial.candidateVerdict = grouped('other', [], ['uncertain', 'fail']).candidateVerdict
  assert.ok(!resultSummary([partial, replacement]).eligible.includes('adopt'))
  partial.reassessment.outcome = 'unresolved'
  assert.ok(!resultSummary([partial, replacement]).eligible.includes('adopt'))
})

test('a fully retired task has no score and cannot be replaced by an unrelated improvement', () => {
  const retired = pair('withdrawn', 'validation', 'uncertain', 'uncertain')
  retired.review!.covers = ['identifier']
  retired.reassessment = { outcome: 'invalid', reason: 'PRIVATE', affected: ['identifier'] }
  const replacement = grouped('another', ['fail', 'fail'], ['pass', 'pass'])
  assert.ok(!resultSummary([retired, replacement]).eligible.includes('adopt'))
  replacement.review!.independentCoverage = ['identifier', 'amount']
  const summary = resultSummary([retired, replacement])
  assert.equal(summary.checked, 1)
  assert.equal(summary.passed, 1)
  assert.equal(summary.assessment.observations?.selected.first.invalid, 1)
  assert.ok(summary.eligible.includes('adopt'))
  replacement.reassessment = { outcome: 'unresolved', reason: 'PRIVATE' }
  assert.ok(!resultSummary([retired, replacement]).eligible.includes('adopt'))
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
    assert.equal(resultSummary([previous, task('validation', first)]).assessment.independentGains, 0)
    assert.equal(resultSummary([previous, { ...changed, review: undefined }]).assessment.independentGains, 0)
    assert.equal(resultSummary([previous, changed]).assessment.independentGains, 1)
    assert.ok(resultSummary([previous, changed]).eligible.includes('adopt'))
    changed.review = { status: 'overlap', reason: 'Equivalent for the requested operation.' }
    const result = resultSummary([previous, changed])
    assert.equal(result.assessment.independentGains, 0)
    assert.match(result.limitations.join(''), /未追加独立新验证任务/)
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
      assert.ok(!result.eligible.includes('adopt'))
      assert.doesNotMatch(JSON.stringify(result), /PRIVATE/)
    }
    assert.ok(!resultSummary([], policy).eligible.includes('adopt'))
    assert.ok(!resultSummary([pair('移除', 'ablation'), fixed, fresh], policy).eligible.includes('adopt'))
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
    assert.ok(result.eligible.includes('adopt'))
    assert.equal(result.assessment.fulfillment, 'met')
    assert.equal(result.assessment.comparison, 'inconclusive')
    assert.equal(result.assessment.gains, 0)
    for (const policy of ['independent', 'repair'] as const) {
      const partial = resultSummary([fixed, control, row], policy, undefined, setup, { repairTarget: 1 })
      assert.ok(partial.eligible.includes('adopt'))
      assert.equal(partial.assessment.unverifiedPairs, 1)
    }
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
      const explicit = resultSummary([fixed, control, fresh], policy, undefined, {
        baseline: [shared], candidate: [...candidate],
      }, { recommendation: 'adopt' })
      assert.ok(!explicit.eligible.includes('adopt'))
      assert.notEqual(explicit.decision, 'adopt')
      assert.equal(result.decision, 'no_selection')
      assert.equal(result.assessment.next?.action, 'finish')
      assert.equal(result.assessment.baseline, 'unmet')
      assert.ok(result.assessment.gaps?.length)
      const { next, baseline, gaps, gapDetails, observations, ...facts } = result.assessment
      assert.deepEqual(gapDetails?.selected, [])
      assert.ok(gapDetails?.baseline.length)
      assert.deepEqual(gapDetails?.comparison, policy === 'repair' ? ['尚无可比证据证明指定故障在原版失败、受测版通过。'] : [])
      assert.equal(observations?.selected.first.passed, policy === 'specified' ? 2 : 3)
      assert.deepEqual(facts, {
        fulfillment: 'met', recommendation: 'pending',
        ...(policy === 'repair' && { repair: { status: 'unverified', preservedCases: 0 } }),
        publicGains: 0, unpaired: 0, unverifiedPairs: 0,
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
  assert.ok(noGain.eligible.includes('keep'))
  assert.ok(noGain.eligible.includes('adopt'))
  assert.equal(noGain.decision, 'no_selection')
  assert.match(noGain.conclusion, /尚未提交选版建议/)
  const devOnly = resultSummary([fixed], 'independent', undefined, setup)
  assert.equal(devOnly.assessment.independentGains, 0)
  assert.match(devOnly.limitations.join(''), /未追加独立新验证任务/)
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
  assert.ok(result().eligible.includes('adopt'))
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
  assert.equal(noFix.assessment.fulfillment, 'met')
  assert.equal(noFix.assessment.repair?.status, 'unverified')
})

test('mixed requirement movements remain visible and block a positive recommendation', () => {
  const row = grouped('mixed', ['pass', 'fail'], ['fail', 'pass'])
  const result = resultSummary([row], 'independent', undefined, setup)
  assert.ok(!result.eligible.includes('adopt'))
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
  for (const row of [{ ...gain, kind: 'development' as const }]) {
    const result = resultSummary([row], 'independent', undefined, setup, {
      acceptance: {
        id: 'private', startedAt: 0, updatedAt: 1, candidate: 1, conditions: [], cases: [],
        proofs: [], notes: [], status: 'completed',
        basis: { purpose: 'final', objectives: [], tradeoffs: [], conditions: [], at: 0 },
      },
    })
    assert.equal(result.assessment.gains, 1)
    assert.equal(result.assessment.independentGains, 0)
    assert.match(result.limitations.join(''), /未追加独立新验证任务/)
  }
})
