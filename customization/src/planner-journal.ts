import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'

// Kept out of Run snapshots, HTTP responses and delivery bundles. There is
// no lookup by a client-provided run, path, digest or model-generated scope.
export const plannerSchema = `
  CREATE TABLE IF NOT EXISTS planner_results(
    run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
    scope TEXT NOT NULL, sequence INTEGER NOT NULL CHECK(sequence > 0),
    tool TEXT NOT NULL, result_ref TEXT, body TEXT NOT NULL, digest TEXT NOT NULL,
    PRIMARY KEY(run_id, scope, sequence),
    UNIQUE(run_id, scope, result_ref)
  ) STRICT;`

export type Observation = {
  sequence: number
  tool: string
  resultRef?: string
  body: string
}

export function plannerJournal(db: DatabaseSync, runId: string, scope: string) {
  const owner = [runId, scope]
  const where = 'FROM planner_results WHERE run_id=? AND scope=?'
  const last = Number(db.prepare('SELECT max(sequence) AS n ' + where).get(...owner)?.n ?? 0)
  const lookup = db.prepare('SELECT * ' + where + ' AND sequence=?')
  const resolve = db.prepare('SELECT * ' + where + ' AND result_ref=?')
  const scan = db.prepare('SELECT * ' + where + ' AND sequence>? AND sequence<=? ORDER BY sequence')
  const insert = db.prepare('INSERT INTO planner_results VALUES(?,?,?,?,?,?,?)')
  function digest({ sequence, tool, resultRef, body }: Observation) {
    return createHash('sha256').update(JSON.stringify([...owner, sequence, tool, resultRef])).update(body).digest('hex')
  }
  function verified(row?: Record<string, unknown>) {
    if (!row) return
    const entry = {
      sequence: Number(row.sequence), tool: String(row.tool), body: String(row.body),
      ...(row.result_ref !== null && { resultRef: String(row.result_ref) }),
    }
    if (entry.sequence <= last && digest(entry) === row.digest) return entry
  }
  return {
    last,
    append(entry: Observation) {
      insert.run(...owner, entry.sequence, entry.tool, entry.resultRef ?? null, entry.body, digest(entry))
    },
    previous(id: number | string) {
      return verified(typeof id === 'number' ? lookup.get(...owner, id) : resolve.get(...owner, id))
    },
    *list(after: number) {
      for (const row of scan.iterate(...owner, after, last)) {
        const entry = verified(row)
        if (entry) yield entry
      }
    },
  }
}
