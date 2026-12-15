import { migrate } from './migrations.ts'
import { DatabaseSync } from 'node:sqlite'
import { EventEmitter } from 'node:events'
import type { Run, RunSummary, Stage, FileTask } from '../contract.ts'
import { inputDigest } from './file-content.ts'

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
  constructor(path: string) {
    this.db = new DatabaseSync(path)
    try {
      this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;')
      migrate(this.db, [
        `
      CREATE TABLE IF NOT EXISTS runs(
        id TEXT PRIMARY KEY, data TEXT NOT NULL, archive BLOB
      ) STRICT;
      CREATE TABLE IF NOT EXISTS selections(
        project TEXT PRIMARY KEY, selected TEXT NOT NULL REFERENCES runs(id)
      ) STRICT;`,
        `
      CREATE TABLE IF NOT EXISTS start_requests(
        operation_id TEXT PRIMARY KEY, digest TEXT NOT NULL, run_id TEXT NOT NULL UNIQUE REFERENCES runs(id)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS project_runs ON runs(coalesce(data->>'projectId',id));`,
        // A queue ticket proves that dispatch has not started. Legacy
        // snapshots had no such boundary and must not be backfilled.
        `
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
        END;`,
      ])
    } catch (error) {
      this.db.close()
      throw error
    }
    const pending = new Set(this.queuedIds())
    for (const row of this.list()) {
      if (row.stage === 'queued' && pending.has(row.id)) continue
      if (!terminal(row.stage)) {
        const run = this.get(row.id)!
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
  // The queued snapshot is the durable work item. Reserve a client request
  // and create its run together, before the first asynchronous action.
  enqueue(operation: { id: string; digest: string } | undefined, prepare: () => Run) {
    this.db.exec('BEGIN IMMEDIATE')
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
      this.db.prepare('INSERT INTO runs(id, data) VALUES (?, ?)').run(run.id, JSON.stringify(run))
      if (operation) {
        this.db
          .prepare('INSERT INTO start_requests(operation_id, digest, run_id) VALUES (?, ?, ?)')
          .run(operation.id, operation.digest, run.id)
      }
      this.db.exec('COMMIT')
      return { run, created: true }
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK')
      throw error
    }
  }
  operationRunId(operationId: string): string | undefined {
    const row = this.db
      .prepare('SELECT run_id FROM start_requests WHERE operation_id=?')
      .get(operationId.toLowerCase())
    if (row) return String(row.run_id)
  }
  queuedIds(): string[] {
    return this.db
      .prepare('SELECT run_id FROM pending_runs ORDER BY position')
      .all()
      .map((row) => String(row.run_id))
  }
  // The claim and queue removal commit together before any model call. Even
  // an exit before the first activity is then treated as an interrupted run.
  claimNext(timeoutMs?: number): Run | undefined {
    const now = Date.now()
    const claim = {
      stage: 'planning',
      resumedAt: now,
      updatedAt: now,
      deadlineAt: timeoutMs === undefined ? null : now + timeoutMs,
    }
    const row = this.db
      .prepare(
        `UPDATE runs SET data=json_patch(data,?)
         WHERE id=(SELECT run_id FROM pending_runs ORDER BY position LIMIT 1)
           AND archive IS NULL AND data->>'stage'='queued'
         RETURNING id`,
      )
      .get(JSON.stringify(claim))
    if (!row) return
    const run = this.get(String(row.id))!
    this.updates.emit(run.id, run)
    return run
  }
  // An explicit resume must claim the same paused / failed snapshot the
  // caller checked. Never overwrite a newer attempt or its completed ZIP.
  claimResume(run: Run, stage: Stage, updatedAt: number) {
    if (run.stage !== 'queued' || (stage !== 'paused' && stage !== 'failed')) return false
    const result = this.db
      .prepare(
        `UPDATE runs SET data=? WHERE id=? AND archive IS NULL
       AND data->>'stage'=? AND data->>'updatedAt'=? AND data->>'resumable'=1`,
      )
      .run(JSON.stringify(run), run.id, stage, updatedAt)
    if (!result.changes) return false
    this.updates.emit(run.id, run)
    return true
  }
  list(): RunSummary[] {
    return this.db
      .prepare(
        `SELECT id, coalesce(data->>'projectId',id) AS projectId,
      coalesce(data->>'harness','codex') AS harness,
      coalesce(data->>'harnessVersion',data->>'codexVersion') AS harnessVersion,
      EXISTS(SELECT 1 FROM selections WHERE selected = runs.id) AS active,
      data->>'title' AS title, data->>'parentId' AS parentId, data->>'stage' AS stage, data->>'mode' AS mode,
      data->>'createdAt' AS createdAt, data->>'updatedAt' AS updatedAt
      FROM runs ORDER BY rowid DESC`,
      )
      .all()
      .map((row) => ({ ...row, active: !!row.active })) as unknown as RunSummary[]
  }
  get(id: string): Run | undefined {
    const row = this.db
      .prepare(
        'SELECT data, EXISTS(SELECT 1 FROM selections WHERE selected = runs.id) AS active FROM runs WHERE id=?',
      )
      .get(id)
    if (row) {
      // Read pre-multi-harness receipts without rewriting their tested ZIPs.
      const { codexVersion, ...saved } = JSON.parse(row.data as string)
      return {
        ...saved,
        harness: saved.harness ?? 'codex',
        harnessVersion: saved.harnessVersion ?? codexVersion,
        active: !!row.active,
      }
    }
  }
  select(run: Run) {
    const project = run.projectId ?? run.id
    // Keeping an installed baseline refers to its existing tested bundle.
    // The unchanged comparison itself has no ZIP and must not replace it.
    const baseline = run.stage === 'unchanged' && run.baselineId !== undefined
    const selected = baseline ? this.get(run.baselineId!) : run
    if (!selected || (selected.projectId ?? selected.id) !== project) return undefined
    if (
      (baseline || selected.stage !== 'unchanged') &&
      (selected.stage !== 'ready' || !selected.restored || !this.archive(selected.id))
    )
      return undefined
    this.db
      .prepare(
        'INSERT INTO selections VALUES(?,?) ON CONFLICT(project) DO UPDATE SET selected=excluded.selected',
      )
      .run(project, selected.id)
    return this.get(selected.id)!
  }
  usedForDevelopment(projectId: string, prompt: string, files?: FileTask) {
    // A run can expose several probes before it finishes or pauses. Keep the
    // top-level trial for legacy runs and jobs without a recorded comparison.
    const key = caseKey(prompt, files)
    const rows = this.db
      .prepare(
        `SELECT r.data->>'trial' AS trial,r.data->'fileTask' AS files, c.value->'check'->>'prompt' AS probe,c.value->'check'->'fileTask' AS probeFiles
         FROM runs AS r LEFT JOIN json_each(r.data,'$.comparisons') AS c
           ON c.value->>'kind'='development'
         WHERE coalesce(r.data->>'projectId',r.id)=?`,
      )
      .iterate(projectId)
    for (const { trial, probe, files, probeFiles } of rows) {
      if (typeof trial === 'string' && caseKey(trial, parseFiles(files)) === key) return true
      if (typeof probe === 'string' && caseKey(probe, parseFiles(probeFiles)) === key) return true
    }
    return false
  }
  previouslyChecked(projectId: string, prompt: string, files?: FileTask) {
    const key = caseKey(prompt, files)
    // A failed independent round may have informed the choice of a later
    // candidate. Preserve that exposure when the final comparisons change.
    const rows = this.db
      .prepare(
        `WITH project AS (SELECT data FROM runs WHERE coalesce(data->>'projectId',id)=?),
         phases AS (
           SELECT data FROM project
           UNION ALL
           SELECT round.value FROM project, json_each(project.data,'$.rounds') AS round
         )
         SELECT c.value->'check'->>'prompt' AS prompt, c.value->'check'->'fileTask' AS files
         FROM phases, json_each(phases.data,'$.comparisons') AS c
         WHERE c.value->>'kind'='validation'
         AND (c.value->>'original' IS NOT NULL OR c.value->>'candidate' IS NOT NULL
           OR c.value->>'originalVerdict' IS NOT NULL OR c.value->>'candidateVerdict' IS NOT NULL)`,
      )
      .iterate(projectId)
    for (const row of rows) {
      if (typeof row.prompt === 'string' && caseKey(row.prompt, parseFiles(row.files)) === key) return true
    }
    return false
  }
  archive(id: string): Buffer | undefined {
    const b = this.db.prepare('SELECT archive FROM runs WHERE id=?').get(id)?.archive
    if (b instanceof Uint8Array) return Buffer.from(b)
  }
  put(run: Run, archive?: Uint8Array) {
    if ((run.stage === 'ready') !== Boolean(archive?.length)) throw new Error('交付包与记录不匹配')
    const data = JSON.stringify(run)
    this.db
      .prepare(
        `INSERT INTO runs VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET
      data=excluded.data, archive=excluded.archive`,
      )
      .run(run.id, data, archive ?? null)
    this.updates.emit(run.id, run)
  }
  watch(id: string, fn: (run: Run) => void) {
    this.updates.on(id, fn)
    return () => {
      this.updates.off(id, fn)
    }
  }
  close() {
    this.db.close()
  }
}

function parseFiles(raw: unknown): FileTask | undefined {
  return typeof raw === 'string' ? JSON.parse(raw) : undefined
}
export function caseKey(prompt: string, files?: FileTask) {
  return JSON.stringify([
    normalize(prompt),
    Object.keys(files?.inputs ?? {})
      .sort()
      .map((path) => [path, inputDigest(path, files!.inputs[path], files?.encodings?.[path])]),
  ])
}

export function stopClock(run: Run, at: number) {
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
      step.outcome = 'error'
      step.result = '执行中断'
    }
}

export function normalize(text: string) {
  return text.normalize('NFKC').replace(/\s+/gu, ' ').trim()
}
