import http, { type IncomingMessage } from 'node:http'
import https from 'node:https'
import { isIP } from 'node:net'
import tls from 'node:tls'

// Only the operator supplies this origin. Reject userinfo (including an empty
// username) and paths before URL parsing could normalize them out of sight.
export function parseWebProxy(value: string): URL | undefined {
  const raw = typeof value === 'string' ? value.trim() : undefined
  if (raw === '') return
  const message = '请填写不含凭据、路径、查询参数或片段的 HTTP 或 HTTPS 代理地址。'
  if (
    !raw ||
    !/^https?:\/\/(?:\[[a-f\d:.]+\]|[^:/@?#%\\\s\p{Cc}]+)(?::\d+)?\/?$/iu.test(raw) ||
    !URL.canParse(raw)
  )
    throw new Error(message)
  const proxy = new URL(raw)
  if (!proxy.hostname || proxy.port === '0') throw new Error(message)
  return proxy
}

// Ask the proxy to connect to a checked IP. The document hostname belongs
// to the inner TLS session. CONNECT contains no path or search credentials.
export function proxyDocument(
  proxy: URL,
  target: URL,
  address: string,
  signal: AbortSignal,
  headers: Record<string, string>,
): Promise<IncomingMessage> {
  signal.throwIfAborted()
  const endpoint = proxy.hostname.replace(/^\[|\]$/g, '')
  const authority = address + ':443'
  const transport = proxy.protocol === 'https:' ? https : http
  return new Promise((resolve, reject) => {
    const fail = () => reject(new Error('无法通过代理下载公开资料。'))
    const request = transport.request({
      method: 'CONNECT',
      hostname: endpoint,
      port: proxy.port || undefined,
      path: authority,
      headers: { Host: authority },
      agent: false,
      signal,
      // Never infer proxy TLS identity from the CONNECT Host header.
      servername: isIP(endpoint) ? '' : endpoint,
      rejectUnauthorized: true,
    })
    request.once('error', fail)
    request.once('response', (response) => {
      response.destroy()
      fail()
    })
    request.once('connect', (response, socket, head) => {
      if (response.statusCode !== 200 || head.length || signal.aborted) {
        socket.destroy()
        fail()
        return
      }
      try {
        // Providing createConnection without an agent keeps the inner request
        // on this tunnel, without another lookup or a pooled connection.
        https
          .get(
            {
              hostname: target.hostname,
              port: 443,
              path: target.pathname + target.search,
              headers: { ...headers, Host: target.hostname },
              signal,
              createConnection: () =>
                tls.connect({
                  socket,
                  host: target.hostname,
                  servername: target.hostname,
                  rejectUnauthorized: true,
                }),
            },
            resolve,
          )
          .once('error', () => {
            socket.destroy()
            fail()
          })
      } catch {
        socket.destroy()
        fail()
      }
    })
    request.end()
  })
}
