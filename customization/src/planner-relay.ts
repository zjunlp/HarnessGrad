import { withThinking } from './thinking.ts'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { json } from 'node:stream/consumers'
import { pipeline } from 'node:stream/promises'
import type { Model } from './config.ts'
import {
  canRequestNative,
  nativeRequest,
  nativeRoute,
  wireApi,
  type ModelBody,
  type WireApi,
} from './native-search.ts'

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

// The SDK receives only a per-session loopback token. Neither the upstream address
// nor the real API key enters the child process, its files, or any Pi messages.
export async function openRelay(
  model: Model,
  endpoint: URL,
  signal: AbortSignal,
  isDone?: () => boolean,
  hostedSearch = true,
) {
  const wire = plannerWire(model)
  if (endpoint.href !== modelEndpoint(model.baseUrl, wire).href)
    throw new Error('定制模型地址与所选请求协议不匹配。')
  const native =
    process.env.HG_CUSTOMIZATION_SEARCH_PROVIDER?.trim().toLowerCase() === 'native' &&
    process.env.HG_CUSTOMIZATION_RESEARCH?.trim().toLowerCase() !== 'off'
      ? nativeRoute(model.baseUrl, model.model, wire)
      : undefined
  // Multi-turn assessment sessions need repeated requests, but their private
  // evidence must never be forwarded to a provider's hosted search tool.
  const hosted = hostedSearch && isDone && native && canRequestNative(native.state) ? native : undefined
  const token = randomUUID()
  const done = new AbortController()
  const active = AbortSignal.any([signal, done.signal])
  let used = false
  let condition = ''
  const server = createServer(async (req, res) => {
    if (
      (used && !isDone) ||
      req.method !== 'POST' ||
      req.url !== '/v1' + suffix(wire) ||
      req.headers.authorization !== 'Bearer ' + token
    )
      return res.writeHead(403).end()
    used = true
    condition = '请求未通过本地转发检查。'
    try {
      const body = (await json(req)) as ModelBody
      if (
        body.model !== model.model ||
        body.stream !== true ||
        !Array.isArray(body.tools) ||
        body.tools.some((t) => t?.type !== 'function') ||
        [
          'previous_response_id',
          'conversation',
          'enable_search',
          'web_search_options',
          'search_options',
        ].some((k) => Object.hasOwn(body, k))
      )
        return res.writeHead(400).end()
      if (wire === 'openai-responses') body.store = false
      if (isDone?.()) return res.writeHead(409).end()
      const payload = withThinking(body, model, wire, 'pi')
      condition = '未收到模型服务的响应头。'
      const response = await fetch(endpoint, {
        method: 'POST',
        signal: active,
        redirect: 'error',
        headers: {
          Authorization: 'Bearer ' + model.apiKey,
          'Content-Type': 'application/json',
          Accept: 'text/event-stream',
        },
        body: JSON.stringify(hosted ? nativeRequest(hosted, payload) : payload),
      })
      if (!response.ok || !response.body) {
        condition = '模型服务返回 HTTP ' + response.status + (response.ok ? '，响应体为空。' : '。')
        await response.body?.cancel()
        return res.writeHead(502).end()
      }
      condition = '模型响应流传输中断。'
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      await pipeline(response.body, res, { signal: active })
      condition = '连接已结束，Pi 未解析出完整结果。'
    } catch {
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
    profile: native && canRequestNative(native.state) ? native.provider : undefined,
    hosted: hosted?.provider,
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
