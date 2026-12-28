// Keep local tryouts out of the delivery and assessment databases. The index
// stores user-visible requests and references, never a second copy of answers.
import { lstatSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { sha256 } from './environments/store.ts'
import type { Answer, ServiceEvidence } from '../contract.ts'
import type { WorkspaceReceipt } from './environments/protocol.ts'
import { readWorkspaceRecord } from './environments/workspace.ts'
import { interactionEvidence, readInteractionAttempt } from './environments/interaction-evidence.ts'
import { isBase64 } from './file-evaluator.ts'
import { deliveryInventory } from './file-contract.ts'
import { submittedFileIssue, validateFileTask } from './file-task.ts'
import { noAudit, tryoutAudit, type TryoutAudit } from './tryout-audit.ts'
import { initializeStore } from './store-schema.ts'
import { RequestError } from './workflow.ts'

type State = 'running' | 'completed' | 'interrupted' | 'failed'
type Overview = { id: string; prompt: string; state: State; startedAt: number; comparison?: string | null }
type Pair = { side: 'delivered' | 'bare'; other: string }
type Summary = Omit<Overview, 'comparison'> & { pair?: Pair }
type RecordRow = Overview & { notStarted?: number; elapsedMs?: number | null; standalone: number; pathsShown: number | null; browser: number; outputs: string; message: string | null; receipt: string | null }
type Operation = { method: string; path: string; status: number; label?: string }
type Selected = Summary & {
  browser: boolean
  model?: string
  harnessVersion?: string
  elapsedMs?: number
  notStarted?: true
  standalone?: true
  pathsShown?: boolean
  message?: string
  output?: string
  files: { path: string; size: number }[]
  missing?: string[]
  extraFiles?: number
  open?: true
  collectionUnavailable?: true
  artifactOmissions?: Answer['artifactOmissions']
  finalState?: string
  observations?: number
  audit?: TryoutAudit
  operations: Operation[]
}

const unsafe = '试用记录目录或数据库不可用，请检查本机存储和权限。'

function privateDir(path: string, create: boolean) {
  let info = lstatSync(path, { throwIfNoEntry: false })
  if (!info) {
    if (!create) return false
    mkdirSync(path, { mode: 0o700 })
    info = lstatSync(path)
  }
  if (!info.isDirectory() || info.uid !== process.getuid?.() || info.mode & 0o077 || realpathSync.native(path) !== path)
    throw new RequestError(409, unsafe)
  return true
}

function privateFile(path: string) {
  const info = lstatSync(path, { throwIfNoEntry: false })
  if (info && (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid?.() || info.mode & 0o077))
    throw new RequestError(409, unsafe)
  return !!info
}

function openIndex(path: string) {
  for (const suffix of ['-journal', '-wal', '-shm']) privateFile(path + suffix)
  const db = new DatabaseSync(path)
  try {
    db.exec('PRAGMA trusted_schema=OFF;')
    initializeStore(
      db,
      'tryouts',
      `CREATE TABLE attempts(
        project TEXT NOT NULL, id TEXT NOT NULL, prompt TEXT NOT NULL, startedAt INTEGER NOT NULL,
        browser INTEGER NOT NULL, outputs TEXT NOT NULL, state TEXT NOT NULL, message TEXT, receipt TEXT,
        standalone INTEGER NOT NULL DEFAULT 0, pathsShown INTEGER, comparison TEXT,
        notStarted INTEGER NOT NULL DEFAULT 0, elapsedMs INTEGER,
        PRIMARY KEY(project,id)
      ) STRICT;`,
    )
    // The customization service holds the home lock. Any running rows on
    // first open belong to the previous process. Never replay its dispatch.
    db.exec("UPDATE attempts SET state='interrupted',message='上次服务停止时试用尚未完成，未自动重试。' WHERE state='running';")
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

// Both rows share this immutable description. Each sealed environment also
// commits to it and to the exact side, so a new pairing cannot reuse a receipt.
export type TryoutPair = {
  delivered: string
  bare: string
  condition: string
  model: string
  harnessVersion: string
}
export function pairVersion(plan: TryoutPair, id: string) {
  return sha256(JSON.stringify(['tryout-pair-v1', plan, id]))
}

function paired(row: Overview): { pair: Pair; plan: TryoutPair } | undefined {
  if (row.comparison == null) return
  try {
    const plan: TryoutPair = JSON.parse(row.comparison)
    if (![plan.delivered, plan.bare, plan.model, plan.harnessVersion, plan.condition]
      .every(s => typeof s === 'string' && !!s) || plan.delivered === plan.bare) throw new Error()
    if (row.id === plan.delivered) return { pair: { side: 'delivered', other: plan.bare }, plan }
    if (row.id === plan.bare) return { pair: { side: 'bare', other: plan.delivered }, plan }
  } catch { /* report one generic integrity error below */ }
  throw new RequestError(409, '试用对照记录不完整。')
}

function summary(row: Overview): Summary {
  const { id, prompt, state, startedAt } = row
  const pair = paired(row)?.pair
  return { id, prompt, state, startedAt, ...(pair && { pair }) }
}

function operations(service?: ServiceEvidence) {
  const calls: Operation[] = (service?.calls ?? []).map(({ method, path, status }) => ({ method, path, status }))
  // readWorkspace verified the one-based call references. A button may have
  // different captions on separate visits to the same business route.
  for (const action of service?.browser?.actions ?? []) {
    if (action.action === 'click') calls[action.call - 1].label = action.label
  }
  return calls
}

export class TryoutStore {
  readonly root: string
  private readonly home: string
  private db?: DatabaseSync
  private closed = false

  constructor(home: string) {
    if (!isAbsolute(home)) throw new RequestError(409, unsafe)
    this.home = home
    this.root = join(home, 'tryouts', 'environments')
  }

  private index(create = false) {
    if (this.closed) throw new RequestError(409, '试用服务已关闭。')
    const dir = join(this.home, 'tryouts')
    if (!privateDir(this.home, create) || !privateDir(dir, create)) return
    const path = join(dir, 'history.sqlite')
    const exists = privateFile(path)
    if (!exists && this.db) throw new RequestError(409, unsafe)
    if (!exists && !create) return
    if (!privateDir(this.root, !exists)) throw new RequestError(409, unsafe)
    if (!exists) writeFileSync(path, '', { flag: 'wx', mode: 0o600 })
    return this.db ??= openIndex(path)
  }

  latestPair(projectId: string) {
    return this.index()?.prepare(`
      SELECT id FROM attempts WHERE project=? AND comparison IS NOT NULL ORDER BY rowid DESC LIMIT 1
    `).get(projectId)?.id
  }

  begin(projectId: string, id: string, prompt: string, browser: boolean, outputs: readonly string[],
    options?: { standalone: boolean; pathsShown: boolean; pair?: TryoutPair }) {
    if (outputs.length) validateFileTask({ inputs: {}, outputs: {}, deliverables: [...outputs] })
    const pair = options?.pair
    if (pair && pair.delivered !== id) throw new RequestError(409, '试用编号不匹配。')
    const db = this.index(true)!
    const insert = db.prepare(`
      INSERT INTO attempts(project,id,prompt,startedAt,browser,outputs,state,standalone,pathsShown,comparison)
      VALUES(?,?,?,?,?,?,'running',?,?,?) ON CONFLICT(project,id) DO NOTHING
    `)
    const started = Date.now()
    db.exec('BEGIN IMMEDIATE')
    try {
      // The latest row remains the delivered version even on a fresh page.
      for (const member of pair ? [pair.bare, id] : [id]) {
        const result = insert.run(projectId, member, prompt, started, Number(browser), JSON.stringify(outputs),
          Number(!!options?.standalone), outputs.length && options ? Number(options.pathsShown) : null,
          pair ? JSON.stringify(pair) : null)
        if (!result.changes) throw new RequestError(409, '该次试用已存在。')
      }
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }

  private lookup(projectId: string, id: string) {
    const row = this.index()?.prepare('SELECT * FROM attempts WHERE project=? AND id=?')
      .get(projectId, id) as RecordRow | undefined
    if (!row) throw new RequestError(404, '未找到该次试用。')
    return row
  }

  // Recheck the sealed evidence on every read. Neither an artifact key nor
  // a path from the client can authorize a file that the user never requested.
  private verified(projectId: string, row: RecordRow, receipt?: WorkspaceReceipt) {
    try {
      const ref: WorkspaceReceipt = receipt ?? JSON.parse(row.receipt!)
      if (ref.attemptId !== row.id || ref.operationId !== row.id) throw new Error()
      const group = paired(row)
      if (group && pairVersion(group.plan, row.id) !== ref.version) throw new Error()
      const { answer, evidence } = readWorkspaceRecord(this.root, projectId, ref)
      if ((row.standalone && answer.service) || !!answer.service?.browser !== !!row.browser) throw new Error()
      const outputs: string[] = JSON.parse(row.outputs)
      if (!Array.isArray(outputs) || outputs.some(path => typeof path !== 'string')) throw new Error()
      const open = !outputs.length
      const inventory = deliveryInventory({
        inputs: {}, outputs: {}, deliverables: outputs, outputMode: open ? 'open' : 'fixed',
      }, answer)
      const files = new Map<string, { value: string; encoding: 'utf8' | 'base64' }>()
      for (const path of inventory.present) {
        const value = answer.artifacts![path]
        const encoding = answer.artifactEncodings && Object.hasOwn(answer.artifactEncodings, path)
          ? answer.artifactEncodings[path] : undefined
        if (submittedFileIssue(answer, path, encoding) ||
            (encoding !== undefined && (encoding !== 'base64' || !isBase64(value)))) throw new Error()
        files.set(path, { value, encoding: encoding ?? 'utf8' })
      }
      return { answer, files, inventory, evidence, open }
    } catch {
      throw new RequestError(409, '试用结果缺失、损坏或与本次试用不匹配。')
    }
  }

  complete(projectId: string, id: string, receipt: WorkspaceReceipt, elapsedMs?: number) {
    this.finish(projectId, id, 'completed', null, receipt, elapsedMs)
  }

  fail(projectId: string, id: string, state: 'failed' | 'interrupted', message: string, elapsedMs?: number) {
    this.finish(projectId, id, state, message, undefined, elapsedMs)
  }

  skip(projectId: string, id: string) {
    this.finish(projectId, id, 'interrupted', '试用已中断，该侧未启动，未发起模型请求。', undefined, undefined, true)
  }

  private finish(projectId: string, id: string, state: Exclude<State, 'running'>,
    message: string | null, receipt?: WorkspaceReceipt, elapsedMs?: number, notStarted = false) {
    const row = this.lookup(projectId, id)
    if (state === 'completed') this.verified(projectId, row, receipt)
    const result = this.db!.prepare(`
      UPDATE attempts SET state=?,message=?,receipt=?,elapsedMs=?,notStarted=? WHERE project=? AND id=? AND state='running'
    `).run(state, message, receipt ? JSON.stringify(receipt) : null, elapsedMs ?? null, Number(notStarted), projectId, id)
    if (!result.changes) throw new RequestError(409, '本次试用已结束。')
  }

  state(projectId: string, attempt?: string): { attempts: Summary[]; selected?: Selected; peer?: Selected } {
    const rows = this.index()?.prepare(`
      SELECT id,prompt,state,startedAt,comparison FROM attempts WHERE project=? ORDER BY rowid DESC
    `).all(projectId) as Overview[] | undefined
    const attempts = (rows ?? []).map(summary)
    const id = attempt ?? attempts[0]?.id
    if (id === undefined) return { attempts }
    const row = this.lookup(projectId, id)
    const selected = this.detail(projectId, row)
    if (!selected.value.pair) return { attempts, selected: selected.value }
    const other = this.lookup(projectId, selected.value.pair.other)
    if (other.comparison !== row.comparison || other.prompt !== row.prompt || other.outputs !== row.outputs ||
        other.pathsShown !== row.pathsShown || other.browser !== row.browser || other.standalone !== row.standalone)
      throw new RequestError(409, '两次试用记录不匹配。')
    const peer = this.detail(projectId, other)
    if (selected.initial !== undefined && peer.initial !== undefined && selected.initial !== peer.initial)
      throw new RequestError(409, '两次试用的初始条件不同。')
    return { attempts, selected: selected.value, peer: peer.value }
  }

  private detail(projectId: string, row: RecordRow) {
    const id = row.id
    const selected: Selected = { ...summary(row), browser: !!row.browser, files: [], operations: [] }
    const plan = paired(row)?.plan
    if (plan) {
      selected.model = plan.model
      selected.harnessVersion = plan.harnessVersion
    }
    if (row.elapsedMs != null) selected.elapsedMs = row.elapsedMs
    let initial: string | undefined
    if (row.standalone) selected.standalone = true
    if (row.pathsShown !== null) selected.pathsShown = !!row.pathsShown
    if (row.state === 'completed') {
      const { answer, files, inventory, evidence, open } = this.verified(projectId, row)
      initial = evidence.initialDigest
      selected.output = answer.output
      selected.files = Array.from(files, ([path, { value, encoding }]) => ({
        path, size: Buffer.byteLength(value, encoding),
      }))
      selected.missing = inventory.missing
      if (open) selected.open = true
      if (inventory.unavailable) selected.collectionUnavailable = true
      if (open && answer.artifactOmissions) selected.artifactOmissions = answer.artifactOmissions
      const extra = open ? inventory.extra : answer.extraArtifactCount
      if (extra && Number.isSafeInteger(extra) && extra > 0) selected.extraFiles = extra
      selected.operations = operations(answer.service)
      if (answer.service) selected.audit = tryoutAudit(interactionEvidence(evidence), selected.browser, true, answer.service)
      if (answer.service?.state !== undefined) selected.finalState = answer.service.state
      if (answer.service?.browser)
        selected.observations = answer.service.browser.actions.filter(action => action.action === 'observe').length
    } else if (row.state !== 'running') {
      if (row.message !== null) selected.message = row.message
      if (row.notStarted && row.state === 'interrupted') {
        selected.notStarted = true
        return { value: selected, initial }
      }
      if (row.standalone) return { value: selected, initial }
      // The final answer and files are never published after interruption.
      // A read-only review may still reveal a previously observed write.
      try {
        selected.audit = tryoutAudit(readInteractionAttempt(this.root, projectId, id, id), selected.browser, false)
      } catch {
        selected.audit = noAudit()
      }
    }
    return { value: selected, initial }
  }

  download(projectId: string, id: string, path: string): Buffer {
    const row = this.lookup(projectId, id)
    const file = row.state === 'completed' && this.verified(projectId, row).files.get(path)
    if (!file) throw new RequestError(404, '未找到该试用文件。')
    return Buffer.from(file.value, file.encoding)
  }

  close() {
    if (!this.closed) this.db?.close()
    this.closed = true
  }
}
