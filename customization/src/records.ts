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
import type { DeliverySupplement } from './delivery-contract.ts'
import type { DiscoverySettings } from './discovery-contract.ts'
import type { Activity, Comparison, ManualRegrade, Run, RunSummary, Stage, FileTask, Skill } from '../contract.ts'
import type {
  OutboundPolicy,
  RestoreContinuity,
  SharedUserOriginalRecord,
  UserVerificationCaseRecord,
  UserVerificationReport,
  ViewMeta,
} from './material-groups.ts'
import type { ProjectMessage } from './project-contract.ts'
import { inputMaterials } from './field/input-history.ts'
import { inputDigest } from './file-content.ts'
import { failedInstallationChecks } from './delivery-report.ts'
import { mergeProjectMessage } from './conversation.ts'
import { canSelectForProject, isSnapshotArchived } from './controls.ts'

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

export type ScopedRegradeRequestStatus = 'started' | 'completed' | 'failed' | 'unknown'

export interface ScopedRegradeRequestRecord<T = unknown> {
  operationId: string
  runId: string
  digest: string
  status: ScopedRegradeRequestStatus
  result?: T
  error?: string
  updatedAt: number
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
  const revGen = Math.max(existing.revocationGeneration ?? 0, merged.revocationGeneration ?? 0)
  if (revGen > 0) merged.revocationGeneration = revGen
  if (existing.opinionRevisions?.length) {
    const byId = new Map(existing.opinionRevisions.map((item) => [item.id, structuredClone(item)]))
    for (const item of merged.opinionRevisions ?? []) {
      if (!byId.has(item.id)) byId.set(item.id, structuredClone(item))
    }
    merged.opinionRevisions = [...byId.values()]
  }
  if (
    existing.regradeSuspension &&
    (!merged.regradeSuspension ||
      (existing.regradeSuspension.at ?? 0) >= (merged.regradeSuspension.at ?? 0))
  ) {
    merged.regradeSuspension = structuredClone(existing.regradeSuspension)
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
        const shared = [...new Set([...(live.sharedCaseIds ?? []), ...(group.sharedCaseIds ?? [])])]
        const revoked = live.revokedAt !== undefined || group.revokedAt !== undefined
        const useLiveRevocation =
          live.revokedAt !== undefined &&
          (group.revokedAt === undefined || live.revokedAt >= group.revokedAt)
        return {
          ...structuredClone(group),
          allowOutboundSearch: revoked ? false : group.allowOutboundSearch && live.allowOutboundSearch,
          allowDistribution: revoked ? false : group.allowDistribution && live.allowDistribution,
          ...(shared.length ? { sharedCaseIds: shared } : {}),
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
  if (existing.sharedUserMaterials?.length) {
    const byId = new Map(existing.sharedUserMaterials.map((item) => [item.id, structuredClone(item)]))
    for (const item of merged.sharedUserMaterials ?? []) {
      if (!byId.has(item.id)) byId.set(item.id, structuredClone(item))
    }
    merged.sharedUserMaterials = [...byId.values()]
  }
  if (existing.developmentCases?.length) {
    const existingShared = existing.developmentCases.filter((item) => item.sharedFromUserVerification)
    if (existingShared.length) {
      const list = merged.developmentCases ? merged.developmentCases.map((item) => structuredClone(item)) : []
      const seenIds = new Set(list.map((item) => item.id))
      for (const item of existingShared) {
        if (!seenIds.has(item.id)) {
          list.push(structuredClone(item))
          seenIds.add(item.id)
        }
      }
      merged.developmentCases = list
    }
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
    const cutoff =
      cur?.closingCutoffSequence !== undefined && inc?.closingCutoffSequence !== undefined
        ? Math.min(cur.closingCutoffSequence, inc.closingCutoffSequence)
        : cur?.closingCutoffSequence ?? inc?.closingCutoffSequence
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

// Attach a manual report to one published pair of answers, never to a new
// measurement that happens to occupy the same position in a restored run.
// Hash only immutable sealed comparison inputs and answers so scoped regrading
// of the same sealed answers preserves previously saved manual regrade receipts.
function publicDigest(run: Run, comparison: number) {
  if (run.stage !== 'ready' && run.stage !== 'unchanged') return
  const row = run.comparisons?.[comparison - 1]
  if (row?.kind !== 'development') return
  const sealed = {
    kind: row.kind,
    source: row.source,
    publicCase: row.publicCase,
    executionIds: row.executionIds,
    check: {
      prompt: row.check.prompt,
      expected: row.check.expected,
      match: row.check.match,
      fileTask: row.check.fileTask,
    },
    original: row.original,
    candidate: row.candidate,
  }
  return createHash('sha256').update(JSON.stringify(sealed)).digest('hex')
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
      CREATE TABLE run_components(
        run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        catalog_id TEXT NOT NULL, skill TEXT NOT NULL,
        PRIMARY KEY (run_id, catalog_id)
      ) STRICT;
      CREATE TABLE run_activities(
        run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        position INTEGER NOT NULL, data TEXT NOT NULL,
        PRIMARY KEY (run_id, position)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS manual_regrades(
        id INTEGER PRIMARY KEY,
        run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        comparison INTEGER NOT NULL CHECK(comparison > 0),
        digest TEXT NOT NULL, data TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS manual_regrades_run ON manual_regrades(run_id, id);
      CREATE TABLE delivery_archives(
        run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
        sha256 TEXT NOT NULL
      ) STRICT;
      ${projectSchema}
      CREATE TABLE IF NOT EXISTS manual_regrade_requests(
        operation_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        comparison INTEGER NOT NULL CHECK(comparison > 0),
        row_digest TEXT NOT NULL, input_digest TEXT NOT NULL, started_at INTEGER NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('started','completed','unknown','failed')),
        receipt INTEGER UNIQUE REFERENCES manual_regrades(id),
        CHECK((state='completed') = (receipt IS NOT NULL))
      ) STRICT;
      ${plannerSchema}
      CREATE TABLE IF NOT EXISTS delivery_supplements(
        id INTEGER PRIMARY KEY,
        run_id TEXT NOT NULL REFERENCES delivery_archives(run_id) ON DELETE CASCADE,
        sha256 TEXT NOT NULL, data TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS delivery_supplements_run ON delivery_supplements(run_id,sha256,id);
      CREATE TABLE IF NOT EXISTS selection_receipts(
        id INTEGER PRIMARY KEY, at INTEGER NOT NULL,
        requested TEXT NOT NULL REFERENCES runs(id), previous TEXT REFERENCES runs(id),
        selected TEXT NOT NULL REFERENCES runs(id), bare INTEGER NOT NULL CHECK(bare IN (0,1))
      ) STRICT;
      CREATE INDEX IF NOT EXISTS selections_requested ON selection_receipts(requested);
      CREATE INDEX IF NOT EXISTS selections_selected ON selection_receipts(selected);
      CREATE TABLE IF NOT EXISTS user_verification_cases(
        run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        case_id TEXT NOT NULL,
        group_id TEXT NOT NULL,
        position INTEGER NOT NULL,
        mandatory INTEGER NOT NULL CHECK(mandatory IN (0,1)),
        data TEXT NOT NULL,
        PRIMARY KEY (run_id, case_id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS user_verification_results(
        run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
        data TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS user_verification_executions(
        run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        case_id TEXT NOT NULL,
        side TEXT NOT NULL,
        target_key TEXT NOT NULL,
        execution_id TEXT NOT NULL,
        data TEXT NOT NULL,
        PRIMARY KEY (run_id, case_id, side, target_key)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS service_controls(
        id INTEGER PRIMARY KEY CHECK(id=1),
        data TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS restore_state(
        id INTEGER PRIMARY KEY CHECK(id=1),
        data TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS shared_user_originals(
        share_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        source_run_id TEXT NOT NULL,
        group_id TEXT NOT NULL,
        case_id TEXT NOT NULL,
        data TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS scoped_regrade_requests(
        operation_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        digest TEXT NOT NULL,
        status TEXT NOT NULL,
        result TEXT,
        error TEXT,
        updated_at INTEGER NOT NULL,
        FOREIGN KEY(run_id) REFERENCES runs(id) ON DELETE CASCADE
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
        delete run.decision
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
  saveUserVerificationCases(runId: string, cases: UserVerificationCaseRecord[]) {
    if (!cases.length) return
    this.wrapStorage(() => {
      const insert = this.db.prepare(
        'INSERT OR REPLACE INTO user_verification_cases(run_id, case_id, group_id, position, mandatory, data) VALUES(?,?,?,?,?,?)',
      )
      this.db.exec('BEGIN IMMEDIATE')
      try {
        for (const item of cases) {
          insert.run(runId, item.id, item.groupId, item.index, Number(item.mandatory), JSON.stringify(item))
        }
        this.db.exec('COMMIT')
      } catch (error) {
        this.rollbackQuietly()
        throw error
      }
    })
  }
  userVerificationCases(runId: string): UserVerificationCaseRecord[] {
    return this.wrapStorage(() =>
      this.db
        .prepare('SELECT data FROM user_verification_cases WHERE run_id=? ORDER BY position')
        .all(runId)
        .map((row) => JSON.parse(String(row.data)) as UserVerificationCaseRecord),
    )
  }
  saveUserVerificationReport(runId: string, report: UserVerificationReport) {
    this.wrapStorage(() => {
      this.db
        .prepare('INSERT OR REPLACE INTO user_verification_results(run_id, data) VALUES(?, ?)')
        .run(runId, JSON.stringify(report))
    })
    this.postCommitNotify(runId)
  }
  userVerificationReport(runId: string): UserVerificationReport | undefined {
    return this.wrapStorage(() => {
      const row = this.db.prepare('SELECT data FROM user_verification_results WHERE run_id=?').get(runId)
      return row ? (JSON.parse(String(row.data)) as UserVerificationReport) : undefined
    })
  }
  userVerificationExecution(
    runId: string,
    caseId: string,
    side: 'original' | 'candidate',
    targetKey: string,
  ): import('./project-contract.ts').Execution | undefined {
    return this.wrapStorage(() => {
      const row = this.db
        .prepare('SELECT data FROM user_verification_executions WHERE run_id=? AND case_id=? AND side=? AND target_key=?')
        .get(runId, caseId, side, targetKey)
      return row ? (JSON.parse(String(row.data)) as import('./project-contract.ts').Execution) : undefined
    })
  }
  saveUserVerificationExecution(
    runId: string,
    caseId: string,
    side: 'original' | 'candidate',
    targetKey: string,
    ticket: import('./project-contract.ts').Execution,
  ) {
    this.wrapStorage(() => {
      this.db
        .prepare(
          'INSERT OR REPLACE INTO user_verification_executions(run_id, case_id, side, target_key, execution_id, data) VALUES(?,?,?,?,?,?)',
        )
        .run(runId, caseId, side, targetKey, ticket.id, JSON.stringify(ticket))
    })
  }
  saveSharedOriginal(record: SharedUserOriginalRecord, runId = record.sourceRunId): void {
    this.wrapStorage(() => {
      this.db
        .prepare(
          `INSERT OR REPLACE INTO shared_user_originals(share_id, run_id, source_run_id, group_id, case_id, data)
           VALUES(?, ?, ?, ?, ?, ?)`,
        )
        .run(record.shareId, runId, record.sourceRunId, record.groupId, record.caseId, JSON.stringify(record))
    })
  }
  sharedOriginal(shareId: string): SharedUserOriginalRecord | undefined {
    return this.wrapStorage(() => {
      const row = this.db
        .prepare('SELECT data FROM shared_user_originals WHERE share_id=?')
        .get(shareId)
      return row ? (JSON.parse(String(row.data)) as SharedUserOriginalRecord) : undefined
    })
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
    userCases?: UserVerificationCaseRecord[] | (() => UserVerificationCaseRecord[]),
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
          const { activities, executionHistory: _history, userVerification: _uv, viewMeta: _vm, ...parent } = handoff
          const linked = this.db
            .prepare(
              `UPDATE runs SET data=? WHERE id=?
            AND json_extract(data, '$.conversation.nextRunId') IS NULL AND archive IS NULL`,
            )
            .run(JSON.stringify(parent), parent.id)
          if (!linked.changes) throw new Error('这项需求已有后续版本。')
          saveExecutions(this.db, handoff)
          handoffStamped = this.appendActivities(parent.id, activities)
        }
        const { activities, executionHistory: _history, userVerification: _uv, viewMeta: _vm, ...data } = run
        this.db.prepare('INSERT INTO runs(id, data, execution_epoch) VALUES (?, ?, 0)').run(run.id, JSON.stringify(data))
        saveRequirements(this.db, run)
        saveExecutions(this.db, run)
        runStamped = this.appendActivities(run.id, activities)
        const resolvedCases = typeof userCases === 'function' ? userCases() : userCases
        if (resolvedCases?.length) {
          const insertCase = this.db.prepare(
            'INSERT INTO user_verification_cases(run_id, case_id, group_id, position, mandatory, data) VALUES(?,?,?,?,?,?)',
          )
          for (const item of resolvedCases) {
            insertCase.run(run.id, item.id, item.groupId, item.index, Number(item.mandatory), JSON.stringify(item))
          }
        }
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
    const { activities, executionHistory: _history, userVerification: _uv, viewMeta: _vm, ...data } = run
    const stamped = this.wrapStorage(() => {
      this.db.exec('BEGIN IMMEDIATE')
      try {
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
          .run(JSON.stringify(data), run.id, stage, updatedAt)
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
  list(): RunSummary[] {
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
        data->>'createdAt' AS createdAt, data->>'updatedAt' AS updatedAt
        FROM runs ORDER BY rowid DESC`,
        )
        .all()
        .map(({ revision, nextRunId, actorWireApi, versionKind, ...row }) => ({
          ...row,
          ...(versionKind && { versionKind }),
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
        const saved: Run = JSON.parse(row.data as string)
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
  // Commit the intent before entering any grader. A started operation with
  // no live owner is ambiguous after a crash and must never be reclaimed.
  beginRegrade(run: Run, comparison: number, operationId: string, inputDigest: string) {
    const row = publicDigest(run, comparison)
    if (!row) throw new Error('该项复评没有可核对的原始记录。')
    return this.wrapStorage(() =>
      !!this.db
        .prepare(
          `
        INSERT INTO manual_regrade_requests
          (operation_id,run_id,comparison,row_digest,input_digest,started_at,state)
        VALUES(?,?,?,?,?,?,'started') ON CONFLICT(operation_id) DO NOTHING
      `,
        )
        .run(operationId, run.id, comparison, row, inputDigest, Date.now()).changes,
    )
  }
  regradeRequest(run: Run, operationId: string, inputDigest?: string) {
    return this.wrapStorage(() => {
      const row = this.db
        .prepare(
          `
        SELECT q.run_id,q.comparison,q.row_digest,q.input_digest,q.state,q.receipt,r.data
        FROM manual_regrade_requests q LEFT JOIN manual_regrades r ON
          r.id=q.receipt AND r.run_id=q.run_id AND r.comparison=q.comparison AND r.digest=q.row_digest
        WHERE q.operation_id=?
      `,
        )
        .get(operationId)
      if (!row) return
      const comparison = Number(row.comparison)
      if (row.run_id !== run.id && inputDigest === undefined) return
      if (
        row.run_id !== run.id ||
        row.row_digest !== publicDigest(run, comparison) ||
        (inputDigest !== undefined && inputDigest !== row.input_digest)
      )
        return 'conflict'
      if (row.state === 'started' || row.state === 'failed') return row.state
      if (row.state !== 'completed' || typeof row.data !== 'string') return 'unknown'
      const report: ManualRegrade = { ...JSON.parse(row.data), id: Number(row.receipt), comparison }
      return report
    })
  }
  stopRegrade(operationId: string, state: 'failed' | 'unknown') {
    this.wrapStorage(() => {
      this.db
        .prepare("UPDATE manual_regrade_requests SET state=? WHERE operation_id=? AND state='started'")
        .run(state, operationId)
    })
  }
  // Durable intent & receipt persistence for scoped shared-criterion regrade requests.
  beginScopedRegrade(opId: string, runId: string, digestValue: string): boolean {
    return this.wrapStorage(() =>
      Boolean(
        this.db
          .prepare(
            `INSERT INTO scoped_regrade_requests(operation_id, run_id, digest, status, result, error, updated_at)
             VALUES(?, ?, ?, 'started', NULL, NULL, ?)
             ON CONFLICT(operation_id) DO NOTHING`,
          )
          .run(opId.toLowerCase(), runId, digestValue, Date.now()).changes,
      ),
    )
  }
  finishScopedRegrade(
    opId: string,
    status: Exclude<ScopedRegradeRequestStatus, 'started'>,
    result?: unknown,
    error?: string,
  ): void {
    this.wrapStorage(() => {
      this.db
        .prepare(
          `UPDATE scoped_regrade_requests
           SET status = ?, result = ?, error = ?, updated_at = ?
           WHERE operation_id = ? AND status = 'started'`,
        )
        .run(
          status,
          result !== undefined ? JSON.stringify(result) : null,
          error ?? null,
          Date.now(),
          opId.toLowerCase(),
        )
    })
  }
  scopedRegradeRequest<T = unknown>(opId: string): ScopedRegradeRequestRecord<T> | undefined {
    return this.wrapStorage(() => {
      const row = this.db
        .prepare(
          'SELECT operation_id, run_id, digest, status, result, error, updated_at FROM scoped_regrade_requests WHERE operation_id = ?',
        )
        .get(opId.toLowerCase())
      if (!row) return undefined
      return {
        operationId: String(row.operation_id),
        runId: String(row.run_id),
        digest: String(row.digest),
        status: String(row.status) as ScopedRegradeRequestStatus,
        ...(typeof row.result === 'string' && { result: JSON.parse(row.result) as T }),
        ...(typeof row.error === 'string' && { error: row.error }),
        updatedAt: Number(row.updated_at),
      }
    })
  }
  // Only the public API attaches these reports. Normal reads for recovery,
  // future comparisons, acceptance and delivery always see the original run.
  saveRegrade(
    run: Run,
    comparison: number,
    reason: string,
    report: Comparison,
    operationId: string,
  ): ManualRegrade {
    const digest = publicDigest(run, comparison)
    if (!digest || report.kind !== 'development' || report.grading?.status !== 'validated')
      throw new Error('无法保存该项复评。')
    const baseRow = run.comparisons![comparison - 1]
    const caseId = report.caseId ?? baseRow?.caseId ?? baseRow?.publicCase?.id
    const repetitions = report.repetitions?.length
      ? report.repetitions.map((rep, idx) => ({
          repeat: idx + 1,
          ...(rep.originalVerdict && { originalVerdict: rep.originalVerdict }),
          ...(rep.candidateVerdict && { candidateVerdict: rep.candidateVerdict }),
        }))
      : undefined
    const data = {
      operationId,
      ...(caseId && { caseId }),
      at: Date.now(),
      reason,
      priorVersion: baseRow?.grading?.version,
      grading: report.grading,
      originalVerdict: report.originalVerdict,
      candidateVerdict: report.candidateVerdict,
      ...(repetitions && { repetitions }),
    }
    const saved = this.wrapStorage(() => {
      this.db.exec('BEGIN IMMEDIATE')
      try {
        const original = this.get(run.id)
        if (!original || publicDigest(original, comparison) !== digest) throw new Error('原始答卷已变更。')
        const { lastInsertRowid } = this.db
          .prepare('INSERT INTO manual_regrades(run_id, comparison, digest, data) VALUES (?, ?, ?, ?)')
          .run(run.id, comparison, digest, JSON.stringify(data))
        const result = this.db
          .prepare(
            `
          UPDATE manual_regrade_requests SET state='completed',receipt=?
          WHERE operation_id=? AND state='started' AND run_id=? AND comparison=? AND row_digest=?
        `,
          )
          .run(lastInsertRowid, operationId, run.id, comparison, digest)
        if (!result.changes) throw new Error('复评请求已失效。')
        this.db.exec('COMMIT')
        return { ...data, id: Number(lastInsertRowid), comparison }
      } catch (error) {
        this.rollbackQuietly()
        throw error
      }
    })
    this.postCommitNotify(run.id)
    return saved
  }
  manualRegrades(run: Run): ManualRegrade[] {
    return this.wrapStorage(() => {
      const reports: ManualRegrade[] = []
      const checks = new Map<number, string | undefined>()
      const rows = this.db.prepare('SELECT * FROM manual_regrades WHERE run_id=? ORDER BY id').iterate(run.id)
      for (const row of rows) {
        const comparison = Number(row.comparison)
        if (!checks.has(comparison)) checks.set(comparison, publicDigest(run, comparison))
        if (checks.get(comparison) !== row.digest) continue
        const data = JSON.parse(String(row.data))
        reports.push({ ...data, id: Number(row.id), comparison })
      }
      return reports
    })
  }
  selectionReceipts(id: string): NonNullable<Run['selectionReceipts']> {
    return this.wrapStorage(() =>
      this.db.prepare(`SELECT * FROM selection_receipts WHERE requested=? OR selected=? ORDER BY id`)
        .all(id, id).map(row => ({
          id: Number(row.id), at: Number(row.at), requested: String(row.requested),
          previous: row.previous === null ? null : String(row.previous), selected: String(row.selected), bare: !!row.bare,
        })),
    )
  }
  select(run: Run): Run | undefined {
    const result = this.selectChecked(run)
    if (!result || 'conflict' in result) return undefined
    return result
  }
  selectChecked(
    run: Run,
    options?: { expectedSelection?: string | null; expectedArchiveSha256?: string },
  ): Run | SelectionConflict | undefined {
    // Check the bytes, permissions, and current project selection under the same lock.
    const selected = this.wrapStorage(() => {
      this.db.exec('BEGIN IMMEDIATE')
      try {
        const outcome = this.selectVerified(run, options)
        this.db.exec('COMMIT')
        return outcome
      } catch (error) {
        this.rollbackQuietly()
        throw error
      }
    })
    if (selected && !('conflict' in selected)) {
      this.nextViewMeta()
      this.safeEmitRun(selected.id)
      if (selected.id !== run.id) this.safeEmitRun(run.id)
    }
    return selected
  }
  private selectVerified(
    request: Run,
    options?: { expectedSelection?: string | null; expectedArchiveSha256?: string },
  ): Run | SelectionConflict | undefined {
    const project = request.projectId ?? request.id
    const run = this.get(request.id, project)
    if (!run || run.stage !== request.stage || run.versionKind !== request.versionKind ||
        run.selectedAttempt !== request.selectedAttempt || run.baselineId !== request.baselineId) return
    // Keeping an installed baseline refers to its existing tested bundle.
    // An explicitly tested bare candidate has its own identity and no ZIP.
    const bare = run.versionKind === 'bare'
    if (bare) {
      const attempt = run.attempts?.[(run.selectedAttempt ?? 0) - 1]
      if (run.stage !== 'unchanged' || run.skills?.length !== 0 || run.skill ||
          attempt?.versionKind !== 'bare' || attempt.skills.length || !attempt.lineage?.removed.length) return
    } else if (run.stage === 'unchanged' && (run.versionKind === 'bundle' || run.selectedAttempt)) return
    const baseline = !bare && run.stage === 'unchanged' && run.baselineId !== undefined
    const selected = baseline ? this.get(run.baselineId!) : run
    if (!selected || (selected.projectId ?? selected.id) !== project) return undefined
    const currentRow = this.db.prepare('SELECT selected FROM selections WHERE project=?').get(project)
    const currentSelection = currentRow ? String(currentRow.selected) : null
    const runGate = canSelectForProject(run, this)
    const selectedGate = selected.id === run.id ? runGate : canSelectForProject(selected, this)
    if (!runGate.allowed || !selectedGate.allowed) {
      return {
        conflict: true,
        reason: !runGate.allowed ? runGate.reason : (!selectedGate.allowed ? selectedGate.reason : '当前版本存在生效限制，已阻止选用。'),
        currentSelection,
        targetId: selected.id,
        targetArchiveSha256: selected.delivery?.archiveSha256,
      }
    }
    if (
      (baseline || selected.stage !== 'unchanged') &&
      (selected.stage !== 'ready' || !selected.restored || !this.archive(selected.id))
    )
      return undefined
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
    this.db.prepare(`INSERT INTO selection_receipts(at,requested,previous,selected,bare)
      VALUES(?,?,(SELECT selected FROM selections WHERE project=?),?,?)`)
      .run(Date.now(), run.id, project, selected.id, Number(selected.stage === 'unchanged'))
    this.db
      .prepare(
        'INSERT INTO selections VALUES(?,?) ON CONFLICT(project) DO UPDATE SET selected=excluded.selected',
      )
      .run(project, selected.id)
    return this.get(selected.id)!
  }
  usedForDevelopment(projectId: string, prompt: string, files?: FileTask) {
    // A job can expose its initial trial before recording a comparison.
    const key = caseKey(prompt, files)
    for (const { prompt: prior, files } of this.developmentInputs(projectId))
      if (typeof prior === 'string' && caseKey(prior, parseFiles(files)) === key) return true
    return false
  }
  private developmentInputs(projectId: string, except: string | null = null) {
    return this.db
      .prepare(
        `WITH project AS (SELECT data FROM runs WHERE coalesce(data->>'projectId',id)=? AND id IS NOT ?),
          cases AS (
            SELECT c.value AS row FROM project p,json_each(p.data,'$.comparisons') c
            UNION ALL SELECT c.value FROM project p,json_each(p.data,'$.unmeasuredProbes') c
            UNION ALL SELECT c.value FROM project p,json_each(p.data,'$.publicObservations') c
            UNION ALL SELECT c.value FROM project p,json_each(p.data,'$.rounds') r,json_each(r.value,'$.comparisons') c
          )
          SELECT data->>'trial' AS prompt,data->'fileTask' AS files FROM project
          UNION ALL SELECT row->'check'->>'prompt',row->'check'->'fileTask' FROM cases
            WHERE row->>'kind'='development'`,
      )
      .iterate(projectId, except)
  }
  // Never block legitimate independent development observations using held-out
  // or user-only materials (Plan Section 5.3 & 7.1). Independence is assessed
  // honestly at verification time from actual provenance and exposure records.
  reservedForObservation(_projectId: string, _prompt: string, _files?: FileTask, _includeReusedFiles = true) {
    return false
  }
  previouslyChecked(projectId: string, prompt: string, files?: FileTask) {
    const key = caseKey(prompt, files)
    for (const row of this.reviewedInputs(projectId))
      if (typeof row.prompt === 'string' && caseKey(row.prompt, parseFiles(row.files)) === key) return true
    return false
  }
  private reviewedInputs(projectId: string, except: string | null = null) {
    // A failed independent round may have informed the choice of a later
    // candidate. Preserve that exposure when the final comparisons change.
    // A sealed answer stays in the workspace. Its duration is committed only
    // after the corresponding actor has submitted, including a 0 ms response.
    return this.db
      .prepare(
        `WITH project AS (SELECT data FROM runs WHERE coalesce(data->>'projectId',id)=? AND id IS NOT ?),
         phases AS (
           SELECT data FROM project
           UNION ALL
           SELECT round.value FROM project, json_each(project.data,'$.rounds') AS round
         )
         SELECT c.value->'check'->>'prompt' AS prompt, c.value->'check'->'fileTask' AS files
         FROM phases, json_each(phases.data,'$.comparisons') AS c
         WHERE c.value->>'kind'='validation'
         AND (c.value->>'original' IS NOT NULL OR c.value->>'candidate' IS NOT NULL
           OR c.value->>'originalVerdict' IS NOT NULL OR c.value->>'candidateVerdict' IS NOT NULL
           OR c.value->>'$.seal.durations.original' IS NOT NULL OR c.value->>'$.seal.durations.candidate' IS NOT NULL)`,
      )
      .iterate(projectId, except)
  }
  // Freeze a classification at reservation. Later work in the same project
  // must not rewrite older reports or expose the earlier file contents.
  priorMaterials(projectId: string, except: string) {
    const prior = new Map<string, 'development' | 'review'>()
    for (const row of this.reviewedInputs(projectId, except)) {
      const id = inputMaterials(parseFiles(row.files))
      if (id) prior.set(id, 'review')
    }
    for (const row of this.developmentInputs(projectId, except)) {
      const id = inputMaterials(parseFiles(row.files))
      if (id) prior.set(id, 'development')
    }
    return prior
  }
  // A handoff may already have reached the author before a run was paused
  // or cancelled. Limit reads to this project's runs with explicit handoffs.
  *reviewHistory(run: Run) {
    const rows = this.db.prepare(
      `SELECT id FROM runs WHERE coalesce(data->>'projectId',id)=? AND id<>?
       AND EXISTS (SELECT 1 FROM json_each(data,'$.rounds') AS r
                   WHERE json_array_length(r.value,'$.acceptance.revision') > 0)`,
    ).iterate(run.projectId ?? run.id, run.id)
    for (const row of rows) {
      const prior = this.get(String(row.id))
      if (prior) yield prior
    }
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
  storeComponents(runId: string, skills: Skill[]) {
    this.wrapStorage(() => {
      const get = this.db.prepare('SELECT skill FROM run_components WHERE run_id=? AND catalog_id=?')
      const insert = this.db.prepare('INSERT INTO run_components VALUES(?,?,?)')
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
  loadedComponents(run: Run): Skill[] {
    return (run.discoveries ?? []).map(({ catalogId }) => {
      const skill = this.savedComponent(run.id, catalogId)
      if (!skill) throw new Error('本次运行已导入的插件缺失，请核对运行数据库。')
      return skill
    })
  }
  // Replays can only match another replay of the same parent. Keep unrelated
  // runs (including large file submissions) out of the JS heap.
  replayHistory(run: Run): Run[] {
    const parentId = run.parentId
    if (!parentId) return []
    return this.wrapStorage(() => {
      const rows = this.db
        .prepare(
          `SELECT id, data FROM runs WHERE coalesce(data->>'projectId',id)=? AND id<>?
          AND data->>'parentId'=? AND data->>'reuseSkill'=1
          AND (data->>'stage'='ready' OR (data->>'stage'='unchanged' AND data->>'versionKind'='bare'))`,
        )
        .all(run.projectId ?? run.id, run.id, parentId)
      return rows.map((row) => ({
        ...JSON.parse(String(row.data)),
        activities: this.activities(String(row.id)),
      }))
    })
  }
  projectHistory(run: Run): Run[] {
    return this.wrapStorage(() => {
      const rows = this.db
        .prepare(
          `SELECT id, data, EXISTS(SELECT 1 FROM selections WHERE selected=runs.id) AS active
        FROM runs WHERE coalesce(data->>'projectId',id)=? AND id<>?
        AND data->>'stage' IN ('ready','unchanged')`,
        )
        .all(run.projectId ?? run.id, run.id)
      return rows.map((row) => {
        // The run snapshot omits tickets. Historical search needs the original
        // receipt behind a reused public answer, even across several revisions.
        const history = executions(this.db, String(row.id))?.filter(t =>
          t.scope === 'development' || t.scope === 'ablation' || t.scope === 'regression')
        return {
          ...JSON.parse(String(row.data)),
          active: !!row.active,
          activities: this.activities(String(row.id)),
          ...(history?.length && { executionHistory: history }),
        }
      })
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
  // Supplements are independent receipts. Never rewrite a ready run, attach
  // a client-reported verdict, or publish measurements against a changed ZIP.
  recordSupplement(id: string, entry: DeliverySupplement) {
    this.wrapStorage(() => {
      this.db.exec('BEGIN IMMEDIATE')
      try {
        if (entry.report.archiveSha256 !== entry.archiveSha256 || !this.archive(id, entry.archiveSha256))
          throw new Error('补验包与原交付记录不一致。')
        this.db.prepare('INSERT INTO delivery_supplements(run_id,sha256,data) VALUES(?,?,?)')
          .run(id, entry.archiveSha256, JSON.stringify(entry))
        this.db.exec('COMMIT')
      } catch (error) {
        this.rollbackQuietly()
        throw error
      }
    })
    this.postCommitNotify(id, failedInstallationChecks(entry.report).length > 0)
  }
  deliverySupplements(id: string, sha256: string): DeliverySupplement[] {
    return this.wrapStorage(() =>
      this.db.prepare(
        `SELECT data FROM delivery_supplements s JOIN delivery_archives a USING(run_id,sha256)
        WHERE run_id=? AND sha256=? ORDER BY s.id`,
      ).all(id, sha256).map(row => JSON.parse(String(row.data)) as DeliverySupplement),
    )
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
      const existingRun = JSON.parse(String(existing.data)) as Run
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
      userVerification: _uv,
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
    const persisted = { ...data, executionEpoch: nextEpoch }
    this.db
      .prepare(
        `INSERT INTO runs(id, data, archive, execution_epoch) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET
      data=excluded.data, archive=excluded.archive, execution_epoch=excluded.execution_epoch`,
      )
      .run(run.id, JSON.stringify(persisted), archive ?? null, nextEpoch)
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

function parseFiles(raw: unknown): FileTask | undefined {
  return typeof raw === 'string' ? JSON.parse(raw) : undefined
}
// Identify the original input. A review decides whether different inputs
// exercise the same behavior. Expected outputs never create a new case.
export function caseKey(prompt: string, files?: FileTask) {
  return canonicalInputKey(prompt, files, { encodeInput: inputDigest, encodeService: digest })
}

export function stopClock(run: Run, at: number) {
  // A requirements revision can close the parent before its actor exits.
  // The durable terminal snapshot must not advertise a live execution.
  interruptOpenExecutions(run, at, '本轮执行已中断，未收到终态。再次执行前请先核实外部操作的结果。')
  interruptTrialJobs(run, at)
  const start = run.resumedAt ?? (run.stage === 'queued' ? at : run.createdAt)
  run.elapsedMs = (run.elapsedMs ?? 0) + Math.max(0, at - start)
  delete run.resumedAt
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
