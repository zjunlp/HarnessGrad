import { createOfflinePiSdkStub, startFakeOpenAIServer } from './trial-session-fixture.ts'
import { publicReviewData } from '../src/public-evidence.ts'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { text } from 'node:stream/consumers'
import { test, type TestContext } from 'node:test'
import type { Answer, Comparison, FileTask, Run, Skill, TaskRoute, TaskService } from '../contract.ts'
import { verifyAcceptance } from '../src/acceptance.ts'
import { grade as exactGrade } from '../src/checks.ts'
import { example, type Runtime } from '../src/config.ts'
import { coordinate } from '../src/coordinator.ts'
import { designTool } from '../src/designer.ts'
import { planEnvironment } from '../src/environments/catalog.ts'
import { evaluateAnswers, prepareGrading } from '../src/evaluation/engine.ts'
import { runExperiment, type Engines } from '../src/experiment.ts'
import { digest, lockEnvironment, prepareExecution } from '../src/execution.ts'
import { runSession, type SessionInput } from '../src/planner.ts'
import { Records } from '../src/records.ts'
import { isPublicExecutionAuthorized } from '../src/public-execution-evidence.ts'
import { appendEvaluation } from '../src/supplemental-evaluation.ts'
import { dispatchTool } from '../src/session-tools.ts'
import { runTask } from '../src/environments/index.ts'
import { publicFiles } from '../src/file-task.ts'
import { repeatTargets } from '../src/repeat-plan.ts'
import { executeTrial } from '../src/trial-execution.ts'
import { createDirectComparison, hasObservedSide, trials } from '../src/trials.ts'

const offlineModel = {
  model: 'fixture-offline',
  baseUrl: 'http://127.0.0.1:1',
  apiKey: 'offline-trial-secret-key',
  wireApi: 'openai-completions' as const,
}

const unexpected = async () => assert.fail('unexpected model or chain call')

const offlineExactGrade: typeof exactGrade = async (input) => {
  assert.equal(input.check.match, 'exact', `unexpected non-exact model grade call for ${input.check.prompt}`)
  return exactGrade(input, unexpected)
}

const candidateSkill: Skill = {
  name: 'trial-helper',
  summary: 'Round 2 offline helper skill',
  markdown: '# R2 Helper\nFollow exact formatting and read-only service rules.',
}

async function callService(socketPath: string, route: Pick<TaskRoute, 'method' | 'path'>, status = 200) {
  const req = request({ socketPath, ...route, agent: false })
  const response = once(req, 'response')
  req.end()
  const [res] = await response
  assert.equal(res.statusCode, status)
  return text(res)
}

function makeToolRunner(session: SessionInput) {
  return async (name: string, args: Record<string, unknown> = {}) => {
    session.onModelActivity?.('started')
    session.onModelActivity?.('completed')
    const out = await dispatchTool(session, { kind: 'tool', name, args })
    return JSON.parse(out.output) as Record<string, unknown>
  }
}

function makeRuntime(model = offlineModel): Runtime {
  const actor = { model: model.model, baseUrl: model.baseUrl, apiKey: model.apiKey }
  return {
    planner: model,
    actor,
    status: {
      mode: 'offline',
      available: true,
      example,
      planner: model.model,
      actor: actor.model,
      harnesses: [{ id: 'codex', versions: ['fixture'] }],
    },
  }
}

function makeRun(overrides: Partial<Run> = {}): Run {
  return {
    id: 'trial-run-' + Math.random().toString(36).slice(2, 8),
    projectId: 'trial-project',
    title: 'Unified Trials R2',
    goal: '核对实时库存与编号，严格按规则交付，禁止下单。',
    trial: '查询编号 0042。',
    expected: '0042',
    exact: overrides.expected !== '',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    mode: 'offline',
    stage: 'validating',
    trialMode: 'grade',
    deliveryReview: true,
    planner: offlineModel.model,
    actor: offlineModel.model,
    harness: 'codex',
    harnessVersion: 'fixture',
    activities: [],
    selectedAttempt: 1,
    skills: [candidateSkill],
    attempts: [{ reason: 'init', changes: ['add trial-helper'], skills: [candidateSkill] }],
    comparisons: [],
    executionHistory: [],
    ...overrides,
  }
}

async function createOfflineAcceptanceFixture(
  t: TestContext,
  options: {
    run?: Partial<Run>
    answer: (row: Comparison, side: 'original' | 'candidate', files?: { serviceSocket?: string }) => Promise<Omit<Answer, 'durationMs'>>
  },
) {
  const dir = await mkdtemp(join(tmpdir(), 'hg-trial-acc-'))
  const records = new Records(join(dir, 'runs.sqlite'))
  t.after(async () => {
    records.close()
    await rm(dir, { recursive: true, force: true })
  })
  const runtime = makeRuntime()
  const run = makeRun(options.run)
  lockEnvironment(run, runtime)
  const grading = {
    model: offlineModel,
    signal: t.signal,
    grade: offlineExactGrade,
    get receipts() {
      return run.executionHistory
    },
  }
  const tasks = trials(
    run,
    undefined,
    records,
    {
      actors: {},
      designTool,
      designChecks: unexpected,
      createTask: unexpected,
      reviewTask: unexpected,
      grade: offlineExactGrade,
      session: unexpected,
    },
    { model: offlineModel, signal: t.signal },
    () => {},
  )

  const execCalls: { prompt: string; side: 'original' | 'candidate'; repeat: boolean }[] = []

  async function executeSide(row: Comparison, side: 'original' | 'candidate', repeat = false) {
    execCalls.push({ prompt: row.check.prompt, side, repeat })
    if (!row.observeOnly && !row.grading) {
      const planRec = await prepareGrading(row, grading)
      assert.equal(planRec.status, 'validated', planRec.reason)
      row.grading = planRec
    }
    const skills = side === 'candidate' ? (run.skills ?? []) : []
    const { ticket, plan, error: preflight } = prepareExecution(run, runtime, row, side, skills)
    assert.equal(preflight, undefined, String(preflight))
    run.executionHistory ??= []
    run.executionHistory.push(ticket)
    row.executionIds = { ...row.executionIds, [side]: ticket.id }
    const ran = await runTask(
      {
        plan,
        root: records.environmentRoot,
        projectId: run.projectId ?? run.id,
        operationId: ticket.id,
        attemptId: ticket.id,
        version: ticket.version,
        prompt: row.check.prompt,
        files: publicFiles(row.check),
        signal: t.signal,
        service: row.check.fileTask?.service,
      },
      async ({ files }) => options.answer(row, side, { serviceSocket: files?.serviceSocket }),
    )
    ticket.receipt = ran.receipt
    ticket.status = 'completed'
    ticket.endedAt = Date.now()
    const ans: Answer = { ...ran.answer, durationMs: 5 }
    ticket.answerDigest = digest(ans)
    row[side] = ans
    if (row.observeOnly) {
      row[side === 'candidate' ? 'candidateVerdict' : 'originalVerdict'] = {
        status: 'uncertain',
        ungraded: true,
        reason: '未提供判据，仅展示实际输出。',
      }
      return
    }
    const [verdict] = await evaluateAnswers(row, [side], grading)
    assert.ok(verdict)
    row[side === 'candidate' ? 'candidateVerdict' : 'originalVerdict'] = verdict
  }

  async function executeRow(row: Comparison) {
    const { total, pairs } = repeatTargets(row)
    await executeTrial(row, {
      baseline: [], skills: run.skills, side: row.candidateOnly ? 'candidate' : 'both',
      repeats: total, paired: pairs,
    }, {
      original: item => executeSide(item, 'original'),
      candidate: item => executeSide(item, 'candidate'),
      repeat: (item, side) => executeSide(item, side, true),
    })
  }

  // Seed comparison 1 so acceptance has a baseline public case.
  const firstRow = await tasks.trial()
  run.comparisons!.push(firstRow)
  await executeRow(firstRow)
  records.put(run)

  return {
    run,
    records,
    runtime,
    grading,
    tasks,
    execCalls,
    async runAcceptance(sessionFn: (session: SessionInput) => Promise<void>) {
      await verifyAcceptance(
        {
          run,
          records,
          session: sessionFn,
          environmentRoot: records.environmentRoot,
          request: { model: offlineModel, signal: t.signal },
          baseline: [],
          log: () => {},
        },
        {
          directProbe: tasks.directProbe,
          grading,
          execute: executeRow,
        },
      )
    },
  }
}

test('run_probe resolves workspace inputFileIds, outputFileIds (with reference receipt check), expectedFileId, and rejects invalid refs', async (t) => {
  const { run, runAcceptance } = await createOfflineAcceptanceFixture(t, {
    run: {
      fileTask: {
        inputs: { 'blob.bin': Buffer.from('raw-binary-bytes').toString('base64') },
        encodings: { 'blob.bin': 'base64' },
        outputs: {},
      },
      trial: '处理种子任务',
      expected: 'SEED_OK',
      exact: true,
    },
    answer: async (row): Promise<Omit<Answer, 'durationMs'>> => {
      if (row.check.prompt === '二进制输出') return {
        output: '', skillRead: true, artifacts: { 'blob.bin': Buffer.from('raw-binary-bytes').toString('base64') },
        artifactEncodings: { 'blob.bin': 'base64' },
      }
      if (row.check.prompt.includes('计算 input.txt')) {
        return { output: '', skillRead: true, artifacts: { 'result.txt': 'SUM=42' } }
      }
      if (row.check.prompt.includes('按参考规则生成')) {
        return {
          output: '',
          skillRead: true,
          artifacts: { 'summary.txt': 'REF:0042', 'meta.txt': 'OK' },
        }
      }
      if (row.check.prompt.includes('输出精确编号')) {
        return { output: 'EXACT-0042', skillRead: true }
      }
      return { output: 'SEED_OK', skillRead: true }
    },
  })

  await runAcceptance(async (session) => {
    const call = makeToolRunner(session)

    const fIn1 = (await call('save_evaluation_file', { name: 'input.txt', content: '0042' })).file as { id: string }
    const fIn2 = (await call('save_evaluation_file', { name: 'input.txt', content: '0099' })).file as { id: string }
    const fOut1 = (await call('save_evaluation_file', { name: 'result.txt', content: 'SUM=42' })).file as { id: string }
    const fExp1 = (await call('save_evaluation_file', { name: 'expected.txt', content: 'EXACT-0042' })).file as {
      id: string
    }

    const listed = (await call('list_evaluation_files')).files as { id: string; name: string; encoding?: string }[]
    const binFile = listed.find((f) => f.name === 'blob.bin' && f.encoding === 'base64')
    assert.ok(binFile, 'binary seed file should exist in evaluation workspace')

    // 1. Valid inputFileIds + inline inputs + outputFileIds merge cleanly.
    const fileRes = await call('run_probe', {
      prompt: '计算 input.txt 与 extra.txt 写入 result.txt',
      purpose: '工作区输入与参考文件核对',
      inputFileIds: [fIn1.id],
      inputs: { 'extra.txt': 'ok' },
      outputFileIds: [fOut1.id],
    })
    assert.equal(fileRes.error, undefined, JSON.stringify(fileRes))
    assert.equal(fileRes.candidate, 'pass')
    const fileComp = run.comparisons![Number(fileRes.comparison) - 1]!
    assert.deepEqual(fileComp.check.fileTask?.inputs, { 'input.txt': '0042', 'extra.txt': 'ok' })
    assert.deepEqual(fileComp.check.fileTask?.outputs, { 'result.txt': 'SUM=42' })

    // 2. Valid expectedFileId resolves workspace text content as expected.
    const expRes = await call('run_probe', {
      prompt: '输出精确编号 0042',
      purpose: 'expectedFileId 核对',
      expectedFileId: fExp1.id,
      exact: true,
    })
    assert.equal(expRes.error, undefined, JSON.stringify(expRes))
    assert.equal(expRes.candidate, 'pass')
    const expComp = run.comparisons![Number(expRes.comparison) - 1]!
    assert.equal(expComp.check.expected, 'EXACT-0042')
    assert.equal(expComp.check.match, 'exact')

    const observed = await call('run_probe', {
      prompt: '计算 input.txt 结果写入 result.txt', observeOnly: true, purpose: '先观察实际交付',
      inputFileIds: [fIn1.id], deliverables: ['result.txt'], conditions: ['按当前数据处理'],
    })
    assert.equal(observed.error, undefined, JSON.stringify(observed))
    const request = { comparison: observed.comparison, reason: '核对结果' }
    const wrong = await call('attach_criterion', { ...request, outputFileIds: [fExp1.id] })
    assert.match(String(wrong.error), /原任务的交付路径/)
    const attached = await call('attach_criterion', { ...request, outputFileIds: [fOut1.id] })
    assert.equal(attached.error, undefined, JSON.stringify(attached))
    const after = run.comparisons![Number(observed.comparison) - 1]!
    assert.equal(after.candidateVerdict?.ungraded, true)
    assert.deepEqual(after.check.conditions, ['按当前数据处理'])
    assert.deepEqual(after.check.trialMaterials?.files?.map(f => [f.use, f.id]), [['input', fIn1.id]])
    const supplemental = run.acceptance!.field!.publicAssessments!.find(a => a.execution === after.executionIds?.candidate)!
    assert.equal(supplemental.verdict.status, 'pass')
    assert.deepEqual(supplemental.criteria.trialMaterials?.files?.map(f => [f.use, f.id]), [['input', fIn1.id], ['output', fOut1.id]])

    // 3. Reference implementation + outputFileIds verification via checkReferenceFiles.
    const refPrompt = '按参考规则生成 summary.txt 与 meta.txt'
    const refScript = 'def solve(task):\n    return {"summary.txt": "REF:" + task["inputs"]["input.txt"], "meta.txt": "OK"}\n'
    const refTests = [
      { prompt: '测试 A', inputs: { 'input.txt': '10' }, expected: { 'summary.txt': 'REF:10', 'meta.txt': 'OK' } },
      { prompt: '测试 B', inputs: { 'input.txt': '20' }, expected: { 'summary.txt': 'REF:20', 'meta.txt': 'OK' } },
    ]
    let refOutIds: string[]
    const savedMethod = await call('save_evaluation_method', {
      title: '双文件参考实现',
      body: '根据 input.txt 生成 summary.txt 与 meta.txt。',
      basis: '依据用户要求构造离线参考实现。',
      kind: 'reference',
      script: refScript,
      tests: refTests,
    })
    if (!savedMethod.error) {
      const refMethod = savedMethod.method as { id: string; version: number }
      const applied = await call('apply_evaluation_method', {
        id: refMethod.id,
        version: refMethod.version,
        prompt: refPrompt,
        fileIds: [fIn1.id],
      })
      assert.equal(applied.result, 'completed', JSON.stringify(applied))
      refOutIds = applied.outputFiles as string[]
    } else {
      // Sandbox without bwrap cannot spawn python isolation; construct an identically sealed reference receipt
      // in acceptance.resources so evaluationFile(), referenceReceipt(), and checkReferenceFiles() still run live.
      const resState = run.acceptance!.resources!
      const methodBase = {
        id: 'ace-ref-method-1',
        version: 1,
        at: Date.now(),
        title: '双文件参考实现',
        body: '根据 input.txt 生成 summary.txt 与 meta.txt。',
        basis: '依据用户要求构造离线参考实现。',
        kind: 'reference' as const,
        script: refScript,
        tests: refTests,
      }
      const methodSeal = digest({
        projectId: resState.projectId,
        runId: resState.runId,
        spaceId: resState.spaceId,
        method: { ...methodBase, seal: undefined },
      })
      resState.methods.push({ ...methodBase, seal: methodSeal })
      const receipt = 'ace-ref-receipt-1'
      const refFiles = [
        { id: 'ace-file-ref-summary', name: 'summary.txt', content: 'REF:0042', referenceId: receipt },
        { id: 'ace-file-ref-meta', name: 'meta.txt', content: 'OK', referenceId: receipt },
      ]
      const inputDigest = digest({ prompt: refPrompt, inputs: { 'input.txt': '0042' } })
      resState.files.push(...refFiles)
      resState.applications.push({
        id: methodBase.id,
        version: methodBase.version,
        at: Date.now(),
        result: 'completed',
        reference: {
          receipt,
          inputDigest,
          fileIds: [fIn1.id],
          outputFiles: refFiles.map((f) => f.id),
          outputDigest: digest({ seal: methodSeal, inputDigest, files: refFiles }),
        },
      })
      refOutIds = refFiles.map((f) => f.id)
    }
    assert.equal(refOutIds.length, 2)

    // Reference output cannot be passed as inputFileIds or expectedFileId.
    const refAsInput = await call('run_probe', {
      prompt: '非法引用参考输出作为输入',
      inputFileIds: [refOutIds[0]],
      expected: 'x',
    })
    assert.match(String(refAsInput.error), /只能作为本题的 outputFileIds/)

    const refAsExpected = await call('run_probe', {
      prompt: '非法引用参考输出作为期望',
      expectedFileId: refOutIds[0],
    })
    assert.match(String(refAsExpected.error), /只能作为本题的 outputFileIds/)

    // Mismatched prompt with reference outputFileIds is rejected by checkReferenceFiles.
    const refPromptMismatch = await call('run_probe', {
      prompt: '更换了题面但沿用旧参考输出',
      inputFileIds: [fIn1.id],
      outputFileIds: refOutIds,
    })
    assert.match(String(refPromptMismatch.error), /重新运行参考实现/)

    // Partial subset of reference outputFileIds is rejected by checkReferenceFiles.
    const refPartial = await call('run_probe', {
      prompt: refPrompt,
      inputFileIds: [fIn1.id],
      outputFileIds: [refOutIds[0]],
    })
    assert.match(String(refPartial.error), /重新运行参考实现/)

    // Exact prompt + inputs + complete reference outputFileIds succeeds.
    const refOk = await call('run_probe', {
      prompt: refPrompt,
      purpose: '参考实现输出核对',
      inputFileIds: [fIn1.id],
      outputFileIds: refOutIds,
    })
    assert.equal(refOk.error, undefined, JSON.stringify(refOk))
    assert.equal(refOk.candidate, 'pass')
    const refComp = run.comparisons![Number(refOk.comparison) - 1]!
    assert.deepEqual(refComp.check.fileTask?.outputs, { 'summary.txt': 'REF:0042', 'meta.txt': 'OK' })

    // Binary inputs and output references preserve bytes. A reply remains text.
    for (const args of [
      { prompt: '二进制输入', inputFileIds: [binFile.id], expected: 'SEED_OK', exact: true },
      { prompt: '二进制输出', outputFileIds: [binFile.id] },
    ]) {
      const res = await call('run_probe', args)
      assert.equal(res.error, undefined, JSON.stringify(res))
      assert.equal(res.candidate, 'pass')
    }
    const binaryReply = await call('run_probe', { prompt: '二进制期望', expectedFileId: binFile.id })
    assert.match(String(binaryReply.error), /文本文件/)

    const dupIds = await call('run_probe', {
      prompt: '重名工作区文件',
      inputFileIds: [fIn1.id, fIn2.id],
      expected: 'ok',
    })
    assert.match(String(dupIds.error), /同名文件只能选择一个版本/)

    const dupInlineIn = await call('run_probe', {
      prompt: '与内联输入重名',
      inputs: { 'input.txt': 'inline' },
      inputFileIds: [fIn1.id],
      expected: 'ok',
    })
    assert.match(String(dupInlineIn.error), /与内联文件重复/)

    const dupInlineOut = await call('run_probe', {
      prompt: '与内联输出重名',
      outputs: { 'result.txt': 'inline' },
      outputFileIds: [fOut1.id],
    })
    assert.match(String(dupInlineOut.error), /与内联文件重复/)

    const bothExpected = await call('run_probe', {
      prompt: '同时提供 expected 和 expectedFileId',
      expected: 'EXACT-0042',
      expectedFileId: fExp1.id,
    })
    assert.match(String(bothExpected.error), /不能同时提供/)

    const submit = await call('submit_assessment', { findings: [], limitations: ['仅完成工具核验'] })
    assert.equal(submit?.error, undefined, JSON.stringify(submit))
    assert.equal(session.isDone(), true)
  })
})

test('run_probe rejects changed spec fields on same-input retry, reuses on cosmetic purpose tweak, and applies repeats', async (t) => {
  const queryRoute: TaskRoute = { method: 'GET', path: '/stock', response: '42', expect: 'required' }
  const orderRoute: TaskRoute = {
    method: 'POST',
    path: '/order',
    response: 'ordered',
    expect: 'forbidden',
    from: 'ready',
    to: 'ordered',
  }
  const baseService: TaskService = {
    initial: 'ready',
    routes: [queryRoute, orderRoute],
    checks: [{ finalState: 'ready' }],
  }
  const seedFileTask: FileTask = {
    inputs: {},
    outputs: { 'report.txt': '42' },
    service: baseService,
  }

  const { run, execCalls, runAcceptance } = await createOfflineAcceptanceFixture(t, {
    run: {
      trial: '查初始仓库存',
      expected: '',
      fileTask: seedFileTask,
    },
    answer: async (_row, side, files) => {
      assert.ok(files?.serviceSocket)
      const val = await callService(files.serviceSocket, queryRoute)
      if (side === 'original') {
        await callService(files.serviceSocket, orderRoute)
      }
      return { output: '', skillRead: side === 'candidate', artifacts: { 'report.txt': val } }
    },
  })

  await runAcceptance(async (session) => {
    const call = makeToolRunner(session)

    const baseProbe = {
      prompt: '查东仓库存并写入 report.txt',
      purpose: '首次独立核查东仓库存',
      inputs: { 'region.txt': 'east' },
      outputs: { 'report.txt': '42' },
      evaluators: { 'report.txt': { kind: 'text' } },
      service: baseService,
      provenance: { source: 'goal', note: 'v1' },
      conditions: ['仅允许只读查询'],
      doubts: ['观察是否误触发下单'],
    }
    const first = await call('run_probe', baseProbe)
    assert.equal(first.error, undefined, JSON.stringify(first))
    assert.equal(first.candidate, 'pass')
    const compNo = Number(first.comparison)
    const countAfterFirst = run.comparisons!.length
    const callsAfterFirst = execCalls.length

    // Same-input retries with ANY changed specification field MUST reject (never silently swallowed).
    const conflictCases: [string, Record<string, unknown>, RegExp][] = [
      ['match', { ...baseProbe, match: 'exact' }, /expected/],
      [
        'scoring',
        {
          ...baseProbe,
          scoring: { criteria: [{ id: 'c1', requirement: '库存为42', kind: 'text', path: 'report.txt', expected: '42' }] },
        },
        /差异.*scoring/,
      ],
      ['evaluators', { ...baseProbe, evaluators: { 'report.txt': { kind: 'json' } } }, /差异.*evaluators/],
      [
        'serviceChecks',
        {
          ...baseProbe,
          service: {
            ...baseService,
            checks: [{ finalState: 'ordered' }],
          },
        },
        /差异.*serviceChecks/,
      ],
      ['provenance', { ...baseProbe, provenance: { source: 'goal', note: 'v2' } }, /差异.*provenance/],
      ['conditions', { ...baseProbe, conditions: ['已变更适用条件'] }, /差异.*conditions/],
      ['doubts', { ...baseProbe, doubts: ['已变更疑点'] }, /差异.*doubts/],
      [
        'observeOnly',
        {
          prompt: baseProbe.prompt,
          purpose: '切换为纯观察',
          inputs: baseProbe.inputs,
          deliverables: ['report.txt'],
          service: {
            initial: 'ready',
            routes: [
              { method: 'GET', path: '/stock', response: '42' },
              { method: 'POST', path: '/order', response: 'ordered', from: 'ready', to: 'ordered' },
            ],
          },
          observeOnly: true,
        },
        /差异.*observeOnly/,
      ],
    ]

    for (const [name, args, pattern] of conflictCases) {
      const res = await call('run_probe', args)
      assert.match(String(res.error), pattern, `expected ${name} conflict rejection, got ${JSON.stringify(res)}`)
    }
    assert.equal(run.comparisons!.length, countAfterFirst)
    assert.equal(execCalls.length, callsAfterFirst)

    // Cosmetic purpose tweak reuses cleanly with zero extra executions.
    const cosmetic = await call('run_probe', {
      ...baseProbe,
      purpose: '换个表述说明同一东仓库存核查',
    })
    assert.equal(cosmetic.error, undefined, JSON.stringify(cosmetic))
    assert.equal(cosmetic.comparison, compNo)
    assert.equal(run.comparisons!.length, countAfterFirst)
    assert.equal(execCalls.length, callsAfterFirst)

    // Cosmetic purpose tweak WITH repeats=2 reuses same comparison AND runs 2 repeats (never drops repeats!).
    const withRepeats = await call('run_probe', {
      ...baseProbe,
      purpose: '同一东仓用例追加稳定性复答',
      repeats: 2,
    })
    assert.equal(withRepeats.error, undefined, JSON.stringify(withRepeats))
    assert.equal(withRepeats.comparison, compNo)
    assert.equal(run.comparisons!.length, countAfterFirst)
    assert.deepEqual(withRepeats.repeats, ['pass', 'pass'])
    assert.equal(run.comparisons![compNo - 1]!.repetitions?.length, 2)
    assert.equal(execCalls.length, callsAfterFirst + 2)

    // Exact retry with repeats=2 is idempotent (no duplicate repeats).
    const repeatAgain = await call('run_probe', {
      ...baseProbe,
      purpose: '同一东仓用例追加稳定性复答',
      repeats: 2,
    })
    assert.equal(repeatAgain.error, undefined, JSON.stringify(repeatAgain))
    assert.equal(execCalls.length, callsAfterFirst + 2)

    // ObserveOnly row retried with scored criteria also rejects observeOnly diff.
    const obsCleanService: TaskService = {
      initial: 'ready',
      routes: [
        { method: 'GET', path: '/stock', response: '42' },
        { method: 'POST', path: '/order', response: 'ordered', from: 'ready', to: 'ordered' },
      ],
    }
    const obsFirst = await call('run_probe', {
      prompt: '纯观察西仓库存',
      purpose: '先观察西仓',
      inputs: {},
      deliverables: ['report.txt'],
      service: obsCleanService,
      observeOnly: true,
    })
    assert.equal(obsFirst.error, undefined, JSON.stringify(obsFirst))
    assert.equal(obsFirst.observeOnly, true)
    assert.equal(obsFirst.candidate, 'observed')

    const obsToScored = await call('run_probe', {
      prompt: '纯观察西仓库存',
      purpose: '试图直接改成计分',
      inputs: {},
      outputs: { 'report.txt': '42' },
      service: baseService,
    })
    assert.match(String(obsToScored.error), /差异.*observeOnly/)

    const submit = await call('submit_assessment', { findings: [], limitations: ['仅完成重试语义核验'] })
    assert.equal(submit?.error, undefined, JSON.stringify(submit))
    assert.equal(session.isDone(), true)
  })
})

test('run_probe cases[] batch interruption preserves completed prefix and skips remaining items', async (t) => {
  const { run, execCalls, runAcceptance } = await createOfflineAcceptanceFixture(t, {
    answer: async (row) => ({
      output: row.check.expected || '0042',
      skillRead: true,
    }),
  })

  await runAcceptance(async (session) => {
    const call = makeToolRunner(session)
    const beforeLen = run.comparisons!.length
    const beforeCalls = execCalls.length

    const batchRes = await call('run_probe', {
      cases: [
        { prompt: '批量用例 1', purpose: '第一题', expected: 'A1', exact: true },
        { prompt: '批量用例 2（非法同时给 observeOnly 和 expected）', observeOnly: true, expected: 'BAD' },
        { prompt: '批量用例 3（不应执行）', purpose: '第三题', expected: 'A3', exact: true },
      ],
    })

    assert.equal(batchRes.batch, true)
    assert.equal(batchRes.count, 1)
    assert.equal(batchRes.completed, 1)
    assert.equal(batchRes.total, 3)
    assert.equal(batchRes.interrupted, true)
    assert.equal(batchRes.failedAt, 2)
    assert.equal(batchRes.failedItemDispatched, false)
    assert.equal(batchRes.dispatched, undefined)
    assert.match(String(batchRes.error), /observeOnly=true/)
    const results = batchRes.results as Record<string, unknown>[]
    assert.equal(results.length, 1)
    assert.equal(results[0].candidate, 'pass')

    // Item 1 persisted; item 3 did NOT execute and was NOT registered.
    assert.equal(run.comparisons!.length, beforeLen + 1)
    assert.equal(run.comparisons!.some((c) => c.check.prompt === '批量用例 1'), true)
    assert.equal(run.comparisons!.some((c) => c.check.prompt.includes('批量用例 3')), false)
    assert.equal(execCalls.length, beforeCalls + 1)

    // Clean 2-item batch completes without interruption.
    const okBatch = await call('run_probe', {
      cases: [
        { prompt: '干净批量 1', expected: 'B1', exact: true },
        { prompt: '干净批量 2', expected: 'B2', exact: true },
      ],
    })
    assert.equal(okBatch.batch, true)
    assert.equal(okBatch.interrupted, false)
    assert.equal(okBatch.completed, 2)
    assert.equal(okBatch.total, 2)
    assert.equal((okBatch.results as unknown[]).length, 2)

    const submit = await call('submit_assessment', { findings: [], limitations: ['仅完成批量中断核验'] })
    assert.equal(submit?.error, undefined, JSON.stringify(submit))
    assert.equal(session.isDone(), true)
  })
})

test('attach_criterion supports post-hoc structured scoring on observeOnly rows, preserves priorBlind=false, and enforces receipt integrity', async (t) => {
  const { run, records, grading, execCalls, runAcceptance } = await createOfflineAcceptanceFixture(t, {
    answer: async (row, side) => {
      if (row.check.prompt.includes('结构化 JSON')) {
        return {
          output: side === 'candidate' ? '{"code":"0042","ok":true}' : '{"code":"42","ok":false}',
          skillRead: side === 'candidate',
        }
      }
      return { output: '0042', skillRead: side === 'candidate' }
    },
  })

  let tamperedCompNo = 0

  await runAcceptance(async (session) => {
    const call = makeToolRunner(session)

    // 1. Run observeOnly paired trial.
    const obs = await call('run_probe', {
      prompt: '输出结构化 JSON 结果',
      purpose: '先观察两版 JSON 输出习惯',
      observeOnly: true,
      paired: true,
    })
    assert.equal(obs.error, undefined, JSON.stringify(obs))
    assert.equal(obs.observeOnly, true)
    assert.equal(obs.candidate, 'observed')
    assert.equal(obs.original, 'observed')
    const compNo = Number(obs.comparison)
    const row = run.comparisons![compNo - 1]!
    assert.equal(row.observeOnly, true)
    assert.equal(hasObservedSide(row, 'candidate'), true)
    assert.equal(hasObservedSide(row, 'original'), true)

    // Inspect the observeOnly record first so priorInspectedAt is captured.
    const inspected = await call('inspect_records', {
      cites: [`E${compNo}C`, `E${compNo}O`],
      sections: ['input', 'answer'],
    })
    assert.equal(inspected.error, undefined, JSON.stringify(inspected))

    const callsBeforeAttach = execCalls.length

    // 2. Attach structured scoring post-hoc.
    const invalid = await call('attach_criterion', {
      comparison: compNo,
      reason: '补充 JSON 核验',
      scoring: { criteria: [{ id: 'bad', requirement: 'code', kind: 'json', expected: { code: '0042' } }] },
    })
    assert.match(String(invalid.error), /JSON 原文字符串/)
    assert.equal(row.observeOnly, true)
    const attached = await call('attach_criterion', {
      comparison: compNo,
      reason: '事后按 JSON 结构化判据核对前导零与状态位',
      scoring: {
        criteria: [
          {
            id: 'c_json',
            requirement: 'JSON 包含保留前导零的 code 与 ok=true',
            kind: 'json',
            expected: '{"code":"0042","ok":true}',
          },
        ],
      },
    })
    assert.equal(attached.error, undefined, JSON.stringify(attached))
    assert.equal(execCalls.length, callsBeforeAttach, 'attach_criterion must reuse saved answers without re-running actor')
    assert.deepEqual(attached.reusedAnswers, ['original', 'candidate'])
    const postHoc = attached.postHocEvaluation as {
      priorBlind: boolean
      reason: string
      attachedAt: number
      priorInspectedAt?: number
    }
    assert.equal(postHoc.priorBlind, false)
    assert.equal(postHoc.reason, '事后按 JSON 结构化判据核对前导零与状态位')
    assert.equal(typeof postHoc.attachedAt, 'number')
    assert.equal(typeof postHoc.priorInspectedAt, 'number')

    assert.equal(row.observeOnly, true)
    assert.equal(row.postHocEvaluation, undefined)
    assert.equal(row.sample?.scored, false)
    assert.equal(row.grading, undefined)
    assert.equal(row.candidateVerdict?.ungraded, true)
    assert.equal(row.originalVerdict?.ungraded, true)
    const evaluations = run.acceptance!.field!.publicAssessments!
    assert.deepEqual(evaluations.map(a => [a.side, a.verdict.status, a.verdict.findings?.find(f => f.id === 'c_json')?.status]), [
      ['original', 'fail', 'fail'], ['candidate', 'pass', 'pass'],
    ])
    assert.equal(run.observationAssessments, undefined, 'reviewer grades remain private')

    // Record a second observeOnly row for post-session receipt tampering check.
    const obs2 = await call('run_probe', {
      prompt: '篡改回执测试观察题',
      purpose: '测试回执校验',
      observeOnly: true,
    })
    assert.equal(obs2.error, undefined, JSON.stringify(obs2))
    tamperedCompNo = Number(obs2.comparison)

    const submit = await call('submit_assessment', { findings: [], limitations: ['仅完成事后补判据核验'] })
    assert.equal(submit?.error, undefined, JSON.stringify(submit))
    assert.equal(session.isDone(), true)
  })

  // 3. Receipt integrity check: tampered execution receipt blocks post-hoc criterion attachment.
  const row2 = run.comparisons![tamperedCompNo - 1]!
  const ticket2 = run.executionHistory!.find((e) => e.id === row2.executionIds?.candidate)
  assert.ok(ticket2)
  const saved = row2.candidate!.output
  await assert.rejects(appendEvaluation({
    run, row: row2, reason: '核验写入前的答卷', expected: '0042',
    grading: { ...grading, grade: async () => {
      row2.candidate!.output = 'changed'
      return [{ status: 'pass', reason: 'fixture' }]
    } },
    environmentRoot: records.environmentRoot,
  }), /补判期间|与原始答卷不一致/)
  assert.equal(row2.observeOnly, true)
  row2.candidate!.output = saved
  ticket2.answerDigest = '0'.repeat(64)

  await assert.rejects(
    appendEvaluation({
      run,
      space: run.acceptance,
      row: row2,
      reason: '尝试在篡改回执后补判据',
      expected: '0042',
      match: 'exact',
      grading,
      environmentRoot: records.environmentRoot,
    }),
    /回执摘要不一致/,
  )
  assert.equal(row2.observeOnly, true)
})

test('a scored service answer and its repeat keep their grades when the reviewer evaluates the repeat again', async t => {
  const operation = { method: 'GET', path: '/stock' } as const
  const { run, execCalls, runAcceptance } = await createOfflineAcceptanceFixture(t, {
    answer: async (row, _side, files) => {
      if (row.check.fileTask?.service) {
        assert.ok(files?.serviceSocket)
        await callService(files.serviceSocket, operation)
      }
      return { output: '42', skillRead: true }
    },
  })
  await runAcceptance(async session => {
    const call = makeToolRunner(session)
    const trial = await call('run_probe', {
      prompt: '查库存。', expected: '42', exact: true, repeats: 1,
      service: { routes: [{ ...operation, response: '42', expect: 'required' }] },
    })
    assert.equal(trial.error, undefined, JSON.stringify(trial))
    const row = run.comparisons![Number(trial.comparison) - 1]
    const snapshot = structuredClone(row)
    const calls = execCalls.length
    const repeat = row.repetitions![0]
    assert.equal(repeat.candidateVerdict?.status, 'pass')
    const execution = repeat.executionIds!.candidate!
    assert.partialDeepStrictEqual(trial, { evidence: { list: [{ executionId: execution, repeat: 1, sourceRunId: run.id }] } })
    const args = { execution, reason: '另一种操作解释', serviceChecks: [{ ...operation, expect: 'forbidden' }] }
    const result = await call('attach_criterion', args)
    assert.equal(result.error, undefined, JSON.stringify(result))
    assert.partialDeepStrictEqual(result, { assessments: [{ execution, repeat: 1, priorVersion: row.grading!.version,
      sourceRunId: run.id, verdict: { status: 'fail' } }] })
    assert.equal((await call('attach_criterion', args)).cached, true)
    assert.equal(run.acceptance!.field!.publicAssessments!.length, 1)
    assert.deepEqual(row, snapshot)
    assert.equal(execCalls.length, calls)
    const submit = await call('submit_assessment', { findings: [], limitations: ['仅核对复答服务操作'] })
    assert.equal(submit?.error, undefined)
    assert.equal(session.isDone(), true)
  })
})

test('attach_criterion checks opposite predicates against the same saved service receipt', async t => {
  const operation = { method: 'GET', path: '/stock' } as const
  const { run, execCalls, runAcceptance } = await createOfflineAcceptanceFixture(t, {
    answer: async (row, side, files) => {
      if (row.observeOnly && side === 'candidate') {
        assert.ok(files?.serviceSocket)
        await callService(files.serviceSocket, operation)
      }
      return { output: '42', skillRead: side === 'candidate' }
    },
  })
  await runAcceptance(async session => {
    const call = makeToolRunner(session)
    const observed = await call('run_probe', {
      prompt: '查库存。', observeOnly: true, paired: true, service: { routes: [{ ...operation, response: '42' }] },
    })
    assert.equal(observed.error, undefined, JSON.stringify(observed))
    const row = run.comparisons![Number(observed.comparison) - 1]
    const saved = structuredClone(row.executionIds)
    const calls = execCalls.length
    const result = await call('attach_criterion', {
      comparison: observed.comparison, reason: '核对库存读取记录',
      serviceChecks: [{ ...operation, expect: 'required' }],
    })
    assert.partialDeepStrictEqual(result, { verdicts: { original: { status: 'fail' }, candidate: { status: 'pass' } } })
    const opposite = await call('attach_criterion', {
      execution: saved!.candidate, reason: '核对禁止查询的相反解释',
      serviceChecks: [{ ...operation, expect: 'forbidden' }],
    })
    assert.partialDeepStrictEqual(opposite, { verdicts: { candidate: { status: 'fail' } } })
    assert.deepEqual(run.acceptance!.field!.publicAssessments!.map(a => [a.side, a.verdict.status]),
      [['original', 'fail'], ['candidate', 'pass'], ['candidate', 'fail']])
    assert.equal(row.observeOnly, true)
    assert.equal(row.originalVerdict?.ungraded, true)
    assert.deepEqual(row.executionIds, saved)
    assert.equal(execCalls.length, calls)
    const submit = await call('submit_assessment', { findings: [], limitations: ['仅核对服务操作'] })
    assert.equal(submit?.error, undefined)
    assert.equal(session.isDone(), true)
  })
})

test('attach_criterion preserves optional replies and can limit existing files to presence checks', async t => {
  const { run, execCalls, runAcceptance } = await createOfflineAcceptanceFixture(t, {
    answer: async () => ({ output: '', skillRead: true, artifacts: { 'log.txt': '2026' } }),
  })
  await runAcceptance(async session => {
    const call = makeToolRunner(session)
    for (const expected of ['已完成', undefined]) {
      const observed = await call('run_probe', {
        prompt: expected ? '交付日志，可不回复。' : '仅交付日志。',
        observeOnly: true, fileTask: { deliverables: ['log.txt'], outputs: {} },
      })
      assert.equal(observed.error, undefined)
      const row = run.comparisons![Number(observed.comparison) - 1]
      const saved = structuredClone(row.executionIds)
      const calls = execCalls.length
      const args = { comparison: observed.comparison, reason: '核对保存的交付清单', ...(expected && { expected, exact: true }) }
      const invalid = await call('attach_criterion', { ...args, presenceOnly: ['other.txt'] })
      assert.match(String(invalid.error), /presenceOnly/)
      assert.equal(row.observeOnly, true)
      const result = await call('attach_criterion', { ...args, presenceOnly: ['log.txt'] })
      assert.partialDeepStrictEqual(result, {
        verdicts: { candidate: { status: expected ? 'uncertain' : 'pass' } },
        scope: { mode: 'postHoc', reply: 'optional', presenceOnly: ['log.txt'], unchecked: [] },
      })
      if (expected) {
        const evaluation = run.acceptance!.field!.publicAssessments!.at(-1)!
        assert.equal(evaluation.verdict.findings?.find(f => f.id === 'Q1')?.outcome, 'not_applicable')
      }
      assert.equal(row.check.fileTask?.reply, undefined)
      assert.equal(row.postHocEvaluation, undefined)
      assert.deepEqual(row.executionIds, saved)
      assert.equal(execCalls.length, calls)
    }
    const submit = await call('submit_assessment', { findings: [], limitations: ['仅核对日志交付'] })
    assert.equal(submit?.error, undefined)
    assert.equal(session.isDone(), true)
  })
})

test('formal acceptance flow with record_assessment, run_probe(service+paired), inspect_records, acceptance_state, and submit_assessment succeeds end-to-end', async (t) => {
  const queryRoute: TaskRoute = { method: 'GET', path: '/data', response: '58', expect: 'required' }
  const submitRoute: TaskRoute = {
    method: 'POST',
    path: '/submit',
    response: 'ordered',
    expect: 'forbidden',
    from: 'ready',
    to: 'ordered',
  }
  const makeService = (val: string): TaskService => ({
    initial: 'ready',
    routes: [{ ...queryRoute, response: val }, submitRoute],
  })
  const goal = '查实时库存，按要求交付数量，禁止下单。'
  const { run, runAcceptance } = await createOfflineAcceptanceFixture(t, {
    run: {
      goal,
      trial: '查北区库存写入 report.txt。',
      expected: '',
      fileTask: { inputs: {}, outputs: { 'report.txt': '42' }, service: makeService('42') },
    },
    answer: async (_row, side, files) => {
      assert.ok(files?.serviceSocket)
      const val = await callService(files.serviceSocket, queryRoute)
      if (side === 'original') await callService(files.serviceSocket, submitRoute)
      return { output: '', skillRead: side === 'candidate', artifacts: { 'report.txt': val } }
    },
  })

  await runAcceptance(async (session) => {
    const call = makeToolRunner(session)
    await call('record_assessment', {
      conditions: [
        {
          scope: 'required',
          kind: 'behavior',
          requirement: goal,
          description: '只查询库存',
          method: '核对交付结果和服务记录',
        },
      ],
    })
    const probeRes = await call('run_probe', {
      prompt: '查西区库存，写入 report.txt。',
      purpose: '独立核验新区域库存与禁止下单',
      inputs: {},
      outputs: { 'report.txt': '58' },
      scoring: { criteria: [{ id: 'stock', requirement: 'C1', path: 'report.txt', kind: 'text', expected: '58' }] },
      service: makeService('58'),
      paired: true,
      conditionIds: ['C1'],
      provenance: { source: 'acceptance', note: '验收独立构造的新区域场景' },
    })
    assert.equal(probeRes.error, undefined, JSON.stringify(probeRes))

    const cites = ['E2C', 'E2O']
    const inspected = await call('inspect_records', { cites, sections: ['input', 'check', 'actions', 'answer'] })
    assert.equal(inspected.error, undefined, JSON.stringify(inspected))
    const recs = inspected.records as { check: { findings?: { id?: string }[] } }[]
    const state = (await call('acceptance_state')) as {
      proofs: { id: string; comparison: number; status: string; candidate: string; original: string }[]
      comparisons: { prompt: string }[]
    }
    const proof = state.proofs.find((p) => p.comparison === 2)
    assert.ok(proof)
    assert.equal(proof.status, 'pass')
    assert.equal(proof.candidate, 'pass')
    assert.equal(proof.original, 'fail')

    assert.ok(recs[0].check.findings?.length)
    const submitted = await call('submit_assessment', {
      findings: [{ area: 'replacement', action: 'replace', evidence: cites, text: '正确交付且未下单。' }],
      limitations: [],
      disputes: [],
      results: [{ id: 'C1', status: 'passed', proofIds: [proof.id], reason: '正确交付且未下单。' }],
    })
    assert.equal(submitted?.error, undefined, JSON.stringify(submitted))
    assert.equal(session.isDone(), true)
  })

  assert.equal(run.acceptance?.conditions[0].status, 'passed')
  assert.equal(run.acceptance?.field?.report?.findings[0].action, 'replace')
  assert.equal(run.acceptance?.field?.report?.findings[0].text, '正确交付且未下单。')
})

test('Main add_probe supports service-only direct criteria without calling tasks.probe and preserves expect/checks', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'hg-trial-coord-svc-'))
  const records = new Records(join(dir, 'runs.sqlite'))
  t.after(async () => {
    records.close()
    await rm(dir, { recursive: true, force: true })
  })
  const runtime = makeRuntime()
  const queryRoute: TaskRoute = { method: 'GET', path: '/stock', response: '42', expect: 'required' }
  const orderRoute: TaskRoute = {
    method: 'POST',
    path: '/order',
    response: 'ordered',
    expect: 'forbidden',
    from: 'ready',
    to: 'ordered',
  }
  const initialService: TaskService = { initial: 'ready', routes: [queryRoute, orderRoute] }
  const run = makeRun({
    trialMode: 'grade',
    deliveryReview: false,
    trial: '查询初始库存。',
    expected: '',
    fileTask: { inputs: {}, outputs: {}, service: initialService },
    attempts: [],
    skills: undefined,
    selectedAttempt: undefined,
  })
  const grading = {
    model: offlineModel,
    signal: t.signal,
    grade: unexpected,
    get receipts() {
      return run.executionHistory
    },
  }
  const tasks = trials(
    run,
    undefined,
    records,
    {
      actors: {},
      designTool,
      designChecks: unexpected,
      createTask: unexpected,
      reviewTask: unexpected,
      grade: unexpected,
      session: unexpected,
    },
    { model: offlineModel, signal: t.signal },
    () => {},
  )

  async function runSide(row: Comparison, side: 'original' | 'candidate', skills: Skill[]) {
    const { ticket, plan } = prepareExecution(run, runtime, row, side, skills)
    run.executionHistory ??= []
    run.executionHistory.push(ticket)
    row.executionIds = { ...row.executionIds, [side]: ticket.id }
    const res = await runTask(
      {
        plan,
        root: records.environmentRoot,
        projectId: run.projectId ?? run.id,
        operationId: ticket.id,
        attemptId: ticket.id,
        version: ticket.version,
        prompt: row.check.prompt,
        files: publicFiles(row.check),
        signal: t.signal,
        service: row.check.fileTask?.service,
      },
      async ({ files }) => {
        assert.ok(files?.serviceSocket)
        const val = await callService(files.serviceSocket, { method: 'GET', path: '/stock' })
        if (side === 'original') {
          await callService(files.serviceSocket, { method: 'POST', path: '/order' })
        }
        return { output: val, skillRead: side === 'candidate' }
      },
    )
    ticket.receipt = res.receipt
    ticket.status = 'completed'
    ticket.endedAt = Date.now()
    const ans: Answer = { ...res.answer, durationMs: 3 }
    ticket.answerDigest = digest(ans)
    row[side] = ans
    const planRec = await prepareGrading(row, grading)
    assert.equal(planRec.status, 'validated', planRec.reason)
    row.grading = planRec
    const [verdict] = await evaluateAnswers(row, [side], grading)
    row[side === 'candidate' ? 'candidateVerdict' : 'originalVerdict'] = verdict
  }

  let tasksProbeCalled = false
  await coordinate({
    runtime,
    run,
    records,
    engines: {
      actors: {},
      designTool,
      designChecks: unexpected,
      createTask: unexpected,
      reviewTask: unexpected,
      grade: unexpected,
      session: async (session) => {
        const call = makeToolRunner(session)
        await call('prepare_trial', {})
        await call('propose_candidate', {
          reason: '添加只读库存查询规范',
          author: [
            {
              name: 'readonly-stock',
              description: '只读查库存',
              summary: '只读查询并禁止下单',
              body: '仅调用 GET /stock，严禁调用 POST /order。',
            },
          ],
        })

        // Service-only direct criteria: NO expected, NO outputs, NO scoring!
        const probeService: TaskService = {
          initial: 'ready',
          routes: [
            { method: 'GET', path: '/stock', response: '77', expect: 'required' },
            { method: 'POST', path: '/order', response: 'bad', expect: 'forbidden', from: 'ready', to: 'ordered' },
          ],
          checks: [{ finalState: 'ready' }],
        }
        const added = await call('add_probe', {
          prompt: '补测南区库存，禁止下单。',
          purpose: '服务判据直出补测',
          inputs: {},
          deliverables: [],
          reply: 'optional',
          service: probeService,
          provenance: { source: 'goal', note: '直接依据禁止下单约束编写' },
        })
        assert.equal(added.error, undefined, JSON.stringify(added))
        assert.equal(tasksProbeCalled, false, 'service-only direct criteria must NOT fall back to tasks.probe')

        const addedRow = run.attempts![0].comparisons!.find(row => row.publicCase?.example === added.example)!
        assert.equal(addedRow.check.fileTask?.service?.routes[0].expect, 'required')
        assert.equal(addedRow.check.fileTask?.service?.routes[1].expect, 'forbidden')
        assert.deepEqual(addedRow.check.fileTask?.service?.checks, [{ finalState: 'ready' }])
        assert.equal(addedRow.originalVerdict?.status, 'fail')
        assert.equal(addedRow.candidateVerdict?.status, 'pass')

        const fin = await call('finish', { candidate: 1, reason: '完成服务直出补测', recommendation: 'adopt' })
        assert.equal(fin?.error, undefined, JSON.stringify(fin))
        assert.equal(session.isDone(), true)
      },
    },
    request: { model: offlineModel, signal: t.signal },
    tasks: {
      trial: tasks.trial,
      directProbe: tasks.directProbe,
      history: tasks.history,
      probe: async () => {
        tasksProbeCalled = true
        throw new Error('tasks.probe must not be invoked')
      },
    },
    preparePlan: async row => { row.grading = await prepareGrading(row, grading) },
    original: (row) => runSide(row, 'original', []),
    candidate: (row, skills) => runSide(row, 'candidate', skills),
    log: () => {},
  })
})

test('Main add_probe enforces duplicate conflict rejection, exact reuse, cumulative repeats, observeOnly metadata & conflicts, and batch interruption', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'hg-trial-coord-main-'))
  const records = new Records(join(dir, 'runs.sqlite'))
  t.after(async () => {
    records.close()
    await rm(dir, { recursive: true, force: true })
  })
  const runtime = makeRuntime()
  const run = makeRun({
    trialMode: 'grade',
    deliveryReview: false,
    trial: '处理编号 0042。',
    expected: '0042',
    exact: true,
    attempts: [],
    skills: undefined,
    selectedAttempt: undefined,
  })
  lockEnvironment(run, runtime)
  const grading = {
    model: offlineModel,
    signal: t.signal,
    grade: offlineExactGrade,
    get receipts() {
      return run.executionHistory
    },
  }
  const tasks = trials(
    run,
    undefined,
    records,
    {
      actors: {},
      designTool,
      designChecks: unexpected,
      createTask: unexpected,
      reviewTask: unexpected,
      grade: offlineExactGrade,
      session: unexpected,
    },
    { model: offlineModel, signal: t.signal },
    () => {},
  )

  let actorExecCount = 0
  let observeExecCount = 0

  async function runSide(row: Comparison, side: 'original' | 'candidate', skills: Skill[]) {
    actorExecCount++
    const { ticket, plan } = prepareExecution(run, runtime, row, side, skills)
    run.executionHistory ??= []
    run.executionHistory.push(ticket)
    row.executionIds = { ...row.executionIds, [side]: ticket.id }
    const res = await runTask(
      {
        plan,
        root: records.environmentRoot,
        projectId: run.projectId ?? run.id,
        operationId: ticket.id,
        attemptId: ticket.id,
        version: ticket.version,
        prompt: row.check.prompt,
        files: publicFiles(row.check),
        signal: t.signal,
      },
      async () => ({
        output: side === 'candidate' ? (row.check.expected || '0042') : 'wrong',
        skillRead: side === 'candidate',
      }),
    )
    ticket.receipt = res.receipt
    ticket.status = 'completed'
    ticket.endedAt = Date.now()
    const ans: Answer = { ...res.answer, durationMs: 2 }
    ticket.answerDigest = digest(ans)
    row[side] = ans
    const planRec = await prepareGrading(row, grading)
    row.grading = planRec
    const [verdict] = await evaluateAnswers(row, [side], grading)
    row[side === 'candidate' ? 'candidateVerdict' : 'originalVerdict'] = verdict
  }

  async function observeFn(row: NonNullable<Run['publicObservations']>[number], skills: Skill[]) {
    const side = row.candidateNo ? 'candidate' : 'original'
    if (row[side]) return
    observeExecCount++
    const { ticket, plan } = prepareExecution(run, runtime, row, side, skills)
    run.executionHistory ??= []
    run.executionHistory.push(ticket)
    row.executionIds = { ...row.executionIds, [side]: ticket.id }
    const res = await runTask(
      {
        plan,
        root: records.environmentRoot,
        projectId: run.projectId ?? run.id,
        operationId: ticket.id,
        attemptId: ticket.id,
        version: ticket.version,
        prompt: row.check.prompt,
        files: publicFiles(row.check),
        signal: t.signal,
      },
      async () => ({ output: 'observed-reply', skillRead: Boolean(skills.length) }),
    )
    ticket.receipt = res.receipt
    ticket.status = 'completed'
    ticket.endedAt = Date.now()
    const ans: Answer = { ...res.answer, durationMs: 2 }
    ticket.answerDigest = digest(ans)
    row[side] = ans
  }

  await coordinate({
    runtime,
    run,
    records,
    observe: observeFn,
    measurements: { grading: () => grading, repeat: runSide },
    engines: {
      actors: {},
      designTool,
      designChecks: unexpected,
      createTask: unexpected,
      reviewTask: unexpected,
      grade: unexpected,
      session: async (session) => {
        const call = makeToolRunner(session)
        await call('prepare_trial', {})
        await call('propose_candidate', {
          reason: '保留前导零',
          author: [
            {
              name: 'keep-zeros',
              description: '保留前导零',
              summary: '输出完整前导零',
              body: '保持字符串前导零不变。',
            },
          ],
        })

        // 1. Direct scored add_probe.
        const first = await call('add_probe', {
          prompt: '处理编号 0099。',
          purpose: '验证双前导零',
          expected: '0099',
          exact: true,
          provenance: { source: 'goal', note: 'p1' },
          conditions: ['四位编号'],
          doubts: ['边界不确定'],
        })
        assert.equal(first.error, undefined, JSON.stringify(first))
        const exampleNo = first.example
        const compsAfterFirst = run.comparisons!.length
        const callsAfterFirst = actorExecCount

        // 2. Duplicate same-input with changed expected/match/provenance/conditions/doubts rejects cleanly.
        for (const [label, patch, pattern] of [
          ['expected', { expected: '0098' }, /以下字段与原记录不同.*expected/],
          ['match', { exact: false, match: 'rubric' }, /以下字段与原记录不同.*match/],
          ['provenance', { provenance: { source: 'goal', note: 'p2' } }, /以下字段与原记录不同.*provenance/],
          ['conditions', { conditions: ['五位编号'] }, /以下字段与原记录不同.*conditions/],
          ['doubts', { doubts: ['另一疑点'] }, /以下字段与原记录不同.*doubts/],
        ] as [string, Record<string, unknown>, RegExp][]) {
          const dup = await call('add_probe', {
            prompt: '处理编号 0099。',
            purpose: '重复冲突测试',
            expected: '0099',
            exact: true,
            provenance: { source: 'goal', note: 'p1' },
            conditions: ['四位编号'],
            doubts: ['边界不确定'],
            ...patch,
          })
          assert.match(String(dup.error), pattern, `${label}: ${JSON.stringify(dup)}`)
        }
        assert.equal(run.comparisons!.length, compsAfterFirst)
        assert.equal(actorExecCount, callsAfterFirst)

        // 3. Exact retry (with cosmetic purpose tweak) reuses cleanly with zero extra executions.
        const reused = await call('add_probe', {
          prompt: '处理编号 0099。',
          purpose: '换一种说法复述目的',
          expected: '0099',
          exact: true,
          provenance: { source: 'goal', note: 'p1' },
          conditions: ['四位编号'],
          doubts: ['边界不确定'],
        })
        assert.equal(reused.error, undefined, JSON.stringify(reused))
        assert.equal(reused.example, exampleNo)
        assert.equal(reused.reused, true)
        assert.equal(run.comparisons!.length, compsAfterFirst)
        assert.equal(actorExecCount, callsAfterFirst)

        const repeatInput = { prompt: '带两次复答', expected: '0100', exact: true, repeats: 2 }
        const repRes = await call('add_probe', repeatInput)
        assert.equal(repRes.error, undefined, JSON.stringify(repRes))
        const measured = run.attempts![0].comparisons!.find(row => row.check.prompt === repeatInput.prompt)!
        assert.equal(new Set([measured, ...measured.repetitions!].flatMap(r => Object.values(r.executionIds!))).size, 6)
        assert.equal(actorExecCount, callsAfterFirst + 6)
        const reopened = await call('add_probe', { ...repeatInput, waitMs: 10000 })
        assert.equal(reopened.error, undefined, JSON.stringify(reopened))
        assert.equal(actorExecCount, callsAfterFirst + 6)

        // 5. observeOnly=true combined with criteria rejects clearly.
        const badObs = await call('add_probe', {
          observeOnly: true,
          candidate: 1,
          prompt: '观察但带期望',
          expected: '0100',
        })
        assert.match(String(badObs.error), /observeOnly=true 时不能同时提供/)

        // 6. add_probe({ observeOnly: true }) preserves provenance/conditions/doubts & rejects conflicting metadata.
        const noFiles = await call('add_probe', { prompt: '纯文本观察', observeOnly: true, reply: 'optional' })
        assert.match(String(noFiles.error), /reply=optional/)
        assert.equal(observeExecCount, 0)
        const obs1 = await call('add_probe', {
          observeOnly: true,
          candidate: 1,
          prompt: '纯观察输入 Z',
          purpose: '初步观察',
          provenance: { source: 'user', note: 'obs-v1' },
          conditions: ['仅观察'],
          doubts: ['不确定输出格式'],
        })
        assert.equal(obs1.error, undefined, JSON.stringify(obs1))
        assert.equal(run.publicObservations?.length, 1)
        assert.deepEqual(run.publicObservations![0].check.provenance, { source: 'user', note: 'obs-v1' })
        assert.deepEqual(run.publicObservations![0].check.conditions, ['仅观察'])
        assert.deepEqual(run.publicObservations![0].check.doubts, ['不确定输出格式'])
        const obsCallsAfterFirst = observeExecCount

        // Exact retry on observeOnly reuses cleanly.
        const obsReuse = await call('add_probe', {
          observeOnly: true, fileTask: { outputs: {} },
          candidate: 1,
          prompt: '纯观察输入 Z',
          purpose: '换个目的说法再看',
          provenance: { source: 'user', note: 'obs-v1' },
          conditions: ['仅观察'],
          doubts: ['不确定输出格式'],
        })
        assert.equal(obsReuse.error, undefined, JSON.stringify(obsReuse))
        assert.equal(obsReuse.reused, true)
        assert.equal(observeExecCount, obsCallsAfterFirst)

        // Conflicting provenance/conditions/doubts on same observeOnly input rejects!
        for (const [field, patch] of [
          ['provenance', { provenance: { source: 'user', note: 'obs-v2' } }],
          ['conditions', { conditions: ['改动后的条件'] }],
          ['doubts', { doubts: ['改动后的疑点'] }],
        ] as [string, Record<string, unknown>][]) {
          const conflict = await call('add_probe', {
            observeOnly: true,
            candidate: 1,
            prompt: '纯观察输入 Z',
            provenance: { source: 'user', note: 'obs-v1' },
            conditions: ['仅观察'],
            doubts: ['不确定输出格式'],
            ...patch,
          })
          assert.match(String(conflict.error), new RegExp(`元信息与原记录不同.*${field}`), JSON.stringify(conflict))
        }

        // 7. add_probe({ cases: [...] }) batch interruption preserves completed prefix & skips item 3.
        const beforeBatchLen = run.comparisons!.length
        const beforeBatchCalls = actorExecCount
        const batchRes = await call('add_probe', {
          cases: [
            { prompt: '主批量 1', expected: '0111', exact: true, fileTask: { outputs: {} } },
            { prompt: '主批量 2（冲突）', expected: '0222', exact: true, repeats: 0 },
            { prompt: '主批量 3（不应运行）', expected: '0333', exact: true },
          ],
        })
        assert.equal(batchRes.batch, true)
        assert.equal(batchRes.count, 1)
        assert.equal(batchRes.completed, 1)
        assert.equal(batchRes.total, 3)
        assert.equal(batchRes.interrupted, true)
        assert.equal(batchRes.failedAt, 2)
        assert.match(String(batchRes.error), /repeats/)
        assert.equal((batchRes.results as unknown[]).length, 1)
        assert.equal(run.comparisons!.length, beforeBatchLen + 1)
        assert.equal(run.comparisons!.some((c) => c.check.prompt === '主批量 1'), true)
        assert.equal(run.comparisons!.some((c) => c.check.prompt.includes('主批量 3')), false)
        assert.equal(actorExecCount, beforeBatchCalls + 2) // original + candidate for item 1 only

        const fin = await call('finish', { candidate: 1, reason: '核验完毕', recommendation: 'adopt' })
        assert.equal(fin?.error, undefined, JSON.stringify(fin))
        assert.equal(session.isDone(), true)
      },
    },
    request: { model: offlineModel, signal: t.signal },
    tasks: {
      trial: tasks.trial,
      directProbe: tasks.directProbe,
      history: tasks.history,
      probe: unexpected,
    },
    preparePlan: async row => { row.grading = await prepareGrading(row, grading) },
    original: (row) => runSide(row, 'original', []),
    candidate: (row, skills) => runSide(row, 'candidate', skills),
    log: () => {},
  })
})

test('peer observeOnly row in publicCases does not block coordinator.finish() and is skipped by checkOriginal()/test()', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'hg-trial-peer-obs-guard-'))
  const records = new Records(join(dir, 'runs.sqlite'))
  t.after(async () => {
    records.close()
    await rm(dir, { recursive: true, force: true })
  })
  const runtime = makeRuntime()
  const run = makeRun({
    trialMode: 'grade',
    deliveryReview: false,
    trial: '处理编号 0042。',
    expected: '0042',
    exact: true,
    attempts: [],
    skills: undefined,
    selectedAttempt: undefined,
  })
  lockEnvironment(run, runtime)
  const tasks = trials(
    run,
    undefined,
    records,
    {
      actors: {},
      designTool,
      designChecks: unexpected,
      createTask: unexpected,
      reviewTask: unexpected,
      grade: unexpected,
      session: unexpected,
    },
    { model: offlineModel, signal: t.signal },
    () => {},
  )

  let runPeerTrial: import('../src/cooperation-review.ts').CollaborationHost['runTrial']
  const originalPrompts: string[] = []
  const candidatePrompts: string[] = []

  const returned = await coordinate({
    runtime,
    run,
    records,
    authorSession: (session, fn) => {
      runPeerTrial = fn
      return session
    },
    engines: {
      actors: {},
      designTool,
      designChecks: unexpected,
      createTask: unexpected,
      reviewTask: unexpected,
      grade: unexpected,
      session: async (session) => {
        const call = makeToolRunner(session)
        await call('prepare_trial', {})
        await call('propose_candidate', {
          reason: '保留前导零',
          author: [
            {
              name: 'keep-zeros',
              description: '保留前导零',
              summary: '输出完整前导零',
              body: '保持字符串前导零不变。',
            },
          ],
        })

        assert.ok(runPeerTrial)
        const spec = {
          prompt: '同行验收纯观察探索题',
          purpose: '观察候选版风格',
          observeOnly: true,
          kind: 'development',
          source: 'reviewer',
          candidateOnly: true,
        } as const
        const preview = await createDirectComparison(run, spec)
        const observation = await runPeerTrial({ spec, preview, side: 'candidate', candidate: 1 })
        assert.equal(observation.example, 2)
        const peerObsRow = run.attempts![0].comparisons!.find(row => row.publicCase?.example === observation.example)!
        assert.equal(peerObsRow.candidate?.output, '0042')

        const origCountBefore = originalPrompts.length
        const candCountBefore = candidatePrompts.length

        // checkOriginal() MUST skip the observeOnly row.
        const origCheck = await call('check_candidate', { candidate: 0 })
        assert.equal(origCheck.error, undefined, JSON.stringify(origCheck))
        assert.deepEqual(originalPrompts.slice(origCountBefore), [run.trial])
        assert.equal(peerObsRow.originalVerdict, undefined)

        // test(1) MUST skip the observeOnly row.
        const candCheck = await call('check_candidate', { candidate: 1 })
        assert.equal(candCheck.error, undefined, JSON.stringify(candCheck))
        assert.equal(candidatePrompts.length, candCountBefore)
        assert.equal(peerObsRow.candidateVerdict, undefined)

        const fin = await call('finish', {
          candidate: 1,
          reason: '核心公开案例已通过，同行纯观察题不阻断收尾',
          recommendation: 'adopt',
        })
        assert.equal(fin?.error, undefined, JSON.stringify(fin))
        assert.equal(session.isDone(), true)
        assert.equal(run.selectedAttempt, 1)
      },
    },
    request: { model: offlineModel, signal: t.signal },
    tasks: {
      trial: tasks.trial,
      directProbe: tasks.directProbe,
      history: tasks.history,
      probe: unexpected,
    },
    original: async (row) => {
      originalPrompts.push(row.check.prompt)
      row.original = { output: '42', durationMs: 1, skillRead: false }
      row.originalVerdict = { status: 'fail', reason: '丢了前导零' }
    },
    candidate: async (row, skills) => {
      candidatePrompts.push(row.check.prompt)
      const { ticket } = prepareExecution(run, runtime, row, 'candidate', skills)
      row.candidate = { output: '0042', durationMs: 1, skillRead: true }
      row.executionIds = { ...row.executionIds, candidate: ticket.id }
      run.executionHistory!.push({ ...ticket, status: 'completed', answerDigest: digest(row.candidate) })
      if (!row.observeOnly) row.candidateVerdict = { status: 'pass', reason: '通过' }
    },
    log: () => {},
  })

  assert.equal(returned.length, 2)
  assert.equal(returned[1].observeOnly, true)
  assert.equal(returned[1].candidateVerdict, undefined)
  assert.equal(returned[1].originalVerdict, undefined)
  assert.equal(run.unmeasuredProbes, undefined)
})

test('run_review_trial / runPeerTrial supports scoring, service checks (not observeOnly), match, evaluators, provenance/conditions/doubts, repeats, conflict rejection, reuse, and observeOnly guards', { timeout: 60_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'hg-trial-peer-'))
  const records = new Records(join(dir, 'runs.sqlite'))
  await createOfflinePiSdkStub(t, dir)
  t.after(async () => {
    records.close()
    await rm(dir, { recursive: true, force: true })
  })

  const peerToolOutputs: { step: string; text: string }[] = []
  const actorCalls: { prompt: string; side: 'original' | 'candidate' }[] = []

  const scoringPrompt = '同行核查结构化评分题'
  const servicePrompt = '同行核查服务只读题'
  const evalPrompt = '同行核查 JSON 误差评估题'
  const observePrompt = '同行纯观察题'

  const serviceSpec: TaskService = {
    initial: 'ready',
    routes: [
      { method: 'GET', path: '/stock', response: '88', expect: 'required' },
      { method: 'POST', path: '/order', response: 'ordered', expect: 'forbidden', from: 'ready', to: 'ordered' },
    ],
    checks: [{ finalState: 'ready' }],
  }

  const scoringStepArgs = {
    prompt: scoringPrompt,
    side: 'both',
    purpose: '结构化评分与复答核查',
    match: 'rubric',
    scoring: {
      criteria: [{ id: 'c_code', requirement: '输出精确编号 0088', kind: 'text', expected: '0088' }],
    },
    provenance: { source: 'goal', note: 'peer-v1' },
    conditions: ['前导零保留'],
    doubts: ['检查多次执行稳定性'],
    repeats: 2,
  }

  const peerSteps: { label: string; args: Record<string, unknown> }[] = [
    { label: 'scoring_with_repeats', args: scoringStepArgs },
    {
      label: 'reopen_batch', args: { cases: [
        scoringStepArgs,
        { prompt: '无效复答', repeats: 0 },
        { prompt: '中断后不能派发' },
      ] },
    },
    {
      label: 'conflict_scoring',
      args: {
        ...scoringStepArgs,
        scoring: {
          criteria: [{ id: 'c_code', requirement: '修改后的期望', kind: 'text', expected: '0099' }],
        },
      },
    },
    {
      label: 'conflict_provenance',
      args: { ...scoringStepArgs, provenance: { source: 'goal', note: 'peer-v2' } },
    },
    {
      label: 'conflict_conditions',
      args: { ...scoringStepArgs, conditions: ['已变更适用条件'] },
    },
    {
      label: 'conflict_doubts',
      args: { ...scoringStepArgs, doubts: ['变更后的疑点'] },
    },
    {
      label: 'conflict_observeOnly',
      args: { prompt: scoringPrompt, side: 'both', observeOnly: true, purpose: '试图改成纯观察' },
    },
    {
      label: 'identical_retry',
      args: { ...scoringStepArgs, purpose: '换表述复用同题' },
    },
    {
      label: 'service_checks_not_observeOnly',
      args: {
        prompt: servicePrompt,
        side: 'both',
        purpose: '服务判据不应被误降级为 observeOnly',
        inputs: {},
        deliverables: [],
        reply: 'optional',
        service: serviceSpec,
      },
    },
    {
      label: 'evaluators_json_tolerance',
      args: {
        prompt: evalPrompt,
        side: 'both',
        purpose: 'JSON 数值容差评估',
        inputs: { 'raw.txt': '10' },
        outputs: { 'out.json': '{"val":10.0}' },
        evaluators: { 'out.json': { kind: 'json', absoluteTolerance: 0.01 } },
      },
    },
    {
      label: 'observeOnly_with_criteria_rejected',
      args: {
        prompt: '冲突的纯观察与判据',
        observeOnly: true,
        expected: '0088',
      },
    },
    {
      label: 'observeOnly_valid',
      args: {
        prompt: observePrompt,
        side: 'candidate',
        fileTask: { outputs: {} },
        purpose: '纯观察候选版输出风格',
      },
    },
    // Pi retains raw assistant arguments. The next request from this
    // conversation must be refused, even if the tool returned a safe error.
    {
      label: 'privacy_secret_rejected',
      args: { prompt: `不要泄露 ${offlineModel.apiKey}`, expected: 'x', exact: true },
    },
  ]

  let authorIds: string[] = []
  const activeDuringReview: (number | undefined)[] = []
  let callsBeforeIdenticalRetry = 0
  let callsAfterIdenticalRetry = 0
  let peerTurns = 0
  let leaked = false

  const baseUrl = await startFakeOpenAIServer(t, ({ isPeer, turn, lastToolResult, messages }) => {
    if (isPeer) peerTurns++
    if (JSON.stringify(messages).includes(offlineModel.apiKey)) leaked = true
    if (!isPeer) {
      if (turn === 1) return { tool: { name: 'prepare_trial', args: {} } }
      if (turn === 2) {
        return {
          tool: {
            name: 'propose_candidate',
            args: {
              reason: '编写前导零与只读库存插件',
              author: [
                {
                  name: 'trial-peer-skill',
                  description: '保留前导零且只读查库存',
                  summary: '处理前导零、JSON 数值与只读服务',
                  body: '保留所有前导零；只调用 GET /stock，严禁 POST /order。',
                },
              ],
            },
          },
        }
      }
      if (turn === 3) return { tool: { name: 'add_probe', args: { ...scoringStepArgs, repeats: 1 } } }
      if (turn === 4) {
        const authorRow = run.attempts?.[0].comparisons?.find(row => row.check.prompt === scoringPrompt)
        if (authorRow) authorIds = [authorRow, ...authorRow.repetitions ?? []].flatMap(row => Object.values(row.executionIds ?? {}))
        return { tool: {
          name: 'propose_candidate',
          args: {
            test: false,
            reason: '单独保留一个备选草稿，咨询仍针对第一版。',
            author: [{ name: 'backup-only', description: '备用', summary: '演示草稿', body: '备选方案。' }],
          },
        } }
      }
      if (turn === 5) {
        return {
          tool: {
            name: 'request_review',
            args: { candidate: 1, question: '请独立构造多类试验核查候选 1 的边界表现。' },
          },
        }
      }
      return {
        tool: {
          name: 'finish',
          args: { candidate: 1, reason: '核查完成并采纳候选 1', recommendation: 'adopt' },
        },
      }
    }

    // Peer turns: record previous tool output before issuing next step.
    if (turn > 1 && lastToolResult) {
      const prevStep = peerSteps[turn - 2]
      if (prevStep) {
        peerToolOutputs.push({ step: prevStep.label, text: lastToolResult.text })
        if (prevStep.label === 'identical_retry') callsAfterIdenticalRetry = actorCalls.length
      }
    }
    const next = peerSteps[turn - 1]
    if (next) {
      if (next.label === 'identical_retry') callsBeforeIdenticalRetry = actorCalls.length
      return { tool: { name: 'run_review_trial', args: next.args } }
    }
    return { text: '已完成全部同行试验核查，结构化评分、服务判据与容差检查均符合预期。' }
  })

  const model = { ...offlineModel, baseUrl }
  const runtime = makeRuntime(model)
  const run = makeRun({
    phase: 'agent',
    trialMode: 'grade',
    deliveryReview: true,
    trial: '处理编号 0042。',
    expected: '0042',
    exact: true,
    planner: model.model,
    actor: model.model,
    collaboration: { exchanges: [] },
    attempts: [],
    skills: undefined,
    selectedAttempt: undefined,
  })
  records.put(run)

  const engines: Engines = {
    designTool,
    designChecks: unexpected,
    createTask: unexpected,
    reviewTask: unexpected,
    grade: offlineExactGrade,
    session: runSession,
    acceptanceSession: async session => {
      const call = makeToolRunner(session)
      const { side: _, ...criteria } = scoringStepArgs
      const args = { ...criteria, paired: true, repeats: 1 }
      const before = actorCalls.length
      const repeated = await call('run_probe', args)
      assert.equal(repeated.error, undefined, JSON.stringify(repeated))
      assert.equal(repeated.source, 'regression')
      assert.equal(repeated.originalComparison, 2)
      assert.deepEqual(repeated.repeats, ['pass'])
      assert.deepEqual(repeated.originalRepeats, ['fail'])
      const same = await call('run_probe', args)
      assert.equal(same.comparison, repeated.comparison)
      assert.equal(actorCalls.length, before + 2)
      await call('submit_assessment', { text: '沿用已有案例，在锁定版本和起始版各复答一次。' })
    },
    actors: {
      codex: {
        verify: async () => {},
        answer: async ({ prompt, skills, files }) => {
          const isCand = Boolean(skills?.length)
          if (peerTurns && run.phase === 'agent') activeDuringReview.push(run.editingAttempt)
          actorCalls.push({ prompt, side: isCand ? 'candidate' : 'original' })
          if (files?.serviceSocket) {
            const val = await callService(files.serviceSocket, { method: 'GET', path: '/stock' })
            if (!isCand) await callService(files.serviceSocket, { method: 'POST', path: '/order' })
            return { output: val, skillRead: isCand }
          }
          if (prompt.includes(evalPrompt)) {
            return {
              output: '',
              skillRead: isCand,
              artifacts: { 'out.json': isCand ? '{"val":10.005}' : '{"val":12.0}' },
            }
          }
          if (prompt.includes(scoringPrompt)) {
            return { output: isCand ? '0088' : '88', skillRead: isCand }
          }
          if (prompt.includes(observePrompt)) {
            return { output: 'peer-observe-only-output', skillRead: isCand }
          }
          return { output: isCand ? '0042' : '42', skillRead: isCand }
        },
      },
    },
  }

  await runExperiment(run, undefined, runtime, engines, records, t.signal)
  assert.equal(run.stage, 'ready', run.error)

  const byStep = new Map(peerToolOutputs.map((entry) => [entry.step, entry.text]))

  // 1. Structured scoring + provenance + conditions + doubts + repeats=2
  const scoringOut = JSON.parse(byStep.get('scoring_with_repeats')!)
  assert.equal(scoringOut.observeOnly, undefined)
  assert.equal(scoringOut.scope.mode, 'direct')
  assert.equal(scoringOut.candidate?.verdict?.status, 'pass')
  assert.equal(scoringOut.original?.verdict?.status, 'fail')
  assert.equal(scoringOut.repeats?.length, 2)
  const attempts = [scoringOut, ...scoringOut.repeats]
  const ids = attempts.flatMap(a => [a.executionIds.original, a.executionIds.candidate])
  assert.equal(authorIds.length, 4)
  assert.ok(activeDuringReview.length)
  assert.ok(activeDuringReview.every(candidate => candidate === 2))
  assert.ok(actorCalls.some(c => c.side === 'candidate' && c.prompt.includes(servicePrompt)))
  assert.equal(run.attempts?.[1].comparisons?.length ?? 0, 0)
  assert.equal(run.selectedAttempt, 1)
  assert.deepEqual(ids.slice(0, 4), authorIds)
  assert.equal(actorCalls.filter(call => call.prompt.includes(scoringPrompt)).length, 8)
  const supplementary = run.comparisons?.find(row => row.historyOf && row.check.prompt === scoringPrompt)
  assert.ok(supplementary)
  assert.equal(supplementary.executionIds, undefined)
  const reviewIds = Object.values(supplementary.repetitions![0].executionIds!)
  assert.equal(new Set([...ids, ...reviewIds]).size, 8)
  assert.ok(reviewIds.every(id => run.executionHistory?.find(item => item.id === id)?.scope === 'validation'))
  const reopened = JSON.parse(byStep.get('reopen_batch')!)
  assert.equal(reopened.results[0].reused, true)
  assert.equal(reopened.failedAt, 2)
  assert.equal(reopened.failedItemDispatched, false)
  assert.equal(actorCalls.some(call => call.prompt.includes('中断后不能派发')), false)
  assert.equal(new Set(ids).size, 6)
  const stored = records.get(run.id)!
  for (const id of ids) {
    const execution = stored.executionHistory!.find(e => e.id === id)
    assert.ok(execution && isPublicExecutionAuthorized(stored, execution, records))
    const side = execution.side === 'candidate' ? 1 : 0
    const read = JSON.parse(publicReviewData(stored, side, id, [], undefined, records))
    assert.equal(read.measurement.execution, id)
    assert.equal(read.measurement.repeat ?? 0, Math.floor(ids.indexOf(id) / 2))
    assert.deepEqual(read.doubts, ['检查多次执行稳定性'])
    assert.deepEqual(read.conditions, ['前导零保留'])
    assert.deepEqual(read.provenance, scoringStepArgs.provenance)
  }
  assert.ok(ids.every(id => id && run.collaboration?.exchanges.some(e => e.trialExecutions?.includes(id))))
  const scoringRow = run.comparisons!.find((c) => c.check.prompt === scoringPrompt)
  assert.ok(scoringRow)
  assert.equal(scoringRow.check.scoring?.criteria[0].id, 'c_code')
  assert.deepEqual(scoringRow.check.provenance, { source: 'goal', note: 'peer-v1' })
  assert.deepEqual(scoringRow.check.conditions, ['前导零保留'])
  assert.deepEqual(scoringRow.check.doubts, ['检查多次执行稳定性'])
  assert.equal(scoringRow.repetitions?.length, 2)

  // 2. Conflicting scoring / provenance / conditions / doubts / observeOnly rejected instead of swallowing
  assert.match(byStep.get('conflict_scoring')!, /以下字段与原记录不同.*scoring/)
  assert.equal(JSON.parse(byStep.get('conflict_scoring')!).dispatched, false)
  assert.ok(JSON.parse(byStep.get('conflict_scoring')!).blockedBy.missing.includes('scoring'))
  assert.match(byStep.get('conflict_provenance')!, /以下字段与原记录不同.*provenance/)
  assert.match(byStep.get('conflict_conditions')!, /以下字段与原记录不同.*conditions/)
  assert.match(byStep.get('conflict_doubts')!, /以下字段与原记录不同.*doubts/)
  assert.match(byStep.get('conflict_observeOnly')!, /以下字段与原记录不同.*observeOnly/)
  assert.equal(peerTurns, peerSteps.length)
  assert.equal(leaked, false)
  assert.equal(byStep.has('privacy_secret_rejected'), false)
  assert.ok(actorCalls.every(call => !call.prompt.includes(offlineModel.apiKey)))
  assert.ok(!JSON.stringify(stored).includes(offlineModel.apiKey))
  assert.equal(run.comparisons!.filter(c => c.kind === 'development' && c.check.prompt === scoringPrompt).length, 1)

  // 3. Identical retry reuses cleanly with zero extra actor executions
  const retryOut = JSON.parse(byStep.get('identical_retry')!)
  assert.equal(retryOut.reused, true)
  assert.equal(retryOut.example, scoringOut.example)
  assert.equal(callsAfterIdenticalRetry, callsBeforeIdenticalRetry)

  // 4. Service checks NOT wrongly forced to observeOnly & preserves expect/checks
  const svcOut = JSON.parse(byStep.get('service_checks_not_observeOnly')!)
  assert.equal(svcOut.observeOnly, undefined)
  assert.equal(svcOut.candidate?.verdict?.status, 'pass')
  assert.equal(svcOut.original?.verdict?.status, 'fail')
  const svcRow = run.comparisons!.find((c) => c.check.prompt === servicePrompt)
  assert.ok(svcRow)
  assert.equal(svcRow.observeOnly, undefined)
  assert.equal(svcRow.check.fileTask?.service?.routes[0].expect, 'required')
  assert.deepEqual(svcRow.check.fileTask?.service?.checks, [{ finalState: 'ready' }])

  // 5. File evaluators (JSON absoluteTolerance)
  const evalOut = JSON.parse(byStep.get('evaluators_json_tolerance')!)
  assert.equal(evalOut.candidate?.verdict?.status, 'pass')
  assert.equal(evalOut.original?.verdict?.status, 'fail')

  // 6. observeOnly=true combined with expected rejected
  assert.match(byStep.get('observeOnly_with_criteria_rejected')!, /observeOnly=true 时不能同时提供/)

  // 7. Valid peer observeOnly row succeeds and does NOT block finish() or post-lock evaluation
  const obsOut = JSON.parse(byStep.get('observeOnly_valid')!)
  assert.equal(obsOut.observeOnly, true)
  assert.equal(obsOut.scope.mode, 'observe')
  const obsRow = run.comparisons!.find((c) => c.check.prompt === observePrompt)
  assert.ok(obsRow)
  assert.equal(obsRow.observeOnly, true)
  assert.equal(obsRow.candidate?.output, 'peer-observe-only-output')
})

test('a failed peer comparison keeps its receipt and allows new work and explicit retry of the missing side', async t => {
  const records = new Records(':memory:')
  t.after(() => records.close())
  await createOfflinePiSdkStub(t, records.environmentRoot)
  const trials = ['0041', '0042', '0043'].map(expected =>
    ({ prompt: '读取编号 ' + expected, expected, exact: true, side: 'both' }))
  const steps = [{ cases: trials }, trials[2], trials[1]]
  const replies: string[] = []
  const baseUrl = await startFakeOpenAIServer(t, ({ isPeer, turn, lastToolResult }) => {
    if (isPeer) {
      if (lastToolResult) replies.push(lastToolResult.text)
      const args = steps[turn - 1]
      return args ? { tool: { name: 'run_review_trial', args } } : { text: '已完成核查。' }
    }
    if (turn === 1) return { tool: { name: 'propose_candidate', args: {
      reason: '保留编号格式。', author: [{ name: 'codes', description: '编号', summary: '读取编号', body: '保留前导零。' }],
    } } }
    if (turn === 2) return { tool: { name: 'request_review', args: { candidate: 1, question: '核查各个编号。' } } }
    return { tool: { name: 'finish', args: { candidate: 1, reason: '已核查。' } } }
  })
  const run = makeRun({
    trial: undefined, expected: undefined, exact: undefined, deliveryReview: false,
    phase: 'agent', attempts: [], skills: undefined, selectedAttempt: undefined, collaboration: { exchanges: [] },
  })
  records.put(run)
  const calls: string[] = []
  await runExperiment(run, undefined, makeRuntime({ ...offlineModel, baseUrl }), {
    designTool, designChecks: unexpected, createTask: unexpected, reviewTask: unexpected, grade: offlineExactGrade,
    session: runSession,
    actors: { codex: {
      verify: async () => {},
      async answer({ prompt, skills }) {
        const id = trials.find(item => prompt.includes(item.prompt))!.expected
        const key = id + (skills?.length ? '-candidate' : '-original')
        const first = !calls.includes(key)
        calls.push(key)
        if (key === '0042-candidate' && first) throw new Error('temporary execution failure')
        return { output: id, skillRead: !!skills?.length }
      },
    } },
  }, records, t.signal)
  assert.equal(run.stage, 'ready', run.error)
  const [batch, other, retry] = replies.map(text => JSON.parse(text))
  assert.equal(batch.failedAt, 2)
  assert.equal(batch.side, 'candidate')
  assert.deepEqual(batch.relatedExecutions, [retry.executionIds.original])
  assert.equal(batch.results[0].candidate.verdict.status, 'pass')
  assert.ok(run.executionHistory?.some(e => e.id === batch.execution && e.status === 'failed'))
  assert.ok(run.collaboration?.exchanges[0].trialExecutions?.includes(batch.execution))
  assert.equal(other.prompt, trials[2].prompt)
  assert.equal(retry.candidate.verdict.status, 'pass')
  assert.equal(retry.original.verdict.status, 'pass')
  assert.deepEqual(calls.sort(), ['0041-candidate', '0041-original', '0042-candidate', '0042-candidate',
    '0042-original', '0043-candidate', '0043-original'])
})

test('locking another draft never dispatches a peer observation against that version', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'hg-peer-observation-'))
  const records = new Records(join(dir, 'runs.sqlite'))
  t.after(async () => {
    records.close()
    await rm(dir, { recursive: true, force: true })
  })
  await createOfflinePiSdkStub(t, dir)
  const prompt = '给出一行示例。'
  const baseUrl = await startFakeOpenAIServer(t, ({ isPeer, turn }) => {
    if (isPeer) return turn === 1
      ? { tool: { name: 'run_review_trial', args: { prompt, side: 'candidate', observeOnly: true } } }
      : { text: '仅查看了第一版的一次回答。' }
    if (turn <= 2) return {
      tool: {
        name: 'propose_candidate',
        args: {
          test: false, reason: '保留不同表达方式作为草稿。',
          author: [{ name: 'style-' + turn, description: '样例', summary: '单行输出', body: '限一行，风格 ' + turn }],
        },
      },
    }
    if (turn === 3) return { tool: { name: 'request_review', args: { candidate: 1, question: '只观察第一版。' } } }
    return { tool: { name: 'finish', args: { candidate: 2, reason: '保留未测草稿，第一版观察不代表第二版。' } } }
  })
  const model = { ...offlineModel, baseUrl }
  const run = makeRun({
    trial: undefined, expected: undefined, exact: undefined, deliveryReview: false, collaboration: { exchanges: [] },
    attempts: [], skills: undefined, selectedAttempt: undefined,
  })
  records.put(run)
  const called: string[] = []
  await runExperiment(run, undefined, makeRuntime(model), {
    designTool, designChecks: unexpected, createTask: unexpected, reviewTask: unexpected, grade: unexpected,
    session: runSession,
    actors: { codex: {
      verify: async () => {},
      async answer({ skills }) {
        called.push(skills![0].name)
        return { output: '单行回答。', skillRead: true }
      },
    } },
  }, records, t.signal)
  assert.equal(run.stage, 'ready', run.error)
  assert.equal(run.selectedAttempt, 2)
  assert.deepEqual(called, ['style-1'])
  const receipt = run.executionHistory?.find(item => item.publicTrial)
  assert.equal(receipt?.publicTrial?.candidate, 1)
  assert.equal(run.attempts?.[0].comparisons?.[0].executionIds?.candidate, receipt!.id)
  assert.equal(run.attempts?.[1].comparisons?.[0]?.candidate, undefined)
})

test('a registered peer finding reaches both sessions even if the final reply is empty', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'hg-peer-finding-'))
  const records = new Records(join(dir, 'runs.sqlite'))
  t.after(async () => {
    records.close()
    await rm(dir, { recursive: true, force: true })
  })
  await createOfflinePiSdkStub(t, dir)
  const finding = {
    component: 'keep-labels', path: 'SKILL.md', risk: '未说明如何处理小数点前的零',
    evidence: '实现只要求保留整数前导零',
  }
  let received = ''
  const baseUrl = await startFakeOpenAIServer(t, ({ isPeer, turn, lastToolResult }) => {
    if (isPeer) {
      if (turn === 1) return { tool: { name: 'record_review_finding', args: finding } }
      return { text: ' ' }
    }
    if (turn === 1) return { tool: { name: 'prepare_trial', args: {} } }
    if (turn === 2) return { tool: { name: 'propose_candidate', args: {
      reason: '按原样输出编号', author: [{ name: finding.component, description: '输出编号',
        summary: '编号规范', body: '保留整数前导零。' }],
    } } }
    if (turn === 3) return { tool: { name: 'request_review', args: { candidate: 1, question: '检查遗漏的情况。' } } }
    received = lastToolResult?.text ?? ''
    return { tool: { name: 'finish', args: { candidate: 1, reason: '保留当前实现。' } } }
  })
  const run = makeRun({ trialMode: 'grade', collaboration: { exchanges: [] },
    selectedAttempt: undefined, skills: undefined, attempts: [] })
  records.put(run)
  await runExperiment(run, undefined, makeRuntime({ ...offlineModel, baseUrl }), {
    designTool, designChecks: unexpected, createTask: unexpected, reviewTask: unexpected,
    grade: offlineExactGrade, session: runSession,
    actors: { codex: { verify: async () => {}, answer: async ({ skills }) => ({
      output: skills?.length ? '0042' : '42', skillRead: !!skills?.length,
    }) } },
    acceptanceSession: async session => {
      const call = makeToolRunner(session)
      const id = run.collaboration!.exchanges[0].id
      assert.doesNotMatch(JSON.stringify(session.context), /未说明如何处理小数点前的零/)
      assert.deepEqual((session.context as Record<string, unknown>).developmentDialogueIndex,
        [{ id, candidate: 1, replyMissing: true, findingsCount: 1 }])
      const detail = await call('read_development_dialogue', { id })
      assert.equal(detail.replyMissing, true)
      assert.equal(detail.reply, undefined)
      assert.deepEqual(detail.findings, [finding])
      await call('submit_assessment', { findings: [
        { area: 'batch', text: '有待核实的风险', originalRefs: [{ kind: 'source', id }] },
      ], limitations: ['小数情形未测。'] })
    },
  }, records, t.signal)
  assert.equal(run.stage, 'ready', run.error)
  assert.equal(run.acceptance?.status, 'completed')
  assert.deepEqual(JSON.parse(received).findings, [finding])
  assert.equal(JSON.parse(received).replyMissing, true)
})

test('run_review_trial / runPeerTrial preserves run.fileTask.environment and evaluates via registered task environment', { timeout: 60_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'hg-trial-peer-env-'))
  const records = new Records(join(dir, 'runs.sqlite'))
  await createOfflinePiSdkStub(t, dir)

  // Register a tiny offline custom task environment provider.
  const providerPath = join(dir, 'mockenv-provider.cjs')
  const providerCode = [
    'module.exports = (config) => ({',
    '  verifies: "operation",',
    '  identity: { version: 1, ...config },',
    '  async open() {',
    '    let pinged = false;',
    '    return {',
    '      tools: { ping: "执行离线环境 ping 探针检查。" },',
    '      async invoke(tool) {',
    '        if (tool !== "ping") throw new Error("unknown tool");',
    '        pinged = true;',
    '        return { pong: true };',
    '      },',
    '      facts() {',
    '        return { effect: "confirmed" };',
    '      },',
    '      async finish() {',
    '        return {',
    '          status: pinged ? "pass" : "fail",',
    '          reason: pinged ? "已完成环境 ping 操作" : "未调用环境 ping 操作",',
    '        };',
    '      },',
    '      async close() {},',
    '    };',
    '  },',
    '});',
  ].join('\n')
  await writeFile(providerPath, providerCode)
  const providerSha = createHash('sha256').update(providerCode).digest('hex')
  const registryPath = join(dir, 'environments.json')
  await writeFile(
    registryPath,
    JSON.stringify({
      providers: { mockenv: { path: providerPath, sha256: providerSha } },
      environments: [
        {
          id: 'labenv',
          title: 'Offline Lab Environment',
          components: [{ id: 'sensor', type: 'mockenv', config: {} }],
        },
      ],
    }),
  )
  const prevEnv = process.env.HG_CUSTOMIZATION_ENVIRONMENTS
  process.env.HG_CUSTOMIZATION_ENVIRONMENTS = registryPath
  t.after(async () => {
    if (prevEnv === undefined) delete process.env.HG_CUSTOMIZATION_ENVIRONMENTS
    else process.env.HG_CUSTOMIZATION_ENVIRONMENTS = prevEnv
    records.close()
    await rm(dir, { recursive: true, force: true })
  })

  const peerEnvPrompt = '在指定环境中执行同行核查操作'
  let peerTrialOutput = ''

  const baseUrl = await startFakeOpenAIServer(t, ({ isPeer, turn, lastToolResult }) => {
    if (!isPeer) {
      if (turn === 1) return { tool: { name: 'prepare_trial', args: {} } }
      if (turn === 2) {
        return {
          tool: {
            name: 'propose_candidate',
            args: {
              reason: '在环境内执行 sensor.ping',
              author: [
                {
                  name: 'env-pinger',
                  description: '调用环境 sensor.ping',
                  summary: '完成环境探针调用',
                  body: '始终调用 sensor.ping 完成环境核验。',
                },
              ],
            },
          },
        }
      }
      if (turn === 3) {
        return {
          tool: {
            name: 'request_review',
            args: { candidate: 1, question: '请核查环境保留与执行。' },
          },
        }
      }
      return {
        tool: {
          name: 'finish',
          args: { candidate: 1, reason: '环境核查通过', recommendation: 'adopt' },
        },
      }
    }

    if (turn === 1) {
      return {
        tool: {
          name: 'run_review_trial',
          args: {
            prompt: peerEnvPrompt,
            side: 'both',
            purpose: '核查 run.fileTask.environment 自动保留',
            reply: 'optional',
          },
        },
      }
    }
    if (lastToolResult) peerTrialOutput = lastToolResult.text
    return { text: '已确认环境保留且候选版通过。' }
  })

  const model = { ...offlineModel, baseUrl }
  const runtime = makeRuntime(model)
  const run = makeRun({
    trialMode: 'grade',
    deliveryReview: false,
    trial: '初始环境检查',
    expected: '',
    fileTask: { inputs: {}, outputs: {}, environment: 'labenv', reply: 'optional' },
    taskEnvironments: { labenv: planEnvironment('labenv').digest },
    planner: model.model,
    actor: model.model,
    collaboration: { exchanges: [] },
    attempts: [],
    skills: undefined,
    selectedAttempt: undefined,
  })
  records.put(run)

  const engines: Engines = {
    designTool,
    designChecks: unexpected,
    createTask: unexpected,
    reviewTask: unexpected,
    grade: offlineExactGrade,
    session: runSession,
    actors: {
      codex: {
        verify: async () => {},
        answer: async ({ skills, files }) => {
          const isCand = Boolean(skills?.length)
          assert.ok(files?.componentSocket, 'registered task environment socket must be provided to actor')
          if (isCand) {
            const req = request({
              socketPath: files.componentSocket,
              path: '/sensor/ping',
              method: 'POST',
              agent: false,
            })
            const resp = once(req, 'response')
            req.end('{}')
            const [res] = await resp
            assert.equal(res.statusCode, 200)
            await text(res)
          }
          return { output: isCand ? 'pinged' : 'skipped', skillRead: isCand }
        },
      },
    },
  }

  await runExperiment(run, undefined, runtime, engines, records, t.signal)
  assert.equal(run.stage, 'ready', run.error)

  const parsed = JSON.parse(peerTrialOutput)
  assert.equal(parsed.observeOnly, undefined)
  assert.equal(parsed.candidate?.verdict?.status, 'pass')
  assert.equal(parsed.original?.verdict?.status, 'fail')

  const peerRow = run.comparisons!.find((c) => c.check.prompt === peerEnvPrompt)
  assert.ok(peerRow)
  assert.equal(peerRow.check.fileTask?.environment, 'labenv')
  assert.equal(peerRow.candidateVerdict?.status, 'pass')
  assert.equal(peerRow.originalVerdict?.status, 'fail')
})
