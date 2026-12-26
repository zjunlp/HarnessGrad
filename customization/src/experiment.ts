import { isDeepStrictEqual } from 'node:util'
import { needsDeliveryReview } from './review-policy.ts'
import { ensureCaseId, issuePublicCase } from './public-cases.ts'
import { describeChoices, selectionFor } from './field/choice-contract.ts'
import { comparisonCaseId, projectRunOpinions } from './opinions.ts'
import { bindComparisonSample } from './sample-operations.ts'
import { candidateResults, reviewedPairsLimit } from './delivery-field.ts'
import { hasServiceChecks } from './service-contract.ts'
import { summarizeField } from './field/session.ts'
import { randomUUID } from 'node:crypto'
import { experimentScheduler, runCases } from './experiment-scheduler.ts'
import { attachTrialExecution, trialProgress, trialSignal } from './trial-control.ts'
import type { PlannerMetrics, PublicObservation } from '../contract.ts'
import { checkPairWrites, EnvironmentPending, EnvironmentIntegrityError, runTask } from './environments/index.ts'
import { hasFileReference } from './file-contract.ts'
import { gradingActivity } from './grading-activity.ts'
import {
  checkInstallationDispatch,
  recoverSubmission,
  resolveComparisonReceipt,
  type ResolvedComparisonReceipt,
  verifySubmission,
} from './sealed-submission.ts'
import { DependencyError } from './dependency-runtime.ts'
import { ActorUnavailable, TrialFailure } from './trial-failure.ts'
import { lockClosingCutoff, syncConversationMessages } from './conversation.ts'
import {
  canCallModelDestination,
  canDeliverRun,
  canSelfDownload,
  effectiveOutboundPolicy,
  isMaterialGroupRevokedLive,
  isRootDevelopmentRevoked,
  isSharedMaterialRevoked,
  isSnapshotArchived,
  resolveComparisonSource,
} from './controls.ts'
import type { Runner } from './acceptance-contract.ts'
import { authorizedReview } from './knowledge.ts'
import { runUserVerification } from './user-verification.ts'
import {
  caseKey,
  isStorageError,
  StaleEpochError,
  stopClock,
  StorageUnavailableError,
  terminal,
  type Records,
} from './records.ts'
import { plannerSession } from './planner-checkpoint.ts'
import { PlannerAccessChanged } from './planner-tools.ts'
import type { Execution, ProjectMessage } from './project-contract.ts'
import type { PeerTrialRequest, PeerTrialResult } from './cooperation-review.ts'
import {
  answerModel, digest, execution, executionReuseConditions, lockEnvironment, matchingAnswer, matchingSubmission,
  prepareExecution, priorSubmission, retriesExecution,
} from './execution.ts'
import { launcherFor } from './answer-runtimes.ts'
import { UnconfirmedArtifacts } from './unconfirmed-artifacts.ts'
import { currentActivity, observe, withActivity, type Progress } from './activity.ts'
import { type DeliverySummary } from './delivery-contract.ts'
import { finish } from './acceptance/decision/selection.ts'
import { applyDeliveryEvidence, beginDelivery, retryDeliverySummary } from './delivery-attempt.ts'
import { searchSkills } from './catalog.ts'
import { RunCatalog } from './run-catalog.ts'
import { componentChanges, lockedReplay } from './contrast.ts'
import { replayReport } from './contrast-repeats.ts'
import { verifyAcceptance } from './acceptance.ts'
import { sameCheck } from './evidence-overlap.ts'
import { planProgress, plannedRepeats } from './case-plan.ts'
import { repeatTargets } from './repeat-plan.ts'
import { restoreTrialOrder } from './public-plan.ts'
import { coordinate } from './coordinator.ts'
import { CheckIssue, contrastRows, createDirectComparison, hasObservedSide, trials, trialSpecificationDifferences } from './trials.ts'
import { checkProbeInput } from './field/probes-privacy.ts'
import { privateContent } from './planner-data.ts'
import { researchSecret } from './research-privacy.ts'
import { PlannerStalled, SubmissionIssue, runSession } from './planner.ts'
import type { createTask, reviewTask } from './task-review.ts'
import type { Run, Activity, Answer, Comparison, Skill, Verdict } from '../contract.ts'
import { evaluateAnswers, prepareGrading, currentGrading, rebindVerdict } from './evaluation/engine.ts'
import { publicFiles } from './file-task.ts'
import type { Runtime } from './config.ts'
import type { AnswerAdapter } from './answer-adapters.ts'
import { publicResult } from './diagnosis.ts'
import { NeedsClarification, type designChecks, type grade } from './checks.ts'
import type { designTool } from './designer.ts'
import { harnessName, type Harness } from './harness.ts'
import { validateComponents } from './components.ts'
import { components, originalSummary, resultSummary } from './decision.ts'

export type Engines = {
  discoveryTransport?: typeof import('./discovery-http.ts').discoveryTransport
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

function blankCaseTemplate(source: Comparison): Comparison {
  const {
    candidate: _candidate,
    candidateVerdict: _candidateVerdict,
    original: _original,
    originalVerdict: _originalVerdict,
    executionIds: _executionIds,
    reusedExecutions: _reusedExecutions,
    repetitions: _repetitions,
    error: _error,
    ...rest
  } = source
  return { ...rest }
}

function publicVerdict(run: Run, row: Comparison, output: string) {
  if (
    row.kind !== 'development' ||
    row.check.fileTask ||
    row.error ||
    row.check.scoring?.criteria.some((c) => c.trace)
  )
    return
  if (!row.check.expected.trim() || !output.trim()) return
  const targetId = comparisonCaseId(row)
  const inRoster = Boolean(
    run.comparisons?.some((item) => item === row || (targetId && comparisonCaseId(item) === targetId)),
  )
  if (!inRoster) return
  let result: { candidate: number; verdict: Verdict; executionId?: string; sourceRunId?: string } | undefined
  for (const [i, attempt] of (run.attempts ?? []).entries()) {
    const prior = publicResult(attempt, row)
    if (
      !prior ||
      prior === row ||
      prior.error ||
      prior.candidate?.output !== output ||
      prior.grading?.version !== row.grading?.version
    )
      continue
    const verdict = prior.candidateVerdict
    if ((verdict?.status !== 'pass' && verdict?.status !== 'fail') || !verdict.reason?.trim()) continue
    if (result && result.verdict.status !== verdict.status) return
    result ??= {
      candidate: i + 1,
      verdict,
      executionId: prior.executionIds?.candidate ?? verdict.binding?.executionId,
      sourceRunId: prior.reusedExecutions?.candidate?.sourceRunId,
    }
  }
  return result
}

function isAbortError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === 'AbortError' ||
      error.name === 'TimeoutError' ||
      error.name === 'PauseError' ||
      error.name === 'RevisionError')
  )
}

function isPersistenceError(error: unknown): boolean {
  return error instanceof StorageUnavailableError || isStorageError(error)
}

function toStorageError(error: unknown): StorageUnavailableError {
  if (error instanceof StorageUnavailableError) return error
  const detail = error instanceof Error && error.message ? error.message : '数据库持久化失败'
  return new StorageUnavailableError(`运行状态写入数据库失败，当前状态未确认：${detail}`, error)
}

function projectDeliverySummary(
  run: Run,
  saved: DeliverySummary,
  records: Records,
  runtime: Runtime,
): DeliverySummary {
  const retryableDelivery =
    run.delivery && ['running', 'interrupted', 'failed'].includes(run.delivery.status ?? '')
      ? { ...run.delivery, report: undefined }
      : run.delivery
  const projected = projectRunOpinions(
    { ...run, delivery: retryableDelivery, decision: saved.decision },
    records,
    runtime,
    { reader: 'delivery' },
  )
  const limitations = [...saved.limitations]
  if (saved.fieldResults && projected.choices) {
    const choices = projected.choices
    const decision = selectionFor(choices)
    const filtered = choices.reviewedPairs
      ? limitations
      : limitations.filter((item) => item !== reviewedPairsLimit)
    const mergedLimitations = [...new Set([...filtered, ...projected.limitations])]
    const changed =
      decision !== saved.decision ||
      !isDeepStrictEqual(choices, saved.fieldResults.choices) ||
      projected.opinions.some(
        (op) => op.source === 'field_finding' && (op.validity === 'withheld_access' || op.validity === 'invalidated'),
      )
    return {
      ...saved,
      decision,
      limitations: mergedLimitations,
      fieldResults: { ...saved.fieldResults, choices },
      conclusion: changed
        ? describeChoices(choices, true) + candidateResults(saved.fieldResults)
        : saved.conclusion,
    }
  }
  const decision =
    projected.decision === 'adopt' ||
    projected.decision === 'keep' ||
    projected.decision === 'alternatives' ||
    projected.decision === 'no_selection'
      ? projected.decision
      : saved.decision
  return {
    ...saved,
    decision,
    limitations: [...new Set([...limitations, ...projected.limitations])],
  }
}

function syncLiveControls(run: Run, records: Records) {
  const persisted = records.get(run.id)
  if (!persisted || persisted === run) return
  if (
    persisted.publicationBlocked &&
    (!run.publicationBlocked || persisted.publicationBlocked.at >= run.publicationBlocked.at)
  ) {
    run.publicationBlocked = structuredClone(persisted.publicationBlocked)
  }
  if (persisted.restoreContinuity && !run.restoreContinuity) {
    run.restoreContinuity = structuredClone(persisted.restoreContinuity)
  }
  if (persisted.revocationGeneration && persisted.revocationGeneration > (run.revocationGeneration ?? 0)) {
    run.revocationGeneration = persisted.revocationGeneration
  }
  if (persisted.conversation) {
    syncConversationMessages(run, persisted)
  }
  if (persisted.materialGroups?.length) {
    if (!run.materialGroups?.length) {
      run.materialGroups = structuredClone(persisted.materialGroups)
    } else {
      const byId = new Map(run.materialGroups.map((g) => [g.id, g]))
      for (const live of persisted.materialGroups) {
        const group = byId.get(live.id)
        if (!group) {
          const copy = structuredClone(live)
          run.materialGroups.push(copy)
          byId.set(live.id, copy)
          continue
        }
        if (live.revokedAt !== undefined && group.revokedAt === undefined) {
          group.revokedAt = live.revokedAt
          group.revokedReason = live.revokedReason
          group.allowOutboundSearch = false
          group.allowDistribution = false
        } else if (live.revokedAt !== undefined && live.revokedReason !== undefined && !group.revokedReason) {
          group.revokedReason = live.revokedReason
        }
        if (live.allowOutboundSearch === false) group.allowOutboundSearch = false
        if (live.allowDistribution === false) group.allowDistribution = false
        if (live.sharedCaseIds?.length) {
          group.sharedCaseIds = [...new Set([...(group.sharedCaseIds ?? []), ...live.sharedCaseIds])]
        }
      }
    }
  }
  if (
    persisted.materialReceipt &&
    (!run.materialReceipt || persisted.materialReceipt.effectiveAt >= run.materialReceipt.effectiveAt)
  ) {
    run.materialReceipt = structuredClone(persisted.materialReceipt)
  }
  if (persisted.sharedUserMaterials?.length) {
    const list = (run.sharedUserMaterials ??= [])
    const known = new Set(list.map((item) => item.id))
    for (const item of persisted.sharedUserMaterials) {
      if (!known.has(item.id)) {
        list.push(structuredClone(item))
        known.add(item.id)
      }
    }
  }
  if (persisted.developmentCases?.length) {
    const list = (run.developmentCases ??= [])
    const known = new Set(list.map((item) => item.id))
    for (const item of persisted.developmentCases) {
      if (!known.has(item.id)) {
        list.push(structuredClone(item))
        known.add(item.id)
      }
    }
  }
  if (persisted.opinionRevisions?.length) {
    const list = (run.opinionRevisions ??= [])
    const known = new Set(list.map((item) => item.id))
    for (const item of persisted.opinionRevisions) {
      if (!known.has(item.id)) {
        list.push(structuredClone(item))
        known.add(item.id)
      }
    }
  }
  if (
    persisted.regradeSuspension &&
    (!run.regradeSuspension || persisted.regradeSuspension.at >= run.regradeSuspension.at)
  ) {
    run.regradeSuspension = structuredClone(persisted.regradeSuspension)
  }
  if (persisted.outboundPolicy) {
    if (!run.outboundPolicy) {
      run.outboundPolicy = structuredClone(persisted.outboundPolicy)
    } else if ((persisted.outboundPolicy.updatedAt ?? 0) > (run.outboundPolicy.updatedAt ?? 0)) {
      run.outboundPolicy = structuredClone(persisted.outboundPolicy)
    } else if ((persisted.outboundPolicy.updatedAt ?? 0) === (run.outboundPolicy.updatedAt ?? 0)) {
      run.outboundPolicy = {
        ...run.outboundPolicy,
        remoteModel: run.outboundPolicy.remoteModel && persisted.outboundPolicy.remoteModel,
        toolNetwork: run.outboundPolicy.toolNetwork && persisted.outboundPolicy.toolNetwork,
        hostedSearch: run.outboundPolicy.hostedSearch && persisted.outboundPolicy.hostedSearch,
      }
    }
  }
}

export async function runExperiment(
  run: Run,
  previous: Run | undefined,
  runtime: Runtime,
  engines: Engines,
  records: Records,
  externalSignal: AbortSignal,
  advance?: (updates: ProjectMessage[]) => void,
) {
  const scheduler = experimentScheduler(records)
  const harness = run.harness ?? 'codex'
  const harnessBin = runtime.binaries?.[harness].get(run.harnessVersion)
  const { answer: answerWith, verify: verifyWith } = engines.actors[harness] ?? {}
  const label = harnessName(harness)
  const expectedEpoch = run.executionEpoch
  const workerAbort = new AbortController()
  const workerSignal = AbortSignal.any([externalSignal, workerAbort.signal])
  const abortWorker = (reason: unknown) => {
    if (!workerAbort.signal.aborted) workerAbort.abort(reason)
  }
  let closed = false
  let persistenceError: unknown
  let delivering: DeliverySummary | undefined
  const publish = (result: DeliverySummary) => {
    run.decision = result.decision
    run.conclusion = result.conclusion
    run.limitations = result.limitations
  }
  const assertEpoch = () => {
    if (closed) {
      if (persistenceError !== undefined) throw persistenceError
      if (workerAbort.signal.aborted) throw workerAbort.signal.reason
      throw new StaleEpochError()
    }
    if (expectedEpoch === undefined) return
    let liveEpoch: number
    try {
      liveEpoch = records.executionEpoch(run.id)
    } catch (error) {
      if (isPersistenceError(error)) {
        persistenceError ??= error
        closed = true
        abortWorker(error)
      }
      throw error
    }
    if (liveEpoch !== expectedEpoch) {
      const err = new StaleEpochError()
      closed = true
      abortWorker(err)
      throw err
    }
  }
  const assertActive = () => {
    if (persistenceError !== undefined) throw persistenceError
    workerSignal.throwIfAborted()
    assertEpoch()
  }
  const log = (
    role: Activity['role'],
    text: string,
    { zip, model, trace }: { zip?: Uint8Array; model?: Activity['model']; trace?: Activity['trace'] } = {},
  ) => {
    if (closed) {
      if (persistenceError !== undefined) throw persistenceError
      if (workerAbort.signal.aborted) throw workerAbort.signal.reason
      return
    }
    if (workerSignal.aborted) {
      if (workerAbort.signal.aborted) throw workerAbort.signal.reason
      if (terminal(run.stage)) workerSignal.throwIfAborted()
      return
    }
    assertEpoch()
    run.updatedAt = Date.now()
    if (terminal(run.stage)) {
      stopClock(run, run.updatedAt)
      run.resumable =
        run.stage === 'paused' ||
        (run.stage === 'failed' &&
          run.rejectedGrading?.status !== 'invalid' &&
          run.delivery?.smoke !== 'fail')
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
      syncLiveControls(run, records)
      if (trace?.operation || (trace?.state === 'completed' && trace.work === 'grading')) trialProgress()
      records.put(run, zip, expectedEpoch)
    } catch (error) {
      run.activities.pop()
      closed = true
      if (!(error instanceof StaleEpochError)) persistenceError ??= error
      abortWorker(error)
      throw error
    }
    if (terminal(run.stage)) closed = true
  }
  const persistStopState = (text: string) => {
    if (closed || workerAbort.signal.aborted) return
    if (run.stage !== 'paused' && run.stage !== 'cancelled' && run.stage !== 'failed') {
      throw new Error('非法的停止状态写入。')
    }
    assertEpoch()
    run.updatedAt = Date.now()
    stopClock(run, run.updatedAt)
    run.resumable =
      run.stage === 'paused' ||
      (run.stage === 'failed' &&
        run.rejectedGrading?.status !== 'invalid' &&
        run.delivery?.smoke !== 'fail')
    run.activities.push({
      at: run.updatedAt,
      role: 'service',
      text,
      trace: {
        stage: run.stage,
        round: (run.rounds?.length ?? 0) + 1,
        ...(run.phase === 'packaging' && { work: 'delivery' }),
        ...currentActivity(),
      },
    })
    try {
      syncLiveControls(run, records)
      records.put(run, undefined, expectedEpoch)
    } catch (error) {
      run.activities.pop()
      closed = true
      if (!(error instanceof StaleEpochError)) persistenceError ??= error
      abortWorker(error)
      throw error
    }
    closed = true
  }
  const progress =
    (role: Activity['role']): Progress =>
    (text, trace) => {
      if (!terminal(run.stage) && !workerSignal.aborted) log(role, text, { trace })
    }
  const request = {
    model: runtime.planner,
    beforeSend: () => {
      assertActive()
      const liveRun = records.get(run.id) ?? run
      if (isSnapshotArchived(liveRun)) {
        throw new Error('该记录来自历史快照归档，不自动发起模型调用。')
      }
      const perm = canCallModelDestination(runtime.planner.baseUrl, effectiveOutboundPolicy(liveRun, records))
      if (!perm.allowed) throw new Error(perm.reason)
    },
    onWorkspaceActivity: (role: 'planner' | 'reviewer', text: string, trace: NonNullable<Activity['trace']>) =>
      log(role, text, { trace }),
    signal: workerSignal,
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
  const contrast = !!(run.variant || run.omitSkill)
  const prior = components(run.reuseSkill && !contrast ? run : previous)
  const baseline = contrast ? prior : components(run.baselineId ? records.get(run.baselineId) : undefined)
  const requestRevision = (changes: ProjectMessage[]) => {
    workerSignal.throwIfAborted()
    if (!changes.length) return
    if (!advance) throw new Error('等待服务为需求变更创建新版本。')
    advance(changes)
    closed = true
    workerSignal.throwIfAborted()
  }
  const target = (c: Comparison) => {
    const exploratory = run.publicObservations?.find(r => r === c)
    if (exploratory) return { candidate: exploratory.candidateNo }
    const index = run.comparisons?.findIndex((row) => row === c || row.check === c.check) ?? -1
    return {
      ...(index >= 0 && { caseNo: index + 1 }),
      candidate: run.selectedAttempt ?? 0,
    }
  }
  const receipts = new Map(run.executionHistory?.map((e) => [e.id, e]))
  const resolvedCache = new Map<string, ResolvedComparisonReceipt | null>()
  const resolvedReceipts = new Map<string, Execution>()
  const projectId = run.projectId ?? run.id
  const root = records.environmentRoot
  const resolveReceipt = (row: Comparison, side: 'original' | 'candidate'): Execution | undefined => {
    const resolved = resolveComparisonReceipt(run, row, side, {
      environmentRoot: root,
      records,
      previous,
      localById: receipts,
      cache: resolvedCache,
    })
    if (resolved && (resolved.crossRun || resolved.recovered)) {
      resolvedReceipts.set(resolved.ticket.id, resolved.ticket)
    }
    return resolved?.ticket
  }
  const hydrateReusedReceipts = (rows?: Comparison[]) => {
    for (const row of rows ?? []) {
      if (!row) continue
      for (const side of ['original', 'candidate'] as const) {
        if (row.reusedExecutions?.[side]) resolveReceipt(row, side)
      }
      if (row.repetitions?.length) hydrateReusedReceipts(row.repetitions)
    }
  }
  const grading = {
    ...request,
    gradingProgress: progress('reviewer'),
    grade: engines.grade,
    beforeModelCall: () => {
      assertActive()
      const liveRun = records.get(run.id) ?? run
      if (isSnapshotArchived(liveRun)) {
        throw new Error('该记录来自历史快照归档，不自动发起模型判分调用。')
      }
      const perm = canCallModelDestination(runtime.planner.baseUrl, effectiveOutboundPolicy(liveRun, records))
      if (!perm.allowed) throw new Error(perm.reason)
    },
    get signal() { return trialSignal(request.signal) },
    get receipts() {
      const merged = new Map<string, Execution>()
      for (const entry of run.executionHistory ?? []) merged.set(entry.id, entry)
      for (const [id, entry] of resolvedReceipts) merged.set(id, entry)
      return [...merged.values()]
    },
  }
  const checkObservation = (row: Comparison) => {
    if (!row.observeOnly) return
    const task = row.check.fileTask
    if (
      row.kind === 'validation' && (
        !needsDeliveryReview(run) || !engines.acceptanceSession ||
        row.reservedIndex || row.review || row.grading ||
        row.check.expected || row.check.scoring || task?.environment || run.fileTask?.environment ||
        Object.keys(task?.outputs ?? {}).length || hasServiceChecks(task?.service) ||
        [row.originalVerdict, row.candidateVerdict].some(v => v && (!v.ungraded || v.status !== 'uncertain'))
      )
    )
      throw new Error('观察记录与当前任务或评分状态不符。')
  }
  const ensurePlan = async (c: Comparison) => {
    if (c.observeOnly) return checkObservation(c)
    const record = await prepareGrading(c, grading)
    if (record.status !== 'validated') throw new Error(record.reason ?? '评分方案未通过验证。')
    if ([c.originalVerdict, c.candidateVerdict].some((v) => v?.version && v.version !== record.version))
      throw new Error('已有成绩和评分版本不匹配，请重新复核。')
  }
  const checkRowRevocation = (c: Comparison) => {
    const liveRun = records.get(run.id) ?? run
    const groupId =
      c.materialGroupId ??
      (c.kind === 'development' && c.source === 'user'
        ? 'development-inputs'
        : c.kind === 'validation' && c.source === 'user'
          ? 'validation-cases'
          : undefined)
    if (
      groupId &&
      (isMaterialGroupRevokedLive(run, groupId, records) ||
        isMaterialGroupRevokedLive(liveRun, groupId, records))
    ) {
      const groupLabel =
        liveRun.materialGroups?.find((g) => g.id === groupId)?.label ??
        run.materialGroups?.find((g) => g.id === groupId)?.label ??
        groupId
      throw new Error(`材料组「${groupLabel}」已被撤权，已阻止向答题底座派发受撤权材料。`)
    }
    if (c.sourceRunId && c.sourceRunId !== run.id) {
      const src = resolveComparisonSource(records.get(c.sourceRunId) ?? liveRun, c, records)
      if (!src.usable) {
        throw new Error(src.reason ?? `来源版本 ${c.sourceRunId} 的材料已不可用，已阻止向答题底座派发。`)
      }
    }
  }
  const ask = (c: Comparison, side: 'original' | 'candidate', skills: Skill[], fresh = false) =>
    scheduler.answer(c.check, trialSignal(workerSignal), () => answer(c, side, skills, fresh ? 'fresh' : 'trial'))
  const answer = async (
    c: Comparison, side: 'original' | 'candidate', skills: Skill[], mode: 'trial' | 'fresh' | 'observe',
  ) => {
    const activeSignal = trialSignal(request.signal)
    activeSignal.throwIfAborted()
    assertActive()
    checkRowRevocation(c)
    if (mode !== 'observe') await ensurePlan(c)
    activeSignal.throwIfAborted()
    assertActive()
    const start = Date.now()
    const { ticket, plan, error: preflight } = prepareExecution(run, runtime, c, side, skills)
    const history = (run.executionHistory ??= [])
    const saved = resolveReceipt(c, side)
    const localSaved = receipts.get(c.executionIds?.[side] ?? '')
    const register = (bind = true) => {
      history.push(ticket)
      attachTrialExecution(ticket)
      receipts.set(ticket.id, ticket)
      if (bind) {
        c.executionIds = { ...c.executionIds, [side]: ticket.id }
        if (c.reusedExecutions?.[side]) {
          const nextReused = { ...c.reusedExecutions }
          delete nextReused[side]
          if (Object.keys(nextReused).length) c.reusedExecutions = nextReused
          else delete c.reusedExecutions
        }
      }
    }
    const isCrossRunSaved = Boolean(
      c.reusedExecutions?.[side] &&
        c.reusedExecutions[side]!.executionId === saved?.id &&
        c.reusedExecutions[side]!.sourceRunId !== run.id,
    )
    const matchesSavedAnswer = Boolean(
      saved &&
        c[side] &&
        (isCrossRunSaved ? matchingSubmission(saved, ticket, c[side]) : matchingAnswer(saved, ticket, c[side])),
    )
    if (mode === 'observe') {
      const completed = c[side] || saved?.status === 'completed' || saved?.status === 'reused'
      if ((c.executionIds?.[side] && !saved) || saved?.grading ||
          (completed && (!saved?.receipt?.complete || saved.revision !== ticket.revision ||
            !matchesSavedAnswer)))
        throw new CheckIssue('观察答卷、组件或执行环境与原回执不一致，已保留原记录。')
    }
    if (localSaved && retriesExecution(localSaved, ticket)) ticket.retryOf = localSaved.id
    if (preflight) {
      ticket.reason = '执行前检查未通过，未启动答题底座。' + safeError(preflight, runtime)
      register(!c[side] && localSaved?.status !== 'interrupted')
      log(side, '执行前依赖检查未通过，已保留诊断记录。', {
        trace: { work: 'answer', ...target(c), state: 'failed' },
      })
      if (preflight instanceof DependencyError && c.kind === 'development' && run.phase === 'agent')
        throw new TrialFailure(ticket.reason, ticket.id)
      throw preflight
    }
    const isPrimaryComparison = (row: Comparison) => {
      if (row.kind === 'validation' || run.phase === 'packaging') return false
      if (!run.comparisons?.includes(row)) return false
      if (run.primaryCaseId) return comparisonCaseId(row) === run.primaryCaseId
      return row === run.comparisons[0]
    }
    const complete = (result: Answer, status: 'completed') => {
      ticket.status = status
      ticket.endedAt = Date.now()
      ticket.answerDigest = digest(result)
      if (ticket.installation) ticket.installation.durationMs = result.durationMs
      c[side] = result
      if (isPrimaryComparison(c)) run[side] = result
    }
    const recordReuse = (
      sourceRunId: string,
      origId: string,
      result: Answer,
      conditions: ReturnType<typeof executionReuseConditions>,
    ) => {
      c[side] = result
      if (isPrimaryComparison(c)) run[side] = result
      c.executionIds = { ...c.executionIds, [side]: origId }
      c.reusedExecutions = {
        ...c.reusedExecutions,
        [side]: {
          sourceRunId,
          executionId: origId,
          reusedAt: Date.now(),
          conditions,
        },
      }
    }
    if (saved && c[side] && matchesSavedAnswer) {
      verifySubmission(root, projectId, saved, c[side])
      if (ticket.installation && saved.installation?.binding !== ticket.installation.binding) {
        recordReuse(
          run.id,
          saved.id,
          c[side],
          executionReuseConditions({
            inputDigest: saved.input,
            environmentDigest: saved.environment,
            componentsDigest: saved.components,
            harness: run.harness ?? 'codex',
            harnessVersion: run.harnessVersion,
            model: run.actor,
          }),
        )
      }
      attachTrialExecution(saved)
      log(side, '继续使用已保存的答卷', { trace: { work: 'answer', ...target(c), state: 'resumed' } })
      return c[side]
    }
    if (c[side]) {
      delete c[side]
      delete c[side === 'original' ? 'originalVerdict' : 'candidateVerdict']
    }
    delete c.error
    checkRowRevocation(c)
    assertActive()
    const liveRun = records.get(run.id) ?? run
    if (isSnapshotArchived(liveRun)) {
      throw new ActorUnavailable(new Error('该记录来自历史快照归档，不自动发起答题外发派发。'))
    }
    const sameSlot = localSaved && localSaved.side === side && localSaved.version === ticket.version &&
      localSaved.scope === ticket.scope && (localSaved.status === 'interrupted' ||
        (localSaved.status === 'failed' && (localSaved.taskEnvironment || localSaved.scope === 'installation')))
    const recovered = sameSlot ? recoverSubmission(root, projectId, localSaved) : undefined
    if (localSaved && recovered) {
      localSaved.receipt ??= recovered.receipt
      localSaved.answerDigest ??= digest(recovered.answer)
      const recoveredView: Execution = {
        ...localSaved,
        status: 'completed',
        receipt: recovered.receipt,
        answerDigest: digest(recovered.answer),
        endedAt: localSaved.endedAt ?? Date.now(),
        ...(localSaved.installation && {
          installation: { ...localSaved.installation, durationMs: recovered.answer.durationMs },
        }),
      }
      resolvedReceipts.set(localSaved.id, recoveredView)
      resolvedCache.set(`${side}:${localSaved.id}:${run.id}`, {
        ticket: recoveredView,
        crossRun: false,
        recovered: true,
        sourceRunId: run.id,
      })
      recordReuse(
        run.id,
        localSaved.id,
        recovered.answer,
        executionReuseConditions({
          inputDigest: localSaved.input,
          environmentDigest: localSaved.environment,
          componentsDigest: localSaved.components,
          harness: run.harness ?? 'codex',
          harnessVersion: run.harnessVersion,
          model: run.actor,
        }),
      )
      attachTrialExecution(localSaved)
      log(side, '核对任务环境后收回已封存的答卷，未重新执行。')
      return c[side]!
    }
    const prior = mode === 'trial' ? priorSubmission(run, previous, c, ticket, records) : undefined
    if (prior && previous) {
      const sourceRun = prior.runId === previous.id ? previous : records.get(prior.runId)
      const source = sourceRun?.executionHistory?.find((entry) => entry.id === prior.id)
      if (source) {
        verifySubmission(root, projectId, source, prior.answer)
        resolvedReceipts.set(source.id, source)
        resolvedCache.set(`${side}:${source.id}:${prior.runId}`, {
          ticket: source,
          crossRun: true,
          recovered: false,
          sourceRunId: prior.runId,
        })
        recordReuse(prior.runId, prior.id, structuredClone(prior.answer), prior.conditions)
        log(side, '任务、答题环境与组件一致，沿用原答卷，按本版要求核对。')
        return c[side]!
      }
    }
    if (!answerWith) throw new Error('答题底座尚未安装')
    const actorPolicy = canCallModelDestination(runtime.actor.baseUrl, effectiveOutboundPolicy(liveRun, records))
    if (!actorPolicy.allowed) throw new ActorUnavailable(new Error(actorPolicy.reason))
    checkInstallationDispatch(root, projectId, history, ticket, plan)
    if (sameSlot) ticket.retryOf = localSaved.id
    register()
    ticket.operationId = randomUUID()
    return observe(
      progress(side),
      { work: 'answer', ...target(c), operationId: ticket.operationId },
      c.kind === 'validation' ? '执行独立复核用例' : '执行用例',
      async () => {
        const span = currentActivity()!
        let answer
        try {
          activeSignal.throwIfAborted()
          const result = await runTask({
            plan,
            onComponent: (text, trace) => {
              const { operation, ...event } = trace ?? {}
              progress(side)(text, { ...span, ...event, parentId: span.operationId,
                ...(ticket.scope === 'development' && operation && { operation }) })
            },
            root, projectId, operationId: ticket.id, attemptId: ticket.id,
            version: ticket.version, prompt: c.check.prompt, files: publicFiles(c.check), signal: activeSignal,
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
            signal: activeSignal,
            beforeSend: () => {
              assertActive()
              checkRowRevocation(c)
              const live = records.get(run.id) ?? run
              const perm = canCallModelDestination(runtime.actor.baseUrl, effectiveOutboundPolicy(live, records))
              if (!perm.allowed) throw new ActorUnavailable(new Error(perm.reason))
            },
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
          activeSignal.throwIfAborted()
        } catch (error) {
          const isStale = error instanceof StaleEpochError
          const isStorage = isPersistenceError(error) || persistenceError !== undefined
          const isFatalHost = isStale || isStorage || closed
          if (isFatalHost) {
            if (isStorage && persistenceError === undefined) persistenceError = error
            abortWorker(error)
          }
          const aborted = activeSignal.aborted || workerSignal.aborted || isAbortError(error)
          ticket.status = aborted || isStale ? 'interrupted' : 'failed'
          ticket.endedAt = Date.now()
          const cause = error instanceof ActorUnavailable ? error.cause : error
          ticket.failureOrigin = aborted || isStale ? 'cancelled'
            : cause instanceof DependencyError ? 'candidate'
            : error instanceof ActorUnavailable ? 'platform' : 'unknown'
          if (cause instanceof UnconfirmedArtifacts) ticket.unconfirmed = cause.files
          if (answer) {
            ticket.late = { ...answer, durationMs: Date.now() - start }
            ticket.answerDigest = digest(ticket.late)
            let fenced = isStale
            if (!fenced && !isStorage && expectedEpoch !== undefined) {
              try {
                fenced = records.executionEpoch(run.id) !== expectedEpoch
              } catch (epochError) {
                if (isPersistenceError(epochError)) {
                  persistenceError ??= epochError
                  closed = true
                  abortWorker(epochError)
                }
                throw epochError
              }
            }
            if ((fenced || closed) && !isStorage) {
              try {
                records.recordLateExecution(run.id, ticket)
              } catch (lateError) {
                if (isPersistenceError(lateError)) {
                  persistenceError ??= lateError
                  closed = true
                  abortWorker(lateError)
                  throw lateError
                }
              }
            }
          }
          ticket.reason = aborted || isStale ? '执行中断，未采纳本次结果。' : safeError(error, runtime)
          if (
            isFatalHost ||
            aborted ||
            error instanceof ActorUnavailable ||
            error instanceof EnvironmentIntegrityError ||
            error instanceof EnvironmentPending
          ) {
            throw error
          }
          if (c.kind === 'development' && run.phase === 'agent') {
            throw new TrialFailure(ticket.reason, ticket.id)
          }
          throw error
        }
        const result: Answer = { ...answer, durationMs: Date.now() - start }
        complete(result, 'completed')
        try {
          log(
            side,
            !c.check.fileTask && !answer.output.trim()
              ? '底座已完成，未提交回答正文'
              : c.kind === 'validation'
                ? '已收到独立复核任务的回答'
                : '已收到「' + c.check.label + '」的回答',
          )
        } catch (error) {
          if (error instanceof StaleEpochError) {
            ticket.late = result
            try {
              records.recordLateExecution(run.id, ticket)
            } catch (lateError) {
              if (isPersistenceError(lateError)) {
                persistenceError ??= lateError
                closed = true
                abortWorker(lateError)
                throw lateError
              }
            }
          }
          throw error
        }
        return result
      },
    )
  }
  const observePublic = async (row: PublicObservation, skills: Skill[]) => {
    if (run.phase !== 'agent' || row.kind !== 'development' || !row.observeOnly ||
        !run.publicObservations?.includes(row) || row.revision !== (run.conversation?.revision ?? 1) ||
        row.grading || row.review || row.check.expected || row.check.scoring ||
        hasFileReference(row.check.fileTask) || row.originalVerdict || row.candidateVerdict)
      throw new CheckIssue('本次仅允许观察未评分的公开输入。')
    const side = row.candidateNo ? 'candidate' : 'original'
    await scheduler.answer(row.check, trialSignal(workerSignal), () => answer(row, side, skills, 'observe'))
  }
  const evaluate = async (c: Comparison, sides: ('candidate' | 'original')[]) => {
    const activeSignal = trialSignal(request.signal)
    activeSignal.throwIfAborted()
    sides = sides.filter((side) => !c[side === 'candidate' ? 'candidateVerdict' : 'originalVerdict'])
    if (!sides.length) return
    if (c.observeOnly || (
      run.policy === 'trial' &&
      !c.check.expected &&
      !c.check.scoring &&
      !hasFileReference(c.check.fileTask)
    )) {
      for (const side of sides)
        c[side === 'candidate' ? 'candidateVerdict' : 'originalVerdict'] = {
          status: 'uncertain',
          ungraded: true,
          reason: '未提供判据，仅展示实际输出。',
        }
      log('reviewer', c.check.fileTask
        ? '仅展示实际输出，跳过评分。未核对交付清单、文件内容或回答正文。' +
          (c.check.fileTask.service ? '未设置服务操作判据。' : '')
        : '仅展示实际输出，跳过评分')
      return
    }
    const activity = gradingActivity(c)
    await observe(
      progress('reviewer'),
      { work: 'grading', ...target(c), ...(activity.fileGrading && { fileGrading: activity.fileGrading }) },
      activity.start,
      async () => {
        const grades = await scheduler.review(trialSignal(activeSignal), () => evaluateAnswers(c, sides, grading))
        activeSignal.throwIfAborted()
        for (const [i, side] of sides.entries()) {
          const verdict = grades[i]
          if (!verdict) throw new Error('未收到完整的检查结果')
          c[side === 'candidate' ? 'candidateVerdict' : 'originalVerdict'] = verdict
        }
        log('reviewer', activity.summary)
      },
    )
  }
  const compare = async (c: Comparison, skills: Skill[]) => {
    await ensurePlan(c)
    if (c.candidateOnly && !contrast && run.policy !== 'repair') {
      if (!c.candidateVerdict) {
        await ask(c, 'candidate', skills)
        await evaluate(c, ['candidate'])
      }
      return
    }
    if (c.originalOnly && !contrast && run.policy !== 'repair') {
      if (!c.originalVerdict) {
        await ask(c, 'original', baseline)
        await evaluate(c, ['original'])
      }
      return
    }
    if (c.check.fileTask?.environment) {
      if (!c.originalVerdict) {
        const original = await ask(c, 'original', baseline)
        const issued = resolveReceipt(c, 'original')
        checkPairWrites(root, projectId, issued?.receipt?.operationId, original?.environment)
      }
      if (!c.candidateVerdict) await ask(c, 'candidate', skills)
      const toGrade: ('original' | 'candidate')[] = [
        ...(!c.originalVerdict ? ['original' as const] : []),
        ...(!c.candidateVerdict ? ['candidate' as const] : []),
      ]
      if (toGrade.length) await evaluate(c, toGrade)
      return
    }
    const pending: { side: 'original' | 'candidate'; promise: Promise<Answer | undefined> }[] = []
    if (!c.originalVerdict) pending.push({ side: 'original', promise: ask(c, 'original', baseline) })
    if (!c.candidateVerdict) pending.push({ side: 'candidate', promise: ask(c, 'candidate', skills) })
    const results = await Promise.allSettled(pending.map((p) => p.promise))
    workerSignal.throwIfAborted()
    for (const result of results)
      if (
        result.status === 'rejected' &&
        (result.reason instanceof StaleEpochError ||
          isPersistenceError(result.reason) ||
          isAbortError(result.reason) ||
          result.reason instanceof ActorUnavailable ||
          result.reason instanceof EnvironmentPending)
      )
        throw result.reason
    const errors = results.flatMap((r, i) =>
      r.status === 'rejected'
        ? [(pending[i]!.side === 'candidate' ? '定制版' : '原版') + '试用失败。' + safeError(r.reason, runtime)]
        : [],
    )
    if (errors.length) {
      c.error = errors.join(' ')
      throw new Error(c.error)
    }
    if (pending.length) await evaluate(c, pending.map((p) => p.side))
  }
  try {
    assertActive()
    if (!verifyWith || !answerWith || (runtime.binaries && !harnessBin))
      throw new Error('所选 ' + label + ' 答题版本不可用，请检查安装记录。')
    lockEnvironment(run, runtime)
    if (
      retryDeliverySummary(run) &&
      run.acceptance?.field?.reportGrants?.length &&
      !authorizedReview(run, records, run.acceptance.field.reportGrants)
    ) {
      assertActive()
      delete run.downloadUrl
      delete run.decision
      delete run.conclusion
      delete run.recommendation
      delete run.nextAction
      run.stage = 'paused'
      run.error = '验收报告依赖的知识权限已撤回或失效，已暂停继续交付。'
      log('service', run.error)
      return
    }
    hydrateReusedReceipts(run.comparisons)
    hydrateReusedReceipts(run.publicObservations)
    for (const attempt of run.attempts ?? []) hydrateReusedReceipts(attempt.comparisons)
    if (run.delivery) {
      hydrateReusedReceipts(run.delivery.trials)
      for (const hist of run.delivery.history ?? []) hydrateReusedReceipts(hist.trials)
    }
    const savedIssue = (row: Comparison, skills: Skill[]) => {
      checkObservation(row)
      if (!row.originalVerdict && !row.candidateVerdict) return
      for (const side of ['original', 'candidate'] as const) {
        if (!row[side === 'original' ? 'originalVerdict' : 'candidateVerdict']) continue
        const saved = resolveReceipt(row, side)
        if (!saved) return '已评分答卷缺少执行回执，请另开版本核对。'
        const check = execution(
          { ...run, phase: 'evaluation' },
          runtime,
          row,
          side,
          side === 'original' ? baseline : skills,
        )
        const crossRun = Boolean(
          row.reusedExecutions?.[side] &&
            row.reusedExecutions[side]!.executionId === saved.id &&
            row.reusedExecutions[side]!.sourceRunId !== run.id,
        )
        const matched = crossRun
          ? matchingSubmission(saved, check, row[side])
          : matchingAnswer(saved, check, row[side])
        if (!matched)
          return '已评分答卷、组件或执行环境与留存回执不一致，请恢复原环境或另开版本。'
        if (row[side]) verifySubmission(root, projectId, saved, row[side])
      }
      if (row.observeOnly) return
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
        if (!sameCheck(row, repeat) || repeat.kind !== row.kind || row.observeOnly !== repeat.observeOnly)
          throw new Error('复测任务、评分规则或执行记录不匹配。')
        for (const id of Object.values(repeat.executionIds ?? {})) {
          if (!id || used.has(id)) throw new Error('复测任务、评分规则或执行记录不匹配。')
          used.add(id)
        }
        const issue = savedIssue(repeat, run.skills ?? [])
        if (issue) throw new Error(issue)
      }
    }
    if (run.phase === 'agent')
      for (const attempt of run.attempts ?? []) {
        for (const row of comparisons) {
          const saved = publicResult(attempt, row)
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
    const tasks = trials(run, previous, records, engines, request, progress('reviewer'))
    const original = async (c: Comparison) => {
      await ask(c, 'original', baseline)
      await evaluate(c, ['original'])
    }
    const hasObserved = (target: Comparison, side: 'original' | 'candidate') =>
      Boolean(target[side === 'candidate' ? 'candidateVerdict' : 'originalVerdict'] || (target.observeOnly && target[side]))
    const measure = async (row: Comparison) => {
      const singleCandidate = Boolean(row.candidateOnly && !contrast && (row.observeOnly || run.policy !== 'repair'))
      const singleOriginal = Boolean(row.originalOnly && !contrast && (row.observeOnly || run.policy !== 'repair'))
      const needsOriginal = !hasObserved(row, 'original') && !(run.skills && singleCandidate)
      const needsCandidate = Boolean(run.skills) && !hasObserved(row, 'candidate') && !singleOriginal
      if (needsOriginal || needsCandidate) {
        if (row.source === 'history') log('reviewer', '复测历史案例，单独记录回归结果。')
        if (needsOriginal && needsCandidate && run.skills) {
          await compare(row, run.skills)
        } else if (needsCandidate && run.skills) {
          await ensurePlan(row)
          await candidate(row, run.skills)
        } else if (needsOriginal) {
          if (run.acceptance?.field && run.skills && row.candidateVerdict) {
            const issue = savedIssue(row, run.skills)
            if (issue) throw new Error(issue)
          }
          await ensurePlan(row)
          await original(row)
        }
      }
      const onDemand = row.kind === 'validation' && !row.planId && !!run.acceptance?.field
      if (!onDemand && (!row.planId || row.source === 'history')) return
      const plan = row.kind === 'validation' ? run.acceptance?.casePlan : run.trialPlan
      const planned = onDemand ? 0 : plannedRepeats(plan?.items.find(item => item.id === row.planId), row,
        row.kind === 'validation' ? run.acceptance : undefined)
      const { total: count, pairs } = row.kind === 'validation' ? repeatTargets(row, planned) : { total: planned, pairs: 0 }
      if (!count) return
      const side = run.skills ? 'candidate' : 'original'
      const repetitions = (row.repetitions ??= [])
      for (let i = 0; i < count; i++) {
        workerSignal.throwIfAborted()
        const repeatCaseId = comparisonCaseId(row)
        const repeat = (repetitions[i] ??= {
          ...(repeatCaseId && { caseId: repeatCaseId }),
          kind: row.kind, source: row.source, check: row.check, review: row.review, grading: row.grading,
          ...(row.publicCase && { publicCase: row.publicCase }),
          ...(row.sample && { sample: row.sample }),
          ...(row.materialGroupId && { materialGroupId: row.materialGroupId }),
          ...(row.observeOnly && { observeOnly: true }),
        })
        const issue = savedIssue(repeat, run.skills ?? [])
        if (issue || !sameCheck(row, repeat)) throw new Error(issue ?? '复测任务与锁定的题目不匹配。')
        const order: ('original' | 'candidate')[] = run.skills && i < pairs
          ? i % 2 ? ['candidate', 'original'] : ['original', 'candidate']
          : [side]
        for (const targetSide of order) {
          if (hasObserved(repeat, targetSide)) continue
          workerSignal.throwIfAborted()
          log('reviewer', '复测' + (targetSide === 'candidate' ? '候选' : '起始') + '版本在同一输入上的稳定性（' + (i + 1) + '/' + count + '）')
          await ask(repeat, targetSide, targetSide === 'candidate' ? run.skills! : baseline, true)
          await evaluate(repeat, [targetSide])
        }
      }
    }
    const candidate = async (c: Comparison, skills: Skill[]) => {
      const result = await ask(c, 'candidate', skills)
      trialSignal(workerSignal).throwIfAborted()
      if (c.observeOnly) return evaluate(c, ['candidate'])
      if (
        !c.check.fileTask &&
        !c.check.scoring?.criteria.some((m) => m.trace) &&
        c.original?.output === result.output &&
        c.originalVerdict &&
        c.originalVerdict.version === c.grading?.version
      ) {
        const rebound = rebindVerdict(c, 'candidate', c.originalVerdict, grading)
        const sourceExecutionId = c.executionIds?.original ?? c.originalVerdict.binding?.executionId
        c.candidateVerdict = {
          ...rebound,
          ...(sourceExecutionId && {
            reusedFrom: {
              executionId: sourceExecutionId,
              side: 'original',
              candidate: 0,
              ...(c.grading?.version && { criteriaVersion: c.grading.version }),
              ...(c.reusedExecutions?.original?.sourceRunId && {
                sourceRunId: c.reusedExecutions.original.sourceRunId,
              }),
            },
          }),
        }
        log('reviewer', '与起始版答卷相同，沿用核对结果。', {
          trace: { ...target(c), work: 'grading', reusedFrom: 0 },
        })
        return
      }
      const prior = publicVerdict(run, c, result.output)
      if (!prior) return evaluate(c, ['candidate'])
      const rebound = rebindVerdict(c, 'candidate', prior.verdict, grading)
      const sourceExecutionId = prior.executionId ?? prior.verdict.binding?.executionId
      c.candidateVerdict = {
        ...rebound,
        ...(sourceExecutionId && {
          reusedFrom: {
            executionId: sourceExecutionId,
            side: 'candidate',
            candidate: prior.candidate,
            ...(c.grading?.version && { criteriaVersion: c.grading.version }),
            ...(prior.sourceRunId && { sourceRunId: prior.sourceRunId }),
          },
        }),
      }
      log('reviewer', '同一公开案例的回答与候选 ' + prior.candidate + ' 完全一致，沿用该次核对结果。', {
        trace: { ...target(c), work: 'grading', reusedFrom: prior.candidate },
      })
    }

    // Shared real execution capability for the Acceptance Agent during autonomous
    // development collaboration (Plan §5.1 & §7.2).
    // Uses a single live roster shared with coordinate() so publicCase.example,
    // positional attempt.comparisons, and ticket.publicTrial.binding never drift.
    let registerPeerRow: ((row: Comparison) => number) | undefined
    const peerCatalog = new RunCatalog(
      searchSkills('', projectId, { includeHistory: true, records }),
      projectId,
      harness,
      {
        get: (id) => records.savedComponent(run.id, id),
        save: (skill) => records.storeComponents(run.id, [skill]),
      },
      records,
    )
    if (run.discoveries?.length) peerCatalog.add(records.loadedComponents(run))
    const runPeerTrial = async (input: PeerTrialRequest): Promise<PeerTrialResult> => {
      if (privateContent(input, request.model.apiKey) || researchSecret(input)) {
        throw new CheckIssue('试验输入含受保护凭据或私密信息，已拦截。')
      }
      const candidateSkills = input.candidate > 0 ? run.attempts?.[input.candidate - 1]?.skills : undefined
      if (input.candidate > 0 && !candidateSkills) throw new Error('指定的候选版本不存在。')
      const hasOutputs = Boolean(input.outputs && Object.keys(input.outputs).length)
      const hasEvaluators = Boolean(input.evaluators && Object.keys(input.evaluators).length)
      const hasDirectCriteria = Boolean(
        input.expected?.trim() ||
          input.scoring !== undefined ||
          hasOutputs ||
          hasEvaluators ||
          hasServiceChecks(input.service) ||
          run.fileTask?.environment,
      )
      const observeOnly = input.observeOnly !== undefined ? input.observeOnly : !hasDirectCriteria
      const chosenSide: 'original' | 'candidate' | 'both' =
        input.candidate === 0 ? 'original' : input.side
      checkProbeInput(
        run,
        {
          prompt: input.prompt,
          ...(input.inputs && { inputs: input.inputs }),
          ...(input.deliverables && { deliverables: input.deliverables }),
          ...(input.reply && { reply: input.reply }),
          ...(input.service && { service: input.service }),
        },
        { role: 'author' },
      )
      const preview = await createDirectComparison(run, {
        prompt: input.prompt,
        purpose: input.purpose?.trim() || '验收 Agent 独立构造的核查任务',
        label: input.purpose?.trim() || '验收核查试验',
        expected: input.expected,
        exact: input.exact,
        match: input.match,
        scoring: input.scoring,
        inputs: input.inputs,
        outputs: input.outputs,
        deliverables: input.deliverables,
        reply: input.reply,
        evaluators: input.evaluators,
        service: input.service,
        ruleApplications: input.ruleApplications,
        provenance: input.provenance,
        conditions: input.conditions,
        doubts: input.doubts,
        observeOnly,
        kind: 'development',
        source: 'reviewer',
        candidateOnly: chosenSide === 'candidate',
        originalOnly: chosenSide === 'original',
        reviewExchangeId: input.exchangeId,
        checkRoster: false,
      })

      const previewKey = caseKey(preview.check.prompt, preview.check.fileTask)
      const existingIndex = (run.comparisons ?? []).findIndex(
        (c) => c.kind === 'development' && previewKey === caseKey(c.check.prompt, c.check.fileTask),
      )
      let baseRow: Comparison
      let exampleNo: number
      let matchedExisting = false
      if (existingIndex >= 0) {
        const existing = run.comparisons![existingIndex]!
        const diffs = trialSpecificationDifferences(existing, preview)
        if (diffs.length > 0) {
          throw new CheckIssue(
            `已有相同输入的核查试验（example=${existing.publicCase?.example ?? existingIndex + 1}），以下字段存在差异：${diffs.join('、')}。不会默默忽略差异；请保留原答卷，说明所需更正或在结案后按新判据重判。`,
          )
        }
        baseRow = existing
        exampleNo = existing.publicCase?.example ?? existingIndex + 1
        matchedExisting = true
      } else {
        const liveRun = records.get(run.id) ?? run
        const rootRevoked = isRootDevelopmentRevoked(run) || isRootDevelopmentRevoked(liveRun)
        if (!rootRevoked && (run.trial?.trim() || run.fileTask)) {
          if (previewKey === caseKey(run.trial ?? '', run.fileTask)) {
            throw new CheckIssue(
              '该输入与用户提供的主试用案例相同，不能用核查判据替代；请先通过 prepare_trial 加载用户主试用案例。',
            )
          }
        }
        const revoked = new Set(
          [...(run.materialGroups ?? []), ...(liveRun.materialGroups ?? [])]
            .filter((g) => g.revokedAt !== undefined)
            .map((g) => g.id),
        )
        for (const entry of run.developmentCases ?? []) {
          if (revoked.has(entry.groupId)) continue
          const sharedRef = entry.sharedFromUserVerification
            ? { groupId: entry.groupId, ...entry.sharedFromUserVerification }
            : { groupId: entry.groupId }
          if (
            isSharedMaterialRevoked(run, sharedRef, records) ||
            (liveRun !== run && isSharedMaterialRevoked(liveRun, sharedRef, records))
          )
            continue
          if (previewKey === caseKey(entry.case.prompt, entry.case.fileTask)) {
            throw new CheckIssue(
              '该输入与用户提供的研发补充案例相同，不能用核查判据替代；请先通过 prepare_trial 加载用户研发案例。',
            )
          }
        }
        baseRow = preview
        exampleNo = registerPeerRow
          ? registerPeerRow(baseRow)
          : (() => {
              const list = (run.comparisons ??= [])
              const next = list.reduce((max, item) => Math.max(max, item.publicCase?.example ?? 0), list.length) + 1
              issuePublicCase(run, next, baseRow)
              const usedIds = new Set(list.map((item) => comparisonCaseId(item)).filter((id): id is string => !!id))
              ensureCaseId(baseRow, usedIds)
              list.push(baseRow)
              return next
            })()
      }
      const baseCaseId = ensureCaseId(baseRow)

      // Resolve attempt.comparisons by stable caseId first (never copying another candidate's
      // answers/verdicts/executionIds/repetitions into sibling slots or targetRow).
      const prevSelected = run.selectedAttempt
      let targetRow = baseRow
      if (input.candidate > 0 && run.attempts?.[input.candidate - 1]) {
        const attempt = run.attempts[input.candidate - 1]!
        const attemptRows = (attempt.comparisons ??= [])
        const slot = exampleNo - 1
        while (attemptRows.length < slot) {
          const sibling = run.comparisons?.[attemptRows.length]
          attemptRows.push(blankCaseTemplate(sibling ?? baseRow))
        }
        const byCaseId = attemptRows.find(
          (item) => item && comparisonCaseId(item) === baseCaseId,
        )
        const byLegacySlot =
          !byCaseId &&
          matchedExisting &&
          attemptRows[slot] &&
          !attemptRows[slot]!.caseId &&
          caseKey(attemptRows[slot]!.check.prompt, attemptRows[slot]!.check.fileTask) === previewKey
            ? attemptRows[slot]
            : undefined
        const existingAttemptRow = byCaseId ?? byLegacySlot
        if (existingAttemptRow) {
          existingAttemptRow.caseId = existingAttemptRow.caseId ?? baseCaseId
          targetRow = existingAttemptRow
        } else {
          const fresh: Comparison = blankCaseTemplate(baseRow)
          if (baseRow.original) {
            fresh.original = baseRow.original
            fresh.originalVerdict = baseRow.originalVerdict
            if (baseRow.executionIds?.original) {
              fresh.executionIds = { original: baseRow.executionIds.original }
            }
            if (baseRow.reusedExecutions?.original) {
              fresh.reusedExecutions = { original: baseRow.reusedExecutions.original }
            }
          }
          targetRow = fresh
          if (slot < attemptRows.length && attemptRows[slot] && comparisonCaseId(attemptRows[slot]) !== baseCaseId) {
            attemptRows.push(targetRow)
          } else {
            attemptRows[slot] = targetRow
          }
        }
        run.selectedAttempt = input.candidate
      }
      try {
        const runOrig = chosenSide === 'original' || chosenSide === 'both'
        const runCand = Boolean(candidateSkills) && (chosenSide === 'candidate' || chosenSide === 'both')
        const needOrig = runOrig && !hasObservedSide(targetRow, 'original')
        const needCand = runCand && !hasObservedSide(targetRow, 'candidate')
        const extraRepeats = input.repeats ?? 0
        let executedAny = false

        if (!observeOnly && (needOrig || needCand || extraRepeats > 0)) {
          await ensurePlan(targetRow)
          if (baseRow !== targetRow) {
            baseRow.check = targetRow.check
            if (targetRow.grading) baseRow.grading = targetRow.grading
          }
        }
        if (needOrig) {
          if (hasObservedSide(baseRow, 'original') && baseRow !== targetRow) {
            targetRow.original = baseRow.original
            targetRow.originalVerdict = baseRow.originalVerdict
            if (baseRow.executionIds?.original) {
              targetRow.executionIds = { ...targetRow.executionIds, original: baseRow.executionIds.original }
            }
            if (baseRow.reusedExecutions?.original) {
              targetRow.reusedExecutions = { ...targetRow.reusedExecutions, original: baseRow.reusedExecutions.original }
            }
          } else {
            await ask(targetRow, 'original', baseline)
            if (!observeOnly) await evaluate(targetRow, ['original'])
            executedAny = true
            if (baseRow !== targetRow) {
              baseRow.original = targetRow.original
              baseRow.originalVerdict = targetRow.originalVerdict
              if (targetRow.executionIds?.original) {
                baseRow.executionIds = { ...baseRow.executionIds, original: targetRow.executionIds.original }
              }
              if (targetRow.reusedExecutions?.original) {
                baseRow.reusedExecutions = { ...baseRow.reusedExecutions, original: targetRow.reusedExecutions.original }
              }
            }
          }
          delete targetRow.candidateOnly
          delete baseRow.candidateOnly
        }
        if (needCand && candidateSkills) {
          await ask(targetRow, 'candidate', candidateSkills)
          if (!observeOnly) await evaluate(targetRow, ['candidate'])
          executedAny = true
          delete targetRow.originalOnly
        }
        const repeatResults: NonNullable<PeerTrialResult['repeats']> = []
        if (extraRepeats > 0) {
          const reps = (targetRow.repetitions ??= [])
          for (let i = 0; i < extraRepeats; i++) {
            workerSignal.throwIfAborted()
            const rep = (reps[i] ??= {
              caseId: baseCaseId,
              kind: targetRow.kind,
              source: targetRow.source,
              check: targetRow.check,
              ...(targetRow.publicCase && { publicCase: targetRow.publicCase }),
              ...(targetRow.sample && { sample: targetRow.sample }),
              ...(targetRow.materialGroupId && { materialGroupId: targetRow.materialGroupId }),
              ...(targetRow.grading && { grading: targetRow.grading }),
              ...(targetRow.observeOnly && { observeOnly: true }),
            })
            if (runOrig && !hasObservedSide(rep, 'original')) {
              await ask(rep, 'original', baseline, true)
              if (!observeOnly) await evaluate(rep, ['original'])
              executedAny = true
            }
            if (runCand && candidateSkills && !hasObservedSide(rep, 'candidate')) {
              await ask(rep, 'candidate', candidateSkills, true)
              if (!observeOnly) await evaluate(rep, ['candidate'])
              executedAny = true
            }
            repeatResults.push({
              executionIds: rep.executionIds,
              ...(rep.original && { original: { output: rep.original.output, verdict: rep.originalVerdict } }),
              ...(rep.candidate && { candidate: { output: rep.candidate.output, verdict: rep.candidateVerdict } }),
            })
          }
        }
        return {
          example: exampleNo,
          prompt: targetRow.check.prompt,
          ...(targetRow.observeOnly && { observeOnly: true }),
          ...(matchedExisting && !executedAny && { reused: true }),
          executionIds: targetRow.executionIds,
          ...(targetRow.original && { original: { output: targetRow.original.output, verdict: targetRow.originalVerdict } }),
          ...(targetRow.candidate && { candidate: { output: targetRow.candidate.output, verdict: targetRow.candidateVerdict } }),
          ...(repeatResults.length && { repeats: repeatResults }),
        }
      } finally {
        run.selectedAttempt = prevSelected
      }
    }

    const deadline = run.deadlineAt
    // Explicit delivery-version independent review context (Plan §5.2).
    const acceptance =
      needsDeliveryReview(run) && engines.acceptanceSession
        ? {
            run,
            records,
            session: plannerSession(run, records, 'acceptance', engines.acceptanceSession),
            rawSession: engines.acceptanceSession,
            environmentRoot: root,
            readOriginal: (catalogId: string) => records.savedComponent(run.id, catalogId),
            deadline,
            request,
            baseline,
            catalog: peerCatalog,
            transport: engines.discoveryTransport,
            log: progress('reviewer'),
          }
        : undefined
    if (run.acceptance?.field && !acceptance) throw new Error('这次运行已委托交付版独立复核，请恢复验收会话服务后再继续。')

    async function authorTurn<T>(start: () => Promise<T>): Promise<T> {
      for (;;) {
        assertActive()
        try {
          return await withActivity({ work: 'planner' }, start)
        } catch (error) {
          if (error instanceof StaleEpochError || isPersistenceError(error) || persistenceError !== undefined) throw error
          workerSignal.throwIfAborted()
          if (!(error instanceof PlannerAccessChanged)) throw error
          assertEpoch()
          if (run.collaboration) run.collaboration.continuation = (run.collaboration.continuation ?? 0) + 1
          log('planner', '用户补充、项目知识或授权范围已变化，已保留完成的操作，主 Agent 将从当前进度继续。')
        }
      }
    }

    // 1. Development phase (autonomous authoring + on-demand peer review).
    if (run.phase !== 'evaluation' && run.phase !== 'packaging') {
      if (run.reuseSkill) {
        if (!lockedReplay(run)) throw new Error('缺少已锁定的组件版本')
        if (run.skills.length) validateComponents(run.skills, run.harness)
        run.skill = run.skills[0]
        const reason = contrast
          ? '使用相同的底座和案例对照组件调整前后的表现'
          : '沿用上次的插件，使用本次输入重新对照'
        log('service', reason)
        const usedIds = new Set<string>()
        if (contrast) {
          if (!previous?.comparisons?.length) throw new Error('没有可复测的案例')
          run.protocol = previous.protocol
          run.comparisons = contrastRows(previous, records)
          for (const row of run.comparisons) ensureCaseId(row, usedIds)
        } else {
          const seeded: Comparison[] = []
          if (run.comparisons?.length) {
            for (const row of run.comparisons) {
              if (row.kind === 'development' && !row.publicCase) {
                issuePublicCase(run, seeded.filter((r) => r.kind === 'development').length + 1, row)
              }
              ensureCaseId(row, usedIds)
              seeded.push(row)
            }
          } else {
            if (run.trial?.trim() || run.fileTask) {
              const first = await tasks.trial()
              issuePublicCase(run, 1, first)
              ensureCaseId(first, usedIds)
              run.primaryCaseId = comparisonCaseId(first)
              seeded.push(first)
            }
            const extras = await tasks.developmentExtras(seeded.map((c) => c.check))
            for (const extra of extras) {
              issuePublicCase(run, seeded.length + 1, extra)
              ensureCaseId(extra, usedIds)
              seeded.push(extra)
            }
            if (!run.primaryCaseId && seeded[0]) {
              run.primaryCaseId = comparisonCaseId(seeded[0])
            }
          }
          run.comparisons = seeded
          run.pendingSelection = 1
        }
        run.stage = 'comparing'
        run.attempts!.push({
          id: randomUUID(),
          reason,
          versionKind: run.versionKind === 'bare' ? 'bare' : 'bundle',
          ...(run.versionKind === 'bare' && {
            lineage: { base: 0, components: [], removed: prior.map(s => s.name) },
          }),
          changes: componentChanges(prior, run.skills!).map(
            (change) => (change.action === 'remove' ? '移除 ' : '替换 ') + change.name,
          ),
          skills: run.skills!,
          comparisons: run.comparisons
            .filter((row) => row.kind === 'development')
            .map((row) => structuredClone(row)),
        })
        run.selectedAttempt = 1
        run.phase = 'evaluation'
        log('service', '已锁定对照组合及案例')
      } else {
        log('planner', '主 Agent 正在分析需求并自主推进研发')
        const coordinated = await authorTurn(() =>
          coordinate({
            runtime,
            requestRevision,
            onRegisterPeerRow: (fn) => {
              registerPeerRow = fn
            },
            preparePlan: ensurePlan,
            observe: observePublic,
            run,
            previous,
            engines: {
              ...engines,
              rawSession: engines.session,
              session: plannerSession(run, records, 'author', engines.session, {
                log,
                baseline,
                catalog: peerCatalog,
                transport: engines.discoveryTransport,
                runTrial: runPeerTrial,
                rawSession: engines.session,
              }),
            },
            request,
            records,
            tasks,
            original,
            candidate,
            log: (text, model) => log('planner', text, { model }),
            deadline,
          }),
        )
        registerPeerRow = undefined
        run.comparisons = coordinated
      }
    }

    const recordPriorDeliveryReview = () => {
      if (acceptance || run.priorDeliveryReview) return
      if (previous?.acceptance?.field?.report) {
        // Plan §5.2: when only an older version was independently reviewed,
        // explicitly distinguish reviewed old version vs unreviewed new version.
        run.priorDeliveryReview = {
          runId: previous.id,
          candidate: previous.selectedAttempt,
          reviewedAt: previous.acceptance.updatedAt,
          note: `仅旧版本 #${previous.id.slice(0, 7)} 经过交付版独立复核；本新版本未委托交付版独立复核，本版改动尚未经独立交付复核。`,
        }
      } else if (previous?.priorDeliveryReview) {
        // Carry forward reference to the most recent independently reviewed ancestor
        // across multi-generation unreviewed continuations.
        run.priorDeliveryReview = { ...previous.priorDeliveryReview }
      }
    }

    // 2. Finalize locked target & execute remaining specified/regression comparisons.
    // Plan §6.1 & §6.2: Target & closingCutoffSequence are frozen before entering
    // locked evaluation, delivery review, or packaging. No post-lock inbox reprocessing.
    lockClosingCutoff(run)
    const cleanEarlyStop = !run.comparisons?.length && !run.skills && run.selectionRationale?.candidate === 0
    const allowEmptyReuse = Boolean(
      run.reuseSkill &&
        !contrast &&
        (acceptance ||
          tasks.regressions.length > 0 ||
          records.userVerificationCases(run.id).length > 0),
    )
    if (run.pendingSelection !== undefined) {
      if (
        (run.selectedAttempt ?? 0) !== run.pendingSelection ||
        (!run.comparisons?.length && !cleanEarlyStop && !allowEmptyReuse)
      )
        throw new Error('选定的版本与试用记录不一致。')
      workerSignal.throwIfAborted()
      delete run.pendingSelection
    }
    assertActive()
    if (!run.comparisons?.length && !allowEmptyReuse) {
      if (cleanEarlyStop) {
        recordPriorDeliveryReview()
        const rationale = run.selectionRationale!.reason
        const limitations: string[] = ['本次定制未执行试用案例，主 Agent 已提前停止并说明理由。']
        if (run.trial?.trim() || run.fileTask || run.developmentCases?.length) {
          limitations.push('本次提供的研发任务或案例均未执行和核实，不能据此声称起始版已达标或满足要求。')
        }
        if (needsDeliveryReview(run)) {
          limitations.push('本次已提前停止，未执行交付版独立复核。')
        }
        if (run.priorDeliveryReview && !limitations.includes(run.priorDeliveryReview.note)) {
          limitations.push(run.priorDeliveryReview.note)
        }
        const summary: DeliverySummary = {
          decision: 'no_selection',
          conclusion: rationale,
          limitations,
          checked: 0,
          passed: 0,
        }
        run.recommendation = 'no_selection'
        run.assessment = {
          fulfillment: 'notAssessed',
          baseline: 'notAssessed',
          comparison: 'notCompared',
          contribution: 'notCompared',
          gains: 0,
          losses: 0,
          independentGains: 0,
          gaps: [...limitations],
          gapDetails: { selected: [...limitations], baseline: [...limitations], comparison: [] },
          recommendation: 'abstained',
          next: finish('未执行试用即提前停止，已记录停止理由与未核实范围。'),
        }
        publish(summary)
        assertActive()
        await runUserVerification({
          run,
          runtime,
          records,
          engines,
          targetKind: 'baseline',
          targetCandidate: 0,
          skills: [],
          baseline,
          signal: workerSignal,
          expectedEpoch,
        })
        assertActive()
        run.stage = 'unchanged'
        log('service', run.conclusion ?? summary.conclusion)
        return
      }
      throw new Error('未找到本次锁定的核对案例')
    }
    run.comparisons ??= []
    if (!contrast && run.phase !== 'packaging') {
      const prompts = new Set(run.comparisons.map((c) => caseKey(c.check.prompt, c.check.fileTask)))
      const usedCaseIds = new Set(run.comparisons.map((c) => comparisonCaseId(c)).filter((id): id is string => !!id))
      for (const item of tasks.regressions) {
        if (prompts.has(caseKey(item.check.prompt, item.check.fileTask))) continue
        const preserved = comparisonCaseId(item)
        const uniqueCaseId = preserved && !usedCaseIds.has(preserved) ? preserved : randomUUID()
        usedCaseIds.add(uniqueCaseId)
        const regRow: Comparison = {
          caseId: uniqueCaseId,
          kind: 'regression',
          source: 'history',
          check: item.check,
          ...(item.review && { review: item.review }),
          ...(item.sample && { sample: { ...item.sample, id: uniqueCaseId } }),
          ...(item.materialGroupId && { materialGroupId: item.materialGroupId }),
          ...(item.sourceRunId && { sourceRunId: item.sourceRunId }),
        }
        bindComparisonSample(regRow, {
          id: uniqueCaseId,
          groupId: regRow.materialGroupId,
          scored: !regRow.observeOnly,
        })
        run.comparisons.push(regRow)
      }
    }

    const syncReuseAttemptComparisons = () => {
      if (!run.reuseSkill || !run.attempts?.[0]) return
      const devRows = run.comparisons!.filter((row) => row.kind === 'development')
      run.attempts[0].comparisons = devRows.map((row) => structuredClone(row))
      const primary =
        (run.primaryCaseId ? devRows.find((row) => comparisonCaseId(row) === run.primaryCaseId) : undefined) ??
        devRows[0] ??
        run.comparisons!.find((row) => row.kind !== 'validation')
      if (primary) {
        Object.assign(run.attempts[0], { answer: primary.candidate, verdict: primary.candidateVerdict })
      }
    }

    // 3. Measure locked target & run single-pass delivery-version independent review if explicitly commissioned.
    if (run.phase !== 'packaging') {
      run.stage = 'validating'
      run.phase = 'evaluation'
      log('service', run.policy === 'trial' ? '已锁定试用结果' : '已锁定目标版本，核对剩余案例')
      await runCases(run.comparisons, workerSignal, async c => {
        if (c.observeOnly && (hasObserved(c, 'original') || hasObserved(c, 'candidate'))) return
        await measure(c)
      }, run.comparisons.some(row => row.check.fileTask?.environment) ? 1 : scheduler.capacity.actors)
      syncReuseAttemptComparisons()
      if (run.trialPlan)
        run.trialPlan.progress = planProgress(run.trialPlan, run.comparisons, run.selectedAttempt ?? 0)
      if (acceptance) {
        // Fresh independent context bound to the locked delivery target.
        // Local development consultations (`request_review`) never deduct this review.
        // Findings report directly — no forced rework round or `decideNext` stage (Plan §5.2).
        run.nextAction = { action: 'collect_evidence', owner: 'evaluator', reason: '按委托对选定交付对象执行一次独立复核。' }
        const acceptanceRunner: Runner & { environmentRoot: string; baseline: Skill[] } = {
          checkIndependent: tasks.checkIndependent,
          directProbe: tasks.directProbe,
          grading: { ...request, grade: engines.grade, beforeModelCall: grading.beforeModelCall },
          execute: measure,
          environmentRoot: root,
          baseline,
        }
        await verifyAcceptance(acceptance, acceptanceRunner)
        assertActive()
      } else {
        recordPriorDeliveryReview()
      }
    }

    // 4. Summarize & deliver directly (no fixed closing summary turn or forced approval loop, Plan §6.2).
    const savedDelivery = retryDeliverySummary(run)
    delete run.nextAction
    if (!savedDelivery && run.reuseSkill && run.attempts?.[0]) {
      if (contrast)
        run.contrasts = [{ candidate: 1, report: replayReport(run, prior, records.replayHistory(run)) }]
      syncReuseAttemptComparisons()
    }
    if (savedDelivery) {
      delivering = projectDeliverySummary(run, savedDelivery, records, runtime)
    } else {
      const summary = acceptance
        ? summarizeField(run, root, baseline, runtime, records)
        : run.skills
          ? resultSummary(run.comparisons, run.policy, run.coverage, { baseline, candidate: run.skills }, run)
          : originalSummary(run.comparisons, run.policy, run.coverage, run)
      if (run.priorDeliveryReview && !summary.limitations.includes(run.priorDeliveryReview.note)) {
        summary.limitations = [...summary.limitations, run.priorDeliveryReview.note]
      }
      run.assessment = summary.assessment
      if (!run.skills || run.versionKind === 'bare') {
        if (run.versionKind === 'bare') {
          if (run.skills?.length !== 0 || !run.selectedAttempt || !baseline.length)
            throw new Error('裸底座候选与已锁定的版本不符。')
          summary.conclusion = '候选为无插件的裸底座。' + summary.conclusion + '本次不生成交付包，项目选用和本机安装保持不变。'
          if (summary.decision !== 'alternatives') run.assessment.next = finish('裸底座无需打包。可查看对照结果后选用。')
        }
        publish(summary)
        assertActive()
        await runUserVerification({
          run,
          runtime,
          records,
          engines,
          targetKind: run.versionKind === 'bare' ? 'bare' : 'baseline',
          targetCandidate: run.selectedAttempt,
          skills: [],
          baseline,
          signal: workerSignal,
          expectedEpoch,
        })
        assertActive()
        run.stage = 'unchanged'
        log('service', run.conclusion ?? summary.conclusion)
        return
      }
      delivering = summary
    }
    const checkDelivery = () => {
      const localCheck = canDeliverRun(run, records)
      if (!localCheck.allowed) return localCheck
      const live = records.get(run.id)
      if (live && live !== run) {
        const liveCheck = canDeliverRun(live, records)
        if (!liveCheck.allowed) return liveCheck
        if (liveCheck.distributionRestricted) return liveCheck
      }
      return localCheck
    }
    assertActive()
    const deliveryCheck = checkDelivery()
    if (!deliveryCheck.allowed) {
      throw new Error(deliveryCheck.reason)
    }
    publish(applyDeliveryEvidence(run, delivering))
    run.stage = 'packaging'
    run.phase = 'packaging'
    run.nextAction = { action: 'deliver', owner: 'service', reason: '重装并验证受测版本的交付包。' }
    const deliver = beginDelivery(run, delivering, runtime, root)
    let archive: Uint8Array
    archive = await observe(
      progress('service'),
      { work: 'delivery', candidate: run.selectedAttempt },
      '从 ZIP 重装全部组件，核对 ' + label + ' 版本和启用位置',
      () => {
        assertActive()
        return deliver({
          signal: workerSignal,
          harnessBin,
          verify: verifyWith,
          ask,
          evaluate,
          log: (text) => log('service', text),
        })
      },
    )
    assertActive()
    run.packagedAt = Date.now()
    const prePublishCheck = checkDelivery()
    if (!prePublishCheck.allowed) {
      throw new Error(prePublishCheck.reason)
    }
    const finalSummary = applyDeliveryEvidence(run, delivering)
    publish(finalSummary)
    delete run.nextAction
    if (run.assessment && run.decision !== 'alternatives') {
      run.assessment.next = finish(run.delivery?.counterevidence?.length
        ? '重装复测中出现过失败，已保留各次结果。'
        : run.delivery?.status === 'unverified' ? '已保存交付包，部分必需交付检查未能核实，暂不开放发布。' : '交付检查完成，可以查看结果。')
    }
    assertActive()
    await runUserVerification({
      run,
      runtime,
      records,
      engines,
      targetKind: run.reuseSkill ? 'reused_bundle' : 'candidate',
      targetCandidate: run.selectedAttempt,
      skills: run.skills!,
      baseline,
      archiveBytes: archive,
      archiveSha256: run.delivery?.archiveSha256,
      signal: workerSignal,
      expectedEpoch,
    })
    assertActive()
    const finalDeliveryCheck = checkDelivery()
    if (!finalDeliveryCheck.allowed) {
      throw new Error(finalDeliveryCheck.reason)
    }
    run.stage = 'ready'
    const selfDownload = canSelfDownload(run, records)
    run.restored = Boolean(
      run.delivery &&
        run.delivery.install === 'pass' &&
        run.delivery.remove !== 'fail' &&
        run.delivery.status !== 'failed' &&
        run.delivery.status !== 'interrupted',
    )
    if (!selfDownload.allowed) {
      delete run.downloadUrl
      const { reason } = selfDownload
      if (run.delivery) run.delivery.distributionRestricted = { reason }
      run.limitations = [...new Set([...(run.limitations ?? []), reason])]
      log('service', '已保留交付包和核对结果。' + reason, { zip: archive })
    } else {
      if (run.delivery) delete run.delivery.distributionRestricted
      run.downloadUrl = '/api/customization/runs/' + run.id + '/download'
      log('service', '重装检查通过，已保存本次对照与交付包', { zip: archive })
    }
    return
  } catch (error) {
    if (error instanceof StaleEpochError) {
      closed = true
      abortWorker(error)
      return
    }
    if (persistenceError !== undefined || isPersistenceError(error)) {
      closed = true
      const rootError = persistenceError ?? error
      abortWorker(rootError)
      throw toStorageError(rootError)
    }
    if (closed && run.conversation?.nextRunId) return
    if (closed) return
    if (expectedEpoch !== undefined) {
      let liveEpoch: number
      try {
        liveEpoch = records.executionEpoch(run.id)
      } catch (epochError) {
        closed = true
        abortWorker(epochError)
        throw toStorageError(epochError)
      }
      if (liveEpoch !== expectedEpoch) {
        closed = true
        abortWorker(new StaleEpochError())
        return
      }
    }
    if (!workerSignal.aborted && error instanceof NeedsClarification) {
      run.stage = 'waiting'
      run.question = error.message
      run.replyMode = run.conversation?.closingCutoffSequence === undefined ? error.replyMode : 'revision'
      run.decision = 'clarify'
      run.nextAction = { action: 'ask_user', owner: 'user', reason: run.replyMode === 'message'
        ? '请回复主 Agent 的问题，继续当前任务。'
        : '请在后续委托中确认输入和判据。' }
      try {
        log('planner', run.question)
      } catch (persistErr) {
        if (persistErr instanceof StaleEpochError) return
        throw toStorageError(persistErr)
      }
      return
    }
    const timedOut = externalSignal.aborted && externalSignal.reason?.name === 'TimeoutError'
    const paused = externalSignal.aborted ? externalSignal.reason?.name === 'PauseError' :
      error instanceof ActorUnavailable || error instanceof EnvironmentPending || error instanceof PlannerAccessChanged || error instanceof PlannerStalled
    run.stage = paused ? 'paused' : externalSignal.aborted && !timedOut ? 'cancelled' : 'failed'
    if (timedOut) {
      const limit =
        run.deadlineAt != null && run.resumedAt != null
          ? ' ' + (run.deadlineAt - run.resumedAt) / 1000 + ' 秒'
          : ''
      run.error = '本次执行已达到服务端设置的' + limit + '时限。已保留进度，继续运行时重新计时。'
    }
    if (!externalSignal.aborted) run.error = safeError(error, runtime)
    delete run.downloadUrl
    delete run.restored
    if (run.phase === 'packaging' && run.delivery && (delivering || retryDeliverySummary(run))) {
      run.delivery.status = paused || externalSignal.aborted ? 'interrupted' : 'failed'
      run.delivery.error = run.error ?? '交付已中断，验收结果保留。'
      publish(applyDeliveryEvidence(run, delivering ?? retryDeliverySummary(run)!))
      if (run.delivery.smoke === 'fail') {
        const reason = '重装后的公开复测未通过，已阻止发布。'
        run.nextAction = finish(reason)
      } else {
        run.nextAction = run.stage === 'cancelled'
          ? finish('交付已取消。')
          : { action: 'repair_execution', owner: 'service', reason: '保留实测结论，恢复时可重试交付。' }
      }
      if (run.assessment) run.assessment.next = run.nextAction
    } else {
      delete run.nextAction
      delete run.decision
      delete run.conclusion
    }
    try {
      persistStopState(
        run.error || (paused ? '已暂停，继续时接着处理未完成的步骤' : '本次定制已停止，已保留完成的步骤'),
      )
    } catch (persistErr) {
      if (persistErr instanceof StaleEpochError) return
      throw toStorageError(persistErr)
    }
  }
}
