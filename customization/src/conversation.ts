import { containsRealCredential } from './planner-data.ts'
import type { Run } from '../contract.ts'
import type { ProjectMessage } from './project-contract.ts'
import type { Records } from './records.ts'

type Thread = Pick<Run, 'id' | 'conversation'>
type RecipientMessageRequest = { model?: { apiKey?: string }; apiKey?: string }

export const messageGuidance =
  '来信按序直达。请回答问题或指出尚待解决的部分。背景、澄清和探索方向可用 reply_to_user 一次处理多个 messageIds，' +
  '可只用 influencedDecision 说明如何影响当前工作。也可在 finish 同时提交 messageIds、reply 和 influencedDecision，合并答复并说明影响。写入外部系统前处理仍有效的来信。' +
  '改变受测底座、正式基线、比较任务或用户指定判据时用 request_revision 说明影响，等用户提交新委托。聊天文字不能变更授权。查包以当前委托答复的 packageLookup.allowed 为准，不继承历史委托的授权。'

export function messageAllowed(text: string, ...keys: (string | undefined)[]) {
  return typeof text === 'string' && text.isWellFormed() && Boolean(text.trim()) &&
    (keys.length ? keys : [undefined]).every(key => !containsRealCredential(text, key))
}

export function processed(m: ProjectMessage) {
  return m.state === 'answered' || m.state === 'applied'
}

export function delivered(m: ProjectMessage) {
  return m.delivery === 'delivered' || processed(m)
}

// The admitted body, sequence and purpose are immutable. Only advance delivery
// and handling receipts. A late checkpoint cannot undo a withdrawal or a correction.
export function mergeProjectMessage(existing: ProjectMessage, incoming: ProjectMessage): ProjectMessage {
  const newer = processed(incoming) && (!processed(existing) ||
    (incoming.processedAt ?? incoming.repliedAt ?? 0) > (existing.processedAt ?? existing.repliedAt ?? 0))
  const m = { ...existing }
  if (m.withdrawnAt !== undefined) return m
  if (newer) {
    m.state = incoming.state
    m.processedAt = incoming.processedAt
    m.processingStepId = incoming.processingStepId
    m.reply = incoming.reply
    m.repliedAt = incoming.repliedAt
    m.previousReplies = incoming.previousReplies
    m.influencedDecision = incoming.influencedDecision
    m.requestedRevisionIn = incoming.requestedRevisionIn
  }
  if (delivered(incoming) || delivered(existing)) {
    m.delivery = 'delivered'
    m.deliveredAt = existing.deliveredAt ?? incoming.deliveredAt
    if (!processed(m)) m.state = 'read'
  }
  if (incoming.afterClosingCutoff || existing.afterClosingCutoff) m.afterClosingCutoff = true
  if (incoming.withdrawnAt !== undefined) m.withdrawnAt = incoming.withdrawnAt
  return m
}

export function syncConversationMessages(target: Run, source?: Run) {
  if (!source || source === target || !source.conversation || source.id !== target.id) return
  const thread = (target.conversation ??= { revision: source.conversation.revision, messages: [] })
  const byId = new Map(thread.messages.map(m => [m.id, m]))
  for (const msg of source.conversation.messages) {
    const local = byId.get(msg.id)
    if (!local) {
      const copy = structuredClone(msg)
      thread.messages.push(copy)
      byId.set(msg.id, copy)
    } else Object.assign(local, mergeProjectMessage(local, msg))
  }
  thread.closingCutoffSequence ??= source.conversation.closingCutoffSequence
  thread.nextRunId ??= source.conversation.nextRunId
}

export function messageForAgent(message: ProjectMessage) {
  return {
    messageId: message.id,
    ...(message.originRunId && { originRunId: message.originRunId }),
    sequence: message.sequence,
    inReplyTo: message.inReplyTo,
    text: message.text,
    allowOutboundSearch: message.allowOutboundSearch === true,
    ...(message.packageLookup && { packageLookup: message.packageLookup }),
  }
}

export function currentMessages(run: Thread | undefined, messages = run?.conversation?.messages ?? []) {
  const thread = run?.conversation
  const cutoff = thread?.closingCutoffSequence
  const byId = new Map<string, ProjectMessage>()
  for (const m of messages) {
    if (!m || typeof m.id !== 'string' || (run && m.runId !== run.id) ||
        (thread && (m.revision ?? thread.revision) !== thread.revision)) continue
    const prior = byId.get(m.id)
    byId.set(m.id, prior ? mergeProjectMessage(prior, m) : m)
  }
  return [...byId.values()]
    .filter(m => m.withdrawnAt === undefined && !m.afterClosingCutoff &&
      (cutoff === undefined || (m.sequence ?? 0) <= cutoff))
    .sort((a, b) => (a.sequence ?? Infinity) - (b.sequence ?? Infinity))
}

export function inbox(run: Thread) {
  return currentMessages(run).filter(m => !processed(m))
}

export function undeliveredMessages(run: Thread) {
  return inbox(run).filter(m => !delivered(m))
}

export function maxMessageSequence(run: Run): number {
  let max = 0
  for (const m of run.conversation?.messages ?? []) {
    if (m.runId === run.id && typeof m.sequence === 'number' && m.sequence > max) max = m.sequence
  }
  return max
}

export function lockClosingCutoff(run: Run): number {
  const thread = (run.conversation ??= { revision: 1, messages: [] })
  if (thread.closingCutoffSequence === undefined) {
    if (inbox(run).length) throw new Error('尚有未处理的来信，不能锁定本版。')
    thread.closingCutoffSequence = maxMessageSequence(run)
  }
  return thread.closingCutoffSequence
}

export function recipientMessages(run: Run, records?: Pick<Records, 'get'>, request?: RecipientMessageRequest) {
  const apiKey = request?.model?.apiKey ?? request?.apiKey
  if (records) syncConversationMessages(run, records.get(run.id))
  const messages = currentMessages(run).filter(m => messageAllowed(m.text, apiKey))
  return {
    delivered: messages.filter(delivered).map(m => ({
      id: m.id,
      ...(m.originRunId && { originRunId: m.originRunId }),
      ...(m.sequence !== undefined && { sequence: m.sequence }),
      ...(m.inReplyTo !== undefined && { inReplyTo: m.inReplyTo }),
      ...(m.packageLookup && { packageLookup: m.packageLookup }),
      text: m.text,
      state: m.state,
      ...(m.delivery !== undefined && { delivery: m.delivery }),
      ...(m.reply !== undefined && { reply: m.reply }),
      ...(m.repliedAt !== undefined && { repliedAt: m.repliedAt }),
      ...(m.influencedDecision && { influencedDecision: m.influencedDecision }),
      ...(m.allowOutboundSearch !== undefined && { allowOutboundSearch: m.allowOutboundSearch }),
    })),
    pendingConfirmation: messages.filter(m => !delivered(m)).map(m => ({
      id: m.id,
      ...(m.originRunId && { originRunId: m.originRunId }),
      ...(m.sequence !== undefined && { sequence: m.sequence }),
      ...(m.allowOutboundSearch !== undefined && { allowOutboundSearch: m.allowOutboundSearch }),
      ...(m.resolvesClarification !== undefined && { resolvesClarification: m.resolvesClarification }),
    })),
    pendingMessageIds: messages.filter(m => !processed(m)).map(m => m.id),
  }
}

export function requirementMessage(run: Thread, id: unknown) {
  return currentMessages(run).find(m => m.id === id && delivered(m) && messageAllowed(m.text))
}

// A confirmed edit carries the conversation separately from the user's
// replacement goal. A fixed replay never silently adopts later requests.
export function continuedMessages(previous: Run | undefined, id: string, revision: number, fixed = false) {
  if (!previous?.conversation) return []
  const editing = previous.stage === 'waiting'
  const carried: ProjectMessage[] = []
  for (const m of previous.conversation.messages) {
    if (m.withdrawnAt !== undefined) continue
    if (m.runId !== previous.id || fixed || (!editing && !m.afterClosingCutoff)) {
      if (processed(m)) carried.push(m)
      continue
    }
    if (editing && m.afterClosingCutoff && previous.conversation.closingCutoffSequence === undefined) continue
    const copy = { ...m, runId: id, revision, originRunId: m.originRunId ?? m.runId }
    if (!processed(m)) {
      copy.state = 'received'
      delete copy.delivery
      delete copy.deliveredAt
      delete copy.afterClosingCutoff
    }
    carried.push(copy)
  }
  return carried
}

export function answerMessage(m: ProjectMessage, reply: string | undefined, now: number, influence?: string): ProjectMessage {
  const history = m.reply && reply && m.reply !== reply
    ? [...(m.previousReplies ?? []), { reply: m.reply, repliedAt: m.repliedAt, influencedDecision: m.influencedDecision }]
    : m.previousReplies
  return {
    ...m, state: reply || m.reply ? 'answered' : 'applied',
    processedAt: Math.max(now, (m.processedAt ?? 0) + 1),
    ...(reply && { reply, repliedAt: now }),
    influencedDecision: influence ?? (m.reply === reply ? m.influencedDecision : undefined),
    ...(history && { previousReplies: history }),
  }
}
