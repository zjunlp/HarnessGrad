import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Run } from '../contract.ts'
import { verifyAcceptance } from '../src/acceptance.ts'
import { NeedsClarification } from '../src/checks.ts'
import type { SessionInput } from '../src/planner.ts'
import { dispatchTool } from '../src/session-tools.ts'

const goal = '明确规定编号格式。'
const condition = { requirement: goal, description: '保留前导零', kind: 'artifact', method: '查组件正文' }
const pass = { id: 'C1', status: 'passed', proofIds: ['V1P1'], reason: '已规定格式' }
const runner = {
  async checkIndependent(): Promise<never> {
    throw new Error('unexpected case review')
  },
  async execute() {
    throw new Error('unexpected case execution')
  },
}

function fixture(): Run {
  return {
    id: 'offline',
    title: goal,
    goal,
    createdAt: 0,
    updatedAt: 0,
    mode: 'offline',
    stage: 'validating',
    planner: 'fixture',
    actor: 'fixture',
    harnessVersion: '1',
    activities: [],
    selectedAttempt: 1,
    skills: [{ name: 'format', markdown: '按要求输出编号', summary: goal }],
  }
}

function verify(run: Run, session: (s: SessionInput) => Promise<void>) {
  const model = { model: 'fixture', baseUrl: '', apiKey: 'offline-fixture-key' }
  const request = { model, signal: new AbortController().signal }
  return verifyAcceptance({ run, request, session, log: () => {} }, runner)
}

async function review(session: SessionInput) {
  const call = async (name: string, args: Record<string, unknown>) => {
    session.onModelActivity?.('started')
    session.onModelActivity?.('completed')
    const result = await dispatchTool(session, { kind: 'tool', name, args })
    return JSON.parse(result.output)
  }
  await call('add_conditions', { conditions: [condition] })
  await call('inspect_component', { component: 'format', conditionIds: ['C1'] })
  assert.deepEqual((await call('record_assessment', { results: [pass] })).saved, ['C1'])
  return call
}

test('the evaluator sees what an earlier task tested without receiving a previous answer key', async () => {
  const run = fixture()
  run.comparisons = [
    {
      kind: 'validation',
      source: 'history',
      check: {
        prompt: '已签 5000',
        purpose: '等于门槛',
        expected: 'private-key',
        label: '分流',
        match: 'exact',
      },
    },
  ]
  await verify(run, async (session) => {
    assert.deepEqual((session.context as { comparisons: unknown[] }).comparisons, [
      { index: 1, kind: 'validation', source: 'history', prompt: '已签 5000', purpose: '等于门槛' },
    ])
    const call = await review(session)
    await call('submit_assessment', { summary: '已核对' })
  })
})

test('a corrected opinion survives an invalid summary and a restart', async () => {
  const run = fixture()
  const correction = { ...pass, status: 'failed', reason: '未明确前导零规则' }
  await assert.rejects(
    verify(run, async (session) => {
      const call = await review(session)
      const result = await call('submit_assessment', { summary: ' ', results: [correction] })
      assert.match(result.error, /summary/)
      assert.deepEqual(result.saved, ['C1'])
      assert.deepEqual(result.pending, [])
      assert.equal(session.isDone(), false)
      assert.equal(run.acceptance?.status, 'running')
      assert.equal(run.coverage, undefined)
    }),
    /尚未提交结果/,
  )

  const restored: Run = JSON.parse(JSON.stringify(run))
  await verify(restored, async (session) => {
    const state = session.context as { conditions: unknown[] }
    assert.deepEqual(state.conditions[0], { ...condition, ...correction })
    await dispatchTool(session, { kind: 'tool', name: 'submit_assessment', args: { summary: '已复核' } })
    assert.ok(session.isDone())
  })
  assert.equal(restored.acceptance?.status, 'completed')
  assert.equal(restored.coverage?.[0].status, 'failed')
})

test('a rejected correction reopens the opinion even when the summary is also blank', async () => {
  const run = fixture()
  await verify(run, async (session) => {
    const call = await review(session)
    const rejected = await call('submit_assessment', {
      summary: ' ',
      results: [{ ...pass, proofIds: ['V1P999'] }],
    })
    assert.deepEqual(rejected.pending, ['C1'])
    const retry = await call('submit_assessment', { summary: '已复核' })
    assert.deepEqual(retry.pending, ['C1'])
    assert.equal(session.isDone(), false)
    await call('submit_assessment', {
      summary: '未核实',
      results: [{ id: 'C1', status: 'unverified', proofIds: [], reason: '格式未核实' }],
    })
  })
  assert.equal(run.coverage?.[0].status, 'unverified')
})

test('a missing question keeps the clarification pending until the reviewer supplies it', async () => {
  const run = fixture()
  await assert.rejects(
    verify(run, async (session) => {
      const call = await review(session)
      const clarify = await call('submit_assessment', {
        summary: '缺少规则',
        results: [{ id: 'C1', status: 'clarify', proofIds: [], reason: '缺少格式说明' }],
      })
      assert.match(clarify.error, /question/)
      assert.deepEqual(clarify.saved, ['C1'])
      assert.equal(session.isDone(), false)
      await call('submit_assessment', { summary: '缺少规则', question: '请确认是否有固定位数要求？' })
    }),
    NeedsClarification,
  )
  assert.equal(run.acceptance?.status, 'waiting')
  assert.equal(run.acceptance?.conditions[0].status, 'clarify')
  assert.equal(run.acceptance?.question, '请确认是否有固定位数要求？')
})

test('a supported defect can return early without inventing results for the remaining conditions', async () => {
  const run = fixture()
  await verify(run, async (session) => {
    const call = await review(session)
    await call('add_conditions', { conditions: [{ ...condition, description: '另查输出顺序' }] })
    const handBack = { summary: '需修订', returnForRevision: true }
    const invalid = await call('submit_assessment', handBack)
    assert.equal(invalid.canReturnForRevision, false)
    assert.equal(session.isDone(), false)
    const failed = { ...pass, status: 'failed', reason: '未规定前导零' }
    const partial = await call('submit_assessment', { summary: '需修订', results: [failed] })
    assert.equal(partial.canReturnForRevision, true)
    assert.deepEqual(partial.pending, ['C2'])
    assert.equal(session.isDone(), false)
    await call('submit_assessment', handBack)
    assert.equal(session.isDone(), true)
  })
  assert.deepEqual(run.acceptance?.deferred, ['C2'])
  assert.deepEqual(
    run.acceptance?.conditions.map((c) => c.status),
    ['failed', 'missing'],
  )
  assert.equal(run.coverage?.[0].status, 'failed')
})

test('a fixed installation cannot request a revision to skip remaining checks', async () => {
  const run = { ...fixture(), reuseSkill: true }
  await verify(run, async (session) => {
    const call = await review(session)
    const failed = { ...pass, status: 'failed', reason: '前导零处理有误' }
    const rejected = await call('submit_assessment', {
      results: [failed],
      summary: '需修订',
      returnForRevision: true,
    })
    assert.equal(rejected.canReturnForRevision, false)
    assert.equal(session.isDone(), false)
    await call('submit_assessment', { summary: '不通过' })
  })
  assert.equal(run.acceptance?.deferred, undefined)
  assert.equal(run.coverage?.[0].status, 'failed')
})
