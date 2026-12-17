import { plannerUsage } from './planner-usage.ts'
import { plannerModel } from './planner-model.ts'
import { plannerTools } from './planner-tools.ts'
import { plannerCompaction } from './planner-compaction.ts'
import type { PlannerNotice } from './planner-checkpoint.ts'
import { createHash } from 'node:crypto'
import { rejectionHint } from './tool-rejection.ts'
import { piThinking } from './thinking.ts'
import type { PlannerReply, PlannerRequest } from './planner.ts'
import type { ToolResponse, WorkerEvent, HostEvent } from './session-tools.ts'
import { nativeTranscript, type NativeSearchEvent } from './native-events.ts'
import { privateContent } from './planner-data.ts'
import { compactToolResults } from './planner-history.ts'

type Turn = {
  message: {
    content?: { type: string; name?: string; arguments?: unknown }[]
    stopReason: string
  }
  toolResults: { isError: boolean; toolName: string; content: { type: string; text: string }[] }[]
}

function send(event: WorkerEvent | { kind: 'native'; event: NativeSearchEvent }) {
  process.send!(event)
}

let sequence = 0
const pending = new Map<number, (response: ToolResponse) => void>()
let notify: ((notice: PlannerNotice) => void) | undefined

function receive(message: HostEvent) {
  if (message.kind === 'notice') return notify?.(message.notice)
  const accept = pending.get(message.id)
  if (!accept) throw new Error('未知或重复的工具回包。')
  pending.delete(message.id)
  accept(message)
}

function callHost(name: string, args: Record<string, unknown>, scripted: boolean): Promise<ToolResponse> {
  const id = ++sequence
  return new Promise((resolve) => {
    pending.set(id, resolve)
    send({ kind: 'tool', id, name, args, scripted })
  })
}

async function run(request: PlannerRequest): Promise<PlannerReply> {
  const { sdk, instructions, prompt, tools, finish, model: config } = request
  const pi = await import(sdk)
  const cwd = process.cwd()
  const { modelRuntime, model } = await plannerModel(pi, request)
  const responses = request.wire === 'openai-responses'
  const transcript = request.hosted && nativeTranscript(request.hosted)
  const loadout = plannerTools(pi, tools, finish, request.skills)
  const systemPrompt = [instructions, loadout.instructions].filter(Boolean).join('\n')
  const summary = plannerCompaction(request)
  const defaults = pi.SettingsManager.inMemory({}).getCompactionSettings(model)
  // Preserve Pi defaults on ordinary models. Scale the retained tail down
  // when a smaller configured window cannot hold both it and the reserve.
  const reserveTokens = Math.min(defaults.reserveTokens, model.maxTokens, Math.floor(model.contextWindow / 2))
  const keepRecentTokens = Math.min(defaults.keepRecentTokens, Math.floor((model.contextWindow - reserveTokens) / 2))
  const settingsManager = pi.SettingsManager.inMemory({
    cacheWarming: 'off',
    compaction: { enabled: !!finish, reserveTokens, keepRecentTokens },
    retry: { enabled: false, provider: { maxRetries: 0 } },
  })
  const resourceLoader = new pi.DefaultResourceLoader({
    cwd,
    agentDir: cwd,
    settingsManager,
    systemPrompt,
    extensionFactories: [...loadout.extensionFactories, ...(finish ? [summary.extension] : [])],
    noExtensions: true,
    noContextFiles: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
  })
  await resourceLoader.reload()

  let result: Record<string, unknown> | undefined
  let done = false
  let blocked = false
  let awaitingObservation = false
  let firstTool: string | undefined
  const customTools = tools.map((tool) => ({
    ...tool,
    label: tool.name,
    ...loadout.options(tool.name),
    async execute(_id: string, args: Record<string, unknown>) {
      let text = '已提交。'
      if (!done && !blocked) {
        if (privateContent(args, config.apiKey)) {
          blocked = true
          return { content: [{ type: 'text', text: '提交内容无效。' }], details: {}, terminate: true }
        }
        if (finish) {
          // Tool calls in one assistant message are planned together. Do not
          // accept a selection based on results Pi has not observed yet.
          if (tool.name === finish && (awaitingObservation || firstTool !== finish)) {
            return {
              content: [{ type: 'text', text: '请先读取本轮工具结果，再单独调用收尾工具。' }],
              details: {},
            }
          }
          awaitingObservation = true
          const scripted = loadout.scripted(_id)
          const response = await callHost(tool.name, args, scripted)
          done ||= response.done
          if (done) session.clearQueue()
          const value = JSON.parse(response.output)
          loadout.observe(tool.name, value)
          summary.completed(tool.name, value)
          if (scripted)
            return { structuredContent: value, content: [{ type: 'text', text: response.output }], details: {}, terminate: done }
          text = response.output
        } else result = args
      }
      return { content: [{ type: 'text', text }], details: {}, terminate: done }
    },
  }))
  const sessionManager = pi.SessionManager.inMemory(cwd)
  if (request.checkpoint)
    sessionManager.appendCustomMessageEntry('checkpoint', JSON.stringify(request.checkpoint), false)
  const { session } = await pi.createAgentSession({
    cwd,
    agentDir: cwd,
    settingsManager,
    resourceLoader,
    modelRuntime,
    model,
    thinkingLevel: piThinking(config.thinkingLevel),
    sessionManager,
    tools: loadout.registered,
    customTools,
  })
  try {
    if (finish && !loadout.extensionFactories.length) await session.bindExtensions({})
    if (!await loadout.bind(session)) return { failure: 'startup' }
    if (request.checkpoint) loadout.observe('resume', { resumeDetails: true })
    session.agent.toolExecution = loadout.extensionFactories.length ? 'parallel' : 'sequential'
    if (finish) {
      session.subscribe((event: { type: string; result?: unknown }) => {
        if (event.type !== 'compaction_end') return
        if (!event.result) {
          send({ kind: 'metrics', update: { compactionFailures: 1 } })
          return
        }
        transcript?.reset()
        send({ kind: 'metrics', update: { compactions: 1 } })
        const active = session.getActiveToolNames()
        if (loadout.registered.includes('read_session_history') && !active.includes('read_session_history'))
          session.setActiveToolsByName([...active, 'read_session_history'])
      })
      notify = (notice) => {
        if (done || blocked) return
        session.agent[notice.mode]({
          role: 'user', timestamp: Date.now(), content: notice.text, noticeId: notice.id,
        })
      }
      send({ kind: 'ready' })
    }
    // Replace the SDK-generated role, which can contain the worker's cwd.
    // Preserve Pi's native function calls, tool results, and reasoning replay.
    const transform = session.agent.onPayload
    session.agent.onPayload = async (raw: Record<string, unknown>, ...args: unknown[]) => {
      const payload = await transform?.(raw, ...args) ?? raw
      const key = responses ? 'input' : 'messages'
      const items = payload[key] as Record<string, unknown>[]
      const [system, user] = items
      if (
        !['system', 'developer'].includes(String(system?.role)) ||
        user?.role !== 'user' ||
        (!finish && items.length !== 2)
      )
        throw new Error('会话上下文异常。')
      const sanitized = [{ role: system.role, content: systemPrompt }, ...items.slice(1)]
      const history = finish ? compactToolResults(sanitized) : sanitized
      return { ...payload, [key]: transcript ? transcript.restore(history) : history }
    }
    const meter = plannerUsage(request.wire)
    let decisionUsage: PlannerReply['usage']
    const onEvent = session.agent.onProviderStreamEvent
    session.agent.onProviderStreamEvent = async (event: unknown, ...args: unknown[]) => {
      meter.feed(event)
      transcript?.feed(event)
      await onEvent?.(event, ...args)
    }
    const stream = session.agent.streamFunction
    let awaitingReply = false
    session.agent.streamFunction = (model: object, context: object, options: object) =>
      stream(model, context, {
        ...options,
        fetch: (input: string | URL | Request, init?: RequestInit) => {
          if (request.watchModel) {
            awaitingReply = true
            send({ kind: 'model', phase: 'started' })
          }
          return fetch(input, { ...init, redirect: 'error' })
        },
      })
    let reply: PlannerReply = { failure: 'submission' }
    let reminded = false
    const rejected = new Set<string>()
    // Usage is known before a tool runs, including a tool that closes the run.
    session.agent.subscribe((event: { type: string; message: Turn['message'] & { role: string; noticeId?: string } }) => {
      if (event.type !== 'message_end') return
      if (event.message.role === 'user' && event.message.noticeId && typeof event.message.content === 'string') {
        summary.delivered(event.message.noticeId, event.message.content)
        send({ kind: 'delivered', id: event.message.noticeId })
      }
      if (event.message.role !== 'assistant') return
      firstTool = event.message.content?.find((part) => part.type === 'toolCall')?.name
      if (awaitingReply) {
        awaitingReply = false
        const complete = ['stop', 'toolUse'].includes(event.message.stopReason)
        send({ kind: 'model', phase: complete ? 'completed' : 'failed' })
      }
      const search = transcript?.finish()
      if (search) send({ kind: 'native', event: search })
      const report = meter.finish()
      if (!report) {
        send({ kind: 'metrics', update: { missingUsage: 1 } })
        return
      }
      const { usage, ...cache } = report
      if (cache.cacheRead !== undefined || cache.cacheWrite !== undefined) send({ kind: 'metrics', update: cache })
      if (finish) send({ kind: 'usage', usage })
      else decisionUsage = usage
    })
    const finishTurn = session.agent.finishTurn
    const decide = ({ message, toolResults }: Turn) => {
      awaitingObservation = false
      if (message.stopReason === 'length') reply = { failure: 'length' }
      else if (message.stopReason === 'error') reply = { failure: 'provider' }
      else if (finish) {
        if (blocked) reply = { failure: 'submission' }
        else if (done) reply = { result: {} }
        else if (toolResults.length) {
          // Pi's own validation exceptions can include raw arguments. Return
          // only a correction hint to the model when the schema is invalid.
          for (const item of toolResults) {
            if (!item.isError) continue
            const hint = rejectionHint(tools.find((t) => t.name === item.toolName), item.content[0]?.text ?? '')
            item.content = [{ type: 'text', text: hint }]
            send({ kind: 'metrics', update: { corrections: 1 } })
            send({ kind: 'rejected', hint })
          }
          // An identical invalid batch, with no successful operation in between,
          // cannot have new effects. Never count differing attempts as repeats.
          if (toolResults.every((item) => item.isError)) {
            const calls = message.content?.filter((c) => c.type === 'toolCall')
              .map((c) => [c.name, c.arguments])
            if (calls?.length) {
              const key = createHash('sha256').update(JSON.stringify(calls)).digest('hex')
              if (rejected.has(key)) {
                reply = { failure: 'repeated' }
                return { action: 'end' }
              }
              rejected.add(key)
            }
          } else {
            rejected.clear()
          }
          reminded = false
          return undefined
        } else if (!reminded && message.stopReason === 'stop') {
          reminded = true
          session.agent.steer({
            role: 'user',
            timestamp: Date.now(),
            content: '请调用工具继续处理。如果已完成，请调用 ' + finish + ' 提交结果。',
          })
          return { action: 'continue' }
        } else reply = { failure: 'unfinished' }
      } else if (
        message.stopReason === 'toolUse' &&
        toolResults.length === 1 &&
        toolResults[0].toolName === tools[0].name
      ) {
        if (toolResults[0].isError)
          reply = { failure: 'schema', hint: rejectionHint(tools[0], toolResults[0].content[0]?.text ?? '') }
        else if (result) reply = { result }
      }
      if (!finish) reply.usage = decisionUsage
      return { action: 'end' }
    }
    session.agent.finishTurn = async (turn: Turn, signal: AbortSignal) => {
      const decision = decide(turn)
      const native = await finishTurn?.(turn, signal)
      if (decision?.action === 'end' || native?.action === 'end') return { action: 'end' }
      return native ?? decision
    }
    await session.prompt(prompt, { expandPromptTemplates: false })
    return reply
  } finally {
    notify = undefined
    session.clearQueue()
    session.dispose()
  }
}

// No assistant text, reasoning traces, or provider diagnostics cross this boundary.
process.once('disconnect', () => process.exit())
process.once('message', async (request: PlannerRequest) => {
  process.on('message', receive)
  const reply = await run(request).catch(() => ({ failure: 'startup' }))
  process.send!(reply, () => process.exit())
})
