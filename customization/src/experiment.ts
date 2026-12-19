import { randomUUID } from 'node:crypto'
import { attachTrialExecution, trialProgress, trialSignal } from './trial-control.ts'
import type { PlannerMetrics } from '../contract.ts'
import { EnvironmentPending, EnvironmentIntegrityError, runTask } from './environments/index.ts'
import { hasFileReference } from './file-contract.ts'
import { reservedMaterials } from './acceptance-materials.ts'
import { answerSides, openAnswers, outstandingControls, prepareSeal } from './acceptance-seal.ts'
import { recoverSubmission, verifySubmission } from './sealed-submission.ts'
import { DependencyError } from './dependency-runtime.ts'
import { ActorUnavailable, TrialFailure } from './trial-failure.ts'
import { canSupplement, inbox, readMessage, supplements } from './conversation.ts'
import { plannerSession } from './planner-checkpoint.ts'
import { publicAdvisory } from './planner-notices.ts'
import type { ProjectMessage } from './project-contract.ts'
import {
  answerModel, digest, execution, lockEnvironment, matchingAnswer, prepareExecution, priorSubmission, retriesExecution,
} from './execution.ts'
import { launcherFor } from './answer-runtimes.ts'
import { UnconfirmedArtifacts } from './unconfirmed-artifacts.ts'
import { currentActivity, observe, withActivity, type Progress } from './activity.ts'
import type { DeliverySummary } from './delivery-contract.ts'
import { finish } from './acceptance/decision/selection.ts'
import { applyDeliveryEvidence, beginDelivery, retryDeliverySummary } from './delivery-attempt.ts'
import { componentChanges } from './contrast.ts'
import { replayReport } from './contrast-repeats.ts'
import { preparation, verifyAcceptance } from './acceptance.ts'
import { sameCheck } from './evidence-overlap.ts'
import { assessCoverage } from './evidence.ts'
import { planProgress, plannedRepeats } from './case-plan.ts'
import { restoreTrialOrder } from './public-plan.ts'
import { coordinate } from './coordinator.ts'
import { CheckIssue, replayable, trials } from './trials.ts'
import { SubmissionIssue, type runSession } from './planner.ts'
import type { createTask, reviewTask } from './task-review.ts'
import type { Run, Activity, Answer, Comparison, Skill, Verdict } from '../contract.ts'
import { evaluateAnswers, prepareGrading, currentGrading, rebindVerdict } from './evaluation/engine.ts'
import { publicFiles } from './file-task.ts'
import { caseKey, stopClock, terminal, type Records } from './records.ts'
import type { Runtime } from './config.ts'
import type { AnswerAdapter } from './answer-adapters.ts'
import { publicResult } from './diagnosis.ts'
import { NeedsClarification, type designChecks, type grade } from './checks.ts'
import type { designTool } from './designer.ts'
import { harnessName, type Harness } from './harness.ts'
import { beginFinalReview, requestRevision } from './review-round.ts'
import { withoutComponent, validateComponents } from './components.ts'
import { components, originalSummary, resultSummary } from './decision.ts'

export type Engines = {
  respond?: typeof import('./planner.ts').requestDecision
  discoveryTransport?: typeof import('./discovery-http.ts').discoveryTransport
  planEvidence?: typeof import('./evidence.ts').planEvidence
  designChecks: typeof designChecks
  grade: typeof grade
  designTool: typeof designTool
  session: typeof runSession
  acceptanceSession?: typeof runSession
  createTask: typeof createTask
  reviewTask: typeof reviewTask
  actors: Partial<Record<Harness, AnswerAdapter>>
}

function safeError(error: unknown, runtime: Runtime) {
  if (
    error instanceof Error &&
    /[\u4e00-\u9fff]/.test(error.message) &&
    !('code' in error) &&
    !error.message.includes('\n') &&
    ![runtime.planner.apiKey, runtime.actor.apiKey].some((key) => key && error.message.includes(key))
  )
    return error.message
  return '该步骤未完成，请检查模型和运行环境后重试'
}

// The actor still runs for each combination. Reuse only the text judgment,
// leaving duration, component use and execution evidence on the new answer.
function publicVerdict(run: Run, row: Comparison, output: string) {
  if (
    row.kind !== 'development' ||
    row.check.fileTask ||
    row.error ||
    row.check.scoring?.criteria.some((c) => c.trace)
  )
    return
  if (!row.check.expected.trim() || !output.trim()) return
  const index = run.comparisons?.indexOf(row) ?? -1
  if (index < 0) return
  let result: { candidate: number; verdict: Verdict } | undefined
  for (const [i, attempt] of (run.attempts ?? []).entries()) {
    const prior = publicResult(attempt, row, index)
    if (
      !prior ||
      prior.error ||
      prior.candidate?.output !== output ||
      prior.grading?.version !== row.grading?.version
    )
      continue
    const verdict = prior.candidateVerdict
    if ((verdict?.status !== 'pass' && verdict?.status !== 'fail') || !verdict.reason?.trim()) continue
    // Conflicting legacy records require a fresh review.
    if (result && result.verdict.status !== verdict.status) return
    result ??= { candidate: i + 1, verdict }
  }
  return result
}

export async function runExperiment(
  run: Run,
  previous: Run | undefined,
  runtime: Runtime,
  engines: Engines,
  records: Records,
  signal: AbortSignal,
  advance?: (updates: ProjectMessage[]) => void,
) {
  const harness = run.harness ?? 'codex'
  const harnessBin = runtime.binaries?.[harness].get(run.harnessVersion)
  const { answer: answerWith, verify: verifyWith } = engines.actors[harness] ?? {}
  const label = harnessName(harness)
  let closed = false
  let delivering: DeliverySummary | undefined
  const publish = (result: DeliverySummary) => {
    run.decision = result.decision
    run.conclusion = result.conclusion
    run.limitations = result.limitations
  }
  const log = (
    role: Activity['role'],
    text: string,
    { zip, model, trace }: { zip?: Uint8Array; model?: Activity['model']; trace?: Activity['trace'] } = {},
  ) => {
    if (closed || (signal.aborted && !terminal(run.stage))) return
    run.updatedAt = Date.now()
    if (terminal(run.stage)) {
      stopClock(run, run.updatedAt)
      run.resumable =
        run.stage === 'paused' || (run.stage === 'failed' && run.rejectedGrading?.status !== 'invalid')
    }
    run.activities.push({
      at: run.updatedAt,
      role,
      text,
      ...(model && { model }),
      trace: {
        stage: run.stage,
        round: (run.rounds?.length ?? 0) + 1,
        ...(run.phase === 'packaging' && { work: 'delivery' }),
        ...currentActivity(),
        ...trace,
      },
    })
    try {
      if (trace?.operation || (trace?.state === 'completed' && trace.work === 'grading')) trialProgress()
      records.put(run, zip)
    } catch (error) {
      run.activities.pop()
      throw error
    }
    if (terminal(run.stage)) closed = true
  }
  const progress =
    (role: Activity['role']): Progress =>
    (text, trace) => {
      if (!terminal(run.stage) && !signal.aborted) log(role, text, { trace })
    }
  const request = {
    model: runtime.planner,
    signal,
    onMetrics: (update: Partial<PlannerMetrics>) => {
      const totals = (run.plannerMetrics ??= {
        requests: 0, requestBytes: 0, retries: 0, failures: 0, cacheRead: 0, cacheWrite: 0,
        missingUsage: 0, corrections: 0, compactions: 0, compactionFailures: 0,
      })
      for (const key of Object.keys(totals) as (keyof PlannerMetrics)[]) totals[key] += update[key] ?? 0
    },
    onUsage: ({ input, output }: { input: number; output: number }) => {
      const usage = (run.usage ??= { calls: 0, input: 0, output: 0 })
      const work = currentActivity()?.work ?? 'planner'
      const totals = (run.usageByWork ??= {})
      const part = (totals[work] ??= { calls: 0, input: 0, output: 0 })
      for (const item of [usage, part]) {
        item.calls++
        item.input += input
        item.output += output
      }
    },
  }
  const queueAdvisory = (message: ProjectMessage) => {
    message.revision = run.conversation!.revision
    if (canSupplement(run) && publicAdvisory(run, records, request.model.apiKey, message)) {
      message.delivery = 'pending'
      message.reply = '等待向本版本主 Agent 投递公开补充。'
    } else {
      message.delivery = 'superseded'
      message.state = 'answered'
      message.reply = '未转发这条说明。请仅补充公开背景，若需调整要求请明确说明。'
    }
  }
  const processMessages = async () => {
    signal.throwIfAborted()
    const changes: ProjectMessage[] = []
    // Process arrivals during this turn in order before committing a new
    // revision. Persist each decision so pause does not replay answered turns.
    for (;;) {
      const message = inbox(run).find((m) => !changes.includes(m))
      if (!message) break
      if (message.reply) {
        changes.push(message)
        continue
      }
      message.state = 'read'
      log('planner', '正在处理用户消息')
      const result = await readMessage(run, message, request, engines.respond)
      signal.throwIfAborted()
      message.reply = result.reply
      if (result.action === 'answer') message.state = 'answered'
      else if (result.action === 'supplement') queueAdvisory(message)
      else {
        changes.push(message)
        if (result.action === 'confirm') message.checkCriteria = true
      }
      const status = message.state === 'answered' ? '已回复用户' : '已记录需求变更'
      log('planner', message.delivery === 'pending' ? '已登记公开补充' : status)
    }
    if (changes.length) {
      if (!advance) throw new Error('等待服务为需求变更创建新版本。')
      advance(changes)
      closed = true
      signal.throwIfAborted()
    }
  }
  // Concurrent Pi reads share the same ordered inbox pass, including its
  // failure. No tool may commit a stale decision while steering is in flight.
  let processing: Promise<void> | undefined
  const checkpoint = async (): Promise<void | false> => {
    signal.throwIfAborted()
    while (processing || inbox(run).length) {
      processing ??= Promise.resolve()
        .then(processMessages)
        .finally(() => {
          processing = undefined
        })
      await processing
      signal.throwIfAborted()
    }
    if (supplements(run, 'pending').length) return false
  }
  const prior = components(previous)
  const contrast = !!(run.variant || run.omitSkill)
  const baseline = contrast ? prior : components(run.baselineId ? records.get(run.baselineId) : undefined)
  const target = (c: Comparison) => {
    // The coordinator may copy a public comparison, keeping its check.
    const index = run.comparisons?.findIndex((row) => row === c || row.check === c.check) ?? -1
    return {
      ...(index >= 0 && { caseNo: index + 1 }),
      candidate: run.selectedAttempt ?? 0,
    }
  }
  const grading = {
    ...request,
    grade: engines.grade,
    get signal() { return trialSignal(request.signal) },
    get receipts() { return run.executionHistory },
  }
  const ensurePlan = async (c: Comparison) => {
    const record = await prepareGrading(c, grading)
    if (record.status !== 'validated') throw new Error(record.reason ?? '评分方案未通过验证。')
    if ([c.originalVerdict, c.candidateVerdict].some((v) => v?.version && v.version !== record.version))
      throw new Error('已有成绩和评分版本不匹配，请重新复核。')
  }
  const receipts = new Map(run.executionHistory?.map((e) => [e.id, e]))
  const projectId = run.projectId ?? run.id
  const root = records.environmentRoot
  const ask = async (c: Comparison, side: 'original' | 'candidate', skills: Skill[], fresh = false) => {
    const signal = trialSignal(request.signal)
    signal.throwIfAborted()
    await ensurePlan(c)
    signal.throwIfAborted()
    const start = Date.now()
    // The answering process only sees the public task, never the expected answer or project notes.
    const { ticket, plan, error: preflight } = prepareExecution(run, runtime, c, side, skills)
    const history = (run.executionHistory ??= [])
    const saved = receipts.get(c.executionIds?.[side] ?? '')
    const register = (bind = true) => {
      history.push(ticket)
      attachTrialExecution(ticket)
      receipts.set(ticket.id, ticket)
      if (bind) c.executionIds = { ...c.executionIds, [side]: ticket.id }
    }
    if (saved && retriesExecution(saved, ticket)) ticket.retryOf = saved.id
    if (preflight) {
      ticket.reason = '执行前检查未通过，未启动答题底座。' + safeError(preflight, runtime)
      // Do not displace a previous submission or an interrupted external call
      // with an attempt that never reached the environment.
      register(!c[side] && saved?.status !== 'interrupted')
      log(side, '执行前依赖检查未通过，已保留诊断记录。', {
        trace: { work: 'answer', ...target(c), state: 'failed' },
      })
      if (preflight instanceof DependencyError && c.kind === 'development' && run.phase === 'agent')
        throw new TrialFailure(ticket.reason, ticket.id)
      throw preflight
    }
    if (c[side] && matchingAnswer(saved, ticket, c[side])) {
      verifySubmission(root, projectId, saved!, c[side])
      attachTrialExecution(saved!)
      log(side, '继续使用已保存的答卷', { trace: { work: 'answer', ...target(c), state: 'resumed' } })
      return c[side]
    }
    if (c[side]) {
      delete c[side]
      delete c[side === 'original' ? 'originalVerdict' : 'candidateVerdict']
    }
    delete c.error
    if (!answerWith) throw new Error('答题底座尚未安装')
    const sameSlot = saved && saved.side === side && saved.version === ticket.version &&
      saved.scope === ticket.scope && (saved.status === 'interrupted' || (saved.status === 'failed' && !!saved.taskEnvironment))
    // Consult the journal before allocating a replacement. An unknown dispatch
    // must remain discoverable even if the operator resumes more than once.
    const recovered = sameSlot ? recoverSubmission(root, projectId, saved) : undefined
    if (sameSlot) ticket.retryOf = saved.id
    register()
    const complete = (result: Answer, status: 'reused' | 'completed') => {
      ticket.status = status
      ticket.endedAt = Date.now()
      ticket.answerDigest = digest(result)
      if (c.seal) c.seal.durations[side] = result.durationMs
      else c[side] = result
      if (c === run.comparisons?.[0]) run[side] = result
    }
    if (saved && recovered) {
      ticket.reusedFrom = { runId: run.id, id: saved.id }
      ticket.receipt = recovered.receipt
      complete(recovered.answer, 'reused')
      log(side, '核对任务环境后收回已封存的答卷，未重新执行。')
      return c[side]!
    }
    const prior = fresh ? undefined : priorSubmission(run, previous, c, ticket)
    if (prior && previous) {
      const source = previous.executionHistory?.find((entry) => entry.id === prior.id)!
      verifySubmission(root, projectId, source, prior.answer)
      ticket.receipt = source.receipt
      ticket.reusedFrom = { runId: previous.id, id: prior.id }
      complete(structuredClone(prior.answer), 'reused')
      log(side, '公开任务、答题环境与组件一致，沿用原答卷，按本版要求核对。')
      return c[side]!
    }
    // The first notification persists the running ticket. Bind its span before
    // that commit, so clients reopening the run can see operations immediately.
    ticket.operationId = randomUUID()
    return observe(
      progress(side),
      { work: 'answer', ...target(c), operationId: ticket.operationId },
      c.kind === 'validation' ? '执行独立验收用例' : '执行用例',
      async () => {
        const span = currentActivity()!
        let answer
        try {
          signal.throwIfAborted()
          const result = await runTask({
            plan,
            onComponent: (text, trace) => {
              const { operation, ...event } = trace ?? {}
              progress(side)(text, { ...span, ...event, parentId: span.operationId,
                ...(ticket.scope === 'development' && operation && { operation }) })
            },
            root, projectId, operationId: ticket.id, attemptId: ticket.id,
            version: ticket.version, prompt: c.check.prompt, files: publicFiles(c.check), signal,
            service: c.check.fileTask?.service,
          }, ({ prompt, files }) => answerWith({
            files,
            model: answerModel(run, runtime),
            prompt,
            dependencySha256: ticket.dependencies?.sha256,
            skills,
            harnessBin,
            harnessVersion: run.harnessVersion,
            launcher: launcherFor(runtime, harness, run.harnessVersion),
            signal,
            onTrace: (trace) => {
              ticket.trace = trace
            },
            onActivity: (text, request) =>
              progress(side)(text, {
                ...span,
                ...(request?.operationId && { parentId: span.operationId }),
                ...request,
              }),
          }))
          ticket.receipt = result.receipt
          answer = result.answer
          signal.throwIfAborted()
        } catch (error) {
          ticket.status = signal.aborted ? 'interrupted' : 'failed'
          ticket.endedAt = Date.now()
          const cause = error instanceof ActorUnavailable ? error.cause : error
          ticket.failureOrigin = signal.aborted ? 'cancelled'
            : cause instanceof DependencyError ? 'candidate'
            : error instanceof ActorUnavailable ? 'platform' : 'unknown'
          if (cause instanceof UnconfirmedArtifacts) ticket.unconfirmed = cause.files
          if (answer) {
            ticket.late = { ...answer, durationMs: Date.now() - start }
            ticket.answerDigest = digest(ticket.late)
          }
          ticket.reason = signal.aborted ? '执行中断，未采纳本次结果。' : safeError(error, runtime)
          if (
            !(error instanceof ActorUnavailable || error instanceof EnvironmentIntegrityError || error instanceof EnvironmentPending) &&
            !signal.aborted &&
            c.kind === 'development' &&
            run.phase === 'agent'
          ) {
            throw new TrialFailure(ticket.reason, ticket.id)
          }
          throw error
        }
        const result: Answer = { ...answer, durationMs: Date.now() - start }
        complete(result, 'completed')
        log(
          side,
          !c.check.fileTask && !answer.output.trim()
            ? '底座已完成，未提交回答正文'
            : c.kind === 'validation'
              ? '已收到验收任务的回答'
              : '已收到「' + c.check.label + '」的回答',
        )
        return result
      },
    )
  }
  const evaluate = async (c: Comparison, sides: ('candidate' | 'original')[]) => {
    const signal = trialSignal(request.signal)
    signal.throwIfAborted()
    sides = sides.filter((side) => !c[side === 'candidate' ? 'candidateVerdict' : 'originalVerdict'])
    if (!sides.length) return
    if (
      run.policy === 'trial' &&
      !c.check.expected &&
      !c.check.scoring &&
      !hasFileReference(c.check.fileTask)
    ) {
      for (const side of sides)
        c[side === 'candidate' ? 'candidateVerdict' : 'originalVerdict'] = {
          status: 'uncertain',
          ungraded: true,
          reason: '未提供判据，仅展示实际输出。',
        }
      log('reviewer', '仅展示实际输出，跳过评分')
      return
    }
    await observe(
      progress('reviewer'),
      { work: 'grading', ...target(c) },
      c.check.fileTask?.environment ? '核对任务环境记录与交付结果' : c.check.fileTask?.service ? '核对服务操作记录与交付结果' : c.check.scoring
        ? '按已验证的评分方案逐项核对'
        : c.check.fileTask
          ? '核对交付文件的路径和内容'
          : c.check.match === 'exact'
            ? '按预先给出的答案逐字核对'
            : c.kind === 'validation'
              ? '独立评审正在核对匿名答卷'
              : '独立评审正在核对「' + c.check.label + '」的匿名回答',
      async () => {
        const grades = await evaluateAnswers(c, sides, grading)
        signal.throwIfAborted()
        for (const [i, side] of sides.entries()) {
          const verdict = grades[i]
          if (!verdict) throw new Error('未收到完整的检查结果')
          c[side === 'candidate' ? 'candidateVerdict' : 'originalVerdict'] = verdict
        }
        log('reviewer', c.kind === 'validation' ? '已核对验收答卷' : '已核对「' + c.check.label + '」')
      },
    )
  }
  const compare = async (c: Comparison, skills: Skill[]) => {
    await ensurePlan(c)
    if (c.candidateOnly && !contrast && run.policy !== 'repair') {
      await ask(c, 'candidate', skills)
      await evaluate(c, ['candidate'])
      return
    }
    const results = await Promise.allSettled([ask(c, 'original', baseline), ask(c, 'candidate', skills)])
    signal.throwIfAborted()
    for (const result of results)
      if (result.status === 'rejected' && result.reason instanceof ActorUnavailable) throw result.reason
    const errors = results.flatMap((r, i) =>
      r.status === 'rejected' ? [(i ? '定制版' : '原版') + '试用失败。' + safeError(r.reason, runtime)] : [],
    )
    if (errors.length) {
      c.error = errors.join(' ')
      throw new Error(c.error)
    }
    await evaluate(c, ['original', 'candidate'])
  }
  const assign = (skills: Skill[]) => {
    validateComponents(skills, run.harness)
    run.skills = skills
    run.skill = skills[0]
  }
  try {
    signal.throwIfAborted()
    if (!verifyWith || !answerWith || (runtime.binaries && !harnessBin))
      throw new Error('所选 ' + label + ' 答题版本不可用，请检查安装记录。')
    lockEnvironment(run, runtime)
    // Even after a worker restart, verify already-graded rows before any
    // verdict can bypass ask(). Never patch a frozen comparison in place.
    const savedIssue = (row: Comparison, skills: Skill[]) => {
      if (!row.originalVerdict && !row.candidateVerdict) return
      for (const side of ['original', 'candidate'] as const) {
        if (!row[side === 'original' ? 'originalVerdict' : 'candidateVerdict']) continue
        const saved = receipts.get(row.executionIds?.[side] ?? '')
        if (!saved) return '已评分答卷缺少执行回执，请另开版本核对。'
        const check = execution(
          { ...run, phase: 'evaluation' },
          runtime,
          row,
          side,
          side === 'original' ? baseline : skills,
        )
        if (!matchingAnswer(saved, check, row[side]))
          return '已评分答卷、组件或执行环境与留存回执不一致，请恢复原环境或另开版本。'
        if (row[side]) verifySubmission(root, projectId, saved, row[side])
      }
      if (
        !currentGrading(row, grading) ||
        [row.originalVerdict, row.candidateVerdict].some(
          (v) => v?.version && v.version !== row.grading?.version,
        )
      )
        return '已有成绩和评分版本不匹配，请重新复核。'
    }
    if (run.phase === 'agent') restoreTrialOrder(run)
    const comparisons = run.comparisons ?? []
    const used = new Set(comparisons.flatMap(row => Object.values(row.executionIds ?? {})))
    for (const row of comparisons) {
      const issue = savedIssue(row, run.skills ?? [])
      if (issue) throw new Error(issue)
      for (const repeat of row.repetitions ?? []) {
        const id = repeat.executionIds?.[run.skills ? 'candidate' : 'original']
        if (!sameCheck(row, repeat) || repeat.kind !== row.kind || (id && used.has(id)))
          throw new Error('复测任务、评分规则或执行记录不匹配。')
        if (id) used.add(id)
        const issue = savedIssue(repeat, run.skills ?? [])
        if (issue) throw new Error(issue)
      }
    }
    if (run.phase === 'agent')
      for (const attempt of run.attempts ?? []) {
        for (const [index, row] of comparisons.entries()) {
          const saved = publicResult(attempt, row, index)
          // An unselected candidate cannot veto recovery. Keep its old row
          // for inspection while excluding it from active evidence and reuse.
          if (saved) {
            const issue = savedIssue(saved, attempt.skills)
            if (issue) saved.error = issue
          }
        }
      }
    if (run.baselineId && !baseline.length) throw new Error('起始版本已不可用')
    if (baseline.length) validateComponents(baseline, run.harness)
    for (const job of run.researchJobs ?? [])
      if (job.status === 'running') {
        job.status = 'cancelled'
        job.endedAt = Date.now()
      }
    run.stage = 'planning'
    // A pause can span changes to which material is reserved. Recheck pending
    // messages before any tool is gated on a receipt we cannot safely obtain.
    for (const message of supplements(run, 'pending')) queueAdvisory(message)
    if (inbox(run).length) await checkpoint()
    const tasks = trials(
      run,
      previous,
      records,
      engines,
      request,
      progress('reviewer'),
    )
    const original = async (c: Comparison) => {
      await ask(c, 'original', baseline)
      await evaluate(c, ['original'])
    }
    // Stability checks deliberately request a new answer. Resume only the
    // exact interrupted slot. Neither a parent submission nor another repeat
    // substitutes for a fresh execution of this version.
    const measure = async (row: Comparison) => {
      if (row.kind === 'validation' && run.acceptance?.risks?.length &&
          !row.originalVerdict && !row.candidateVerdict) {
        await ensurePlan(row)
        const seal = prepareSeal(run, row)
        if (seal) {
          for (const side of answerSides(run, row)) {
            if (seal.durations[side] !== undefined) continue
            await ask(row, side, side === 'candidate' ? run.skills! : baseline, true)
          }
          if (outstandingControls(row, run.acceptance).length) {
            log('reviewer', '答卷已封存，等待补齐对照后再评分。不向验题会话展示答卷。')
            return
          }
          openAnswers(run, row, root, receipts)
          log('reviewer', '对照已核实，按锁定的评分版本核对原答卷。')
        }
      }
      const needsOriginal = !row.originalVerdict && !(run.skills && row.candidateOnly)
      if (needsOriginal || (run.skills && !row.candidateVerdict)) {
        if (row.source === 'history') log('reviewer', '复测历史案例，单独记录回归结果。')
        if (run.skills) await compare(row, run.skills)
        else await original(row)
      }
      if (!row.planId || row.source === 'history') return
      const plan = row.kind === 'validation' ? run.acceptance?.casePlan : run.trialPlan
      const planned = plannedRepeats(plan?.items.find(item => item.id === row.planId), row,
        row.kind === 'validation' ? run.acceptance : undefined)
      const count = row.kind === 'validation' ? Math.max(planned, row.repeatRequests?.at(-1)?.total ?? 0) : planned
      if (!count) return
      const side = run.skills ? 'candidate' : 'original'
      const repetitions = (row.repetitions ??= [])
      for (let i = 0; i < count; i++) {
        if (inbox(run).length) await checkpoint()
        signal.throwIfAborted()
        const repeat = (repetitions[i] ??= {
          kind: row.kind, source: row.source, check: row.check, review: row.review, grading: row.grading,
        })
        if (repeat[run.skills ? 'candidateVerdict' : 'originalVerdict']) {
          const issue = savedIssue(repeat, run.skills ?? [])
          if (issue || !sameCheck(row, repeat)) throw new Error(issue ?? '复测任务与锁定的题目不匹配。')
          continue
        }
        log('reviewer', '复测选定版本在同一输入上的稳定性（' + (i + 1) + '/' + count + '）')
        await ask(repeat, side, run.skills ?? baseline, true)
        await evaluate(repeat, [side])
      }
    }
    const candidate = async (c: Comparison, skills: Skill[]) => {
      const result = await ask(c, 'candidate', skills)
      trialSignal(signal).throwIfAborted()
      if (
        !c.check.fileTask &&
        !c.check.scoring?.criteria.some((m) => m.trace) &&
        c.original?.output === result.output &&
        c.originalVerdict &&
        c.originalVerdict.version === c.grading?.version
      ) {
        c.candidateVerdict = rebindVerdict(c, 'candidate', c.originalVerdict, grading)
        log('reviewer', '与起始版答卷相同，沿用核对结果。', {
          trace: { ...target(c), work: 'grading', reusedFrom: 0 },
        })
        return
      }
      const prior = publicVerdict(run, c, result.output)
      if (!prior) return evaluate(c, ['candidate'])
      c.candidateVerdict = rebindVerdict(c, 'candidate', prior.verdict, grading)
      log('reviewer', '同一公开案例的回答与候选 ' + prior.candidate + ' 完全一致，沿用该次核对结果。', {
        trace: { ...target(c), work: 'grading', reusedFrom: prior.candidate },
      })
    }
    const deadline = run.deadlineAt
    const acceptance =
      !contrast && (run.policy ?? 'independent') === 'independent' && engines.acceptanceSession
        ? {
            run,
            records,
            session: plannerSession(run, records, 'acceptance', engines.acceptanceSession),
            environmentRoot: root,
            readOriginal: (catalogId: string) => records.savedComponent(run.id, catalogId),
            deadline,
            request,
            baseline,
            log: progress('reviewer'),
          }
        : undefined
    for (;;) {
      const helper = acceptance && run.phase !== 'packaging' &&
        (run.phase !== 'evaluation' || run.pendingSelection !== undefined) ? preparation(acceptance) : undefined
      try {
        // A direct replay has no author and cannot silently change the combination.
        if (run.phase !== 'evaluation' && run.phase !== 'packaging') {
          if (run.reuseSkill) {
            if (run.variant && !run.skills?.length) throw new Error('缺少已锁定的组件版本')
            assign(
              run.skills ??
                (run.omitSkill
                  ? withoutComponent(prior, run.omitSkill, run.harness, run.pruneUnusedTools)
                  : prior),
            )
            const reason = contrast
              ? '使用相同的底座和案例对照组件调整前后的表现'
              : '沿用上次的插件，使用本次输入重新对照'
            log('service', reason)
            if (contrast) {
              if (!previous?.comparisons?.length) throw new Error('没有可复测的案例')
              run.protocol = previous.protocol
              run.comparisons = previous.comparisons
                .map(replayable)
                .filter((c) => !!c)
                .map(({ check, kind, review }, i) => ({
                  kind: i === 0 ? 'ablation' : kind,
                  check,
                  review,
                  source: 'history',
                }))
            } else {
              const first = run.comparisons?.[0] ?? (await tasks.trial())
              run.comparisons = [first]
              run.pendingSelection = 1
            }
            run.stage = 'comparing'
            run.attempts!.push({
              reason,
              changes: componentChanges(prior, run.skills!).map(
                (change) => (change.action === 'remove' ? '移除 ' : '替换 ') + change.name,
              ),
              skills: run.skills!,
            })
            run.selectedAttempt = 1
            run.phase = 'evaluation'
            log('service', '已锁定对照组合及案例')
          } else {
            log('planner', '主 Agent 正在分析需求并选择下一步')
            run.comparisons = await withActivity({ work: 'planner' }, () =>
              coordinate({
                checkpoint,
                preparePlan: ensurePlan,
                acceptanceTools: helper?.tools,
                run,
                previous,
                engines: { ...engines, session: plannerSession(run, records, 'author', engines.session) },
                request,
                records,
                tasks,
                original,
                candidate,
                log: (text, model) => log('planner', text, { model }),
                deadline,
              }),
            )
          }
        }
        if (run.pendingSelection !== undefined) {
          // An interrupted handoff resumes here without another turn of the author.
          if ((run.selectedAttempt ?? 0) !== run.pendingSelection || !run.comparisons?.length)
            throw new Error('待验收的版本与试用记录不一致。')
          signal.throwIfAborted()
          if (inbox(run).length) await checkpoint()
          await helper?.beforeChecks()
          if (run.acceptance) reservedMaterials(run, run.acceptance)
          const publicChecks = [...run.comparisons, ...(run.unmeasuredProbes ?? [])].map(c => c.check)
          let held: Comparison[]
          try {
            held = await withActivity({ work: 'acceptance', candidate: run.pendingSelection }, () =>
              tasks.validation([...publicChecks, ...tasks.history], run.pendingSelection))
          } catch (error) {
            signal.throwIfAborted()
            if (!(error instanceof CheckIssue || error instanceof SubmissionIssue)) throw error
            // Non-interactive embedders have no private tools to repair a review.
            // Do not quote an evaluator error in the author session or the UI.
            run.stage = 'paused'
            run.error = '独立验题尚未完成，已保留选版。可恢复后继续核对。'
            log('reviewer', run.error)
            return
          }
          signal.throwIfAborted()
          run.comparisons.push(...held)
          delete run.pendingSelection
          delete run.reservedChecks
          if (!run.pendingReviews?.length) delete run.reservedDrafts
          log('reviewer', run.pendingReviews?.length
            ? '已保留通过的任务，部分预留题需要在验收区继续核对。'
            : '已完成选版交接，开始核对验收任务。')
        }
      } finally {
        await helper?.close()
      }
      signal.throwIfAborted()
      if (inbox(run).length) await checkpoint()
      if (!run.comparisons?.length) throw new Error('未找到本次锁定的验收案例')
      if (!contrast && run.phase !== 'packaging') {
        const prompts = new Set(run.comparisons.map((c) => caseKey(c.check.prompt, c.check.fileTask)))
        for (const { check, review } of tasks.regressions) {
          if (prompts.has(caseKey(check.prompt, check.fileTask))) continue
          run.comparisons.push({ kind: 'regression', source: 'history', check, ...(review && { review }) })
        }
      }
      if (run.phase === 'packaging') break
      run.stage = 'validating'
      run.phase = 'evaluation'
      log('service', run.policy === 'trial' ? '已锁定试用结果' : '已锁定方案，核对剩余案例')
      for (const c of run.comparisons) {
        if (inbox(run).length) await checkpoint()
        await measure(c)
      }
      if (run.trialPlan)
        run.trialPlan.progress = planProgress(run.trialPlan, run.comparisons, run.selectedAttempt ?? 0)
      if (inbox(run).length) await checkpoint()
      if (acceptance) {
        run.nextAction = { action: 'collect_evidence', owner: 'evaluator', reason: '独立核对所选版本的表现与未验证范围。' }
        await verifyAcceptance(acceptance, {
          checkIndependent: tasks.checkIndependent,
          reviewReserved: tasks.reviewReserved,
          grading: { ...request, grade: engines.grade },
          execute: measure,
        })
        signal.throwIfAborted()
      }
      while (inbox(run).length) await checkpoint()
      if (beginFinalReview(run)) {
        run.nextAction = { action: 'collect_evidence', owner: 'evaluator', reason: '诊断完成，使用未参与选版的新输入终审。' }
        log('reviewer', run.nextAction.reason)
        continue
      }
      if (!requestRevision(run, records)) break
      run.nextAction = { action: 'improve', owner: 'author', reason: '根据已确认的缺陷重新判断改进方向。' }
      log('planner', run.rounds!.at(-1)!.feedback + '主 Agent 正在结合公开案例重新判断。')
    }
    delete run.nextAction
    const savedDelivery = retryDeliverySummary(run)
    if (!savedDelivery && run.reuseSkill && run.attempts?.[0]) {
      if (contrast)
        run.contrasts = [{ candidate: 1, report: replayReport(run, prior, records.replayHistory(run)) }]
      const dev = run.comparisons[0]
      Object.assign(run.attempts[0], { answer: dev.candidate, verdict: dev.candidateVerdict })
    }
    if (!savedDelivery && !acceptance) run.coverage = assessCoverage(run)
    if (!run.skills) {
      const summary = originalSummary(run.comparisons, run.policy, run.coverage, run)
      run.assessment = summary.assessment
      run.decision = summary.decision
      run.limitations = summary.limitations
      run.conclusion = summary.conclusion
      run.stage = 'unchanged'
      log('service', run.conclusion)
      return
    }
    if (savedDelivery) {
      delivering = savedDelivery
    } else {
      const summary = resultSummary(run.comparisons, run.policy, run.coverage, {
        baseline,
        candidate: run.skills,
      }, run)
      run.assessment = summary.assessment
      delivering = summary
    }
    publish(applyDeliveryEvidence(run, delivering))
    run.stage = 'packaging'
    run.phase = 'packaging'
    run.nextAction = { action: 'deliver', owner: 'service', reason: '重装并验证受测版本的交付包。' }
    const deliver = beginDelivery(run, delivering, runtime, root)
    const archive = await observe(
      progress('service'),
      { work: 'delivery', candidate: run.selectedAttempt },
      '从 ZIP 重装全部组件，核对 ' + label + ' 版本和启用位置',
      () =>
        deliver({
          signal,
          harnessBin,
          verify: verifyWith,
          ask,
          evaluate,
          log: (text) => log('service', text),
        }),
    )
    signal.throwIfAborted()
    while (inbox(run).length) await checkpoint()
    publish(applyDeliveryEvidence(run, delivering))
    delete run.nextAction
    if (run.assessment && run.decision !== 'alternatives') {
      run.assessment.next = finish(run.delivery?.counterevidence?.length
        ? '重装复测中出现过失败，已保留各次结果。'
        : run.delivery?.status === 'unverified' ? '已保存交付包，部分交付检查未能核实。' : '交付检查完成，可以查看结果。')
    }
    run.stage = 'ready'
    run.downloadUrl = '/api/customization/runs/' + run.id + '/download'
    run.restored = true
    log('service', run.delivery?.status === 'unverified'
      ? '已保存交付包，部分检查未能核实。' : '重装检查通过，已保存本次对照与交付包', { zip: archive })
  } catch (error) {
    if (closed && run.conversation?.nextRunId) return
    // A message may have arrived during the model turn that requested clarification.
    if (!signal.aborted && error instanceof NeedsClarification && inbox(run).length) {
      try {
        while (inbox(run).length) await checkpoint()
      } catch (pendingError) {
        if (closed && run.conversation?.nextRunId) return
        error = pendingError
      }
    }
    if (!signal.aborted && error instanceof NeedsClarification && !inbox(run).length) {
      run.stage = 'waiting'
      run.question = error.message
      run.decision = 'clarify'
      run.nextAction = { action: 'ask_user', owner: 'user', reason: '需要确认影响定制结果的用户要求。' }
      log('planner', run.question)
      return
    }
    const timedOut = signal.aborted && signal.reason?.name === 'TimeoutError'
    const paused = signal.aborted ? signal.reason?.name === 'PauseError' : error instanceof ActorUnavailable || error instanceof EnvironmentPending
    run.stage = paused ? 'paused' : signal.aborted && !timedOut ? 'cancelled' : 'failed'
    if (timedOut) {
      const limit =
        run.deadlineAt != null && run.resumedAt != null
          ? ' ' + (run.deadlineAt - run.resumedAt) / 1000 + ' 秒'
          : ''
      run.error = '本次执行已达到服务端设置的' + limit + '时限。已保留进度，继续运行时重新计时。'
    }
    if (!signal.aborted) run.error = safeError(error, runtime)
    delete run.downloadUrl
    delete run.restored
    if (run.phase === 'packaging' && run.delivery && (delivering || retryDeliverySummary(run))) {
      run.delivery.status = paused || signal.aborted ? 'interrupted' : 'failed'
      run.delivery.error = run.error ?? '交付已中断，验收结果保留。'
      publish(applyDeliveryEvidence(run, delivering ?? retryDeliverySummary(run)!))
      run.nextAction = run.stage === 'cancelled' ? finish('交付已取消。')
        : { action: 'repair_execution', owner: 'service', reason: '保留验收结论，恢复时只重试交付。' }
      if (run.assessment) run.assessment.next = run.nextAction
    } else {
      delete run.nextAction
      delete run.decision
      delete run.conclusion
    }
    log(
      'service',
      run.error || (paused ? '已暂停，继续时接着处理未完成的步骤' : '本次定制已停止，已保留完成的步骤'),
    )
  }
}
