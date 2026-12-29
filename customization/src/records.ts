import { ifFilesAvailable, readOriginalFiles, readSnapshot, runFilesSchema, snapshotFiles } from './run-files.ts'
import { interruptTrialJobs } from './trial-control.ts'
import {
  projectSchema,
  requirements,
  keepRevision,
  saveRequirements,
  saveExecutions,
  executions,
} from './project-journal.ts'
import { digest, interruptOpenExecutions, recoverInterrupted } from './execution.ts'
import { canonicalInputKey } from './case-identity.ts'
import { initializeStore } from './store-schema.ts'
import { plannerJournal, plannerSchema } from './planner-journal.ts'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createHash, randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { isDeepStrictEqual } from 'node:util'
import type { LicenseReview } from './component-license.ts'
import type { DiscoverySettings } from './discovery-contract.ts'
import { archivedFiles, type ComponentOriginals } from './import-contract.ts'
import { verifyInventory } from './registry-inventory.ts'
import type { Activity, Run, RunSummary, Stage, FileTask, Skill } from '../contract.ts'
import type { OutboundPolicy, RestoreContinuity, ViewMeta } from './material-groups.ts'
import type { ProjectMessage } from './project-contract.ts'
import { PriorMaterials, storedInputKeys } from './field/input-history.ts'
import { deferredFileHash } from './file-values.ts'
import { inputDigest } from './file-content.ts'
import { inbox, maxMessageSequence, mergeProjectMessage } from './conversation.ts'
import { isSnapshotArchived } from './controls.ts'
import { selectionTarget } from './selection-target.ts'
import { selectionReview } from './selection-review.ts'
import type { Runtime } from './config.ts'

export class StaleEpochError extends Error {
  constructor(message = '执行者代次已更新，旧执行者不能修改当前决定。') {
    super(message)
    this.name = 'StaleEpochError'
  }
}

export class StorageUnavailableError extends Error {
  readonly cause?: unknown
  constructor(
    message = '存储暂不可用，运行状态无法确认；请恢复存储后核对实际执行状态与回执。',
    cause?: unknown,
  ) {
    super(message)
    this.name = 'StorageUnavailableError'
    this.cause = cause
  }
}

const SQLITE_STORAGE_PRIMARY_CODES = new Set([5, 6, 7, 8, 10, 11, 13, 14, 15, 22, 26])
const STORAGE_ERROR_CODES = new Set([
  'SQLITE_BUSY',
  'SQLITE_LOCKED',
  'SQLITE_FULL',
  'SQLITE_READONLY',
  'SQLITE_IOERR',
  'SQLITE_CORRUPT',
  'SQLITE_CANTOPEN',
  'SQLITE_PROTOCOL',
  'SQLITE_NOLFS',
  'SQLITE_NOMEM',
  'SQLITE_NOTADB',
  'ENOSPC',
  'EIO',
  'EROFS',
  'EDQUOT',
  'ESTALE',
])
const STORAGE_ERROR_PATTERN =
  /SQLITE_(?:BUSY|LOCKED|FULL|READONLY|IOERR|CORRUPT|CANTOPEN|PROTOCOL|NOLFS|NOMEM|NOTADB)|database is locked|database table is locked|database or disk is full|readonly database|disk I\/O error|unable to open database|database disk image is malformed|file is not a database|not a database|ENOSPC|EROFS|\bEIO\b/i

export function isStorageError(err: unknown): boolean {
  if (err instanceof StorageUnavailableError) return true
  if (!err || typeof err !== 'object') return false
  const rec = err as {
    code?: unknown
    errcode?: unknown
    errstr?: unknown
    message?: unknown
    cause?: unknown
  }
  if (typeof rec.code === 'string' && STORAGE_ERROR_CODES.has(rec.code)) return true
  if (typeof rec.errcode === 'number') {
    const primary = rec.errcode & 0xff
    if (SQLITE_STORAGE_PRIMARY_CODES.has(primary)) return true
    if (primary === 19) return false
  }
  if (rec.code === 'ERR_SQLITE_ERROR') {
    if (typeof rec.errcode !== 'number') {
      const text = `${typeof rec.errstr === 'string' ? rec.errstr : ''} ${typeof rec.message === 'string' ? rec.message : ''}`
      if (!/constraint/i.test(text)) return true
    }
  }
  if (typeof rec.errstr === 'string' && STORAGE_ERROR_PATTERN.test(rec.errstr)) return true
  if (typeof rec.message === 'string' && STORAGE_ERROR_PATTERN.test(rec.message)) return true
  if (rec.cause && rec.cause !== err && isStorageError(rec.cause)) return true
  return false
}

function mergeLiveControlFields(incoming: Run, existing: Run): Run {
  const merged: Run = { ...incoming }
  if (
    existing.publicationBlocked &&
    (!merged.publicationBlocked ||
      (existing.publicationBlocked.at ?? 0) >= (merged.publicationBlocked.at ?? 0))
  ) {
    merged.publicationBlocked = structuredClone(existing.publicationBlocked)
  }
  if (existing.restoreContinuity) {
    merged.restoreContinuity = structuredClone(existing.restoreContinuity)
  }
  if (existing.opinionRevisions?.length) {
    const byId = new Map(existing.opinionRevisions.map((item) => [item.id, structuredClone(item)]))
    for (const item of merged.opinionRevisions ?? []) {
      if (!byId.has(item.id)) byId.set(item.id, structuredClone(item))
    }
    merged.opinionRevisions = [...byId.values()]
    if (existing.opinionOperationDigests) merged.opinionOperationDigests = {
      ...merged.opinionOperationDigests, ...existing.opinionOperationDigests,
    }
  }
  if (existing.materialGroups?.length) {
    if (!merged.materialGroups?.length) {
      merged.materialGroups = structuredClone(existing.materialGroups)
    } else {
      const existingById = new Map(existing.materialGroups.map((g) => [g.id, g]))
      const seen = new Set<string>()
      const nextGroups = merged.materialGroups.map((group) => {
        seen.add(group.id)
        const live = existingById.get(group.id)
        if (!live) return structuredClone(group)
        const revoked = live.revokedAt !== undefined || group.revokedAt !== undefined
        const useLiveRevocation =
          live.revokedAt !== undefined &&
          (group.revokedAt === undefined || live.revokedAt >= group.revokedAt)
        return {
          ...structuredClone(group),
          allowOutboundSearch: revoked ? false : group.allowOutboundSearch && live.allowOutboundSearch,
          ...(group.searchInputs && { searchInputs: revoked ? undefined : group.searchInputs.filter(item =>
            live.allowOutboundSearch || live.searchInputs?.some(entry => isDeepStrictEqual(item, entry))) }),
          allowDistribution: revoked ? false : group.allowDistribution && live.allowDistribution,
          ...(useLiveRevocation
            ? {
                revokedAt: live.revokedAt,
                ...(live.revokedReason !== undefined && { revokedReason: live.revokedReason }),
              }
            : group.revokedAt !== undefined
              ? {
                  revokedAt: group.revokedAt,
                  ...(group.revokedReason !== undefined && { revokedReason: group.revokedReason }),
                }
              : {}),
        }
      })
      for (const live of existing.materialGroups) {
        if (!seen.has(live.id)) nextGroups.push(structuredClone(live))
      }
      merged.materialGroups = nextGroups
    }
  }
  if (
    existing.materialReceipt &&
    (!merged.materialReceipt ||
      (existing.materialReceipt.effectiveAt ?? 0) >= (merged.materialReceipt.effectiveAt ?? 0))
  ) {
    merged.materialReceipt = structuredClone(existing.materialReceipt)
  }
  if (existing.outboundPolicy) {
    if (!merged.outboundPolicy) {
      merged.outboundPolicy = structuredClone(existing.outboundPolicy)
    } else {
      const liveTs = existing.outboundPolicy.updatedAt ?? 0
      const incTs = merged.outboundPolicy.updatedAt ?? 0
      if (
        liveTs > incTs ||
        (existing.outboundPolicy.updatedBy === 'user_control' &&
          merged.outboundPolicy.updatedBy !== 'user_control')
      ) {
        merged.outboundPolicy = structuredClone(existing.outboundPolicy)
      } else if (liveTs === incTs) {
        merged.outboundPolicy = {
          remoteModel: existing.outboundPolicy.remoteModel && merged.outboundPolicy.remoteModel,
          toolNetwork: existing.outboundPolicy.toolNetwork && merged.outboundPolicy.toolNetwork,
          research: existing.outboundPolicy.research !== false && merged.outboundPolicy.research !== false,
          hostedSearch: existing.outboundPolicy.hostedSearch && merged.outboundPolicy.hostedSearch,
          updatedAt: liveTs,
          updatedBy:
            existing.outboundPolicy.updatedBy === 'user_control'
              ? 'user_control'
              : merged.outboundPolicy.updatedBy ?? existing.outboundPolicy.updatedBy,
        }
      }
    }
  }
  if (existing.conversation || merged.conversation) {
    const cur = existing.conversation
    const inc = merged.conversation
    const cutoff = cur?.closingCutoffSequence ?? inc?.closingCutoffSequence
    const byId = new Map<string, ProjectMessage>()
    const order: string[] = []
    for (const msg of cur?.messages ?? []) {
      byId.set(msg.id, structuredClone(msg))
      order.push(msg.id)
    }
    for (const msg of inc?.messages ?? []) {
      const prior = byId.get(msg.id)
      if (prior) {
        byId.set(msg.id, mergeProjectMessage(prior, msg))
      } else {
        byId.set(msg.id, structuredClone(msg))
        order.push(msg.id)
      }
    }
    const messages = order.map((msgId) => byId.get(msgId)!)
    merged.conversation = {
      revision: Math.max(cur?.revision ?? 1, inc?.revision ?? 1),
      ...(inc?.previousRunId ?? cur?.previousRunId
        ? { previousRunId: inc?.previousRunId ?? cur?.previousRunId }
        : {}),
      ...(cur?.nextRunId ?? inc?.nextRunId ? { nextRunId: cur?.nextRunId ?? inc?.nextRunId } : {}),
      ...(cutoff !== undefined && { closingCutoffSequence: cutoff }),
      messages,
    }
    // Check the latest admissions in the same transaction as the first lock.
    // An older worker must not classify unseen messages as post-cutoff mail.
    if (cur?.closingCutoffSequence === undefined && cutoff !== undefined &&
        (maxMessageSequence(merged) !== cutoff || inbox(merged).length))
      throw new StaleEpochError('有未处理的新来信，未提交过期的锁定决定。')
  }
  return merged
}

export type SelectionConflict = {
  conflict: true
  reason: string
  currentSelection: string | null
  targetId: string
  targetArchiveSha256?: string
}

export function terminal(stage: Stage) {
  return (
    stage === 'paused' ||
    stage === 'cancelled' ||
    stage === 'ready' ||
    stage === 'waiting' ||
    stage === 'unchanged' ||
    stage === 'failed'
  )
}

// One transaction publishes both the visible snapshot and the tested ZIP.
// Readers never consult a separate file tree or start a model.
export class Records {
  private db: DatabaseSync
  private updates = new EventEmitter()
  private authUpdates = new EventEmitter()
  readonly viewSource = randomUUID()
  private viewSeq = 0
  private authGen = 1
  readonly environmentRoot: string
  readonly cooperationRoot: string
  private readonly transient: boolean
  constructor(path: string) {
    this.db = new DatabaseSync(path)
    this.transient = path === ':memory:' || path === ''
    this.environmentRoot = this.transient
      ? mkdtempSync(join(tmpdir(), 'hg-environments-'))
      : join(dirname(resolve(path)), 'environments')
    this.cooperationRoot = join(this.transient ? this.environmentRoot : dirname(resolve(path)), 'cooperation')
    try {
      this.db.exec('PRAGMA busy_timeout=5000')
      this.db.exec('PRAGMA foreign_keys=ON')
      initializeStore(this.db, 'runs', `
      CREATE TABLE IF NOT EXISTS runs(
        id TEXT PRIMARY KEY, data TEXT NOT NULL, archive BLOB, execution_epoch INTEGER NOT NULL DEFAULT 0
      ) STRICT;
      ${runFilesSchema}
      CREATE TABLE IF NOT EXISTS selections(
        project TEXT PRIMARY KEY, selected TEXT NOT NULL REFERENCES runs(id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS start_requests(
        operation_id TEXT PRIMARY KEY, digest TEXT NOT NULL, run_id TEXT NOT NULL REFERENCES runs(id)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS project_runs ON runs(coalesce(data->>'projectId',id));
      CREATE TABLE pending_runs(
        position INTEGER PRIMARY KEY, run_id TEXT NOT NULL UNIQUE REFERENCES runs(id) ON DELETE CASCADE
      ) STRICT;
      CREATE TRIGGER queue_start AFTER INSERT ON runs
        WHEN NEW.data->>'stage'='queued' BEGIN
          INSERT INTO pending_runs(run_id) VALUES(NEW.id);
        END;
      CREATE TRIGGER queue_resume AFTER UPDATE OF data ON runs
        WHEN NEW.data->>'stage'='queued' AND OLD.data->>'stage'!='queued' BEGIN
          INSERT INTO pending_runs(run_id) VALUES(NEW.id);
        END;
      CREATE TRIGGER queue_leave AFTER UPDATE OF data ON runs
        WHEN OLD.data->>'stage'='queued' AND NEW.data->>'stage'!='queued' BEGIN
          DELETE FROM pending_runs WHERE run_id=NEW.id;
        END;
      CREATE TABLE discovery_settings(
        id INTEGER PRIMARY KEY CHECK(id=1), data TEXT NOT NULL
      ) STRICT;
      CREATE TABLE component_licenses(
        id INTEGER PRIMARY KEY, component TEXT NOT NULL, data TEXT NOT NULL
      ) STRICT;
      CREATE INDEX component_license_history ON component_licenses(component,id);
      CREATE TABLE run_components(
        run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        catalog_id TEXT NOT NULL, skill TEXT NOT NULL, originals TEXT,
        PRIMARY KEY (run_id, catalog_id)
      ) STRICT;
      CREATE TABLE run_component_files(
        run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        sha256 TEXT NOT NULL, bytes BLOB NOT NULL, PRIMARY KEY(run_id,sha256)
      ) STRICT;
      CREATE TABLE run_activities(
        run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        position INTEGER NOT NULL, data TEXT NOT NULL,
        PRIMARY KEY (run_id, position)
      ) STRICT;
      CREATE TABLE delivery_archives(
        run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
        sha256 TEXT NOT NULL
      ) STRICT;
      ${projectSchema}
      ${plannerSchema}
      CREATE TABLE IF NOT EXISTS selection_receipts(
        id INTEGER PRIMARY KEY, at INTEGER NOT NULL,
        requested TEXT NOT NULL REFERENCES runs(id), previous TEXT REFERENCES runs(id),
        selected TEXT NOT NULL REFERENCES runs(id), bare INTEGER NOT NULL CHECK(bare IN (0,1)),
        archive_sha256 TEXT, review_digest TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS selections_requested ON selection_receipts(requested);
      CREATE INDEX IF NOT EXISTS selections_selected ON selection_receipts(selected);
      CREATE TABLE IF NOT EXISTS service_controls(
        id INTEGER PRIMARY KEY CHECK(id=1),
        data TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS restore_state(
        id INTEGER PRIMARY KEY CHECK(id=1),
        data TEXT NOT NULL
      ) STRICT;
      `)
      this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;')
    } catch (error) {
      this.db.close()
      throw error
    }
    const restore = this.restoreState()
    const snapshotRestore = Boolean(restore?.mode === 'snapshot')
    const snapshotTargetIds =
      snapshotRestore && restore?.restoredRunIds !== undefined
        ? new Set(restore.restoredRunIds)
        : undefined
    const pending = new Set(this.queuedIds())
    for (const row of this.list()) {
      const run = this.get(row.id)
      if (!run) continue
      const fromSnapshot =
        (snapshotRestore && (snapshotTargetIds === undefined || snapshotTargetIds.has(row.id))) ||
        isSnapshotArchived(run)
      const isQueued = row.stage === 'queued' && pending.has(row.id)
      if (fromSnapshot) {
        // Plan §3.3 & §7.2: Snapshot-archived runs are immutable read-only history.
        // Preserve their exact original business stage untouched; only ensure the queue
        // can never claim or auto-resume them.
        if (pending.has(row.id)) {
          this.wrapStorage(() => {
            this.db.prepare('DELETE FROM pending_runs WHERE run_id=?').run(row.id)
          })
        }
        continue
      }
      if (isQueued) continue
      if (!terminal(row.stage)) {
        recoverInterrupted(run)
        if (run.stage === 'pausing' && run.resumable === false) {
          stopClock(run, run.updatedAt)
          run.stage = 'cancelled'
          run.updatedAt = Date.now()
          run.activities.push({ role: 'service', at: run.updatedAt, text: '已按停止请求取消后续工作' })
          this.put(run)
          continue
        }
        if (run.resumable) {
          stopClock(run, run.updatedAt)
          run.stage = 'paused'
          run.updatedAt = Date.now()
          run.activities.push({
            role: 'service',
            at: run.updatedAt,
            text: '服务重启，已保留进度。没有自动重试。继续时未保存结果的请求可能再次计费。',
          })
          this.put(run)
          continue
        }
        stopClock(run, run.updatedAt)
        run.stage = 'failed'
        delete run.conclusion
        run.error = '服务重启中断了本次定制，已保留完成的步骤。请重新提交。'
        run.updatedAt = Date.now()
        this.put(run)
      }
    }
  }
  private wrapStorage<T>(fn: () => T): T {
    try {
      return fn()
    } catch (error) {
      if (error instanceof StorageUnavailableError || error instanceof StaleEpochError) throw error
      if (isStorageError(error)) throw new StorageUnavailableError(undefined, error)
      throw error
    }
  }
  private rollbackQuietly() {
    try {
      if (this.db.isTransaction) this.db.exec('ROLLBACK')
    } catch {
      /* Preserve original error when rollback also hits storage failure */
    }
  }
  private safeEmitAuth(meta: ViewMeta, runId?: string) {
    for (const listener of this.authUpdates.listeners('changed')) {
      try {
        ;(listener as (m: ViewMeta, id?: string) => void)(meta, runId)
      } catch {
        /* Never let an SSE listener failure turn a committed write into a throw */
      }
    }
  }
  private safeEmitRun(id: string) {
    let committed: Run | undefined
    try {
      committed = this.get(id)
    } catch {
      return
    }
    if (!committed) return
    for (const listener of this.updates.listeners(id)) {
      try {
        ;(listener as (run: Run) => void)(committed)
      } catch {
        /* Never let an SSE listener failure turn a committed write into a throw */
      }
    }
  }
  private postCommitNotify(id: string, authChanged?: boolean | 'global') {
    if (authChanged) {
      this.authGen++
      const meta = this.nextViewMeta()
      this.safeEmitAuth(meta, authChanged === 'global' ? undefined : id)
      this.safeEmitRun(id)
    } else {
      this.nextViewMeta()
      this.safeEmitRun(id)
    }
  }
  currentViewMeta(): ViewMeta {
    return { source: this.viewSource, sequence: this.viewSeq, authGeneration: this.authGen }
  }
  nextViewMeta(): ViewMeta {
    return { source: this.viewSource, sequence: ++this.viewSeq, authGeneration: this.authGen }
  }
  notifyAuthChange(runId?: string): ViewMeta {
    this.authGen++
    const meta = this.nextViewMeta()
    this.safeEmitAuth(meta, runId)
    return meta
  }
  watchAuth(fn: (meta: ViewMeta, runId?: string) => void) {
    this.authUpdates.on('changed', fn)
    return () => {
      this.authUpdates.off('changed', fn)
    }
  }
  restoreState(): RestoreContinuity | undefined {
    return this.wrapStorage(() => {
      const row = this.db.prepare('SELECT data FROM restore_state WHERE id=1').get()
      return row ? (JSON.parse(String(row.data)) as RestoreContinuity) : undefined
    })
  }
  saveRestoreState(state: RestoreContinuity) {
    this.wrapStorage(() => {
      this.db.prepare('INSERT OR REPLACE INTO restore_state(id, data) VALUES(1, ?)').run(JSON.stringify(state))
    })
    this.notifyAuthChange()
  }
  serviceOutboundPolicy(): Partial<OutboundPolicy> | undefined {
    return this.wrapStorage(() => {
      const row = this.db.prepare('SELECT data FROM service_controls WHERE id=1').get()
      return row ? (JSON.parse(String(row.data)) as Partial<OutboundPolicy>) : undefined
    })
  }
  saveServiceOutboundPolicy(policy: Partial<OutboundPolicy>) {
    this.wrapStorage(() => {
      this.db.prepare('INSERT OR REPLACE INTO service_controls(id, data) VALUES(1, ?)').run(JSON.stringify(policy))
    })
    this.notifyAuthChange()
  }
  executionEpoch(id: string): number {
    return this.wrapStorage(() => {
      const row = this.db.prepare('SELECT execution_epoch FROM runs WHERE id=?').get(id)
      return Number(row?.execution_epoch ?? 0)
    })
  }
  recordLateExecution(runId: string, ticket: import('./project-contract.ts').Execution) {
    this.wrapStorage(() => {
      this.db.exec('BEGIN IMMEDIATE')
      try {
        const existing = this.db.prepare('SELECT position, data FROM execution_receipts WHERE run_id=? AND id=?').get(runId, ticket.id)
        if (existing) {
          const prior = JSON.parse(String(existing.data)) as import('./project-contract.ts').Execution
          const updated = { ...prior, ...(ticket.late && { late: ticket.late }), ...(ticket.endedAt && { endedAt: ticket.endedAt }) }
          this.db.prepare('UPDATE execution_receipts SET data=? WHERE run_id=? AND id=?').run(JSON.stringify(updated), runId, ticket.id)
        } else {
          const latest = this.db
            .prepare('SELECT COALESCE(MAX(position), -1) + 1 AS next FROM execution_receipts WHERE run_id=?')
            .get(runId)
          const position = Number(latest?.next ?? 0)
          this.db
            .prepare('INSERT INTO execution_receipts(run_id, position, id, data) VALUES(?,?,?,?)')
            .run(runId, position, ticket.id, JSON.stringify(ticket))
        }
        this.db.exec('COMMIT')
      } catch (error) {
        this.rollbackQuietly()
        throw error
      }
    })
  }
  plannerJournal(runId: string, scope: string) {
    return plannerJournal(this.db, runId, scope)
  }
  private appendActivities(
    id: string,
    activities: Run['activities'] | undefined,
  ): { item: Activity; seq: number }[] {
    if (!activities?.length) return []
    const pending = activities.filter((item) => item.seq === undefined)
    if (!pending.length) return []
    const row = this.db
      .prepare('SELECT COALESCE(MAX(position), -1) + 1 AS next FROM run_activities WHERE run_id=?')
      .get(id)
    let nextPos = Number(row?.next ?? 0)
    const insert = this.db.prepare('INSERT INTO run_activities(run_id, position, data) VALUES (?, ?, ?)')
    const stamped: { item: Activity; seq: number }[] = []
    for (const item of pending) {
      const seq = nextPos++
      insert.run(id, seq, JSON.stringify({ ...item, seq }))
      stamped.push({ item, seq })
    }
    return stamped
  }
  private activities(id: string): Run['activities'] {
    return this.db
      .prepare('SELECT position, data FROM run_activities WHERE run_id=? ORDER BY position')
      .all(id)
      .map(({ position, data }) => {
        const parsed = JSON.parse(String(data)) as Activity
        const seq = Number(position)
        return parsed.seq === seq ? parsed : { ...parsed, seq }
      })
  }
  // The queued snapshot is the durable work item. Reserve a client request
  // and create its run together, before the first asynchronous action.
  enqueue(
    operation: { id: string; digest: string } | undefined,
    prepare: () => Run,
    handoff?: Run,
  ) {
    return this.wrapStorage(() => {
      this.db.exec('BEGIN IMMEDIATE')
      let handoffStamped: { item: Activity; seq: number }[] = []
      let runStamped: { item: Activity; seq: number }[] = []
      let createdRun: Run | undefined
      try {
        if (operation) {
          const saved = this.db
            .prepare('SELECT digest, run_id FROM start_requests WHERE operation_id=?')
            .get(operation.id)
          if (saved) {
            const run = saved.digest === operation.digest ? this.get(String(saved.run_id)) : undefined
            this.db.exec('COMMIT')
            return run ? { run, created: false } : undefined
          }
        }
        const run = prepare()
        createdRun = run
        if (handoff) {
          // Link the old question and its reply to one new run in the same
          // transaction as enqueue. A competing reply cannot enqueue a sibling.
          const { activities, executionHistory: _history, viewMeta: _vm, ...parent } = handoff
          const packed = snapshotFiles(this.db, parent)
          const linked = this.db
            .prepare(
              `UPDATE runs SET data=? WHERE id=?
            AND json_extract(data, '$.conversation.nextRunId') IS NULL AND archive IS NULL`,
            )
            .run(packed.json, parent.id)
          if (!linked.changes) throw new Error('这项需求已有后续版本。')
          packed.commit()
          saveExecutions(this.db, handoff)
          handoffStamped = this.appendActivities(parent.id, activities)
        }
        const { activities, executionHistory: _history, viewMeta: _vm, ...data } = run
        const packed = snapshotFiles(this.db, data)
        this.db.prepare('INSERT INTO runs(id, data, execution_epoch) VALUES (?, ?, 0)').run(run.id, packed.json)
        packed.commit()
        saveRequirements(this.db, run)
        saveExecutions(this.db, run)
        runStamped = this.appendActivities(run.id, activities)
        if (operation) {
          this.db
            .prepare('INSERT INTO start_requests(operation_id, digest, run_id) VALUES (?, ?, ?)')
            .run(operation.id, operation.digest, run.id)
        }
        this.db.exec('COMMIT')
      } catch (error) {
        this.rollbackQuietly()
        throw error
      }
      for (const { item, seq } of handoffStamped) item.seq = seq
      for (const { item, seq } of runStamped) item.seq = seq
      this.nextViewMeta()
      if (handoff) this.safeEmitRun(handoff.id)
      return { run: createdRun!, created: true }
    })
  }
  recordRepeat(operation: { id: string; digest: string }, run: Run) {
    this.wrapStorage(() => {
      this.db
        .prepare('INSERT INTO start_requests(operation_id, digest, run_id) VALUES (?, ?, ?)')
        .run(operation.id, operation.digest, run.id)
    })
  }
  operationRunId(operationId: string): string | undefined {
    return this.wrapStorage(() => {
      const row = this.db
        .prepare('SELECT run_id FROM start_requests WHERE operation_id=?')
        .get(operationId.toLowerCase())
      if (row) return String(row.run_id)
    })
  }
  queuedIds(): string[] {
    return this.wrapStorage(() =>
      this.db
        .prepare('SELECT run_id FROM pending_runs ORDER BY position')
        .all()
        .map((row) => String(row.run_id)),
    )
  }
  // The claim and queue removal commit together before any model call. Even
  // an exit before the first activity is then treated as an interrupted run.
  // Atomically advance execution_epoch so any prior worker cannot overwrite state.
  claimNext(timeoutMs?: number): Run | undefined {
    const claimedId = this.wrapStorage(() => {
      const now = Date.now()
      const claim = {
        stage: 'planning',
        resumedAt: now,
        updatedAt: now,
        deadlineAt: timeoutMs === undefined ? null : now + timeoutMs,
      }
      const row = this.db
        .prepare(
          `UPDATE runs SET
             execution_epoch = execution_epoch + 1,
             data = json_set(json_patch(data, ?), '$.executionEpoch', execution_epoch + 1)
           WHERE id=(SELECT run_id FROM pending_runs ORDER BY position LIMIT 1)
             AND archive IS NULL AND data->>'stage'='queued'
             AND COALESCE(json_extract(data, '$.restoreContinuity.mode'), '') != 'snapshot'
             AND COALESCE(json_extract(data, '$.restoreContinuity.archived'), 0) != 1
           RETURNING id`,
        )
        .get(JSON.stringify(claim))
      return row ? String(row.id) : undefined
    })
    if (!claimedId) return
    this.nextViewMeta()
    const run = this.get(claimedId)!
    this.safeEmitRun(run.id)
    return run
  }
  // An explicit resume must claim the same paused / failed snapshot the
  // caller checked. Never overwrite a newer attempt or its completed ZIP.
  claimResume(run: Run, stage: Stage, updatedAt: number) {
    if (run.stage !== 'queued' || (stage !== 'paused' && stage !== 'failed')) return false
    const { activities, executionHistory: _history, viewMeta: _vm, ...data } = run
    const stamped = this.wrapStorage(() => {
      this.db.exec('BEGIN IMMEDIATE')
      try {
        const packed = snapshotFiles(this.db, data)
        const result = this.db
          .prepare(
            `UPDATE runs SET
               execution_epoch = execution_epoch + 1,
               data = json_set(?, '$.executionEpoch', execution_epoch + 1)
             WHERE id=? AND archive IS NULL
               AND data->>'stage'=? AND data->>'updatedAt'=? AND data->>'resumable'=1
               AND COALESCE(json_extract(data, '$.restoreContinuity.mode'), '') != 'snapshot'
               AND COALESCE(json_extract(data, '$.restoreContinuity.archived'), 0) != 1`,
          )
          .run(packed.json, run.id, stage, updatedAt)
        if (result.changes) packed.commit()
        const pending = result.changes ? this.appendActivities(run.id, activities) : undefined
        this.db.exec('COMMIT')
        return pending
      } catch (error) {
        this.rollbackQuietly()
        throw error
      }
    })
    if (!stamped) return false
    for (const { item, seq } of stamped) item.seq = seq
    this.nextViewMeta()
    const updated = this.get(run.id)!
    run.executionEpoch = updated.executionEpoch
    this.safeEmitRun(run.id)
    return true
  }
  requirements(run: Run) {
    return this.wrapStorage(() => requirements(this.db, run))
  }
  keepRevision(previous: Run, next: Run) {
    return this.wrapStorage(() => keepRevision(this.db, previous, next))
  }
  nextRevision(projectId: string) {
    return this.wrapStorage(() => {
      const row = this.db
        .prepare(
          `SELECT MAX(coalesce(json_extract(data, '$.conversation.revision'),1)) AS version
        FROM runs WHERE coalesce(data->>'projectId',id)=?`,
        )
        .get(projectId)
      return Number(row?.version ?? 0) + 1
    })
  }
  projectSelection(project: string): Run['projectSelection'] {
    return this.wrapStorage(() => {
      const row = this.db.prepare(`SELECT id, data->>'stage' AS stage, data->>'harness' AS harness,
          data->>'harnessVersion' AS version
        FROM selections JOIN runs ON runs.id=selections.selected WHERE selections.project=?`).get(project)
      if (row) return {
        id: String(row.id), bare: row.stage === 'unchanged',
        harness: (row.harness ?? 'codex') as Run['harness'], harnessVersion: String(row.version),
      }
    })
  }
  list(ids?: readonly string[]): RunSummary[] {
    return this.wrapStorage(() =>
      this.db
        .prepare(
          `SELECT id, coalesce(data->>'projectId',id) AS projectId,
        coalesce(data->>'harness','codex') AS harness,
        data->>'harnessVersion' AS harnessVersion,
        data->>'actorWireApi' AS actorWireApi,
        EXISTS(SELECT 1 FROM selections WHERE selected = runs.id) AS active,
        json_extract(data, '$.conversation.revision') AS revision,
        json_extract(data, '$.conversation.nextRunId') AS nextRunId,
        data->>'title' AS title, data->>'parentId' AS parentId, data->>'stage' AS stage, data->>'mode' AS mode,
        data->>'versionKind' AS versionKind,
        data->>'stoppedWithoutTarget' AS stoppedWithoutTarget,
        data->>'createdAt' AS createdAt, data->>'updatedAt' AS updatedAt
        FROM runs ${ids ? 'WHERE id IN (SELECT value FROM json_each(?))' : ''} ORDER BY rowid DESC`,
        )
        .all(...(ids ? [JSON.stringify(ids)] : []))
        .map(({ revision, nextRunId, actorWireApi, versionKind, stoppedWithoutTarget, ...row }) => ({
          ...row,
          ...(versionKind && { versionKind }),
          ...(stoppedWithoutTarget && { stoppedWithoutTarget: true }),
          ...(actorWireApi && { actorWireApi }),
          active: !!row.active,
          ...(revision && { revision }),
          ...(nextRunId && { nextRunId }),
        })) as unknown as RunSummary[],
    )
  }
  get(id: string, projectId?: string): Run | undefined {
    return this.wrapStorage(() => {
      const row = this.db
        .prepare(
          `SELECT data, execution_epoch, EXISTS(SELECT 1 FROM selections WHERE selected = runs.id) AS active FROM runs
           WHERE id=? AND (? IS NULL OR coalesce(data->>'projectId',id)=?)`,
        )
        .get(id, projectId ?? null, projectId ?? null)
      if (row) {
        const saved = readSnapshot(this.db, id, row.data)
        // A carried message still belongs to its original sender and run.
        // Resolve only direct references, without loading ancestral run payloads.
        const origins = new Map<string, Map<string, number>>()
        for (const message of saved.conversation?.messages ?? []) {
          const origin = message.originRunId ?? message.runId
          if (!origin || origin === id || message.withdrawnAt !== undefined) continue
          let withdrawn = origins.get(origin)
          if (!withdrawn) {
            const rows = this.db.prepare(`SELECT m.value->>'id' AS message_id, m.value->>'withdrawnAt' AS at
              FROM runs r, json_each(r.data,'$.conversation.messages') m
              WHERE r.id=? AND coalesce(r.data->>'projectId',r.id)=? AND m.value->>'runId'=r.id
                AND m.value->>'withdrawnAt' IS NOT NULL`).all(origin, saved.projectId ?? id)
            withdrawn = new Map(rows.map(row => [String(row.message_id), Number(row.at)]))
            origins.set(origin, withdrawn)
          }
          const at = withdrawn.get(message.id)
          if (at !== undefined) message.withdrawnAt = at
        }
        const executionHistory = executions(this.db, id)
        return {
          ...saved,
          executionEpoch: Number(row.execution_epoch ?? saved.executionEpoch ?? 0),
          harness: saved.harness ?? 'codex',
          active: !!row.active,
          activities: this.activities(id),
          ...(executionHistory && { executionHistory }),
        }
      }
    })
  }
  selectionReceipts(id: string): NonNullable<Run['selectionReceipts']> {
    return this.wrapStorage(() =>
      this.db.prepare(`SELECT * FROM selection_receipts WHERE requested=? OR selected=? ORDER BY id`)
        .all(id, id).map(row => ({
          id: Number(row.id), at: Number(row.at), requested: String(row.requested),
          ...(row.archive_sha256 !== null && { archiveSha256: String(row.archive_sha256) }),
          previous: row.previous === null ? null : String(row.previous), selected: String(row.selected), bare: !!row.bare,
        })),
    )
  }
  selectionReview(run: Run, runtime?: Runtime) {
    const target = selectionTarget(run, this)
    if (!target.allowed) return
    const current = this.projectSelection(run.projectId ?? run.id)?.id ?? null
    return selectionReview(run, target, current, this, runtime)
  }
  select(run: Run): Run | undefined {
    const result = this.selectChecked(run, { expectedReview: run.selectionReview?.fingerprint })
    if (!result || 'conflict' in result) return undefined
    return result
  }
  selectChecked(
    run: Run,
    options?: { expectedSelection?: string | null; expectedArchiveSha256?: string; expectedReview?: string },
    runtime?: Runtime,
  ): Run | SelectionConflict | undefined {
    // Check the bytes, permissions, and current project selection under the same lock.
    const selected = this.wrapStorage(() => {
      this.db.exec('BEGIN IMMEDIATE')
      try {
        const outcome = this.selectVerified(run, options, runtime)
        this.db.exec('COMMIT')
        return outcome
      } catch (error) {
        this.rollbackQuietly()
        throw error
      }
    })
    if (!selected || 'conflict' in selected) return selected
    if (selected.changed) {
      this.nextViewMeta()
      this.safeEmitRun(selected.version.id)
      if (selected.version.id !== run.id) this.safeEmitRun(run.id)
    }
    return selected.version
  }
  private selectVerified(
    request: Run,
    options?: { expectedSelection?: string | null; expectedArchiveSha256?: string; expectedReview?: string },
    runtime?: Runtime,
  ): { version: Run; changed: boolean } | SelectionConflict | undefined {
    const project = request.projectId ?? request.id
    const run = this.get(request.id, project)
    if (!run || run.stage !== request.stage || run.versionKind !== request.versionKind ||
        run.selectedAttempt !== request.selectedAttempt || run.baselineId !== request.baselineId) return
    const target = selectionTarget(run, this)
    const currentRow = this.db.prepare('SELECT selected FROM selections WHERE project=?').get(project)
    const currentSelection = currentRow ? String(currentRow.selected) : null
    if (!target.allowed) {
      if (!target.selected) return
      return {
        conflict: true,
        reason: target.reason,
        currentSelection,
        targetId: target.selected.id,
        targetArchiveSha256: target.selected.delivery?.archiveSha256,
      }
    }
    const { selected, bare } = target
    // A lost reply can be retried while this same choice is current. Verify
    // the original facts again, including changes to the target's constraints.
    if (currentSelection === selected.id && options?.expectedReview) {
      const last = this.db.prepare('SELECT * FROM selection_receipts WHERE selected=? ORDER BY id DESC LIMIT 1').get(selected.id)
      if (last?.requested === request.id && last.review_digest === options.expectedReview &&
          (options.expectedSelection === undefined || options.expectedSelection === last.previous) &&
          (options.expectedArchiveSha256 === undefined || options.expectedArchiveSha256 === selected.delivery?.archiveSha256)) {
        const prior = last.previous === null ? null : String(last.previous)
        if (selectionReview(run, target, prior, this, runtime).fingerprint === options.expectedReview)
          return { version: selected, changed: false }
      }
    }
    if (options?.expectedSelection !== undefined && currentSelection !== options.expectedSelection) {
      return {
        conflict: true,
        reason: `项目当前选用版本已变化（当前选用：${currentSelection ?? '无'}，预期：${options.expectedSelection ?? '无'}，本次目标：${selected.id}），请刷新核对差异后再确认选用。`,
        currentSelection,
        targetId: selected.id,
        targetArchiveSha256: selected.delivery?.archiveSha256,
      }
    }
    if (options?.expectedSelection === undefined && currentSelection !== null && currentSelection !== selected.id) {
      return {
        conflict: true,
        reason: '项目当前已选用版本 ' + currentSelection + '，覆盖选用须传入 expectedSelection 确认差异。',
        currentSelection,
        targetId: selected.id,
        targetArchiveSha256: selected.delivery?.archiveSha256,
      }
    }
    if (options?.expectedArchiveSha256 !== undefined && selected.delivery?.archiveSha256 !== options.expectedArchiveSha256) {
      return {
        conflict: true,
        reason: '目标版本的交付包摘要与确认时不一致，请刷新后再确认选用。',
        currentSelection,
        targetId: selected.id,
        targetArchiveSha256: selected.delivery?.archiveSha256,
      }
    }
    const review = selectionReview(run, target, currentSelection, this, runtime)
    if (!options?.expectedReview || options.expectedReview !== review.fingerprint) {
      return {
        conflict: true,
        reason: '请核对当前选用、受测版本和可见限制，再按最新 selectionReview.fingerprint 选用。',
        currentSelection, targetId: selected.id, targetArchiveSha256: review.archiveSha256,
      }
    }
    if (currentSelection === selected.id) return { version: selected, changed: false }
    this.db.prepare(`INSERT INTO selection_receipts(at,requested,previous,selected,bare,archive_sha256,review_digest)
      VALUES(?,?,?,?,?,?,?)`)
      .run(Date.now(), run.id, currentSelection, selected.id, Number(bare), review.archiveSha256 ?? null, options.expectedReview)
    this.db
      .prepare(
        'INSERT INTO selections VALUES(?,?) ON CONFLICT(project) DO UPDATE SET selected=excluded.selected',
      )
      .run(project, selected.id)
    return { version: this.get(selected.id)!, changed: true }
  }
  usedForDevelopment(projectId: string, prompt: string, files?: FileTask) {
    // A job can expose its initial trial before recording a comparison.
    const key = caseKey(prompt, files)
    for (const row of this.developmentInputs(projectId))
      if (row.prompt === prompt && matchesPrior(key, prompt, files, parseFiles(this.db, row.id, row.files))) return true
    return false
  }
  private developmentInputs(projectId: string, except: string | null = null) {
    return this.db
      .prepare(
        `WITH project AS (SELECT id, data FROM runs WHERE coalesce(data->>'projectId',id)=? AND id IS NOT ?),
          cases AS (
            SELECT p.id, c.value AS row FROM project p,json_each(p.data,'$.comparisons') c
            UNION ALL SELECT p.id, c.value FROM project p,json_each(p.data,'$.unmeasuredProbes') c
            UNION ALL SELECT p.id, c.value FROM project p,json_each(p.data,'$.publicObservations') c
          )
          SELECT id, data->>'trial' AS prompt,data->'fileTask' AS files FROM project
          UNION ALL SELECT p.id, c.value->'case'->>'prompt',c.value->'case'->'fileTask'
            FROM project p,json_each(p.data,'$.developmentCases') c
            WHERE c.value->>'id' IN (SELECT value FROM json_each(p.data,'$.developmentInputIds'))
          UNION ALL SELECT id, row->'check'->>'prompt',row->'check'->'fileTask' FROM cases
            WHERE row->>'kind'='development'`,
      )
      .iterate(projectId, except)
  }
  previouslyChecked(projectId: string, prompt: string, files?: FileTask) {
    const key = caseKey(prompt, files)
    for (const row of this.reviewedInputs(projectId))
      if (row.prompt === prompt && matchesPrior(key, prompt, files, parseFiles(this.db, row.id, row.files))) return true
    return false
  }
  private reviewedInputs(projectId: string, except: string | null = null) {
    // A sealed answer stays in the workspace. Its duration is committed only
    // after the corresponding actor has submitted, including a 0 ms response.
    return this.db
      .prepare(
        `SELECT r.id, c.value->'check'->>'prompt' AS prompt, c.value->'check'->'fileTask' AS files
         FROM runs r, json_each(r.data,'$.comparisons') AS c
         WHERE coalesce(r.data->>'projectId',r.id)=? AND r.id IS NOT ?
         AND c.value->>'kind'='validation'
         AND (c.value->>'original' IS NOT NULL OR c.value->>'candidate' IS NOT NULL
           OR c.value->>'originalVerdict' IS NOT NULL OR c.value->>'candidateVerdict' IS NOT NULL
           OR c.value->>'$.seal.durations.original' IS NOT NULL OR c.value->>'$.seal.durations.candidate' IS NOT NULL)`,
      )
      .iterate(projectId, except)
  }
  // Freeze a classification at reservation. Later work in the same project
  // must not rewrite older reports or expose the earlier file contents.
  priorMaterials(projectId: string, except: string) {
    const prior = new PriorMaterials()
    for (const row of this.reviewedInputs(projectId, except))
      prior.remember(parseFiles(this.db, row.id, row.files), 'review')
    for (const row of this.developmentInputs(projectId, except))
      prior.remember(parseFiles(this.db, row.id, row.files), 'development')
    return prior
  }
  componentLicense(component: string): LicenseReview | undefined {
    return this.wrapStorage(() => {
      const row = this.db.prepare('SELECT data FROM component_licenses WHERE component=? ORDER BY id DESC LIMIT 1').get(component)
      return row && JSON.parse(String(row.data))
    })
  }
  recordComponentLicense(component: string, review: LicenseReview) {
    this.wrapStorage(() => {
      this.db.prepare('INSERT INTO component_licenses(component,data) VALUES(?,?)').run(component, JSON.stringify(review))
    })
    this.notifyAuthChange()
  }
  discoverySettings(): DiscoverySettings | undefined {
    return this.wrapStorage(() => {
      const row = this.db.prepare('SELECT data FROM discovery_settings WHERE id=1').get()
      return row && JSON.parse(String(row.data))
    })
  }
  saveDiscoverySettings(settings: DiscoverySettings) {
    this.wrapStorage(() => {
      this.db.prepare('INSERT OR REPLACE INTO discovery_settings VALUES(1,?)').run(JSON.stringify(settings))
    })
  }
  // Write immutable components before recording their references. After a
  // crash only IDs present in the committed run snapshot can be restored.
  storeComponents(runId: string, skills: Skill[], originals?: ReadonlyMap<string, ComponentOriginals>) {
    this.wrapStorage(() => {
      const get = this.db.prepare('SELECT skill FROM run_components WHERE run_id=? AND catalog_id=?')
      const insert = this.db.prepare('INSERT INTO run_components(run_id,catalog_id,skill) VALUES(?,?,?)')
      this.db.exec('BEGIN IMMEDIATE')
      try {
        for (const skill of skills) {
          const id = skill.origin?.id
          if (!id) throw new Error('临时组件缺少可核对的来源。')
          const data = JSON.stringify(skill)
          const prior = get.get(runId, id)
          if (!prior) {
            insert.run(runId, id, data)
            continue
          }
          // Include attribution and version metadata, even when the deployed
          // bytes are unchanged. JSON key order is immaterial on replay.
          if (prior.skill !== data && !isDeepStrictEqual(JSON.parse(String(prior.skill)), JSON.parse(data)))
            throw new Error('本次运行已保存相同 ID 的不同组件，请核对来源和版本。')
        }
        // Installed bytes already have an immutable copy in skill. Shared
        // originals and archived files are stored once per run and digest.
        for (const [id, source] of originals ?? []) {
          const skill = this.savedComponent(runId, id)
          if (!skill) throw new Error('未找到原件对应的组件版本。')
          const { subdir, inventory, archive = {} } = structuredClone(source)
          verifyInventory(skill, inventory, archive)
          const previous = this.savedOriginals(runId, id)
          if (previous) {
            if (subdir !== previous.subdir || previous.inventory.files.length !== inventory.files.length)
              throw new Error('同一固定版本的组件原件发生变化。')
            for (const [index, file] of previous.inventory.files.entries()) {
              const next = inventory.files[index]
              if (isDeepStrictEqual(file, next)) continue
              if (file.path !== next.path || file.sourcePath !== next.sourcePath || file.action === 'install' ||
                  next.action === 'install' || (file.sha256 && next.sha256 && file.sha256 !== next.sha256))
                throw new Error('同一固定版本的组件原件发生变化。')
              if (file.sha256 && !next.sha256) {
                inventory.files[index] = file
                archive[file.path] = previous.archive![file.path]
              }
            }
            const additions = new Map(inventory.related?.map(file => [file.path, file]))
            for (const file of previous.inventory.related ?? []) {
              const next = additions.get(file.path)
              if (file.sha256 && next?.sha256 && file.sha256 !== next.sha256)
                throw new Error('同一固定版本的共享文件发生变化。')
              if (!next || (file.sha256 && !next.sha256)) {
                additions.set(file.path, file)
                if (file.sha256) archive['/' + file.path] = previous.archive!['/' + file.path]
              }
            }
            if (additions.size) inventory.related = [...additions.values()]
          }
          const store = this.db.prepare('INSERT OR IGNORE INTO run_component_files VALUES(?,?,?)')
          for (const { file, key } of archivedFiles(inventory))
            store.run(runId, file.sha256!, Buffer.from(archive[key], 'base64'))
          this.db.prepare('UPDATE run_components SET originals=? WHERE run_id=? AND catalog_id=?')
            .run(JSON.stringify({ subdir, inventory }), runId, id)
        }
        this.db.exec('COMMIT')
      } catch (error) {
        this.rollbackQuietly()
        throw error
      }
    })
  }
  // Viewing a published component pins a copy for independent review. Only
  // explicit discoveries may be installed from this store after a restart.
  savedComponent(runId: string, catalogId: string): Skill | undefined {
    return this.wrapStorage(() => {
      const row = this.db
        .prepare('SELECT skill FROM run_components WHERE run_id=? AND catalog_id=?')
        .get(runId, catalogId)
      if (!row) return undefined
      const skill = JSON.parse(String(row.skill))
      if (skill?.origin?.id !== catalogId) throw new Error('已保存的插件来源与运行记录不一致。')
      return skill
    })
  }
  savedOriginals(runId: string, catalogId: string): ComponentOriginals | undefined {
    return this.wrapStorage(() => {
      const row = this.db.prepare('SELECT originals FROM run_components WHERE run_id=? AND catalog_id=?').get(runId, catalogId)
      if (!row?.originals) return
      return readOriginalFiles(this.db, runId, row.originals)
    })
  }
  loadedComponents(run: Run): Skill[] {
    return (run.discoveries ?? []).map(({ catalogId }) => {
      const skill = this.savedComponent(run.id, catalogId)
      if (!skill) throw new Error('本次运行已导入的插件缺失，请核对运行数据库。')
      return skill
    })
  }
  archive(id: string, expectedSha256?: string): Buffer | undefined {
    return this.wrapStorage(() => {
      const row = this.db
        .prepare(
          `SELECT archive, sha256, data->>'$.delivery.archiveSha256' AS tested
          FROM runs JOIN delivery_archives ON run_id=id
          WHERE id=? AND data->>'stage'='ready'`,
        )
        .get(id)
      if (!row || !(row.archive instanceof Uint8Array) || !row.archive.length) return
      if (expectedSha256 !== undefined && expectedSha256 !== row.sha256) return
      if (row.tested != null && row.tested !== row.sha256) return
      if (createHash('sha256').update(row.archive).digest('hex') === row.sha256) return Buffer.from(row.archive)
    })
  }
  private persistRunInTx(
    run: Run,
    archive?: Uint8Array,
    expectedEpoch?: number,
    options?: { bumpEpoch?: boolean; workerWrite?: boolean },
  ): { epoch: number; stamped: { item: Activity; seq: number }[] } {
    if ((run.stage === 'ready') !== Boolean(archive?.length)) throw new Error('交付包与记录不匹配')
    const existing = this.db.prepare('SELECT data, execution_epoch FROM runs WHERE id=?').get(run.id)
    const currentEpoch = existing ? Number(existing.execution_epoch ?? 0) : 0
    if (expectedEpoch !== undefined && existing && currentEpoch !== expectedEpoch) {
      throw new StaleEpochError()
    }
    let effectiveRun = run
    if (options?.workerWrite && existing) {
      const existingRun = readSnapshot(this.db, run.id, existing.data)
      if (
        existingRun.stage === 'cancelled' ||
        existingRun.stage === 'ready' ||
        existingRun.stage === 'unchanged' ||
        (existingRun.stage === 'paused' && currentEpoch > 0)
      ) {
        throw new StaleEpochError()
      }
      effectiveRun = mergeLiveControlFields(run, existingRun)
    }
    const {
      activities: _effectiveActivities,
      executionHistory: _history,
      viewMeta: _vm,
      ...data
    } = effectiveRun
    const stored = this.db.prepare('SELECT sha256 FROM delivery_archives WHERE run_id=?').get(run.id)
    const digest = archive && createHash('sha256').update(archive).digest('hex')
    if (
      (stored && stored.sha256 !== digest) ||
      (archive && effectiveRun.delivery?.archiveSha256 && effectiveRun.delivery.archiveSha256 !== digest)
    )
      throw new Error('交付包与已验证的内容不匹配。')
    const nextEpoch = existing
      ? currentEpoch + (options?.bumpEpoch ? 1 : 0)
      : (effectiveRun.executionEpoch ?? 0)
    const packed = snapshotFiles(this.db, { ...data, executionEpoch: nextEpoch })
    this.db
      .prepare(
        `INSERT INTO runs(id, data, archive, execution_epoch) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET
      data=excluded.data, archive=excluded.archive, execution_epoch=excluded.execution_epoch`,
      )
      .run(run.id, packed.json, archive ?? null, nextEpoch)
    packed.commit()
    if (digest && !stored) this.db.prepare('INSERT INTO delivery_archives VALUES(?,?)').run(run.id, digest)
    saveExecutions(this.db, run)
    const stamped = this.appendActivities(run.id, run.activities)
    return { epoch: nextEpoch, stamped }
  }
  mutateRun<T>(
    id: string,
    fn: (latest: Run) => { result: T; persist?: boolean; archive?: Uint8Array },
    options?: { expectedEpoch?: number; authChanged?: boolean | 'global'; bumpEpoch?: boolean },
  ): T {
    const { result, persisted, stamped } = this.wrapStorage(() => {
      this.db.exec('BEGIN IMMEDIATE')
      let outResult!: T
      let didPersist = false
      let outStamped: { item: Activity; seq: number }[] = []
      try {
        const latest = this.get(id)
        if (!latest) throw new Error('运行不存在')
        if (options?.expectedEpoch !== undefined && latest.executionEpoch !== options.expectedEpoch) {
          throw new StaleEpochError()
        }
        const outcome = fn(latest)
        outResult = outcome.result
        if (outcome.persist !== false) {
          const archive =
            outcome.archive !== undefined
              ? outcome.archive
              : latest.stage === 'ready'
                ? this.archive(id)
                : undefined
          const saved = this.persistRunInTx(latest, archive, options?.expectedEpoch, {
            bumpEpoch: options?.bumpEpoch,
            workerWrite: false,
          })
          latest.executionEpoch = saved.epoch
          outStamped = saved.stamped
          didPersist = true
        }
        this.db.exec('COMMIT')
        return { result: outResult, persisted: didPersist, stamped: outStamped }
      } catch (error) {
        this.rollbackQuietly()
        throw error
      }
    })
    for (const { item, seq } of stamped) item.seq = seq
    if (persisted) {
      this.postCommitNotify(id, options?.authChanged)
    }
    return result
  }
  put(
    run: Run,
    archive?: Uint8Array,
    expectedEpoch?: number,
    options?: { authChanged?: boolean | 'global' },
  ) {
    if ((run.stage === 'ready') !== Boolean(archive?.length)) throw new Error('交付包与记录不匹配')
    const { epoch, stamped } = this.wrapStorage(() => {
      this.db.exec('BEGIN IMMEDIATE')
      try {
        const saved = this.persistRunInTx(run, archive, expectedEpoch, {
          workerWrite: expectedEpoch !== undefined,
        })
        this.db.exec('COMMIT')
        return saved
      } catch (error) {
        this.rollbackQuietly()
        throw error
      }
    })
    run.executionEpoch = epoch
    for (const { item, seq } of stamped) item.seq = seq
    this.postCommitNotify(run.id, options?.authChanged)
  }
  watch(id: string, fn: (run: Run) => void) {
    this.updates.on(id, fn)
    return () => {
      this.updates.off(id, fn)
    }
  }
  close() {
    this.db.close()
    if (this.transient) rmSync(this.environmentRoot, { recursive: true, force: true })
  }
}

function parseFiles(db: DatabaseSync, id: unknown, raw: unknown): FileTask | undefined {
  return typeof raw === 'string' ? readSnapshot<FileTask>(db, String(id), raw) : undefined
}

// Missing file bodies cannot erase a recorded exposure. Only an exact match
// of paths, bytes and other input conditions counts. This never repairs a file.
export function matchesPrior(key: string, prompt: string, current?: FileTask, prior?: FileTask) {
  const known = ifFilesAvailable(() => caseKey(prompt, prior))
  if (known !== undefined) return key === known
  if (!current || !prior || Object.keys(current.inputs).length !== Object.keys(prior.inputs).length) return false
  if (caseKey(prompt, { ...current, inputs: {} }) !== caseKey(prompt, { ...prior, inputs: {} })) return false
  return Object.keys(prior.inputs).every(name => {
    if (!Object.hasOwn(current.inputs, name)) return false
    const body = ifFilesAvailable(() => prior.inputs[name])
    if (body !== undefined) return inputDigest(body, prior.encodings?.[name]) === inputDigest(current.inputs[name], current.encodings?.[name])
    const hash = deferredFileHash(prior.inputs, name)
    return !!hash && storedInputKeys(current, name).includes((prior.encodings?.[name] ?? 'utf8') + ':' + hash)
  })
}

// Identify the original input. A review decides whether different inputs
// exercise the same behavior. Expected outputs never create a new case.
export function caseKey(prompt: string, files?: FileTask) {
  return canonicalInputKey(prompt, files, { encodeInput: inputDigest, encodeService: digest })
}

export function recordActiveTime(run: Run, at: number) {
  if (run.resumedAt !== undefined) {
    run.elapsedMs = (run.elapsedMs ?? 0) + Math.max(0, at - run.resumedAt)
    delete run.resumedAt
  }
}

export function stopClock(run: Run, at: number) {
  // A requirements revision can close the parent before its actor exits.
  // The durable terminal snapshot must not advertise a live execution.
  interruptOpenExecutions(run, at, '本轮执行已中断，未收到终态。再次执行前请先核实外部操作的结果。')
  interruptTrialJobs(run, at)
  recordActiveTime(run, at)
  delete run.deadlineAt
  for (const job of run.researchJobs ?? [])
    if (job.status === 'running') {
      job.status = 'cancelled'
      job.endedAt = at
    }
  for (const step of run.steps ?? [])
    if (!step.endedAt) {
      step.endedAt = at
      step.outcome = 'interrupted'
      step.result = '执行中断'
    }
}

export function normalize(text: string) {
  return text.normalize('NFKC').replace(/\s+/gu, ' ').trim()
}
