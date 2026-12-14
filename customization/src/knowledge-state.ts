import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { Run } from '../contract.ts'
import { visibleText } from './knowledge-filter.ts'
import type { Records } from './records.ts'
import type { KnowledgeItem, MethodObservation, MethodResult } from './knowledge-contract.ts'

// Separate tables make upgrades additive. An existing text-only revision is
// interpreted as bound to the original project's rules, with no executable.
export function methodTables(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS method_specs(
      id TEXT NOT NULL, version INTEGER NOT NULL, scope TEXT NOT NULL, rules TEXT NOT NULL, script TEXT,
      PRIMARY KEY(id,version), FOREIGN KEY(id,version) REFERENCES revisions(id,version) ON DELETE CASCADE
    ) STRICT;
    CREATE TABLE IF NOT EXISTS method_reviews(
      id TEXT NOT NULL, version INTEGER NOT NULL, project TEXT NOT NULL, run TEXT NOT NULL,
      rules TEXT NOT NULL, active INTEGER NOT NULL, reviewed INTEGER NOT NULL,
      PRIMARY KEY(id,version,project), FOREIGN KEY(id,version) REFERENCES revisions(id,version) ON DELETE CASCADE
    ) STRICT;
    CREATE TABLE IF NOT EXISTS method_grants(
      id TEXT NOT NULL, version INTEGER NOT NULL, project TEXT NOT NULL, allowed INTEGER NOT NULL,
      PRIMARY KEY(id,version,project), FOREIGN KEY(id,version) REFERENCES revisions(id,version) ON DELETE CASCADE
    ) STRICT;
    CREATE TABLE IF NOT EXISTS method_observations(
      id TEXT NOT NULL, version INTEGER NOT NULL, project TEXT NOT NULL, run TEXT NOT NULL, operation TEXT NOT NULL,
      fingerprint TEXT NOT NULL, result TEXT NOT NULL, at INTEGER NOT NULL,
      PRIMARY KEY(id,version,project,run,operation,fingerprint),
      FOREIGN KEY(id,version) REFERENCES revisions(id,version) ON DELETE CASCADE
    ) STRICT;
  `)
}

// A repeated download has a new id and access time. For source documents
// with known digests, compare publisher location and content, not read offsets.
export function sourceVersions(run: Run) {
  return (run.sources ?? [])
    .map((source) =>
      JSON.stringify([
        source.url,
        source.sha256 ?? source.textSha256 ?? [source.id, source.title, source.excerpt],
      ]),
    )
    .sort()
}

export function rules(run: Run) {
  return createHash('sha256')
    .update(JSON.stringify([run.goal, run.reference, sourceVersions(run)]))
    .digest('hex')
}

// An association with a run is not a causal attribution. Only public pairs
// with two measured, determinate verdicts are eligible for this display.
export function publicResult(db: DatabaseSync, records: Records, item: KnowledgeItem, scope: Run) {
  const project = scope.projectId ?? scope.id
  const ids = new Set(
    db
      .prepare('SELECT run FROM applications WHERE id=? AND version=?')
      .all(item.id, item.version)
      .map((row) => row.run),
  )
  if (!ids.size) return
  const summary = records
    .list()
    .find(
      (row) =>
        row.projectId === project && ids.has(row.id) && (row.stage === 'ready' || row.stage === 'unchanged'),
    )
  const used = summary && records.get(summary.id)
  if (!used || (used.projectId ?? used.id) !== project) return
  const visible = visibleText([scope, used], records)
  const rows = (used.comparisons ?? []).filter(
    (row) =>
      (row.kind === 'development' || row.kind === 'regression') &&
      visible(row.check.prompt) &&
      (!row.review || row.review.status === 'accept') &&
      row.original &&
      row.candidate &&
      (row.originalVerdict?.status === 'pass' || row.originalVerdict?.status === 'fail') &&
      (row.candidateVerdict?.status === 'pass' || row.candidateVerdict?.status === 'fail'),
  )
  if (!rows.length) return
  return {
    runId: used.id,
    total: rows.length,
    original: rows.filter((row) => row.originalVerdict?.status === 'pass').length,
    candidate: rows.filter((row) => row.candidateVerdict?.status === 'pass').length,
  }
}

export function state(db: DatabaseSync, item: KnowledgeItem, scope?: Run, original?: Run): KnowledgeItem {
  const { id, version } = item
  const spec = db.prepare('SELECT * FROM method_specs WHERE id=? AND version=?').get(id, version)
  const project = scope ? (scope.projectId ?? scope.id) : item.projectId
  const review = db
    .prepare('SELECT * FROM method_reviews WHERE id=? AND version=? AND project=?')
    .get(id, version, project)
  const general = spec?.scope === 'general'
  const baseline = review?.rules ?? spec?.rules ?? (original && rules(original))
  const active = general || (scope && rules(scope) === baseline)
  function last(operation: string) {
    const value = db
      .prepare(
        `SELECT run AS runId, result, at FROM method_observations
      WHERE id=? AND version=? AND project=? AND operation=? ORDER BY at DESC, rowid DESC LIMIT 1`,
      )
      .get(id, version, project, operation)
    return value as MethodObservation | undefined
  }
  const result: KnowledgeItem = {
    ...item,
    appliesTo: general ? 'general' : 'rules',
    scopeRunId: scope?.id ?? item.runId,
    state: review?.active === 0 ? 'inactive' : active ? 'active' : 'review',
    ...(review && { reviewedAt: Number(review.reviewed) }),
  }
  if (typeof spec?.script === 'string') {
    const grant = db
      .prepare('SELECT allowed FROM method_grants WHERE id=? AND version=? AND project=?')
      .get(id, version, project)
    result.script = spec.script
    result.authorized = grant ? !!grant.allowed : project === item.projectId
    result.lastTest = last('test')
    result.lastUse = last('apply')
  }
  return result
}

export interface Observation {
  operation: 'test' | 'apply'
  result: MethodResult
  fingerprint: string
}
export function observe(db: DatabaseSync, run: Run, item: KnowledgeItem, observation: Observation) {
  // Retain neither script inputs nor printed values. Identical attempts in a
  // resumed run have a single receipt and cannot inflate the number of uses.
  db.prepare('INSERT OR REPLACE INTO method_observations VALUES(?,?,?,?,?,?,?,?)').run(
    item.id,
    item.version,
    run.projectId ?? run.id,
    run.id,
    observation.operation,
    observation.fingerprint,
    observation.result,
    Date.now(),
  )
}
