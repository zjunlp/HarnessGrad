import { sealReviewAnswers } from './review-receipt-fixture.ts'
import { summarizeField } from '../src/field/session.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Run } from '../contract.ts'
import { verifyAcceptance } from '../src/acceptance.ts'
import { conditionTitle } from '../src/acceptance-contract.ts'
import { acceptanceCoverage, addConditions, workspace } from '../src/acceptance-evidence.ts'
import { requirementLink } from '../src/protocol.ts'
import type { SessionInput } from '../src/planner.ts'
import { dispatchTool } from '../src/session-tools.ts'

const goal = '明确规定编号格式。'
const condition = { requirement: goal, description: '保留前导零', scope: 'required', kind: 'artifact', artifactScope: 'implementation', method: '查组件正文' }
const pass = { id: 'C1', status: 'passed', proofIds: ['V1P1'], reason: '已规定格式' }
const abstain = { findings: [], limitations: [], disputes: [] }
const adopt = { selection: 'adopt', reason: '已核实所交付组件符合约定格式。' }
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
    policy: 'independent',
    deliveryReview: true,
    selectedAttempt: 1,
    skills: [{ name: 'format', markdown: '按要求输出编号', summary: goal }],
  }
}

function verify(run: Run, session: (s: SessionInput) => Promise<void>, baseline?: Run['skills'], environmentRoot?: string) {
  const model = { model: 'fixture', baseUrl: '', apiKey: 'offline-fixture-key' }
  const request = { model, signal: new AbortController().signal }
  return verifyAcceptance({ run, request, session, baseline, environmentRoot, log: () => {} }, runner)
}

function tools(session: SessionInput) {
  return async (name: string, args: Record<string, unknown>) => {
    session.onModelActivity?.('started')
    session.onModelActivity?.('completed')
    const result = await dispatchTool(session, { kind: 'tool', name, args })
    return JSON.parse(result.output)
  }
}

async function review(session: SessionInput) {
  const call = tools(session)
  await call('record_assessment', { conditions: [condition] })
  const result = await call('inspect_component', { component: 'format', conditionIds: ['C1'] })
  assert.ok(result.proof && !('operationId' in result.proof))
  const receipt = await call('acceptance_state', { proofId: result.proof.id })
  assert.ok(receipt.proof.detail && !('operationId' in receipt.proof))
  assert.deepEqual((await call('record_assessment', { results: [pass] })).saved, ['C1'])
  return call
}

test('an inspected empty baseline only excludes conditional changes, never the whole implementation or a mandatory deliverable', async () => {
  const run = fixture()
  delete run.selectedAttempt
  delete run.skills
  const requirements = ['新增工具不得写死示例。', '整体实现不得写死示例。', '必须交付核算程序。']
  run.goal = requirements.join('')
  const conditions = ['new', 'implementation', 'required'].map((artifactScope, i) => ({
    ...condition, requirement: requirements[i], description: requirements[i], artifactScope,
  }))
  const prepared = workspace(run)
  addConditions(run, prepared, conditions)
  await verify(run, async session => {
    const call = tools(session)
    const ids = ['C1', 'C2', 'C3']
    const submit = (id: string, status: string, proofIds: string[]) => call('record_assessment', {
      results: [{ id, status, proofIds, reason: '已核对锁定清单和规则适用范围。' }],
    })
    assert.match((await submit('C1', 'not_applicable', [])).error, /清单/)
    const list = await call('inspect_component', { conditionIds: ids })
    assert.deepEqual(list.components, [])
    assert.deepEqual(list.addedOrModified, [])
    assert.deepEqual((await call('acceptance_state', {})).proofs[0].notApplicableFor, ['C1'])
    const proof = [list.proof.id]
    assert.deepEqual((await submit('C1', 'not_applicable', proof)).saved, ['C1'])
    for (const id of ['C2', 'C3']) {
      assert.ok((await submit(id, 'not_applicable', proof)).error)
      assert.ok((await submit(id, 'passed', proof)).error)
    }
    assert.deepEqual((await submit('C2', 'unverified', proof)).saved, ['C2'])
    assert.deepEqual((await submit('C3', 'failed', proof)).saved, ['C3'])
    await call('submit_assessment', abstain)
  })
  assert.deepEqual(run.coverage?.map(c => c.status), ['not_applicable', 'unverified', 'failed'])
  assert.match(run.acceptance!.summary!, /不适用 1 项/)
  const replay = structuredClone(run)
  replay.acceptance!.proofs[0].artifact = undefined
  assert.equal(acceptanceCoverage(replay, replay.acceptance!)[0].status, 'unverified')
})

test('an unknown baseline cannot attest absence, and a locked existing installation can be inspected', async () => {
  for (const visible of [false, true]) {
    const run = fixture()
    const baseline = run.skills
    delete run.skills
    delete run.selectedAttempt
    run.baselineId = 'previous'
    await verify(run, async session => {
      const call = tools(session)
      const implementation = { ...condition, artifactScope: 'implementation' }
      const optional = { ...condition, description: '若有新增组件', artifactScope: 'new' }
      await call('record_assessment', { conditions: [implementation, optional] })
      const changed = await call('record_assessment', { conditions: [{ ...implementation, artifactScope: 'new' }] })
      assert.match(changed.error, /适用范围/)
      const list = await call('inspect_component', { conditionIds: ['C1', 'C2'] })
      assert.equal(list.inventoryKnown, visible)
      assert.deepEqual(list.addedOrModified, visible ? [] : null)
      const attempted = await call('record_assessment', { results: [
        { ...pass, proofIds: [list.proof.id] },
        { ...pass, id: 'C2', status: 'not_applicable', proofIds: [list.proof.id] },
      ] })
      assert.deepEqual(attempted.saved, visible ? ['C2'] : [])
      if (visible) {
        const file = await call('inspect_component', { component: 'format', conditionIds: ['C1'] })
        await call('submit_assessment', {
          results: [{ ...pass, proofIds: [file.proof.id] }],
          findings: [], limitations: [], disputes: [],
        })
      } else {
        await call('submit_assessment', { ...abstain, results: ['C1', 'C2'].map(id => ({
          id, status: 'unverified', proofIds: [list.proof.id], reason: '无法取得本次交付清单。',
        })) })
      }
    }, visible ? baseline : undefined)
    assert.deepEqual(run.acceptance?.conditions.map(c => c.status),
      visible ? ['passed', 'not_applicable'] : ['unverified', 'unverified'])
    assert.equal(run.coverage?.[0].status, visible ? 'passed' : 'unverified')
    assert.deepEqual(run.acceptance?.field?.report?.findings, [])
  }
})

test('the actual selection determines whether an implementation is in scope', async () => {
  const run = fixture()
  const prepared = workspace(run)
  addConditions(run, prepared, [{ ...condition, artifactScope: 'new' }])
  const baseline = run.skills!.map(skill => ({ ...skill, markdown: 'old implementation' }))
  await verify(run, async session => {
    const call = tools(session)
    const conditionIds = ['C1']
    const list = await call('inspect_component', { conditionIds })
    assert.deepEqual(list.addedOrModified, ['format'])
    for (const status of ['passed', 'not_applicable']) {
      const rejected = await call('record_assessment', { results: [{ ...pass, status, proofIds: [list.proof.id] }] })
      assert.deepEqual(rejected.pending, conditionIds)
    }
    const file = await call('inspect_component', { component: 'format', conditionIds })
    await call('submit_assessment', { ...abstain, results: [{ ...pass, proofIds: [file.proof.id] }] })
  }, baseline)
  assert.equal(run.coverage?.[0].status, 'passed')
})

test('finite behavior can stop at public observations without inventing a case or approving a version', async () => {
  const run = fixture()
  run.goal = '输入只会是甲或乙，分别输出 A 或 B。'
  run.comparisons = ['甲', '乙'].map((prompt) => ({
    kind: 'development',
    source: 'user',
    check: { label: prompt, prompt, purpose: '状态', expected: prompt === '甲' ? 'A' : 'B', match: 'exact' },
    candidate: { output: prompt === '甲' ? 'A' : 'B', skillRead: true, durationMs: 1 },
    original: { output: prompt, skillRead: null, durationMs: 1 },
    candidateVerdict: { status: 'pass', reason: '已核对' },
    originalVerdict: { status: 'fail', reason: '不一致' },
  }))
  await verify(run, async (session) => {
    const call = tools(session)
    const required = { requirement: run.goal, scope: 'required', kind: 'behavior', description: '两种状态', method: '逐字核对' }
    const diagnostic = { ...required, kind: 'artifact', scope: 'diagnostic', description: '偏好使用查表脚本' }
    const added = await call('record_assessment', { conditions: [required, diagnostic] })
    assert.equal(added.conditions.length, 1)
    const state = await call('acceptance_state', {})
    assert.match(state.notes[0], /偏好使用查表脚本/)
    assert.equal(state.proofs[0].priorContext, true)
    assert.deepEqual(state.proofs[0].usableFor, [])
    const item = { ...pass, proofIds: ['V1P1', 'V1P2'], reason: '甲、乙已全部试用，换措辞无法增加情形。' }
    const invalid = await call('record_assessment', { results: [item] })
    assert.deepEqual(invalid.pending, ['C1'])
    const record = await call('record_assessment', { results: [{ ...item, status: 'unverified', stopReason: '已穷尽输入' }] })
    assert.deepEqual(record.saved, ['C1'])
    assert.deepEqual(record.pending, [])
    await call('submit_assessment', abstain)
  })
  assert.equal(run.acceptance?.conditions[0].stopReason, '已穷尽输入')
  assert.equal(run.acceptance?.conditions[0].status, 'unverified')
  assert.deepEqual(run.coverage, [
    { ...requirementLink(run, 'goal', run.goal), requirement: run.goal, source: 'goal', checks: [1, 2], independent: [], status: 'unverified' },
  ])
  const summary = summarizeField(run, '', [])
  assert.deepEqual(run.acceptance?.field?.report?.findings, [])
  assert.doesNotMatch(JSON.stringify(summary), /偏好|甲|乙/)
})

test('an answer inspection links existing public and private answers to a later behavior condition', async t => {
  const run = fixture()
  run.goal = '输入甲、乙时分别只答 A、B。'
  run.comparisons = ['甲', '乙'].map((prompt, i) => ({
    kind: i ? 'validation' : 'development',
    source: 'user',
    check: { label: prompt, prompt, purpose: '编号', expected: i ? 'B' : 'A', match: 'exact' },
    // Even matching text in an earlier review cannot create a new proof link.
    review: { status: 'accept', reason: '已核对', covers: i ? [run.goal + '（无多余文字）'] : [] },
    candidate: { output: i ? 'B' : 'A', skillRead: true, durationMs: 1 },
    candidateVerdict: { status: 'pass', reason: '已核对' },
  }))
  await verify(run, async (session) => {
    const call = tools(session)
    const required = {
      requirement: run.goal,
      scope: 'required', kind: 'behavior',
      description: '无多余文字',
      method: '逐字核对',
    }
    await call('record_assessment', { conditions: [required] })
    const proofIds = []
    for (const comparison of [1, 2]) {
      const observed = await call('inspect_records', { comparison, conditionIds: ['C1'] })
      proofIds.push(observed.proof.id)
    }
    const item = { ...pass, proofIds, reason: '两个允许的输入均已核对。' }
    assert.deepEqual((await call('record_assessment', { results: [item] })).pending, ['C1'])
    const results = [{ ...item, status: 'unverified', stopReason: '已穷尽输入' }]
    assert.deepEqual((await call('record_assessment', { results })).saved, ['C1'])
    await call('submit_assessment', abstain)
  }, undefined, await sealReviewAnswers(t, run))
  const { conditions, proofs } = run.acceptance!
  assert.deepEqual(
    proofs.slice(0, 2).map((p) => p.conditionIds),
    [[], []],
  )
  assert.deepEqual(new Set(conditions[0].proofIds), new Set(proofs.map((p) => p.id)))
  assert.equal(conditions[0].stopReason, '已穷尽输入')
  assert.deepEqual(run.coverage, [
    { ...requirementLink(run, 'goal', run.goal), requirement: run.goal, source: 'goal', checks: [1, 2], independent: [], status: 'unverified' },
  ])
})

test('an inspection cannot transfer a failed grade to a condition discovered after grading', async t => {
  const run = fixture()
  run.goal = '保留前导零，末尾换行。答题时读取组件。'
  const item = (requirement: string, kind = 'behavior') => ({
    scope: 'required',
    requirement,
    kind,
    description: requirement,
    method: '核对实际答卷',
  })
  const space = workspace(run)
  const [zeros] = addConditions(run, space, [item('保留前导零')])
  run.comparisons = [
    {
      kind: 'validation',
      source: 'user',
      check: { label: '编号', prompt: 'private-input', purpose: '编号', expected: '001\n', match: 'exact',
        requirements: [conditionTitle(zeros)] },
      review: { status: 'accept', reason: '核对编号', covers: [conditionTitle(zeros)] },
      originalVerdict: { status: 'fail', reason: '不一致' },
      candidate: { output: '001', skillRead: true, durationMs: 1 },
      candidateVerdict: { status: 'fail', reason: '末尾不同' },
    },
  ]
  await verify(run, async (session) => {
    const call = tools(session)
    const missingProof = await call('record_assessment', {
      results: [{ ...pass, status: 'failed', proofIds: [] }],
    })
    assert.match(missingProof.error, /没有失败证据/)
    const unsure = { ...pass, status: 'unverified', reason: '整题失败，需定位。' }
    const first = await call('record_assessment', { results: [unsure] })
    assert.deepEqual(first.saved, ['C1'])
    assert.equal(space.conditions[0].status, 'unverified')
    await call('record_assessment', { conditions: [item('末尾换行'), item('答题时读取组件', 'execution')] })
    const read = await call('inspect_records', { comparison: 1, conditionIds: ['C1', 'C2', 'C3'] })
    assert.equal(read.output, '001')
    assert.equal(read.skillRead, true)
    const proofIds = [read.proof.id]
    assert.deepEqual((await call('acceptance_state', {})).proofs[1].usableFor, ['C3'])
    const record = await call('record_assessment', {
      results: [
        { ...unsure, proofIds, reason: '编号正确，缺少另一个独立通过结果。' },
        { id: 'C2', status: 'failed', proofIds, reason: 'private-observation' },
        { id: 'C3', status: 'passed', proofIds, reason: '已确认读取。' },
      ],
    })
    assert.deepEqual(record.saved, ['C1', 'C3'])
    assert.deepEqual(record.pending, ['C2'])
    await call('submit_assessment', { ...abstain, results: [{ ...unsure, id: 'C2', proofIds }] })
  }, undefined, await sealReviewAnswers(t, run))
  assert.deepEqual(space.proofs[0].conditionIds, ['C1'])
  assert.deepEqual(space.conditions[1].proofIds, [space.proofs[1].id, space.proofs[0].id])
  assert.deepEqual(
    run.coverage?.map((c) => [c.status, c.independent]),
    [
      // The exact whole-answer mismatch is not a check of the leading zeros.
      ['unverified', []],
      ['unverified', []],
      ['passed', []],
    ],
  )
})

test('diagnostics and unsupported interpretations cannot replace or extend user requirements', async () => {
  const run = fixture()
  await verify(run, async (session) => {
    const call = await review(session)
    const downgrade = await call('record_assessment', { conditions: [{ ...condition, scope: 'diagnostic' }] })
    assert.match(downgrade.error, /不能.*替换/)
    const advisory = await call('record_assessment', {
      conditions: [
        { ...condition, origin: 'agent', requirement: '。', description: '检查句末标点' },
        { ...condition, requirement: '必须使用脚本', description: '检查技术选型' },
      ],
    })
    assert.equal(advisory.error, undefined)
    assert.equal(run.acceptance?.conditions.length, 1)
    const pending = await call('submit_assessment', { proposal: adopt })
    assert.ok(pending.error)
    assert.equal(session.isDone(), false)
    await call('submit_assessment', abstain)
  })
  assert.equal(run.acceptance?.conditions.length, 1)
  assert.equal(run.acceptance?.conditions[0].status, 'passed')
  assert.deepEqual(run.acceptance?.field?.report?.findings, [])
  assert.equal(run.acceptance?.notes.length, 2)
  assert.ok(run.acceptance?.notes.every(note => note.includes('仅供诊断')))
  assert.ok(run.acceptance?.proofs[0].operationId)
})

test('the evaluator sees the earlier input without being primed by its interpretation or answer key', async () => {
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
      { index: 1, kind: 'validation', source: 'history', prompt: '已签 5000' },
    ])
    const call = await review(session)
    await call('submit_assessment', abstain)
  })
})

test('a correction survives restart and only condition outcomes determine the summary', async () => {
  const run = fixture()
  const correction = { ...pass, status: 'failed', reason: '未明确前导零规则' }
  await assert.rejects(
    verify(run, async (session) => {
      const call = await review(session)
      const result = await call('record_assessment', { results: [correction] })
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
    const { scope: _, ...stored } = condition
    const registeredAt = run.acceptance!.conditions[0].registeredAt
    assert.ok(registeredAt)
    assert.deepEqual(state.conditions[0], {
      registeredAt, ...stored, ...correction, source: 'goal', ...requirementLink(restored, 'goal', goal),
      passages: [{ source: 'goal', first: 1, last: 1 }],
    })
    await dispatchTool(session, { kind: 'tool', name: 'submit_assessment', args: { ...abstain, summary: '全部通过' } })
    assert.equal(session.isDone(), false)
    await tools(session)('submit_assessment', abstain)
    assert.ok(session.isDone())
  })
  assert.equal(restored.acceptance?.status, 'completed')
  assert.equal(restored.coverage?.[0].status, 'failed')
  assert.match(restored.acceptance!.summary!, /未通过 1 项/)
  assert.doesNotMatch(restored.acceptance!.summary!, /全部通过/)
})

test('a rejected correction remains unresolved when submitting without further opinions', async () => {
  const run = fixture()
  await verify(run, async (session) => {
    const call = await review(session)
    const rejected = await call('submit_assessment', { findings: [], limitations: [], disputes: [],
      results: [{ ...pass, proofIds: ['V1P999'] }],
    })
    assert.deepEqual(rejected.pending, ['C1'])
    await call('submit_assessment', abstain)
    assert.equal(session.isDone(), true)
  })
  assert.equal(run.coverage?.[0].status, 'missing')
})

test('a locked review publishes its current opinion, limitations and unresolved question without waiting', async () => {
  const run = fixture()
  const question = '是否另有固定位数要求？'
  await verify(run, async session => {
    const call = tools(session)
    await call('submit_assessment', {
      ...abstain, text: '已确认组件处理编号。', limitations: ['未检验超长编号。'], question,
    })
    assert.equal(session.isDone(), true)
  })
  assert.equal(run.acceptance?.status, 'completed')
  assert.equal(run.acceptance?.field?.report?.findings[0]?.text, '已确认组件处理编号。')
  assert.deepEqual(run.acceptance?.field?.report?.limitations, ['未检验超长编号。', '待核对问题：' + question])
})

test('a failed condition is saved while remaining checks stay pending across sessions', async () => {
  const run = fixture()
  await verify(run, async session => {
    const call = await review(session)
    await call('record_assessment', { conditions: [{ ...condition, description: '另查输出顺序' }] })
    const failed = { ...pass, status: 'failed', reason: '未规定前导零' }
    const partial = await call('record_assessment', { results: [failed] })
    assert.deepEqual(partial.saved, ['C1'])
    assert.deepEqual(partial.pending, ['C2'])
    assert.equal(session.isDone(), false)
  }).catch(error => assert.match(error.message, /尚未提交/))
  assert.equal(run.acceptance?.status, 'running')
  assert.equal(run.acceptance?.field?.report, undefined)
  await verify(run, async session => {
    const call = tools(session)
    assert.equal((await call('acceptance_state', {})).conditions[1].reason, undefined)
    const { proof } = await call('inspect_component', { component: 'format', conditionIds: ['C2'] })
    await call('submit_assessment', { ...abstain, results: [{ ...pass, id: 'C2', proofIds: [proof.id] }] })
    assert.ok(session.isDone())
  })
  assert.deepEqual(run.acceptance?.conditions.map(c => c.status), ['failed', 'passed'])
  assert.equal(run.coverage?.[0].status, 'failed')
})

test('a failed check on a fixed installation is recorded in coverage', async () => {
  const run = { ...fixture(), reuseSkill: true }
  await verify(run, async session => {
    const call = await review(session)
    const failed = { ...pass, status: 'failed', reason: '前导零处理有误' }
    await call('submit_assessment', { ...abstain, results: [failed] })
    assert.ok(session.isDone())
  })
  assert.equal(run.coverage?.[0].status, 'failed')
})
