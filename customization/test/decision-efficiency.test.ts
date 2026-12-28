import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Answer, Comparison, Run } from '../contract.ts'
import { conditionTitle } from '../src/acceptance-contract.ts'
import { deployedComponentDigest } from '../src/components.ts'
import { compareEfficiency, readEfficiency } from '../src/decision-efficiency.ts'
import { digest, taskInput } from '../src/execution.ts'
import type { Execution } from '../src/project-contract.ts'

const configs = { baseline: [], candidate: [{ name: 'rule', summary: 'rule', markdown: 'rule' }] }
const time = {
  metric: 'durationMs', role: 'objective', quote: '平均答题耗时至少降低 20%。',
  comparison: 'paired', statistic: 'mean', normalized: { value: '20', unit: 'percent' }, rationale: 'PRIVATE initial paired mean, in percent',
}
const calls = {
  metric: 'requests', role: 'tradeoff', quote: '允许答题模型请求次数每题平均增加 1 次。',
  comparison: 'paired', statistic: 'mean', normalized: { value: '1', unit: 'requests' }, rationale: 'PRIVATE permitted incremental requests',
}
const condition = {
  id: 'C1', kind: 'behavior', requirement: 'Keep IDs', description: 'Zeros',
  method: 'exact', status: 'passed',
} as const
function answer(durationMs: number, requests: number): Answer {
  return {
    durationMs, skillRead: false, output: '007',
    usage: { requests, reportedRequests: 1, input: 1, output: 1 },
  }
}

function sample(id: string, before: Answer, after: Answer): Comparison {
  return {
    kind: 'validation', source: 'agent', caseId: id,
    check: { label: 'ids', prompt: id, purpose: 'test', expected: '007', match: 'exact',
      requirements: [conditionTitle(condition)] },
    review: { status: 'accept', reason: 'new', literalBasis: 'Preserve each ID exactly.', covers: [conditionTitle(condition)] },
    original: before, candidate: after,
    originalVerdict: { status: 'pass', reason: 'ok' },
    candidateVerdict: { status: 'pass', reason: 'ok' },
    executionIds: { original: id + 'before', candidate: id + 'after' },
  }
}

function receipts(rows: Comparison[]): Execution[] {
  return rows.flatMap(row => (['candidate', 'original'] as const).map(side => ({
    id: row.executionIds![side]!, side, status: 'completed' as const, scope: row.kind,
    at: 10, endedAt: 15, revision: 1, task: 'ids', version: side, input: taskInput(row.check),
    environment: 'test', answerDigest: digest(row[side]),
    components: digest((side === 'candidate' ? configs.candidate : configs.baseline).map(deployedComponentDigest)),
  })))
}

const scope = { scope: 'all', unit: 'inputs', window: 'answer', includeFailures: true }
const limit = {
  ...time, quote: '每次答题不超过一秒。', comparison: 'selected', statistic: 'each',
  normalized: { value: '1', unit: 'seconds' },
}

function scenario(targets: (Partial<typeof scope> & typeof time & {
  count?: number; percentile?: number; side?: string; caseIds?: string[]
})[] = [time, calls]) {
  const row = sample('input', answer(1000, 2), answer(800, 3))
  const rows = [row]
  const run = { goal: targets.map(t => t.quote).join(' '), executionEnvironment: 'test',
    selectedAttempt: 1, versionKind: 'bundle', comparisons: rows, executionHistory: receipts(rows) } as Run
  run.interpretation = { version: 1, revision: 1, at: 5, efficiency: readEfficiency(run,
    targets.map(item => ({ ...scope, ...item }))) }
  const measure = () => compareEfficiency(rows, new Set(rows), run, configs)
  const refresh = () => { run.executionHistory = receipts(rows) }
  return { rows, row, run, measure, refresh }
}

test('a quoted objective and tradeoff use answer receipts without a review', () => {
  const { measure, row, refresh, run } = scenario()
  assert.equal(run.acceptance, undefined)
  assert.partialDeepStrictEqual(measure()[0], { status: 'met', before: 1000, after: 800, pairs: 1, delta: -200 })
  assert.partialDeepStrictEqual(measure()[1], { status: 'met', before: 2, after: 3, role: 'tradeoff' })
  row.candidate = answer(801, 4)
  refresh()
  assert.deepEqual(measure().map(m => m.status), ['unmet', 'unmet'])
  delete run.interpretation
  assert.deepEqual(measure().map(m => m.status), ['observed', 'observed'])
})

test('verify source, algorithm and units without guessing an undeclared denominator', () => {
  const run = { goal: time.quote } as Run
  const declared = { ...scope, ...time }
  assert.equal(readEfficiency(run, [declared, declared])!.length, 1)
  assert.equal(readEfficiency(run, []), undefined)
  for (const field of [
    { statistic: undefined }, { normalized: undefined }, { quote: 'invented' },
    { normalized: { value: '0', unit: 'percent' } }, { comparison: 'selected' },
    { statistic: 'percentile', percentile: 101 }, { metric: 'requests', normalized: { value: '1', unit: 'ms' } },
  ]) assert.throws(() => readEfficiency(run, [{ ...declared, ...field }]))
  const read = (spec: Partial<typeof declared>) => scenario([{ ...time, ...spec }]).measure()[0]
  assert.equal(read({ statistic: 'unsupported' }).status, 'unverified')
  assert.equal(read({ scope: 'unknown' }).status, 'unverified')
  assert.equal(read({ window: 'unknown' }).status, 'unverified')
  assert.equal(read({ includeFailures: undefined }).status, 'unverified')
  assert.equal(read({ normalized: { value: '0.2', unit: 'seconds' }, quote: '平均答题耗时至少减少 0.2 秒。' }).status, 'met')
})

test('a successful-only mean excludes failed pairs while preserving their count', () => {
  for (const includeFailures of [true, false]) {
    const { rows, refresh, measure } = scenario([{ ...time, includeFailures }])
    const bad = sample('failed', answer(1000, 1), answer(1500, 1))
    bad.candidateVerdict!.status = 'fail'
    bad.candidate!.output = '7'
    rows.push(bad)
    refresh()
    const result = measure()[0]
    assert.equal(result.pairs, includeFailures ? 2 : 1)
    assert.equal(result.status, includeFailures ? 'unmet' : 'met')
    assert.equal(result.missing, 0)
    assert.equal(result.excluded ?? 0, includeFailures ? 0 : 1)
  }
})

test('the exact decimal threshold applies to paired means, never to an average of per-row ratios', () => {
  const { rows, row, refresh, measure } = scenario([
    { ...time, quote: 'Reduce mean answer duration by 0.07%.', normalized: { value: '0.07', unit: 'percent' } },
  ])
  row.original = answer(9900, 1)
  row.candidate = answer(9892, 1)
  const small = sample('short', answer(100, 1), answer(101, 1))
  rows.push(small)
  refresh()
  assert.equal(measure()[0].delta, -3.5)
  assert.equal(measure()[0].status, 'met')
  row.candidate!.durationMs++
  refresh()
  assert.equal(measure()[0].status, 'unmet')
  row.original!.durationMs = small.original!.durationMs = 0
  refresh()
  assert.equal(measure()[0].status, 'unverified')
})

test('missing, mismatched, repeated and stale receipts cannot certify a favorable subset', () => {
  for (const patch of [
    { scope: 'installation' }, { side: 'original' }, { environment: 'other' }, { input: 'other' },
    { components: 'other' }, { answerDigest: 'other' }, { status: 'reused' }, { revision: 2 },
  ]) {
    const { run, measure } = scenario()
    Object.assign(run.executionHistory![0], patch)
    assert.equal(measure()[0].status, 'unverified')
  }
  const { rows, run, measure, refresh } = scenario()
  run.executionHistory!.push(run.executionHistory![0])
  assert.equal(measure()[0].status, 'unverified')
  const second = sample('second', answer(1000, 10), answer(1, 1))
  rows.push(second)
  delete second.candidate!.usage
  refresh()
  assert.partialDeepStrictEqual(measure()[1], { pairs: 1, missing: 1, status: 'unverified' })
  run.executionHistory!.find(t => t.id === second.executionIds!.candidate)!.trace =
    { source: 'codex', capture: 'partial', requests: 1, gaps: [], reads: [], calls: [] }
  assert.partialDeepStrictEqual(measure()[1], { pairs: 2, missing: 0 })
})

test('a per-attempt ceiling includes repeats and a known violation survives a missing answer', () => {
  const { run, row, measure } = scenario([limit])
  row.candidateOnly = true
  delete row.original
  delete row.originalVerdict
  assert.partialDeepStrictEqual(measure()[0], { status: 'met', side: 'candidate', samples: 1, pairs: 0 })
  const repeated = sample('input', answer(10, 2), answer(1001, 5))
  repeated.executionIds = { candidate: 'again' }
  row.repetitions = [repeated]
  assert.partialDeepStrictEqual(measure()[0], { status: 'unverified', missing: 1 })
  run.executionHistory!.push(receipts([repeated])[0])
  assert.partialDeepStrictEqual(measure()[0], { status: 'unmet', violations: 1, samples: 2, selected: 1001 })
  run.interpretation!.efficiency![0].count = 2
  assert.partialDeepStrictEqual(measure()[0], { status: 'unmet', missing: 1 })
})

test('a ceiling on the original does not require a candidate', () => {
  const { run, row, measure } = scenario([limit])
  run.versionKind = 'baseline'
  delete run.selectedAttempt
  delete row.candidate
  delete row.candidateVerdict
  assert.partialDeepStrictEqual(measure()[0], { status: 'met', side: 'original', selected: 1000 })
  run.executionHistory![1].components = 'another'
  assert.equal(measure()[0].status, 'unverified')
})

test('P95 for 20 distinct files needs 20 inputs and uses the nineteenth measurement', () => {
  const { rows, refresh, measure } = scenario([
    { ...limit, statistic: 'percentile', quote: '20 份文件的第 95 百分位耗时不超过 3 秒。', percentile: 95,
      unit: 'files', count: 20, normalized: { value: '3', unit: 'seconds' } },
    { ...limit, statistic: 'mean', unit: 'files', count: 20, quote: '20 份文件首答平均不超过一秒。' },
  ])
  rows.length = 0
  for (let n = 1; n <= 20; n++) {
    const row = sample('input' + n, answer(5000, 1), answer(n === 20 ? 5000 : 3000, 1))
    row.check.fileTask = { inputs: { 'input.txt': String(Math.min(n, 19)) }, outputs: {}, outputMode: 'fixed' }
    rows.push(row)
  }
  refresh()
  assert.partialDeepStrictEqual(measure()[0], { status: 'unverified', samples: 19, missing: 1 })
  rows.at(-1)!.check.fileTask!.inputs['input.txt'] = '20'
  refresh()
  const [tail, mean] = measure()
  assert.partialDeepStrictEqual(tail, { status: 'met', samples: 20, selected: 3000 })
  assert.partialDeepStrictEqual(mean, { status: 'unmet', samples: 20, selected: 3100 })
})
