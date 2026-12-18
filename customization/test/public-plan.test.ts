import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import type { Comparison, Run } from '../contract.ts'
import { NeedsClarification } from '../src/checks.ts'
import { coordinate } from '../src/coordinator.ts'
import { designTool } from '../src/designer.ts'
import { Records } from '../src/records.ts'
import { dispatchTool, type SessionInput } from '../src/session-tools.ts'
import { TrialFailure } from '../src/trial-failure.ts'
import { CheckIssue } from '../src/trials.ts'

const routine = {
  capability: '保留工单编号',
  purpose: '普通单行工单',
  evidence: '编号是否完整保留',
  category: 'routine',
  method: 'paired',
  count: 1,
}
const exception = {
  capability: '优先级',
  purpose: '同时触发复核和退货',
  evidence: '区分先到先处理和复核优先',
  category: 'targeted',
  method: 'selected',
  count: 2,
}
const plan = { rationale: '一次普通对照，两种冲突次序只核对所选版本。', items: [routine, exception] }
const choice = { candidate: 1, reason: '保留已核对的改动' }
const unexpected = async (): Promise<never> => assert.fail('unexpected call')

function fixture(t: TestContext) {
  const records = new Records(':memory:')
  t.after(() => records.close())
  const calls: string[] = []
  const purposes: (string | undefined)[] = []
  function row(prompt: string): Comparison {
    return {
      kind: 'development',
      source: 'agent',
      check: { label: '工单', purpose: '核对', prompt, expected: 'A', match: 'exact' },
    }
  }
  const run: Run = {
    id: 'planned-run',
    title: '分流',
    policy: 'independent',
    goal: '处理工单并保留编号。',
    stage: 'planning',
    mode: 'offline',
    harness: 'codex',
    harnessVersion: 'fixture',
    createdAt: 1,
    updatedAt: 1,
    activities: [],
    planner: 'fixture',
    actor: 'fixture',
    validation: { prompt: 'PRIVATE-holdout', expected: 'PRIVATE-result' },
    attempts: ['route', 'audit'].map((name) => ({
      reason: '已有草稿',
      changes: [name],
      skills: [
        {
          name,
          summary: name,
          markdown: '---\nname: ' + name + '\ndescription: 处理工单\n---\n保留编号。\n',
        },
      ],
    })),
  }
  const ctx: Parameters<typeof coordinate>[0] = {
    run,
    records,
    log() {},
    request: {
      signal: t.signal,
      model: { apiKey: 'test-fixture-key', model: 'fixture', baseUrl: 'https://fixture.invalid' },
    },
    engines: {
      session: unexpected,
      designTool,
      designChecks: unexpected,
      grade: unexpected,
      createTask: unexpected,
      reviewTask: unexpected,
      actors: {},
      acceptanceSession: unexpected,
    },
    tasks: {
      history: [],
      async trial(_ids, purpose) {
        purposes.push(purpose)
        return row('example-1')
      },
      async probe(purpose, prior) {
        purposes.push(purpose)
        return row('example-' + (prior.length + 1))
      },
    },
    acceptanceTools: [
      {
        name: 'prepare_acceptance',
        description: 'prepare',
        parameters: {},
        async execute() {
          calls.push('prepare')
          return { status: 'PRIVATE-summary' }
        },
      },
    ],
    async original(c) {
      calls.push('baseline-' + c.check.prompt)
      c.original = { output: 'B', skillRead: null, durationMs: 1 }
      c.originalVerdict = { status: 'fail', reason: '核对失败' }
    },
    async candidate(c, skills) {
      calls.push(skills[0].name + '-' + c.check.prompt)
      c.candidate = { output: 'A', skillRead: true, durationMs: 1 }
      c.candidateVerdict = { status: 'pass', reason: '符合预期' }
    },
  }
  return { ctx, calls, purposes }
}

function tools(session: SessionInput) {
  assert.doesNotMatch(JSON.stringify(session.context), /PRIVATE-/)
  return async (name: string, args: Record<string, unknown> = {}) => {
    const { output } = await dispatchTool(session, { kind: 'tool', name, args })
    assert.doesNotMatch(output, /PRIVATE-/)
    return JSON.parse(output)
  }
}

test('public plan is fixed before the first answer, with separate paired and selected samples', async (t) => {
  const { ctx, calls, purposes } = fixture(t)
  ctx.engines.session = async (session) => {
    const call = tools(session)
    assert.match((await call('prepare_trial')).error, /plan/)
    assert.match((await call('prepare_trial', { plan: { ...plan, items: [exception] } })).error, /paired/)
    assert.ok((await call('prepare_trial', { plan: { ...plan, rationale: 'PRIVATE-result' } })).error)
    assert.deepEqual(calls, [])
    const first = await call('prepare_trial', { plan })
    assert.equal(first.planId, 'P1')
    assert.equal(first.planSample, 1)
    assert.equal(first.trialPlan.progress.remaining, 2)
    assert.deepEqual(calls, ['prepare', 'baseline-example-1'])
    assert.ok((await call('prepare_trial', { plan: { ...plan, items: [routine] } })).error)
    await call('prepare_trial')
    assert.deepEqual(calls, ['prepare', 'baseline-example-1'])
    await call('check_candidate', { candidate: 1 })
    assert.match((await call('finish', { ...choice, allowUnmeasuredProbes: true })).error, /stopReason/)
    assert.ok((await call('add_probe', { planId: 'P1' })).error)
    assert.ok((await call('add_probe', { planId: 'P9' })).error)
    assert.ok((await call('add_probe', { purpose: '未登记的输入' })).error)
    assert.ok((await call('add_probe', { addition: routine })).error)
    const a = await call('add_probe', { planId: 'P2', purpose: '退货在前' })
    assert.deepEqual([a.planId, a.planSample, a.candidateOnly], ['P2', 1, true])
    assert.equal(a.baselineDiagnosis, undefined)
    const b = await call('add_probe', { planId: 'P2', purpose: '复核在前' })
    assert.equal(b.planSample, 2)
    assert.equal(b.trialPlan.progress.remaining, 0)
    assert.equal(b.trialPlan.progress.plannedCalls, 4)
    assert.ok((await call('add_probe', { planId: 'P2' })).error)
    const addition = { ...routine, purpose: '工单带前导零', reason: '审查发现转换编号可能丢弃前导零' }
    assert.ok((await call('add_probe', { planId: 'P2', addition })).error)
    const extra = await call('add_probe', { addition })
    assert.equal(extra.planId, 'P3')
    assert.equal(extra.trialPlan.items.at(-1).reason, addition.reason)
    assert.equal(extra.trialPlan.progress.measured, 4)
    assert.match((await call('add_probe', { addition })).error, /P3/)
    assert.equal(ctx.run.trialPlan?.items.length, 3)
    await call('finish', choice)
    assert.ok(session.isDone())
  }
  const checks = await coordinate(ctx)
  assert.deepEqual(
    checks.map((c) => [c.planId, c.planSample]),
    [
      ['P1', 1],
      ['P2', 1],
      ['P2', 2],
      ['P3', 1],
    ],
  )
  assert.deepEqual(calls, [
    'prepare',
    'baseline-example-1',
    'route-example-1',
    'route-example-2',
    'route-example-3',
    'baseline-example-4',
    'route-example-4',
  ])
  assert.equal(ctx.run.pendingSelection, choice.candidate)
  assert.equal(ctx.run.phase, 'evaluation')
  assert.equal(purposes[0], routine.purpose)
  assert.match(purposes[1]!, /退货在前/)
  assert.doesNotMatch(JSON.stringify(purposes), /先到先处理|可能丢弃|PRIVATE-/)
})

test('switches count only the requested version and can explicitly fill missing baseline work', async (t) => {
  const { ctx, calls } = fixture(t)
  ctx.engines.session = async (session) => {
    const call = tools(session)
    await call('prepare_trial', { plan })
    await call('check_candidate', { candidate: 2 })
    await call('check_candidate', { candidate: 1 })
    for (const _ of [1, 2]) await call('add_probe', { planId: 'P2' })
    for (const candidate of [0, 2]) {
      const result = await call('finish', { ...choice, candidate })
      assert.match(result.error, /check_candidate/)
      assert.equal(result.planCandidate, candidate)
      assert.equal(result.trialPlan.progress.measured, 1)
      assert.equal(ctx.run.selectedAttempt, 1)
    }
    const base = await call('check_candidate', { candidate: 0 })
    assert.equal(base.trialPlan.progress.remaining, 0)
    await call('check_candidate', { candidate: 2 })
    await call('finish', choice)
    assert.ok(session.isDone())
  }
  await coordinate(ctx)
  assert.equal(ctx.run.trialPlan?.progress?.remaining, 0)
  assert.equal(ctx.run.selectedAttempt, 1)
  assert.deepEqual(
    calls.filter((x) => x.startsWith('baseline')),
    ['baseline-example-1', 'baseline-example-2', 'baseline-example-3'],
  )
  assert.ok(ctx.run.comparisons?.slice(0, 3).every((row) => row.original && row.candidate))
})

test('an interrupted supplemental case resumes in its existing slot and never creates a second input', async (t) => {
  const { ctx, purposes } = fixture(t)
  const measure = ctx.candidate
  let fail = true
  ctx.candidate = async (c, skills) => {
    if (c.planId === 'P2' && fail) {
      fail = false
      throw new TrialFailure('offline interruption', 'fixture-1')
    }
    return measure(c, skills)
  }
  ctx.engines.session = async (session) => {
    const call = tools(session)
    await call('prepare_trial', { plan })
    await call('check_candidate', { candidate: 1 })
    const interrupted = await call('add_probe', { planId: 'P2' })
    assert.equal(interrupted.trialPlan.progress.measured, 1)
    await call('ask_user', { question: '确认继续？' })
  }
  await assert.rejects(coordinate(ctx), NeedsClarification)
  ctx.records.put(ctx.run)
  ctx.run = ctx.records.get(ctx.run.id)!
  ctx.engines.session = async (session) => {
    const call = tools(session)
    assert.match(JSON.stringify(session.context), /"planId":"P2","planSample":1/)
    assert.equal((await call('check_candidate', { candidate: 1 })).trialPlan.progress.measured, 2)
    assert.equal((await call('add_probe', { planId: 'P2' })).planSample, 2)
    await call('finish', choice)
  }
  await coordinate(ctx)
  assert.equal(purposes.length, 3)
  assert.equal(ctx.run.trialPlan?.progress?.remaining, 0)
})

test('a failed case review consumes no slot, and an explicit early stop preserves the gap', async (t) => {
  const { ctx } = fixture(t)
  const generate = ctx.tasks.probe
  let reject = true
  ctx.tasks.probe = async (...args) => {
    if (reject) {
      reject = false
      throw new CheckIssue('输入无法区分该情形')
    }
    return generate(...args)
  }
  ctx.engines.session = async (session) => {
    const call = tools(session)
    await call('prepare_trial', { plan })
    assert.ok((await call('finish', { ...choice, stopReason: '未试用' })).error)
    await call('check_candidate', { candidate: 1 })
    assert.ok((await call('add_probe', { planId: 'P2' })).error)
    assert.equal((await call('add_probe', { planId: 'P2' })).planSample, 1)
    assert.ok((await call('finish', { ...choice, stopReason: '   ' })).error)
    assert.ok((await call('finish', { ...choice, stopReason: 'PRIVATE-holdout' })).error)
    await call('finish', { ...choice, stopReason: '缺少另一种次序的适用依据' })
  }
  await coordinate(ctx)
  assert.equal(ctx.run.trialPlan?.stopReason, '缺少另一种次序的适用依据')
  assert.equal(ctx.run.trialPlan?.progress?.remaining, 1)
})

test('one justified case is sufficient for a narrow plan, extra repetitions are handled after selection', async (t) => {
  const { ctx, calls } = fixture(t)
  ctx.engines.session = async (session) => {
    const call = tools(session)
    await call('prepare_trial', {
      plan: { rationale: '仅有一个合法工单，另查同题波动。', items: [{ ...routine, repeats: 2 }] },
    })
    await call('finish', { candidate: 0, reason: '保留原版' })
  }
  await coordinate(ctx)
  assert.deepEqual(calls, ['prepare', 'baseline-example-1'])
  assert.equal(ctx.run.pendingSelection, 0)
  assert.equal(ctx.run.trialPlan?.progress?.plannedRepeats, 2)
  assert.equal(ctx.run.trialPlan?.progress?.measuredRepeats, 0)
})

test('a revision restores skipped public positions and only counts repetitions of the locked version', async (t) => {
  const { ctx, calls } = fixture(t)
  const locked = {
    ...plan,
    items: [
      { ...routine, repeats: 1 },
      { ...exception, count: 1 },
      { ...routine, purpose: '格式变化' },
    ],
  }
  ctx.engines.session = async (session) => {
    const call = tools(session)
    await call('prepare_trial', { plan: locked })
    await call('check_candidate', { candidate: 1 })
    await call('add_probe', { planId: 'P2' })
    await call('add_probe', { planId: 'P3' })
    await call('finish', { candidate: 0, reason: '暂保留起始版', stopReason: '第二例的对照尚缺' })
  }
  const cases = await coordinate(ctx)
  assert.deepEqual(
    cases.map((c) => c.planId),
    ['P1', 'P3'],
  )
  assert.equal(ctx.run.pendingSelection, 0)
  delete ctx.run.pendingSelection
  // The evaluator appends private rows after accepting the author's selection.
  cases.push({ kind: 'validation', source: 'user', check: { ...cases[0].check, prompt: 'PRIVATE-holdout' } })
  assert.deepEqual(
    ctx.run.unmeasuredProbes?.map((c) => c.caseNo),
    [2],
  )
  const first = cases[0]
  first.executionIds = { original: 'execution-1' }
  first.repetitions = [{ ...first, executionIds: { original: 'repeat-1' } }]
  ctx.run.rounds = [{ at: 1, candidate: 0, comparisons: cases, feedback: '请核对分流方式' }]
  ctx.run.comparisons = cases.filter((c) => c.kind === 'development')
  ctx.run.phase = 'agent'
  ctx.records.put(ctx.run)
  ctx.run = ctx.records.get(ctx.run.id)!
  ctx.engines.session = async (session) => {
    const call = tools(session)
    const prior = await call('check_candidate', { candidate: 1 })
    assert.deepEqual(
      prior.extra.map((c: Comparison) => c.planId),
      ['P2', 'P3'],
    )
    assert.equal(prior.trialPlan.progress.measured, 3)
    assert.equal(prior.trialPlan.progress.measuredRepeats, 0)
    const original = await call('check_candidate', { candidate: 0 })
    assert.equal(original.trialPlan.progress.measuredRepeats, 1)
    await call('finish', choice)
  }
  const revised = await coordinate(ctx)
  assert.deepEqual(
    revised.map((c) => c.planId),
    ['P1', 'P2', 'P3'],
  )
  assert.equal(ctx.run.pendingSelection, choice.candidate)
  assert.equal(revised[0].repetitions, undefined)
  assert.equal(ctx.run.unmeasuredProbes, undefined)
  assert.equal(ctx.run.trialPlan?.stopReason, undefined)
  assert.equal(calls.filter((c) => c.startsWith('route-')).length, 3)
})

test('sessions without independent acceptance can continue without introducing a plan', async (t) => {
  const { ctx } = fixture(t)
  delete ctx.engines.acceptanceSession
  delete ctx.acceptanceTools
  ctx.engines.session = async (session) => {
    const call = tools(session)
    assert.equal((await call('prepare_trial')).trialPlan, undefined)
    await call('finish', { candidate: 0, reason: '保留原版' })
  }
  await coordinate(ctx)
  assert.equal(ctx.run.trialPlan, undefined)
})
