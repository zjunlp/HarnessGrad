import type { PlannerReply, PlannerRequest } from './planner.ts'
import type { ToolResponse, WorkerEvent } from './session-tools.ts'
import { privateContent } from './planner-data.ts'

type Turn = {
  message: {
    stopReason: string
    usage: { input: number; cacheRead: number; cacheWrite: number; output: number }
  }
  toolResults: { isError: boolean; toolName: string; content: { type: string; text: string }[] }[]
}

function send(event: WorkerEvent) {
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
  // Keep Pi's DeepSeek thinking and token settings even when a relay uses a model alias.
  const flash = modelRuntime.getModel('deepseek', 'deepseek-flash')
  const provider = 'customization'
  modelRuntime.registerProvider(provider, {
    api: 'openai-completions',
    baseUrl: config.baseUrl,
    authHeader: true,
    models: [
      {
        ...flash,
        id: config.model,
        name: config.model,
        baseUrl: config.baseUrl,
        input: ['text'],
        compat: {
          ...flash.compat,
          supportsStrictMode: false,
          requiresReasoningContentOnAssistantMessages: true,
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
    thinkingLevel: 'high',
    sessionManager: pi.SessionManager.inMemory(cwd),
    tools: tools.map((t) => t.name),
    customTools,
  })
  try {
    const active = session.getActiveToolNames()
    if (active.length !== tools.length || !tools.every((tool) => active.includes(tool.name)))
      return { failure: 'startup' }
    session.agent.toolExecution = 'sequential'
    // The SDK adds process information such as <cwd> to custom system prompts.
    // Replace only the role. Pi preserves prior assistant reasoning_content and
    // matching tool results for the same DeepSeek session.
    session.agent.onPayload = (payload: { messages: { role: string; content: unknown }[] }) => {
      const [system, user] = payload.messages
      if (system.role !== 'system' || user.role !== 'user' || (!finish && payload.messages.length !== 2)) {
        throw new Error('会话上下文异常。')
      }
      return {
        ...payload,
        messages: [{ role: 'system', content: instructions }, ...payload.messages.slice(1)],
      }
    }
    const stream = session.agent.streamFunction
    session.agent.streamFunction = (model: object, context: object, options: object) =>
      stream(model, context, {
        ...options,
        fetch: (input: string | URL | Request, init?: RequestInit) =>
          fetch(input, { ...init, redirect: 'error' }),
      })
    let reply: PlannerReply = { failure: 'submission' }
    let reminded = false
    if (finish) {
      // Usage is known before a tool runs, including a tool that closes the run.
      session.agent.subscribe((event: { type: string; message: Turn['message'] & { role: string } }) => {
        if (event.type !== 'message_end' || event.message.role !== 'assistant') return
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
            if (item.isError)
              item.content = [{ type: 'text', text: '工具名或调用参数无效，请检查工具定义。' }]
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
