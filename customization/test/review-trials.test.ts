import { sealReviewAnswers } from './review-receipt-fixture.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Run } from '../contract.ts'
import type { Context } from '../src/acceptance.ts'
import type { Runner } from '../src/acceptance-contract.ts'
import { fieldSession } from '../src/field/session.ts'
import type { SessionInput } from '../src/planner.ts'
import { dispatchTool } from '../src/session-tools.ts'

async function runProbeSession(ctx: Context, runner: Runner) {
  await fieldSession({ environmentRoot: '', ...ctx }, runner)
}

const goal = '按原顺序输出编号并保留前导零。'
const conditions = ['按原顺序', '保留前导零'].map((requirement) => ({
  requirement,
  description: requirement,
  method: '按行比较',
  scope: 'required', kind: 'behavior',
}))
const conditionIds = ['C1', 'C2']
const sample = {
  purpose: '不同位数的编号',
  conditionIds,
  baseline: true,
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
      const pass = { status: 'pass' as const, reason: '逐项核对一致' }
      const verdict = { ...pass, findings: row.review!.covers!.map(requirement => ({ ...pass, requirement })) }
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

test('a failed repeat is reported separately and blocks a stable pass', async () => {
  const run = fixture()
  const base = runner([])
  await runProbeSession(
    context(run, async (session) => {
      const use = call(session)
      await use('record_assessment', { conditions: conditions.slice(0, 1) })
      const reply = await use('run_probe', { ...sample, baseline: false, repeats: 1, conditionIds: ['C1'] })
      const state = await use('acceptance_state')
      const proof = proofFor(state, reply.comparison)
      assert.equal(proof.status, 'pass')
      assert.deepEqual(state.repeats[0].failedFor, ['C1'])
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
            candidateVerdict: {
              status: 'fail', reason: '顺序相反',
              findings: row.review!.covers!.map(requirement => ({ requirement, status: 'fail', reason: '顺序相反' })),
            },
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

test('an accepted but unfinished sample resumes its execution without re-reviewing', async () => {
  const run = fixture()
  const actions: string[] = []
  const base = runner(actions)
  await assert.rejects(
    runProbeSession(
      context(run, async (session) => {
        const use = call(session)
        await use('record_assessment', { conditions })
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
      const reply = await use('run_probe', sample)
      const afterReply = await use('acceptance_state')
      const proof = proofFor(afterReply, reply.comparison)
      await use('submit_assessment', { findings: [], limitations: [], disputes: [], results: results(proof.id) })
    }),
    base,
  )
  assert.deepEqual(actions, ['review', 'original', 'candidate'])
  assert.equal(resumed.comparisons?.length, 2)
  assert.equal(resumed.acceptance?.cases.length, 1)
})

test('execution inspection and the measured score remain accessible on resume without prior registration', async t => {
  const run = fixture()
  run.goal = '答题时读取组件。'
  const actions: string[] = []
  const environmentRoot = await sealReviewAnswers(t, run)
  const sealed = (...args: Parameters<typeof context>) => ({ ...context(...args), environmentRoot })
  await assert.rejects(
    runProbeSession(
      sealed(run, async (session) => {
        const use = call(session)
        await use('record_assessment', {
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
    sealed(restored, async (session) => {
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
        await use('record_assessment', { conditions })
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
        assert.equal(fixed.comparison, 2, fixed.error)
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
    await use('record_assessment', { conditions })
    const partial = await use('run_probe', sample)
    const afterPartial = await use('acceptance_state')
    const partialProof = proofFor(afterPartial, partial.comparison)
    const extra = await use('run_probe', {
      ...sample, prompt: '输出 9、7', expected: '9、7', purpose: '检查乱序',
      conditionIds: ['C1'],
    })
    const afterExtra = await use('acceptance_state')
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
