import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Run } from '../contract.ts'
import type { Context } from '../src/acceptance.ts'
import type { Runner } from '../src/acceptance-contract.ts'
import { createPlan } from '../src/case-plan.ts'
import { fieldSession } from '../src/field/session.ts'
import type { SessionInput } from '../src/planner.ts'
import { dispatchTool } from '../src/session-tools.ts'

async function runProbeSession(ctx: Context, runner: Runner) {
  await fieldSession({ ...ctx, environmentRoot: '' }, runner)
}

const goal = '按原顺序输出编号并保留前导零。'
const conditions = ['按原顺序', '保留前导零'].map((requirement) => ({
  requirement,
  description: requirement,
  method: '按行比较',
  scope: 'required', kind: 'behavior',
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
    deliveryReview: true,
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

function proofFor(
  state: { proofs: { id: string; kind: string; comparison?: number; status?: string; failedFor?: string[] }[] },
  comparison: number,
) {
  const found = state.proofs.find((p) => p.kind === 'comparison' && p.comparison === comparison)
  assert.ok(found, 'missing comparison proof for ' + comparison)
  return found
}

test('a missing input stratum records honest gaps without bouncing submit_assessment', async () => {
  const run = fixture()
  run.goal += '\n中文播客一条。\n日文播客另测一条。'
  const actions: string[] = []
  const stopReason = '暂无日文节目材料，日文标引未核实。'
  const items = ['中文', '日文'].map(purpose => ({ purpose, method: 'paired', count: 1, conditionIds }))
  const obligations = [2, 3].map((line, i) => ({
    lines: { first: line, last: line }, count: 1, conditionIds, planIds: ['V' + (i + 1)],
  }))
  await runProbeSession(context(run, async session => {
    const use = call(session)
    await use('add_conditions', { conditions })
    await use('plan_cases', { plan: { items, obligations } })
    const first = await use('run_probe', { ...sample, purpose: '中文' })
    assert.equal(first.comparison, 2)
    const state = await use('acceptance_state')
    assert.equal(state.committedRemaining, 1)
    const proof = proofFor(state, first.comparison)
    await use('submit_assessment', { results: results(proof.id), findings: [], limitations: [], disputes: [], stopReason })
    assert.equal(session.isDone(), true)
  }), runner(actions))
  assert.equal(run.acceptance?.casePlan?.stopReason, stopReason)
  assert.deepEqual(run.coverage?.map(c => c.status), ['unverified', 'unverified'])
  assert.deepEqual(actions, ['review', 'original', 'candidate'])
})

test('private samples infer metadata, retry safely, and retain started positions when work changes', async () => {
  const run = fixture()
  const actions: string[] = []
  const item = { purpose: '检查顺序', method: 'selected', count: 3, conditionIds: ['C1'] }
  run.goal += '\n独立验收至少核对两个不同的输入。'
  const obligations = [{ lines: { first: 2, last: 2 }, count: 2 }]
  const initial = { plan: { items: [item], obligations } }
  const adjustment = {
    planId: 'V1', reason: '改用补零输入核实另一项', impact: '顺序仅测一例，新组增加对照',
    item: { purpose: '核对补零', method: 'paired', count: 1, conditionIds: ['C2'] },
  }
  await runProbeSession(context(run, async session => {
    const use = call(session)
    await use('add_conditions', { conditions })
    const registered = await use('plan_cases', initial)
    assert.deepEqual(registered.unplannedConditions, ['C2'])
    assert.equal(registered.committedRemaining, 2)
    assert.match((await use('plan_cases', { plan: { items: [item] } })).error, /已锁定/)
    assert.equal(registered.plan.items[0].category, undefined)
    const request = { planId: 'V1', prompt: sample.prompt, expected: sample.expected, match: 'exact' }
    const first = await use('run_probe', request)
    assert.equal(first.comparison, 2)
    const afterFirst = await use('acceptance_state')
    assert.deepEqual(afterFirst.pendingSamples, [{ planId: 'V1', sample: 2 }])
    const firstProof = proofFor(afterFirst, first.comparison)
    assert.equal((await use('run_probe', request)).comparison, first.comparison)
    assert.deepEqual(actions, ['review', 'candidate'])
    assert.match((await use('plan_cases', { adjustment: { ...adjustment, impact: '' } })).error, /impact/)
    const adjusted = await use('plan_cases', { adjustment })
    assert.deepEqual(adjusted.plan.items.map((g: { count: number }) => g.count), [1, 1])
    assert.equal(adjusted.committedRemaining, 1)
    assert.deepEqual(adjusted.pendingSamples, [{ planId: 'V2', sample: 1 }])
    assert.equal(adjusted.plan.revisions[0].before.count, 3)
    assert.equal(adjusted.plan.revisions[0].impact, adjustment.impact)
    assert.equal(adjusted.plan.revisions[0].replacementId, 'V2')
    assert.equal((await use('plan_cases', { adjustment })).plan.version, 2)
    assert.equal((await use('plan_cases', initial)).plan.version, 2)
    assert.equal((await use('run_probe', request)).comparison, first.comparison)
    const extra = await use('run_probe', { planId: 'V2', prompt: '输出 0009', expected: '0009', match: 'exact' })
    const afterExtra = await use('acceptance_state')
    assert.equal(afterExtra.progress.measured, 2)
    assert.deepEqual(afterExtra.pendingSamples, [])
    assert.equal(afterExtra.committedRemaining, 0)
    assert.deepEqual(afterExtra.obligations.results[0].witnesses, [
      { comparison: 2, repeats: [] }, { comparison: 3, repeats: [] },
    ])
    const extraProof = proofFor(afterExtra, extra.comparison)
    assert.match((await use('plan_cases', { adjustment: { ...adjustment, planId: 'V2' } })).error, /实测/)
    await use('submit_assessment', { findings: [], limitations: [], disputes: [], results: [results(firstProof.id)[0], results(extraProof.id)[1]] })
  }), runner(actions))
  assert.deepEqual(actions, ['review', 'candidate', 'review', 'original', 'candidate'])
  assert.deepEqual(run.comparisons?.slice(1).map(row => [row.planId, row.planSample]), [['V1', 1], ['V2', 1]])
})

test('the reviewer can read scores before making a plan and resume outstanding joint samples', async () => {
  const run = fixture()
  const actions: string[] = []
  await assert.rejects(
    runProbeSession(
      context(run, async (session) => {
        const use = call(session)
        assert.match((await use('plan_cases', { plan })).error, /add_conditions/)
        await use('add_conditions', { conditions })
        const state = await use('acceptance_state')
        assert.equal(state.proofs[0].candidate, 'fail')
        const receipt = await use('acceptance_state', { proofId: state.proofs[0].id })
        assert.equal(receipt.proof.id, state.proofs[0].id)
        assert.equal(run.acceptance?.casePlan, undefined)
        const locked = await use('plan_cases', { plan })
        assert.ok(locked.proofs, JSON.stringify(locked))
        assert.equal(locked.proofs[0].candidate, 'fail')
        assert.equal(locked.progress.planned, 2)
        assert.equal((await use('plan_cases', { plan })).progress.planned, 2)
        const reduced = { ...plan, items: [{ ...group, conditionIds, count: 1 }] }
        assert.match((await use('plan_cases', { plan: reduced })).error, /已锁定/)
        for (const invalid of [0, 1.5, 'bad', 3])
          assert.match((await use('run_probe', { ...sample, sample: invalid })).error, /sample/)
        assert.match((await use('run_probe', { ...sample, conditionIds: ['C9'] })).error, /conditionIds/)
        assert.match((await use('run_probe', { ...sample, planId: 'P1' })).error, /planId/)
        const first = await use('run_probe', sample)
        const afterFirst = await use('acceptance_state')
        const firstProof = proofFor(afterFirst, first.comparison)
        assert.deepEqual(afterFirst.remainingPlanConditions, conditionIds)
        assert.deepEqual(afterFirst.pendingSamples, [{ planId: 'V1', sample: 2, together: true }])
        const partial = await use('record_assessment', { results: results(firstProof.id) })
        assert.equal(partial.progress.remaining, 1)
        assert.equal(partial.committedRemaining, 0)
        assert.deepEqual(partial.committedConditions, [])
        assert.equal(session.isDone(), false)
      }),
      runner(actions),
    ),
    /尚未提交/,
  )
  const resumed: Run = JSON.parse(JSON.stringify(run))
  await runProbeSession(
    context(resumed, async (session) => {
      const use = call(session)
      const state = await use('acceptance_state')
      assert.equal(state.progress.measured, 1)
      const first = await use('run_probe', { ...sample, conditionIds: ['C2', 'C1'] })
      assert.equal(first.comparison, 2)
      assert.equal(proofFor(await use('acceptance_state'), first.comparison).id, 'V1P2')
      assert.match((await use('run_probe', { ...sample, expected: '999' })).error, /expected/)
      assert.deepEqual(actions, ['review', 'original', 'candidate'])
      const second = await use('run_probe', {
        ...sample,
        sample: 2,
        prompt: '输出 01、002',
        expected: '01、002',
      })
      assert.equal(second.comparison, 3)
      const afterSecond = await use('acceptance_state')
      assert.equal(afterSecond.progress.measured, 2)
      assert.deepEqual(afterSecond.pendingSamples, [])
      await use('submit_assessment', { findings: [], limitations: [], disputes: [] })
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

test('new behavior after freezing requires a reasoned addition, and unfinished repeats stay visible', async () => {
  const run = fixture()
  const actions: string[] = []
  const stopReason = '时间只够完成首次核实，稳定性未核实。'
  await runProbeSession(
    context(run, async (session) => {
      const use = call(session)
      await use('add_conditions', { conditions: conditions.slice(0, 1) })
      const initial = { ...plan, items: [{ ...group, count: 1, conditionIds: ['C1'] }] }
      await use('plan_cases', { plan: initial })
      const first = await use('run_probe', { ...sample, conditionIds: ['C1'] })
      const firstProof = proofFor(await use('acceptance_state'), first.comparison)
      const late = await use('add_conditions', { conditions: conditions.slice(1) })
      assert.deepEqual(late.unplannedConditions, ['C2'])
      const addition = { ...group, count: 1, repeats: 1, conditionIds, category: 'targeted' }
      assert.match((await use('plan_cases', { addition })).error, /reason/)
      const extra = { addition: { ...addition, reason: '新增前导零要求，需要多种位数。' } }
      const state = await use('plan_cases', extra)
      assert.equal(state.plan.items[1].id, 'V2')
      assert.equal((await use('plan_cases', extra)).plan.items.length, 2)
      const follow = await use('run_probe', {
        ...sample,
        planId: 'V2',
        prompt: '输出 08、00045',
        expected: '08、00045',
      })
      const afterFollow = await use('acceptance_state')
      assert.equal(afterFollow.progress.remaining, 0)
      assert.equal(afterFollow.progress.measuredRepeats, 0)
      assert.equal(afterFollow.progress.plannedRepeats, 1)
      const followProof = proofFor(afterFollow, follow.comparison)
      const opinions = [results(firstProof.id)[0], results(followProof.id)[1]]
      assert.equal(afterFollow.committedRepeatsRemaining, 0)
      await use('submit_assessment', { results: opinions, findings: [], limitations: [], disputes: [], stopReason })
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
  await runProbeSession(
    context(run, async (session) => {
      const use = call(session)
      await use('add_conditions', { conditions: conditions.slice(0, 1) })
      await use('plan_cases', { plan: { ...plan, items: [item] } })
      const reply = await use('run_probe', { ...sample, conditionIds: ['C1'] })
      const state = await use('acceptance_state')
      const proof = proofFor(state, reply.comparison)
      assert.equal(proof.status, 'pass')
      assert.equal(state.progress.measured, 1)
      assert.equal(state.progress.measuredRepeats, 1)
      assert.equal(state.repeatFailed, true)
      assert.deepEqual(state.failedRepeatsFor, ['C1'])
      assert.deepEqual(state.unstableConditions, ['C1'])
      assert.deepEqual(state.repeatReadings[0].failedFor, ['C1'])
      assert.deepEqual(proof.failedFor, ['C1'])
      const invalid = await use('submit_assessment', { findings: [], limitations: [], disputes: [], results: results(proof.id).slice(0, 1) })
      assert.match(invalid.error, /反例/)
      await use('submit_assessment', {
        findings: [], limitations: [], disputes: [],
        results: [{ ...results(proof.id)[0], status: 'failed', reason: '同一输入的第二次作答顺序颠倒。' }],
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

test('an incidental measurement can verify a condition while its optional planned check remains pending', async () => {
  const run = fixture()
  const first = { ...group, count: 1, conditionIds: ['C1'], observeIds: ['C2'] }
  const second = { ...group, count: 1, conditionIds: ['C2'], observeIds: ['C1'] }
  await runProbeSession(context(run, async session => {
    const use = call(session)
    await use('add_conditions', { conditions })
    const register = (...items: (typeof first)[]) => use('plan_cases', { plan: { ...plan, items } })
    for (const observeIds of [['C2', 'C2'], ['C1'], ['C9']])
      assert.match((await register({ ...first, observeIds }, second)).error, /observeIds/)
    const initial = await register(first)
    assert.deepEqual(initial.unplannedConditions, ['C2'])
    await use('plan_cases', { addition: { ...second, reason: '独立核对前导零' } })
    assert.deepEqual(initial.pendingSamples[0].observeIds, ['C2'])
    const partial = await use('run_probe', sample)
    const state = await use('acceptance_state')
    const proof = proofFor(state, partial.comparison)
    assert.deepEqual(state.remainingPlanConditions, ['C2'])
    assert.deepEqual(state.progress.items[0].conditions.map((c: { required: boolean }) => c.required), [true, false])
    assert.deepEqual(state.progress.items[0].conditions[1].passed, [2])
    assert.deepEqual(state.progress.items[1].missingConditionIds, ['C2'])
    assert.equal(state.progress.items[1].conditions[1].required, false)
    assert.equal(state.committedRemaining, 0)
    await use('submit_assessment', { findings: [], limitations: [], disputes: [], results: results(proof.id) })
  }), runner([]))
  assert.deepEqual(run.coverage?.map(c => c.status), ['passed', 'passed'])
  assert.deepEqual(run.coverage?.map(c => c.independent), [[2], [2]])
  assert.ok(run.acceptance?.conditions[1].proofIds?.length)
})

test('an accepted but unfinished sample resumes its execution without re-reviewing', async () => {
  const run = fixture()
  const actions: string[] = []
  const base = runner(actions)
  const single = { ...plan, items: [{ ...group, count: 1, conditionIds }] }
  await assert.rejects(
    runProbeSession(
      context(run, async (session) => {
        const use = call(session)
        await use('add_conditions', { conditions })
        await use('plan_cases', { plan: single })
        await use('run_probe', sample)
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
  await runProbeSession(
    context(resumed, async (session) => {
      const use = call(session)
      const state = await use('acceptance_state')
      assert.equal(state.pendingSamples[0].needsReplacement, false)
      assert.equal(state.progress.measured, 0)
      const reply = await use('run_probe', sample)
      const afterReply = await use('acceptance_state')
      assert.equal(afterReply.progress.measured, 1)
      const proof = proofFor(afterReply, reply.comparison)
      await use('submit_assessment', { findings: [], limitations: [], disputes: [], results: results(proof.id) })
    }),
    base,
  )
  assert.deepEqual(actions, ['review', 'original', 'candidate'])
  assert.equal(resumed.comparisons?.length, 2)
  assert.equal(resumed.acceptance?.cases.length, 1)
})

test('execution inspection and the measured score remain accessible on resume without an input plan', async () => {
  const run = fixture()
  run.goal = '答题时读取组件。'
  const actions: string[] = []
  await assert.rejects(
    runProbeSession(
      context(run, async (session) => {
        const use = call(session)
        await use('add_conditions', {
          conditions: [
            {
              requirement: run.goal,
              description: '读取组件',
              method: '查执行记录',
              scope: 'required', kind: 'execution',
            },
          ],
        })
        const result = await use('inspect_records', { comparison: 1, conditionIds: ['C1'] })
        assert.equal(result.skillRead, true)
        assert.equal(result.proof.kind, 'inspect_records')
      }),
      runner(actions),
    ),
    /尚未提交/,
  )
  const restored: Run = JSON.parse(JSON.stringify(run))
  await runProbeSession(
    context(restored, async (session) => {
      const use = call(session)
      const state = await use('acceptance_state')
      assert.equal(state.proofs.length, 2)
      assert.equal(state.proofs.find((p: { kind: string }) => p.kind === 'comparison').candidate, 'fail')
      const proof = state.proofs.find((p: { kind: string }) => p.kind === 'inspect_records')
      assert.deepEqual(proof.usableFor, ['C1'])
      const receipt = await use('acceptance_state', { proofId: proof.id })
      assert.equal(receipt.proof.id, proof.id)
      await use('submit_assessment', {
        findings: [], limitations: [], disputes: [],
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

test('an unaccepted review blocks execution until a corrected probe passes review', async () => {
  const run = fixture()
  const actions: string[] = []
  const base = runner(actions)
  await assert.rejects(
    runProbeSession(
      context(run, async (session) => {
        const use = call(session)
        await use('add_conditions', { conditions })
        await use('plan_cases', {
          plan: { ...plan, items: conditionIds.map((id) => ({ ...group, count: 1, conditionIds: [id] })) },
        })
        const rejected = await use('run_probe', { ...sample, conditionIds: ['C1'] })
        assert.match(rejected.error, /未通过/)
        assert.deepEqual(actions, ['review'])
        assert.equal(run.comparisons?.length, 1)
        const fixed = await use('run_probe', {
          ...sample,
          conditionIds: ['C1'],
          prompt: '输出 01、003、08',
          expected: '01、003、08',
        })
        assert.equal(fixed.comparison, 2)
        const state = await use('acceptance_state')
        assert.equal(state.progress.measured, 1)
        assert.deepEqual(actions, ['review', 'review', 'original', 'candidate'])
      }),
      {
        ...base,
        async checkIndependent(args) {
          const row = await base.checkIndependent!(args)
          if (row.check.prompt === sample.prompt) {
            row.review = { status: 'revise', reason: '未通过独立核查' }
          }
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
  await runProbeSession(context(run, async session => {
    const use = call(session)
    await use('add_conditions', { conditions })
    const risks = [{ conditionId: 'C1', hypothesis: '按编号排序', purpose: 'exploratory', scope: 'joint' }]
    const firstPlan = { ...plan, items: [{ ...group, count: 1, conditionIds }] }
    const locked = await use('plan_cases', { plan: firstPlan, risks })
    assert.equal(locked.risks[0].id, 'H1')
    assert.match((await use('plan_cases', { plan: firstPlan, risks: [] })).error, /锁定/)
    const partial = await use('run_probe', sample)
    const afterPartial = await use('acceptance_state')
    assert.equal(afterPartial.progress.observedInputs, 1)
    assert.equal(afterPartial.progress.remaining, 1)
    assert.deepEqual(afterPartial.pendingSamples[0].missingConditionIds, ['C1'])
    assert.deepEqual(afterPartial.remainingPlanConditions, ['C1'])
    const partialProof = proofFor(afterPartial, partial.comparison)
    const extra = await use('run_probe', {
      ...sample, prompt: '输出 9、7', expected: '9、7', purpose: '检查乱序',
      conditionIds: ['C1'],
    })
    const afterExtra = await use('acceptance_state')
    assert.equal(afterExtra.progress.observedInputs, 2)
    assert.equal(afterExtra.progress.measured, 1)
    assert.deepEqual(afterExtra.progress.items[0].comparisons, [2, 3])
    assert.deepEqual(afterExtra.pendingSamples, [])
    const extraProof = proofFor(afterExtra, extra.comparison)
    const complete = await use('submit_assessment', {
      findings: [], limitations: [], disputes: [],
      results: [results(extraProof.id)[0], results(partialProof.id)[1]],
    })
    assert.equal(complete, null)
  }), {
    ...base,
    async checkIndependent(args) {
      const row = await base.checkIndependent!(args)
      if (args.check?.prompt === sample.prompt)
        row.review!.independentCoverage = [row.review!.covers![1]]
      else row.review!.covers = row.review!.covers!.slice(0, 1)
      return row
    },
  })
  assert.deepEqual(run.coverage?.map(c => c.status), ['passed', 'passed'])
})
