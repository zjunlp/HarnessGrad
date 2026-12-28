import { withThinking } from './thinking.ts'
import { protectedContent } from './planner-data.ts'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { json } from 'node:stream/consumers'
import { isDeepStrictEqual } from 'node:util'
import { PlannerProtocolError, resolvePlannerProfile, type PlannerProfile } from './planner-model.ts'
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

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

// Pi emits inline functions for Responses and nested functions for Chat.
// Hosted tools are added separately, after this boundary.
const fnFields = new Set(['name', 'description', 'parameters', 'strict'])
function functionTool(tool: unknown, responses: boolean, profile: PlannerProfile) {
  if (!object(tool) || tool.type !== 'function') return false
  const fn = responses ? tool : tool.function
  if (!object(fn) || typeof fn.name !== 'string' || !fn.name ||
      Object.keys(fn).some(key => !(responses && key === 'type') && !fnFields.has(key))) return false
  if (!responses && Object.keys(tool).some(key => key !== 'type' && key !== 'function' &&
      !(key === 'cache_control' && profile.compat.cacheControlFormat === 'anthropic' &&
        isDeepStrictEqual(tool.cache_control, { type: 'ephemeral' })))) return false
  if (fn.name !== 'codemode') return true
  const schema = fn.parameters
  return object(schema) && schema.type === 'object' && object(schema.properties) &&
    object(schema.properties.code) && schema.properties.code.type === 'string'
}

// Additional Chat controls are meaningful only for the selected catalog
// entry. Never treat an arbitrary template or a provider field as an option.
function catalogField(key: string, body: ModelBody, profile: PlannerProfile, level: Model['thinkingLevel']) {
  if (profile.source.protocol !== 'pi') return false
  const enabled = !!level && level !== 'default' && level !== 'off'
  if (key === 'thinking_budget') {
    const budget = body[key]
    return enabled && profile.compat.thinkingTokenBudgetField === key && typeof budget === 'number' &&
      Number.isSafeInteger(budget) && budget > 0 && budget <= profile.maxTokens
  }
  if (key === 'chat_template_args') {
    return isDeepStrictEqual(profile.compat.chatTemplateArgs, { enable_thinking: { $var: 'thinking.enabled' } }) &&
      isDeepStrictEqual(body[key], { enable_thinking: enabled })
  }
  return false
}

function plannerPayload(body: ModelBody, model: Model, wire: WireApi, profile: PlannerProfile, hosted: boolean) {
  const responses = wire === 'openai-responses'
  const items = responses ? body.input : body.messages
  if (!Array.isArray(body.tools) || body.tools.some(tool => !functionTool(tool, responses, profile)))
    throw new PlannerProtocolError('tools')
  if (Object.keys(body).some(key => !fields.has(key) && (responses || !catalogField(key, body, profile, model.thinkingLevel))))
    throw new PlannerProtocolError('options')
  if (
    body.model !== model.model || body.stream !== true ||
    !Array.isArray(items) || (responses ? 'messages' in body : 'input' in body) ||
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
  const level = model.thinkingLevel
  if (profile.source.protocol === 'pi' && level && level !== 'default') {
    // Check what Pi actually encoded. A route without an "off" effort may
    // still send a separate boolean switch. Other routes omit the choice
    // altogether or substitute a different effort for an unavailable one.
    const effort = object(body.reasoning) ? body.reasoning.effort : body.reasoning_effort
    if (level === 'off' || level === 'on') {
      if (effort === undefined && body.thinking === undefined &&
          body.enable_thinking === undefined && body.chat_template_args === undefined)
        throw new PlannerProtocolError('thinking')
    } else if (body.thinking_budget === undefined && effort !== (profile.thinkingLevelMap?.[level] ?? level)) {
      throw new PlannerProtocolError('thinking')
    }
    return body
  }
  // The only admitted template argument is the SDK's explicit thinking flag.
  delete body.chat_template_args
  return withThinking(body, model, wire, 'pi')
}

// Only skip fields matching controls independently constructed by the host.
// Never apply the exemption by value or descend into messages or tools.
function withoutVerifiedControls(request: Record<string, unknown>, controls: Record<string, unknown>) {
  const content = { ...request }
  for (const [key, expected] of Object.entries(controls)) {
    const value = content[key]
    if (isDeepStrictEqual(value, expected)) delete content[key]
    else if (object(value) && object(expected)) content[key] = withoutVerifiedControls(value, expected)
  }
  return content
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
  | { kind: 'session'; observeRequest?: (payload: ModelBody) => void; isDone: () => boolean; hostedSearch?: boolean; onAttempt?: (event: RelayAttempt) => void }
  | { kind: 'decision'; beforeSend?: () => void; onAttempt?: (event: RelayAttempt) => void }
  | { kind: 'probe'; capture: (body: ModelBody) => void }
)

// Keep the SDK's loopback transport separate from the upstream transport.
// Only this relay has the upstream address and model credentials.
const localFetch = globalThis.fetch
const credentialBlock = '模型上下文含疑似凭据，已停止发送。请核对输入后继续。'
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
  const controls = withThinking({}, model, wire, 'pi')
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
  let protocolError: PlannerProtocolError | undefined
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
      // Rejected or restored calls may not have passed through a tool's
      // execute handler. Check the actual history Pi is about to resend.
      const content = withoutVerifiedControls(body, controls)
      const containsCredential = () => protectedContent(content, model.apiKey, true) === 'credential'
      if (containsCredential()) {
        condition = credentialBlock
        return res.writeHead(400).end()
      }
      // Preflight captures the actual Pi request before any upstream I/O. The
      // caller owns its separate DNS-checked connection and public test prompt.
      if (options.kind === 'probe') {
        options.capture(body)
        return res.writeHead(400).end()
      }
      const outbound = hosted ? nativeRequest(hosted, body) : body
      let retry = false
      await forwardPlannerRequest(res, {
        endpoint,
        apiKey: model.apiKey,
        payload: JSON.stringify(outbound),
        signal: active,
        isDone: options.kind === 'session' ? options.isDone : undefined,
        // Connection retries can outlive the original permission check.
        beforeSend() {
          if (retry && containsCredential()) {
            condition = credentialBlock
            throw new Error(condition)
          }
          retry = true
          if (options.kind === 'session') options.observeRequest?.(outbound)
          else options.beforeSend?.()
        },
        report(event) {
          condition = detail(event)
          options.onAttempt?.(event)
        },
      })
    } catch (error) {
      if (res.destroyed || res.writableEnded) return
      if (error instanceof PlannerProtocolError) {
        protocolError = error
        condition = error.message
        return res.writeHead(400).end()
      }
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
    get protocolError() { return protocolError },
    close() {
      done.abort()
      server.close()
      server.closeAllConnections()
    },
  }
}
