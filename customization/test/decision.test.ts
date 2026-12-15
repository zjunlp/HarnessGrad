import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Comparison, Verdict } from '../contract.ts'
import { originalSummary, resultSummary } from '../src/decision.ts'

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

test('trial records observations without endorsing a candidate or an unchanged baseline', () => {
  for (const summarize of [resultSummary, originalSummary]) {
    const observed = summarize([control], 'trial')
    assert.equal(observed.decision, 'review')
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
  assert.equal(result.decision, 'recommend')
  assert.equal(result.checked, 2)
  assert.match(result.conclusion, /指定要求/)
  assert.doesNotMatch(result.conclusion, /独立|提升|泛化/)
  assert.equal(resultSummary([optional], 'specified').decision, 'review')
  assert.equal(
    resultSummary([fixed, pair('遗漏', 'validation', 'fail', 'fail')], 'specified').decision,
    'review',
  )
  assert.equal(originalSummary([pair('达标', 'development', 'pass')], 'specified').decision, 'keep')
  assert.equal(originalSummary([fixed], 'specified').decision, 'review')
})

test('repair requires the original public failure and a distinct passing control', () => {
  assert.equal(resultSummary([fixed, control], 'repair').decision, 'recommend')
  const missing = resultSummary([fixed], 'repair')
  assert.equal(missing.decision, 'review')
  assert.match(missing.conclusion, /另提供.*已通过/)
  assert.equal(resultSummary([fixed, { ...control, check: fixed.check }], 'repair').decision, 'review')
  assert.equal(
    resultSummary([pair('已通过', 'development', 'pass'), fixed, control], 'repair').decision,
    'review',
  )
  const loss = resultSummary([fixed, control, pair('旧任务', 'regression', 'pass', 'fail')], 'repair')
  assert.equal(loss.decision, 'review')
  assert.match(loss.limitations.join(''), /退步/)
  assert.equal(originalSummary([control], 'repair').decision, 'review')
})

test('independent evidence needs a gain and a confirmed read on the same new task', () => {
  assert.deepEqual(resultSummary([fixed, fresh]), resultSummary([fixed, fresh], 'independent'))
  assert.equal(resultSummary([fixed, fresh]).decision, 'recommend')
  const tied = pair('未改善', 'validation', 'pass')
  const unread = { ...fresh, candidate: { ...fresh.candidate!, skillRead: false } }
  assert.equal(resultSummary([fixed, tied]).decision, 'review')
  assert.equal(resultSummary([fixed, tied, unread]).decision, 'review')
  assert.equal(resultSummary([fixed, { ...fresh, review: undefined }]).decision, 'review')
  assert.equal(resultSummary([fixed, { ...fresh, source: 'history' }]).decision, 'review')
  assert.equal(
    resultSummary([fixed, { ...fresh, review: { status: 'overlap', reason: '重复' } }]).decision,
    'review',
  )
  assert.equal(originalSummary([control, tied]).decision, 'keep')
  assert.equal(originalSummary([control]).decision, 'review')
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
    assert.equal(resultSummary([previous, task('validation', first)]).decision, 'review')
    assert.equal(resultSummary([previous, { ...changed, review: undefined }]).decision, 'review')
    assert.equal(resultSummary([previous, changed]).decision, 'recommend')
    changed.review = { status: 'overlap', reason: 'Equivalent for the requested operation.' }
    const result = resultSummary([previous, changed])
    assert.equal(result.decision, 'review')
    assert.match(result.limitations.join(''), /未用新任务验证/)
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE|001/)
  }
})

test('questionable or incomplete evidence never automatically qualifies', () => {
  for (const policy of ['independent', 'specified', 'repair'] as const) {
    for (const invalid of [
      { ...fresh, error: 'PRIVATE' },
      { ...fresh, candidateVerdict: undefined },
      { ...fresh, originalVerdict: undefined },
      pair('不明', 'validation', 'uncertain'),
      pair('缺测', 'validation', 'pass', 'uncertain'),
      { ...fresh, review: { status: 'clarify' as const, reason: 'PRIVATE' } },
    ]) {
      const result = resultSummary([fixed, control, invalid], policy)
      assert.equal(result.decision, 'review')
      assert.doesNotMatch(JSON.stringify(result), /PRIVATE/)
    }
    assert.equal(resultSummary([], policy).decision, 'review')
    assert.equal(resultSummary([pair('移除', 'ablation'), fixed, fresh], policy).decision, 'review')
  }
})
