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

function scenario(targets = [time, calls]) {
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
  assert.equal(summary.decision, 'adopt')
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
  assert.equal(result().decision, 'no_selection')
  row.original!.output = '7'
  row.originalVerdict!.status = 'fail'
  row.candidate = answer(700, 4)
  context.executionHistory = receipts(rows)
  const violation = result()
  assert.equal(violation.assessment.independentGains, 1)
  assert.equal(violation.assessment.efficiency![1].status, 'unmet')
  assert.equal(violation.decision, 'no_selection')
})

test('tradeoffs, unbound quotes and faster answers alone supply no authority to switch', () => {
  const { row, result, context, acceptance } = scenario([calls])
  assert.equal(result().decision, 'keep')
  acceptance.basis!.efficiency = undefined
  acceptance.basis!.objectives = ['业务表中耗时应下降 20%。']
  assert.equal(result().assessment.efficiency![0].role, 'observation')
  assert.equal(result().assessment.efficiency![0].delta, -200)
  assert.equal(result().decision, 'no_selection')
  delete row.candidate!.usage
  context.executionHistory = receipts([row])
  const observation = result().assessment.efficiency![1]
  assert.equal(observation.status, 'unverified')
  assert.equal(observation.pairs, 0)
  assert.equal(observation.after, undefined)
  assert.equal(result().decision, 'no_selection')
  const target = scenario()
  assert.equal(originalSummary(target.rows, 'independent', undefined, target.context).decision, 'no_selection')
  target.acceptance.basis!.efficiency!.pop()
  target.row.candidate = answer(700, 20)
  target.context.executionHistory = receipts(target.rows)
  assert.equal(target.result().assessment.efficiency![0].status, 'met')
  assert.equal(target.result().decision, 'no_selection', 'an omitted tradeoff must remain open')
})

test('the source, target literal, role and unit must agree with the predeclared quote', () => {
  const goal = '不要' + time.quote
  const basis = { objectives: [time.quote], tradeoffs: [] }
  assert.throws(() => readEfficiency(goal, basis, [time]))
  assert.throws(() => readEfficiency(time.quote, basis, [{ ...time, role: 'tradeoff' }]))
  assert.throws(() => readEfficiency(time.quote, basis, [time, time]))
  assert.throws(() => readEfficiency(calls.quote, { objectives: [], tradeoffs: [calls.quote] },
    [{ ...calls, metric: 'durationMs' }]))
  const fractional = { ...time, quote: 'Reduce average answering time by at least 0.2 s.', target: '0.2 s' }
  assert.equal(scenario([fractional]).result().decision, 'adopt')
  const requests = { ...calls, quote: 'Reduce mean requests per answer by 1 request.', role: 'objective', target: '1 request' }
  const { result, row, context } = scenario([requests])
  row.original = answer(1000, 4)
  context.executionHistory = receipts([row])
  assert.equal(result().decision, 'adopt')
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
  assert.equal(result().decision, 'adopt')
  row.candidate!.durationMs++
  context.executionHistory = receipts(rows)
  assert.equal(result().decision, 'no_selection')
  row.original!.durationMs = small.original!.durationMs = 0
  context.executionHistory = receipts(rows)
  assert.equal(result().assessment.efficiency![0].status, 'unverified')
})

test('a target cannot offset a task loss or promote diagnostic and selected-only measurements', () => {
  const { row, result, acceptance, context } = scenario([time])
  acceptance.basis!.purpose = 'diagnostic'
  assert.equal(result().decision, 'no_selection')
  acceptance.basis!.purpose = 'final'
  row.candidate!.output = '7'
  row.candidateVerdict!.status = 'fail'
  context.executionHistory = receipts([row])
  const regressed = result()
  assert.equal(regressed.assessment.losses, 1)
  assert.equal(regressed.assessment.efficiency![0].status, 'met')
  assert.equal(regressed.assessment.fulfillment, 'unmet')
  assert.equal(regressed.decision, 'no_selection')
  row.candidateVerdict!.status = 'pass'
  delete row.original
  delete row.originalVerdict
  row.candidateOnly = true
  acceptance.casePlan!.items[0].method = 'selected'
  assert.equal(result().assessment.fulfillment, 'met')
  assert.equal(result().assessment.efficiency![0].status, 'unverified')
  assert.equal(result().decision, 'no_selection')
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
    assert.equal(result().decision, 'no_selection')
    assert.equal(result().assessment.efficiency![0].status, 'unverified')
  }
  const { rows, context, result, acceptance } = scenario()
  context.executionHistory.forEach(receipt => { receipt.input = 'same wrong task' })
  assert.equal(result().decision, 'no_selection')
  context.executionHistory = receipts(rows)
  const second = sample('PRIVATE2', answer(1000, 10), answer(1, 1))
  second.planSample = 2
  rows.push(second)
  acceptance.casePlan!.items[0].count = 2
  delete second.candidate!.usage
  context.executionHistory = receipts(rows)
  assert.equal(result().decision, 'no_selection')
  assert.equal(result().assessment.fulfillment, 'met')
  assert.equal(result().assessment.efficiency![1].pairs, 1)
  assert.equal(result().assessment.efficiency![1].missing, 1)
  assert.equal(result().assessment.efficiency![1].status, 'unverified')
  second.candidate = answer(1, 1)
  context.executionHistory = receipts(rows)
  assert.equal(result().decision, 'adopt')
  context.goal += ' New instructions.'
  assert.equal(result().decision, 'no_selection')
  assert.equal(result().assessment.efficiency![0].target, undefined)
})

test('later groups and repeats cannot dilute earlier costs or erase counterexamples', () => {
  const { row, rows, result, acceptance, context } = scenario([time])
  row.candidate = answer(1001, 1)
  const added = sample('PRIVATE2', answer(1000, 5), answer(1, 1))
  added.planId = 'V2'
  rows.push(added)
  acceptance.casePlan!.items.push({ ...acceptance.casePlan!.items[0], id: 'V2', reason: 'extra checks' })
  context.executionHistory = receipts(rows)
  assert.equal(result().assessment.efficiency![0].pairs, 1)
  assert.equal(result().decision, 'no_selection')
  const replacement = sample('PRIVATE3', answer(1000, 1), answer(790, 1))
  rows.push(replacement)
  context.executionHistory = receipts(rows)
  assert.equal(result().assessment.efficiency![0].pairs, 2)
  assert.equal(result().decision, 'no_selection')
  row.candidate = answer(790, 1)
  context.executionHistory = receipts(rows)
  assert.equal(result().decision, 'adopt')
  const repeat: Comparison = {
    ...row, original: undefined, originalVerdict: undefined, executionIds: { candidate: 'another' },
    candidate: answer(2, 1), candidateVerdict: { status: 'fail', reason: 'disputed' },
  }
  row.repetitions = [repeat]
  assert.equal(result().assessment.efficiency![0].pairs, 2)
  assert.equal(result().assessment.fulfillment, 'unverified')
  assert.equal(result().decision, 'no_selection')
  repeat.candidate!.output = '7'
  assert.equal(result().assessment.fulfillment, 'unmet')
  assert.equal(result().decision, 'no_selection')
})

test('an archived diagnosis cannot occupy a final measurement slot or count as a missing pair', () => {
  const { result, context, rows, row } = scenario([time])
  const diagnostic = sample('ARCHIVED', answer(100, 2), answer(200, 2))
  diagnostic.usedInReview = [1]
  rows.unshift(diagnostic)
  context.executionHistory = receipts(rows)
  const { assessment, decision } = result()
  assert.equal(assessment.efficiency![0].missing, 0)
  assert.equal(assessment.efficiency![0].pairs, 1)
  assert.equal(assessment.efficiency![0].after, row.candidate!.durationMs)
  assert.equal(decision, 'adopt')
  rows.pop()
  assert.equal(result().assessment.efficiency![0].missing, 1)
  assert.equal(result().decision, 'no_selection')
})
