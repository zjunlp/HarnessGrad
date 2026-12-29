import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Comparison, Run } from '../contract.ts'
import { commissionProgress, readMeasurements, requiresFreshAnswer } from '../src/case-obligations.ts'
import { consoleSnapshot } from '../src/console-snapshot.ts'
import type { Runtime } from '../src/config.ts'
import { digest, taskInput } from '../src/execution.ts'

const quote = 'Check two different inputs, each twice.'
const rule = { quote, scope: 'all', side: 'candidate', count: 2, repeats: 1, unit: 'inputs' }
function fixture() {
  const run = { id: 'current', goal: quote, versionKind: 'bundle', selectedAttempt: 1,
    executionHistory: [], comparisons: [], executionEnvironment: 'test' } as unknown as Run
  function row(caseId: string, prompt: string, kind: Comparison['kind'] = 'development'): Comparison {
    return { caseId, kind, source: 'user', materialGroupId: 'development-inputs',
      check: { label: 'trial', purpose: 'verify', prompt, expected: 'OK', match: 'exact' } }
  }
  function answer(item: Comparison, id: string, side: 'original' | 'candidate' = 'candidate') {
    item[side] = { durationMs: 3, skillRead: null, output: 'OK' }
    item.executionIds = { ...item.executionIds, [side]: id }
    item[side === 'original' ? 'originalVerdict' : 'candidateVerdict'] = { status: 'pass', reason: 'matches' }
    run.executionHistory!.push({ id, task: item.check.label, status: 'completed', scope: item.kind, side,
      version: side, revision: 1, at: 1, endedAt: 2, components: side, input: taskInput(item.check),
      environment: 'test', answerDigest: digest(item[side]) })
    return item
  }
  function measure(...targets: Record<string, unknown>[]) {
    run.interpretation = { at: 1, version: 1, revision: 1, measurements: readMeasurements(run, targets) }
    return commissionProgress(run).requirements
  }
  return { run, row, answer, measure }
}

test('different submissions for identical input cannot supply an omitted input or an extra repeat', () => {
  const { run, row, answer, measure } = fixture()
  const first = answer(row('task', 'A'), 'first')
  first.repetitions = [answer(row('task', 'A'), 'second')]
  const other = answer(row('other', 'A'), 'other')
  other.repetitions = [answer(row('other', 'A'), 'fourth')]
  run.comparisons = [first, other]
  const [initial, named] = measure(rule, { ...rule, scope: 'cases', caseIds: ['task'], count: 1 })
  assert.partialDeepStrictEqual(initial, { inputs: 1, required: 4, missing: 2 })
  assert.deepEqual(named.executions.map(r => [r.executionId, r.repeat]), [['first', 0], ['second', 1]])
  const second = answer(row('task2', 'B'), 'third')
  second.repetitions = [{ ...second }]
  run.comparisons.push(second)
  assert.equal(measure(rule)[0].missing, 1)
  second.repetitions = [answer(row('task2', 'B'), 'new')]
  second.repetitions[0].candidateVerdict!.status = 'fail'
  second.repetitions[0].candidate!.output = 'wrong'
  run.executionHistory!.at(-1)!.answerDigest = digest(second.repetitions[0].candidate)
  assert.partialDeepStrictEqual(measure(rule)[0], { inputs: 2, missing: 0, failed: 1 })
})

test('only an explicit history link can supply the missing side of the requested task', () => {
  const { run, row, answer } = fixture()
  Object.assign(run, { trialId: 'main', trial: 'A', trialSide: 'both', trialMandatory: true })
  const original = answer(row('main', 'A'), 'first', 'original')
  const control = answer(row('supplement', 'A', 'validation'), 'second')
  run.comparisons = [original, control]
  const progress = () => commissionProgress(run).requirements[0]
  assert.equal(progress().missing, 1)
  control.historyOf = 'main'
  assert.partialDeepStrictEqual(progress(), { missing: 0, answered: 2, passed: 2 })
  control.check.expected = 'other'
  assert.equal(progress().missing, 1)
})

test('the same execution can witness two requirements but reuse does not meet an explicit fresh request', () => {
  const { run, row, answer, measure } = fixture()
  const first = answer(row('task', 'A'), 'again', 'original')
  run.comparisons = [first]
  const prior = { ...rule, side: 'original', count: 1, repeats: 0 }
  const fresh = { ...prior, scope: 'cases', caseIds: ['task'], fresh: true }
  assert.deepEqual(measure(prior, fresh).map(p => p.answered), [1, 1])
  assert.equal(requiresFreshAnswer(run, first, 'candidate'), false)
  assert.equal(requiresFreshAnswer(run, first, 'original'), true)
  assert.equal(requiresFreshAnswer(run, row('other', 'A'), 'original'), false)
  first.publicCase = { id: 'task', example: 1, revision: 1 }
  first.reusedExecutions = { original: { sourceRunId: 'parent', executionId: 'again', reusedAt: 2,
    conditions: { inputDigest: taskInput(first.check), environmentDigest: 'test' } } }
  const records = { get: () => ({ ...run, id: 'parent' }) }
  const readings = () => commissionProgress(run, [first], 1, records).requirements
  const [carry, requested] = readings()
  assert.equal(carry.executions[0].sourceRunId, 'parent')
  assert.partialDeepStrictEqual(requested, { missing: 1, reused: 1, answered: 0 })
  run.executionHistory![0].answerDigest = 'stale'
  assert.equal(readings()[0].missing, 1)
})

test('incomplete files, pending grades and observations are separate facts', () => {
  const { run, row, answer, measure } = fixture()
  const files = row('file', 'Export the list')
  files.check.fileTask = { inputs: {}, outputs: { 'out.txt': 'OK' } }
  const observation = answer(row('view', 'Display the list'), 'view')
  observation.observeOnly = true
  delete observation.candidateVerdict
  run.comparisons = [answer(files, 'file'), observation]
  const target = { ...rule, mode: 'grade', repeats: 0 }
  assert.partialDeepStrictEqual(measure(target)[0], { missing: 1, answered: 1, observed: 1, passed: 0, unresolved: 1 })
  files.candidate!.artifacts = { 'out.txt': 'OK' }
  run.executionHistory!.at(-1)!.answerDigest = digest(files.candidate)
  delete files.candidateVerdict
  assert.partialDeepStrictEqual(measure(target)[0], { missing: 0, answered: 2, observed: 1, unverified: 1, unresolved: 2 })
})

test('an unselected attempt shows progress separately and no observation creates a pass', () => {
  const { run, row, answer, measure } = fixture()
  const task = row('task', 'A')
  const result = answer(row('task', 'A'), 'first')
  run.comparisons = [task]
  run.attempts = [{ skills: [], reason: 'candidate', changes: [], comparisons: [result] }]
  delete run.versionKind
  delete run.selectedAttempt
  measure({ ...rule, count: 1, repeats: 0, mode: 'observe', side: 'selected' })
  const progress = commissionProgress(run)
  assert.equal(progress.requirements[0].pendingSelection, true)
  assert.partialDeepStrictEqual(progress.candidates![0].requirements[0], { missing: 0, observed: 1, passed: 0 })
})

test('unselected drafts do not pool answers, hide failures or erase missing inputs', () => {
  const { run, row, answer, measure } = fixture()
  delete run.versionKind
  delete run.selectedAttempt
  run.comparisons = [answer(row('a', 'A'), 'oa', 'original'), answer(row('b', 'B'), 'ob', 'original')]
  const [unstarted] = measure({ ...rule, side: 'both', repeats: 0 })
  assert.partialDeepStrictEqual(unstarted, { answered: 2, required: 4, missing: 2 })
  const first = answer(structuredClone(run.comparisons[0]), 'ca')
  first.candidateVerdict!.status = 'fail'
  first.candidate!.output = 'wrong'
  run.executionHistory!.at(-1)!.answerDigest = digest(first.candidate)
  const second = answer(structuredClone(run.comparisons[1]), 'cb')
  run.attempts = [first, second].map(item => ({ skills: [], reason: 'draft', changes: [], comparisons: [item] }))
  const { candidates, gaps } = commissionProgress(run)
  assert.deepEqual(candidates?.map(v => v.requirements.map(r => [r.answered, r.missing, r.failed])),
    [[[3, 1, 1]], [[3, 1, 0]]])
  assert.ok(gaps.some(g => g.includes('#1') && g.includes('未通过')))
  for (const draft of [1, 2]) assert.ok(gaps.some(g => g.includes('#' + draft) && g.includes('尚缺 1')))
})

test('interpretation accepts only quoted requirements, finite counts and existing task IDs', () => {
  const { run } = fixture()
  assert.equal(readMeasurements(run, []), undefined)
  for (const patch of [{ count: 0 }, { count: Number.MAX_SAFE_INTEGER }, { repeats: -1 },
    { quote: 'invented' }, { caseIds: ['other'] }, { scope: 'cases', caseIds: ['missing'] }])
    assert.throws(() => readMeasurements(run, [{ ...rule, ...patch }]))
})

test('the current permissions apply to both the interpretation and its derived progress', () => {
  const { run, measure } = fixture()
  const runtime = { actor: { apiKey: 'fixture-actor' }, planner: { apiKey: 'fixture-credential' } } as Runtime
  measure(rule, { ...rule, rationale: 'fixture-credential' })
  run.interpretationHistory = [run.interpretation!]
  const visible = consoleSnapshot(run, runtime)
  assert.equal(visible.interpretation?.measurements?.length, 1)
  assert.equal(visible.interpretationHistory![0].measurements?.length, 1)
  assert.equal(visible.commissionProgress?.requirements.length, 1)
  assert.equal(run.interpretation?.measurements?.length, 2)
  run.materialGroups = [{ id: 'development-inputs', purpose: 'development', label: 'blocked',
    mandatory: true, allowDistribution: false, allowOutboundSearch: false, caseCount: 0, revokedAt: 3 }]
  const withheld = consoleSnapshot(run, runtime)
  assert.equal(withheld.interpretation, undefined)
  assert.equal(withheld.interpretationHistory, undefined)
  assert.equal(withheld.commissionProgress, undefined)
})
