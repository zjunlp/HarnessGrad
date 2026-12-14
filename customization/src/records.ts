import { DatabaseSync } from 'node:sqlite'
import { EventEmitter } from 'node:events'
import type { Run, RunSummary, Stage, FileTask } from '../contract.ts'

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
    this.db.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS runs(
        id TEXT PRIMARY KEY, data TEXT NOT NULL, archive BLOB
      ) STRICT;
      CREATE TABLE IF NOT EXISTS selections(
        project TEXT PRIMARY KEY, selected TEXT NOT NULL REFERENCES runs(id)
      ) STRICT;`)
    for (const row of this.list()) {
      if (!terminal(row.stage)) {
        const run = this.get(row.id)!
        if (run.resumable) {
          stopClock(run, run.updatedAt)
          run.stage = 'paused'
          run.updatedAt = Date.now()
          run.activities.push({ role: 'service', at: run.updatedAt, text: '服务重启，已保留进度，等待继续' })
          this.put(run)
          continue
        }
        run.stage = 'failed'
        delete run.decision
        delete run.conclusion
        run.error = '服务重启中断了本次定制，已保留完成的步骤。请重新提交。'
        run.updatedAt = Date.now()
        this.put(run)
      }
    }
  }
  list(): RunSummary[] {
    return this.db
      .prepare(
        `SELECT id, coalesce(data->>'projectId',id) AS projectId,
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
    if (run.stage !== 'unchanged' && (run.stage !== 'ready' || !run.restored || !this.archive(run.id)))
      return undefined
    this.db
      .prepare(
        'INSERT INTO selections VALUES(?,?) ON CONFLICT(project) DO UPDATE SET selected=excluded.selected',
      )
      .run(run.projectId ?? run.id, run.id)
    return this.get(run.id)!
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
    const rows = this.db
      .prepare(
        `SELECT c.value->'check'->>'prompt' AS prompt, c.value->'check'->'fileTask' AS files
         FROM runs AS r, json_each(r.data,'$.comparisons') AS c
         WHERE coalesce(r.data->>'projectId',r.id)=?
         AND c.value->>'kind'='validation'
         AND (c.value->'original' IS NOT NULL OR c.value->'candidate' IS NOT NULL)`,
      )
      .all(projectId)
    return rows.some((row) => caseKey(String(row.prompt), parseFiles(row.files)) === caseKey(prompt, files))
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
      .map((path) => [path, files!.inputs[path]]),
  ])
}

export function stopClock(run: Run, at: number) {
  run.elapsedMs = (run.elapsedMs ?? 0) + Math.max(0, at - (run.resumedAt ?? run.createdAt))
  delete run.resumedAt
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
