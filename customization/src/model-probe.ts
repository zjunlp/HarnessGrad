import { withThinking, thinkingLevels } from './thinking.ts'
import { randomUUID } from 'node:crypto'
import http, { type IncomingMessage } from 'node:http'
import https from 'node:https'
import type { LookupFunction } from 'node:net'
import { createInterface } from 'node:readline'
import { Readable } from 'node:stream'
import { modelAddressKind } from './model-address.ts'
import { responsesUrl } from './actor.ts'
import { answerAdapters } from './answer-adapters.ts'
import { launcherFor } from './answer-runtimes.ts'
import type { Model, Runtime } from './config.ts'
import type { HarnessProbe } from './settings-contract.ts'
import { nativeTranscript } from './native-events.ts'
import { canRequestNative, nativeRequest, nativeRoute, type ModelBody } from './native-search.ts'
import { chatEndpoint } from './chat-endpoint.ts'
import { actorWire, isHarness, supportsActorWire, type Harness } from './harness.ts'
import { modelEndpoint, plannerWire } from './planner-relay.ts'
import { PlannerProtocolError, probeFunction } from './planner-model.ts'
import { publicAddress } from './research-client.ts'

type Target = 'planner' | 'grader' | Harness | 'native'
class ProbeError extends Error {}
// Distinguish failures after initiating a request from local validation errors.
export class ModelProbeFailure extends Error {}
const invalid = '模型未返回完整的流式回复，请检查请求协议。'
const noSearch = '模型已响应，但未收到可确认的检索记录。'
const searchPrompt =
  'Use web search once to find the official World Meteorological Organization website. ' +
  'Do not call the local test function. Reply with the link only.'

const toolPrompt = 'Call ' + probeFunction + ' once, using an empty JSON object for arguments. Do not reply in text.'

function endpoint(model: Model, target: Target) {
  const { baseUrl, apiKey } = model
  if (!model.model?.trim() || /\p{Cc}/u.test(model.model) || !apiKey?.trim() || /\p{Cc}/u.test(apiKey))
    throw new ProbeError('请检查模型名称和密钥。')
  if (isHarness(target) && model.wireApi !== undefined && !supportsActorWire(target, model.wireApi))
    throw new ProbeError('请选择当前底座支持的答题协议。')
  const wire = isHarness(target) ? actorWire(target, model.wireApi) : plannerWire(model)
  if (!thinkingLevels(model.model, wire).includes(model.thinkingLevel ?? 'default'))
    throw new ProbeError('请选择当前模型和请求协议支持的思考强度。')
  const responses = wire === 'openai-responses'
  const url = isHarness(target)
    ? responses ? responsesUrl(baseUrl) : chatEndpoint(baseUrl)
    : modelEndpoint(baseUrl, wire)
  const route = target === 'native' ? nativeRoute(baseUrl, model.model, wire) : undefined
  if (route && !canRequestNative(route.state))
    throw new ProbeError(route.reason ?? '尚未适配该模型的原生搜索。')
  const local = checkModelAddress(baseUrl, url)
  return { url, local, route, responses, wire }
}

async function prepare(model: Model, target: Target, signal: AbortSignal) {
  const { url, local, route, responses, wire } = endpoint(model, target)
  const prompt = route ? searchPrompt : toolPrompt
  let payload: ModelBody
  if (!isHarness(target) && process.env.HG_CUSTOMIZATION_PI_BIN !== undefined) {
    // Capture the installed planner's final request before any network I/O.
    // A construction failure must not trigger a second, simplified request.
    const { buildPlannerProbe } = await import('./planner.ts')
    try {
      payload = await buildPlannerProbe(model, prompt, signal)
    } catch (error) {
      if (error instanceof PlannerProtocolError) throw new ProbeError(error.message)
      throw new ProbeError('模型请求构造失败，请检查 Pi 安装、协议和模型参数。')
    }
  } else {
    // A single model-service probe with no executable tools or follow-up calls.
    const fn = {
      name: probeFunction,
      description: 'A local test function.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      ...(responses && /^gpt-/i.test(model.model) && { strict: false }),
    }
    const body: ModelBody = {
      model: model.model,
      stream: true,
      ...(responses ? { store: false, input: prompt } : { messages: [{ role: 'user', content: prompt }] }),
      tools: [responses ? { type: 'function', ...fn } : { type: 'function', function: fn }],
    }
    payload = withThinking(body, model, wire, 'probe')
  }
  return {
    url,
    local,
    usesPi: !isHarness(target) && process.env.HG_CUSTOMIZATION_PI_BIN !== undefined,
    responses,
    provider: route?.provider,
    body: JSON.stringify(route ? nativeRequest(route, payload, { probe: true }) : payload),
  }
}

const loopback: LookupFunction = (_host, _options, done) => done(null, '127.0.0.1', 4)

export function checkModelAddress(baseUrl: string, url: URL) {
  const kind = modelAddressKind(baseUrl, url)
  if (!kind) throw new ProbeError('请使用公网 HTTPS 地址或明确指定本机回环地址。')
  return kind === 'local'
}

type Probe = Awaited<ReturnType<typeof prepare>>
function post({ url, local, body }: Pick<Probe, 'url' | 'local' | 'body'>, model: Model, signal: AbortSignal) {
  const client = url.protocol === 'https:' ? https : http
  return new Promise<IncomingMessage>((resolve, reject) => {
    // Validate DNS on the one socket that will carry the credential. No
    // redirected request, alternate protocol or shared connection is used.
    client
      .request(
        url,
        {
          method: 'POST',
          agent: false,
          signal,
          rejectUnauthorized: true,
          ...(url.hostname === '[::1]' ? {} : { family: 4, lookup: local ? loopback : publicAddress }),
          headers: {
            Authorization: 'Bearer ' + model.apiKey,
            Accept: 'text/event-stream',
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(body),
          },
        },
        resolve,
      )
      .on('error', reject)
      .end(body)
  })
}

// Run the same bare adapter as an experiment. Only the transport differs:
// draft addresses retain the settings probe's per-connection DNS checks.
export async function probeHarness(
  runtime: Runtime, { harness, harnessVersion }: HarnessProbe,
  model: Model, signal: AbortSignal, beforeSend: () => void,
) {
  const harnessBin = runtime.binaries?.[harness].get(harnessVersion)
  if (!harnessBin) throw new ProbeError('请先选择已安装的底座和版本。')
  const marker = randomUUID()
  let problem = '请检查模型地址和请求协议。'
  try {
    signal.throwIfAborted()
    const { url, local } = endpoint(model, harness)
    problem = '底座试答未完成，请检查底座安装、隔离环境和答题模型设置。'
    const answer = await answerAdapters[harness].answer({
      harnessBin, harnessVersion, launcher: launcherFor(runtime, harness, harnessVersion),
      model, signal, beforeSend, onActivity() {},
      prompt: '请用工具读取 probe.txt，直接回复文件内容。',
      files: { inputs: { 'probe.txt': marker }, outputs: [], reply: 'required' },
      async postModel(destination, body, model, signal) {
        if (destination.href !== url.href) throw new Error()
        const response = await post({ url, local, body }, model, signal).catch(error => {
          problem = '无法连接模型服务，请检查地址和网络。'
          throw error
        })
        if (response.statusCode !== 200) {
          response.destroy()
          problem = httpFailure(response.statusCode ?? 0)
          throw new Error()
        }
        return new Response(Readable.toWeb(response) as ReadableStream)
      },
    })
    signal.throwIfAborted()
    if (!answer.output.trim()) throw new ProbeError('所选底座未返回试答正文。')
    if (!answer.output.includes(marker)) throw new ProbeError('所选底座已返回答复，但未能确认读取测试文件。')
    return '所选底座已完成试答，答复包含测试文件中的随机值。'
  } catch (error) {
    if (signal.aborted) throw new ProbeError('底座试答已取消或超时。')
    throw error instanceof ProbeError ? error : new ProbeError(problem)
  }
}

function httpFailure(status: number) {
  if (status === 401 || status === 403) return '模型认证失败，请检查密钥和权限。'
  if (status === 404) return '未找到模型或接口，请检查模型名称和地址。'
  if (status === 429) return '模型服务限流或额度不足，请稍后重试。'
  if (status >= 300 && status < 400) return '模型接口返回重定向，请直接填写最终地址。'
  if ([400, 405, 415, 422, 501].includes(status)) return '模型接口拒绝该请求，请检查协议和模型配置。'
  return '模型服务暂时不可用，请稍后重试。'
}

type Item = Record<string, unknown>
function object(value: unknown): Item {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Item) : {}
}
function validCall(id: unknown, name: unknown, args: unknown) {
  return typeof id === 'string' && !!id.trim() && name === probeFunction &&
    typeof args === 'string' && /^\s*\{\s*\}\s*$/.test(args)
}

async function* events(response: IncomingMessage) {
  const lines = createInterface({ input: response, crlfDelay: Infinity, terminal: false })
  let event = ''
  let data: string[] = []
  for await (const line of lines) {
    if (line.startsWith('event:')) event = line.slice(6).trim()
    else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''))
    else if (!line) {
      if (data.length) {
        const raw = data.join('\n').trim()
        if (raw === '[DONE]') return
        const frame = JSON.parse(raw)
        if (!frame || typeof frame !== 'object' || Array.isArray(frame)) throw new ProbeError(invalid)
        if (!frame.type && event) frame.type = event
        yield frame as Item
      }
      event = ''
      data = []
    }
  }
  if (data.length) throw new ProbeError(invalid)
}

async function inspect(response: IncomingMessage, { responses, provider }: Probe) {
  if (response.statusCode !== 200) throw new ProbeError(httpFailure(response.statusCode ?? 0))
  if (response.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'text/event-stream')
    throw new ProbeError(invalid)
  const search = provider && nativeTranscript(provider, { probe: true })
  let completed = false
  let called = false
  let id: unknown
  let name = ''
  let args = ''
  for await (const frame of events(response)) {
    if (
      frame.error ||
      frame.type === 'error' ||
      frame.type === 'response.failed' ||
      frame.type === 'response.incomplete'
    )
      throw new ProbeError(invalid)
    if (responses) {
      if (frame.type === 'response.completed') {
        const result = object(frame.response)
        if (
          result.error ||
          (result.status !== undefined && result.status !== 'completed') ||
          !Array.isArray(result.output)
        )
          throw new ProbeError(invalid)
        const calls = result.output.map(object).filter(item => item.type === 'function_call')
        const call = calls[0]
        called = calls.length === 1 && (call.status === undefined || call.status === 'completed') &&
          validCall(call.call_id, call.name, call.arguments)
        completed = true
      }
    } else if (Array.isArray(frame.choices) && frame.choices.length) {
      const choice = object(frame.choices[0])
      const calls = object(choice.delta).tool_calls
      if (!search && calls !== undefined) {
        if (!Array.isArray(calls)) throw new ProbeError(invalid)
        for (const part of calls.map(object)) {
          if (part.index !== 0 || (part.type !== undefined && part.type !== 'function') ||
              (part.id !== undefined && id !== undefined && id !== part.id)) throw new ProbeError(invalid)
          id ??= part.id
          const fn = object(part.function)
          if (typeof fn.name === 'string') name += fn.name
          if (typeof fn.arguments === 'string') args += fn.arguments
        }
      }
      if (choice.finish_reason != null) {
        if (!search && choice.finish_reason === 'tool_calls') called = validCall(id, name, args)
        else if (choice.finish_reason !== 'stop') throw new ProbeError(invalid)
        completed = true
      }
    }
    search?.feed(frame)
  }
  if (!completed) throw new ProbeError(invalid)
  if (search) {
    const evidence = search.finish()
    if (evidence?.status === 'failed') throw new ProbeError('模型服务报告原生搜索失败。')
    // GPT Responses exposes completed web_search_call events. A citation alone
    // is insufficient. Some other providers only report sources or usage.
    const reported = provider !== 'openai' && (evidence?.sourceCount || evidence?.requests)
    if (evidence?.status !== 'completed' && !reported) throw new ProbeError(noSearch)
    return '已确认原生搜索完成。'
  }
  if (!called) throw new ProbeError('模型已响应，但未返回完整的测试工具调用（' + probeFunction + '）。未执行工具。')
  return (responses ? 'Responses' : 'Chat Completions') + ' 已返回完整的流式工具调用（' + probeFunction + '）。'
}

export async function probeModel(model: Model, target: Target, signal: AbortSignal): Promise<string> {
  let response: IncomingMessage | undefined
  let attempted = false
  let failure = '请检查模型地址和请求协议。'
  try {
    signal.throwIfAborted()
    const request = await prepare(model, target, signal)
    signal.throwIfAborted()
    failure = '无法连接模型服务，请检查地址和网络。'
    attempted = true
    response = await post(request, model, signal)
    failure = invalid
    const result = await inspect(response, request)
    signal.throwIfAborted()
    if (target === 'native') return result
    if (target === 'grader')
      return result + '未执行工具。未验证实际评分结果。'
    if (request.usesPi)
      return result + '未执行工具。脚本、搜索和结果回传未验证。'
    return result + '未执行工具。' + (target === 'planner' ? '未配置 Pi，仅核验模型接口。' : '')
  } catch (error) {
    // Never expose the server body, endpoint, abort reason, API key or a raw
    // transport exception to the settings UI.
    const Failure = attempted ? ModelProbeFailure : Error
    if (signal.aborted) throw new Failure('模型测试已取消或超时。')
    throw new Failure(error instanceof ProbeError ? error.message : failure)
  } finally {
    response?.destroy()
  }
}
