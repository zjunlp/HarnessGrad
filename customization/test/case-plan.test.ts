import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { Comparison, Run } from '../contract.ts'
import { conditionTitle, type AcceptanceSpace } from '../src/acceptance-contract.ts'
import { appendGroup, createPlan, planGaps, planProgress } from '../src/case-plan.ts'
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
  assert.equal(actual.decision, 'review')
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
  assert.equal(baseline.decision, 'review')
  const missingPublic = resultSummary([first, sample(2, s)], 'independent', coverage, undefined, {
    acceptance: s,
    trialPlan: { ...createPlan(initial), stopReason: 'blocked' },
  })
  assert.equal(missingPublic.decision, 'review')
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
  const decision = () => resultSummary([actual], 'independent', undefined, undefined, { acceptance: s })
  assert.equal(gaps().progress.measuredRepeats, 0)
  assert.equal(decision().decision, 'review')
  repeat.executionIds = { candidate: 'fresh' }
  repeat.check = { ...actual.check, expected: 'different' }
  assert.equal(gaps().progress.measuredRepeats, 0)
  repeat.check = actual.check
  assert.equal(gaps().progress.measuredRepeats, 1)
  assert.equal(decision().assessment.independentGains, 1)
  assert.equal(decision().decision, 'recommend')
  repeat.candidateVerdict = fail
  assert.equal(gaps().progress.measuredRepeats, 0, 'identical output with conflicting grades is unresolved')
  repeat.candidate = { ...actual.candidate!, output: 'different' }
  assert.equal(gaps().progress.measuredRepeats, 1)
  assert.equal(decision().decision, 'review')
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
