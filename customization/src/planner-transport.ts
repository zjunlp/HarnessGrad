import type { ServerResponse } from 'node:http'
import { pipeline } from 'node:stream/promises'
import { setTimeout as delay } from 'node:timers/promises'

export type RelayAttempt = {
  attempt: number
  elapsedMs: number
  requestBytes: number
  status?: number
  failure?: 'connect' | 'network' | 'http' | 'redirect' | 'empty' | 'stream' | 'cancelled'
  retryAfterMs?: number
  willRetry: boolean
  receivedStream: boolean
}

function retryAfter(value: string | null) {
  if (!value) return
  const ms = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now()
  if (Number.isSafeInteger(ms) && ms >= 0) return ms
}

// A request rejected before establishing a connection cannot have run on the
// provider. A missing response, including a socket reset, proves no such thing.
const transient = new Set(['EAI_AGAIN', 'ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH', 'UND_ERR_CONNECT_TIMEOUT'])

function beforeConnect(error: unknown) {
  const cause = error instanceof Error && error.cause
  return !!cause && typeof cause === 'object' && 'code' in cause &&
    typeof cause.code === 'string' && transient.has(cause.code)
}

type Request = {
  endpoint: URL
  apiKey: string
  payload: string
  signal: AbortSignal
  isDone?: () => boolean
  beforeSend?: () => void
  report: (event: RelayAttempt) => void
}

// Only this layer may retry. Pi's provider and agent retries stay disabled.
// Do not relay upstream headers, error bodies, exception strings or redirects.
export async function forwardPlannerRequest(res: ServerResponse, request: Request) {
  const { endpoint, apiKey, payload, signal, isDone, report } = request
  const requestBytes = Buffer.byteLength(payload)
  for (let attempt = 1; ; attempt++) {
    signal.throwIfAborted()
    if (res.destroyed) return
    if (isDone?.()) return res.writeHead(409).end()
    request.beforeSend?.()
    const start = performance.now()
    const event: RelayAttempt = { attempt, elapsedMs: 0, requestBytes, willRetry: false, receivedStream: false }
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        signal,
        redirect: 'manual',
        headers: {
          Authorization: 'Bearer ' + apiKey,
          'Content-Type': 'application/json',
          Accept: 'text/event-stream',
        },
        body: payload,
      })
      event.status = response.status
      if (!response.ok || !response.body) {
        const status = response.status
        event.failure = response.ok ? 'empty' : status >= 300 && status < 400 ? 'redirect' : 'http'
        const wait = retryAfter(response.headers.get('retry-after'))
        if (wait !== undefined) event.retryAfterMs = wait
        await response.body?.cancel().catch(() => {})
        return res.writeHead(status >= 400 ? status : 502).end()
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      await pipeline(
        response.body,
        async function* (source) {
          for await (const chunk of source) {
            if (chunk.length) event.receivedStream = true
            yield chunk
          }
        },
        res,
        { signal },
      )
      if (!event.receivedStream) event.failure = 'empty'
      return
    } catch (error) {
      if (signal.aborted) event.failure = 'cancelled'
      else if (event.status !== undefined) event.failure = 'stream'
      else if (beforeConnect(error)) {
        event.failure = 'connect'
        event.willRetry = attempt === 1 && !res.destroyed && !isDone?.()
        if (event.willRetry) event.retryAfterMs = 250
      } else event.failure = 'network'
      if (!event.willRetry) {
        if (!res.headersSent && !res.destroyed) res.writeHead(502).end()
        return
      }
    } finally {
      event.elapsedMs = Math.round(performance.now() - start)
      report(event)
    }
    await delay(event.retryAfterMs, undefined, { signal })
  }
}
