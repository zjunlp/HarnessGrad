import type { Run } from '../contract.ts'
import type { PlannerRequest } from './planner.ts'
import type { PlannerCheckpoint } from './planner-checkpoint.ts'
import type { ProjectMessage } from './project-contract.ts'
import { mergeProjectMessage, messageAllowed } from './conversation.ts'
import { securityCleanText } from './knowledge-filter.ts'
import { jobKind } from './planner-tools.ts'

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i
const maxTimelineEntries = 40
const maxWindowEntries = 20

const checkpointLiveMessages = new WeakMap<PlannerCheckpoint, () => ProjectMessage[]>()

export function registerCompactionMessages(checkpoint: PlannerCheckpoint, read: () => ProjectMessage[]) {
  checkpointLiveMessages.set(checkpoint, read)
}

export type PlannerCompactionRequest = Pick<PlannerRequest, 'tools' | 'prompt' | 'checkpoint' | 'finish'> & {
  liveRun?: Pick<Run, 'id' | 'conversation'>
  getMessages?: () => ProjectMessage[]
  liveMessages?: () => ProjectMessage[]
}

function brief(value: unknown, limit = 200): string | undefined {
  const clean = securityCleanText(value)?.trim()
  if (!clean) return
  return clean.length > limit ? clean.slice(0, limit).replace(/[\ud800-\udbff]$/, '') + '…' : clean
}

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function normalizeLiveMessages(raw: ProjectMessage[], liveRun?: Pick<Run, 'id' | 'conversation'>) {
  const runId = liveRun?.id
  const revision = liveRun?.conversation?.revision
  const cutoff = liveRun?.conversation?.closingCutoffSequence
  const byId = new Map<string, ProjectMessage>()
  for (const m of raw) {
    if (!m || typeof m.id !== 'string') continue
    if (runId !== undefined && m.runId !== runId) continue
    if (revision !== undefined && (m.revision ?? revision) !== revision) continue
    const existing = byId.get(m.id)
    byId.set(m.id, existing ? mergeProjectMessage(existing, m) : m)
  }
  const all = [...byId.values()].sort(
    (a, b) => (a.sequence ?? Number.MAX_SAFE_INTEGER) - (b.sequence ?? Number.MAX_SAFE_INTEGER),
  )
  const cutoffIds = new Set<string>()
  const eligible: ProjectMessage[] = []
  for (const m of all) {
    if (m.afterClosingCutoff === true || (cutoff !== undefined && m.sequence !== undefined && m.sequence > cutoff)) {
      cutoffIds.add(m.id)
      continue
    }
    if (!messageAllowed(m.text)) {
      cutoffIds.add(m.id)
      continue
    }
    eligible.push(m)
  }
  return { eligible, cutoffIds }
}

// Pi chooses the cut point and retains recent turns. Preserve both validated
// `latestResults` (job IDs/statuses for the right tools and role) and a
// chronological sliding-window working ledger (timeline, latest conclusions,
// open issues, and resultRefs) so long-context compaction never drops recent
// findings or loses active job handles.
export function plannerCompaction(request: PlannerCompactionRequest) {
  const completed = new Map<string, number>()
  const latest = new Map<string, Record<string, unknown>>()
  const timeline: Record<string, unknown>[] = []
  const openIssues: string[] = []
  const notes: string[] = []
  let droppedIssues = 0
  let droppedNotes = 0
  const supplements = new Map<string, string>()
  const answeredIds = new Set<string>()
  const tools = new Set(request.tools.map((t) => t.name))
  const trials = request.finish === 'finish' && tools.has('inspect_trial_job')
  const research = tools.has('list_research_jobs')
  const history = tools.has('read_session_history')

  const resolveLiveMessages = (): ProjectMessage[] | undefined => {
    const reader =
      request.getMessages ??
      request.liveMessages ??
      (request.checkpoint ? checkpointLiveMessages.get(request.checkpoint) : undefined)
    if (reader) return reader()
    if (request.liveRun) return request.liveRun.conversation?.messages ?? []
    return undefined
  }

  return {
    completed(name: string, result: unknown) {
      if (name === 'read_session_history' || name === 'read_tool_result') return
      completed.set(name, (completed.get(name) ?? 0) + 1)
      if (!result || typeof result !== 'object') return
      const value = result as Record<string, unknown>
      if (name === 'reply_to_user' && value.answered === true && typeof value.messageId === 'string') {
        answeredIds.add(value.messageId)
      }
      if (name === 'request_revision' && value.revised === true && Array.isArray(value.messageIds)) {
        for (const id of value.messageIds) if (typeof id === 'string') answeredIds.add(id)
      }
      const entry: Record<string, unknown> = { tool: name, callNo: completed.get(name) }
      const validated: Record<string, unknown> = {}
      if (value.error) {
        entry.failed = true
        const msg = brief(value.error, 180)
        if (msg) {
          entry.error = msg
          openIssues.push(`${name}: ${msg}`)
          if (openIssues.length > maxWindowEntries) {
            openIssues.shift()
            droppedIssues++
          }
        }
      }
      if (Number.isSafeInteger(value.candidate)) entry.candidate = value.candidate
      if (typeof value.planId === 'string' && /^[PV]\d+$/.test(value.planId)) entry.planId = value.planId
      if (typeof value.resultRef === 'string' && uuid.test(value.resultRef)) entry.resultRef = value.resultRef
      if (typeof value.reviewId === 'string') entry.reviewId = value.reviewId
      if (value.truncated === true) entry.truncated = true
      if (value.detailsWithheld === true) entry.detailsWithheld = true
      if (typeof value.capture === 'string') entry.traceCapture = value.capture
      if (value.scopeLimits && typeof value.scopeLimits === 'object') entry.hasScopeLimits = true
      if (value.promoted === true && typeof value.id === 'string') entry.promotedCase = value.id
      const kind = tools.has(name) && jobKind(name)
      if (
        trials &&
        (kind === 'trial' || name === 'inspect_trial_execution' || name === 'diagnose_trial' || name === 'read_delivery_evidence') &&
        typeof value.execution === 'string' &&
        uuid.test(value.execution)
      )
        entry.execution = value.execution
      const job = value.job as { id?: unknown; status?: unknown } | undefined
      if (typeof job?.id === 'string' && typeof job.status === 'string') {
        const { id, status } = job
        if (
          trials &&
          kind === 'trial' &&
          uuid.test(id) &&
          ['running', 'completed', 'failed', 'cancelled', 'interrupted'].includes(status)
        ) {
          entry.job = { id, status }
          validated.job = { id, status }
        }
        const owned =
          request.finish === 'finish'
            ? uuid.test(id)
            : request.finish === 'submit_assessment' && id.startsWith('ace-') && uuid.test(id.slice(4))
        if (research && kind === 'research' && owned && ['running', 'done', 'error', 'cancelled'].includes(status)) {
          entry.job = { id, status }
          validated.job = { id, status }
        }
      }
      if (Object.keys(validated).length) latest.set(name, validated)
      const verdict = value.verdict as { status?: unknown; reason?: unknown } | undefined
      if (typeof verdict?.status === 'string' && ['pass', 'fail', 'uncertain'].includes(verdict.status)) {
        entry.verdict = verdict.status
        const reason = brief(verdict.reason, 160)
        if (reason) entry.verdictReason = reason
      }
      if (name === 'record_experiment') {
        const lesson = brief(value.lesson, 200)
        if (lesson) {
          notes.push(`[实验结论/${String(value.conclusion ?? '')}] ${lesson}`)
          if (notes.length > maxWindowEntries) {
            notes.shift()
            droppedNotes++
          }
        }
      }
      if (name === 'record_finding') {
        const finding = value.finding as { claim?: unknown; relation?: unknown } | undefined
        const claim = brief(finding?.claim ?? value.claim, 200)
        if (claim) {
          notes.push(`[研究判断/${String(finding?.relation ?? '')}] ${claim}`)
          if (notes.length > maxWindowEntries) {
            notes.shift()
            droppedNotes++
          }
        }
      }
      if (name === 'propose_candidate' && value.hypothesis && typeof value.hypothesis === 'object') {
        const hyp = value.hypothesis as { cause?: unknown; prediction?: unknown }
        const cause = brief(hyp.cause, 140)
        if (cause) entry.hypothesis = cause
      }
      if (Array.isArray(value.remainingConditions)) entry.remainingConditions = value.remainingConditions.length
      if (Object.keys(entry).length > 2) {
        timeline.push(entry)
        if (timeline.length > maxTimelineEntries) timeline.shift()
      }
    },
    delivered(id: string, text: string) {
      supplements.set(id, text)
    },
    summary() {
      const parsedPrompt: unknown = JSON.parse(request.prompt)
      const task = object(parsedPrompt) ? { ...parsedPrompt } : parsedPrompt
      const liveMessages = resolveLiveMessages()
      const extraSupplements: string[] = []

      if (object(task)) {
        const initialUserSupplements = Array.isArray(task.userSupplements) ? task.userSupplements : []
        const initialPendingReplyIds = Array.isArray(task.pendingReplyIds) ? task.pendingReplyIds : []
        // Never replay stale initial-prompt pendingMessages across compactions.
        delete task.pendingMessages
        delete task.userSupplements
        delete task.pendingConfirmationIds
        delete task.pendingReplyIds

        if (liveMessages !== undefined) {
          const { eligible, cutoffIds } = normalizeLiveMessages(liveMessages, request.liveRun)
          const deliveredList: Record<string, unknown>[] = []
          const pendingConfirmationIds: Record<string, unknown>[] = []
          const pendingReplyIds: string[] = []
          const seenIds = new Set<string>(cutoffIds)
          const seenBodies = new Set<string>()

          for (const m of eligible) {
            seenIds.add(m.id)
            const answered = m.state === 'answered' || m.state === 'applied' || Boolean(m.reply) || answeredIds.has(m.id)
            const confirmedDelivered = m.delivery === 'delivered' || answered || supplements.has(m.id)

            if (confirmedDelivered) {
              deliveredList.push({
                id: m.id,
                ...(m.sequence !== undefined && { sequence: m.sequence }),
                ...(m.inReplyTo !== undefined && { inReplyTo: m.inReplyTo }),
                text: m.text,
                state: answered ? (m.state === 'applied' ? 'applied' : 'answered') : m.state === 'received' ? 'read' : m.state,
                delivery: 'delivered',
                ...(m.reply !== undefined && { reply: m.reply }),
                ...(m.repliedAt !== undefined && { repliedAt: m.repliedAt }),
                ...(m.allowOutboundSearch !== undefined && { allowOutboundSearch: m.allowOutboundSearch }),
                ...(!answered && { needsReply: true }),
              })
              seenBodies.add(m.text)
            } else if (m.delivery !== 'delivered' && m.state !== 'answered' && m.state !== 'applied') {
              pendingConfirmationIds.push({
                id: m.id,
                ...(m.sequence !== undefined && { sequence: m.sequence }),
                ...(m.allowOutboundSearch !== undefined && { allowOutboundSearch: m.allowOutboundSearch }),
                ...(m.resolvesClarification !== undefined && { resolvesClarification: m.resolvesClarification }),
              })
            }

            if (!answered) pendingReplyIds.push(m.id)
          }

          if (deliveredList.length) task.userSupplements = deliveredList
          if (pendingConfirmationIds.length) task.pendingConfirmationIds = pendingConfirmationIds
          if (pendingReplyIds.length) task.pendingReplyIds = pendingReplyIds

          for (const [id, text] of supplements) {
            if (seenIds.has(id) || seenBodies.has(text)) continue
            seenIds.add(id)
            seenBodies.add(text)
            extraSupplements.push(text)
          }
        } else {
          // Fallback without a live message reader: deduplicate initial userSupplements
          // and steered supplements so each message ID/body appears at most once,
          // and drop answered messages from pendingReplyIds.
          const dedupedSupplements: unknown[] = []
          const seenIds = new Set<string>()
          const seenBodies = new Set<string>()
          const pendingReplyIds = new Set<string>()

          for (const id of initialPendingReplyIds) {
            if (typeof id === 'string' && !answeredIds.has(id)) pendingReplyIds.add(id)
          }

          for (const item of initialUserSupplements) {
            if (typeof item === 'string') {
              if (!seenBodies.has(item)) {
                seenBodies.add(item)
                dedupedSupplements.push(item)
              }
              continue
            }
            if (!object(item)) continue
            const id = typeof item.id === 'string' ? item.id : typeof item.messageId === 'string' ? item.messageId : undefined
            const body = typeof item.text === 'string' ? item.text : undefined
            if (id && seenIds.has(id)) continue
            if (!id && body && seenBodies.has(body)) continue
            if (id) seenIds.add(id)
            if (body) seenBodies.add(body)
            const answered =
              item.state === 'answered' ||
              item.state === 'applied' ||
              typeof item.reply === 'string' ||
              (id !== undefined && answeredIds.has(id))
            const nextItem = { ...item }
            if (answered) {
              nextItem.state = item.state === 'applied' ? 'applied' : 'answered'
              delete nextItem.needsReply
              if (id) pendingReplyIds.delete(id)
            } else if (id && item.needsReply === true) {
              pendingReplyIds.add(id)
            }
            dedupedSupplements.push(nextItem)
          }

          if (dedupedSupplements.length) task.userSupplements = dedupedSupplements
          if (pendingReplyIds.size) task.pendingReplyIds = [...pendingReplyIds]

          for (const [id, text] of supplements) {
            if (seenIds.has(id) || seenBodies.has(text)) continue
            seenIds.add(id)
            seenBodies.add(text)
            extraSupplements.push(text)
          }
        }
      } else {
        for (const text of supplements.values()) extraSupplements.push(text)
      }

      return JSON.stringify({
        task,
        checkpoint: request.checkpoint,
        supplements: extraSupplements,
        returnedToolCalls: Object.fromEntries(completed),
        latestResults: Object.fromEntries(latest),
        timeline,
        ...(notes.length && { recordedConclusions: notes }),
        ...(droppedNotes > 0 && { droppedConclusions: droppedNotes }),
        ...(openIssues.length && { openIssues }),
        ...(droppedIssues > 0 && { droppedIssues }),
        instructions:
          '次数只代表已返回，不能证明任务成功。timeline 按时间顺序保留最近关键操作、假设、错误、截断标记与 resultRef，recordedConclusions/openIssues 保留最近 20 条。请检查当前状态，避免重复执行。' +
          (history ? '用 read_session_history 获取索引，可按 tool 和 find 筛选，按序号或 resultRef 取回完整原结果。' : '') +
          (trials ? '作业状态为历史观察。用 inspect_trial_job 按 id 刷新试用进度，避免重复派发。' : '') +
          (research ? '用 list_research_jobs 刷新研究进度。' : ''),
      })
    },
  }
}
