import { createHash } from 'node:crypto'
import { actorWire } from './harness.ts'
import type { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import type { Check, Comparison, ResearchEvidence, Run, Source } from '../contract.ts'
import { deliveryPaths, replyMode } from './file-contract.ts'
import { caseKey, type Records } from './records.ts'
import { effectiveStatus } from './assessment-score.ts'
import { comparisonOutcome } from './contrast-contract.ts'
import type { KnowledgeItem, MethodObservation, MethodResult, PublicPairs } from './knowledge-contract.ts'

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

function digest(value: string) {
  return createHash('sha256').update(value).digest('hex')
}

function citedVersion(item: ResearchEvidence, sources: Source[]) {
  if (item.kind === 'analysis') {
    // sourceIds lists every mounted document. Only the cited calculation
    // and its recorded result are known to have been selected.
    if (!item.code || !item.excerpt || item.sha256 !== digest(item.code)) return
    return JSON.stringify(['analysis', item.sha256, digest(item.excerpt)])
  }
  if (!item.url) return
  if (item.kind === 'abstract') {
    const saved = sources.some(
      (s) => !s.id && s.url === item.url && s.title === item.title && s.excerpt === item.excerpt,
    )
    if (saved && item.excerpt) return JSON.stringify([item.url, [null, item.title, item.excerpt]])
    return
  }
  const source = sources.find((s) => s.id && s.id === item.sourceId)
  if (!source || source.url !== item.url || source.title !== item.title || !item.sha256) return
  const expected = item.kind === 'passage' ? source.textSha256 : source.sha256
  if (item.sha256 !== expected) return
  // A document and its passages refer to the same published version.
  return JSON.stringify([source.url, source.sha256 ?? expected])
}

// The run's research log also contains discarded alternatives. Scope each
// comparison to the citations attached to the actual candidate under review.
export function sourceVersions(run: Run, candidate = run.pendingSelection ?? run.selectedAttempt) {
  if (!candidate) return []
  const attempt = run.attempts?.[candidate - 1]
  if (!attempt) return
  const versions = new Set<string>()
  for (const { evidenceId } of attempt.citations ?? []) {
    const item = run.evidence?.find((e) => e.id === evidenceId)
    const version = item && citedVersion(item, run.sources ?? [])
    if (!version) return
    versions.add(version)
  }
  return [...versions].sort()
}

export function sameReferences(a: Run, b: Run, aCandidate?: number, bCandidate?: number) {
  if (a.reference !== b.reference) return false
  const before = sourceVersions(a, aCandidate)
  return before !== undefined && isDeepStrictEqual(before, sourceVersions(b, bCandidate))
}

// Input identity remains independent of the answer for overlap checks. Only
// public user contracts belong here. Never fingerprint a holdout for recall.
function specification(value: unknown) {
  return digest(JSON.stringify(value, (_, v) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.keys(v).sort().map((key) => [key, v[key]]))
      : v,
  ))
}

function publicContract({ expected, match, scoring, fileTask: files }: Pick<Check, 'expected' | 'match' | 'scoring' | 'fileTask'>) {
  // File tasks can declare outputs without references. A previous digest
  // lacking the delivery contract cannot certify which path or reply was due.
  const outputs = files && [...deliveryPaths(files)].sort()
  return specification([
    expected, match, scoring, files?.outputs, files?.evaluators, files?.encodings,
    ...(files && outputs ? [outputs, replyMode({ outputs, reply: files.reply })] : []),
  ])
}

function publicContracts(run: Run, records?: Records) {
  const cases: Record<string, string> = {}
  const seen = new Set<string>()
  // A correction applies to descendants, even when a later trial exercises
  // another input. Follow only this branch and this project's public records.
  let current: Run | undefined = run
  while (current && !seen.has(current.id)) {
    seen.add(current.id)
    if ((current.projectId ?? current.id) !== (run.projectId ?? run.id) ||
        current.goal !== run.goal || current.reference !== run.reference) break
    const { trial, fileTask, expected, scoring, exact }: Run = current
    // Older runs may retain a user-supplied contract only on the comparison.
    // Prefer the submitted inputs over a subsequently bound review plan.
    const trialKey = trial && digest(caseKey(trial, fileTask))
    if (trialKey && (expected !== undefined || scoring || fileTask || exact)) {
      cases[trialKey] ??= publicContract({
        expected: expected ?? '', match: exact || (!!fileTask && !scoring) ? 'exact' : 'rubric', scoring, fileTask,
      })
    }
    for (const { check, kind, source } of current.comparisons ?? []) {
      if (kind !== 'regression' && !(kind === 'development' && source === 'user')) continue
      cases[digest(caseKey(check.prompt, check.fileTask))] ??= publicContract(check)
    }
    // Removing the expected result from an existing trial is also a change.
    if (trialKey) cases[trialKey] ??= specification(['', 'rubric', null, null, null, null])
    current = current.parentId ? records?.get(current.parentId) : undefined
  }
  return cases
}

export function rules(run: Run, records?: Records, candidate?: number) {
  const versions = sourceVersions(run, candidate)
  if (!versions) return ''
  const base = digest(JSON.stringify([run.goal, run.reference, versions]))
  const cases = publicContracts(run, records)
  return JSON.stringify([base, Object.fromEntries(Object.entries(cases).sort())])
}

// An unrelated public example is compatible. A changed answer or comparator
// on the same input invalidates reuse. Legacy hashes lack the case contracts.
export function compatibleRules(a: string, b: string): boolean {
  if (!a || !b) return false
  if (a === b) return true
  const read = (s: string): [string, Record<string, string>] =>
    s.startsWith('[') ? JSON.parse(s) : [s, {}]
  const [left, before] = read(a)
  const [right, after] = read(b)
  if (left !== right) return false
  if (!a.startsWith('[') || !b.startsWith('['))
    return !Object.keys(before).length && !Object.keys(after).length
  return Object.entries(before).every(([key, value]) => !(key in after) || after[key] === value)
}

export function sameRules(a: Run, b: Run, aCandidate?: number, bCandidate?: number) {
  return compatibleRules(rules(a, undefined, aCandidate), rules(b, undefined, bCandidate))
}

export function sameExecution(a: Run, b: Run) {
  return !!a.executionEnvironment && a.executionEnvironment === b.executionEnvironment &&
    a.mode === b.mode && (a.harness ?? 'codex') === (b.harness ?? 'codex') &&
    a.harnessVersion === b.harnessVersion && a.actor === b.actor && a.modelRoute === b.modelRoute &&
    (a.actorWireApi ?? actorWire(a.harness ?? 'codex')) === (b.actorWireApi ?? actorWire(b.harness ?? 'codex')) &&
    a.actorThinkingLevel === b.actorThinkingLevel && a.planner === b.planner &&
    a.plannerThinkingLevel === b.plannerThinkingLevel
}

// Preserve the previous last-test gate while retaining different outcomes of
// a retry. Copy in rowid order to preserve ordering when timestamps are tied.
export function evidenceTables(db: DatabaseSync) {
  db.exec(`
    ALTER TABLE method_observations RENAME TO previous_observations;
    CREATE TABLE method_observations(
      id TEXT NOT NULL, version INTEGER NOT NULL, project TEXT NOT NULL, run TEXT NOT NULL, operation TEXT NOT NULL,
      fingerprint TEXT NOT NULL, result TEXT NOT NULL, at INTEGER NOT NULL,
      PRIMARY KEY(id,version,project,run,operation,fingerprint,result),
      FOREIGN KEY(id,version) REFERENCES revisions(id,version) ON DELETE CASCADE
    ) STRICT;
    INSERT INTO method_observations SELECT * FROM previous_observations ORDER BY rowid;
    DROP TABLE previous_observations;
    CREATE TABLE method_feedback(
      id TEXT NOT NULL, version INTEGER NOT NULL, project TEXT NOT NULL, run TEXT NOT NULL,
      result TEXT NOT NULL CHECK(result IN ('effective','not_applicable')),
      PRIMARY KEY(id,version,project,run),
      FOREIGN KEY(id,version) REFERENCES revisions(id,version) ON DELETE CASCADE
    ) STRICT;
  `)
}

export type PublicAssessment = 'measured' | 'conflict'

// The optional assessment map lets recall_project explain excluded cases
// without presenting conflicting scores as a reliable historical judgment.
export function publicPairs(
  rows: Comparison[],
  visible: (value: unknown) => string | undefined,
  assessments?: Map<Comparison, PublicAssessment>,
) {
  const pairs = new Map<string, { original: boolean; candidate: boolean } | null>()
  const contracts = new Map<string, string>()
  const keys = new Map<Comparison, string>()
  for (const row of rows) {
    if (
      (row.kind !== 'development' && row.kind !== 'regression' && row.kind !== 'ablation') ||
      (row.review && row.review.status !== 'accept') ||
      !visible(row.check.prompt)
    )
      continue
    const outcome = comparisonOutcome(row)
    if (outcome === 'unresolved') continue
    const conflict = outcome === 'conflict'
    if (row.kind === 'ablation') {
      assessments?.set(row, conflict ? 'conflict' : 'measured')
      continue
    }
    const key = caseKey(row.check.prompt, row.check.fileTask)
    if (assessments) keys.set(row, key)
    // Two outcomes can agree by accident even when different graders or
    // deliverables applied. A run-level summary cannot pick one of them.
    const contract = specification([publicContract(row.check), row.check.requirements, row.check.protocol, row.grading?.version])
    if (conflict || (contracts.has(key) && contracts.get(key) !== contract)) {
      pairs.set(key, null)
      continue
    }
    contracts.set(key, contract)
    const prior = pairs.get(key)
    const pair = {
      original: effectiveStatus(row, 'original') === 'pass',
      candidate: effectiveStatus(row, 'candidate') === 'pass',
    }
    if (prior === undefined) pairs.set(key, pair)
    else if (prior && (prior.original !== pair.original || prior.candidate !== pair.candidate))
      pairs.set(key, null)
  }
  for (const [row, key] of keys) assessments?.set(row, pairs.get(key) ? 'measured' : 'conflict')
  const result: PublicPairs = { total: 0, original: 0, candidate: 0, improved: 0, regressed: 0 }
  for (const pair of pairs.values()) {
    if (!pair) continue
    result.total++
    if (pair.original) result.original++
    if (pair.candidate) result.candidate++
    if (!pair.original && pair.candidate) result.improved++
    if (pair.original && !pair.candidate) result.regressed++
  }
  return result
}

export function state(db: DatabaseSync, item: KnowledgeItem, scope?: Run, original?: Run, context?: string): KnowledgeItem {
  const { id, version } = item
  const spec = db.prepare('SELECT * FROM method_specs WHERE id=? AND version=?').get(id, version)
  const project = scope ? (scope.projectId ?? scope.id) : item.projectId
  const review = db
    .prepare('SELECT * FROM method_reviews WHERE id=? AND version=? AND project=?')
    .get(id, version, project)
  const general = spec?.scope === 'general'
  const baseline = review?.rules ?? spec?.rules ?? (original && rules(original))
  const active = general || (scope && typeof baseline === 'string' && compatibleRules(context ?? rules(scope), baseline))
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
    const access = db.prepare('SELECT tested FROM method_access WHERE id=? AND version=? AND project=?')
      .get(id, version, project)
    if (!access || access.tested) result.lastTest = last('test')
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
  // resumed run share a receipt per outcome, preserving failures on retry.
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
