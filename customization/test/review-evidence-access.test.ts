import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { Comparison, Run } from '../contract.ts'
import { componentDigest } from '../src/components.ts'
import { runWorkspace } from '../src/environments/index.ts'
import { digest, taskInput } from '../src/execution.ts'
import { verifyAcceptance } from '../src/acceptance.ts'
import { designChecks, grade } from '../src/checks.ts'
import { exchangeDigest } from '../src/cooperation-text.ts'
import * as designer from '../src/designer.ts'
import { evaluateAnswers, prepareGrading } from '../src/evaluation/engine.ts'
import { regradeSavedComparison } from '../src/evaluation/regrade.ts'
import { publicRecomputeTool } from '../src/field/recompute.ts'
import { createFileProbe, fileExamples, reviewFileProbe } from '../src/file-probes.ts'
import { currentKnowledgeGrants } from '../src/knowledge.ts'
import { knowledgeStore } from '../src/knowledge-store.ts'
import { Records } from '../src/records.ts'
import { dispatchTool } from '../src/session-tools.ts'
import { createTask, reviewTask } from '../src/task-review.ts'
import { createDirectComparison, trials } from '../src/trials.ts'

const model = { model: 'offline', apiKey: 'review-secret-key', baseUrl: 'https://offline.invalid' }
const forbidden = async () => assert.fail('unexpected model or chain call')

function baseRun(overrides: Partial<Run> = {}): Run {
  return {
    id: 'review-run',
    projectId: 'review-project',
    title: 'Slice 2 Unified Verification',
    goal: '保留前导零，并按要求输出编号与摘要。',
    reference: '内部参考规则：前导零不可省略。',
    trial: '处理编号 0042。',
    expected: '0042',
    exact: true,
    dailyRequest: '整理今日工单。',
    createdAt: 1,
    updatedAt: 1,
    mode: 'offline',
    stage: 'validating',
    policy: 'independent',
    deliveryReview: true,
    planner: 'offline',
    actor: 'offline',
    harnessVersion: 'fixture',
    activities: [],
    selectedAttempt: 1,
    skills: [{ name: 'keep-zeros', summary: 'keep leading zeros', markdown: '# Keep Zeros\nPreserve leading zeros.' }],
    comparisons: [],
    ...overrides,
  }
}

test('createDirectComparison and directProbe author text, file, scoring, and observeOnly trials without multi-model review chains', async (t) => {
  const records = new Records(':memory:')
  t.after(() => records.close())
  const run = baseRun()
  const runner = trials(
    run,
    undefined,
    records,
    {
      actors: {},
      designTool: designer.designTool,
      designChecks: forbidden,
      createTask: forbidden,
      reviewTask: forbidden,
      grade: forbidden,
      session: forbidden,
    },
    { model, signal: t.signal },
    () => {},
  )

  // Direct makeTrial when user supplied trial + expected executes with zero designChecks/reviewTask calls.
  const firstTrial = await runner.trial()
  assert.equal(firstTrial.check.prompt, run.trial)
  assert.equal(firstTrial.check.expected, '0042')
  assert.equal(firstTrial.check.match, 'exact')

  // Direct text probe with provenance, conditions, and doubts.
  const textRow = await runner.directProbe({
    prompt: '处理编号 0099。',
    expected: '0099',
    exact: true,
    label: '前导零检查',
    purpose: '验证双前导零保留',
    provenance: { source: 'goal', note: '直接依据用户要求编写' },
    conditions: ['输入为四位带前导零编号'],
    doubts: ['尚不确定三位前导零行为'],
    kind: 'validation',
    source: 'agent',
    prior: [firstTrial.check],
  })
  assert.equal(textRow.check.match, 'exact')
  assert.deepEqual(textRow.check.provenance, { source: 'goal', note: '直接依据用户要求编写' })
  assert.deepEqual(textRow.check.conditions, ['输入为四位带前导零编号'])
  assert.deepEqual(textRow.check.doubts, ['尚不确定三位前导零行为'])
  assert.equal(textRow.review?.status, 'accept')

  // Direct file + scoring probe.
  const fileRow = await createDirectComparison(run, {
    prompt: '汇总订单编号并输出 out.txt。',
    inputs: { 'orders.csv': 'id\n007\n' },
    outputs: { 'out.txt': '007\n' },
    purpose: '文件交付验证',
    kind: 'development',
    source: 'agent',
  })
  assert.deepEqual(fileRow.check.fileTask?.inputs, { 'orders.csv': 'id\n007\n' })
  assert.deepEqual(fileRow.check.fileTask?.outputs, { 'out.txt': '007\n' })

  // Direct observeOnly probe requires neither expected nor scoring.
  const obsRow = await runner.directProbe({
    prompt: '自由总结当前订单异常。',
    observeOnly: true,
    purpose: '先观察底座作答习惯',
    kind: 'development',
    source: 'agent',
  })
  assert.equal(obsRow.observeOnly, true)
  assert.equal(obsRow.check.expected, '')
  assert.equal(obsRow.review, undefined)

  // Validation still rejects unsafe paths and duplicate roster entries.
  await assert.rejects(
    createDirectComparison(run, {
      prompt: '非法路径',
      inputs: { '../escape.txt': 'bad' },
      expected: 'ok',
    }),
    /路径|文件|清单/,
  )
  await assert.rejects(
    runner.directProbe({
      prompt: '处理编号 0099。',
      expected: '0099',
      prior: [textRow.check],
      checkRoster: true,
    }),
    /相同输入/,
  )
})

test('beforeSend propagates across checks, task-review, file-probes, evaluation engine, and regrade', async (t) => {
  let calls = 0
  const beforeSend = () => {
    calls++
  }

  // 1. checks.designChecks & checks.grade
  await designChecks(
    { model, signal: t.signal, goal: '保留编号', developmentOnly: true, beforeSend },
    async (req) => {
      req.beforeSend?.()
      return {
        criteria: ['保留编号'],
        protocol: {
          scenario: 'given',
          basis: 'inferred',
          information: '保留编号',
          requirements: [{ source: 'goal', first: 1, last: 1, comparison: '保留编号' }],
        },
        development: { label: 't', purpose: 'p', prompt: '001', expected: '001', match: 'exact' },
      }
    },
  )
  assert.equal(calls, 1)

  await grade(
    {
      model,
      signal: t.signal,
      check: { label: 't', purpose: 'p', prompt: '001', expected: '保留前导零', match: 'rubric' },
      outputs: ['001'],
      beforeSend,
    },
    async (req) => {
      req.beforeSend?.()
      return { verdicts: [{ id: 1, status: 'pass', reason: 'ok', lines: [1] }] }
    },
  )
  assert.equal(calls, 2)

  // 2. task-review.createTask & reviewTask
  await createTask(
    { model, signal: t.signal, goal: '保留编号', purpose: '新编号', previous: ['001'], beforeSend },
    async (req) => {
      req.beforeSend?.()
      if (req.tool.name === 'submit_input') return { prompt: '002' }
      return { check: { label: 't', purpose: '新编号', expected: '002', match: 'exact' } }
    },
  )
  assert.equal(calls, 4)

  await reviewTask(
    {
      model,
      signal: t.signal,
      goal: '保留编号',
      previous: [],
      userProvided: false,
      check: { label: 't', purpose: 'p', prompt: '002', expected: '002', match: 'exact' },
      beforeSend,
    },
    async (req) => {
      req.beforeSend?.()
      return { issues: [] }
    },
  )
  assert.equal(calls, 5)

  // 3. file-probes.createFileProbe & reviewFileProbe
  const sampleFileCheck = {
    label: 'f',
    purpose: 'file',
    prompt: '处理附件',
    expected: '',
    match: 'exact' as const,
    fileTask: { inputs: { 'in.txt': '003' }, outputs: { 'out.txt': '003' } },
  }
  await createFileProbe(
    { model, signal: t.signal, goal: '保留编号', purpose: 'file', previous: fileExamples([sampleFileCheck]), beforeSend },
    async (req) => {
      req.beforeSend?.()
      if (req.tool.name === 'submit_file_inputs') return { prompt: '处理新附件', inputs: { 'in.txt': '004' } }
      return { expected: '', outputs: { 'out.txt': '004' } }
    },
  )
  assert.equal(calls, 7)

  await reviewFileProbe(
    { model, signal: t.signal, goal: '保留编号', previous: [], check: sampleFileCheck, beforeSend },
    async (req) => {
      req.beforeSend?.()
      return { issues: [] }
    },
  )
  assert.equal(calls, 8)

  // 4. evaluation/engine.ts & evaluation/regrade.ts
  const row: Comparison = {
    kind: 'development',
    source: 'user',
    check: {
      label: 'rubric',
      purpose: 'p',
      prompt: '005',
      expected: '保留前导零',
      match: 'rubric',
      scoring: { criteria: [{ id: 'c1', requirement: '保留前导零', kind: 'model', expected: '含 005' }] },
    },
    candidate: { output: '005', durationMs: 1, skillRead: true },
  }
  const gradingCtx = {
    model,
    signal: t.signal,
    beforeSend,
    grade: async (input: Parameters<typeof grade>[0]) => {
      input.beforeSend?.()
      return input.outputs.map(() => ({ status: 'pass' as const, reason: 'ok' }))
    },
  }
  await prepareGrading(row, gradingCtx)
  ;[row.candidateVerdict] = await evaluateAnswers(row, ['candidate'], gradingCtx)
  assert.equal(calls, 9)

  await regradeSavedComparison(
    row,
    {
      reason: 'recheck with beforeSend',
      scoring: { criteria: [{ id: 'c2', requirement: '保留前导零', kind: 'model', expected: '精确含 005' }] },
    },
    gradingCtx,
  )
  assert.equal(calls, 10)
})

test('reviewers can retrieve dialogue, counterexamples/disputes in scope, batch run_probe, and non-bouncing submit_assessment', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'review-session-'))
  const records = new Records(join(dir, 'runs.sqlite'))
  t.after(() => {
    records.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const run = baseRun({
    dailyRequest: '请按日常流程核对编号',
    materialGroups: [
      {
        id: 'development-inputs',
        label: '研发主输入',
        purpose: 'development',
        releaseTiming: 'immediate',
        mandatory: false,
        allowOutboundSearch: false,
        allowDistribution: false,
        caseCount: 1,
      },
      {
        id: 'dialogue-group-2',
        label: '次轮讨论',
        purpose: 'development',
        releaseTiming: 'immediate',
        mandatory: false,
        allowOutboundSearch: false,
        allowDistribution: false,
        caseCount: 1,
      },
    ],
    comparisons: [
      {
        kind: 'development',
        source: 'user',
        check: { label: '失败样例', purpose: '检查前导零', prompt: '0042', expected: '0042', match: 'exact' },
        candidate: { output: '42', durationMs: 5, skillRead: true },
        candidateVerdict: { status: 'fail', reason: '丢失前导零' },
      },
      {
        kind: 'development',
        source: 'agent',
        check: { label: '存疑样例', purpose: '检查边界', prompt: '0000', expected: '0000', match: 'exact' },
        candidate: { output: '0000', durationMs: 5, skillRead: true },
        candidateVerdict: { status: 'uncertain', reason: '边界语义仍有分歧' },
      },
    ],
    collaboration: {
      exchanges: [],
    },
  })
  records.put(run)
  const kb = knowledgeStore(records)
  const note = kb.change(
    run,
    {
      kind: 'experience',
      text: {
        title: '边界规则备注',
        body: '全零按普通数字保留。',
        basis: '用户说明',
        appliesTo: 'general',
      },
    },
    'user',
  )
  kb.control(run, note.id, note.version, 'review', true)
  const noteGrant = [...currentKnowledgeGrants(run, records)][0]
  assert.ok(noteGrant)
  const makeExchange = (
    id: string,
    focus: string,
    question: string,
    reply: string,
    grants: string[],
    requestedAt: number,
  ) => {
    const base = {
      id,
      candidate: 1,
      revision: 1,
      focus,
      question,
      reply,
      requestedAt,
      repliedAt: requestedAt + 1,
      grants,
    }
    return { ...base, exchangeDigest: exchangeDigest(run, base) }
  }
  run.collaboration!.exchanges.push(
    makeExchange('ex-1', '前导零边界讨论', '这里如何处理全零编号？', 'UNIQUE_DIALOGUE_PROSE_EX1_DO_NOT_PRESTUFF', [], 10),
    makeExchange('ex-2', '次轮讨论', '次轮提问', 'UNIQUE_DIALOGUE_PROSE_EX2_REVOCABLE', [noteGrant], 12),
  )
  records.put(run)

  const executedPrompts: string[] = []
  let reviewTaskCalls = 0
  const taskRunner = trials(
    run,
    undefined,
    records,
    {
      actors: {},
      designTool: designer.designTool,
      designChecks: forbidden,
      createTask: forbidden,
      reviewTask: async () => {
        reviewTaskCalls++
        return assert.fail('direct batch probes must not invoke reviewTask')
      },
      grade: forbidden,
      session: forbidden,
    },
    { model, signal: t.signal },
    () => {},
  )

  await verifyAcceptance(
    {
      run,
      records,
      request: { model, signal: t.signal },
      environmentRoot: dir,
      log: () => {},
      async session(session) {
        const names = new Set(session.tools.map((tool) => tool.name))

        assert.equal(names.size, session.tools.length)

        // Initial scope MUST NOT pre-stuff developmentDialogue prose, and MUST surface counterexamples & disputes.
        const ctx = session.context as Record<string, any>
        const serializedCtx = JSON.stringify(ctx)
        assert.doesNotMatch(serializedCtx, /UNIQUE_DIALOGUE_PROSE_EX1_DO_NOT_PRESTUFF/)
        assert.doesNotMatch(serializedCtx, /UNIQUE_DIALOGUE_PROSE_EX2_REVOCABLE/)
        assert.equal(ctx.developmentDialogue, undefined)
        assert.equal(ctx.developmentDialogueCount, 2)
        assert.equal(ctx.developmentDialogueIndex.length, 2)
        assert.ok(Array.isArray(ctx.knownCounterexamples) && ctx.knownCounterexamples.length >= 1)
        assert.equal(ctx.knownCounterexamples[0].comparison, 1)
        assert.ok(Array.isArray(ctx.unresolvedDisputes) && ctx.unresolvedDisputes.length >= 1)
        assert.equal(ctx.unresolvedDisputes[0].comparison, 2)

        const call = async (name: string, args: Record<string, unknown> = {}) => {
          session.onModelActivity?.('started')
          session.onModelActivity?.('completed')
          const reply = await dispatchTool(session, { kind: 'tool', name, args })
          return JSON.parse(reply.output)
        }

        // Lazy dialogue reader returns authorized exchange on demand.
        const index = await call('read_development_dialogue', {})
        assert.equal(index.count, 2)
        const ex1 = await call('read_development_dialogue', { id: 'ex-1' })
        assert.equal(ex1.reply, 'UNIQUE_DIALOGUE_PROSE_EX1_DO_NOT_PRESTUFF')

        // Live revocation of the knowledge grant immediately blocks reading ex-2.
        kb.change(run, { id: note.id, version: note.version }, 'user')
        const revoked = await call('read_development_dialogue', { id: 'ex-2' })
        assert.ok(revoked.error)

        // Batch run_probe executes multiple direct cases without invoking reviewTask.
        const batch = await call('run_probe', {
          cases: [
            { purpose: '批量单测一', prompt: '输入 0011', expected: '0011', exact: true },
            { purpose: '批量观察二', prompt: '开放描述 0022', observeOnly: true },
          ],
        })
        assert.equal(batch.batch, true)
        assert.equal(batch.count, 2)
        assert.equal(batch.results.length, 2)
        assert.deepEqual(executedPrompts, ['输入 0011', '开放描述 0022'])
        assert.equal(reviewTaskCalls, 0)

        // Refresh state after batch run_probe, then submit_assessment with a reuse recommendation
        // on the non-daily probe: commits directly with honest daily-request limitation (no hard throw).
        const st = await call('acceptance_state', {})
        const batchCite = st.evidence.list.find((e: any) => e.side === 'candidate' && e.status === 'pass')?.cite
        assert.ok(batchCite)
        await call('submit_assessment', {
          findings: [
            {
              area: 'reuse',
              action: 'use',
              text: '独立批量验证中保留了前导零。',
              evidence: [batchCite],
            },
          ],
          limitations: ['本次仅做部分核验，存在已知前导零反例。'],
          disputes: [],
        })
        assert.equal(session.isDone(), true)
      },
    },
    {
      directProbe: taskRunner.directProbe,
      grading: { model, signal: t.signal },
      async execute(row) {
        executedPrompts.push(row.check.prompt)
        const id = 'exec-batch-' + executedPrompts.length
        const version = digest(['candidate', row.check.prompt])
        const result = await runWorkspace(
          {
            root: dir,
            projectId: run.projectId ?? run.id,
            version,
            operationId: id,
            attemptId: id,
            prompt: row.check.prompt,
          },
          async () => ({
            output: row.observeOnly ? '观察输出' : row.check.expected,
            skillRead: true,
          }),
        )
        const submission = { ...result.answer, durationMs: 2 }
        row.candidate = submission
        row.executionIds = { candidate: id }
        row.candidateVerdict = row.observeOnly
          ? { status: 'uncertain', ungraded: true, reason: 'observeOnly' }
          : { status: 'pass', reason: 'exact match' }
        ;(run.executionHistory ??= []).push({
          id,
          at: Date.now(),
          task: row.check.label,
          scope: row.kind,
          input: taskInput(row.check),
          side: 'candidate',
          version,
          revision: 1,
          components: digest((run.skills ?? []).map(componentDigest)),
          answerDigest: digest(submission),
          status: 'completed',
          environment: digest('shared'),
          receipt: result.receipt,
        })
      },
    },
  )

  assert.equal(run.acceptance?.status, 'completed')
  // Daily request was uncommitted/untested on fresh inputs: recorded honestly in limitations instead of blocking.
  assert.ok(run.acceptance?.field?.report?.limitations.some((l) => l.includes('日常')))
})

test('isRootDevelopmentRevoked withholds reference, trial, protocol, and dailyRequest from delivery review scope', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'review-revoked-'))
  const records = new Records(join(dir, 'runs.sqlite'))
  t.after(() => {
    records.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const run = baseRun({
    reference: 'SECRET_REVOKED_REFERENCE_TEXT',
    trial: 'SECRET_REVOKED_TRIAL_TEXT',
    dailyRequest: 'SECRET_REVOKED_DAILY_REQUEST',
    materialGroups: [
      {
        id: 'development-inputs',
        label: '研发主输入',
        purpose: 'development',
        releaseTiming: 'immediate',
        mandatory: false,
        allowOutboundSearch: false,
        allowDistribution: false,
        caseCount: 1,
        revokedAt: 2,
      },
    ],
  })
  records.put(run)

  await verifyAcceptance(
    {
      run,
      records,
      request: { model, signal: t.signal },
      environmentRoot: dir,
      log: () => {},
      async session(session) {
        const serialized = JSON.stringify(session.context)
        assert.doesNotMatch(serialized, /SECRET_REVOKED_REFERENCE_TEXT/)
        assert.doesNotMatch(serialized, /SECRET_REVOKED_TRIAL_TEXT/)
        assert.doesNotMatch(serialized, /SECRET_REVOKED_DAILY_REQUEST/)
        const call = async (name: string, args: Record<string, unknown> = {}) => {
          session.onModelActivity?.('started')
          session.onModelActivity?.('completed')
          const reply = await dispatchTool(session, { kind: 'tool', name, args })
          return JSON.parse(reply.output)
        }
        await call('submit_assessment', { findings: [], limitations: ['研发主输入已撤权。'], disputes: [] })
        assert.equal(session.isDone(), true)
      },
    },
    { execute: forbidden },
  )
})

test('publicRecomputeTool validates citations, blocks revoked material groups and credentials, and exposes clean schema', async (t) => {
  const records = new Records(':memory:')
  t.after(() => records.close())
  const run = baseRun({
    materialGroups: [
      {
        id: 'revoked-group',
        label: '已撤权案例组',
        purpose: 'development',
        releaseTiming: 'immediate',
        mandatory: false,
        allowOutboundSearch: false,
        allowDistribution: false,
        caseCount: 1,
        revokedAt: 2,
      },
    ],
    comparisons: [
      {
        kind: 'development',
        source: 'user',
        materialGroupId: 'revoked-group',
        check: { label: 'c1', purpose: 'p', prompt: 'revoked', expected: '1', match: 'exact' },
        candidate: { output: '1', durationMs: 1, skillRead: true },
        executionIds: { candidate: 'exec-1' },
      },
      {
        kind: 'development',
        source: 'user',
        check: { label: 'c2', purpose: 'p', prompt: 'active', expected: '2', match: 'exact' },
        candidate: { output: '2', durationMs: 1, skillRead: true },
        executionIds: { candidate: 'exec-2' },
      },
    ],
  })
  records.put(run)

  const tool = publicRecomputeTool(run, records, t.signal, { apiKey: model.apiKey })
  assert.equal(tool.name, 'recompute_records')
  // Revoked comparison must be rejected before launching sandbox.
  const revokedRes = (await tool.execute({ cites: ['E1C'], code: 'print(1)' })) as { ok?: boolean; error?: string }
  assert.equal(revokedRes.ok, false)
  assert.match(revokedRes.error ?? '', /未找到|撤权|核对/)
  // Credential in code must be rejected.
  const secretRes = (await tool.execute({ cites: ['E2C'], code: `print("${model.apiKey}")` })) as { ok?: boolean; error?: string }
  assert.equal(secretRes.ok, false)
  assert.match(secretRes.error ?? '', /受保护|凭据|密钥|无效|请指定/)
  // Unknown cite must be rejected.
  const missingRes = (await tool.execute({ cites: ['E99C'], code: 'print(1)' })) as { ok?: boolean; error?: string }
  assert.equal(missingRes.ok, false)
  assert.match(missingRes.error ?? '', /未找到/)
})
