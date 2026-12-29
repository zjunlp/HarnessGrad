import {
  canCallModelDestination,
  canRunIsolatedUse,
  hasRestrictedSessionMaterial,
  hostedSearchPermitted,
  sessionRevocations,
  effectiveSessionOutbound,
  isSnapshotArchived,
} from './controls.ts'
import { currentMessages, messageAllowed, recipientMessages, syncConversationMessages } from './conversation.ts'
import { MaterialRevoked, PlannerAccessChanged } from './planner-tools.ts'
import { networkResearchTools } from './research-access.ts'
import { OutboundBlockedError } from './research-client.ts'
import { batchOwner } from './planner-batches.ts'
import { authorizedReview } from './knowledge.ts'
import { hash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { Run } from '../contract.ts'
import { runSession, type SessionInput } from './planner.ts'
import { authorEvidence } from './planner-evidence.ts'
import { plannerNotices } from './planner-notices.ts'
import { isPublicRowAuthorized } from './public-execution-evidence.ts'
import { diagnosticObservations } from './diagnostic-observations.ts'
import type { Records } from './records.ts'
import { plannerOperations } from './tool-operations.ts'

export type PlannerNotice = { id: string; mode: 'initial' | 'steer' | 'followUp'; text: string }

type Operation = { id: string; tool: string }
export type PlannerCheckpoint = {
  schema: 1
  identity: string
  role: 'author' | 'acceptance'
  revision: number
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
  return currentMessages(run).filter(m => messageAllowed(m.text, apiKey))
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
  const candidate = author ? run.editingAttempt ?? 0 : space?.candidate ?? run.selectedAttempt ?? 0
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
  const revoked = sessionRevocations(liveRun, records)

  if (author) {
    const recipient = recipientMessages(run, records, input)
    const deliveredSupplements = recipient.delivered.map((m) => ({
      ...m,
      ...(!m.reply && m.state !== 'answered' && m.state !== 'applied' && { needsHandling: true as const }),
    }))
    const pendingConfirmationIds = recipient.pendingConfirmation
    const pendingMessageIds = recipient.pendingMessageIds

    let lastEndedAt = 0
    const allowed = new Set(input.tools.map((t) => t.name))
    for (const step of run.steps ?? []) {
      if (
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
    if (pendingMessageIds.length) context.pendingMessageIds = pendingMessageIds
    else delete context.pendingMessageIds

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
    const diagnostics = diagnosticObservations(run, records)
    const newChanges: Record<string, unknown> = {}
    if (revoked.groups.length) newChanges.revokedMaterialGroups = revoked.groups
    if (pendingConfirmationIds.length) newChanges.unconfirmedMessages = pendingConfirmationIds.length
    if (context.interpretation && liveRun.interpretation) newChanges.interpretationVersion = liveRun.interpretation.version
    const unansweredQuestion =
      run.stage === 'waiting' && run.question && messageAllowed(run.question, input.model.apiKey)
        ? run.question
        : undefined

    const hasCommittedResumeState =
      object(context.resume) ||
      operations.length > 0 ||
      deliveredSupplements.length > 0 ||
      pendingConfirmationIds.length > 0 ||
      pendingMessageIds.length > 0 ||
      Boolean(evidence?.journal.last) ||
      counterexamples.length > 0 ||
      diagnostics.length > 0 ||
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
    if (pendingMessageIds.length) counts.pendingMessages = pendingMessageIds.length
    if (counterexamples.length) counts.counterexamples = counterexamples.length
    if (evidenceEntries.length) counts.savedEvidence = evidenceEntries.length
    if (recomputationCount) counts.savedRecomputations = recomputationCount

    const entryPoints: string[] = ['read_tool_result', 'read_session_history']
    if (allowed.has('inspect_trial_execution')) entryPoints.push('inspect_trial_execution')
    if (run.collaboration) entryPoints.push('read_public_evidence')

    context.resume = {
      instruction: resume.instruction,
      editingCandidate: candidate,
      counts,
      completedWork: {
        operations: operations.length,
        tools: confirmed,
        candidates: (run.attempts ?? []).length,
        editingCandidate: candidate,
      },
      ...(unansweredQuestion && { unansweredQuestion }),
      ...(Object.keys(newChanges).length && { newChanges }),
      ...(counterexamples.length && { counterexamples }),
      ...(diagnostics.length && { diagnosticObservations: diagnostics }),
      ...(evidenceEntries.length && {
        evidenceIndex: {
          total: evidenceEntries.length,
          recomputations: recomputationCount,
          recent: evidenceEntries.slice(-32),
        },
      }),
      entryPoints,
      read: '按需用 read_tool_result 读取 resumeDetails 的索引和详情。previous 保留当前组件原文。可用 read_session_history 查询当前仍获准的工具结果。已确认操作无需重复提交。',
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
  const model = input.model
  const identity = hash(
    'sha256',
    JSON.stringify([
      run.projectId ?? run.id,
      run.id,
      run.parentId,
      role,
      revision,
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
      revoked,
    ]),
  )
  const checkpoint: PlannerCheckpoint = {
    schema: 1,
    identity,
    role,
    revision,
    candidate,
    confirmed,
    ...(last && { last }),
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
    const initialRevoked = sessionRevocations(run, records)
    function accessChange(latest: Run) {
      const revoked = sessionRevocations(latest, records)
      if (!isDeepStrictEqual(initialRevoked.groups, revoked.groups) ||
          !isDeepStrictEqual(initialRevoked.answers, revoked.answers)) return new MaterialRevoked()
      if (isDeepStrictEqual(initialRevoked.messages, revoked.messages)) return
      const delivered = latest.conversation?.messages.some(m => m.deliveredAt !== undefined &&
        revoked.messages.includes(m.id) && !initialRevoked.messages.includes(m.id))
      return delivered ? new MaterialRevoked() : new PlannerAccessChanged('已撤回待处理的消息，将重新核对当前来信。')
    }
    const direct = input.tools.some(t => networkResearchTools.has(t.name) || t.name === 'search_plugins')
    const change = new AbortController()
    const signal = AbortSignal.any([input.signal, change.signal])
    // The provider may search during the current model turn. Independent
    // tools have their own request signals and need no model interruption.
    const checkModel = () => {
      const latest = records.get(run.id) ?? run
      if (isSnapshotArchived(latest)) {
        throw new Error('该记录来自历史快照归档，不自动发起模型外发调用。')
      }
      if (latest.draftSource) {
        const permission = canRunIsolatedUse(latest, records)
        if (!permission.allowed) throw new OutboundBlockedError(permission.reason)
      }
      const perm = canCallModelDestination(input.model.baseUrl, effectiveSessionOutbound(latest, records))
      if (!perm.allowed) throw new OutboundBlockedError(perm.reason)
      const changed = accessChange(latest)
      if (changed) throw changed
      if (input.hostedSearch && !hostedSearchPermitted(latest, records))
        throw new PlannerAccessChanged('托管搜索或材料授权已变化，使用当前可用的通道继续。')
      return latest
    }
    const liveAuthorized = () => {
      signal.throwIfAborted()
      const latest = checkModel()
      // Each independent network request enforces the current channel policy.
      // A newly private input, however, needs a context without direct research.
      if (direct && hasRestrictedSessionMaterial(latest, records))
        throw new PlannerAccessChanged('直接研究权限已变化，将重新配置会话。')
      input.beforeSend?.()
    }
    const unwatch = records.watchAuth?.((_, changedRun) => {
      if (signal.aborted || input.isDone()) return
      try {
        checkModel()
        // Withdrawals also affect material loaded through recall_project. A
        // run-local channel change alone still permits a fresh continuation.
        if (!changedRun && input.reviewGrants?.size && !authorizedReview(run, records, input.reviewGrants))
          throw new MaterialRevoked()
      } catch (error) { change.abort(error) }
    })
    try {
      liveAuthorized()
      const projected = execute === runSession ? resumeProjection(run, role, input, records) : undefined
      notices = plannerNotices(run, records, role, projected ? { ...input, ...projected } : input)
      const owner = projected && batchOwner(run, role, input, records)
      const session = {
        ...input,
        ...projected,
        ...notices.bindings,
        signal,
        ...(role === 'author' && { getMessages: () => liveRunMessages(run, records, input.model.apiKey) }),
        batchOwner: owner,
        beforeSend: liveAuthorized,
        operations: plannerOperations(run, role, input, projected || records.get(run.id) ? records : undefined),
        reviewAllowed: (grants: Set<string>) => {
          const latest = records.get(run.id) ?? run
          if (accessChange(latest)) return false
          return authorizedReview(run, records, grants)
        },
      }
      const cleanRequest = {
        model: session.model,
        signal: session.signal,
        onUsage: session.onUsage,
        onMetrics: session.onMetrics,
        onWorkspaceActivity: session.onWorkspaceActivity,
        // The delegated session rechecks its own original clues and recipients.
        beforeSend: input.beforeSend,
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
      if (signal.reason instanceof OutboundBlockedError || signal.reason instanceof PlannerAccessChanged) throw signal.reason
    } catch (error) {
      if (signal.reason instanceof OutboundBlockedError || signal.reason instanceof PlannerAccessChanged) throw signal.reason
      throw error
    } finally {
      unwatch?.()
      notices?.close()
    }
  }
}
