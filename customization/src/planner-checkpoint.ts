import {
  canCallModelDestination,
  didSessionReadGroup,
  effectiveOutboundPolicy,
  isSharedMaterialRevoked,
  isSnapshotArchived,
} from './controls.ts'
import { messageAllowed, recipientMessages, syncConversationMessages } from './conversation.ts'
import { PlannerAccessChanged } from './planner-tools.ts'
import { batchOwner } from './planner-batches.ts'
import { authorizedReview } from './knowledge.ts'
import { hash } from 'node:crypto'
import type { Run } from '../contract.ts'
import { runSession, type SessionInput } from './planner.ts'
import { registerCompactionMessages } from './planner-compaction.ts'
import { privateContent } from './planner-data.ts'
import { authorEvidence } from './planner-evidence.ts'
import { plannerNotices } from './planner-notices.ts'
import { isPublicRowAuthorized } from './public-execution-evidence.ts'
import type { Records } from './records.ts'
import { plannerOperations } from './tool-operations.ts'

export type PlannerNotice = { id: string; mode: 'initial' | 'steer' | 'followUp'; text: string }

type Operation = { id: string; tool: string }
export type PlannerCheckpoint = {
  schema: 1
  identity: string
  role: 'author' | 'acceptance'
  revision: number
  round: number
  candidate: number
  confirmed: Record<string, number>
  last?: Operation
}

const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value)

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const recomputeTools = new Set(['recompute_records', 'analyze_python'])

function liveRunMessages(run: Run, records: Records | undefined, apiKey: string) {
  if (records) syncConversationMessages(run, records.get(run.id))
  const revision = run.conversation?.revision
  return (run.conversation?.messages ?? []).filter(
    (m) =>
      m.runId === run.id &&
      (revision === undefined || (m.revision ?? revision) === revision) &&
      (m.afterClosingCutoff === true || messageAllowed(m.text, apiKey)),
  )
}

function collectAuthorCounterexamples(run: Run, records?: Records) {
  const items: Record<string, unknown>[] = []
  const devRows = (run.comparisons ?? []).filter(
    (c) => c.kind === 'development' && isPublicRowAuthorized(run, c, records),
  )
  for (const [idx, row] of devRows.entries()) {
    const example = row.publicCase?.example ?? idx + 1
    for (const side of ['candidate', 'original'] as const) {
      const verdict = side === 'candidate' ? row.candidateVerdict : row.originalVerdict
      if (row.error || verdict?.status === 'fail') {
        const execution = row.executionIds?.[side]
        items.push({
          source: 'comparison',
          example,
          side,
          status: row.error ? 'error' : 'fail',
          ...(execution && { execution }),
        })
      }
    }
  }
  for (const [i, attempt] of (run.attempts ?? []).entries()) {
    for (const lesson of attempt.lessons ?? []) {
      if (lesson.conclusion === 'refuted') {
        items.push({
          source: 'experiment',
          candidate: i + 1,
          examples: lesson.evidence.map((e) => e.example),
        })
      }
    }
  }
  return items
}

export function resumeProjection(
  run: Run,
  role: PlannerCheckpoint['role'],
  input: SessionInput,
  records?: Records,
): Pick<SessionInput, 'context' | 'checkpoint' | 'resumeDetails' | 'authorEvidence'> {
  if (!object(input.context)) return { context: input.context }
  const context = { ...input.context }
  const author = role === 'author'
  if (input.finish !== (author ? 'finish' : 'submit_assessment'))
    throw new Error('恢复角色与当前会话不匹配。')
  const evidence = author && records ? authorEvidence(run, records, input) : undefined
  const space = author ? undefined : run.acceptance
  const revision = run.conversation?.revision ?? 1
  const round = (run.rounds?.length ?? 0) + 1
  const candidate = space?.candidate ?? run.selectedAttempt ?? 0
  const operations: Operation[] = []
  let last: Operation | undefined
  const confirmed: Record<string, number> = {}
  const details: Record<string, unknown> = {}
  const counts: Record<string, number> = {}
  function move(source: Record<string, unknown>, fields: string[]) {
    for (const key of fields) {
      const value = source[key]
      delete source[key]
      if (value === undefined) continue
      counts[key] = Array.isArray(value) ? value.length : 1
      if (counts[key]) details[key] = value
    }
  }
  const liveRun = records?.get(run.id) ?? run
  const revokedGroups = (liveRun.materialGroups ?? run.materialGroups ?? [])
    .filter((g) => g.revokedAt !== undefined)
    .map((g) => g.id)
    .sort()

  if (author) {
    const recipient = recipientMessages(run, records, input)
    const deliveredSupplements = recipient.delivered.map((m) => ({
      ...m,
      ...(!m.reply && m.state !== 'answered' && m.state !== 'applied' && { needsReply: true as const }),
    }))
    const pendingConfirmationIds = recipient.pendingConfirmation
    const pendingReplyIds = recipient.unrepliedIds

    const started = run.rounds?.at(-1)?.at ?? 0
    let lastEndedAt = 0
    const allowed = new Set(input.tools.map((t) => t.name))
    for (const step of run.steps ?? []) {
      if (
        step.startedAt < started ||
        step.outcome !== 'done' ||
        !step.endedAt ||
        !step.id ||
        !uuid.test(step.id) ||
        !allowed.has(step.tool)
      )
        continue
      const operation = { id: step.id, tool: step.tool }
      operations.push(operation)
      if (step.endedAt >= lastEndedAt) {
        lastEndedAt = step.endedAt
        last = operation
      }
      confirmed[step.tool] = (confirmed[step.tool] ?? 0) + 1
    }
    if (operations.length) details.confirmedOperations = operations

    // Single copy of each delivered user message body in context.userSupplements (never duplicated in details).
    // Preserve valid pre-start undelivered messages in context.pendingMessages so turn 1 sees them immediately
    // without marking them delivered until the provider request completes (paired with mode: 'initial').
    const pendingIds = new Set(pendingConfirmationIds.map((m) => m.id))
    if (Array.isArray(context.pendingMessages)) {
      const seen = new Set<string>()
      const kept = context.pendingMessages.filter((m): m is Record<string, unknown> => {
        if (
          !object(m) ||
          typeof m.messageId !== 'string' ||
          !pendingIds.has(m.messageId) ||
          seen.has(m.messageId) ||
          typeof m.text !== 'string' ||
          !messageAllowed(m.text, input.model.apiKey)
        )
          return false
        seen.add(m.messageId)
        return true
      })
      if (kept.length) context.pendingMessages = kept
      else delete context.pendingMessages
    } else {
      delete context.pendingMessages
    }
    if (deliveredSupplements.length) context.userSupplements = deliveredSupplements
    else delete context.userSupplements
    if (pendingConfirmationIds.length) context.pendingConfirmationIds = pendingConfirmationIds
    else delete context.pendingConfirmationIds
    if (pendingReplyIds.length) context.pendingReplyIds = pendingReplyIds
    else delete context.pendingReplyIds

    const evidenceEntries: { sequence: number; tool: string; resultRef?: string; probeRef?: string }[] = []
    let recomputationCount = 0
    if (evidence?.journal.last) {
      const check = evidence.check()
      for (const entry of evidence.journal.list(0)) {
        if (!check(entry)) continue
        if (recomputeTools.has(entry.tool)) recomputationCount++
        evidenceEntries.push({
          sequence: entry.sequence,
          tool: entry.tool,
          ...(entry.resultRef && { resultRef: entry.resultRef }),
          ...(entry.probeRef && { probeRef: entry.probeRef }),
        })
      }
    }
    const counterexamples = collectAuthorCounterexamples(run, records)
    const activeSharedIds = (liveRun.sharedUserMaterials ?? run.sharedUserMaterials ?? [])
      .filter((entry) => !isSharedMaterialRevoked(liveRun, entry, records))
      .map((entry) => entry.id)
    const newChanges: Record<string, unknown> = {}
    if (revokedGroups.length) newChanges.revokedMaterialGroups = revokedGroups
    if (activeSharedIds.length) newChanges.sharedUserMaterialIds = activeSharedIds
    if (pendingConfirmationIds.length) newChanges.unconfirmedMessages = pendingConfirmationIds.length
    if ((liveRun.interpretationRevisions?.length ?? 0) > 0)
      newChanges.interpretationRevisions = liveRun.interpretationRevisions!.length
    if (liveRun.regradeSuspension && !privateContent(liveRun.regradeSuspension, input.model.apiKey)) {
      newChanges.regradeSuspension = {
        affectedComparisons: liveRun.regradeSuspension.affectedComparisons,
        reason: liveRun.regradeSuspension.reason,
      }
    }
    if ((liveRun.revocationGeneration ?? 0) > 0) newChanges.revocationGeneration = liveRun.revocationGeneration
    const unansweredQuestion =
      run.stage === 'waiting' && run.question && messageAllowed(run.question, input.model.apiKey)
        ? run.question
        : undefined

    const hasCommittedResumeState =
      object(context.resume) ||
      operations.length > 0 ||
      deliveredSupplements.length > 0 ||
      pendingConfirmationIds.length > 0 ||
      pendingReplyIds.length > 0 ||
      Boolean(evidence?.journal.last) ||
      counterexamples.length > 0 ||
      Object.keys(newChanges).length > 0 ||
      Boolean(unansweredQuestion)

    if (!hasCommittedResumeState) {
      return { context, authorEvidence: evidence }
    }

    const resume = object(context.resume) ? { ...context.resume } : {}
    if (Array.isArray(resume.actions))
      resume.actions = resume.actions.filter(
        (a) => object(a) && typeof a.tool === 'string' && allowed.has(a.tool),
      )
    if (object(context.resume)) move(context, ['previous'])
    move(resume, [
      'failedExecutions',
      'publicCases',
      'publicObservations',
      'baselineDiagnostics',
      'diagnosticProbes',
      'contrasts',
      'candidates',
      'actions',
      'sources',
      'pendingProbe',
    ])
    if (deliveredSupplements.length) counts.userSupplements = deliveredSupplements.length
    if (pendingConfirmationIds.length) counts.pendingConfirmation = pendingConfirmationIds.length
    if (pendingReplyIds.length) counts.pendingReplies = pendingReplyIds.length
    if (counterexamples.length) counts.counterexamples = counterexamples.length
    if (evidenceEntries.length) counts.savedEvidence = evidenceEntries.length
    if (recomputationCount) counts.savedRecomputations = recomputationCount

    const entryPoints: string[] = ['read_tool_result', 'read_session_history']
    if (allowed.has('inspect_trial_execution')) entryPoints.push('inspect_trial_execution')
    if (allowed.has('read_shared_material') && activeSharedIds.length) entryPoints.push('read_shared_material')
    if (run.collaboration) entryPoints.push('read_public_evidence')

    context.resume = {
      instruction: resume.instruction,
      selected: candidate,
      counts,
      completedWork: {
        operations: operations.length,
        tools: confirmed,
        candidates: (run.attempts ?? []).length,
        selected: candidate,
      },
      ...(unansweredQuestion && { unansweredQuestion }),
      ...(Object.keys(newChanges).length && { newChanges }),
      ...(counterexamples.length && { counterexamples }),
      ...(evidenceEntries.length && {
        evidenceIndex: {
          total: evidenceEntries.length,
          recomputations: recomputationCount,
          recent: evidenceEntries.slice(-32),
        },
      }),
      entryPoints,
      read: '按需用 read_tool_result 读取 resumeDetails 的索引和详情。previous 保留当前组件原文。可用 read_session_history 查询本轮仍获准的工具结果。已确认操作无需重复提交。',
    }
  } else {
    if (!space || space.status !== 'running' || space.candidate !== (run.selectedAttempt ?? 0))
      throw new Error('验收空间与恢复阶段不匹配。')
    move(context, ['conditions', 'proofs', 'pending', 'notes', 'comparisons', 'pendingOpinions'])
    const savedCalculations = (space.field?.calculations ?? []).map((calc, idx) => ({
      index: idx + 1,
      ok: calc.ok,
      truncated: Boolean(calc.truncated),
      cites: calc.entries.map((e) => e.cite),
    }))
    if (!Object.keys(details).length && !savedCalculations.length) return { context: input.context }
    for (const key of ['conditions', 'proofs', 'notes']) confirmed[key] = counts[key] ?? 0
    if (savedCalculations.length) counts.calculations = savedCalculations.length
    const entryPoints = ['acceptance_state', 'inspect_records', 'read_tool_result']
    if (savedCalculations.length) entryPoints.push('read_calculation')
    context.resume = {
      counts,
      ...(savedCalculations.length && {
        evidenceIndex: {
          recomputations: savedCalculations.length,
          calculations: savedCalculations.slice(-32),
        },
      }),
      entryPoints,
      read: '用 acceptance_state 刷新当前阶段的验收状态，或按需用 read_tool_result 读取 resumeDetails 中的项目。',
    }
  }
  const revokedSharedMaterials = (liveRun.sharedUserMaterials ?? run.sharedUserMaterials ?? [])
    .filter((entry) => isSharedMaterialRevoked(liveRun, entry, records))
    .map((entry) => entry.id)
    .sort()
  const revokedSharedDevCases = (liveRun.developmentCases ?? run.developmentCases ?? [])
    .filter(
      (entry) =>
        entry.sharedFromUserVerification &&
        isSharedMaterialRevoked(
          liveRun,
          {
            groupId: entry.groupId,
            sourceRunId: entry.sharedFromUserVerification.sourceRunId,
            sourceGroupId: entry.sharedFromUserVerification.sourceGroupId,
          },
          records,
        ),
    )
    .map((entry) => entry.id)
    .sort()
  const revocationGeneration = Math.max(run.revocationGeneration ?? 0, liveRun.revocationGeneration ?? 0)
  const model = input.model
  const identity = hash(
    'sha256',
    JSON.stringify([
      run.projectId ?? run.id,
      run.id,
      run.parentId,
      role,
      revision,
      round,
      candidate,
      space?.id,
      run.modelRoute,
      model.baseUrl,
      model.model,
      model.wireApi,
      model.thinkingLevel,
      input.hostedSearch,
      input.instructions,
      input.tools.map(({ name, parameters }) => [name, parameters]),
      operations,
      confirmed,
      last?.id,
      space?.updatedAt,
      revocationGeneration,
      ...(revokedGroups.length ? [revokedGroups] : []),
      ...(revokedSharedMaterials.length ? [{ revokedSharedMaterials }] : []),
      ...(revokedSharedDevCases.length ? [{ revokedSharedDevCases }] : []),
    ]),
  )
  const checkpoint: PlannerCheckpoint = {
    schema: 1,
    identity,
    role,
    revision,
    round,
    candidate,
    confirmed,
    ...(last && { last }),
  }
  if (author) {
    registerCompactionMessages(checkpoint, () => liveRunMessages(run, records, input.model.apiKey))
  }
  return {
    context,
    ...(evidence && { authorEvidence: evidence }),
    ...(Object.keys(details).length && { resumeDetails: details }),
    checkpoint,
  }
}

export function plannerSession(
  run: Run,
  records: Records,
  role: 'author' | 'acceptance',
  execute: typeof runSession,
  host?: Pick<
    import('./cooperation-review.ts').CollaborationHost,
    'log' | 'checkpoint' | 'baseline' | 'runTrial' | 'rawSession' | 'catalog' | 'transport'
  >,
): typeof runSession {
  return async (input) => {
    let notices: ReturnType<typeof plannerNotices> | undefined
    const initialRevoked = new Set(
      (run.materialGroups ?? []).filter((g) => g.revokedAt !== undefined).map((g) => g.id),
    )
    const initialSharedRevoked = new Set(
      (run.sharedUserMaterials ?? [])
        .filter((entry) => isSharedMaterialRevoked(run, entry, records))
        .map((entry) => entry.id),
    )
    const initialSharedDevRevoked = new Set(
      (run.developmentCases ?? [])
        .filter(
          (entry) =>
            entry.sharedFromUserVerification &&
            isSharedMaterialRevoked(
              run,
              {
                groupId: entry.groupId,
                sourceRunId: entry.sharedFromUserVerification.sourceRunId,
                sourceGroupId: entry.sharedFromUserVerification.sourceGroupId,
              },
              records,
            ),
        )
        .map((entry) => entry.id),
    )
    // Plan §4.2: ONLY stop sessions that actually read the revoked group;
    // revoking an unshared user_only group never disrupts unaffected development/acceptance work.
    const hasRelevantNewRevocation = (latest: Run) => {
      for (const group of latest.materialGroups ?? []) {
        if (group.revokedAt !== undefined && !initialRevoked.has(group.id)) {
          if (didSessionReadGroup(run, group.id) || didSessionReadGroup(latest, group.id)) return true
        }
      }
      if (latest !== run) {
        for (const group of run.materialGroups ?? []) {
          if (group.revokedAt !== undefined && !initialRevoked.has(group.id)) {
            if (didSessionReadGroup(run, group.id)) return true
          }
        }
      }
      for (const entry of latest.sharedUserMaterials ?? []) {
        if (
          !entry.sharedAfterPackaging &&
          !initialSharedRevoked.has(entry.id) &&
          isSharedMaterialRevoked(latest, entry, records)
        ) {
          return true
        }
      }
      for (const entry of latest.developmentCases ?? []) {
        if (
          entry.sharedFromUserVerification &&
          !initialSharedDevRevoked.has(entry.id) &&
          isSharedMaterialRevoked(
            latest,
            {
              groupId: entry.groupId,
              sourceRunId: entry.sharedFromUserVerification.sourceRunId,
              sourceGroupId: entry.sharedFromUserVerification.sourceGroupId,
            },
            records,
          )
        ) {
          return true
        }
      }
      return false
    }
    const liveAuthorized = () => {
      const latest = records.get(run.id) ?? run
      if (isSnapshotArchived(latest)) {
        throw new Error('该记录来自历史快照归档，不自动发起模型外发调用。')
      }
      const perm = canCallModelDestination(input.model.baseUrl, effectiveOutboundPolicy(latest, records))
      if (!perm.allowed) throw new Error(perm.reason)
      if (hasRelevantNewRevocation(latest)) {
        run.revocationGeneration = Math.max(run.revocationGeneration ?? 0, latest.revocationGeneration ?? 0) + 1
        throw new PlannerAccessChanged('已读材料授权被撤回，已立即停用旧会话上下文并从仍有效的输入重开。')
      }
      input.beforeSend?.()
    }
    try {
      liveAuthorized()
      const projected = execute === runSession ? resumeProjection(run, role, input, records) : undefined
      notices = plannerNotices(run, records, role, projected ? { ...input, ...projected } : input)
      const owner = projected && batchOwner(run, role, input, records)
      const session = {
        ...input,
        ...projected,
        ...notices.bindings,
        batchOwner: owner,
        beforeSend: liveAuthorized,
        operations: plannerOperations(run, role, input, projected || records.get(run.id) ? records : undefined),
        reviewAllowed: (grants: Set<string>) => {
          const latest = records.get(run.id) ?? run
          if (hasRelevantNewRevocation(latest)) return false
          return authorizedReview(run, records, grants)
        },
      }
      const cleanRequest = {
        model: session.model,
        signal: session.signal,
        onUsage: session.onUsage,
        onMetrics: session.onMetrics,
        beforeSend: session.beforeSend,
      }
      if (run.collaboration && host && role === 'author' && execute === runSession) {
        const { collaborate } = await import('./cooperation.ts')
        await collaborate(
          {
            run,
            records,
            directory: records.cooperationRoot,
            ...host,
            rawSession: host.rawSession ?? execute,
            request: cleanRequest,
          },
          session,
        )
      } else {
        await execute(session)
      }
    } finally {
      notices?.close()
    }
  }
}
