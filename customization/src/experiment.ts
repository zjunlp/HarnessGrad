import { componentLicenseIssue } from './component-license.ts'
import { installedProject, type InstalledProject } from './deploy-files.ts'
import { isDeepStrictEqual } from 'node:util'
import { needsDeliveryReview } from './review-policy.ts'
import {
  assignTrialSide, developmentAssignment, developmentObligations, ensureCaseId, isFixedTrial, issuePublicCase, matchesDevelopment,
  primaryComparison,
} from './public-cases.ts'
import { mandatoryDevelopment } from './material-groups.ts'
import { matchesAssignment, requiresFreshAnswer } from './case-obligations.ts'
import { comparisonCaseId } from './opinions.ts'
import { summarizeField } from './field/session.ts'
import { randomUUID } from 'node:crypto'
import { experimentScheduler, runCases } from './experiment-scheduler.ts'
import { singleTrialSide } from './experiment-summary.ts'
import { acceptedProbe, publicOrigin, readyProbe } from './field/probe-target.ts'
import { attachTrialExecution, trialProgress, trialSignal } from './trial-control.ts'
import type { PublicObservation } from '../contract.ts'
import { usageCallbacks } from './planner-usage.ts'
import { checkPairWrites, EnvironmentPending, EnvironmentIntegrityError, runTask } from './environments/index.ts'
import { isUngradedTrial } from './assessment-score.ts'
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
import { inbox, lockClosingCutoff, syncConversationMessages } from './conversation.ts'
import {
  canCallModelDestination,
  canDeliverRun,
  canRunIsolatedUse,
  canUseAsBaseline,
  componentSources,
  effectiveComponentOutbound,
  isMaterialGroupRevokedLive,
  canSelfDownload,
  effectiveOutboundPolicy,
  comparisonOutbound,
  resolveComparisonSource,
  isSnapshotArchived,
} from './controls.ts'
import type { Runner } from './acceptance-contract.ts'
import { authorizedReview } from './knowledge.ts'
import {
  isStorageError,
  StaleEpochError,
  stopClock,
  StorageUnavailableError,
  terminal,
  type Records,
} from './records.ts'
import { plannerSession } from './planner-checkpoint.ts'
import { MaterialRevoked, PlannerAccessChanged } from './planner-tools.ts'
import { OutboundBlockedError } from './research-client.ts'
import type { Execution } from './project-contract.ts'
import {
  answerModel, digest, execution, executionReuseConditions, lockEnvironment, matchingAnswer, matchingSubmission,
  executionTarget, prepareExecution, priorSubmission, retriesExecution,
} from './execution.ts'
import { launcherFor } from './answer-runtimes.ts'
import { UnconfirmedArtifacts } from './unconfirmed-artifacts.ts'
import { currentActivity, observe, withActivity, type Progress } from './activity.ts'
import { type DeliverySummary } from './delivery-contract.ts'
import { inheritedEntries, selectedEntries } from './delivery-report.ts'
import { beginDelivery, retryDeliverySummary } from './delivery-attempt.ts'
import { registryComponentSources } from './registry-store.ts'
import { RunCatalog } from './run-catalog.ts'
import { componentChanges, contrastReport, lockedReplay } from './contrast.ts'
import { verifyAcceptance } from './acceptance.ts'
import { sameCheck } from './evidence-overlap.ts'
import { commissionProgress } from './case-obligations.ts'
import { repeatTargets } from './repeat-plan.ts'
import { executeTrial } from './trial-execution.ts'
import { restoreTrialOrder, unfinishedTrial } from './trial-order.ts'
import { coordinate } from './coordinator.ts'
import { CheckIssue, contrastRows, trials } from './trials.ts'
import { observationConflict } from './probe-request.ts'
import { PlannerStalled, SubmissionIssue, runSession } from './planner.ts'
import type { createTask, reviewTask } from './task-review.ts'
import type { Run, Activity, Answer, Comparison, Skill, Verdict } from '../contract.ts'
import { evaluateAnswers, prepareGrading, currentGrading, rebindVerdict, type GradingContext } from './evaluation/engine.ts'
import { publicFiles } from './file-task.ts'
import { modelKeys, type Runtime } from './config.ts'
import type { AnswerAdapter } from './answer-adapters.ts'
import { publicResult } from './diagnosis.ts'
import { isPublicRowAuthorized } from './public-execution-evidence.ts'
import { NeedsClarification, type designChecks, type grade } from './checks.ts'
import type { designTool } from './designer.ts'
import { harnessName, type Harness } from './harness.ts'
import { componentDigest, validateComponents } from './components.ts'
import { commissionSummary, components } from './decision.ts'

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

// Session turns have their own live guard in plannerSession. For individual
// tasks, grading and answers, watch only while the adapter has this request.
// Reuse its per-request check so retries and changes to source grants agree.
function guardedEngines(engines: Engines, records: Records, harness: Harness): Engines {
  async function dispatch<T extends { signal: AbortSignal; beforeSend?: () => void }, R>(
    input: T, send: (input: T) => Promise<R>,
  ) {
    input.signal.throwIfAborted()
    input.beforeSend?.()
    const revoked = new AbortController()
    const signal = AbortSignal.any([input.signal, revoked.signal])
    const unwatch = records.watchAuth?.(() => {
      if (signal.aborted) return
      try { input.beforeSend?.() } catch (error) { revoked.abort(error) }
    })
    try {
      const result = await send({ ...input, signal })
      // An ordinary pause can still seal a late answer privately. A revoked
      // request cannot supply an answer, even if the adapter ignored abort.
      revoked.signal.throwIfAborted()
      return result
    } catch (error) {
      revoked.signal.throwIfAborted()
      throw error
    } finally {
      unwatch?.()
    }
  }
  const adapter = engines.actors[harness]
  return {
    ...engines,
    designChecks: input => dispatch(input, engines.designChecks),
    createTask: input => dispatch(input, engines.createTask),
    reviewTask: input => dispatch(input, engines.reviewTask),
    grade: input => input.check.match === 'exact' ? engines.grade(input) :
      dispatch({ ...input, beforeSend: input.beforeSend ?? input.beforeModelCall }, engines.grade),
    actors: adapter ? {
      ...engines.actors,
      [harness]: { ...adapter, answer: input => dispatch(input, adapter.answer) } satisfies AnswerAdapter,
    } : engines.actors,
  }
}

function safeError(error: unknown, runtime: Runtime) {
  if (
    error instanceof Error &&
    /[\u4e00-\u9fff]/.test(error.message) &&
    !('code' in error) &&
    !error.message.includes('\n') &&
    !modelKeys(runtime).some((key) => key && error.message.includes(key))
  )
    return error.message
  return '该步骤未完成，请检查模型和运行环境后重试'
}

function publicVerdict(run: Run, row: Comparison, output: string, grading: GradingContext) {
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
      isUngradedTrial(prior) ||
      prior.error ||
      prior.candidate?.output !== output ||
      prior.grading?.version !== row.grading?.version ||
      !prior.candidateVerdict?.binding ||
      !currentGrading(prior, grading)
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

function finish(reason: string): NonNullable<Run['nextAction']> {
  return { action: 'finish', owner: 'service', reason }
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
      }
    }
  }
  if (
    persisted.materialReceipt &&
    (!run.materialReceipt || persisted.materialReceipt.effectiveAt >= run.materialReceipt.effectiveAt)
  ) {
    run.materialReceipt = structuredClone(persisted.materialReceipt)
  }
  if (persisted.opinionOperationDigests) run.opinionOperationDigests = {
    ...run.opinionOperationDigests, ...persisted.opinionOperationDigests,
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
        research: run.outboundPolicy.research !== false && persisted.outboundPolicy.research !== false,
        hostedSearch: run.outboundPolicy.hostedSearch && persisted.outboundPolicy.hostedSearch,
      }
    }
  }
}

export async function runExperiment(
  run: Run,
  previous: Run | undefined,
  runtime: Runtime,
  adapters: Engines,
  records: Records,
  externalSignal: AbortSignal,
) {
  const scheduler = experimentScheduler(records)
  const resumedAt = run.resumedAt
  const harness = run.harness ?? 'codex'
  const engines = guardedEngines(adapters, records, harness)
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
        (run.stage === 'failed' && run.rejectedGrading?.status !== 'invalid')
    }
    run.activities.push({
      at: run.updatedAt,
      role,
      text,
      ...(model && { model }),
      trace: {
        stage: run.stage,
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
      (run.stage === 'failed' && run.rejectedGrading?.status !== 'invalid')
    run.activities.push({
      at: run.updatedAt,
      role: 'service',
      text,
      trace: {
        stage: run.stage,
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
  const beforeModel = (baseUrl: string) => () => {
    assertActive()
    const liveRun = records.get(run.id) ?? run
    if (isSnapshotArchived(liveRun)) throw new Error('该记录来自历史快照归档，不自动发起模型调用。')
    const perm = canCallModelDestination(baseUrl, effectiveOutboundPolicy(liveRun, records))
    if (!perm.allowed) throw new OutboundBlockedError(perm.reason)
  }
  const request = {
    model: runtime.planner,
    beforeSend: beforeModel(runtime.planner.baseUrl),
    onWorkspaceActivity: (role: 'planner' | 'reviewer', text: string, trace: NonNullable<Activity['trace']>) =>
      log(role, text, { trace }),
    signal: workerSignal,
    ...usageCallbacks(run),
  }
  const contrast = !!run.variant
  const fixedTrial = isFixedTrial(run)
  const prior = components(run.reuseSkill && !contrast ? run : previous)
  const baseline = contrast ? prior : components(run.baselineId ? records.get(run.baselineId) : undefined)
  const target = (row: Comparison, side?: 'original' | 'candidate') => executionTarget(run, row, side)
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
  const grader = runtime.grader ?? runtime.planner
  const authorizeGrading = beforeModel(grader.baseUrl)
  const grading = {
    model: grader,
    ...usageCallbacks(run, 'grading'),
    grade: engines.grade,
    beforeSend: authorizeGrading,
    beforeModelCall: authorizeGrading,
    gradingProgress: progress('reviewer'),
    get signal() { return trialSignal(request.signal) },
    get receipts() {
      const merged = new Map<string, Execution>()
      for (const entry of run.executionHistory ?? []) merged.set(entry.id, entry)
      for (const [id, entry] of resolvedReceipts) merged.set(id, entry)
      return [...merged.values()]
    },
  }
  // Re-read the exact package before each use, including retries.
  const checkReuse = () => {
    if (run.draftSource) {
      const gate = canRunIsolatedUse(run, records)
      if (!gate.allowed) throw new Error(gate.reason)
    }
    if (!run.reuseSkill || !run.parentId) return
    const source = records.get(run.parentId, projectId)
    if (!source || (source.stage === 'ready' && !records.archive(source.id, source.delivery?.archiveSha256))) throw new Error('无法核实复用组件的来源版本。')
    const gate = canRunIsolatedUse(source, records)
    if (!gate.allowed) throw new Error(gate.reason)
  }
  const checkRowRevocation = (row: Comparison) => {
    checkReuse()
    return comparisonOutbound(run, row, records)
  }
  const gradingFor = (row: Comparison) => {
    checkRowRevocation(row)
    const beforeSend = () => {
      authorizeGrading()
      const permission = canCallModelDestination(grader.baseUrl, checkRowRevocation(row))
      if (!permission.allowed) throw new OutboundBlockedError(permission.reason)
    }
    return { ...grading, beforeSend, beforeModelCall: beforeSend }
  }
  const checkObservation = (row: Comparison) => {
    if (!isUngradedTrial(row)) return
    if (row.grading ||
        (row.observeOnly && (observationConflict(run, row.check) || row.review ||
          (row.kind === 'validation' && (!needsDeliveryReview(run) || !engines.acceptanceSession)))) ||
        [row.originalVerdict, row.candidateVerdict].some(v => v && (!v.ungraded || v.status !== 'uncertain')))
      throw new Error('观察记录与当前任务或评分状态不符。')
  }
  const ensurePlan = async (c: Comparison) => {
    if (isUngradedTrial(c)) return checkObservation(c)
    const record = await prepareGrading(c, gradingFor(c))
    checkRowRevocation(c)
    if (record.status !== 'validated') throw new Error(record.reason ?? '评分方案未通过验证。')
    if ([c.originalVerdict, c.candidateVerdict].some((v) => v?.version && v.version !== record.version))
      throw new Error('已有成绩和评分版本不匹配，请重新复核。')
  }
  const ask = (
    c: Comparison, side: 'original' | 'candidate', skills: Skill[], mode: Parameters<typeof answer>[3] = 'trial',
    installed?: InstalledProject,
  ) => scheduler.answer(c.check, trialSignal(workerSignal), () => answer(c, side, skills, mode, installed))
  const answer = async (
    c: Comparison, side: 'original' | 'candidate', skills: Skill[], mode: 'trial' | 'fresh' | 'observe',
    installed?: InstalledProject,
  ) => {
    const activeSignal = trialSignal(request.signal)
    activeSignal.throwIfAborted()
    assertActive()
    const actorOutbound = () => {
      const issue = componentLicenseIssue(skills, records, 'trial', run)
      if (issue) throw new Error(issue)
      const outbound = checkRowRevocation(c)
      let producer = run
      if (side === 'original' && run.baselineId && skills.length) {
        const base = records.get(run.baselineId, projectId)
        if (!base || (base.stage === 'ready' && !records.archive(base.id, base.delivery?.archiveSha256)))
          throw new Error('无法核实当前对照版本或原交付包。')
        const gate = canUseAsBaseline(base, records, { explicit: run.explicitBaseline || contrast })
        if (!gate.allowed) throw new Error(gate.reason)
        producer = base
      }
      if (side === 'candidate' && !run.reuseSkill) {
        const refs = registryComponentSources(skills, projectId, records)
        if (refs.length) producer = { ...run, reusedComponentSources: [...(run.reusedComponentSources ?? []), ...refs] }
      }
      outbound.remoteModel &&= effectiveComponentOutbound(producer, records).remoteModel
      return outbound
    }
    actorOutbound()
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
        trace: { work: 'answer', ...target(c, side), state: 'failed' },
      })
      if (preflight instanceof DependencyError && c.kind === 'development' && run.phase === 'agent')
        throw new TrialFailure(ticket.reason, ticket.id)
      throw preflight
    }
    const isPrimaryComparison = (row: Comparison) => {
      return run.phase !== 'packaging' && primaryComparison(run, run.comparisons) === row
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
      log(side, '继续使用已保存的答卷', { trace: { work: 'answer', ...target(c, side), state: 'resumed' } })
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
    const prior = mode === 'trial' && !requiresFreshAnswer(run, c, side)
      ? priorSubmission(run, previous, c, ticket, records) : undefined
    if (prior && previous) {
      const sourceRun = records.get(prior.runId, projectId)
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
    const actorPolicy = canCallModelDestination(runtime.actor.baseUrl, actorOutbound())
    if (!actorPolicy.allowed) throw new ActorUnavailable(new Error(actorPolicy.reason))
    checkInstallationDispatch(root, projectId, history, ticket, plan)
    if (sameSlot) ticket.retryOf = localSaved.id
    register()
    ticket.operationId = randomUUID()
    return observe(
      progress(side),
      { work: 'answer', ...target(c, side), operationId: ticket.operationId },
      c.kind === 'validation' ? '执行独立复核用例' : '执行用例',
      async () => {
        const span = currentActivity()!
        let answer
        try {
          activeSignal.throwIfAborted()
          const result = await runTask({
            plan,
            canWrite() {
              activeSignal.throwIfAborted()
              assertActive()
              checkRowRevocation(c)
              if (!inbox(records.get(run.id) ?? run).length) return true
              progress(side)('有待处理的用户来信，本次外部写入未派发。')
              return false
            },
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
            ...(installed && { [installedProject]: installed }),
            skills,
            harnessBin,
            harnessVersion: run.harnessVersion,
            launcher: launcherFor(runtime, harness, run.harnessVersion),
            signal: activeSignal,
            beforeSend: () => {
              assertActive()
              const perm = canCallModelDestination(runtime.actor.baseUrl, actorOutbound())
              if (!perm.allowed) throw new ActorUnavailable(new OutboundBlockedError(perm.reason))
            },
            captureDiagnostics: c.kind === 'development' &&
              (ticket.scope === 'development' || ticket.scope === 'installation') &&
              isPublicRowAuthorized(run, c, records),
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
          const cause = error instanceof ActorUnavailable ? error.cause : error
          const aborted = activeSignal.aborted || workerSignal.aborted || isAbortError(error) ||
            cause instanceof OutboundBlockedError
          ticket.status = aborted || isStale ? 'interrupted' : 'failed'
          ticket.endedAt = Date.now()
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
        row.grading || row.review || observationConflict(run, row.check) || row.originalVerdict || row.candidateVerdict)
      throw new CheckIssue('本次仅允许观察未评分的公开输入。')
    const side = row.candidateNo ? 'candidate' : 'original'
    await ask(row, side, skills, 'observe')
  }
  const evaluate = async (c: Comparison, sides: ('candidate' | 'original')[]) => {
    const activeSignal = trialSignal(request.signal)
    activeSignal.throwIfAborted()
    sides = sides.filter((side) => !c[side === 'candidate' ? 'candidateVerdict' : 'originalVerdict'])
    if (!sides.length) return
    if (isUngradedTrial(c)) {
      for (const side of sides)
        c[side === 'candidate' ? 'candidateVerdict' : 'originalVerdict'] = {
          status: 'uncertain',
          ungraded: true,
          reason: '本次仅观察，未判分。',
        }
      log('reviewer', c.check.fileTask
        ? '仅展示实际输出，跳过评分。未核对交付清单、文件内容或回答正文。' +
          (c.check.fileTask.service ? '未核对服务操作。' : '')
        : '仅展示实际输出，跳过评分')
      return
    }
    const activity = gradingActivity(c)
    await observe(
      progress('reviewer'),
      { work: 'grading', ...target(c), ...(activity.fileGrading && { fileGrading: activity.fileGrading }) },
      activity.start,
      async () => {
        const grades = await scheduler.review(trialSignal(activeSignal), () => evaluateAnswers(c, sides, gradingFor(c)))
        checkRowRevocation(c)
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
    // A recoverable failure on one side cannot settle an unknown outcome
    // or hide a host error on the other side of the comparison.
    let failure: TrialFailure | undefined
    for (const result of results) {
      if (result.status !== 'rejected') continue
      if (
        result.reason instanceof StaleEpochError ||
        isPersistenceError(result.reason) ||
        isAbortError(result.reason) ||
        result.reason instanceof ActorUnavailable ||
        result.reason instanceof OutboundBlockedError ||
        result.reason instanceof EnvironmentIntegrityError ||
        result.reason instanceof EnvironmentPending
      )
        throw result.reason
      if (result.reason instanceof TrialFailure) failure ??= result.reason
    }
    if (failure && results.every(r => r.status === 'fulfilled' || r.reason instanceof TrialFailure)) throw failure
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
  const recordPriorDeliveryReview = () => {
    if (needsDeliveryReview(run) || run.priorDeliveryReview) return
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
  const completeStop = () => {
    assertActive()
    recordPriorDeliveryReview()
    const rows = run.comparisons ?? []
    const answered = rows.filter(row =>
      row.original || row.candidate || run.attempts?.some(attempt => publicResult(attempt, row)?.candidate),
    )
    const unprepared = developmentObligations(run).filter(ref =>
      !isMaterialGroupRevokedLive(run, ref.groupId, records) && !rows.some(row => matchesDevelopment(row, ref)),
    ).length
    const limitations = [
      '未锁定受测版本，未启动后续核验或交付。已有试验仅说明各自受测版本的表现。',
      `公开案例中 ${answered.length} 项已有答卷，${rows.length - answered.length} 项尚无答卷。`,
    ]
    if (unprepared) limitations.push(`还有 ${unprepared} 项用户提供的研发案例未加载核实。`)
    limitations.push(...commissionProgress(run, rows, undefined, records).gaps)
    if (run.recommendationRequest === 'required') limitations.push('未给出约定的选版建议。')
    if (needsDeliveryReview(run)) limitations.push('未执行委托的交付版独立复核。')
    if (run.installationTrials?.length) limitations.push('未生成交付包，约定的装后业务实测未执行。')
    if (run.priorDeliveryReview) limitations.push(run.priorDeliveryReview.note)
    run.conclusion = run.stopReason && authorizedReview(run, records, run.stopReasonGrants ?? [])
      ? run.stopReason : '已停止研发，当前无法查看停止依据。'
    run.limitations = limitations
    run.assessment = {
      fulfillment: 'notAssessed', baseline: 'notAssessed', comparison: 'notCompared', contribution: 'notCompared',
      gains: 0, losses: 0,
      gaps: [...limitations],
      gapDetails: { selected: [...limitations], baseline: [...limitations], comparison: [] },
    }
    run.nextAction = finish('已停止研发，未锁定受测版本。')
    run.stage = 'unchanged'
    log('service', run.conclusion)
  }
  try {
    assertActive()
    // A restart after the stop receipt must neither validate a former working
    // draft as a selected target nor dispatch another operation.
    if (run.stoppedWithoutTarget) return completeStop()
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
      delete run.conclusion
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
      if (isUngradedTrial(row)) return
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
    const tasks = trials(run, previous, records, engines, request, progress('reviewer'), gradingFor)
    const original = async (c: Comparison) => {
      await ask(c, 'original', baseline)
      await evaluate(c, ['original'])
    }
    const candidate = async (c: Comparison, skills: Skill[]) => {
      const result = await ask(c, 'candidate', skills)
      trialSignal(workerSignal).throwIfAborted()
      if (isUngradedTrial(c)) return evaluate(c, ['candidate'])
      if (
        !c.check.fileTask &&
        !c.check.scoring?.criteria.some((m) => m.trace) &&
        c.original?.output === result.output &&
        c.originalVerdict?.binding &&
        c.originalVerdict.version === c.grading?.version &&
        currentGrading(c, grading)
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
      const prior = publicVerdict(run, c, result.output, grading)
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

    const repeat = async (row: Comparison, side: 'original' | 'candidate', skills: Skill[]) => {
      trialSignal(workerSignal).throwIfAborted()
      const ownerSkills = run.attempts?.[target(row).candidate - 1]?.skills
      const issue = savedIssue(row, side === 'original' ? ownerSkills ?? run.skills ?? [] : skills)
      if (issue) throw new CheckIssue(issue)
      await ask(row, side, skills, 'fresh')
      if (!row.observeOnly) await evaluate(row, [side])
    }
    const measure = async (row: Comparison) => {
      const prior = publicOrigin(run, row)
      if (prior) checkRowRevocation(prior)
      const assignment = contrast && row.kind === 'ablation'
        ? developmentObligations(run).find(ref => matchesAssignment(row, ref, run))
        : developmentAssignment(run, row)
      const single = prior && row.candidateOnly ? 'candidate' : singleTrialSide(run, row)
      const requested = contrast ? 'both' : assignment?.side ?? single ?? 'both'
      // A lock on version zero cannot turn a missing candidate into a
      // baseline measurement. The missing side remains visible in coverage.
      if (!run.skills && requested === 'candidate') return
      const side = !run.skills ? 'original' : requested === 'selected' ? 'candidate' : requested
      const { total, pairs } = row.kind === 'validation' ? repeatTargets(row)
        : { total: assignment?.repeats ?? 0, pairs: side === 'both' ? assignment?.repeats ?? 0 : 0 }
      // A version lock does not authorize retrying an unfinished public attempt.
      const skipFirst = !run.reuseSkill && unfinishedTrial(row, run.selectedAttempt ?? 0)
      if (row.source === 'history') log('reviewer', '复测历史案例，单独记录回归结果。')
      await executeTrial(row, {
        side, skills: run.skills, baseline, prior, skipFirst, repeats: total, paired: pairs,
      }, {
        async original(item) {
          if (run.acceptance?.field && run.skills && item.candidateVerdict) {
            const issue = savedIssue(item, run.skills)
            if (issue) throw new Error(issue)
          }
          await original(item)
        },
        candidate,
        compare,
        async repeat(item, target, skills, ordinal, count) {
          log('reviewer', '复测' + (target === 'candidate' ? '候选' : '起始') + '版本在同一输入上的稳定性（' + ordinal + '/' + count + '）')
          await repeat(item, target, skills)
        },
      })
    }
    const catalog = RunCatalog.forRun(run, records)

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
            catalog,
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
          if (error instanceof MaterialRevoked || !(error instanceof PlannerAccessChanged) || run.stoppedWithoutTarget) throw error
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
          : fixedTrial ? '仅试用指定版本' : '固定已有插件，按本次委托核对'
        log('service', reason)
        const usedIds = new Set<string>()
        if (contrast) {
          if (!previous?.comparisons?.length) throw new Error('没有可复测的案例')
          run.protocol = previous.protocol
          run.comparisons = contrastRows(previous, records)
          if (!run.comparisons.length) throw new Error('没有仍可复测的组件对照任务。')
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
            if ((run.trial?.trim() || run.fileTask) && mandatoryDevelopment(run)) {
              const first = await tasks.trial()
              issuePublicCase(run, 1, first)
              ensureCaseId(first, usedIds)
              run.primaryCaseId = comparisonCaseId(first)
              run.trialId ??= run.primaryCaseId
              seeded.push(first)
            }
            const extras = await tasks.developmentExtras()
            for (const extra of extras) {
              issuePublicCase(run, seeded.length + 1, extra)
              ensureCaseId(extra, usedIds)
              seeded.push(extra)
            }
            if (!run.primaryCaseId && seeded[0]) {
              run.primaryCaseId = comparisonCaseId(seeded[0])
            }
          }
          for (const row of seeded) {
            const assignment = developmentAssignment(run, row)
            if (assignment) assignTrialSide(row, assignment.side)
          }
          run.comparisons = seeded
        }
        run.stage = 'comparing'
        run.attempts!.push({
          id: randomUUID(),
          reason,
          requiredEntries: inheritedEntries(run.skills, skill =>
            run.variant?.replace?.some(item => item.name === skill.name) ? undefined : selectedEntries(previous)),
          versionKind: run.versionKind === 'bare' ? 'bare' : 'bundle',
          ...(run.versionKind === 'bare' && {
            lineage: { base: 0, components: [], removed: prior.map(s => s.name) },
          }),
          changes: componentChanges(prior, run.skills!).map(
            (change) => (change.action === 'remove' ? '移除 ' : '替换 ') + change.name,
          ),
          skills: run.skills!,
        })
        run.selectedAttempt = 1
        run.phase = 'evaluation'
        log('service', '已锁定对照组合及案例')
      } else {
        log('planner', '主 Agent 正在分析需求并自主推进研发')
        const coordinated = await authorTurn(() =>
          coordinate({
            runtime,
            catalog,
            preparePlan: ensurePlan,
            observe: observePublic,
            measurements: { grading: gradingFor, repeat },
            run,
            previous,
            engines,
            authorSession: (session, runTrial) => plannerSession(run, records, 'author', session, {
              log, baseline, catalog, runTrial,
              transport: engines.discoveryTransport,
              rawSession: session,
            }),
            request,
            records,
            tasks,
            original,
            candidate,
            compare,
            log: (text, model) => log('planner', text, { model }),
            deadline,
          }),
        )
        run.comparisons = coordinated
      }
    }

    if (run.stoppedWithoutTarget) return completeStop()

    // 2. Finalize locked target & execute remaining comparisons for the current commission.
    // Plan §6.1 & §6.2: Target & closingCutoffSequence are frozen before entering
    // locked evaluation, delivery review, or packaging. No post-lock inbox reprocessing.
    lockClosingCutoff(run)
    if (run.selectionRationale && (run.selectedAttempt ?? 0) !== run.selectionRationale.candidate)
      throw new Error('选定的版本与试用记录不一致。')
    if (!Array.isArray(run.comparisons)) throw new Error('缺少锁版时的试用记录。')
    if (!run.comparisons.length && !run.reuseSkill && !run.selectionRationale)
      throw new Error('缺少锁定目标版本的决定记录。')
    if (run.versionKind) {
      const choice = run.selectedAttempt ? run.attempts?.[run.selectedAttempt - 1] : undefined
      const invalid = run.versionKind === 'baseline'
        ? run.selectedAttempt || run.skills || run.skill
        : !choice || choice.versionKind !== run.versionKind || !isDeepStrictEqual(choice.skills, run.skills) ||
          (run.versionKind === 'bare' ? run.skills?.length !== 0 || !baseline.length : !run.skills?.length)
      if (invalid) throw new Error('锁定的版本与候选记录不一致，请核实原始决定。')
    }
    if (needsDeliveryReview(run) && !acceptance && !retryDeliverySummary(run))
      throw new Error('已委托交付版独立复核，请恢复验收会话服务后再继续。')
    const required = contrast ? [] : developmentObligations(run)
      .filter(ref => !isMaterialGroupRevokedLive(run, ref.groupId, records))
    if (contrast) {
      if (!run.comparisons.length) throw new Error('没有仍可复测的组件对照任务。')
    } else {
      const missing = required.filter(ref =>
        run.comparisons!.filter(row => matchesDevelopment(row, ref)).length !== 1)
      if (missing.length && (!run.stopReason || missing.some(ref => run.comparisons!.some(row => matchesDevelopment(row, ref)))))
        throw new Error('缺少锁版时的公开必测案例或编号冲突，请核对 ' +
          missing.map(ref => ref.groupId + ' / ' + ref.id).join('、') + '。')
    }
    assertActive()
    const replay = run.reuseSkill && run.selectedAttempt ? run.attempts?.[run.selectedAttempt - 1] : undefined

    // 3. Measure locked target & run single-pass delivery-version independent review if explicitly commissioned.
    if (run.phase !== 'packaging') {
      // Rebind on resume too. A checkpoint can land after the answer is
      // saved but before its grade, so both views must use the same rows.
      if (replay) replay.comparisons = run.comparisons.filter(row => row.kind === 'development')
      run.stage = 'validating'
      run.phase = 'evaluation'
      log('service', '已锁定目标版本，核对本次约定和实际测量。')
      await runCases(run.comparisons, workerSignal, async c => {
        if (run.stopReason && c.kind !== 'validation') return
        if (c.kind === 'validation' && run.acceptance?.field) {
          if (!acceptedProbe(run, c) || !readyProbe(run, c)) return
        }
        // Exploratory public observations belong to the version requested
        // before lock. Commissioned observations use sample.scored=false,
        // while independent probes have their own authorized repeat targets.
        if (c.kind === 'development' && c.observeOnly) return
        await measure(c)
      }, run.comparisons.some(row => row.check.fileTask?.environment) ? 1 : scheduler.capacity.actors)
      if (replay) {
        const primary = primaryComparison(run, replay.comparisons) ?? replay.comparisons?.[0] ??
          run.comparisons.find(row => row.kind !== 'validation')
        if (primary) Object.assign(replay, { answer: primary.candidate, verdict: primary.candidateVerdict })
      }
      if (acceptance) {
        // Fresh independent context bound to the locked delivery target.
        // Local development consultations (`request_review`) never deduct this review.
        run.nextAction = { action: 'collect_evidence', owner: 'evaluator', reason: '按委托对选定交付对象执行一次独立复核。' }
        const acceptanceRunner: Runner & { environmentRoot: string; baseline: Skill[] } = {
          checkIndependent: tasks.checkIndependent,
          directProbe: tasks.directProbe,
          grading, gradingFor,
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

    if (contrast && !run.comparisons.some(row => row.original && row.candidate && !row.error))
      throw new Error('本次组件对照缺少两侧实际作答，无法核实目标版本。')

    // 4. Summarize & deliver directly (no fixed closing summary turn or forced approval loop, Plan §6.2).
    const savedDelivery = retryDeliverySummary(run)
    delete run.nextAction
    if (!savedDelivery && replay && contrast)
      run.contrasts = [{ candidate: 1, report: contrastReport(0, prior, run.skills!, run.comparisons) }]
    if (savedDelivery) {
      delivering = savedDelivery
    } else {
      const summary = acceptance
        ? summarizeField(run, root, baseline, records)
        : commissionSummary(run, baseline)
      run.assessment = summary.assessment
      if (!run.skills || run.versionKind === 'bare') {
        if (run.versionKind === 'bare') {
          if (run.skills?.length !== 0 || !run.selectedAttempt || !baseline.length)
            throw new Error('裸底座候选与已锁定的版本不符。')
          run.nextAction = finish('裸底座无需打包。可查看对照结果后选用。')
        }
        publish(summary)
        assertActive()
        run.stage = 'unchanged'
        log('service', run.conclusion ?? summary.conclusion)
        return
      }
      delivering = summary
    }
    if (!run.reuseSkill && run.skills?.length) {
      const refs = registryComponentSources(run.skills, projectId, records)
      // Only follow an explicitly retained component through earlier
      // candidates. A coincidentally identical authored file is independent.
      const draftSkills: Skill[] = []
      const retained = run.skills.filter(skill => {
        const sha = componentDigest(skill)
        let candidate = run.selectedAttempt
        while (candidate) {
          if (candidate === 1 && run.draftSource) {
            draftSkills.push(skill)
            return false
          }
          const item = run.attempts?.[candidate - 1]?.lineage?.components.find(c => c.name === skill.name)
          if (!item || item.digest !== sha || item.sourceDigest !== sha || item.from === undefined ||
              item.from >= candidate) return false
          candidate = item.from
        }
        return candidate === 0
      })
      if (run.baselineId && retained.length) {
        const base = records.get(run.baselineId, projectId)
        if (!base) throw new Error('无法核实沿用组件的起始版本。')
        refs.push(...componentSources(retained, base))
      }
      if (run.draftSource && draftSkills.length) {
        const source = records.get(run.draftSource.runId, projectId)
        if (!source) throw new Error('无法核实沿用组件的草稿来源。')
        refs.push(...componentSources(draftSkills, source, 'draft'))
      }
      run.reusedComponentSources = refs.length ? refs : undefined
    }
    const checkDelivery = () => {
      checkReuse()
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
    publish(delivering)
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
          authorize: () => {
            const check = checkDelivery()
            if (!check.allowed) throw new Error(check.reason)
          },
          trialAccess: row => resolveComparisonSource(run, row, records).usable,
          prepare: ensurePlan,
          ask: (row, side, skills, installed) => ask(row, side, skills, 'fresh', installed),
          evaluate,
          log: (text) => log('service', text),
        })
      },
    )
    assertActive()
    const prePublishCheck = checkDelivery()
    if (!prePublishCheck.allowed) {
      throw new Error(prePublishCheck.reason)
    }
    run.nextAction = finish('交付检查已结束，请查看各项结果。')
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
      log('service', '已保留交付包和核对结果。' + reason, { zip: archive })
    } else {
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
      run.questionId = randomUUID()
      run.replyMode = run.conversation?.closingCutoffSequence === undefined ? error.replyMode : 'revision'
      run.packageLookup = run.replyMode === 'message' ? error.packageLookup : undefined
      run.nextAction = { action: 'ask_user', owner: 'user', reason: run.replyMode === 'message'
        ? '请回复主 Agent 的问题，继续当前任务。'
        : run.reuseSkill ? '请补充对应案例的输入、期望答案或评分方案，沿用本版插件复测。'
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
      error instanceof ActorUnavailable || error instanceof EnvironmentPending || error instanceof PlannerAccessChanged ||
      error instanceof OutboundBlockedError || error instanceof PlannerStalled
    run.stage = paused ? 'paused' : externalSignal.aborted && !timedOut ? 'cancelled' : 'failed'
    if (timedOut) {
      const limit =
        run.deadlineAt != null && resumedAt != null
          ? ' ' + (run.deadlineAt - resumedAt) / 1000 + ' 秒'
          : ''
      run.error = '本次执行已达到服务端设置的' + limit + '时限。已保留进度，继续运行时重新计时。'
    }
    if (!externalSignal.aborted) run.error = safeError(error, runtime)
    delete run.downloadUrl
    delete run.restored
    if (run.phase === 'packaging' && run.delivery && (delivering || retryDeliverySummary(run))) {
      run.delivery.status = paused || externalSignal.aborted ? 'interrupted' : 'failed'
      run.delivery.error = run.error ?? '交付已中断，验收结果保留。'
      publish(delivering ?? retryDeliverySummary(run)!)
      run.nextAction = run.stage === 'cancelled'
        ? finish('交付已取消。')
        : { action: 'repair_execution', owner: 'service', reason: '保留实测结论，恢复时可重试交付。' }
    } else {
      delete run.nextAction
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
