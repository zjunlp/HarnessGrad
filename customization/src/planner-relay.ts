import { withThinking } from './thinking.ts'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { json } from 'node:stream/consumers'
import { resolvePlannerProfile, type PlannerProfile } from './planner-model.ts'
import { forwardPlannerRequest, type RelayAttempt } from './planner-transport.ts'
import type { Model } from './config.ts'
import {
  canRequestNative,
  nativeRequest,
  nativeRoute,
  wireApi,
  type ModelBody,
  type WireApi,
} from './native-search.ts'

export type { RelayAttempt } from './planner-transport.ts'

export function plannerWire(model: Model) {
  const api = wireApi(model.wireApi ?? process.env.HG_CUSTOMIZATION_PI_WIRE_API)
  if (!api) throw new Error('HG_CUSTOMIZATION_PI_WIRE_API 必须是 openai-completions 或 openai-responses。')
  return api
}

function suffix(wire: WireApi) {
  return wire === 'openai-responses' ? '/responses' : '/chat/completions'
}

export function modelEndpoint(baseUrl: string, wire: WireApi = 'openai-completions'): URL {
  const url = URL.parse(baseUrl)
  if (
    !url ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.protocol !== 'https:' &&
      !(url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)))
  ) {
    throw new Error('定制模型地址需使用 HTTPS 或本地回环地址，不可包含凭据或查询参数。')
  }
  const path = url.pathname.replace(/\/+$/, '')
  const route = suffix(wire)
  if (/\/(chat\/completions|responses)$/.test(path) && !path.endsWith(route))
    throw new Error('定制模型地址与所选请求协议不匹配。')
  url.pathname = path.endsWith(route) ? path : path + route
  return url
}

// Only a host-authorized search can add a hosted tool or a vendor search flag.
// An allowlist here also covers new provider controls that Pi may introduce.
const fields = new Set([
  'model', 'messages', 'input', 'stream', 'stream_options', 'store', 'tools', 'include',
  'max_tokens', 'max_completion_tokens', 'max_output_tokens', 'prompt_cache_options',
  'thinking', 'enable_thinking', 'reasoning', 'reasoning_effort', 'tool_stream',
])

function plannerPayload(body: ModelBody, model: Model, wire: WireApi, profile: PlannerProfile, hosted: boolean) {
  const responses = wire === 'openai-responses'
  const items = responses ? body.input : body.messages
  if (
    body.model !== model.model || body.stream !== true ||
    Object.keys(body).some((key) => !fields.has(key)) ||
    !Array.isArray(items) || (responses ? 'messages' in body : 'input' in body) ||
    !Array.isArray(body.tools) || body.tools.some((tool) => tool?.type !== 'function') ||
    (body.include && (!Array.isArray(body.include) || body.include.some((field) => field !== 'reasoning.encrypted_content'))) ||
    items.some(item => item?.type === 'additional_tools' || item?.type === 'tool_search_output' ||
      (!hosted && (item?.type === 'web_search_call' || item?.server_tool_calls !== undefined)))
  ) return
  if (responses || 'store' in body) body.store = false
  // Pi may impose its own minimum (e.g. 16 for Responses). Never silently
  // raise a smaller limit supplied by the operator at the last hop.
  for (const field of ['max_tokens', 'max_completion_tokens', 'max_output_tokens']) {
    if (!Object.hasOwn(body, field)) continue
    const value = body[field]
    if (profile.source.maxTokens === 'fallback') delete body[field]
    else if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0)
      body[field] = Math.min(value, profile.maxTokens)
    else return
  }
  // Preserve Pi's provider-specific translation for a verified route. A
  // provider-managed default must omit the SDK's explicit off instruction.
  if (profile.source.protocol === 'pi' && model.thinkingLevel && model.thinkingLevel !== 'default')
    return body
  return withThinking(body, model, wire, 'pi')
}

function detail(event: RelayAttempt) {
  switch (event.failure) {
    case 'connect': return '无法与模型服务建立连接。'
    case 'network': return '未收到模型服务的响应头。'
    case 'http':
    case 'redirect': return '模型服务返回 HTTP ' + event.status +
      (event.retryAfterMs === undefined ? '。' : '，建议 ' + Math.ceil(event.retryAfterMs / 1000) + ' 秒后重试。')
    case 'empty': return '模型服务返回空响应。'
    case 'stream': return '模型响应流传输中断。'
    case 'cancelled': return '模型请求已取消。'
    default: return '连接已结束，Pi 未解析出完整结果。'
  }
}

type RelayOptions = { sdk?: string } & (
  | { kind: 'session'; observeRequest?: (payload: ModelBody) => void; delivery?: import('./planner-delivery.ts').ToolDelivery; isDone: () => boolean; hostedSearch?: boolean; onAttempt?: (event: RelayAttempt) => void }
  | { kind: 'decision'; beforeSend?: () => void; onAttempt?: (event: RelayAttempt) => void }
  | { kind: 'probe'; capture: (body: ModelBody) => void }
)

// Keep the SDK's loopback transport separate from the upstream transport.
// Only this relay has the upstream address and model credentials.
const localFetch = globalThis.fetch
export async function openRelay(
  model: Model,
  endpoint: URL,
  signal: AbortSignal,
  options: RelayOptions,
) {
  const wire = plannerWire(model)
  if (endpoint.href !== modelEndpoint(model.baseUrl, wire).href)
    throw new Error('定制模型地址与所选请求协议不匹配。')
  const profile = await resolvePlannerProfile(model, wire, options.sdk)
  const native =
    options.kind === 'session' && options.hostedSearch === true &&
    process.env.HG_CUSTOMIZATION_SEARCH_PROVIDER?.trim().toLowerCase() === 'native' &&
    process.env.HG_CUSTOMIZATION_RESEARCH?.trim().toLowerCase() !== 'off'
      ? nativeRoute(model.baseUrl, model.model, wire)
      : undefined
  const hosted = native && canRequestNative(native.state) ? native : undefined
  const token = randomUUID()
  const done = new AbortController()
  const active = AbortSignal.any([signal, done.signal])
  let used = false
  let condition = ''
  const server = createServer(async (req, res) => {
    if (
      (used && options.kind !== 'session') ||
      req.method !== 'POST' ||
      req.url !== '/v1' + suffix(wire) ||
      req.headers.authorization !== 'Bearer ' + token
    )
      return res.writeHead(403).end()
    used = true
    condition = '请求未通过本地转发检查。'
    try {
      const body = plannerPayload((await json(req)) as ModelBody, model, wire, profile, !!hosted)
      if (!body) return res.writeHead(400).end()
      // Preflight captures the actual Pi request before any upstream I/O. The
      // caller owns its separate DNS-checked connection and public test prompt.
      if (options.kind === 'probe') {
        options.capture(body)
        return res.writeHead(400).end()
      }
      const outbound = hosted ? nativeRequest(hosted, body) : body
      if (options.kind === 'session') options.delivery?.stage(outbound)
      await forwardPlannerRequest(res, {
        endpoint,
        apiKey: model.apiKey,
        payload: JSON.stringify(outbound),
        signal: active,
        isDone: options.kind === 'session' ? options.isDone : undefined,
        // Connection retries can outlive the original permission check.
        beforeSend:
          options.kind === 'session'
            ? () => options.observeRequest?.(outbound)
            : options.kind === 'decision'
              ? options.beforeSend
              : undefined,
        report(event) {
          condition = detail(event)
          options.onAttempt?.(event)
        },
      })
    } catch {
      if (res.destroyed || res.writableEnded) return
      if (!res.headersSent) res.writeHead(502)
      res.end()
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('无法启动本地模型服务。')
  return {
    wire,
    profile,
    hosted: hosted?.provider,
    fetch(input: string | URL | Request, init?: RequestInit) {
      const target = new URL(input instanceof Request ? input.url : input)
      if (target.href !== 'http://127.0.0.1:' + address!.port + '/v1' + suffix(wire))
        throw new Error('Pi 请求地址与本次会话不符。')
      return localFetch(input, { ...init, redirect: 'error' })
    },
    model: {
      model: model.model,
      thinkingLevel: model.thinkingLevel,
      baseUrl: `http://127.0.0.1:${address.port}/v1`,
      apiKey: token,
    },
    // Never include URLs, provider payloads or SDK errors in an activity.
    failureDetail: () => condition,
    close() {
      done.abort()
      server.close()
      server.closeAllConnections()
    },
  }
}
