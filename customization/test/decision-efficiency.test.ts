import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Answer, Comparison } from '../contract.ts'
import { conditionTitle, type AcceptanceSpace } from '../src/acceptance-contract.ts'
import { componentDigest } from '../src/components.ts'
import { originalSummary, resultSummary } from '../src/decision.ts'
import { readEfficiency } from '../src/decision-efficiency.ts'
import { digest } from '../src/execution.ts'
import type { Execution } from '../src/project-contract.ts'

const configs = { baseline: [], candidate: [{ name: 'rule', summary: 'rule', markdown: 'rule' }] }
const time = {
  metric: 'durationMs', role: 'objective', quote: '平均答题耗时至少降低 20%。',
  target: '20%', rationale: 'PRIVATE initial paired mean, in percent',
}
const calls = {
  metric: 'requests', role: 'tradeoff', quote: '允许答题模型请求次数每题平均增加 1 次。',
  target: '1 次', rationale: 'PRIVATE permitted incremental requests',
}
const condition = {
  id: 'C1', kind: 'behavior', requirement: 'Keep IDs', description: 'Zeros',
  method: 'exact', status: 'passed',
} as const
const group = {
  id: 'V1', category: 'routine', purpose: 'list', capability: 'zeros', evidence: 'IDs',
  method: 'paired', conditionIds: ['C1'], count: 1,
} as const

function answer(durationMs: number, requests: number): Answer {
  return {
    durationMs, skillRead: false, output: '007',
    usage: { requests, reportedRequests: 1, input: 1, output: 1 },
  }
}

function sample(id: string, before: Answer, after: Answer): Comparison {
  return {
    kind: 'validation', source: 'agent', planId: 'V1', planSample: 1,
    check: { label: 'ids', prompt: id, purpose: 'test', expected: '007', match: 'exact' },
    review: { status: 'accept', reason: 'new', covers: [conditionTitle(condition)] },
    original: before, candidate: after,
    originalVerdict: { status: 'pass', reason: 'ok' },
    candidateVerdict: { status: 'pass', reason: 'ok' },
    executionIds: { original: id + 'before', candidate: id + 'after' },
  }
}

function receipts(rows: Comparison[]): Execution[] {
  return rows.flatMap(row => (['candidate', 'original'] as const).map(side => ({
    id: row.executionIds![side]!, side, status: 'completed' as const, scope: row.kind,
    at: 10, endedAt: 15, revision: 1, task: 'ids', version: 'demo', input: digest([row.check.prompt, undefined]),
    environment: 'test', answerDigest: digest(row[side]),
    components: digest((side === 'candidate' ? configs.candidate : configs.baseline).map(componentDigest)),
  })))
}

function scenario(targets: (typeof time & {
  normalized?: { value: string; unit: string }
  statistic?: string
  includeFailures?: boolean
})[] = [time, calls]) {
  const row = sample('PRIVATE1', answer(1000, 2), answer(800, 3))
  const rows = [row]
  const passages = {
    objectives: targets.filter(item => item.role === 'objective').map(item => item.quote),
    tradeoffs: targets.filter(item => item.role === 'tradeoff').map(item => item.quote),
  }
  const goal = 'Keep IDs. ' + targets.map(item => item.quote).join(' ')
  const acceptance: AcceptanceSpace = {
    id: 'private', candidate: 1, status: 'completed', startedAt: 1, updatedAt: 30,
    conditions: [condition], proofs: [], cases: [], notes: [],
    basis: {
      purpose: 'final', at: 5, conditions: ['C1'], ...passages,
      efficiency: readEfficiency(goal, passages, targets),
    },
    casePlan: { rationale: 'PRIVATE', items: [{ ...group, conditionIds: ['C1'] }] },
  }
  const context = { goal, selectedAttempt: 1, acceptance, executionHistory: receipts(rows), executionEnvironment: 'test' }
  const result = () => resultSummary(rows, 'independent', undefined, configs, context)
  return { rows, row, context, acceptance, result }
}

test('a quality tie can meet a locked efficiency objective within the permitted tradeoff', () => {
  const { result, row, context, rows } = scenario()
  const summary = result()
  assert.equal(summary.assessment.fulfillment, 'met')
  assert.equal(summary.assessment.comparison, 'tie')
  assert.equal(summary.assessment.gains, 0)
  assert.equal(summary.assessment.independentGains, 0)
  assert.ok(summary.eligible.includes('adopt'))
  assert.match(summary.conclusion, /效率目标/)
  assert.doesNotMatch(JSON.stringify(summary), /PRIVATE|平均答题耗时|允许答题模型/)
  assert.deepEqual(summary.assessment.efficiency, [
    { metric: 'durationMs', role: 'objective', scope: 'initial', target: '20%', status: 'met',
      pairs: 1, missing: 0, before: 1000, after: 800, delta: -200 },
    { metric: 'requests', role: 'tradeoff', scope: 'initial', target: '1 次', status: 'met',
      pairs: 1, missing: 0, before: 2, after: 3, delta: 1 },
  ])
  row.candidate!.durationMs++
  context.executionHistory = receipts(rows)
  assert.equal(result().assessment.efficiency![0].status, 'unmet')
  assert.ok(!result().eligible.includes('adopt'))
  row.original!.output = '7'
  row.originalVerdict!.status = 'fail'
  row.candidate = answer(700, 4)
  context.executionHistory = receipts(rows)
  const violation = result()
  assert.equal(violation.assessment.independentGains, 1)
  assert.equal(violation.assessment.efficiency![1].status, 'unmet')
  assert.ok(!violation.eligible.includes('adopt'))
})

test('tradeoffs, unbound quotes and faster answers alone supply no authority to switch', () => {
  const { row, result, context, acceptance } = scenario([calls])
  assert.ok(result().eligible.includes('keep'))
  acceptance.basis!.efficiency = undefined
  acceptance.basis!.objectives = ['业务表中耗时应下降 20%。']
  assert.equal(result().assessment.efficiency![0].role, 'observation')
  assert.equal(result().assessment.efficiency![0].delta, -200)
  assert.ok(!result().eligible.includes('adopt'))
  delete row.candidate!.usage
  context.executionHistory = receipts([row])
  const observation = result().assessment.efficiency![1]
  assert.equal(observation.status, 'unverified')
  assert.equal(observation.pairs, 0)
  assert.equal(observation.after, undefined)
  assert.ok(!result().eligible.includes('adopt'))
  const target = scenario()
  assert.ok(!originalSummary(target.rows, 'independent', undefined, target.context).eligible.includes('keep'))
  target.acceptance.basis!.efficiency!.pop()
  target.row.candidate = answer(700, 20)
  target.context.executionHistory = receipts(target.rows)
  assert.equal(target.result().assessment.efficiency![0].status, 'met')
  assert.ok(!target.result().eligible.includes('adopt'), 'an omitted tradeoff must remain open')
})

test('the source, target literal, role and unit must agree with the predeclared quote', () => {
  const goal = '另一个要求是' + time.quote
  const basis = { objectives: [time.quote], tradeoffs: [] }
  assert.equal(readEfficiency(goal, basis, [time])![0].quote, time.quote)
  assert.throws(() => readEfficiency(time.quote, basis, [{ ...time, role: 'tradeoff' }]))
  assert.throws(() => readEfficiency(time.quote, basis, [time, time]))
  assert.throws(() => readEfficiency(time.quote, basis, [{ ...time, target: '0%' }]))
  assert.throws(() => readEfficiency(time.quote, basis, [{ ...time, normalized: { value: '2', unit: 'percent' } }]))
  assert.throws(() => readEfficiency(calls.quote, { objectives: [], tradeoffs: [calls.quote] },
    [{ ...calls, metric: 'durationMs' }]))
  const fractional = { ...time, quote: 'Reduce average answering time by at least 0.2 s.', target: '0.2 s' }
  assert.ok(scenario([fractional]).result().eligible.includes('adopt'))
  const requests = { ...calls, quote: 'Reduce mean requests per answer by 1 request.', role: 'objective', target: '1 request' }
  const { result, row, context } = scenario([requests])
  row.original = answer(1000, 4)
  context.executionHistory = receipts([row])
  assert.ok(result().eligible.includes('adopt'))
})

test('a quoted localized quantity can be normalized and an unsupported statistic stays unverified', () => {
  const localized = scenario([{
    ...time, quote: '平均答题耗时至少降低两成', target: '两成',
    normalized: { value: '20', unit: 'percent' }, statistic: 'mean', includeFailures: true,
  }]).result()
  assert.equal(localized.assessment.efficiency![0].status, 'met')
  assert.equal(localized.assessment.efficiency![0].target, '20%')
  assert.equal(localized.assessment.efficiency![0].includeFailures, true)
  const unsupported = scenario([{
    ...time, quote: '答题耗时 P95 至少降低 20%。', statistic: 'unsupported',
  }]).result()
  assert.equal(unsupported.assessment.efficiency![0].status, 'unverified')
  assert.equal(unsupported.assessment.efficiency![0].after, undefined)
  assert.ok(!unsupported.eligible.includes('adopt'))
  assert.match(unsupported.assessment.gaps!.join(''), /不支持.*统计口径/)
})

test('successful-only means honor a predeclared denominator without hiding the failed task', () => {
  for (const includeFailures of [true, false]) {
    const { acceptance, rows, result, context } = scenario([{ ...time, includeFailures }])
    const bad = sample('failed', answer(1000, 1), answer(1500, 1))
    bad.candidateVerdict!.status = 'fail'
    bad.candidate!.output = '7'
    bad.planSample = 2
    rows.push(bad)
    Object.assign(acceptance.casePlan!.items[0], { count: 2, planVersion: 1, reason: 'predeclared' })
    context.executionHistory = receipts(rows)
    const measured = result()
    const observation = measured.assessment.efficiency![0]
    assert.equal(observation.pairs, includeFailures ? 2 : 1)
    assert.equal(observation.status, includeFailures ? 'unmet' : 'met')
    assert.equal(observation.missing, 0)
    assert.equal(measured.assessment.fulfillment, 'unmet')
    assert.ok(!measured.eligible.includes('adopt'))
  }
})

test('the exact decimal threshold applies to paired means, never to an average of per-row ratios', () => {
  const { rows, row, acceptance, context, result } = scenario([
    { ...time, quote: 'Reduce mean answer duration by 0.07%.', target: '0.07%' },
  ])
  row.original = answer(9900, 1)
  row.candidate = answer(9892, 1)
  const small = sample('short', answer(100, 1), answer(101, 1))
  small.planSample = 2
  rows.push(small)
  acceptance.casePlan!.items[0].count = 2
  context.executionHistory = receipts(rows)
  assert.equal(result().assessment.efficiency![0].delta, -3.5)
  assert.ok(result().eligible.includes('adopt'))
  row.candidate!.durationMs++
  context.executionHistory = receipts(rows)
  assert.ok(!result().eligible.includes('adopt'))
  row.original!.durationMs = small.original!.durationMs = 0
  context.executionHistory = receipts(rows)
  assert.equal(result().assessment.efficiency![0].status, 'unverified')
})

test('a target cannot offset a task loss', () => {
  const { row, result, acceptance, context } = scenario([time])
  row.candidate!.output = '7'
  row.candidateVerdict!.status = 'fail'
  context.executionHistory = receipts([row])
  const regressed = result()
  assert.equal(regressed.assessment.losses, 1)
  assert.equal(regressed.assessment.efficiency![0].status, 'met')
  assert.equal(regressed.assessment.fulfillment, 'unmet')
  assert.ok(!regressed.eligible.includes('adopt'))
  row.candidateVerdict!.status = 'pass'
  delete row.original
  delete row.originalVerdict
  row.candidateOnly = true
  acceptance.casePlan!.items[0].method = 'selected'
  assert.equal(result().assessment.fulfillment, 'met')
  assert.equal(result().assessment.efficiency![0].status, 'unverified')
  assert.ok(!result().eligible.includes('adopt'))
})

test('missing receipts, stale scope, replay and absent counters never authorize a favorable subset', () => {
  for (const change of [
    (t: Execution) => { t.at = 1 },
    (t: Execution) => { t.scope = 'installation' },
    (t: Execution) => { t.side = 'original' },
    (t: Execution) => { t.environment = 'other' },
    (t: Execution) => { t.input = 'other' },
    (t: Execution) => { t.components = 'other' },
    (t: Execution) => { t.answerDigest = 'other' },
    (t: Execution) => { t.status = 'reused' },
  ]) {
    const { context, result } = scenario()
    change(context.executionHistory[0])
    assert.ok(!result().eligible.includes('adopt'))
    assert.equal(result().assessment.efficiency![0].status, 'unverified')
  }
  const { rows, context, result, acceptance } = scenario()
  context.executionHistory.forEach(receipt => { receipt.input = 'same wrong task' })
  assert.ok(!result().eligible.includes('adopt'))
  context.executionHistory = receipts(rows)
  const second = sample('PRIVATE2', answer(1000, 10), answer(1, 1))
  second.planSample = 2
  rows.push(second)
  acceptance.casePlan!.items[0].count = 2
  delete second.candidate!.usage
  context.executionHistory = receipts(rows)
  assert.ok(!result().eligible.includes('adopt'))
  assert.equal(result().assessment.fulfillment, 'met')
  assert.equal(result().assessment.efficiency![1].pairs, 1)
  assert.equal(result().assessment.efficiency![1].missing, 1)
  assert.equal(result().assessment.efficiency![1].status, 'unverified')
  second.candidate = answer(1, 1)
  context.executionHistory = receipts(rows)
  assert.ok(result().eligible.includes('adopt'))
  context.goal += ' New instructions.'
  assert.ok(!result().eligible.includes('adopt'))
  assert.equal(result().assessment.efficiency![0].target, undefined)
})

test('later groups and repeats cannot dilute earlier costs or erase counterexamples', () => {
  const { row, rows, result, acceptance, context } = scenario([time])
  row.candidate = answer(1001, 1)
  const added = sample('PRIVATE2', answer(1000, 5), answer(1, 1))
  added.planId = 'V2'
  rows.push(added)
  acceptance.casePlan!.items.push({ ...acceptance.casePlan!.items[0], id: 'V2', planVersion: 2 })
  context.executionHistory = receipts(rows)
  assert.equal(result().assessment.efficiency![0].pairs, 1)
  assert.ok(!result().eligible.includes('adopt'))
  const replacement = sample('PRIVATE3', answer(1000, 1), answer(790, 1))
  rows.push(replacement)
  context.executionHistory = receipts(rows)
  assert.equal(result().assessment.efficiency![0].pairs, 2)
  assert.ok(!result().eligible.includes('adopt'))
  row.candidate = answer(790, 1)
  context.executionHistory = receipts(rows)
  assert.ok(result().eligible.includes('adopt'))
  const repeat: Comparison = {
    ...row, original: undefined, originalVerdict: undefined, executionIds: { candidate: 'another' },
    candidate: answer(2, 1), candidateVerdict: { status: 'fail', reason: 'disputed' },
  }
  row.repetitions = [repeat]
  assert.equal(result().assessment.efficiency![0].pairs, 2)
  assert.equal(result().assessment.fulfillment, 'unverified')
  assert.ok(!result().eligible.includes('adopt'))
  repeat.candidate!.output = '7'
  assert.equal(result().assessment.fulfillment, 'unmet')
  assert.ok(!result().eligible.includes('adopt'))
})

test('a development comparison cannot occupy a final measurement slot or count as a missing pair', () => {
  const { result, context, rows, row } = scenario([time])
  const devRow = sample('ARCHIVED', answer(100, 2), answer(200, 2))
  devRow.kind = 'development'
  rows.unshift(devRow)
  context.executionHistory = receipts(rows)
  const { assessment, eligible } = result()
  assert.equal(assessment.efficiency![0].missing, 0)
  assert.equal(assessment.efficiency![0].pairs, 1)
  assert.equal(assessment.efficiency![0].after, row.candidate!.durationMs)
  assert.ok(eligible.includes('adopt'))
  rows.pop()
  assert.equal(result().assessment.efficiency![0].missing, 1)
  assert.ok(!result().eligible.includes('adopt'))
})
