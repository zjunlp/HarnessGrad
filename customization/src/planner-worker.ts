import { createHash } from 'node:crypto'
import { rejectionHint } from './tool-rejection.ts'
import { piThinking } from './thinking.ts'
import type { PlannerReply, PlannerRequest } from './planner.ts'
import type { ToolResponse, WorkerEvent } from './session-tools.ts'
import { nativeTranscript, type NativeSearchEvent } from './native-events.ts'
import { privateContent } from './planner-data.ts'
import { compactToolResults } from './planner-history.ts'

type Turn = {
  message: {
    content?: { type: string; name?: string; arguments?: unknown }[]
    stopReason: string
    usage: { input: number; cacheRead: number; cacheWrite: number; output: number }
  }
  toolResults: { isError: boolean; toolName: string; content: { type: string; text: string }[] }[]
}

function send(event: WorkerEvent | { kind: 'native'; event: NativeSearchEvent }) {
  process.send!(event)
}

function callHost(name: string, args: Record<string, unknown>): Promise<ToolResponse> {
  return new Promise((resolve) => {
    process.once('message', resolve)
    send({ kind: 'tool', name, args })
  })
}

function usageFor(message: Turn['message']) {
  // Pi splits cache hits and writes out of the prompt count. Completion
  // tokens already include reasoning. Never expose a transcript or cost.
  const { input, cacheRead, cacheWrite, output } = message.usage
  const promptTokens = input + cacheRead + cacheWrite
  if ([promptTokens, output].every((n) => Number.isSafeInteger(n) && n >= 0) && (promptTokens || output)) {
    return { input: promptTokens, output }
  }
}

async function run(request: PlannerRequest): Promise<PlannerReply> {
  const { sdk, instructions, prompt, tools, finish, model: config } = request
  const pi = await import(sdk)
  const cwd = process.cwd()
  const settingsManager = pi.SettingsManager.inMemory({
    cacheWarming: 'off',
    compaction: { enabled: false },
    retry: { enabled: false, provider: { maxRetries: 0 } },
  })
  const resourceLoader = new pi.DefaultResourceLoader({
    cwd,
    agentDir: cwd,
    settingsManager,
    systemPrompt: instructions,
    noExtensions: true,
    noContextFiles: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
  })
  await resourceLoader.reload()

  const modelRuntime = await pi.ModelRuntime.create({ modelsPath: null, refreshOnCreate: false })
  // Reuse the transport defaults, not DeepSeek's aliases for reasoning levels.
  const flash = modelRuntime.getModel('deepseek', 'deepseek-flash')
  const provider = 'customization'
  const { wire, profile, hosted } = request
  const responses = wire === 'openai-responses'
  const transcript = hosted && nativeTranscript(hosted)
  const chatFormats: Partial<Record<NonNullable<PlannerRequest['profile']>, string>> = {
    qwen: 'qwen',
    glm: 'zai',
    ling: 'deepseek',
  }
  const compat = responses
    ? { promptCacheKeyMode: 'disabled', supportsMaxOutputTokens: false }
    : !profile || profile === 'deepseek'
      ? { ...flash.compat, requiresReasoningContentOnAssistantMessages: true }
      : {
          supportsStore: false,
          supportsReasoningEffort: false,
          thinkingFormat: chatFormats[profile] ?? 'openai',
        }
  modelRuntime.registerProvider(provider, {
    api: wire,
    baseUrl: config.baseUrl,
    authHeader: true,
    models: [
      {
        ...flash,
        thinkingLevelMap: undefined,
        api: wire,
        id: config.model,
        name: config.model,
        baseUrl: config.baseUrl,
        input: ['text'],
        compat: {
          ...compat,
          supportsDeveloperRole: false,
          // Send strict: false explicitly for GPT Responses. Otherwise a relay can
          // make every property required, even mutually exclusive tool inputs.
          supportsStrictMode: responses && /^gpt-/i.test(config.model),
        },
      },
    ],
  })
  await modelRuntime.setRuntimeApiKey(provider, config.apiKey)
  const model = modelRuntime.getModel(provider, config.model)
  if (!model) return { failure: 'startup' }

  let result: Record<string, unknown> | undefined
  let done = false
  let blocked = false
  let awaitingObservation = false
  const customTools = tools.map((tool) => ({
    ...tool,
    label: tool.name,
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
          if (tool.name === finish && awaitingObservation) {
            return {
              content: [{ type: 'text', text: '请先读取本轮工具结果，再单独调用收尾工具。' }],
              details: {},
            }
          }
          awaitingObservation = true
          const response = await callHost(tool.name, args)
          done = response.done
          text = response.output
        } else result = args
      }
      return { content: [{ type: 'text', text }], details: {}, terminate: done }
    },
  }))
  const { session } = await pi.createAgentSession({
    cwd,
    agentDir: cwd,
    settingsManager,
    resourceLoader,
    modelRuntime,
    model,
    thinkingLevel: piThinking(config.thinkingLevel),
    sessionManager: pi.SessionManager.inMemory(cwd),
    tools: tools.map((t) => t.name),
    customTools,
  })
  try {
    const active = session.getActiveToolNames()
    if (active.length !== tools.length || !tools.every((tool) => active.includes(tool.name)))
      return { failure: 'startup' }
    session.agent.toolExecution = 'sequential'
    // Replace the SDK-generated role, which can contain the worker's cwd.
    // Preserve Pi's native function calls, tool results, and reasoning replay.
    session.agent.onPayload = (payload: Record<string, unknown>) => {
      const key = responses ? 'input' : 'messages'
      const items = payload[key] as Record<string, unknown>[]
      const [system, user] = items
      if (
        !['system', 'developer'].includes(String(system?.role)) ||
        user?.role !== 'user' ||
        (!finish && items.length !== 2)
      )
        throw new Error('会话上下文异常。')
      const sanitized = [{ role: system.role, content: instructions }, ...items.slice(1)]
      // Pi's DeepSeek-specific output budget does not apply to other vendors.
      if (profile && profile !== 'deepseek') {
        delete payload.max_tokens
        delete payload.max_completion_tokens
      }
      const history = finish ? compactToolResults(sanitized) : sanitized
      return { ...payload, [key]: transcript ? transcript.restore(history) : history }
    }
    const stream = session.agent.streamFunction
    let awaitingReply = false
    session.agent.streamFunction = (model: object, context: object, options: object) =>
      stream(model, context, {
        ...options,
        ...(transcript && { onProviderStreamEvent: transcript.feed }),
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
    if (finish) {
      // Usage is known before a tool runs, including a tool that closes the run.
      session.agent.subscribe((event: { type: string; message: Turn['message'] & { role: string } }) => {
        if (event.type !== 'message_end' || event.message.role !== 'assistant') return
        if (awaitingReply) {
          awaitingReply = false
          const complete = ['stop', 'toolUse'].includes(event.message.stopReason)
          send({ kind: 'model', phase: complete ? 'completed' : 'failed' })
        }
        const search = transcript?.finish()
        if (search) send({ kind: 'native', event: search })
        const usage = usageFor(event.message)
        if (usage) send({ kind: 'usage', usage })
      })
    }
    session.agent.finishTurn = ({ message, toolResults }: Turn) => {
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
        if (toolResults[0].isError) reply = { failure: 'schema' }
        else if (result) reply = { result }
      }
      if (!finish) reply.usage = usageFor(message)
      return { action: 'end' }
    }
    await session.prompt(prompt, { expandPromptTemplates: false })
    return reply
  } finally {
    session.dispose()
  }
}

// No assistant text, reasoning traces, or provider diagnostics cross this boundary.
process.once('disconnect', () => process.exit())
process.once('message', async (request: PlannerRequest) => {
  const reply = await run(request).catch(() => ({ failure: 'startup' }))
  process.send!(reply, () => process.exit())
})
