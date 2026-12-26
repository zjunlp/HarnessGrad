import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { basename } from 'node:path'
import { Readable } from 'node:stream'
import { finished } from 'node:stream/promises'
import Fastify, { type FastifyReply } from 'fastify'
import { usageNotes, type DeliveryEvaluation } from './delivery-field.ts'
import { harnessName } from './harness.ts'
import { conversations, WorkbenchPolicyError, type Deployment } from './workbench-conversations.ts'
import { zip32Files } from './workbench-archive.ts'
import type { Send } from './workbench-operations.ts'
import { removeFile, WorkbenchFileError } from './workbench-files.ts'
import { uploadFile, checkedDownload } from './workbench-transfer.ts'
import { RequestError } from './workflow.ts'

const assets = [
  ['', 'index.html', 'text/html'],
  ['app.js', 'app.js', 'text/javascript'],
  ['style.css', 'style.css', 'text/css'],
]

const messageBytes = 256 * 1024
// The compact JSON for every possible ZIP32 member fits this route, even
// when the underlying paths would exceed a URL or the chat message limit.
const selectionBytes = Buffer.byteLength(JSON.stringify({ turn: '0'.repeat(36), files: [] })) + zip32Files * 67

// A browser can cancel after receiving the headers. The Fastify reply
// thenable may never settle in that case. Observe the response stream so
// every exit releases the caller's read transaction and transfer lock.
async function streamDownload(reply: FastifyReply, type: string, file: { size: number; chunks(): Iterable<Uint8Array> }) {
  const stream = Readable.from(file.chunks(), { objectMode: false })
  try {
    reply.header('Content-Length', file.size).type(type).send(stream)
    await finished(reply.raw, { cleanup: true })
  } catch (error) {
    if (!reply.raw.destroyed) throw error
  } finally { stream.destroy() }
}

export async function nativeWorkbench(setup: Deployment & { runRef?: string; evaluation?: DeliveryEvaluation }, base: string, signal: AbortSignal, ready: (url: string) => void) {
  const { harness, harnessVersion, model, sha256, skills } = setup
  const app = Fastify({ logger: false, forceCloseConnections: true, bodyLimit: messageBytes })
  // The historical assessment belongs to the user interface only.
  const { evaluation, ...deployment } = setup
  const notes = evaluation && usageNotes(evaluation)
  const chat = conversations(deployment, signal)
  const api = base + 'api/'
  const selections = new Map<string, ReturnType<typeof chat.versions.selection>>()
  let origin: string
  try {
    app.addHook('onRequest', async (req, reply) => {
      reply.headers({
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
        'X-Content-Type-Options': 'nosniff',
        'Cross-Origin-Resource-Policy': 'same-origin',
        'Content-Security-Policy': "default-src 'none'; connect-src 'self'; script-src 'self'; style-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      })
      if (!origin || signal.aborted || 'http://' + req.headers.host !== origin ||
          ((req.method === 'POST' || req.headers.origin) && req.headers.origin !== origin))
        return reply.code(403).send({ message: '请从交付页重新打开工作台。' })
    })
    app.setNotFoundHandler((_req, reply) => reply.code(404).send({ message: '工作台地址无效。' }))
    app.setErrorHandler((error, req, reply) => {
      // Never echo a capability, host path, CLI stderr or provider error.
      if (req.routeOptions.url === api + 'turn-archive' || req.routeOptions.url === api + 'selected-archive') {
        // A failed direct download opens in a separate browser tab.
        const reason = error instanceof RequestError || error instanceof WorkbenchFileError ? error : undefined
        const message = reason?.statusCode === 404 ? '无法核实要下载的文件。可返回工作台重新选择或逐个下载可用版本。'
          : reason?.message ?? '请检查本机服务和磁盘空间。'
        return reply.code(reason?.statusCode ?? 500).type('text/plain; charset=utf-8').send('未打包。' + message)
      }
      if (error instanceof WorkbenchPolicyError)
        return reply.code(403).send({ message: error.message })
      if (error instanceof RequestError || error instanceof WorkbenchFileError)
        return reply.code(error.statusCode).send({ message: error.message })
      if (error && typeof error === 'object' && 'code' in error && error.code === 'FST_ERR_CTP_BODY_TOO_LARGE') {
        if (req.routeOptions.url === api + 'select-files') return reply.code(413).send({ message: '文件选择列表过大，请分批下载。' })
        return reply.code(413).send({ message: '请求超过 ' + messageBytes / 1024 + ' KiB，请缩短消息或将长段资料作为文件上传。' })
      }
      if (error && typeof error === 'object' && 'statusCode' in error && Number(error.statusCode) < 500)
        return reply.code(Number(error.statusCode)).send({ message: '请求格式有误或超过大小限制。' })
      return reply.code(500).send({ message: '无法处理请求，请检查本机服务和磁盘空间。' })
    })
    for (const [route, path, mime] of assets) {
      const content = readFileSync(new URL('../workbench/native/' + path, import.meta.url))
      app.get(base + route, (_req, reply) => reply.type(mime + '; charset=utf-8').send(content))
    }
    app.get<{ Querystring: { thread?: string; page?: string; before?: string; since?: string } }>(api + 'state', async req => ({
      harness, harnessName: harnessName(harness), harnessVersion, sha256, runRef: setup.runRef, model: model.model, wireApi: model.wireApi,
      components: skills.map(skill => skill.name), messageBytes, ...(notes && { notes }),
      ...chat.state(req.query.thread, Number(req.query.page ?? 0), req.query.before, req.query.since),
    }))
    app.post<{ Body: Send }>(api + 'send', async req => {
      if (!req.body) throw new RequestError(400, '请输入消息。')
      return chat.send(req.body)
    })
    app.post<{ Body: { operationId: string } }>(api + 'resolve-send', async req => chat.resolveSend(req.body?.operationId))
    app.post<{ Body: { turnId: string } }>(api + 'interrupt', async req => chat.interrupt(req.body?.turnId))
    function checkRevision(revision: string) {
      if (revision !== chat.current()) throw new RequestError(409, '项目文件有更新，请重新确认。')
    }
    app.get<{ Querystring: { turn?: string; page?: string } }>(api + 'history', async req => {
      chat.idle()
      return { ...chat.versions.list(req.query.turn, Number(req.query.page ?? 0)), revision: chat.versions.revision() }
    })
    app.post<{ Body: { revision: string } }>(api + 'clear-history', async req => {
      chat.idle()
      if (req.body?.revision !== chat.versions.revision()) throw new RequestError(409, '文件记录有更新，请重新确认。')
      chat.versions.clear()
      selections.clear()
      return {}
    })
    app.addContentTypeParser('application/octet-stream', (_req, payload, done) => done(null, payload))
    app.post<{ Querystring: { name: string; replace?: string }; Body: Readable }>(api + 'upload', async req => {
      if (!(req.body instanceof Readable)) throw new RequestError(400, '请选择文件。')
      const { name, replace } = req.query
      if (replace !== undefined) checkRevision(replace)
      const transfer = chat.transfer()
      try {
        const length = req.headers['content-length']
        await uploadFile(transfer.dir, name, req.body.iterator({ destroyOnReturn: false }),
          model.apiKey, transfer.limits, signal, length === undefined ? undefined : Number(length),
          replace === undefined ? undefined : () => chat.versions.backup(transfer.dir, name, signal))
        return chat.changed()
      } finally {
        transfer.end()
      }
    })
    app.post<{ Body: { path: string; revision: string } }>(api + 'delete', async req => {
      const dir = chat.idle()
      checkRevision(req.body?.revision)
      removeFile(dir, req.body.path)
      chat.changed()
      return {}
    })
    async function archive(reply: FastifyReply, turn: string, choices?: ReadonlySet<string>) {
      const transfer = chat.transfer()
      const client = new AbortController()
      const stop = () => client.abort()
      reply.raw.once('close', stop)
      try {
        const zip = await chat.versions.changes(turn, AbortSignal.any([signal, client.signal]), choices)
        try {
          const name = choices ? `selected-${choices.size}-${zip.label}.zip` : 'changes-' + turn.slice(0, 8) + '.zip'
          reply.header('Content-Disposition', 'attachment; filename="' + name + '"')
          await streamDownload(reply, 'application/zip', zip)
        } finally {
          zip.close()
        }
      } finally {
        reply.raw.off('close', stop)
        transfer.end()
      }
    }
    function checkTurn(turn: string) {
      if (typeof turn !== 'string' || !/^[a-f0-9-]{36}$/.test(turn)) throw new RequestError(400, '请选择一条已完成的回复。')
    }
    app.get<{ Querystring: { turn: string } }>(api + 'turn-archive', async (req, reply) => {
      checkTurn(req.query.turn)
      if (Object.keys(req.query).length !== 1) throw new RequestError(400, '请只指定一条回复。')
      await archive(reply, req.query.turn)
    })
    // A same-origin POST hands a one-use ticket to the browser's native
    // download manager. Never keep a database lock or ZIP while waiting.
    app.post<{ Body: { turn: string; files: unknown }; Querystring: Record<string, unknown> }>(api + 'select-files', { bodyLimit: selectionBytes }, async req => {
      chat.idle()
      checkTurn(req.body?.turn)
      if (Object.keys(req.body).length !== 2 || Object.keys(req.query).length)
        throw new RequestError(400, '请只指定一条回复和所选文件。')
      const selection = chat.versions.selection(req.body.turn, req.body.files)
      const ticket = randomUUID()
      selections.set(ticket, selection)
      setTimeout(() => selections.delete(ticket), 30_000).unref()
      return { ticket }
    })
    app.get<{ Querystring: { ticket: string } }>(api + 'selected-archive', { exposeHeadRoute: false }, async (req, reply) => {
      const { ticket } = req.query
      const selection = selections.get(ticket)
      if (!selection || Object.keys(req.query).length !== 1) throw new RequestError(410, '下载链接无效或已过期，请返回工作台重新下载。')
      selections.delete(ticket)
      await archive(reply, selection.turn, selection.choices)
    })
    type Download = { path: string; event?: string; side?: string; revision?: string }
    app.get<{ Querystring: Download }>(api + 'download', async (req, reply) => {
      const transfer = chat.transfer()
      try {
        const { path, event, side, revision } = req.query
        if (revision !== undefined) checkRevision(revision)
        const file = event === undefined && side === undefined
          ? await checkedDownload(transfer.dir, path, model.apiKey, signal)
          : await chat.versions.download(event, path, side, signal)
        try {
          const name = encodeURIComponent(basename(req.query.path)).replace(/['()*]/g,
            ch => '%' + ch.charCodeAt(0).toString(16).toUpperCase())
          reply.header('Content-Disposition', "attachment; filename*=UTF-8''" + name)
          await streamDownload(reply, 'application/octet-stream', file)
        } finally {
          file.close()
        }
      } finally {
        transfer.end()
      }
    })
    origin = await app.listen({ host: '127.0.0.1', port: 0 })
    signal.throwIfAborted()
    ready(origin + base)
    await once(signal, 'abort')
  } finally {
    await Promise.all([app.close(), chat.close()])
  }
}
