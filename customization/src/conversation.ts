import { privateContent } from './planner-data.ts'
import { publicText } from './knowledge-filter.ts'
import type { Run, StartRequest } from '../contract.ts'
import { submittedRequirements } from './project-journal.ts'
import type { ProjectMessage } from './project-contract.ts'
import type { Records } from './records.ts'

const MESSAGE_STATE_RANK: Record<ProjectMessage['state'], number> = {
  received: 0,
  read: 1,
  answered: 2,
  applied: 3,
}

const PRIOR_SUPPLEMENTS_HEADER = '此前补充的背景说明（仅作背景参考，不覆盖上述要求）'
const CLARIFICATION_HEADER = '待澄清的问题'
const USER_UPDATES_HEADER = '用户补充（与之前的要求冲突时以本次说明为准）'

export type RecipientMessageRequest = {
  model?: { apiKey?: string }
  apiKey?: string
}

export type RecipientDeliveredMessage = {
  id: string
  sequence?: number
  inReplyTo?: string
  text: string
  state: ProjectMessage['state']
  delivery?: ProjectMessage['delivery']
  reply?: string
  repliedAt?: number
  allowOutboundSearch?: boolean
}

export type RecipientPendingConfirmation = {
  id: string
  sequence?: number
  allowOutboundSearch?: boolean
  resolvesClarification?: boolean
}

export type RecipientMessages = {
  delivered: RecipientDeliveredMessage[]
  pendingConfirmation: RecipientPendingConfirmation[]
  unrepliedIds: string[]
}

export function messageAllowed(text: string, ...keys: (string | undefined)[]) {
  return Boolean(publicText(text)) && !keys.some((key) => privateContent(text, key))
}

export function mergeProjectMessage(existing: ProjectMessage, incoming: ProjectMessage): ProjectMessage {
  const state =
    MESSAGE_STATE_RANK[incoming.state] >= MESSAGE_STATE_RANK[existing.state]
      ? incoming.state
      : existing.state
  const delivery = incoming.delivery ?? existing.delivery
  const deliveredAt = incoming.deliveredAt ?? existing.deliveredAt
  const reply = incoming.reply ?? existing.reply
  const repliedAt = incoming.repliedAt ?? existing.repliedAt
  const influencedDecision = incoming.influencedDecision ?? existing.influencedDecision
  const checkCriteria = incoming.checkCriteria ?? existing.checkCriteria
  const revision = incoming.revision ?? existing.revision
  const afterClosingCutoff = Boolean(existing.afterClosingCutoff || incoming.afterClosingCutoff)
  const sequence = existing.sequence ?? incoming.sequence
  const allowOutboundSearch = existing.allowOutboundSearch ?? incoming.allowOutboundSearch
  const resolvesClarification = existing.resolvesClarification ?? incoming.resolvesClarification
  const inReplyTo = existing.inReplyTo ?? incoming.inReplyTo
  return {
    ...existing,
    ...incoming,
    state,
    ...(sequence !== undefined && { sequence }),
    ...(allowOutboundSearch !== undefined && { allowOutboundSearch }),
    ...(resolvesClarification !== undefined && { resolvesClarification }),
    ...(inReplyTo !== undefined && { inReplyTo }),
    ...(afterClosingCutoff && { afterClosingCutoff: true }),
    ...(delivery !== undefined && { delivery }),
    ...(deliveredAt !== undefined && { deliveredAt }),
    ...(reply !== undefined && { reply }),
    ...(repliedAt !== undefined && { repliedAt }),
    ...(influencedDecision !== undefined && { influencedDecision }),
    ...(checkCriteria !== undefined && { checkCriteria }),
    ...(revision !== undefined && { revision }),
  }
}

export function syncConversationMessages(target: Run, source?: Run) {
  if (!source || source === target || !source.conversation) return
  const thread = (target.conversation ??= { revision: source.conversation.revision, messages: [] })
  const byId = new Map(thread.messages.map((m) => [m.id, m]))
  for (const msg of source.conversation.messages) {
    const local = byId.get(msg.id)
    if (!local) {
      const copy = structuredClone(msg)
      thread.messages.push(copy)
      byId.set(msg.id, copy)
      continue
    }
    const merged = mergeProjectMessage(local, msg)
    Object.assign(local, merged)
  }
  if (source.conversation.closingCutoffSequence !== undefined) {
    thread.closingCutoffSequence =
      thread.closingCutoffSequence !== undefined
        ? Math.min(thread.closingCutoffSequence, source.conversation.closingCutoffSequence)
        : source.conversation.closingCutoffSequence
  }
  if (source.conversation.nextRunId && !thread.nextRunId) {
    thread.nextRunId = source.conversation.nextRunId
  }
}

export function messageForAgent(message: ProjectMessage) {
  return {
    messageId: message.id,
    sequence: message.sequence,
    inReplyTo: message.inReplyTo,
    text: message.text,
    allowOutboundSearch: message.allowOutboundSearch === true,
  }
}

function deduplicateMessages(messages: ProjectMessage[]): ProjectMessage[] {
  const byId = new Map<string, ProjectMessage>()
  for (const m of messages) {
    const existing = byId.get(m.id)
    byId.set(m.id, existing ? mergeProjectMessage(existing, m) : m)
  }
  return [...byId.values()]
}

export function inbox(run: Run, upToSequence?: number) {
  const cutoff = run.conversation?.closingCutoffSequence
  const limit =
    upToSequence !== undefined && cutoff !== undefined
      ? Math.min(upToSequence, cutoff)
      : upToSequence ?? cutoff
  return deduplicateMessages(
    run.conversation?.messages.filter((m) => m.runId === run.id) ?? [],
  ).filter(
    (m) =>
      !m.afterClosingCutoff &&
      (m.state === 'received' || m.state === 'read') &&
      (limit === undefined || (m.sequence ?? 0) <= limit),
  )
}

function isPendingDelivery(m: ProjectMessage): boolean {
  return m.delivery !== 'delivered' && m.state !== 'answered' && m.state !== 'applied'
}

export function undeliveredMessages(run: Run, upToSequence?: number) {
  return inbox(run, upToSequence).filter(isPendingDelivery)
}

export function unrepliedMessages(run: Run, upToSequence?: number) {
  return inbox(run, upToSequence).filter((m) => !m.reply)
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
    thread.closingCutoffSequence = maxMessageSequence(run)
  }
  return thread.closingCutoffSequence
}

export function deliveredMessages(run: Run) {
  const revision = run.conversation?.revision
  const cutoff = run.conversation?.closingCutoffSequence
  return deduplicateMessages(
    run.conversation?.messages.filter(
      (m) => m.runId === run.id && (revision === undefined || (m.revision ?? revision) === revision),
    ) ?? [],
  ).filter(
    (m) =>
      !m.afterClosingCutoff &&
      (cutoff === undefined || m.sequence === undefined || m.sequence <= cutoff) &&
      (m.delivery === 'delivered' || m.state === 'answered'),
  )
}

export function recipientMessages(
  run: Run,
  records?: Pick<Records, 'get'>,
  request?: RecipientMessageRequest,
): RecipientMessages {
  const apiKey = request?.model?.apiKey ?? request?.apiKey
  const live = records?.get(run.id)
  const revision = run.conversation?.revision ?? live?.conversation?.revision
  const c1 = run.conversation?.closingCutoffSequence
  const c2 = live?.conversation?.closingCutoffSequence
  const cutoff = c1 !== undefined && c2 !== undefined ? Math.min(c1, c2) : c1 ?? c2

  const byId = new Map<string, ProjectMessage>()
  const ingest = (list?: ProjectMessage[]) => {
    for (const m of list ?? []) {
      if (m.runId !== run.id) continue
      if (revision !== undefined && (m.revision ?? revision) !== revision) continue
      const existing = byId.get(m.id)
      byId.set(m.id, existing ? mergeProjectMessage(existing, m) : structuredClone(m))
    }
  }
  ingest(run.conversation?.messages)
  if (live && live !== run) ingest(live.conversation?.messages)

  const ordered = [...byId.values()].sort(
    (a, b) => (a.sequence ?? Number.MAX_SAFE_INTEGER) - (b.sequence ?? Number.MAX_SAFE_INTEGER),
  )

  const delivered: RecipientDeliveredMessage[] = []
  const pendingConfirmation: RecipientPendingConfirmation[] = []
  const unrepliedIds: string[] = []

  for (const m of ordered) {
    if (m.afterClosingCutoff === true) continue
    if (cutoff !== undefined && m.sequence !== undefined && m.sequence > cutoff) continue
    if (!messageAllowed(m.text, apiKey)) continue

    if (m.delivery === 'delivered' || m.state === 'answered') {
      delivered.push({
        id: m.id,
        ...(m.sequence !== undefined && { sequence: m.sequence }),
        ...(m.inReplyTo !== undefined && { inReplyTo: m.inReplyTo }),
        text: m.text,
        state: m.state,
        ...(m.delivery !== undefined && { delivery: m.delivery }),
        ...(m.reply !== undefined && { reply: m.reply }),
        ...(m.repliedAt !== undefined && { repliedAt: m.repliedAt }),
        ...(m.allowOutboundSearch !== undefined && { allowOutboundSearch: m.allowOutboundSearch }),
      })
    } else if (isPendingDelivery(m)) {
      pendingConfirmation.push({
        id: m.id,
        ...(m.sequence !== undefined && { sequence: m.sequence }),
        ...(m.allowOutboundSearch !== undefined && { allowOutboundSearch: m.allowOutboundSearch }),
        ...(m.resolvesClarification !== undefined && { resolvesClarification: m.resolvesClarification }),
      })
    }

    if (!m.reply && m.state !== 'answered' && m.state !== 'applied') {
      unrepliedIds.push(m.id)
    }
  }

  return { delivered, pendingConfirmation, unrepliedIds }
}

export function withQuestion(m: ProjectMessage) {
  return m.inReplyTo ? m.inReplyTo + '\n' + m.text : m.text
}

function parseContinuationGoal(goal: string) {
  const markers = [
    { kind: 'prior' as const, header: PRIOR_SUPPLEMENTS_HEADER },
    { kind: 'question' as const, header: CLARIFICATION_HEADER },
    { kind: 'updates' as const, header: USER_UPDATES_HEADER },
  ]
  const found: { kind: 'prior' | 'question' | 'updates'; start: number; contentStart: number }[] = []
  for (const { kind, header } of markers) {
    const needle = '\n\n' + header + '\n'
    let from = 0
    while (true) {
      const idx = goal.indexOf(needle, from)
      if (idx < 0) break
      found.push({ kind, start: idx, contentStart: idx + needle.length })
      from = idx + needle.length
    }
  }
  found.sort((a, b) => a.start - b.start)
  if (!found.length) {
    return { baseGoal: goal.trim(), prior: [] as string[], updates: [] as string[] }
  }
  const baseGoal = goal.slice(0, found[0].start).trim()
  const prior: string[] = []
  const updates: string[] = []
  let pendingQuestion: string | undefined
  for (let i = 0; i < found.length; i++) {
    const seg = found[i]
    const nextStart = i + 1 < found.length ? found[i + 1].start : goal.length
    const body = goal.slice(seg.contentStart, nextStart).trim()
    if (!body) continue
    if (seg.kind === 'prior') {
      for (const chunk of body.split('\n\n')) {
        const trimmed = chunk.trim()
        if (trimmed) prior.push(trimmed)
      }
    } else if (seg.kind === 'question') {
      pendingQuestion = body
    } else {
      const entries = body.split('\n\n').map((s) => s.trim()).filter(Boolean)
      for (let j = 0; j < entries.length; j++) {
        const entry = entries[j]
        if (j === 0 && pendingQuestion && !entry.includes(pendingQuestion)) {
          updates.push(pendingQuestion + '\n' + entry)
        } else {
          updates.push(entry)
        }
      }
      pendingQuestion = undefined
    }
  }
  return { baseGoal, prior, updates }
}

export function continuation(
  run: Run,
  updates: ProjectMessage[],
  supplied: StartRequest = submittedRequirements(run),
): StartRequest {
  const parsed = parseContinuationGoal(supplied.goal)
  const baseGoal = parsed.baseGoal || supplied.goal.trim()
  const changed = new Set(updates.map((m) => m.id))
  const newPrior = deliveredMessages(run)
    .filter((m) => !changed.has(m.id))
    .map((m) => withQuestion(m).trim())
    .filter(Boolean)
  const newUpdates = updates
    .map((m) => withQuestion(m).trim())
    .filter(Boolean)

  // Consolidate updates without stacking headers or repeating prior items across hops;
  // keep the newest update last while keeping the original goal cleanly anchored at the top.
  const finalUpdates: string[] = []
  for (const item of [...parsed.updates, ...newUpdates]) {
    if (baseGoal.includes(item)) continue
    const existingIdx = finalUpdates.indexOf(item)
    if (existingIdx >= 0) finalUpdates.splice(existingIdx, 1)
    finalUpdates.push(item)
  }

  const finalPrior: string[] = []
  const priorSeen = new Set<string>()
  for (const item of [...parsed.prior, ...newPrior]) {
    if (priorSeen.has(item)) continue
    if (baseGoal.includes(item) || finalUpdates.some((u) => u.includes(item))) continue
    priorSeen.add(item)
    finalPrior.push(item)
  }

  const pendingQuestion =
    run.stage === 'waiting' && run.question?.trim() &&
    !baseGoal.includes(run.question.trim()) &&
    !finalUpdates.some((u) => u.includes(run.question!.trim()))
      ? run.question.trim()
      : undefined

  const { validationPurpose, outboundPolicy, materialGroups, deliveryReview } = supplied
  return {
    ...supplied,
    ...(deliveryReview !== undefined && { deliveryReview }),
    // The combined goal includes conversation text and is not itself a public clue.
    goalAllowOutboundSearch: false,
    ...(validationPurpose && { validationPurpose }),
    ...(materialGroups?.length && { materialGroups }),
    ...(outboundPolicy && { outboundPolicy }),
    goal: [
      baseGoal,
      ...(finalPrior.length ? [PRIOR_SUPPLEMENTS_HEADER + '\n' + finalPrior.join('\n\n')] : []),
      ...(pendingQuestion ? [CLARIFICATION_HEADER + '\n' + pendingQuestion] : []),
      ...(finalUpdates.length ? [USER_UPDATES_HEADER + '\n' + finalUpdates.join('\n\n')] : []),
    ].join('\n\n'),
    parentId: run.id,
    harness: run.harness,
    harnessVersion: run.harnessVersion,
    actorWireApi: run.actorWireApi,
    baselineId: run.baselineId,
  }
}
