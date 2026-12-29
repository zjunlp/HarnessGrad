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
import { exchangeDigest, exchangeTarget } from '../src/cooperation-text.ts'
import * as designer from '../src/designer.ts'
import { evaluateAnswers, prepareGrading } from '../src/evaluation/engine.ts'
import { publicRecomputeTool } from '../src/field/recompute.ts'
import { projectRunOpinions } from '../src/opinions.ts'
import { reviewCommission } from '../src/public-evidence.ts'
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

test('review scope follows the requested mode and live development obligations, not the order of probes', () => {
  const run = baseRun({
    trialId: 'example', trialMandatory: false,
    materialGroups: ['required', 'optional', 'withdrawn'].map(id => ({
      id, label: id, purpose: 'development',
      mandatory: id !== 'optional', allowOutboundSearch: false, allowDistribution: false,
      caseCount: 1, ...(id === 'withdrawn' && { revokedAt: 3 }),
    })),
    developmentCases: ['optional', 'withdrawn', 'required'].map(groupId => ({
      id: groupId + '-case', groupId, case: { prompt: groupId, expected: groupId + '-answer', exact: true },
    })),
  })
  for (const trialMode of ['grade', 'observe'] as const) {
    const scope = reviewCommission({ ...run, trialMode })
    assert.equal(scope.trialMode, trialMode)
    assert.equal(scope.trialMandatory, false)
    assert.deepEqual(scope.developmentMaterials?.map(m => [m.id, m.mandatory]), [
      ['optional-case', false], ['required-case', true],
    ])
    assert.doesNotMatch(JSON.stringify(scope), /withdrawn/)
  }
})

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

test('beforeSend propagates across checks, task-review, file-probes, and the evaluation engine', async (t) => {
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
      if (req.tool.name === 'submit_file_inputs') return { prompt: '处理新附件', inputs: { 'in.txt': '004' }, deliverables: ['out.txt'] }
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

  // 4. evaluation/engine.ts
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
        mandatory: false,
        allowOutboundSearch: false,
        allowDistribution: false,
        caseCount: 1,
      },
      {
        id: 'dialogue-group-2',
        label: '次轮讨论',
        purpose: 'development',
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
        check: { label: '我主张采用', purpose: '我主张采用本版', prompt: '0000', expected: '0000', match: 'exact' },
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
  run.selectionRationale = { revision: 1, candidate: 1, reason: '参考授权备注选用本版。', reasonGrants: [noteGrant] }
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
    makeExchange('ex-1', '建议保留我选择的版本', '这里如何处理全零编号？', 'UNIQUE_DIALOGUE_PROSE_EX1_DO_NOT_PRESTUFF', [], 10),
    makeExchange('ex-2', '次轮讨论', '次轮提问', 'UNIQUE_DIALOGUE_PROSE_EX2_REVOCABLE', [noteGrant], 12),
  )
  run.attempts = [{ reason: '核对当前版', skills: run.skills!, changes: [] }]
  const partial = {
    id: 'ex-3', candidate: 1, revision: 1, question: '核对执行', requestedAt: 14, grants: [],
    materialDigest: exchangeTarget(run, 1), responseGrants: [noteGrant], trialExecutions: ['trial-id'],
  }
  const stale = { ...partial, id: 'ex-4', materialDigest: exchangeTarget(run, 0) }
  const unanswered = { ...partial, id: 'ex-5', trialExecutions: [] }
  for (const item of [partial, stale, unanswered])
    run.collaboration!.exchanges.push({ ...item, exchangeDigest: exchangeDigest(run, item) })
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
        assert.doesNotMatch(serializedCtx, /建议保留我选择的版本/)
        assert.doesNotMatch(serializedCtx, /我主张采用/)
        assert.equal(ctx.recommendationRequest, run.recommendationRequest)
        assert.equal(ctx.trialMandatory, false)
        assert.equal(ctx.expected, run.expected)
        assert.equal(ctx.exact, true)
        assert.equal(ctx.developmentDialogue, undefined)
        assert.equal(ctx.developmentDialogueCount, 3)
        assert.deepEqual(ctx.developmentDialogueIndex[2],
          { id: 'ex-3', candidate: 1, executionCount: 1, replyMissing: true })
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
        assert.equal(index.count, 3)
        assert.equal((await call('read_development_dialogue', { id: 'ex-4' })).dispatched, false)
        const partial = await call('read_development_dialogue', { id: 'ex-3' })
        assert.equal(partial.replyMissing, true)
        assert.deepEqual(partial.trialExecutions, ['trial-id'])
        assert.doesNotMatch(JSON.stringify(index), /建议保留我选择的版本/)
        const ex1 = await call('read_development_dialogue', { id: 'ex-1' })
        assert.equal(ex1.focus, '建议保留我选择的版本')
        assert.equal(ex1.reply, 'UNIQUE_DIALOGUE_PROSE_EX1_DO_NOT_PRESTUFF')

        // Listing records does not entitle the reviewer to read them after revocation.
        kb.change(run, { id: note.id, version: note.version }, 'user')
        const selection = await call('read_development_dialogue', { id: index.selectionId })
        assert.match(selection.error, /不可访问/)
        assert.ok(!JSON.stringify(selection).includes(run.selectionRationale!.reason))
        const revoked = await call('read_development_dialogue', { id: 'ex-2' })
        assert.ok(revoked.error)
        assert.equal((await call('read_development_dialogue')).count, 1)
        assert.equal((await call('read_development_dialogue', { id: 'ex-3' })).dispatched, false)
        const revokedRef = await call('submit_assessment', {
          findings: [{ area: 'batch', text: '对照执行', originalRefs: [{ kind: 'source', id: 'ex-3' }] }],
          limitations: [],
        })
        assert.match(revokedRef.error, /研发对话/)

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
        assert.equal(st.comparisons.find((item: any) => item.index === 2).purpose, '我主张采用本版')
        assert.equal(st.proofs.find((item: any) => item.comparison === 2).summary, '我主张采用')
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
  // The stored assessment is the reviewer’s own wording. Its source was withdrawn during the review.
  assert.deepEqual(run.acceptance?.field?.report?.limitations, ['本次仅做部分核验，存在已知前导零反例。'])
  const current = projectRunOpinions(run, records)
  assert.equal(current.reviewUnavailable, true)
  assert.ok(!current.limitations.includes(run.acceptance!.field!.report!.limitations[0]))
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
    expected: 'SECRET_REVOKED_EXPECTED_TEXT',
    dailyRequest: 'SECRET_REVOKED_DAILY_REQUEST',
    interpretationHistory: [{ version: 1, revision: 1, at: 1, reason: 'SECRET_REVOKED_READING' }],
    interpretation: { version: 2, revision: 1, at: 2, reason: 'SECRET_REVOKED_CORRECTION' },
    selectionRationale: { revision: 1, candidate: 0, reason: 'SECRET_REVOKED_SELECTION' },
    materialGroups: [
      {
        id: 'development-inputs',
        label: '研发主输入',
        purpose: 'development',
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
        assert.doesNotMatch(serialized, /SECRET_REVOKED_EXPECTED_TEXT|trialMandatory/)
        assert.doesNotMatch(serialized, /SECRET_REVOKED_DAILY_REQUEST/)
        assert.doesNotMatch(serialized, /SECRET_REVOKED_READING|SECRET_REVOKED_CORRECTION|SECRET_REVOKED_SELECTION/)
        const call = async (name: string, args: Record<string, unknown> = {}) => {
          session.onModelActivity?.('started')
          session.onModelActivity?.('completed')
          const reply = await dispatchTool(session, { kind: 'tool', name, args })
          return JSON.parse(reply.output)
        }
        const index = await call('read_development_dialogue')
        assert.equal(index.interpretationsWithheld, true)
        for (const query of [{ interpretationVersion: 1 }, { interpretationVersion: 2 }, { id: index.selectionId }]) {
          const result = await call('read_development_dialogue', query)
          assert.match(result.error, /未获授权/)
          assert.doesNotMatch(JSON.stringify(result), /SECRET_REVOKED_/)
        }
        await call('submit_assessment', { findings: [], limitations: ['研发主输入已撤权。'], disputes: [] })
        assert.equal(session.isDone(), true)
      },
    },
    { execute: forbidden },
  )
})

test('a delegated correction keeps its draft and precise issue only for the authorized reviewer', async t => {
  const records = new Records(':memory:')
  t.after(() => records.close())
  const run = baseRun({
    materialGroups: [{
      id: 'examples', label: '先例', purpose: 'development', mandatory: false,
      allowOutboundSearch: false, allowDistribution: false, caseCount: 1,
    }],
    comparisons: [{
      kind: 'development', source: 'user', materialGroupId: 'examples',
      check: { label: '先例', purpose: '保留编号', prompt: '查找 0079', expected: '0079', match: 'exact' },
    }],
  })
  records.put(run)
  const issue = {
    dimension: 'answer', basis: '前导零不可省略', excerpt: '31', conflict: '编号应为 0031。',
    locations: { basis: { source: 'reference', first: 1, last: 1 }, excerpt: { source: 'expected', first: 1, last: 1 } },
  }
  const input = { prompt: '核对订单 0031' }
  let calls = 0
  const runner = trials(run, undefined, records, {
    actors: {}, designTool: designer.designTool, designChecks: forbidden, grade: forbidden, session: forbidden,
    async createTask(request) {
      if (calls++) {
        assert.deepEqual(request.resumeInput, input)
        assert.deepEqual(request.answerFocus, [{ dimension: 'answer', ...issue.locations }])
      }
      request.onInput?.(input)
      return { label: '复核', purpose: request.purpose, prompt: input.prompt, expected: '31', match: 'exact' }
    },
    async reviewTask() {
      return { status: 'revise', revise: 'answer', reason: '前导零处理错误', issues: [issue] }
    },
  }, { model, signal: t.signal }, () => {})
  await verifyAcceptance({
    run, records, request: { model, signal: t.signal }, environmentRoot: records.environmentRoot, log() {},
    async session(session) {
      const call = async (name: string, args: Record<string, unknown> = {}) => {
        session.onModelActivity?.('started')
        session.onModelActivity?.('completed')
        return JSON.parse((await dispatchTool(session, { kind: 'tool', name, args })).output)
      }
      for (let i = 0; i < 2; i++) {
        const failure = await call('run_probe', { reviewDraft: true, purpose: '独立核对' })
        assert.match(failure.error ?? '', /前导零处理错误/)
      }
      assert.equal(calls, 2)
      const state = await call('acceptance_state')
      const { draftId } = state.pending[0]
      assert.ok(draftId)
      assert.deepEqual(state.drafts, [{ draftId, rejections: [1, 2] }])
      const draft = await call('acceptance_state', { draftId, rejection: 1 })
      assert.deepEqual(draft.issues, [issue])
      assert.equal(draft.check.expected, '31')
      assert.equal(draft.scored, false)
      assert.equal(draft.reviewAttempt, undefined)
      assert.equal(run.comparisons!.length, 1)
      const revoked = structuredClone(run)
      revoked.materialGroups![0].revokedAt = Date.now()
      records.put(revoked)
      assert.ok((await call('acceptance_state', { draftId })).error)
      assert.doesNotMatch(JSON.stringify(await call('acceptance_state')), /0031|查找 0079/)
      await call('submit_assessment', { findings: [], limitations: ['先例已撤权。'] })
      assert.equal(session.isDone(), true)
    },
  }, { execute: forbidden, checkIndependent: runner.checkIndependent })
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
