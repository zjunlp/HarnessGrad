import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { Comparison, Run } from '../contract.ts'
import { conditionTitle, type AcceptanceSpace } from '../src/acceptance-contract.ts'
import { appendGroup, createPlan, planGaps, planProgress, plannedRepeats } from '../src/case-plan.ts'
import { consoleSnapshot } from '../src/console-snapshot.ts'
import type { Runtime } from '../src/config.ts'
import { resultSummary, originalSummary } from '../src/decision.ts'
import { visibleText } from '../src/knowledge-filter.ts'

const group = {
  capability: 'Preserve invoice IDs',
  category: 'targeted',
  method: 'paired',
  purpose: 'Check two-digit prefixes',
  evidence: 'Compare the full identifiers',
  count: 2,
}
const initial = { rationale: 'Exercise both orderings', items: [group] }
const proof = { status: 'accept' as const, reason: 'Independent task' }
const pass = { status: 'pass' as const, reason: 'checked' }
const fail = { status: 'fail' as const, reason: 'missing ID' }

function space(): AcceptanceSpace {
  const s: AcceptanceSpace = {
    id: 'space',
    candidate: 1,
    startedAt: 0,
    updatedAt: 0,
    status: 'running',
    conditions: ['leading zeros', 'original order'].map((description, i) => ({
      id: 'C' + (i + 1),
      requirement: 'Copy in order',
      method: 'compare',
      kind: 'behavior',
      description,
      status: 'passed',
    })),
    notes: [],
    proofs: [],
    cases: [],
  }
  s.casePlan = createPlan(
    {
      rationale: 'private review rationale',
      items: [{ ...group, conditionIds: ['C1', 'C2'] }],
    },
    s.conditions,
  )
  return s
}

function sample(slot: number, owner?: AcceptanceSpace): Comparison {
  return {
    planId: owner ? 'V1' : 'P1',
    planSample: slot,
    kind: owner ? 'validation' : 'development',
    source: 'agent',
    check: {
      label: 'input',
      prompt: (owner ? 'reserved' : 'public') + slot,
      expected: '007',
      purpose: 'test',
      match: 'exact',
    },
    review: { ...proof, covers: owner?.conditions.map(conditionTitle) },
    original: { output: '7', durationMs: 1, skillRead: false },
    originalVerdict: fail,
    candidate: { output: '007', durationMs: 2, skillRead: true },
    candidateVerdict: pass,
    executionIds: { candidate: 'first-' + slot },
  }
}

test('plans require meaningful integer counts without imposing a fixed minimum suite size', () => {
  for (const count of [0, -2, 1.5, '12', Number.NaN, Number.MAX_SAFE_INTEGER]) {
    assert.throws(() => createPlan({ ...initial, items: [{ ...group, count }] }))
  }
  const unique = createPlan({ ...initial, items: [{ ...group, count: 1 }] })
  assert.throws(() => appendGroup(unique, group))
  assert.equal(unique.items.length, 1)
  const second = appendGroup(unique, {
    ...group,
    reason: 'New ambiguity in sorting',
    method: 'selected',
    repeats: 2,
  })
  assert.equal(second.id, 'P2')
  const planned = planProgress(unique, [], 1)
  assert.deepEqual([planned.planned, planned.plannedRepeats, planned.plannedCalls], [3, 4, 8])
  assert.equal(planProgress(unique, [], 0).plannedCalls, 7)
  const reserved = { ...group, conditionIds: ['C1'], reservedInputs: [1] }
  assert.throws(() => createPlan({ ...initial, items: [reserved, reserved] }, space().conditions))
  assert.throws(() => createPlan({ ...initial, items: [reserved] }))
})

test('a stability condition requires repeats on the group testing it, even if another group repeats', () => {
  const s = space()
  s.conditions[0].verification = 'stability'
  const stable = { ...group, conditionIds: ['C1'] }
  const other = { ...group, conditionIds: ['C2'], repeats: 2 }
  assert.throws(() => createPlan({ ...initial, items: [stable, other] }, s.conditions), /repeats/)
  const planned = createPlan({ ...initial, items: [{ ...stable, repeats: 1 }, other] }, s.conditions)
  assert.equal(planned.items[0].repeats, 1)
})

test('only designated stability claims need repeats while every observed failure remains visible', () => {
  const s = space()
  s.conditions[1].verification = 'stability'
  const item = { ...group, conditionIds: ['C1', 'C2'], repeats: 1, count: 1 }
  const plan = createPlan({ ...initial, items: [item] }, s.conditions)
  const full = sample(1, s)
  const gaps = () => planGaps(plan, [full], 1, s)
  assert.deepEqual(plan.items[0].repeatConditionIds, ['C2'])
  assert.deepEqual([...gaps().conditions], ['C2'])
  assert.equal(plannedRepeats(plan.items[0], full, s), 1)
  const format = structuredClone(full)
  format.review!.covers = [conditionTitle(s.conditions[0])]
  assert.equal(plannedRepeats(plan.items[0], format, s), 0)
  assert.equal(plannedRepeats({ ...plan.items[0], repeatConditionIds: undefined }, format, s), 1)
  const stable = sample(1, s)
  stable.check = { ...stable.check, prompt: 'independent replacement' }
  stable.review!.covers = [conditionTitle(s.conditions[1])]
  stable.repetitions = [{ ...stable, executionIds: { candidate: 'fresh' } }]
  const split = planGaps(plan, [format, stable], 1, s)
  assert.equal(split.progress.measuredRepeats, 1)
  assert.deepEqual(split.progress.items[0].conditions?.map(c => [c.plannedRepeats, c.measuredRepeats]), [[0, 0], [1, 1]])
  assert.deepEqual(split.readings[0].passedFor, ['C2'])
  assert.deepEqual([...split.conditions], [])
  full.repetitions = [{
    ...full, executionIds: { candidate: 'fresh' }, candidate: { ...full.candidate!, output: 'incorrect' },
    candidateVerdict: {
      ...fail,
      findings: s.conditions.map((c, index) => ({ requirement: conditionTitle(c), ...(index === 0 ? fail : pass) })),
    },
  }]
  assert.deepEqual([...gaps().failed], ['C1'])
  assert.deepEqual(gaps().readings[0].passedFor, ['C2'])
})

test('partial first-answer results are visible without counting a missing interaction or an unlocated failure', () => {
  const s = space()
  const plan = s.casePlan!
  plan.items[0].count = 1
  plan.items[0].together = true
  const first = sample(1, s)
  const gaps = () => planGaps(plan, [first], 1, s)
  first.review!.independentCoverage = [conditionTitle(s.conditions[0])]
  assert.equal(gaps().progress.measured, 0)
  const [one, two] = gaps().progress.items[0].conditions!
  assert.deepEqual(one.passed, [1])
  assert.equal(one.measured, 0)
  assert.deepEqual(two.unresolved, [1])
  plan.items[0].together = false
  assert.deepEqual([...gaps().conditions], ['C2'])
  assert.equal(gaps().progress.items[0].conditions![0].measured, 1)
  first.candidateVerdict = fail
  const unassigned = gaps().progress.items[0].conditions![0]
  assert.deepEqual(unassigned.unresolved, [1])
  assert.deepEqual(unassigned.failed, [])
})

test('a reserved input can reveal a new observation without adding a planned check or transferring credit', () => {
  const s = space()
  const plan = createPlan({ ...initial, items: [
    { ...group, count: 1, conditionIds: ['C1'], reservedInputs: [1] },
    { ...group, count: 1, conditionIds: ['C2'] },
  ] }, s.conditions)
  const row = sample(1, s)
  row.source = 'user'
  const result = planGaps(plan, [row], 1, s)
  const observed = result.progress.items[0].conditions!.find(c => c.id === 'C2')!
  assert.equal(observed.required, false)
  assert.deepEqual(observed.passed, [1])
  assert.deepEqual([...result.conditions], ['C2'])
  assert.deepEqual(plan.items[0].conditionIds, ['C1'])
  assert.equal(plan.items[0].observeIds, undefined)
})

test('an unresolved repeat finding does not erase another measured stability check', () => {
  const s = space()
  for (const c of s.conditions) c.verification = 'stability'
  const item = { ...group, count: 1, conditionIds: ['C1', 'C2'], repeats: 1 }
  const plan = createPlan({ ...initial, items: [item] }, s.conditions)
  const row = sample(1, s)
  row.repetitions = [{
    ...row, executionIds: { candidate: 'second' }, candidate: { ...row.candidate!, output: 'partial' },
    candidateVerdict: {
      status: 'uncertain', reason: 'one missing finding',
      findings: [{ ...pass, requirement: conditionTitle(s.conditions[0]) }],
    },
  }]
  const result = planGaps(plan, [row], 1, s)
  assert.equal(result.repeatUncertain, true)
  assert.equal(result.progress.measuredRepeats, 0)
  assert.deepEqual(result.progress.items[0].conditions?.map(c => c.measuredRepeats), [1, 0])
  assert.deepEqual([...result.conditions], ['C2'])
  assert.deepEqual([...result.unstable], ['C2'])
})

test('count each distinct, fully reviewed input once, even across multiple requirements and replacements', () => {
  const s = space()
  const first = sample(1, s)
  const second = sample(2, s)
  const progress = (row: Comparison) => planProgress(s.casePlan!, [first, row], 1, s)
  assert.equal(progress(second).measured, 2)
  assert.equal(progress({ ...second, check: first.check }).measured, 1)
  assert.equal(progress({ ...second, planSample: 1 }).measured, 1)
  assert.equal(progress({ ...second, source: 'history' }).measured, 1)
  assert.equal(progress({ ...second, original: undefined }).measured, 1)
  assert.equal(progress({ ...second, error: 'offline' }).measured, 1)
  const partial = {
    ...second,
    review: { ...second.review!, independentCoverage: [conditionTitle(s.conditions[0])] },
  }
  assert.equal(progress(partial).measured, 1)
  const publicCopy = { ...sample(1), check: first.check }
  const report = planProgress(
    s.casePlan!,
    [publicCopy, first, partial, { ...second, check: { ...second.check, prompt: 'new' } }],
    1,
    s,
  )
  assert.deepEqual(report.items![0].comparisons, [4])
  assert.equal(
    progress({ ...second, candidate: { ...second.candidate!, output: 'oops' }, candidateVerdict: fail })
      .measured,
    2,
  )
})

test('one independent input cannot fulfill a frozen two-input plan even with a pass on both conditions', () => {
  const s = space()
  s.casePlan!.stopReason = 'Not enough time'
  const first = sample(1, s)
  const coverage = [
    {
      requirement: 'Copy in order',
      source: 'goal' as const,
      checks: [1],
      independent: [1],
      status: 'passed' as const,
    },
  ]
  const actual = resultSummary([first], 'independent', coverage, undefined, { acceptance: s })
  assert.equal(actual.assessment.fulfillment, 'unverified')
  assert.equal(actual.decision, 'no_selection')
  assert.match(actual.limitations.join(''), /独立验收.*1 个不同输入/)
  assert.doesNotMatch(JSON.stringify(actual), /private review rationale|Not enough time/)
  const baseline = originalSummary(
    [
      {
        ...first,
        original: first.candidate,
        originalVerdict: pass,
        candidate: undefined,
        candidateVerdict: undefined,
      },
    ],
    'independent',
    coverage,
    { acceptance: { ...s, candidate: 0 } },
  )
  assert.equal(baseline.decision, 'no_selection')
  const missingPublic = resultSummary([first, sample(2, s)], 'independent', coverage, undefined, {
    acceptance: s,
    trialPlan: { ...createPlan(initial), stopReason: 'blocked' },
  })
  assert.equal(missingPublic.decision, 'no_selection')
  assert.match(missingPublic.limitations.join(''), /公开试用.*2 个不同输入/)
})

test('extra trials need distinct receipts and the same grading rules, never increase independent gains', () => {
  const s = space()
  const item = s.casePlan!.items[0]
  item.repeats = 1
  item.count = 1
  const actual = sample(1, s)
  const repeat = { ...actual, original: undefined, originalVerdict: undefined }
  actual.repetitions = [repeat]
  const gaps = () => planGaps(s.casePlan!, [actual], 1, s)
  s.status = 'completed'
  const decision = () => resultSummary([actual], 'independent', undefined, undefined, { acceptance: s })
  assert.equal(gaps().progress.measuredRepeats, 0)
  assert.equal(decision().decision, 'no_selection')
  repeat.executionIds = { candidate: 'fresh' }
  repeat.check = { ...actual.check, expected: 'different' }
  assert.equal(gaps().progress.measuredRepeats, 0)
  repeat.check = actual.check
  assert.equal(gaps().progress.measuredRepeats, 1)
  assert.equal(decision().assessment.independentGains, 1)
  assert.equal(decision().decision, 'adopt')
  repeat.candidateVerdict = fail
  assert.equal(gaps().progress.measuredRepeats, 0, 'identical output with conflicting grades is unresolved')
  repeat.candidate = { ...actual.candidate!, output: 'different' }
  assert.equal(gaps().progress.measuredRepeats, 1)
  assert.equal(decision().decision, 'no_selection')
  assert.equal(decision().assessment.fulfillment, 'unmet')
  assert.deepEqual([...gaps().failed], [], 'whole-answer failure has no per-condition diagnosis')
  assert.deepEqual([...gaps().unstable], ['C1', 'C2'])
})

test('private plan text, case links and repeated answers stay out of the live report and future memory', () => {
  const s = space()
  const held = sample(1, s)
  s.casePlan!.items[0].repeats = 1
  s.casePlan!.items[0].purpose = 'private exercise objective'
  s.casePlan!.stopReason = 'private stop reason'
  const output = 'private alternate response from stability run'
  held.repetitions = [
    { ...held, candidate: { ...held.candidate!, output }, executionIds: { candidate: 'fresh' } },
  ]
  const run = {
    id: 'test',
    stage: 'validating',
    goal: 'Copy in order',
    acceptance: s,
    selectedAttempt: 1,
    comparisons: [sample(1), held],
    trialPlan: createPlan(initial),
  } as Run
  const runtime = { actor: { apiKey: 'other-test-key' }, planner: { apiKey: 'test-key' } } as Runtime
  const view = consoleSnapshot(run, runtime)
  assert.equal(view.trialPlan!.progress!.measured, 1)
  assert.equal(view.acceptance!.casePlan!.progress!.measuredRepeats, 1)
  assert.equal(view.acceptance!.casePlan!.progress!.items, undefined)
  assert.doesNotMatch(JSON.stringify(view), /private |reserved1|V1/)
  assert.equal(visibleText([run])(output), undefined)
  run.stage = 'ready'
  s.status = 'completed'
  const report = consoleSnapshot(run, runtime).acceptance!.casePlan!
  assert.equal(report.items[0].purpose, 'private exercise objective')
  assert.deepEqual(report.progress!.items![0].comparisons, [2])
})

test('a different initial state leaves a paired slot open while retaining measured single-side results', () => {
  for (const owner of [undefined, space()]) {
    const row = sample(1, owner)
    const plan = owner?.casePlan ?? createPlan(initial)
    row.check.fileTask = { environment: 'lab', inputs: {}, outputs: {} }
    for (const side of ['candidate', 'original'] as const)
      row[side]!.environment = {
        id: 'lab', digest: 'same', components: [{
          id: 'robot', type: 'simulation', status: 'pass', reason: 'ok', calls: [], details: { resetDigest: side },
        }],
      }
    const progress = planProgress(plan, [row], 1, owner)
    assert.equal(progress.measured, 0)
    assert.equal(progress.observedInputs, 1)
    if (owner) assert.deepEqual(progress.items?.[0].conditions?.[0].passed, [1])
    assert.equal(planProgress(plan, [row], 0, owner).measured, 1)
    plan.items[0].method = 'selected'
    assert.equal(planProgress(plan, [row], 1, owner).measured, 1)
    plan.items[0].method = 'paired'
    row.candidate!.environment!.components[0].details!.resetDigest = 'original'
    assert.equal(planProgress(plan, [row], 1, owner).measured, 1)
  }
})
