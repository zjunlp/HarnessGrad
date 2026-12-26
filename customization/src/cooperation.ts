import { resolveSdk } from './planner-sdk.ts'
import { MemoryStorage } from '@earendil-works/pi-durable/storage/memory'
import { createCodemodeExtension } from '@earendil-works/pi-durable/codemode'
import { CodemodeSandbox } from '@earendil-works/pi-codemode'
import { withActivity } from './activity.ts'
import { durableTools } from './durable-tools.ts'
import { plannerUsage } from './planner-usage.ts'
import { compactToolResults } from './planner-history.ts'
import { describeScripts } from './planner-codemode.ts'
import { nativeTranscript } from './native-events.ts'
import { hash } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context'
import { createModels, createProvider } from '@earendil-works/pi-ai/models'
import type { Message } from '@earendil-works/pi-ai'
import { openAIResponsesApi } from '@earendil-works/pi-ai/api/openai-responses.lazy'
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy'
import {
  AssistantEntry,
  CompactionTask,
  type Conversation,
  type ConversationId,
  createRegistry,
  defineDoc,
  defineExtension,
  type EntryRecord,
  GenerationTask,
  Harness,
  type HookApi,
  hook,
  ROOT_CONVERSATION_ID,
  type Submission,
  ToolTask,
} from '@earendil-works/pi-durable'
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node'
import { createToolSearchExtension } from '@earendil-works/pi-durable/tool-search'
import { attempts, prepare, failures, SubmissionIssue, SessionSubmissionError, type SessionInput } from './planner.ts'
import { authorizedReview } from './knowledge.ts'
import { PlannerAccessChanged, plannerAccess } from './planner-tools.ts'
import { modelEndpoint, openRelay, plannerWire } from './planner-relay.ts'
import { modelJSON, privateContent } from './planner-data.ts'
import { linkPublicEvidence } from './public-evidence.ts'
import type { ModelBody, WireApi } from './native-search.ts'
import { piThinking } from './thinking.ts'
import {
  activePlacedInputs,
  endOfPage,
  findPeerConversationInTx,
  isCriticalSessionError,
  peerConversationDoc,
  reviewChannel,
  result,
  type CollaborationHost,
} from './cooperation-review.ts'
import {
  canCallModelDestination,
  effectiveOutboundPolicy,
  hasRestrictedSessionMaterial,
  hostedSearchPermitted,
  isSharedMaterialRevoked,
  isSnapshotArchived,
} from './controls.ts'

const toolAuthority = defineDoc<{ calls: string[]; grants: string[] }>({
  kind: 'customization.tool-authority', version: 1, scope: 'conversation', history: 'latest', fork: 'initial',
  initial: () => ({ calls: [], grants: [] }), checkpointWhen: () => true,
})

function injectPeerSystemNote(history: Record<string, unknown>[], note: string, wire: WireApi) {
  const next = [...history]
  const first = next[0]
  if (first && ['system', 'developer'].includes(String(first.role))) {
    if (typeof first.content === 'string') {
      next[0] = { ...first, content: first.content + '\n\n' + note }
      return next
    }
    if (Array.isArray(first.content)) {
      const part = wire === 'openai-responses' ? { type: 'input_text', text: '\n\n' + note } : { type: 'text', text: '\n\n' + note }
      next[0] = { ...first, content: [...first.content, part] }
      return next
    }
  }
  return [{ role: wire === 'openai-responses' ? 'developer' : 'system', content: note }, ...next]
}

function deliveredExchanges(entries: readonly EntryRecord[], messages: readonly Message[]): Set<string> {
  const ids = new Set<string>()
  for (const entry of entries) {
    if (entry.kind !== 'customization.checkpoint') continue
    const data = entry.data
    if (!data || typeof data !== 'object' || Array.isArray(data)) continue
    const list = (data as Record<string, unknown>).deliveredExchangeIds
    if (!Array.isArray(list)) continue
    for (const id of list) if (typeof id === 'string' && id) ids.add(id)
  }
  for (const m of messages) {
    if (m.role !== 'user' && m.role !== 'toolResult') continue
    const texts =
      typeof m.content === 'string'
        ? [m.content]
        : Array.isArray(m.content)
          ? m.content.flatMap((part) => (part.type === 'text' && typeof part.text === 'string' ? [part.text] : []))
          : []
    for (const text of texts) {
      if (!text.startsWith('{')) continue
      let parsed: unknown
      try {
        parsed = JSON.parse(text)
      } catch {
        continue
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue
      const rec = parsed as Record<string, unknown>
      if (typeof rec.reply !== 'string') continue
      if (typeof rec.reviewId === 'string' && rec.reviewId) ids.add(rec.reviewId)
      if (typeof rec.discussion === 'string' && rec.discussion) ids.add(rec.discussion)
      if (typeof rec.exchangeId === 'string' && rec.exchangeId) ids.add(rec.exchangeId)
    }
  }
  return ids
}

async function findPeerConversation(h: Harness, rootId: ConversationId): Promise<Conversation | undefined> {
  const ref = await h.snapshot(peerConversationDoc, context)
  if (ref?.conversationId !== undefined) {
    const conv = await h.conversation(ref.conversationId as ConversationId, context)
    if (conv && conv.id !== rootId) return conv
  }
  const fallbackId = await h.commit((tx) => findPeerConversationInTx(tx, rootId), context)
  return fallbackId !== undefined ? h.conversation(fallbackId, context) : undefined
}

const directions = [
  '你自主决定如何研究、试验、改进、按需提请验收和收尾。需要第二意见、实现或文件逐项核查、检验假设、排查退步或补充反例时，可随时用 request_review 向验收 Agent 提问（可附 focus/files/examples）。提问时机、次数以及是否采纳反馈均由你决定；验收 Agent 独立判断，也会自主查资料和运行对照，双方允许保留分歧，不以达成一致为交付条件。',
  '可用 read_public_evidence 查阅起始版或任意候选的共享原始材料和执行记录，用 read_review 查阅历史讨论。收到反馈后，你可继续改进重测、回复反驳、保留分歧或直接收尾。',
  '普通用户消息将原样送达给你。如为背景补充、澄清或调整探索方向，用 reply_to_user 回应并在本轮继续；若明确要求改变受测底座、正式基线、比较任务或用户指定判据，用 request_revision 另开新版本。',
  'finish 提交本次最终选定的对象（候选版本、裸底座或保留原版 0）与依据。若有明确委托的交付版独立复核，将在锁定交付对象后另行执行。调用 finish 时请单独提交。',
].join('\n')

export async function collaborate(host: CollaborationHost, original: SessionInput) {
  return runDurable(original, { kind: 'session', host })
}

type Mode =
  | { kind: 'session'; host?: CollaborationHost }
  | { kind: 'decision' }
  | { kind: 'probe'; capture: (body: ModelBody) => void }

export async function runDurable(original: SessionInput, mode: Mode = { kind: 'session' }) {
  const { signal, model } = original
  signal.throwIfAborted()
  if (original.isDone()) return
  const single = mode.kind !== 'session'
  const host = mode.kind === 'session' ? mode.host : undefined
  const run = host?.run
  const revision = run?.conversation?.revision ?? 1
  const authoring = !!host
  const sessionAbort = new AbortController()
  const activeSignal = AbortSignal.any([signal, sessionAbort.signal])
  const knowledge = original.reviewGrants ?? new Set<string>()
  const inherited = knowledge.size > 0
  const input = plannerAccess({ ...original, signal: activeSignal }, knowledge, () =>
    channel && run ? channel.valid() : (original.reviewAllowed?.(knowledge) ?? !inherited),
  )
  const wire = plannerWire(model)
  const endpoint = modelEndpoint(model.baseUrl, wire)
  if (privateContent(input.checkpoint, model.apiKey)) throw new Error(failures.startup)
  const prepared = prepare(input, input.tools)
  if (!prepared.tools.some((tool) => tool.name === input.finish)) throw new Error('请指定可用的收尾工具。')
  const sdk = resolveSdk()
  const selection = run?.collaboration
  const refresh = new Map<ConversationId, () => Promise<readonly Message[]>>()
  const registry = createRegistry()
  const notices = new Map<string, string>()
  const promptNotices = new Set<string>()
  const acknowledged = new Set<string>()
  let failure: unknown
  let calls = 0
  let reminded = false
  const fatal = Promise.withResolvers<never>()
  const stop = (e: unknown) => {
    failure ??= e
    if (!sessionAbort.signal.aborted) sessionAbort.abort(e)
    fatal.reject(e)
  }
  const onAbort = () => stop(signal.reason)
  void fatal.promise.catch(() => {})
  let relay: Awaited<ReturnType<typeof openRelay>> | undefined

  // Plan Section 4.2 & 7.1: enforce live authorization & outbound checks against live store state
  // before EVERY outgoing model call, WITHOUT char-by-char reply delivery inspection.
  function checkAccess() {
    if (signal.aborted) {
      stop(signal.reason)
      throw signal.reason
    }
    if (failure) throw failure
    if (sessionAbort.signal.aborted) throw sessionAbort.signal.reason
    try {
      original.beforeSend?.()
    } catch (error) {
      stop(error)
      throw error
    }
    const liveRun = (run && host?.records?.get(run.id)) ?? run
    const destPerm = canCallModelDestination(endpoint.href, effectiveOutboundPolicy(liveRun, host?.records))
    if (!destPerm.allowed) {
      const err = new Error(destPerm.reason)
      stop(err)
      throw err
    }
    if (liveRun && isSnapshotArchived(liveRun)) {
      const err = new Error('当前记录来自历史快照归档，已阻止自动模型外发调用。')
      stop(err)
      throw err
    }
    if (relay?.hosted && !hostedSearchPermitted(liveRun, host?.records)) {
      const err = new PlannerAccessChanged('联网许可已变化，使用不带托管搜索的会话继续。')
      stop(err)
      throw err
    }
    if (channel && !channel.restricted && liveRun && hasRestrictedSessionMaterial(liveRun, host?.records)) {
      const err = new PlannerAccessChanged('会话材料联网权限已收紧，将重新配置受限协作会话继续。')
      stop(err)
      throw err
    }
    try {
      input.checkAccess()
    } catch (error) {
      stop(error)
      throw error
    }
  }

  function observeRequest(payload: ModelBody) {
    checkAccess()
    acknowledged.clear()
    const body = payload as { input?: unknown[]; messages?: unknown[] }
    for (const raw of body.input ?? body.messages ?? []) {
      const m = raw as Record<string, unknown>
      if (m.role !== 'user') continue
      const value = m.content
      for (const text of Array.isArray(value) ? value.map((x) => x?.text) : [value]) {
        if (typeof text !== 'string') continue
        if (text === prompt) {
          for (const id of promptNotices) acknowledged.add(id)
        }
        for (const [id, notice] of notices) if (text === notice) acknowledged.add(id)
      }
    }
  }

  const expired = '原请求依据已失效，请根据当前共享材料重新决定。'
  async function admitCall(id: string, api: Pick<HookApi, 'conversationId' | 'snapshot'>, ctx: typeof context) {
    if (!host || !run) return true
    const batch = await api.snapshot(toolAuthority, api.conversationId, ctx)
    if (!batch?.calls.includes(id) || !authorizedReview(run, host.records, batch.grants)) return false
    for (const tag of batch.grants) knowledge.add(tag)
    calls = batch.calls.length
    return true
  }
  const usage = plannerUsage(wire)
  const reviewUsage = plannerUsage(wire)
  let transcript: ReturnType<typeof nativeTranscript> | undefined
  const meter = defineExtension({
    name: 'measure',
    hooks: [
      hook(CompactionTask, {
        beforeCompact(_, api) {
          try {
            if (api.conversationId !== ROOT_CONVERSATION_ID) return { kind: 'decline' }
            checkAccess()
            transcript?.reset()
            input.onMetrics?.({ compactions: 1 })
            return { kind: 'summary', summary: runtime.summary.summary() }
          } catch (error) {
            stop(error)
            throw error
          }
        },
      }),
      hook(ToolTask, {
        async beforeTool(call, api, ctx) {
          try {
            checkAccess()
          } catch (error) {
            stop(error)
            return { block: expired }
          }
          if (api.conversationId !== ROOT_CONVERSATION_ID || call.parent || !host) return
          try {
            if (!(await admitCall(call.id, api, ctx))) return { block: expired }
          } catch (error) {
            stop(error)
            throw error
          }
        },
      }),
      hook(GenerationTask, {
        async beforeRequest(_, api) {
          try {
            const render = refresh.get(api.conversationId)
            if (!render) return
            const messages = await render()
            refresh.delete(api.conversationId)
            return { messages }
          } catch (error) {
            stop(error)
            throw error
          }
        },
        async onYield(_, api) {
          try {
            if (api.conversationId !== ROOT_CONVERSATION_ID || single || reminded || input.isDone()) return
            reminded = true
            return {
              kind: 'continue',
              continue: !host
                ? '请调用工具继续处理。如果已完成，请调用 ' + input.finish + ' 提交结果。'
                : '你刚才只给出了文字，尚未完成收尾。请继续处理任务，或用 finish 单独提交你的选择。需用户决策时用 ask_user。',
            }
          } catch (error) {
            stop(error)
            throw error
          }
        },
        async beforeProviderRequest({ payload }, api, ctx) {
          try {
            checkAccess()
            const body = payload as Record<string, unknown>
            const key = wire === 'openai-responses' ? 'input' : 'messages'
            if (api.conversationId !== ROOT_CONVERSATION_ID) {
              if (!channel || !selection || !h) return
              const placed = await activePlacedInputs((fn, c) => h!.commit(fn, c), api.conversationId, ctx)
              const history = (body[key] as Record<string, unknown>[]) ?? []
              if (placed.length === 1 && placed[0]!.requestId) {
                const active = selection.exchanges.find(
                  (x) => x.id === placed[0]!.requestId && channel.inThread(x),
                )
                if (active && channel.visible(active)) {
                  const summary = channel.peerSummary(active)
                  if (summary) {
                    return {
                      payload: {
                        ...body,
                        [key]: injectPeerSystemNote(
                          history,
                          '<live_review_summary>\n' + summary + '\n</live_review_summary>',
                          wire,
                        ),
                      },
                    }
                  }
                }
              } else if (placed.length > 1) {
                return {
                  payload: {
                    ...body,
                    [key]: injectPeerSystemNote(
                      history,
                      '<live_review_warning>\n当前验收会话存在多条并行进行中的请求，执行归属不明确，禁止猜测或跨请求操作。\n</live_review_warning>',
                      wire,
                    ),
                  },
                }
              }
              return
            }
            input.onModelActivity?.('started')
            const history = compactToolResults(body[key] as Record<string, unknown>[])
            if (!loadout.scope && !host && history[0] && ['system', 'developer'].includes(String(history[0].role)))
              history[0] = { ...history[0], content: input.instructions }
            const tools =
              runtime.directOnly() && Array.isArray(body.tools)
                ? body.tools.filter((t) => (t.function ?? t).name !== 'codemode')
                : body.tools
            return {
              payload: { ...body, tools: describeScripts(tools), [key]: transcript?.restore(history) ?? history },
            }
          } catch (error) {
            stop(error)
            throw error
          }
        },
        async afterResponse(message, api) {
          try {
            const complete = message.stopReason === 'stop' || message.stopReason === 'toolUse'
            const root = api.conversationId === ROOT_CONVERSATION_ID
            if (root) input.onModelActivity?.(complete ? 'completed' : 'failed')
            const search = root && transcript?.finish()
            if (search) input.onNativeSearch?.(search)
            const report = (root ? usage : reviewUsage).finish()
            if (!report) input.onMetrics?.({ missingUsage: 1 })
            else {
              const { usage: tokens, ...cache } = report
              if (root) input.onUsage?.(tokens)
              else withActivity({ work: 'review' }, () => input.onUsage?.(tokens))
              if (cache.cacheRead !== undefined || cache.cacheWrite !== undefined) input.onMetrics?.(cache)
            }
            if (!root || mode.kind === 'probe') return
            if (message.stopReason === 'length') {
              for (const part of message.content) if (part.type === 'toolCall') runtime.truncated(part.name)
              return stop(new Error(failures.length))
            }
            if (complete) {
              const ids = message.content.filter((c) => c.type === 'toolCall').map((c) => c.id)
              calls = ids.length
              if (calls) reminded = false
              if (single && (calls !== 1 || message.stopReason !== 'toolUse'))
                return stop(new SubmissionIssue(failures.submission))
              for (const id of acknowledged) {
                runtime.summary.delivered(id, notices.get(id)!)
                input.onNoticeDelivered?.(id)
                notices.delete(id)
                promptNotices.delete(id)
              }
              acknowledged.clear()
              if (!host || !selection) return
              if (ids.length)
                await h!.commit(async (tx) => {
                  const batch = await tx.doc(toolAuthority, api.conversationId)
                  batch.calls = ids
                  batch.grants = [...knowledge]
                }, context)
            }
          } catch (error) {
            stop(error)
            throw error
          }
        },
      }),
    ],
  })
  const channel: ReturnType<typeof reviewChannel> | undefined =
    host &&
    reviewChannel(
      host,
      model.apiKey,
      model.model,
      meter,
      piThinking(model.thinkingLevel),
      original.authorEvidence,
      knowledge,
      activeSignal,
      checkAccess,
      stop,
    )
  checkAccess()
  const readers = channel ? [channel.read, channel.inspect] : []
  const prompt =
    mode.kind === 'probe'
      ? String(original.context)
      : input.checkpoint
        ? modelJSON({
            ...(input.context && typeof input.context === 'object' && !Array.isArray(input.context)
              ? input.context
              : { task: input.context }),
            checkpoint: input.checkpoint,
          })
        : prepared.prompt
  const runtime = await durableTools(
    input,
    {
      tools: prepared.tools,
      prompt: prepared.prompt,
      finish: input.finish,
      checkpoint: input.checkpoint,
    },
    sdk,
    single,
    stop,
    () => {
      if (calls !== 1) return result('请先读取本轮工具结果，再单独调用收尾工具。', true)
    },
    (output) => (run ? linkPublicEvidence(run, output) : output),
  )
  const { actions, loadout } = runtime
  const ask = channel?.ask
  const requestReview: typeof ask = ask && {
    ...ask,
    async execute(args, api, ctx) {
      if (!(await admitCall(api.callId, api, ctx))) return result(expired, true)
      return ask.execute(args, api, ctx)
    },
  }
  const author = defineExtension({
    name: 'customize',
    hooks: [runtime.hooks],
    tools: [...actions, ...(authoring && requestReview ? [requestReview] : []), ...readers],
  })
  const round = run ? run.rounds?.length ?? 0 : 0
  if (authoring && selection) selection.author = { revision, round }
  if (host) await mkdir(host.directory, { mode: 0o700, recursive: true })
  checkAccess()
  const liveAtOpen = (run && host?.records?.get(run.id)) ?? run
  // Plan §4.2: Include revocationGeneration, local revoked group IDs, and live cross-run
  // revocations on upstream source runs in the Pi Durable SQLite key so revoking a directly
  // read or shared material NEVER reopens an old SQLite transcript containing revoked text.
  const isEntryRevoked = (entry: { sourceRunId?: string; groupId?: string; sourceGroupId?: string }) =>
    isSharedMaterialRevoked(liveAtOpen, entry, host?.records) ||
    (run !== undefined && run !== liveAtOpen && isSharedMaterialRevoked(run, entry, host?.records))
  const revokedGroups = liveAtOpen
    ? [
        ...new Set(
          [...(run?.materialGroups ?? []), ...(liveAtOpen.materialGroups ?? [])]
            .filter((g) => g.revokedAt !== undefined)
            .map((g) => g.id),
        ),
      ].sort()
    : []
  const revokedSharedMaterials = liveAtOpen
    ? [
        ...new Set(
          [...(run?.sharedUserMaterials ?? []), ...(liveAtOpen.sharedUserMaterials ?? [])]
            .filter((entry) => isEntryRevoked(entry))
            .map((entry) => entry.id),
        ),
      ].sort()
    : []
  const revokedSharedDevCases = liveAtOpen
    ? [
        ...new Set(
          [...(run?.developmentCases ?? []), ...(liveAtOpen.developmentCases ?? [])]
            .filter(
              (entry) =>
                entry.sharedFromUserVerification &&
                isEntryRevoked({
                  groupId: entry.groupId,
                  sourceRunId: entry.sharedFromUserVerification.sourceRunId,
                  sourceGroupId: entry.sharedFromUserVerification.sourceGroupId,
                }),
            )
            .map((entry) => entry.id),
        ),
      ].sort()
    : []
  const revocationGeneration = Math.max(run?.revocationGeneration ?? 0, liveAtOpen?.revocationGeneration ?? 0)
  const key =
    run &&
    hash(
      'sha256',
      JSON.stringify([
        run.id,
        revision,
        round,
        revocationGeneration,
        input.hostedSearch === true,
        revokedGroups,
        revokedSharedMaterials,
        revokedSharedDevCases,
        run.modelRoute,
        model.model,
        wire,
        model.baseUrl,
      ]),
    )
  const liveRestricted = hasRestrictedSessionMaterial(liveAtOpen, host?.records)
  const liveSharedCount = (liveAtOpen?.sharedUserMaterials ?? []).length
  const liveOutboundPolicy = effectiveOutboundPolicy(liveAtOpen, host?.records)
  const liveOutboundHash = hash(
    'sha256',
    JSON.stringify({
      remoteModel: liveOutboundPolicy.remoteModel,
      toolNetwork: liveOutboundPolicy.toolNetwork,
      hostedSearch: liveOutboundPolicy.hostedSearch,
    }),
  ).slice(0, 12)
  const liveConfigNote =
    host && run
      ? `[协作会话实时权限：restricted=${liveRestricted}，sharedUserMaterials=${liveSharedCount}，outboundPolicy=${liveOutboundHash}]`
      : undefined
  relay = await openRelay(
    model,
    endpoint,
    activeSignal,
    mode.kind === 'probe'
      ? { ...mode, sdk }
      : single
        ? { kind: 'decision', sdk, beforeSend: checkAccess, onAttempt: attempts(input) }
        : {
            kind: 'session',
            sdk,
            isDone: input.isDone,
            hostedSearch: input.hostedSearch === true && (!liveAtOpen || hostedSearchPermitted(liveAtOpen, host?.records)),
            delivery: input.delivery,
            observeRequest,
            onAttempt: attempts(input),
          },
  )
  transcript = relay.hosted && nativeTranscript(relay.hosted)
  const sandbox = loadout.scriptable.length ? new CodemodeSandbox() : undefined
  const models = createModels()
  let peerRelay: typeof relay | undefined
  let h: Harness | undefined
  let unsubscribe: (() => void) | undefined
  signal.addEventListener('abort', onAbort, { once: true })
  try {
    signal.throwIfAborted()
    const extensions = [
      meter,
      author,
      ...(loadout.scope ? [createToolSearchExtension()] : []),
      ...(sandbox ? [createCodemodeExtension({ sandbox, models: false })] : []),
    ]
    for (const ext of extensions) registry.install(ext)
    if (channel) registry.install(channel.reviewer)
    const provider = 'customization'
    if (channel)
      peerRelay = await openRelay(model, endpoint, activeSignal, {
        kind: 'session',
        sdk,
        isDone: input.isDone,
        observeRequest: checkAccess,
        onAttempt: attempts(input),
      })
    const { source: _, ...profile } = relay.profile
    function register(provider: string, route: NonNullable<typeof relay>, counters: typeof usage) {
      const service = wire === 'openai-responses' ? openAIResponsesApi() : openAICompletionsApi()
      models.setProvider(
        createProvider({
          id: provider,
          name: provider,
          baseUrl: route.model.baseUrl,
          auth: {
            apiKey: {
              name: 'loopback',
              resolve: async () => ({ auth: { apiKey: route.model.apiKey }, source: 'relay' }),
            },
          },
          models: [{ ...profile, id: model.model, provider, name: model.model, baseUrl: route.model.baseUrl, api: wire }],
          api: {
            ...service,
            streamSimple(model, messages, options) {
              return service.streamSimple(model, messages, {
                ...options,
                fetch: route.fetch,
                onProviderStreamEvent(event) {
                  counters.feed(event)
                  if (route === relay) transcript?.feed(event)
                  return options?.onProviderStreamEvent?.(event, model)
                },
              })
            },
          },
        }),
      )
    }
    register(provider, relay, usage)
    if (peerRelay) register('public-review', peerRelay, reviewUsage)
    const reserveTokens = Math.min(16384, profile.maxTokens, Math.floor(profile.contextWindow / 2))
    const keepRecentTokens = Math.min(20000, Math.floor((profile.contextWindow - reserveTokens) / 2))
    h = await Harness.open(
      host ? await openNodeSqliteStorage(join(host.directory, key + '.sqlite')) : new MemoryStorage(),
      {
        registry,
        models,
        settings: {
          toolExecution: 'parallel',
          followUpMode: 'one-at-a-time',
          stream: { maxRetries: 0 },
          retry: { enabled: false },
          compaction: { enabled: !single, reserveTokens, keepRecentTokens, backgroundTokens: 0 },
        },
        onReport(r) {
          if (r.kind === 'storage_failed') {
            stop(isCriticalSessionError(r.error) ? r.error : new Error('协作持久化失败。', { cause: r.error }))
            return
          }
          if (r.kind === 'task_faulted') {
            stop(isCriticalSessionError(r.error) ? r.error : new Error('协作任务或持久化失败。', { cause: r.error }))
            return
          }
          if (r.kind === 'host_error') {
            stop(r.error ?? new Error('协作宿主回调失败。'))
            return
          }
          if (
            (r.kind === 'extension_error' || r.kind === 'task_error' || r.kind === 'listener_error') &&
            isCriticalSessionError(r.error)
          ) {
            stop(r.error)
          }
        },
      },
      context,
    )
    const agent = {
      model: { provider, modelId: model.model },
      thinkingLevel: piThinking(model.thinkingLevel),
      extensions,
      instructions: [input.instructions, authoring && directions, loadout.instructions, liveConfigNote]
        .filter(Boolean)
        .join('\n'),
    }
    const root = await h.root(context, { agent })
    await root.configure({ ...agent, tools: null, modelTools: null }, context)
    const attempt = selection?.continuation ?? 0
    let requestId = 'start'
    let start: Submission | undefined
    let submittedPrompt = false
    if (host && channel && selection) {
      const { saveReply, visible, inThread, response, peerPrompt } = channel
      const { log } = host
      const peer = await findPeerConversation(h, root.id)
      if (peer) {
        await peer.configure(channel.peerAgent, context)
      }
      if (authoring && peer) {
        for (const item of selection.exchanges) {
          if (!item.error || item.reply || !inThread(item) || !visible(item)) continue
          const entry = await h.commit(async (tx) => {
            const source = await tx.submissionByRequest(peer.id, item.id)
            if (source?.status === 'done' && source.type === 'input') return tx.entry(AssistantEntry, source.answer)
          }, context)
          const text = entry?.model
            ?.flatMap((m) =>
              m.role === 'assistant' ? m.content.flatMap((c) => (c.type === 'text' ? [c.text] : [])) : [],
            )
            .join('\n')
          saveReply(item, text, true)
        }
      }

      const live = await h.inspect(context)
      for (const { record } of live.tasks)
        if (record.kind === CompactionTask.definition.name) await h.abortTask(record.id, context)
      const user = (content: string) => ({ role: 'user' as const, content, timestamp: Date.now() })
      const history = selection.exchanges.filter((x) => x.reply && visible(x))
      requestId = attempt ? 'resume/' + attempt : 'start'
      async function reopen(thread: Conversation, content: string | undefined, placed: boolean): Promise<boolean> {
        const primary = thread.id === root.id
        const deliveredItems = primary ? history : history.filter(inThread)
        const received = deliveredItems.map((item) => {
          if (primary) return user(response(item).output[0].text)
          const end = endOfPage(item.reply!)
          return user(
            modelJSON({
              discussion: item.id,
              candidate: item.candidate,
              question: item.question,
              reply: item.reply!.slice(0, end),
              partial: end < item.reply!.length,
              ...(end < item.reply!.length && {
                next: end,
                read: 'read_review_material',
                args: { reviewId: item.id, offset: end },
              }),
            }),
          )
        })
        const wrotePrompt = await thread.commit(async (tx) => {
          if ((await tx.latestEntryId(thread.id)) === undefined) return false
          const includePrompt = placed && content !== undefined
          await tx.appendEntry(thread.id, {
            kind: 'customization.checkpoint',
            head: 'self',
            data: { deliveredExchangeIds: deliveredItems.map((item) => item.id) },
            model: includePrompt ? [user(content), ...received] : received,
          })
          return includePrompt
        }, context)
        if (placed)
          refresh.set(thread.id, async () => {
            const { entries, messages } = await thread.context(context)
            const pending: Message[] = []
            if (primary) {
              const delivered = deliveredExchanges(entries, messages)
              for (const item of selection!.exchanges.filter((x) => x.reply && visible(x))) {
                if (!delivered.has(item.id)) {
                  pending.push(user(response(item).output[0].text))
                  delivered.add(item.id)
                }
              }
            }
            if (messages.some((m) => m.role === 'system')) return [...messages, ...pending]
            const active = await thread.agent(context)
            const toolsAdded = active.tools.map(({ name, description, parameters }) => ({
              name,
              description,
              parameters,
            }))
            return [
              { role: 'system', content: active.instructions ?? '', toolsAdded, timestamp: Date.now() },
              ...messages,
              ...pending,
            ]
          })
        return wrotePrompt
      }
      const rootPlaced = live.submissions.filter(
        (s) => s.conversationId === root.id && s.type === 'input' && s.status === 'placed',
      )
      const reopenedWithPrompt = await reopen(root, prompt, rootPlaced.length > 0)
      if (rootPlaced.length > 0) {
        start = await h.submission(rootPlaced[0]!.id, context)
        if (reopenedWithPrompt) submittedPrompt = true
      }
      if (peer) {
        const peerPlaced = live.submissions.filter(
          (s) => s.conversationId === peer.id && s.type === 'input' && s.status === 'placed',
        )
        if (peerPlaced.length === 1) {
          const activeRequestId = peerPlaced[0]!.requestId
          const activeExchange = activeRequestId
            ? selection.exchanges.find(
                (item) => item.id === activeRequestId && inThread(item) && !item.reply && !item.error,
              )
            : undefined
          if (activeExchange) {
            if (authoring) log('reviewer', '正在恢复版本 ' + activeExchange.candidate + ' 的独立核查，沿用原提问。')
            await reopen(peer, peerPrompt(activeExchange), true)
          } else if (authoring) {
            log(
              'reviewer',
              activeRequestId
                ? '已暂停验收会话恢复：进行中的请求 ' + activeRequestId + ' 未匹配到有效未完成核查记录。'
                : '已暂停验收会话恢复：进行中的请求缺少有效标识。',
            )
          }
        } else if (peerPlaced.length === 0) {
          await reopen(peer, undefined, false)
        } else if (authoring) {
          log('reviewer', '当前验收会话存在多条并行进行中的请求，恢复归属不明确，已暂停自动恢复。')
        }
      }
    }
    if (!start) {
      let submitId = requestId
      if (host) {
        const existing = await h.commit((tx) => tx.submissionByRequest(root.id, submitId), context)
        if (existing && (existing.status === 'done' || existing.status === 'unanswered')) {
          let suffix = attempt + 1
          while (await h.commit((tx) => tx.submissionByRequest(root.id, 'resume/' + suffix), context)) suffix++
          submitId = 'resume/' + suffix
        }
      }
      start = await root.submit({ type: 'input', content: prompt, requestId: submitId }, context)
      submittedPrompt = true
    }
    signal.throwIfAborted()
    unsubscribe = input.subscribeNotices?.((notice) => {
      if (activeSignal.aborted || input.isDone() || privateContent(notice, model.apiKey)) return
      if (notice.mode === 'followUp') {
        void root
          .submit(
            {
              type: 'write',
              requestId: 'notice/' + notice.id,
              entry: {
                kind: 'customization.progress',
                model: [{ role: 'user', content: notice.text, timestamp: Date.now() }],
              },
            },
            context,
          )
          .catch(stop)
        return
      }
      notices.set(notice.id, notice.text)
      if (notice.mode === 'initial' && submittedPrompt) {
        promptNotices.add(notice.id)
        return
      }
      void root
        .submit(
          { type: 'input', content: notice.text, requestId: 'notice/' + notice.id, whenBusy: 'steer' },
          context,
        )
        .catch(stop)
    })
    h.resume()
    const state = await Promise.race([start.wait(context), fatal.promise])
    if (failure) throw failure
    signal.throwIfAborted()
    if (mode.kind === 'probe') return
    if (!input.isDone()) {
      if (state.status === 'done') await Promise.race([root.waitForIdle(context), fatal.promise])
      if (!input.isDone()) {
        if (!selection) {
          if (state.status !== 'done') throw new Error(failures.provider + relay.failureDetail())
          if (single) throw new SubmissionIssue(failures.submission)
          throw new SessionSubmissionError('unfinished')
        }
        selection.continuation = attempt + 1
        throw new Error(
          state.status === 'done'
            ? '主 Agent 已回复但没有提交选版。'
            : '主 Agent 协作请求中断。' + relay.failureDetail(),
        )
      }
    }
  } finally {
    unsubscribe?.()
    signal.removeEventListener('abort', onAbort)
    try {
      await channel?.close()
      await h?.close(context)
    } finally {
      peerRelay?.close()
      relay?.close()
      await sandbox?.close()
      if (!signal.aborted || signal.reason?.name === 'PauseError') await Promise.allSettled(runtime.flights)
    }
  }
}
