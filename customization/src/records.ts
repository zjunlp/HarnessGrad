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
import { serviceInput } from './service-contract.ts'
import { migrate } from './migrations.ts'
import { plannerJournal, plannerSchema } from './planner-journal.ts'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { isDeepStrictEqual } from 'node:util'
import type { DiscoverySettings } from './discovery-contract.ts'
import type { Comparison, ManualRegrade, Run, RunSummary, Stage, FileTask, Skill } from '../contract.ts'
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

// Attach a manual report to one published pair of answers, never to a new
// measurement that happens to occupy the same position in a restored run.
function publicDigest(run: Run, comparison: number) {
  if (run.stage !== 'ready' && run.stage !== 'unchanged') return
  const row = run.comparisons?.[comparison - 1]
  if (row?.kind !== 'development') return
  return createHash('sha256').update(JSON.stringify(row)).digest('hex')
}

// One transaction publishes both the visible snapshot and the tested ZIP.
// Readers never consult a separate file tree or start a model.
export class Records {
  private db: DatabaseSync
  private updates = new EventEmitter()
  readonly environmentRoot: string
  private readonly transient: boolean
  constructor(path: string) {
    this.db = new DatabaseSync(path)
    this.transient = path === ':memory:' || path === ''
    this.environmentRoot = this.transient
      ? mkdtempSync(join(tmpdir(), 'hg-environments-'))
      : join(dirname(resolve(path)), 'environments')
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
        `
      CREATE TABLE discovery_settings(
        id INTEGER PRIMARY KEY CHECK(id=1), data TEXT NOT NULL
      ) STRICT;
      CREATE TABLE run_components(
        run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        catalog_id TEXT NOT NULL, skill TEXT NOT NULL,
        PRIMARY KEY (run_id, catalog_id)
      ) STRICT;`,
        `
      CREATE TABLE run_activities(
        run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        position INTEGER NOT NULL, data TEXT NOT NULL,
        PRIMARY KEY (run_id, position)
      ) STRICT;
      INSERT INTO run_activities(run_id, position, data)
        SELECT r.id, activity.key, r.data->activity.fullkey
        FROM runs r, json_each(r.data, '$.activities') activity
        WHERE json_type(r.data, '$.activities')='array';
      UPDATE runs SET data=json_remove(data, '$.activities')
        WHERE json_type(data, '$.activities')='array';`,
        `
      CREATE TABLE IF NOT EXISTS manual_regrades(
        id INTEGER PRIMARY KEY,
        run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        comparison INTEGER NOT NULL CHECK(comparison > 0),
        digest TEXT NOT NULL, data TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS manual_regrades_run ON manual_regrades(run_id, id);`,
        // Preserve historical snapshots and exact ZIP bytes. For older runs
        // integrity can only be checked from the date of this migration.
        (db) => {
          db.exec(`CREATE TABLE IF NOT EXISTS delivery_archives(
            run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
            sha256 TEXT NOT NULL
          ) STRICT`)
          const save = db.prepare('INSERT OR IGNORE INTO delivery_archives VALUES(?,?)')
          for (const { id, archive } of db
            .prepare('SELECT id, archive FROM runs WHERE archive IS NOT NULL')
            .iterate())
            if (archive instanceof Uint8Array)
              save.run(id, createHash('sha256').update(archive).digest('hex'))
        },
        `
      ${projectSchema}
      -- Two users may answer the same question using different request IDs.
      -- Both receipts must resolve to the single successor.
      ALTER TABLE start_requests RENAME TO prior_start_requests;
      CREATE TABLE start_requests(
        operation_id TEXT PRIMARY KEY, digest TEXT NOT NULL, run_id TEXT NOT NULL REFERENCES runs(id)
      ) STRICT;
      INSERT INTO start_requests SELECT operation_id,digest,run_id FROM prior_start_requests;
      DROP TABLE prior_start_requests;
      CREATE TABLE IF NOT EXISTS manual_regrade_requests(
        operation_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        comparison INTEGER NOT NULL CHECK(comparison > 0),
        row_digest TEXT NOT NULL, input_digest TEXT NOT NULL, started_at INTEGER NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('started','completed','unknown','failed')),
        receipt INTEGER UNIQUE REFERENCES manual_regrades(id),
        CHECK((state='completed') = (receipt IS NOT NULL))
      ) STRICT;`,
        plannerSchema,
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
  plannerJournal(runId: string, scope: string) {
    return plannerJournal(this.db, runId, scope)
  }
  private appendActivities(id: string, activities: Run['activities'] | undefined) {
    if (!activities) return
    const latest = this.db
      .prepare('SELECT position FROM run_activities WHERE run_id=? ORDER BY position DESC LIMIT 1')
      .get(id)
    const start = Number(latest?.position ?? -1) + 1
    if (start > activities.length) throw new Error('运行活动记录不可缩短。')
    if (start === activities.length) return
    const insert = this.db.prepare('INSERT INTO run_activities(run_id, position, data) VALUES (?, ?, ?)')
    for (let position = start; position < activities.length; position++) {
      insert.run(id, position, JSON.stringify(activities[position]))
    }
  }
  private activities(id: string): Run['activities'] {
    return this.db
      .prepare('SELECT data FROM run_activities WHERE run_id=? ORDER BY position')
      .all(id)
      .map(({ data }) => JSON.parse(String(data)))
  }
  // The queued snapshot is the durable work item. Reserve a client request
  // and create its run together, before the first asynchronous action.
  enqueue(operation: { id: string; digest: string } | undefined, prepare: () => Run, handoff?: Run) {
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
      if (handoff) {
        // Link the old question and its reply to one new run in the same
        // transaction as enqueue. A competing reply cannot enqueue a sibling.
        const { activities, executionHistory: _history, ...parent } = handoff
        const linked = this.db
          .prepare(
            `UPDATE runs SET data=? WHERE id=?
          AND json_extract(data, '$.conversation.nextRunId') IS NULL AND archive IS NULL`,
          )
          .run(JSON.stringify(parent), parent.id)
        if (!linked.changes) throw new Error('这项需求已有后续版本。')
        saveExecutions(this.db, handoff)
        this.appendActivities(parent.id, activities)
      }
      const { activities, executionHistory: _history, ...data } = run
      this.db.prepare('INSERT INTO runs(id, data) VALUES (?, ?)').run(run.id, JSON.stringify(data))
      saveRequirements(this.db, run)
      saveExecutions(this.db, run)
      this.appendActivities(run.id, activities)
      if (operation) {
        this.db
          .prepare('INSERT INTO start_requests(operation_id, digest, run_id) VALUES (?, ?, ?)')
          .run(operation.id, operation.digest, run.id)
      }
      this.db.exec('COMMIT')
      if (handoff) this.updates.emit(handoff.id, handoff)
      return { run, created: true }
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK')
      throw error
    }
  }
  recordRepeat(operation: { id: string; digest: string }, run: Run) {
    this.db
      .prepare('INSERT INTO start_requests(operation_id, digest, run_id) VALUES (?, ?, ?)')
      .run(operation.id, operation.digest, run.id)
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
    const { activities, executionHistory: _history, ...data } = run
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = this.db
        .prepare(
          `UPDATE runs SET data=? WHERE id=? AND archive IS NULL
       AND data->>'stage'=? AND data->>'updatedAt'=? AND data->>'resumable'=1`,
        )
        .run(JSON.stringify(data), run.id, stage, updatedAt)
      if (result.changes) this.appendActivities(run.id, activities)
      this.db.exec('COMMIT')
      if (!result.changes) return false
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK')
      throw error
    }
    this.updates.emit(run.id, activities ? run : this.get(run.id)!)
    return true
  }
  requirements(run: Run) {
    return requirements(this.db, run)
  }
  keepRevision(previous: Run, next: Run) {
    return keepRevision(this.db, previous, next)
  }
  nextRevision(projectId: string) {
    const row = this.db
      .prepare(
        `SELECT MAX(coalesce(json_extract(data, '$.conversation.revision'),1)) AS version
      FROM runs WHERE coalesce(data->>'projectId',id)=?`,
      )
      .get(projectId)
    return Number(row?.version ?? 0) + 1
  }
  list(): RunSummary[] {
    return this.db
      .prepare(
        `SELECT id, coalesce(data->>'projectId',id) AS projectId,
      coalesce(data->>'harness','codex') AS harness,
      coalesce(data->>'harnessVersion',data->>'codexVersion') AS harnessVersion,
      data->>'actorWireApi' AS actorWireApi,
      EXISTS(SELECT 1 FROM selections WHERE selected = runs.id) AS active,
      json_extract(data, '$.conversation.revision') AS revision,
      json_extract(data, '$.conversation.nextRunId') AS nextRunId,
      data->>'title' AS title, data->>'parentId' AS parentId, data->>'stage' AS stage, data->>'mode' AS mode,
      data->>'createdAt' AS createdAt, data->>'updatedAt' AS updatedAt
      FROM runs ORDER BY rowid DESC`,
      )
      .all()
      .map(({ revision, nextRunId, actorWireApi, ...row }) => ({
        ...row,
        ...(actorWireApi && { actorWireApi }),
        active: !!row.active,
        ...(revision && { revision }),
        ...(nextRunId && { nextRunId }),
      })) as unknown as RunSummary[]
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
      const executionHistory = executions(this.db, id)
      return {
        ...saved,
        harness: saved.harness ?? 'codex',
        harnessVersion: saved.harnessVersion ?? codexVersion,
        active: !!row.active,
        activities: this.activities(id),
        ...(executionHistory && { executionHistory }),
      }
    }
  }
  // Commit the intent before entering any grader. A started operation with
  // no live owner is ambiguous after a crash and must never be reclaimed.
  beginRegrade(run: Run, comparison: number, operationId: string, inputDigest: string) {
    const row = publicDigest(run, comparison)
    if (!row) throw new Error('该项复评没有可核对的原始记录。')
    return !!this.db
      .prepare(
        `
      INSERT INTO manual_regrade_requests
        (operation_id,run_id,comparison,row_digest,input_digest,started_at,state)
      VALUES(?,?,?,?,?,?,'started') ON CONFLICT(operation_id) DO NOTHING
    `,
      )
      .run(operationId, run.id, comparison, row, inputDigest, Date.now()).changes
  }
  regradeRequest(run: Run, operationId: string, inputDigest?: string) {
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
  }
  stopRegrade(operationId: string, state: 'failed' | 'unknown') {
    this.db
      .prepare("UPDATE manual_regrade_requests SET state=? WHERE operation_id=? AND state='started'")
      .run(state, operationId)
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
    const data = {
      operationId,
      at: Date.now(),
      reason,
      priorVersion: run.comparisons![comparison - 1].grading?.version,
      grading: report.grading,
      originalVerdict: report.originalVerdict,
      candidateVerdict: report.candidateVerdict,
    }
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
      if (this.db.isTransaction) this.db.exec('ROLLBACK')
      throw error
    }
  }
  manualRegrades(run: Run): ManualRegrade[] {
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
  }
  select(run: Run) {
    // Check the bytes and pin the selected version under the same lock.
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const selected = this.selectVerified(run)
      this.db.exec('COMMIT')
      return selected
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK')
      throw error
    }
  }
  private selectVerified(run: Run) {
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
        `WITH project AS (SELECT data FROM runs WHERE coalesce(data->>'projectId',id)=?),
          cases AS (
            SELECT c.value AS row FROM project p,json_each(p.data,'$.comparisons') c
            UNION ALL SELECT c.value FROM project p,json_each(p.data,'$.unmeasuredProbes') c
            UNION ALL SELECT c.value FROM project p,json_each(p.data,'$.rounds') r,json_each(r.value,'$.comparisons') c
          )
          SELECT data->>'trial' AS prompt,data->'fileTask' AS files FROM project
          UNION ALL SELECT row->'check'->>'prompt',row->'check'->'fileTask' FROM cases
            WHERE row->>'kind'='development'`,
      )
      .iterate(projectId)
    for (const { prompt: prior, files } of rows)
      if (typeof prior === 'string' && caseKey(prior, parseFiles(files)) === key) return true
    return false
  }
  previouslyChecked(projectId: string, prompt: string, files?: FileTask) {
    const key = caseKey(prompt, files)
    // A failed independent round may have informed the choice of a later
    // candidate. Preserve that exposure when the final comparisons change.
    // A sealed answer stays in the workspace. Its duration is committed only
    // after the corresponding actor has submitted, including a 0 ms response.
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
           OR c.value->>'originalVerdict' IS NOT NULL OR c.value->>'candidateVerdict' IS NOT NULL
           OR c.value->>'$.seal.durations.original' IS NOT NULL OR c.value->>'$.seal.durations.candidate' IS NOT NULL)`,
      )
      .iterate(projectId)
    for (const row of rows) {
      if (typeof row.prompt === 'string' && caseKey(row.prompt, parseFiles(row.files)) === key) return true
    }
    return false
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
    const row = this.db.prepare('SELECT data FROM discovery_settings WHERE id=1').get()
    return row && JSON.parse(String(row.data))
  }
  saveDiscoverySettings(settings: DiscoverySettings) {
    this.db.prepare('INSERT OR REPLACE INTO discovery_settings VALUES(1,?)').run(JSON.stringify(settings))
  }
  // Write immutable components before recording their references. After a
  // crash only IDs present in the committed run snapshot can be restored.
  storeComponents(runId: string, skills: Skill[]) {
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
      if (this.db.isTransaction) this.db.exec('ROLLBACK')
      throw error
    }
  }
  // Viewing a published component pins a copy for independent review. Only
  // explicit discoveries may be installed from this store after a restart.
  savedComponent(runId: string, catalogId: string): Skill | undefined {
    const row = this.db
      .prepare('SELECT skill FROM run_components WHERE run_id=? AND catalog_id=?')
      .get(runId, catalogId)
    if (!row) return undefined
    const skill = JSON.parse(String(row.skill))
    if (skill?.origin?.id !== catalogId) throw new Error('已保存的插件来源与运行记录不一致。')
    return skill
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
    if (!run.parentId) return []
    const rows = this.db
      .prepare(
        `SELECT id, data FROM runs WHERE coalesce(data->>'projectId',id)=? AND id<>?
        AND data->>'parentId'=? AND data->>'stage'='ready' AND data->>'reuseSkill'=1`,
      )
      .all(run.projectId ?? run.id, run.id, run.parentId)
    return rows.map((row) => ({
      ...JSON.parse(String(row.data)),
      activities: this.activities(String(row.id)),
    }))
  }
  projectHistory(run: Run): Run[] {
    const rows = this.db
      .prepare(
        `SELECT id, data, EXISTS(SELECT 1 FROM selections WHERE selected=runs.id) AS active
      FROM runs WHERE coalesce(data->>'projectId',id)=? AND id<>?
      AND data->>'stage' IN ('ready','unchanged')`,
      )
      .all(run.projectId ?? run.id, run.id)
    return rows.map((row) => ({
      ...JSON.parse(String(row.data)),
      active: !!row.active,
      activities: this.activities(String(row.id)),
    }))
  }
  archive(id: string): Buffer | undefined {
    const row = this.db
      .prepare(
        `SELECT archive, sha256, data->>'$.delivery.archiveSha256' AS tested
        FROM runs JOIN delivery_archives ON run_id=id
        WHERE id=? AND data->>'stage'='ready'`,
      )
      .get(id)
    if (!row || !(row.archive instanceof Uint8Array) || !row.archive.length) return
    if (row.tested != null && row.tested !== row.sha256) return
    if (createHash('sha256').update(row.archive).digest('hex') === row.sha256) return Buffer.from(row.archive)
  }
  put(run: Run, archive?: Uint8Array) {
    if ((run.stage === 'ready') !== Boolean(archive?.length)) throw new Error('交付包与记录不匹配')
    const { activities, executionHistory: _history, ...data } = run
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const stored = this.db.prepare('SELECT sha256 FROM delivery_archives WHERE run_id=?').get(run.id)
      const digest = archive && createHash('sha256').update(archive).digest('hex')
      if (
        (stored && stored.sha256 !== digest) ||
        (archive && run.delivery?.archiveSha256 && run.delivery.archiveSha256 !== digest)
      )
        throw new Error('交付包与已验证的内容不匹配。')
      this.db
        .prepare(
          `INSERT INTO runs(id, data, archive) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET
      data=excluded.data, archive=excluded.archive`,
        )
        .run(run.id, JSON.stringify(data), archive ?? null)
      if (digest && !stored) this.db.prepare('INSERT INTO delivery_archives VALUES(?,?)').run(run.id, digest)
      saveExecutions(this.db, run)
      this.appendActivities(run.id, activities)
      this.db.exec('COMMIT')
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK')
      throw error
    }
    this.updates.emit(run.id, activities ? run : this.get(run.id)!)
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
  return JSON.stringify([
    prompt,
    Object.keys(files?.inputs ?? {})
      .sort()
      .map((path) => [path, inputDigest(files!.inputs[path], files?.encodings?.[path])]),
    ...(files?.service ? [digest(serviceInput(files.service))] : []),
    ...(files?.environment ? [{ environment: files.environment }] : []),
  ])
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
