import { createHash } from 'node:crypto'
import { addAbortListener, once } from 'node:events'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { createServer, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BrowserAction, ServiceCall, ServiceEvidence, TaskService } from '../../contract.ts'
import { publicService, taskOperations } from '../service-contract.ts'
import { ActorUnavailable } from '../trial-failure.ts'
import type { ExecutionSession } from './engine.ts'
import { openTaskBrowser } from './task-browser.ts'

export { publicService, validateTaskService } from '../service-contract.ts'

// Both transports use the same business state and authoritative journal.
// The browser adapter is the only caller of submit() in a browser task.
function business(service: TaskService, session: ExecutionSession, active: () => boolean) {
  const operations = taskOperations(service)
  const ordered = publicService(service).map(({ method, path }) => operations.get(method + ' ' + path)!)
  const calls: ServiceCall[] = []
  let state = service.initial
  function current(op: typeof ordered[number]) {
    return op.variants.get(state) ?? op.variants.get(undefined)
  }
  function apply(op: typeof ordered[number]) {
    if (!active()) throw new Error('任务服务已关闭。')
    const variant = current(op)
    const call: ServiceCall = { method: op.method, path: op.path, status: variant ? 200 : 409 }
    // Commit before changing state or acknowledging even when the actor
    // disconnects before receiving the response.
    session.record('service-call-' + (calls.length + 1), call)
    calls.push(call)
    if (variant?.to !== undefined) state = variant.to
    return { status: call.status, body: variant?.response ?? '' }
  }
  return {
    calls,
    get state() { return state },
    direct(key: string) {
      // OPTIONS is outside the task route language. A read cannot advance
      // state (even a task-defined GET can), satisfy a check or reveal a key.
      if (key === 'OPTIONS /') {
        const available = ordered.filter(op => current(op)).map(({ method, path }) => ({ method, path }))
        return { status: 200, body: JSON.stringify({ available, calls }) }
      }
      const op = operations.get(key)
      return op && apply(op)
    },
    controls() {
      return ordered.flatMap((op, index) => {
        const variant = current(op)
        return variant ? [{ id: index + 1, label: variant.label ?? op.method + ' ' + op.path }] : []
      })
    },
    submit(id: number) {
      const op = ordered[id - 1]
      if (!op || !current(op)) throw new Error('当前页面没有这个按钮。')
      return apply(op)
    },
  }
}

async function connectBrowser(
  page: NonNullable<TaskService['browser']>, app: ReturnType<typeof business>,
  session: ExecutionSession, signal?: AbortSignal,
) {
  const browser = await openTaskBrowser({ ...page, controls: app.controls, submit: app.submit, signal })
  const actions: BrowserAction[] = []
  const evidence = { ...browser.runtime, actions }
  return {
    evidence,
    runtime: browser.runtime,
    close: () => browser.close(),
    async request(key: string) {
      const match = /^POST \/browser\/([1-9]\d*)$/.exec(key)
      if (key !== 'GET /browser' && !match) return { status: 404, body: '' }
      const button = match && app.controls().find(b => b.id === Number(match[1]))
      if (match && !button) return { status: 409, body: '' }
      const before = app.calls.length
      const snapshot = button ? await browser.click(button.id) : await browser.observe()
      signal?.throwIfAborted()
      if (app.calls.length !== before + (button ? 1 : 0))
        throw new Error('网页操作和服务流水不一致。')
      const body = JSON.stringify(snapshot)
      const pageDigest = createHash('sha256').update(body).digest('hex')
      const action: BrowserAction = button
        ? { action: 'click', button: button.id, label: button.label, call: app.calls.length, pageDigest }
        : { action: 'observe', pageDigest }
      session.record('browser-action-' + (actions.length + 1), action)
      actions.push(action)
      return { status: 200, body }
    },
  }
}

// Only the socket crosses the sandbox boundary. There is no listener on a
// network interface and neither the route table nor the journal is mounted.
export async function withTaskService<T>(
  service: TaskService, session: ExecutionSession, signal: AbortSignal | undefined,
  run: (socket: string) => Promise<T>,
): Promise<{ result: T; evidence: ServiceEvidence }> {
  signal?.throwIfAborted()
  let open = false
  let failed = false
  let pending: Promise<void> | undefined
  const active = () => open && !failed && !signal?.aborted
  const app = business(service, session, active)
  let browser: Awaited<ReturnType<typeof connectBrowser>> | undefined
  function failure(res: ServerResponse) {
    failed = true
    if (res.headersSent) res.destroy()
    else res.writeHead(503).end()
  }
  const server = createServer((req, res) => {
    req.resume()
    if (!active()) return void res.writeHead(503).end()
    const key = req.method + ' ' + req.url
    if (browser) {
      // A page has one current revision. Never queue a stale click to run
      // on a later page or accept the underlying business route directly.
      if (pending) return void res.writeHead(409).end()
      pending = browser.request(key).then(({ status, body }) => {
        res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(body)
      }).catch(() => failure(res)).finally(() => { pending = undefined })
      return
    }
    try {
      const result = app.direct(key)
      if (!result) return void res.writeHead(404).end()
      res.writeHead(result.status, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' })
      res.end(result.body)
    } catch {
      failure(res)
    }
  })

  const directory = await mkdtemp(join(await realpath(tmpdir()), 'hg-task-'))
  const socket = join(directory, 'service.sock')
  const cancelled = Promise.withResolvers<never>()
  let listener: Disposable | undefined
  let result: T
  let completed = false
  try {
    if (service.browser) {
      try {
        browser = await connectBrowser(service.browser, app, session, signal)
      } catch {
        signal?.throwIfAborted()
        throw new ActorUnavailable(new Error('无法启动隔离浏览器，请检查 Playwright、Chromium 和系统沙箱。'))
      }
    }
    try {
      server.listen({ path: socket })
      await once(server, 'listening')
    } catch {
      throw new Error('无法启动任务服务，请检查临时目录权限和套接字路径长度。')
    }
    server.on('error', () => { failed = true })
    session.record('service-open', { type: 'open', ...(browser && { browser: browser.runtime }) })
    open = true
    signal?.throwIfAborted()
    if (signal) listener = addAbortListener(signal, () => cancelled.reject(signal.reason))
    const execution = Promise.resolve().then(() => {
      signal?.throwIfAborted()
      return run(socket)
    })
    result = await Promise.race([cancelled.promise, execution])
    completed = true
  } finally {
    listener?.[Symbol.dispose]()
    const started = open
    let cleaned = false
    try {
      // Stop accepting new requests while settling the current page. Never
      // seal an answer before its last accepted form submission finishes.
      const closed = server.listening && once(server, 'close')
      if (closed) {
        server.close()
        server.closeAllConnections()
      }
      try {
        if (!completed) open = false
        await pending
        if (closed) await closed
      } finally {
        open = false
        await browser?.close()
      }
      cleaned = true
    } finally {
      open = false
      await rm(directory, { recursive: true, force: true })
      if (started) session.record('service-close', {
        type: 'close', reason: signal?.aborted ? 'cancelled' : completed && cleaned && !failed ? 'completed' : 'failed',
        ...(browser && app.state !== undefined && { state: app.state }),
      })
    }
  }
  signal?.throwIfAborted()
  if (failed) throw new ActorUnavailable(new Error('任务服务执行或记录失败，无法确认操作证据完整。'))
  return { result, evidence: {
    calls: app.calls, ...(app.state !== undefined && { state: app.state }),
    ...(browser && { browser: browser.evidence }),
  } }
}
