import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Run } from '../contract.ts'
import { preparation, prepareAcceptance, verifyAcceptance } from '../src/acceptance.ts'
import type { Runner } from '../src/acceptance-cases.ts'
import { conditionTitle } from '../src/acceptance-contract.ts'
import { createPlan } from '../src/case-plan.ts'
import type { SessionInput } from '../src/planner.ts'
import { dispatchTool } from '../src/session-tools.ts'
import { CheckIssue } from '../src/trials.ts'

const goal = '按原顺序输出编号并保留前导零。'
const conditions = ['按原顺序', '保留前导零'].map((requirement) => ({
  requirement,
  description: requirement,
  method: '按行比较',
  kind: 'behavior',
}))
const group = {
  capability: '输出编号',
  purpose: '不同位数的编号',
  evidence: '比较每行编号和原顺序',
  category: 'routine',
  method: 'paired',
  count: 2,
}
const conditionIds = ['C1', 'C2']
const plan = { rationale: '分别核对两批编号的前导零与顺序是否同时保留', items: [{ ...group, conditionIds, together: true }] }
const sample = {
  purpose: group.purpose,
  conditionIds,
  planId: 'V1',
  sample: 1,
  prompt: '输出 003、08',
  expected: '003、08',
  match: 'exact',
}
const results = (id: string) =>
  conditionIds.map((key) => ({
    id: key,
    status: 'passed',
    reason: '已逐行检查',
    proofIds: [id],
  }))

function fixture(): Run {
  return {
    id: 'private',
    title: 'offline',
    createdAt: 0,
    updatedAt: 0,
    stage: 'validating',
    mode: 'offline',
    planner: 'fixture',
    actor: 'fixture',
    harnessVersion: '1',
    activities: [],
    policy: 'independent',
    selectedAttempt: 1,
    goal,
    trialPlan: createPlan({ rationale: '公开试用', items: [group] }),
    comparisons: [
      {
        kind: 'development',
        source: 'user',
        check: { purpose: '日常编号', label: '公开', prompt: '输出 07', expected: '07', match: 'exact' },
        candidate: { output: 'secret-answer', skillRead: true, durationMs: 1 },
        candidateVerdict: { status: 'fail', reason: 'secret-verdict' },
      },
    ],
  }
}

function call(session: SessionInput) {
  return async (name: string, args: Record<string, unknown> = {}) => {
    session.onModelActivity?.('started')
    session.onModelActivity?.('completed')
    const response = await dispatchTool(session, { kind: 'tool', name, args })
    return JSON.parse(response.output)
  }
}
function context(run: Run, session: (s: SessionInput) => Promise<void>) {
  const model = { model: 'fixture', baseUrl: '', apiKey: 'offline-fixture-key' }
  return { run, session, request: { model, signal: new AbortController().signal }, log() {} }
}
function runner(actions: string[]): Runner {
  return {
    async checkIndependent({ check, requirements }) {
      assert.ok(check)
      actions.push('review')
      return {
        kind: 'validation',
        source: 'agent',
        check,
        review: { status: 'accept', reason: '逐项可核实', covers: requirements },
      }
    },
    async execute(row) {
      const answer = { output: row.check.expected, durationMs: 1, skillRead: true }
      const verdict = { status: 'pass' as const, reason: '逐字一致' }
      if (!row.candidateOnly) {
        actions.push('original')
        row.original = answer
        row.originalVerdict = verdict
      }
      actions.push('candidate')
      row.candidate = answer
      row.candidateVerdict = verdict
    },
  }
}

test('the private purpose and user tradeoffs are locked before the first grading', async () => {
  for (const purpose of ['diagnostic', 'final'] as const) {
    const run = fixture()
    await prepareAcceptance(context(run, async (session) => {
      const use = call(session)
      await use('add_conditions', { conditions })
      const invalid = await use('plan_cases', { plan, basis: { purpose, tradeoffs: ['未约定的容忍度'] } })
      assert.match(invalid.error, /improvementIds/)
      assert.equal(run.acceptance?.casePlan, undefined)
      const args = purpose === 'final' ? { plan } : { plan, basis: { purpose, improvementIds: ['C2'] } }
      const state = await use('plan_cases', args)
      assert.equal(state.basis.purpose, purpose)
      assert.deepEqual(state.basis.conditions, ['C1', 'C2'])
      const next = purpose === 'diagnostic' ? 'final' : 'diagnostic'
      assert.match((await use('plan_cases', { plan, basis: { purpose: next } })).error, /锁定/)
      assert.deepEqual((await use('plan_cases', args)).basis, state.basis)
      await use('submit_assessment', { summary: '已锁定' })
    }))
    assert.equal(run.acceptance!.basis!.purpose, purpose)
  }
})

test('only the blind first plan can bind a quoted efficiency target to a service measurement', async () => {
  const run = fixture()
  const quote = '独立对照中每题平均答题耗时至少降低 12%。'
  run.goal += quote
  const criterion = {
    metric: 'durationMs', role: 'objective', quote, target: '12%',
    rationale: '原文要求对照首答的平均耗时，减少幅度是相对起始版的百分比。',
  }
  const basis = { purpose: 'final', efficiency: [criterion] }
  await prepareAcceptance(context(run, async (session) => {
    const use = call(session)
    await use('add_conditions', { conditions })
    for (const target of ['2%', '12 秒', '20%']) {
      const changed = { ...basis, efficiency: [{ ...criterion, target }] }
      assert.match((await use('plan_cases', { plan, basis: changed })).error, /数值及单位/)
      assert.equal(run.acceptance?.casePlan, undefined)
    }
    const args = { plan, basis }
    const locked = await use('plan_cases', args)
    assert.equal(locked.basis.efficiency[0].target, '12%')
    assert.deepEqual((await use('plan_cases', args)).basis, locked.basis)
    const changed = { ...basis, efficiency: [{ ...criterion, metric: 'requests' }] }
    assert.match((await use('plan_cases', { plan, basis: changed })).error, /锁定/)
    assert.match((await use('plan_cases', { plan, basis: { ...basis, efficiency: [] } })).error, /锁定/)
    await use('submit_assessment', { summary: '已锁定' })
  }))
  const older = fixture()
  older.goal = run.goal
  delete older.trialPlan
  await prepareAcceptance(context(older, async (session) => {
    const use = call(session)
    await use('add_conditions', { conditions })
    assert.match((await use('plan_cases', { plan, basis })).error, /隐藏答卷/)
    assert.equal(older.acceptance?.basis, undefined)
    await use('submit_assessment', { summary: '只作观察' })
  }))
})

test('the private plan is frozen before scores, and a first pass cannot finish a larger plan', async () => {
  const run = fixture()
  const actions: string[] = []
  await assert.rejects(
    verifyAcceptance(
      context(run, async (session) => {
        const use = call(session)
        assert.doesNotMatch(JSON.stringify(session.context), /secret-answer|secret-verdict|"fail"/)
        assert.match((await use('plan_cases', { plan })).error, /add_conditions/)
        await use('add_conditions', { conditions })
        assert.deepEqual((await use('acceptance_state')).proofs, [])
        for (const [tool, args] of [
          ['run_case', sample],
          ['record_assessment', { results: [] }],
          ['submit_assessment', {}],
          ['acceptance_state', { proofId: 'V1P1' }],
          ['inspect_execution', { comparison: 1 }],
          ['challenge_criterion', { comparison: 1 }],
          ['verify_python', { comparison: 1 }],
        ] as const)
          assert.match((await use(tool, args)).error, /plan_cases/)
        const omitted = { ...plan, items: [{ ...group, conditionIds: ['C1'] }] }
        assert.match((await use('plan_cases', { plan: omitted })).error, /C2/)
        assert.equal(run.acceptance?.casePlan, undefined)
        const locked = await use('plan_cases', { plan })
        assert.equal(locked.proofs[0].candidate, 'fail')
        assert.equal(locked.progress.planned, 2)
        assert.equal((await use('plan_cases', { plan })).progress.planned, 2)
        const reduced = { ...plan, items: [{ ...group, conditionIds, count: 1 }] }
        assert.match((await use('plan_cases', { plan: reduced })).error, /已锁定/)
        for (const invalid of [0, undefined, 1.5, '1', 3])
          assert.match((await use('run_case', { ...sample, sample: invalid })).error, /sample/)
        assert.match((await use('run_case', { ...sample, conditionIds: ['C1'] })).error, /conditionIds/)
        assert.match((await use('run_case', { ...sample, planId: 'P1' })).error, /planId/)
        const first = await use('run_case', sample)
        assert.deepEqual(first.remainingConditions, conditionIds)
        assert.deepEqual(first.pendingSamples, [{ planId: 'V1', sample: 2, together: true }])
        const partial = await use('submit_assessment', { results: results(first.proof.id) })
        assert.equal(partial.progress.remaining, 1)
        assert.match(partial.error, /stopReason/)
        assert.equal(session.isDone(), false)
      }),
      runner(actions),
    ),
    /尚未提交/,
  )
  const resumed: Run = JSON.parse(JSON.stringify(run))
  await verifyAcceptance(
    context(resumed, async (session) => {
      const use = call(session)
      const state = await use('acceptance_state')
      assert.equal(state.progress.measured, 1)
      const first = await use('run_case', { ...sample, conditionIds: ['C2', 'C1'] })
      assert.equal(first.proof.id, 'V1P2')
      for (const edit of [{ prompt: '替换输入' }, { purpose: '新目的' }, { replacementReason: '换题' }])
        assert.ok((await use('run_case', { ...sample, ...edit })).error)
      assert.deepEqual(actions, ['review', 'original', 'candidate'])
      const second = await use('run_case', {
        ...sample,
        sample: 2,
        prompt: '输出 01、002',
        expected: '01、002',
      })
      assert.equal(second.progress.measured, 2)
      assert.deepEqual(second.remainingConditions, [])
      assert.deepEqual(second.pendingSamples, [])
      await use('submit_assessment')
    }),
    runner(actions),
  )
  assert.deepEqual(actions, ['review', 'original', 'candidate', 'review', 'original', 'candidate'])
  assert.deepEqual(
    resumed.comparisons?.slice(1).map((row) => row.planSample),
    [1, 2],
  )
  assert.equal(resumed.acceptance?.status, 'completed')
})

test('a prepared workspace missing a private plan reopens before the reserved input is graded', async () => {
  const run = fixture()
  const publicPlan = run.trialPlan
  delete run.trialPlan
  run.validation = { prompt: '输出 009、09', expected: 'private-key' }
  await prepareAcceptance(
    context(run, async (session) => {
      const use = call(session)
      await use('add_conditions', { conditions })
      await use('submit_assessment', { summary: '已登记要求' })
    }),
  )
  run.trialPlan = publicPlan
  let sessions = 0
  const helper = preparation(
    context(run, async (session) => {
      sessions++
      const use = call(session)
      const data = JSON.stringify(session.context)
      assert.match(data, /输出 009、09/)
      assert.doesNotMatch(data, /private-key|secret-answer|secret-verdict/)
      assert.match((await use('submit_assessment', { summary: '没有计划' })).error, /plan_cases/)
      const reserved = (reservedInputs: number[]) => ({
        ...plan,
        items: [{ ...group, conditionIds, reservedInputs }],
      })
      assert.match((await use('plan_cases', { plan: reserved([2]) })).error, /reservedInputs/)
      assert.match((await use('plan_cases', { plan: reserved([1, 1]) })).error, /只能计入/)
      await use('submit_assessment', { summary: '包含预留题', plan: reserved([1]) })
    }),
  )
  try {
    await helper.beforeChecks()
    await helper.beforeChecks()
  } finally {
    await helper.close()
  }
  assert.equal(sessions, 1)
  assert.equal(run.acceptance?.status, 'prepared')
  assert.equal(run.acceptance?.casePlan?.items[0].id, 'V1')
  assert.deepEqual(run.acceptance?.casePlan?.items[0].reservedInputs, [1])
})

test('a reserved sample with partial coverage can be replaced after interruption without erasing evidence', async () => {
  const run = fixture()
  const actions: string[] = []
  run.validation = { prompt: '输出 001', expected: '001' }
  const selected = {
    ...plan,
    items: [{ ...group, count: 1, method: 'selected', conditionIds, reservedInputs: [1] }],
  }
  await prepareAcceptance(
    context(run, async (session) => {
      const use = call(session)
      await use('add_conditions', { conditions })
      await use('submit_assessment', { summary: '预留输入', plan: selected })
    }),
  )
  const covers = [conditionTitle(run.acceptance!.conditions[1])]
  run.comparisons!.push({
    kind: 'validation',
    source: 'user',
    planId: 'V1',
    planSample: 1,
    candidateOnly: true,
    check: { ...run.validation, label: '编号', purpose: '预留', match: 'exact', expected: '001' },
    candidate: { output: '001', durationMs: 1, skillRead: true },
    candidateVerdict: { status: 'pass', reason: '保留了前导零' },
    review: { status: 'accept', reason: '仅一个编号', covers },
  })
  const replacement = { ...sample, replacementReason: '预留输入只有一个编号，未检查顺序。' }
  await assert.rejects(
    verifyAcceptance(
      context(run, async (session) => {
        const use = call(session)
        const state = await use('acceptance_state')
        assert.equal(state.progress.measured, 0)
        assert.equal(state.pendingSamples[0].needsReplacement, true)
        assert.match((await use('run_case', sample)).error, /预留/)
        const interrupted = await use('run_case', replacement)
        assert.equal(interrupted.progress.remaining, 1)
        assert.equal(interrupted.task, 'T1')
      }),
      {
        ...runner(actions),
        async checkIndependent({ draft }) {
          draft.stage = 'review'
          throw new CheckIssue('请补充验题依据')
        },
      },
    ),
    /尚未提交/,
  )
  const resumed: Run = JSON.parse(JSON.stringify(run))
  await verifyAcceptance(
    context(resumed, async (session) => {
      const use = call(session)
      const state = await use('acceptance_state')
      assert.equal(state.pending[0].planId, 'V1')
      assert.equal(state.pending[0].sample, 1)
      assert.equal(state.pending[0].replacementReason, replacement.replacementReason)
      const fresh = await use('run_case', replacement)
      assert.equal(fresh.progress.measured, 1)
      assert.deepEqual(fresh.progress.items[0].comparisons, [3])
      assert.equal((await use('run_case', replacement)).task, 'T1')
      assert.match(
        (await use('run_case', { ...replacement, replacementReason: '再来一次' })).error,
        /有效实测/,
      )
      await use('submit_assessment', { results: results(fresh.proof.id) })
    }),
    runner(actions),
  )
  assert.deepEqual(actions, ['review', 'candidate'])
  assert.equal(resumed.comparisons?.length, 3)
  assert.equal(resumed.comparisons?.[1].check.prompt, '输出 001')
  assert.equal(resumed.comparisons?.[2].candidateOnly, true)
  assert.equal(resumed.acceptance?.cases.length, 1)
})

test('new behavior after freezing requires a reasoned addition, and unfinished repeats stay visible', async () => {
  const run = fixture()
  const actions: string[] = []
  const stopReason = '时间只够完成首次核实，稳定性未核实。'
  await verifyAcceptance(
    context(run, async (session) => {
      const use = call(session)
      await use('add_conditions', { conditions: conditions.slice(0, 1) })
      const initial = { ...plan, items: [{ ...group, count: 1, conditionIds: ['C1'] }] }
      await use('plan_cases', { plan: initial })
      const first = await use('run_case', { ...sample, conditionIds: ['C1'] })
      const late = await use('add_conditions', { conditions: conditions.slice(1) })
      assert.deepEqual(late.unplannedConditions, ['C2'])
      const addition = { ...group, count: 1, repeats: 1, conditionIds, category: 'targeted' }
      assert.match((await use('plan_cases', { addition })).error, /reason/)
      const extra = { addition: { ...addition, reason: '新增前导零要求，需要多种位数。' } }
      const state = await use('plan_cases', extra)
      assert.equal(state.plan.items[1].id, 'V2')
      assert.equal((await use('plan_cases', extra)).plan.items.length, 2)
      const follow = await use('run_case', {
        ...sample,
        planId: 'V2',
        prompt: '输出 08、00045',
        expected: '08、00045',
      })
      assert.equal(follow.progress.remaining, 0)
      assert.equal(follow.progress.measuredRepeats, 0)
      assert.equal(follow.progress.plannedRepeats, 1)
      const opinions = [results(first.proof.id)[0], results(follow.proof.id)[1]]
      const blocked = await use('submit_assessment', { results: opinions })
      assert.match(blocked.error, /stopReason/)
      await use('submit_assessment', { stopReason })
    }),
    runner(actions),
  )
  assert.equal(run.acceptance?.casePlan?.stopReason, stopReason)
  assert.equal(run.acceptance?.casePlan?.items.length, 2)
})

test('a failed repeat is reported separately and blocks a stable pass', async () => {
  const run = fixture()
  const base = runner([])
  const item = { ...group, count: 1, method: 'selected', repeats: 1, conditionIds: ['C1'] }
  await verifyAcceptance(
    context(run, async (session) => {
      const use = call(session)
      await use('add_conditions', { conditions: conditions.slice(0, 1) })
      await use('plan_cases', { plan: { ...plan, items: [item] } })
      const reply = await use('run_case', { ...sample, conditionIds: ['C1'] })
      assert.equal(reply.proof.status, 'pass')
      assert.equal(reply.progress.measured, 1)
      assert.equal(reply.progress.measuredRepeats, 1)
      assert.equal(reply.repeatFailed, true)
      assert.deepEqual(reply.failedRepeatsFor, ['C1'])
      assert.deepEqual(reply.remainingConditions, ['C1'])
      const state = await use('acceptance_state')
      assert.deepEqual(state.unstableConditions, ['C1'])
      assert.deepEqual(state.repeatReadings[0].failedFor, ['C1'])
      assert.deepEqual(reply.proof.failedFor, ['C1'])
      const invalid = await use('submit_assessment', { results: results(reply.proof.id).slice(0, 1) })
      assert.match(invalid.error, /反例/)
      await use('submit_assessment', {
        results: [{ ...results(reply.proof.id)[0], status: 'failed', reason: '同一输入的第二次作答顺序颠倒。' }],
      })
    }),
    {
      ...base,
      async execute(row) {
        await base.execute(row)
        row.repetitions = [
          {
            kind: 'validation',
            source: 'agent',
            check: row.check,
            review: row.review,
            candidate: { output: '顺序颠倒', durationMs: 1, skillRead: true },
            candidateVerdict: { status: 'fail', reason: '顺序相反' },
            executionIds: { candidate: 'repeat-1' },
          },
        ]
      },
    },
  )
  assert.equal(run.acceptance?.conditions[0].status, 'failed')
  assert.match(run.acceptance!.conditions[0].reason!, /顺序颠倒/)
  assert.match(run.acceptance!.summary!, /未通过 1 项/)
  assert.equal(run.coverage?.[0].status, 'failed')
})

test('incidental evidence stays visible without requiring a second measurement or substituting for a planned one', async () => {
  const run = fixture()
  const first = { ...group, count: 1, conditionIds: ['C1'], observeIds: ['C2'] }
  const second = { ...group, count: 1, conditionIds: ['C2'], observeIds: ['C1'] }
  await verifyAcceptance(context(run, async session => {
    const use = call(session)
    await use('add_conditions', { conditions })
    const register = (...items: (typeof first)[]) => use('plan_cases', { plan: { ...plan, items } })
    assert.match((await register(first)).error, /C2/)
    for (const observeIds of [['C2', 'C2'], ['C1'], ['C9']])
      assert.match((await register({ ...first, observeIds }, second)).error, /observeIds/)
    const initial = await register(first, second)
    assert.deepEqual(initial.pendingSamples[0].observeIds, ['C2'])
    const partial = await use('run_case', sample)
    assert.deepEqual(partial.remainingPlanConditions, ['C2'])
    assert.deepEqual(partial.progress.items[0].conditions.map((c: { required: boolean }) => c.required), [true, false])
    assert.deepEqual(partial.progress.items[0].conditions[1].passed, [2])
    assert.deepEqual(partial.progress.items[1].missingConditionIds, ['C2'])
    assert.equal(partial.progress.items[1].conditions[1].required, false)
    await use('submit_assessment', { results: results(partial.proof.id), stopReason: '尚缺第二类输入。' })
  }), runner([]))
  assert.deepEqual(run.coverage?.map(c => c.status), ['passed', 'unverified'])
  assert.deepEqual(run.coverage?.map(c => c.independent), [[2], [2]])
  assert.ok(run.acceptance?.conditions[1].proofIds?.length)
})

test('an accepted but unfinished sample resumes its execution before any replacement', async () => {
  const run = fixture()
  const actions: string[] = []
  const base = runner(actions)
  const single = { ...plan, items: [{ ...group, count: 1, conditionIds }] }
  await assert.rejects(
    verifyAcceptance(
      context(run, async (session) => {
        const use = call(session)
        await use('add_conditions', { conditions })
        await use('plan_cases', { plan: single })
        await use('run_case', sample)
      }),
      {
        ...base,
        async execute() {
          throw new Error('暂停执行')
        },
      },
    ),
    /暂停执行/,
  )
  const resumed: Run = JSON.parse(JSON.stringify(run))
  await verifyAcceptance(
    context(resumed, async (session) => {
      const use = call(session)
      const state = await use('acceptance_state')
      assert.equal(state.pendingSamples[0].needsReplacement, false)
      assert.equal(state.progress.measured, 0)
      const other = await use('run_case', { ...sample, replacementReason: '重启' })
      assert.match(other.error, /尚未执行完成/)
      const reply = await use('run_case', sample)
      assert.equal(reply.progress.measured, 1)
      await use('submit_assessment', { results: results(reply.proof.id) })
    }),
    base,
  )
  assert.deepEqual(actions, ['review', 'original', 'candidate'])
  assert.equal(resumed.comparisons?.length, 2)
  assert.equal(resumed.acceptance?.cases.length, 1)
})

test('execution-only inspection resumes without revealing scores or inventing an input plan', async () => {
  const run = fixture()
  run.goal = '答题时读取组件。'
  const actions: string[] = []
  await assert.rejects(
    verifyAcceptance(
      context(run, async (session) => {
        const use = call(session)
        await use('add_conditions', {
          conditions: [
            {
              requirement: run.goal,
              description: '读取组件',
              method: '查执行记录',
              kind: 'execution',
            },
          ],
        })
        const result = await use('inspect_execution', { comparison: 1, conditionIds: ['C1'] })
        assert.equal(result.skillRead, true)
      }),
      runner(actions),
    ),
    /尚未提交/,
  )
  const restored: Run = JSON.parse(JSON.stringify(run))
  await verifyAcceptance(
    context(restored, async (session) => {
      const use = call(session)
      const state = await use('acceptance_state')
      assert.equal(state.proofs.length, 1)
      const proof = state.proofs[0]
      assert.deepEqual(proof.usableFor, ['C1'])
      const receipt = await use('acceptance_state', { proofId: proof.id })
      assert.doesNotMatch(JSON.stringify([state, receipt]), /secret-verdict|"fail"/)
      await use('submit_assessment', {
        results: [
          {
            id: 'C1',
            status: 'passed',
            reason: '已读取组件。',
            proofIds: [proof.id],
          },
        ],
      })
    }),
    runner(actions),
  )
  assert.equal(restored.acceptance?.casePlan, undefined)
  assert.equal(restored.coverage?.[0].status, 'passed')
  assert.deepEqual(actions, [])
})

test('known independence gaps return to the assessor before either answer is requested', async () => {
  const run = fixture()
  const actions: string[] = []
  const base = runner(actions)
  const partial: Runner = {
    ...base,
    async checkIndependent(args) {
      const row = await base.checkIndependent(args)
      row.review!.independentCoverage = row.review!.covers!.slice(1)
      return row
    },
  }
  await assert.rejects(
    verifyAcceptance(
      context(run, async (session) => {
        const use = call(session)
        await use('add_conditions', { conditions })
        await use('plan_cases', { plan })
        const args = { ...sample, requestId: 'preview' }
        const preview = await use('run_case', args)
        assert.equal(preview.validated, true)
        assert.equal(preview.executed, false)
        assert.deepEqual(preview.missingIndependentFor, ['C1'])
        assert.deepEqual(await use('run_case', args), preview)
        assert.deepEqual(actions, ['review'])
        assert.equal(run.comparisons?.length, 1)
      }),
      partial,
    ),
    /尚未提交/,
  )
  const resumed = structuredClone(run)
  await assert.rejects(
    verifyAcceptance(
      context(resumed, async (session) => {
        const use = call(session)
        const state = await use('acceptance_state')
        assert.deepEqual(state.pending[0].missingIndependentFor, ['C1'])
        const edited = await use('update_case', { case: 'T1', baseRevision: 1, executeWhenReady: true })
        assert.equal(edited.progress.measured, 0)
        assert.equal(edited.pendingSamples[0].needsReplacement, true)
        assert.deepEqual(actions, ['review', 'review', 'original', 'candidate'])
      }),
      partial,
    ),
    /尚未提交/,
  )
})

test('a revised draft can fill the planned check without requiring unrelated coverage', async () => {
  const run = fixture()
  const actions: string[] = []
  const base = runner(actions)
  await assert.rejects(
    verifyAcceptance(
      context(run, async (session) => {
        const use = call(session)
        await use('add_conditions', { conditions })
        await use('plan_cases', {
          plan: { ...plan, items: conditionIds.map((id) => ({ ...group, count: 1, conditionIds: [id] })) },
        })
        const preview = await use('run_case', sample)
        assert.deepEqual(preview.missingIndependentFor, ['C1'])
        const fixed = await use('update_case', {
          case: 'T1', baseRevision: 1, set: { prompt: '输出 01、003、08', expected: '01、003、08' },
        })
        assert.equal(fixed.progress.measured, 1)
        assert.equal(fixed.missingIndependentFor, undefined)
        assert.deepEqual((await use('inspect_case', { case: 'T1', revision: 1 })).missingIndependentFor, ['C1'])
        assert.deepEqual(actions, ['review', 'review', 'original', 'candidate'])
      }),
      {
        ...base,
        async checkIndependent(args) {
          const row = await base.checkIndependent(args)
          const covered = row.check.prompt === sample.prompt ? 1 : 0
          row.review!.independentCoverage = [row.review!.covers![covered]]
          return row
        },
      },
    ),
    /尚未提交/,
  )
})

test('an assessor can keep a partial observation and close only the missing condition on a different input', async () => {
  const run = fixture()
  const actions: string[] = []
  const base = runner(actions)
  await verifyAcceptance(context(run, async session => {
    const use = call(session)
    await use('add_conditions', { conditions })
    const risks = [{ conditionId: 'C1', hypothesis: '按编号排序', purpose: 'exploratory', scope: 'joint' }]
    const firstPlan = { ...plan, items: [{ ...group, count: 1, conditionIds }] }
    const locked = await use('plan_cases', { plan: firstPlan, risks })
    assert.equal(locked.risks[0].id, 'H1')
    assert.match((await use('plan_cases', { plan: firstPlan, risks: [] })).error, /锁定/)
    const partial = await use('run_case', sample)
    assert.equal(partial.progress.observedInputs, 1)
    assert.equal(partial.progress.remaining, 1)
    assert.deepEqual(partial.pendingSamples[0].missingConditionIds, ['C1'])
    assert.deepEqual(partial.remainingPlanConditions, ['C1'])
    const extra = await use('run_case', {
      ...sample, prompt: '输出 9、7', expected: '9、7', purpose: '检查乱序',
      conditionIds: ['C1'], replacementReason: '首个样本按编号排序也能答对',
    })
    assert.equal(extra.progress.observedInputs, 2)
    assert.equal(extra.progress.measured, 1)
    assert.deepEqual(extra.progress.items[0].comparisons, [2, 3])
    assert.deepEqual(extra.pendingSamples, [])
    const complete = await use('submit_assessment', {
      results: [results(extra.proof.id)[0], results(partial.proof.id)[1]],
    })
    assert.equal(complete, null)
  }), {
    ...base,
    async checkIndependent(args) {
      const row = await base.checkIndependent(args)
      if (args.check?.prompt === sample.prompt)
        row.review!.independentCoverage = [row.review!.covers![1]]
      else row.review!.covers = row.review!.covers!.slice(0, 1)
      return row
    },
  })
  assert.deepEqual(run.coverage?.map(c => c.status), ['passed', 'passed'])
})

test('the comparison plan accepts measurable commitments only, without turning permission into an objective', async () => {
  const run = fixture()
  const permission = '可以使用现有工具。'
  run.goal += permission
  await prepareAcceptance(context(run, async session => {
    const use = call(session)
    await use('add_conditions', { conditions: [...conditions, { scope: 'permission', requirement: permission, description: 'tools' }] })
    for (const fields of [{ objectives: [goal] }, { tradeoffs: [permission] },
      { improvementIds: ['C3'] }, { improvementIds: ['C1', 'C1'] }]) {
      const rejected = await use('plan_cases', { plan, basis: { purpose: 'final', ...fields } })
      assert.ok(rejected.error)
      assert.equal(run.acceptance?.basis, undefined)
    }
    const locked = await use('plan_cases', { plan, basis: { purpose: 'final' } })
    assert.deepEqual(locked.basis.objectives, [])
    assert.deepEqual(locked.basis.tradeoffs, [])
    assert.equal(run.acceptance!.considerations!.at(-1)!.requirement, permission)
    await use('submit_assessment', { summary: '已锁定' })
  }))
})
