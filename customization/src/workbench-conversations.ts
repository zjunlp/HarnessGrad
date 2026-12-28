import { randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { Skill } from '../contract.ts'
import { answerAdapters } from './answer-adapters.ts'
import type { ChatInput } from './chat-actor.ts'
import { installedProject } from './deploy-files.ts'
import { LaunchError } from './delivery-launch.ts'
import type { Model } from './config.ts'
import type { Harness } from './harness.ts'
import { savedActivity, workbenchActivity } from './workbench-activity.ts'
import { ActorUnavailable } from './trial-failure.ts'
import { RequestError } from './workflow.ts'
import { listFiles, pageSize, verifyWorkbenchFiles, WorkbenchFileError } from './workbench-files.ts'
import { storageLimits, checkSpace, writableBytes, workspaceBytes } from './workbench-storage.ts'
import { clearPendingUpload } from './workbench-transfer.ts'
import { SnapshotError, workbenchTurn } from './workbench-turn.ts'
import { WorkbenchLimitError } from './workbench-context.ts'
import { sendReceipts, type Send } from './workbench-operations.ts'
import { initializeStore } from './store-schema.ts'
import { fileVersions } from './workbench-versions.ts'

export class WorkbenchPolicyError extends LaunchError {
  constructor(message: string, code: 'blocked' | 'outbound_blocked' | 'changed' = 'blocked') {
    super(code, message)
    this.name = 'WorkbenchPolicyError'
  }
}

export type Deployment = {
  dir: string
  project: string
  projectLauncher?: string
  harness: Exclude<Harness, 'codex'>
  harnessVersion: string
  bin: string
  launcher: string
  skills: Skill[]
  sha256: string
  dependencySha256?: string
  model: Model
  timeoutMs?: number
  recheck(): void
  beforeSend?: () => void
}

type Active = {
  threadId: string
  turnId: string
  journal: ReturnType<typeof workbenchActivity>
  abort: AbortController
  done: Promise<void>
}

function failure(error: unknown) {
  if (error instanceof WorkbenchPolicyError || error instanceof WorkbenchFileError || error instanceof WorkbenchLimitError)
    return error.message
  if (error instanceof SnapshotError)
    return '文件未保存。请检查数量、大小、文件名和权限，排除隐藏文件、配置、链接、凭据或私密推理内容。'
  if (error instanceof ActorUnavailable) return '无法启动答题底座或访问答题模型，请检查本机安装、隔离环境和模型设置。'
  if (error instanceof Error && error.message.includes('MCP')) return '请检查交付包内 MCP 服务能否启动并提供工具。'
  return '未获得完整、安全的答复，请检查模型协议、连接和输入内容。'
}

// The host's private SQLite journal is the only pointer to the current
// snapshot. A crash can leave an unreferenced directory but cannot publish
// interrupted edits, or a conversation that refers to half-written files.
export function conversations(setup: Deployment, signal: AbortSignal) {
  const { model, dir, harness, harnessVersion, bin, launcher, skills, project, dependencySha256 } = setup
  const limits = storageLimits()
  clearPendingUpload(join(dir, 'files'))
  const path = join(dir, 'history.sqlite')
  if (!lstatSync(path, { throwIfNoEntry: false })) writeFileSync(path, '', { flag: 'wx', mode: 0o600 })
  for (const name of [path, path + '-journal', path + '-wal', path + '-shm']) {
    const info = lstatSync(name, { throwIfNoEntry: false })
    if (info && (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid?.() || info.mode & 0o077))
      throw new Error('工作台会话存储不可用。')
  }
  const db = new DatabaseSync(path)
  let inputs: string
  let versions: ReturnType<typeof fileVersions>
  let receipts: ReturnType<typeof sendReceipts>
  try {
    db.exec('PRAGMA trusted_schema=OFF;')
    initializeStore(
      db,
      'workbench',
      `CREATE TABLE turns(
        id TEXT PRIMARY KEY, thread TEXT NOT NULL, startedAt INTEGER NOT NULL,
        model TEXT NOT NULL, prompt TEXT NOT NULL, state TEXT NOT NULL, output TEXT, error TEXT, progress TEXT
      ) STRICT;
      CREATE INDEX conversation ON turns(thread);`,
    )
    db.exec("UPDATE turns SET state='interrupted' WHERE state='running';")
    const last = db.prepare("SELECT id FROM turns WHERE state='completed' ORDER BY rowid DESC LIMIT 1").get()
    if (last && (typeof last.id !== 'string' || !/^[0-9a-f-]{36}$/.test(last.id))) throw new Error()
    inputs = join(dir, 'files', last ? String(last.id) : 'initial')
    if (!lstatSync(inputs).isDirectory()) throw new Error()
    versions = fileVersions(db, model.apiKey)
    receipts = sendReceipts(db)
  } catch (error) {
    db.close()
    throw error
  }
  let active: Active | undefined
  let broken = false
  // Limit only the browser view. The model gets every completed pair, independent
  // of the page being read, and never sees abandoned or failed attempts.
  const pageTurns = 20
  const select = db.prepare(`SELECT id,prompt,model,startedAt,state,output,error,progress FROM turns
    WHERE thread=? AND rowid BETWEEN ? AND ? ORDER BY rowid DESC LIMIT ?`)
  const checkpoint = db.prepare("UPDATE turns SET progress=? WHERE id=? AND state='running'")
  const cursor = db.prepare('SELECT rowid FROM turns WHERE thread=? AND id=?')
  const completed = db.prepare("SELECT prompt,output FROM turns WHERE thread=? AND state='completed' ORDER BY rowid")

  let revision = randomUUID()
  let cached: ReturnType<typeof listFiles> & { page: number } | undefined
  let transferring: PromiseWithResolvers<void> | undefined
  function changed() {
    const before = revision
    revision = randomUUID()
    cached = undefined
    return { before, revision }
  }
  function listing(page = 0) {
    if (!Number.isSafeInteger(page) || page < 0) throw new RequestError(400, '请检查页码。')
    if (cached?.page !== page) cached = { ...listFiles(inputs, page), page }
    return { ...cached, truncated: cached.usage.invalid, revision, limits, pageSize }
  }
  function transfer() {
    const dir = idle()
    transferring = Promise.withResolvers<void>()
    return { dir, limits, end() {
      transferring?.resolve()
      transferring = undefined
    } }
  }
  function state(thread?: string, page?: number, before?: string, since?: string) {
    if (broken) throw new RequestError(409, '请检查磁盘空间并重新打开工作台。')
    if (thread !== undefined && typeof thread !== 'string') throw new RequestError(400, '会话编号无效。')
    const threads = db.prepare(`
      SELECT t.thread AS id,substr(t.prompt,1,50) AS title,h.updatedAt,h.completed FROM turns t
      JOIN (SELECT min(rowid) AS first,max(rowid) AS latest,max(startedAt) AS updatedAt,sum(state='completed') AS completed
        FROM turns GROUP BY thread) h ON h.first=t.rowid ORDER BY h.latest DESC
    `).all()
    const id = thread ?? threads[0]?.id
    // Poll starting at the last visible turn (inclusive, as it may still be
    // running). Older pages use the first visible turn as an exclusive cursor.
    const anchor = before ?? since
    let start = 0, end = Number.MAX_SAFE_INTEGER
    if (anchor !== undefined) {
      if (!thread || typeof anchor !== 'string' || (before !== undefined && since !== undefined))
        throw new RequestError(400, '请检查会话位置。')
      const row = cursor.get(thread, anchor)?.rowid
      if (typeof row !== 'number') throw new RequestError(404, '找不到该会话中的消息。')
      if (before !== undefined) end = row - 1
      else start = row
    }
    const turns = typeof id === 'string' ? select.all(id, start, end, pageTurns + 1) : []
    const older = turns.length > pageTurns
    if (older) turns.pop()
    turns.reverse()
    if (thread !== undefined && before === undefined && !turns.length) throw new RequestError(404, '会话不存在。')
    const latest = turns.at(-1)
    if (active && latest?.id === active.turnId) {
      latest.activity = active.journal.activity
      latest.elapsedMs = Math.max(0, Date.now() - Number(latest.startedAt))
    }
    const visible = turns.map(({ progress, ...turn }) => ({
      ...turn, progress: savedActivity(progress),
      versions: turn.state === 'completed' ? versions.summary(String(turn.id)) : undefined,
    }))
    return {
      historyGeneration: versions.generation(),
      threads, thread: id ? { id, turns: visible, older } : undefined,
      active: active && { threadId: active.threadId, turnId: active.turnId },
      ...(active ? { files: [], truncated: false, revision } : listing(page)),
    }
  }

  function idle() {
    if (transferring) throw new RequestError(409, '项目文件正在传输，请稍后重试。')
    if (active) throw new RequestError(409, '请等待作答结束，或先中断正在进行的任务。')
    if (broken || signal.aborted) throw new RequestError(409, '请检查磁盘空间并重新打开工作台。')
    return inputs
  }

  function send(request: Send) {
    if (Object.keys(request).some(field => !['prompt', 'threadId', 'operationId', 'revision'].includes(field)))
      throw new RequestError(400, '消息仅支持正文。附件请先上传到项目文件，再使用最新项目版本发送。')
    const { prompt, threadId } = request
    if (typeof prompt !== 'string' || !prompt.trim() || !prompt.isWellFormed() || prompt.includes('\0'))
      throw new RequestError(400, '请输入非空消息，检查是否含有无效字符。')
    if (threadId !== undefined && typeof threadId !== 'string') throw new RequestError(400, '会话编号无效。')
    const previous = receipts.previous(request)
    if (previous) return previous
    idle()
    if (request.revision !== revision)
      throw new RequestError(409, '项目文件有更新，消息未发送。请查看项目文件并确认是否使用当前版本。')
    if (threadId !== undefined && !db.prepare('SELECT 1 FROM turns WHERE thread=? LIMIT 1').get(threadId))
      throw new RequestError(404, '会话不存在。')
    const history = threadId === undefined ? [] : completed.all(threadId)
      .map(t => ({ prompt: String(t.prompt), output: String(t.output) }))
    try {
      setup.recheck()
    } catch {
      throw new RequestError(409, '交付包、隔离环境或已安装组件已变化，请停止工作台后检查。')
    }
    if (setup.beforeSend) {
      try {
        setup.beforeSend()
      } catch (error) {
        throw new RequestError(
          403,
          error instanceof Error ? error.message : '当前外发策略或授权限制已阻止发送消息。',
        )
      }
    }
    const usage = verifyWorkbenchFiles(inputs, limits)
    checkSpace(usage.bytes, Math.min(writableBytes(inputs), workspaceBytes()))
    const turnId = randomUUID()
    const thread = threadId ?? randomUUID()
    const staging = join(dir, 'files', turnId)
    const startedAt = Date.now()
    receipts.record(request, turnId, () =>
      db.prepare("INSERT INTO turns(id,thread,startedAt,model,prompt,state) VALUES(?,?,?,?,?,'running')")
        .run(turnId, thread, startedAt, model.model, prompt))
    const journal = workbenchActivity(skills, startedAt, requests =>
      checkpoint.run(JSON.stringify({ requests }), turnId))
    const current: Active = { threadId: thread, turnId, journal, abort: new AbortController(), done: Promise.resolve() }
    active = current
    const budget = setup.timeoutMs ? [AbortSignal.timeout(setup.timeoutMs)] : []
    const input: ChatInput = {
      prompt, signal: AbortSignal.any([signal, current.abort.signal, ...budget]),
      skills, harnessVersion, harnessBin: bin, model, launcher, dependencySha256,
      beforeSend: setup.beforeSend,
      [installedProject]: { project, launcher: setup.projectLauncher },
      [workbenchTurn]: { inputs, staging, history, limits },
      onActivity: journal.onActivity, onTrace: journal.onTrace,
    }
    current.done = answer(current, staging, input).catch(() => {
      // A failed journal write leaves the running row for recovery on reopen.
      broken = true
    }).finally(() => { active = undefined })
    return { threadId: thread, turnId }
  }

  async function answer({ turnId: id, journal }: Active, staging: string, input: ChatInput) {
    let discard: string | undefined
    try {
      mkdirSync(staging, { mode: 0o700 })
      discard = staging
      const { output } = await answerAdapters[harness].answer(input)
      input.signal.throwIfAborted()
      const modified = await versions.complete(id, inputs, staging, input.signal, () =>
        db.prepare("UPDATE turns SET state='completed',output=?,progress=? WHERE id=?")
          .run(output, JSON.stringify(journal.finish()), id))
      discard = inputs
      inputs = staging
      if (modified) changed()
    } catch (error) {
      const { aborted, reason } = input.signal
      const cancelled = aborted && reason?.name !== 'TimeoutError'
      db.prepare('UPDATE turns SET state=?,error=?,progress=? WHERE id=?').run(cancelled ? 'interrupted' : 'failed',
        cancelled ? null : aborted ? '作答超时，请检查服务的超时设置。' : failure(error), JSON.stringify(journal.finish()), id)
    } finally {
      if (discard) {
        try { rmSync(discard, { recursive: true }) } catch { /* Unreferenced snapshots are safe to retain. */ }
      }
    }
  }

  return {
    state, idle, send, resolveSend: receipts.resolve, transfer, changed, versions, current: () => revision,
    async interrupt(id: string) {
      if (!active || id !== active.turnId) throw new RequestError(409, '该轮作答已经结束。')
      active.abort.abort()
      await active.done
      return {}
    },
    async close() {
      active?.abort.abort()
      await active?.done
      await transferring?.promise
      db.close()
    },
  }
}
