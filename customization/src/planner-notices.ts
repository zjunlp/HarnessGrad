import { randomUUID } from 'node:crypto'
import type { ResearchJob, Run } from '../contract.ts'
import { acceptanceSourceDirectory } from './acceptance-resources-contract.ts'
import {
  messageAllowed,
  messageForAgent,
  recipientMessages,
  syncConversationMessages,
  undeliveredMessages,
} from './conversation.ts'
import type { PlannerCheckpoint, PlannerNotice } from './planner-checkpoint.ts'
import type { SessionInput } from './planner.ts'
import type { ProjectMessage } from './project-contract.ts'
import { isStorageError, StaleEpochError, terminal, type Records } from './records.ts'

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i

function publicAdvisory(apiKey: string, { id, text }: Pick<ProjectMessage, 'id' | 'text'>) {
  return uuid.test(id) && messageAllowed(text, apiKey)
}

export function publicSupplements(run: Run, records: Records | undefined, input: Pick<SessionInput, 'model'>) {
  return recipientMessages(run, records, input)
    .delivered.filter((m) => uuid.test(m.id))
    .map((m) => (m.inReplyTo ? m.inReplyTo + '\n' + m.text : m.text))
}

// One subscription per live session. Delivers background job completions and
// verbatim user messages directly to the active Main Agent Pi session (Plan §6.1 & §7.1).
export function plannerNotices(
  run: Run,
  records: Records,
  role: PlannerCheckpoint['role'],
  input: SessionInput,
) {
  const { id, projectId } = run
  const revision = run.conversation?.revision
  const author = role === 'author'
  const space = author ? undefined : run.acceptance
  const tools = new Set(input.tools.map((t) => t.name))
  const inFlight = new Set<string>()
  const confirmed = new Set<string>()
  const initialPromptIds = new Set<string>()
  const rawPending =
    input.context && typeof input.context === 'object' && !Array.isArray(input.context)
      ? (input.context as Record<string, unknown>).pendingMessages
      : undefined
  if (Array.isArray(rawPending)) {
    for (const item of rawPending) {
      if (item && typeof item === 'object' && !Array.isArray(item)) {
        const messageId = (item as Record<string, unknown>).messageId
        if (typeof messageId === 'string' && messageId) initialPromptIds.add(messageId)
      }
    }
  }
  let stop: (() => void) | undefined
  let activeNotify: ((saved: Run) => void) | undefined
  const live = () =>
    !!stop &&
    !input.signal.aborted &&
    !input.isDone() &&
    run.id === id &&
    run.projectId === projectId &&
    run.conversation?.revision === revision &&
    !run.conversation?.nextRunId &&
    run.stage !== 'pausing' &&
    !terminal(run.stage) &&
    (author
      ? !run.conversation?.nextRunId && run.conversation?.closingCutoffSequence === undefined
      : !!space && run.acceptance === space && space.status === 'running')

  function jobs(): ResearchJob[] {
    if (!tools.has('wait_research_job')) return []
    if (author) {
      if (run.researchCache?.owner !== id) return []
      return run.researchJobs?.filter((j) => uuid.test(j.id)) ?? []
    }
    const resources = space?.resources
    if (
      !space ||
      !resources ||
      resources.runId !== id ||
      resources.projectId !== (projectId ?? id) ||
      resources.spaceId !== space.id ||
      resources.researchCache?.owner !== acceptanceSourceDirectory(id, space.id)
    )
      return []
    return resources.jobs.filter((j) => j.id.startsWith('ace-') && uuid.test(j.id.slice(4)))
  }

  function close() {
    stop?.()
    stop = undefined
    activeNotify = undefined
    inFlight.clear()
    confirmed.clear()
  }

  function resetUnconfirmed() {
    inFlight.clear()
    if (activeNotify && live()) {
      activeNotify(records.get(id) ?? run)
    }
  }

  function subscribeNotices(send: (notice: PlannerNotice) => void) {
    close()
    const running = new Set<string>()
    const trials = new Set<string>()
    function notify(saved: Run) {
      if (saved.id !== id || !live()) return
      // Sync full message field updates (delivery, state, reply, cutoff, etc.) from DB onto live `run`.
      if (saved !== run && saved.conversation) {
        syncConversationMessages(run, saved)
      }
      if (!live()) return
      for (const msg of run.conversation?.messages ?? []) {
        if (msg.runId !== id) continue
        if (msg.delivery === 'delivered' || msg.state === 'answered' || msg.state === 'applied') {
          inFlight.delete(msg.id)
          initialPromptIds.delete(msg.id)
          confirmed.add(msg.id)
        } else if (msg.afterClosingCutoff) {
          inFlight.delete(msg.id)
          initialPromptIds.delete(msg.id)
        }
      }
      for (const job of jobs()) {
        if (job.status === 'running') running.add(job.id)
        else if (running.delete(job.id) && (job.status === 'done' || job.status === 'error'))
          send({
            id: randomUUID(),
            mode: 'followUp',
            text:
              '后台任务状态已变更，可用 wait_research_job 查询。' +
              JSON.stringify({ id: job.id, status: job.status }),
          })
      }
      if (!author) return
      if (tools.has('wait_trial_job')) {
        for (const job of run.trialJobs ?? []) {
          if (!uuid.test(job.id)) continue
          if (job.status === 'running') trials.add(job.id)
          else if (trials.delete(job.id) && (job.status === 'completed' || job.status === 'failed'))
            send({
              id: randomUUID(),
              mode: 'followUp',
              text:
                '公开试用已结束，可用 wait_trial_job 获取结果。' +
                JSON.stringify({ id: job.id, status: job.status }),
            })
        }
      }
      // Deliver ordinary user messages verbatim directly to the Main Agent's Pi session.
      for (const message of undeliveredMessages(run)) {
        if (inFlight.has(message.id) || confirmed.has(message.id) || !live()) continue
        if (!publicAdvisory(input.model.apiKey, message)) continue
        inFlight.add(message.id)
        const mode: PlannerNotice['mode'] = initialPromptIds.delete(message.id) ? 'initial' : 'steer'
        send({
          id: message.id,
          mode,
          text:
            '用户直接发来消息（请按原意回应：补充背景、澄清或调整方向时调用 reply_to_user 并在本轮继续；若明确要求改变受测底座、正式基线、比较任务或用户指定判据，调用 request_revision 另开新版本）：' +
            JSON.stringify(messageForAgent(message)),
        })
      }
    }
    activeNotify = notify
    stop = records.watch(id, notify)
    notify(records.get(id) ?? run)
    return close
  }

  function onNoticeDelivered(messageId: string) {
    if (!author || !live() || !inFlight.delete(messageId)) return
    const now = Date.now()
    const message = run.conversation?.messages.find((m) => m.id === messageId && m.runId === id)
    if (!message || message.afterClosingCutoff) return
    const cutoff = run.conversation?.closingCutoffSequence
    if (cutoff !== undefined && message.sequence !== undefined && message.sequence > cutoff) return
    const expectedEpoch = run.executionEpoch
    let persisted = true
    try {
      persisted = records.mutateRun(
        id,
        (latest) => {
          const stored = latest.conversation?.messages.find((m) => m.id === messageId && m.runId === id)
          if (!stored || stored.afterClosingCutoff) return { result: false, persist: false }
          const latestCutoff = latest.conversation?.closingCutoffSequence
          if (latestCutoff !== undefined && stored.sequence !== undefined && stored.sequence > latestCutoff) {
            return { result: false, persist: false }
          }
          stored.delivery = 'delivered'
          stored.deliveredAt ??= now
          if (stored.state === 'received') stored.state = 'read'
          stored.revision ??= latest.conversation?.revision
          latest.updatedAt = now
          return { result: true, persist: true }
        },
        ...(expectedEpoch !== undefined ? [{ expectedEpoch }] : []),
      )
    } catch (error) {
      if (error instanceof StaleEpochError || isStorageError(error)) throw error
      if (!(error instanceof Error && error.message === '运行不存在')) throw error
    }
    if (!persisted) return
    confirmed.add(messageId)
    message.delivery = 'delivered'
    message.deliveredAt ??= now
    if (message.state === 'received') message.state = 'read'
    message.revision ??= run.conversation?.revision
  }
  return { bindings: { subscribeNotices, onNoticeDelivered }, resetUnconfirmed, close }
}
