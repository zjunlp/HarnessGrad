import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { json } from 'node:stream/consumers'
import { pipeline } from 'node:stream/promises'
import type { Model } from './config.ts'

export function modelEndpoint(baseUrl: string): URL {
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
  url.pathname = url.pathname.replace(/\/+$/, '').replace(/\/chat\/completions$/, '') + '/chat/completions'
  return url
}

// The SDK receives only a per-session loopback token. Neither the upstream address
// nor the real API key enters the child process, its files, or any Pi messages.
export async function openRelay(model: Model, endpoint: URL, signal: AbortSignal, isDone?: () => boolean) {
  const token = randomUUID()
  const done = new AbortController()
  const active = AbortSignal.any([signal, done.signal])
  let used = false
  const server = createServer(async (req, res) => {
    if (
      (used && !isDone) ||
      req.method !== 'POST' ||
      req.url !== '/v1/chat/completions' ||
      req.headers.authorization !== 'Bearer ' + token
    )
      return res.writeHead(403).end()
    used = true
    try {
      const body = (await json(req)) as { model: string; stream: boolean }
      if (body.model !== model.model || body.stream !== true) return res.writeHead(400).end()
      if (isDone?.()) return res.writeHead(409).end()
      const response = await fetch(endpoint, {
        method: 'POST',
        signal: active,
        redirect: 'error',
        headers: {
          Authorization: 'Bearer ' + model.apiKey,
          'Content-Type': 'application/json',
          Accept: 'text/event-stream',
        },
        body: JSON.stringify(body),
      })
      if (!response.ok || !response.body) {
        await response.body?.cancel()
        return res.writeHead(502).end()
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      await pipeline(response.body, res, { signal: active })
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
    model: { model: model.model, baseUrl: `http://127.0.0.1:${address.port}/v1`, apiKey: token },
    close() {
      done.abort()
      server.close()
      server.closeAllConnections()
    },
  }
}
