import type { AcceptanceCase, Answer, Check, Comparison, Run, Skill, Verdict } from '../contract.ts'
import type { Runtime } from './config.ts'
import type { Engines } from './experiment.ts'
import { StaleEpochError, type Records } from './records.ts'
import type { Execution } from './project-contract.ts'
import {
  type UserVerificationCaseRecord,
  type UserVerificationReport,
  type UserVerificationResult,
} from './material-groups.ts'
import { canCallModelDestination, effectiveOutboundPolicy, isSnapshotArchived } from './controls.ts'
import { answerModel, digest, prepareExecution } from './execution.ts'
import { launcherFor } from './answer-runtimes.ts'
import { runTask } from './environments/index.ts'
import { publicFiles } from './file-task.ts'
import { deliveryPaths, hasFileReference } from './file-contract.ts'
import { evaluateAnswers, prepareGrading } from './evaluation/engine.ts'
import { inspectZip } from './deploy.ts'
import { recoverSubmission } from './sealed-submission.ts'

class UnknownInFlightError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'UnknownInFlightError'
  }
}

class VerificationBlockedError extends Error {
  blockReason: string
  constructor(blockReason: string, message: string) {
    super(message)
    this.name = 'VerificationBlockedError'
    this.blockReason = blockReason
  }
}

export function isDeterministicUserCase(item: AcceptanceCase): boolean {
  if (item.scoring) {
    return !item.scoring.criteria.some((c) => c.kind === 'model')
  }
  if (item.exact) return true
  if (item.fileTask && hasFileReference(item.fileTask) && !item.expected?.trim()) return true
  return false
}

function buildUserCheck(record: UserVerificationCaseRecord): Check {
  const { prompt, expected = '', exact, fileTask, scoring } = record.case
  if (scoring) {
    return {
      label: `用户核验 #${record.index}`,
      prompt,
      scoring,
      ...(fileTask && { fileTask }),
      expected: expected || scoring.criteria.map((c) => c.requirement).join('\n'),
      match: 'rubric',
      purpose: '仅供用户核验',
      inputSource: 'user',
    }
  }
  if (fileTask && expected && (fileTask.reply || !deliveryPaths(fileTask).length)) {
    return {
      label: `用户核验 #${record.index}`,
      prompt,
      fileTask,
      expected,
      match: exact ? 'exact' : 'rubric',
      purpose: '仅供用户核验',
      inputSource: 'user',
      scoring: { criteria: [{ id: 'Q1', kind: exact ? 'text' : 'model', requirement: '回答正文', expected }] },
    }
  }
  if (fileTask) {
    return {
      label: `用户核验 #${record.index}`,
      prompt,
      fileTask,
      expected: expected || (Object.keys(fileTask.outputs).length ? '交付 ' + deliveryPaths(fileTask).join('、') : ''),
      match: 'exact',
      purpose: '仅供用户核验',
      inputSource: 'user',
    }
  }
  return {
    label: `用户核验 #${record.index}`,
    prompt,
    expected,
    match: exact ? 'exact' : 'rubric',
    purpose: '仅供用户核验',
    inputSource: 'user',
  }
}

export interface RunUserVerificationOptions {
  run: Run
  runtime: Runtime
  records: Records
  engines: Engines
  targetKind: UserVerificationReport['targetKind']
  targetCandidate?: number
  skills: Skill[]
  baseline: Skill[]
  archiveBytes?: Uint8Array
  archiveSha256?: string
  expectedEpoch?: number
  signal: AbortSignal
}

// Isolated user-only verification pipeline (Plan Section 5.3 & 3.3).
// Reuses existing execution, grading and sealed workspace storage without
// writing back to development state, author delivery notes, or ordinary acceptance.
// Registers every execution ticket durably BEFORE external dispatch and refuses
// to silently replay unknown in-flight or unverified persistent-write executions.
export async function runUserVerification(
  options: RunUserVerificationOptions,
): Promise<UserVerificationReport | undefined> {
  const {
    runtime,
    records,
    engines,
    targetKind,
    targetCandidate,
    baseline,
    archiveBytes,
    archiveSha256,
    expectedEpoch,
    signal,
  } = options
  let run = records.get(options.run.id) ?? options.run
  if (isSnapshotArchived(options.run) || isSnapshotArchived(run)) {
    throw new Error('该记录来自历史快照归档（只读），不可原地运行用户核验。')
  }
  const assertCurrentEpoch = () => {
    if (expectedEpoch !== undefined && records.executionEpoch(run.id) !== expectedEpoch) {
      throw new StaleEpochError()
    }
  }
  assertCurrentEpoch()
  const cases = records.userVerificationCases(run.id)
  if (!cases.length) return undefined

  signal.throwIfAborted()
  const harness = run.harness ?? 'codex'
  const harnessBin = runtime.binaries?.[harness].get(run.harnessVersion)
  const adapter = engines.actors[harness]

  // When verifying a delivered package, inspect and execute the actual package skills.
  let targetSkills = options.skills
  let packageBlockReason: string | undefined
  if (archiveBytes) {
    try {
      const inspected = inspectZip(archiveBytes)
      if (archiveSha256 && inspected.sha256 !== archiveSha256) {
        packageBlockReason = '交付包摘要与已核验记录不一致，已停止用户核验派发。'
      } else {
        targetSkills = inspected.skills
      }
    } catch {
      packageBlockReason = '无法解析交付包以执行用户核验，已停止派发。'
    }
  }

  const results: UserVerificationResult[] = []
  const projectId = run.projectId ?? run.id
  const root = records.environmentRoot

  async function executeSide(
    liveRun: Run,
    record: UserVerificationCaseRecord,
    row: Comparison,
    side: 'original' | 'candidate',
    skills: Skill[],
  ): Promise<{ answer: Answer; executionId: string; ticket: ReturnType<typeof prepareExecution>['ticket'] }> {
    const start = Date.now()
    const { ticket, plan, error: preflight } = prepareExecution(liveRun, runtime, row, side, skills)
    ticket.scope = 'user_verification'
    if (preflight) {
      throw preflight
    }
    const targetKey = digest([targetKind, targetCandidate ?? null, archiveSha256 ?? null, ticket.version])
    const prior = records.userVerificationExecution(liveRun.id, record.id, side, targetKey)
    if (prior) {
      const recovered = recoverSubmission(root, projectId, prior)
      if (recovered && prior.version === ticket.version) {
        // Preserve the prior ticket intact (never overwrite prior.status = 'reused'
        // destroying its original completed/interrupted history). Record the reuse
        // separately referencing the original execution.
        assertCurrentEpoch()
        const reusedTicket: Execution = {
          ...ticket,
          status: 'reused',
          retryOf: prior.id,
          reusedFrom: { runId: liveRun.id, id: prior.id },
          receipt: recovered.receipt,
          answerDigest: digest(recovered.answer),
          endedAt: Date.now(),
        }
        records.saveUserVerificationExecution(
          liveRun.id,
          record.id,
          side,
          `${targetKey}:reuse:${reusedTicket.id}`,
          reusedTicket,
        )
        const evalTicket: Execution = {
          ...prior,
          status: 'completed',
          receipt: recovered.receipt,
          answerDigest: digest(recovered.answer),
          endedAt: prior.endedAt ?? Date.now(),
        }
        return { answer: recovered.answer, executionId: prior.id, ticket: evalTicket }
      }
      if (prior.status === 'running' || ((prior.status === 'interrupted' || prior.status === 'failed') && prior.taskEnvironment)) {
        throw new UnknownInFlightError(
          '该用户核验存在在途或结果不明的外部/环境操作（执行编号 ' +
            prior.id +
            '），未静默重放。请先核对外部状态后再决定是否重新核验。',
        )
      }
      records.saveUserVerificationExecution(
        liveRun.id,
        record.id,
        side,
        `${targetKey}:prior:${prior.id}`,
        prior,
      )
      ticket.retryOf = prior.id
    }

    // Re-check live revocation, epoch and outbound destination permission
    // right before persisting intent & dispatching.
    assertCurrentEpoch()
    const latest = records.get(liveRun.id) ?? liveRun
    if (isSnapshotArchived(latest)) {
      throw new Error('该记录来自历史快照归档（只读），不可原地运行用户核验。')
    }
    const latestGroup = latest.materialGroups?.find((g) => g.id === record.groupId)
    if (!latestGroup || latestGroup.revokedAt !== undefined) {
      throw new VerificationBlockedError(
        'material_revoked',
        !latestGroup
          ? '该仅供用户核验材料组未找到有效授权记录，已按默认拒绝原则阻止派发执行。'
          : '该仅供用户核验材料组已被撤权，未派发执行。',
      )
    }
    const livePolicy = effectiveOutboundPolicy(latest, records)
    const liveActorPerm = canCallModelDestination(runtime.actor.baseUrl, livePolicy)
    if (!liveActorPerm.allowed) {
      throw new VerificationBlockedError('actor_destination_blocked', liveActorPerm.reason)
    }

    // Durable registration BEFORE external dispatch (no DB transaction held across runTask).
    ticket.status = 'running'
    records.saveUserVerificationExecution(liveRun.id, record.id, side, targetKey, ticket)

    let rawAnswer: Awaited<ReturnType<typeof runTask>>['answer'] | undefined
    try {
      const result = await runTask(
        {
          plan,
          root,
          projectId,
          operationId: ticket.id,
          attemptId: ticket.id,
          version: ticket.version,
          prompt: row.check.prompt,
          files: publicFiles(row.check),
          signal,
          service: row.check.fileTask?.service,
        },
        ({ prompt, files }) =>
          adapter!.answer({
            files,
            model: answerModel(liveRun, runtime),
            prompt,
            dependencySha256: ticket.dependencies?.sha256,
            skills,
            harnessBin,
            harnessVersion: liveRun.harnessVersion,
            launcher: launcherFor(runtime, harness, liveRun.harnessVersion),
            signal,
            beforeSend: () => {
              assertCurrentEpoch()
              const fresh = records.get(liveRun.id) ?? liveRun
              const freshGroup = fresh.materialGroups?.find((g) => g.id === record.groupId)
              if (!freshGroup || freshGroup.revokedAt !== undefined) {
                throw new VerificationBlockedError(
                  'material_revoked',
                  !freshGroup
                    ? '该仅供用户核验材料组未找到有效授权记录，已按默认拒绝原则阻止模型请求。'
                    : '该仅供用户核验材料组已被撤权，已中止模型请求。',
                )
              }
              const perm = canCallModelDestination(runtime.actor.baseUrl, effectiveOutboundPolicy(fresh, records))
              if (!perm.allowed) {
                throw new VerificationBlockedError('actor_destination_blocked', perm.reason)
              }
            },
            onActivity: () => {},
          }),
      )
      ticket.receipt = result.receipt
      rawAnswer = result.answer
      signal.throwIfAborted()
      const answer: Answer = { ...rawAnswer, output: rawAnswer.output ?? '', durationMs: Date.now() - start }
      ticket.status = 'completed'
      ticket.endedAt = Date.now()
      ticket.answerDigest = digest(answer)
      records.saveUserVerificationExecution(liveRun.id, record.id, side, targetKey, ticket)
      return { answer, executionId: ticket.id, ticket }
    } catch (error) {
      ticket.status = signal.aborted ? 'interrupted' : 'failed'
      ticket.endedAt = Date.now()
      ticket.reason = error instanceof Error ? error.message : '用户核验执行中断或失败。'
      if (rawAnswer) {
        ticket.late = { ...rawAnswer, output: rawAnswer.output ?? '', durationMs: Date.now() - start }
        ticket.answerDigest = digest(ticket.late)
      }
      records.saveUserVerificationExecution(liveRun.id, record.id, side, targetKey, ticket)
      throw error
    }
  }

  for (const record of cases) {
    signal.throwIfAborted()
    // Refresh live control & revocation state before each case dispatch.
    run = records.get(run.id) ?? run
    const checkedAt = Date.now()
    const group = run.materialGroups?.find((g) => g.id === record.groupId)
    if (!group || group.revokedAt !== undefined) {
      results.push({
        caseId: record.id,
        groupId: record.groupId,
        index: record.index,
        mandatory: record.mandatory,
        status: 'blocked',
        reason: !group
          ? '该仅供用户核验材料组未找到有效授权记录，已按默认拒绝原则阻止派发执行。'
          : '该仅供用户核验材料组已被撤权，未派发执行。',
        targetKind,
        targetCandidate,
        archiveSha256,
        checkedAt,
        method: 'blocked',
        blockReason: 'material_revoked',
      })
      continue
    }
    if (packageBlockReason) {
      results.push({
        caseId: record.id,
        groupId: record.groupId,
        index: record.index,
        mandatory: record.mandatory,
        status: 'blocked',
        reason: packageBlockReason,
        targetKind,
        targetCandidate,
        archiveSha256,
        checkedAt,
        method: 'blocked',
        blockReason: 'package_invalid',
      })
      continue
    }
    if (!adapter?.answer || (runtime.binaries && !harnessBin)) {
      results.push({
        caseId: record.id,
        groupId: record.groupId,
        index: record.index,
        mandatory: record.mandatory,
        status: 'blocked',
        reason: '答题底座或运行时不可用，已停止用户核验派发。',
        targetKind,
        targetCandidate,
        archiveSha256,
        checkedAt,
        method: 'blocked',
        blockReason: 'harness_unavailable',
      })
      continue
    }
    const policy = effectiveOutboundPolicy(run, records)
    const actorPerm = canCallModelDestination(runtime.actor.baseUrl, policy)
    const graderPerm = canCallModelDestination(runtime.planner.baseUrl, policy)
    if (!actorPerm.allowed) {
      results.push({
        caseId: record.id,
        groupId: record.groupId,
        index: record.index,
        mandatory: record.mandatory,
        status: 'blocked',
        reason: actorPerm.reason,
        targetKind,
        targetCandidate,
        archiveSha256,
        checkedAt,
        method: 'blocked',
        blockReason: 'actor_destination_blocked',
      })
      continue
    }
    const deterministic = isDeterministicUserCase(record.case)
    if (!deterministic && !graderPerm.allowed) {
      results.push({
        caseId: record.id,
        groupId: record.groupId,
        index: record.index,
        mandatory: record.mandatory,
        status: 'blocked',
        reason: '该核验题需要模型判分，但当前策略已禁止向远端判分模型外发。',
        targetKind,
        targetCandidate,
        archiveSha256,
        checkedAt,
        method: 'blocked',
        blockReason: 'grader_destination_blocked',
      })
      continue
    }

    const check = buildUserCheck(record)
    const row: Comparison = {
      kind: 'validation',
      source: 'user',
      materialGroupId: record.groupId,
      check,
    }
    let liveGradingBlock: { blockReason: string; message: string } | undefined
    const beforeModelCall = () => {
      assertCurrentEpoch()
      const latest = records.get(run.id) ?? run
      const latestGroup = latest.materialGroups?.find((g) => g.id === record.groupId)
      if (!latestGroup || latestGroup.revokedAt !== undefined) {
        liveGradingBlock = {
          blockReason: 'material_revoked',
          message: !latestGroup
            ? '该仅供用户核验材料组未找到有效授权记录，已阻止模型判分调用。'
            : '该仅供用户核验材料组已被撤权，已阻止模型判分调用。',
        }
        throw new VerificationBlockedError(liveGradingBlock.blockReason, liveGradingBlock.message)
      }
      const latestPolicy = effectiveOutboundPolicy(latest, records)
      const latestGraderPerm = canCallModelDestination(runtime.planner.baseUrl, latestPolicy)
      if (!latestGraderPerm.allowed) {
        liveGradingBlock = {
          blockReason: 'grader_destination_blocked',
          message: '该核验题需要模型判分，但当前策略已禁止向远端判分模型外发。',
        }
        throw new VerificationBlockedError(liveGradingBlock.blockReason, liveGradingBlock.message)
      }
    }
    const gradingCtx = {
      model: runtime.planner,
      signal,
      grade: engines.grade,
      beforeModelCall,
    }

    try {
      const gradingRecord = await prepareGrading(row, gradingCtx)
      if (liveGradingBlock) {
        results.push({
          caseId: record.id,
          groupId: record.groupId,
          index: record.index,
          mandatory: record.mandatory,
          status: 'blocked',
          reason: liveGradingBlock.message,
          targetKind,
          targetCandidate,
          archiveSha256,
          checkedAt: Date.now(),
          method: 'blocked',
          blockReason: liveGradingBlock.blockReason,
        })
        continue
      }
      if (gradingRecord.status !== 'validated') {
        results.push({
          caseId: record.id,
          groupId: record.groupId,
          index: record.index,
          mandatory: record.mandatory,
          status: 'blocked',
          reason: gradingRecord.reason ?? '用户核验判据未通过预检。',
          targetKind,
          targetCandidate,
          archiveSha256,
          checkedAt: Date.now(),
          method: 'blocked',
          blockReason: 'grading_invalid',
        })
        continue
      }
      row.grading = gradingRecord

      const side: 'original' | 'candidate' = targetKind === 'baseline' ? 'original' : 'candidate'
      const primary = await executeSide(run, record, row, side, targetKind === 'baseline' ? baseline : targetSkills)
      row[side] = primary.answer
      row.executionIds = { [side]: primary.executionId }
      const evalReceipts = [primary.ticket]

      let baselineExecutionId: string | undefined
      const needsBaseline = side === 'candidate' && run.policy === 'repair'
      if (needsBaseline) {
        const baseExec = await executeSide(run, record, row, 'original', baseline)
        row.original = baseExec.answer
        row.executionIds.original = baseExec.executionId
        baselineExecutionId = baseExec.executionId
        evalReceipts.push(baseExec.ticket)
      }

      const sides: ('original' | 'candidate')[] = needsBaseline ? ['original', 'candidate'] : [side]
      const verdicts = await evaluateAnswers(row, sides, { ...gradingCtx, receipts: evalReceipts })
      let primaryVerdict: Verdict | undefined
      let originalVerdict: Verdict | undefined
      let candidateVerdict: Verdict | undefined
      sides.forEach((s, i) => {
        if (s === 'original') originalVerdict = verdicts[i]
        else candidateVerdict = verdicts[i]
        if (s === side) primaryVerdict = verdicts[i]
      })

      results.push({
        caseId: record.id,
        groupId: record.groupId,
        index: record.index,
        mandatory: record.mandatory,
        status: primaryVerdict?.status ?? 'uncertain',
        reason: primaryVerdict?.reason ?? '未能获得明确核验结论。',
        targetKind,
        targetCandidate,
        archiveSha256,
        executionId: primary.executionId,
        ...(baselineExecutionId && { baselineExecutionId }),
        ...(originalVerdict && { originalVerdict }),
        ...(candidateVerdict && { candidateVerdict }),
        ...(row.original && { original: row.original }),
        ...(row.candidate && { candidate: row.candidate }),
        checkedAt: Date.now(),
        method: deterministic ? 'deterministic' : 'model_graded',
      })
    } catch (error) {
      signal.throwIfAborted()
      if (error instanceof StaleEpochError) throw error
      if (error instanceof VerificationBlockedError || liveGradingBlock) {
        const blockReason =
          error instanceof VerificationBlockedError ? error.blockReason : liveGradingBlock!.blockReason
        const reason =
          error instanceof VerificationBlockedError ? error.message : liveGradingBlock!.message
        results.push({
          caseId: record.id,
          groupId: record.groupId,
          index: record.index,
          mandatory: record.mandatory,
          status: 'blocked',
          reason,
          targetKind,
          targetCandidate,
          archiveSha256,
          checkedAt: Date.now(),
          method: 'blocked',
          blockReason,
        })
        continue
      }
      if (error instanceof UnknownInFlightError) {
        results.push({
          caseId: record.id,
          groupId: record.groupId,
          index: record.index,
          mandatory: record.mandatory,
          status: 'blocked',
          reason: error.message,
          targetKind,
          targetCandidate,
          archiveSha256,
          checkedAt: Date.now(),
          method: 'blocked',
          blockReason: 'unknown_in_flight',
        })
        continue
      }
      results.push({
        caseId: record.id,
        groupId: record.groupId,
        index: record.index,
        mandatory: record.mandatory,
        status: 'unmeasured',
        reason: error instanceof Error ? error.message : '用户核验执行未完成。',
        targetKind,
        targetCandidate,
        archiveSha256,
        checkedAt: Date.now(),
        method: deterministic ? 'deterministic' : 'model_graded',
      })
    }
  }

  let mandatoryPassed = 0
  let mandatoryFailed = 0
  let mandatoryUnmeasured = 0
  let optionalPassed = 0
  let optionalFailed = 0
  let optionalUnmeasured = 0
  let anyBlocked = false
  let mandatoryBlocked = false
  for (const r of results) {
    if (r.status === 'blocked') {
      anyBlocked = true
      if (r.mandatory) mandatoryBlocked = true
    }
    if (r.mandatory) {
      if (r.status === 'pass') mandatoryPassed++
      else if (r.status === 'fail') mandatoryFailed++
      else mandatoryUnmeasured++
    } else {
      if (r.status === 'pass') optionalPassed++
      else if (r.status === 'fail') optionalFailed++
      else optionalUnmeasured++
    }
  }

  const mandatoryTotal = mandatoryPassed + mandatoryFailed + mandatoryUnmeasured
  let status: UserVerificationReport['status'] = 'passed'
  let constraintReason: string | undefined
  if (mandatoryFailed > 0) {
    status = 'failed'
    constraintReason =
      '仅供用户核验的必检项有 ' +
      mandatoryFailed +
      ' 项未通过，已撤下失去依据的推荐，不能据此认定起始版更好。结果仅对有权用户可见，未传回研发或触发返工。'
  } else if (mandatoryBlocked && mandatoryUnmeasured > 0) {
    status = 'blocked'
    constraintReason =
      '仅供用户核验的必检项有 ' +
      mandatoryUnmeasured +
      ' 项因权限或运行条件受阻而未完成，不能声称全部达标。'
  } else if (mandatoryUnmeasured > 0) {
    status = 'incomplete'
    constraintReason =
      '仅供用户核验的必检项有 ' +
      mandatoryUnmeasured +
      ' 项缺测或未定，不能声称全部达标。'
  } else if (mandatoryTotal === 0 && results.length > 0) {
    if (optionalFailed > 0) status = 'failed'
    else if (anyBlocked) status = 'blocked'
    else if (optionalUnmeasured > 0) status = 'incomplete'
    else status = 'passed'
  }

  const report: UserVerificationReport = {
    runId: run.id,
    targetKind,
    ...(targetCandidate !== undefined && { targetCandidate }),
    ...(archiveSha256 && { archiveSha256 }),
    completedAt: Date.now(),
    status,
    mandatoryPassed,
    mandatoryFailed,
    mandatoryUnmeasured,
    optionalPassed,
    optionalFailed,
    optionalUnmeasured,
    recommendationConstrained: Boolean(constraintReason),
    ...(constraintReason && { constraintReason }),
    results,
  }
  assertCurrentEpoch()
  records.saveUserVerificationReport(run.id, report)
  return report
}

// Apply mandatory user-only verification constraints to the user-facing conclusion
// WITHOUT mutating development state, author delivery notes, or inferring baseline is better.
// Preserves the untouched original development opinion in `developmentOpinion` separately
// so the user-facing conclusion never splices contradictory recommendation text (Plan §5.3).
export function applyUserVerificationConstraint<
  T extends Pick<
    Run,
    'decision' | 'recommendation' | 'conclusion' | 'limitations' | 'assessment' | 'developmentOpinion'
  >,
>(run: T, report?: UserVerificationReport): T {
  if (!report || !report.recommendationConstrained) return run
  const next: T = { ...run }
  const reason = report.constraintReason!
  const limitations = [...new Set([...(run.limitations ?? []), reason])]
  next.limitations = limitations
  if (!next.developmentOpinion) {
    next.developmentOpinion = {
      ...(run.decision !== undefined && { decision: run.decision }),
      ...(run.conclusion !== undefined && { conclusion: run.conclusion }),
      ...(run.assessment?.fulfillment !== undefined && { fulfillment: run.assessment.fulfillment }),
      ...(run.assessment?.recommendation !== undefined && { recommendation: run.assessment.recommendation }),
    }
  }
  const affectsCandidate = report.targetKind !== 'baseline'
  const originalDecision = next.developmentOpinion?.decision ?? run.decision
  const unrelatedBaselineKeep =
    next.decision === 'keep' && originalDecision === 'keep' && affectsCandidate
  const withdrawable =
    next.decision === 'adopt' ||
    next.decision === 'alternatives' ||
    next.decision === 'recommend' ||
    (next.decision === 'keep' && report.targetKind === 'baseline')
  if (report.mandatoryFailed > 0) {
    if (withdrawable) {
      next.decision = 'no_selection'
      delete next.recommendation
    }
    if (next.assessment) {
      next.assessment = {
        ...next.assessment,
        fulfillment: 'unmet',
        ...(next.assessment.recommendation === 'proposed' &&
          !unrelatedBaselineKeep && { recommendation: 'stale' }),
      }
    }
    next.conclusion = unrelatedBaselineKeep && next.conclusion ? `${reason} ${next.conclusion}` : reason
  } else if (
    report.mandatoryUnmeasured > 0 ||
    report.status === 'blocked' ||
    report.status === 'incomplete'
  ) {
    if (withdrawable) {
      next.decision = 'no_selection'
      delete next.recommendation
    }
    if (next.assessment) {
      next.assessment = {
        ...next.assessment,
        fulfillment: next.assessment.fulfillment === 'unmet' ? 'unmet' : 'unverified',
        ...(next.assessment.recommendation === 'proposed' &&
          !unrelatedBaselineKeep && { recommendation: 'stale' }),
      }
    }
    next.conclusion = unrelatedBaselineKeep && next.conclusion ? `${reason} ${next.conclusion}` : reason
  }
  return next
}
