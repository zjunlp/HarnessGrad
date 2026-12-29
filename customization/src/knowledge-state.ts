import { createHash } from 'node:crypto'
import { actorWire } from './harness.ts'
import { comparisonVersion } from './baseline.ts'
import type { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import type { Check, Comparison, ResearchEvidence, Run, Skill, Source } from '../contract.ts'
import { deliveryPaths, openCollection, replyMode } from './file-contract.ts'
import { serviceGrading } from './service-contract.ts'
import { caseKey, type Records } from './records.ts'
import { criterionTiming, effectiveStatus, freshPair } from './assessment-score.ts'
import { currentDisputes, evidenceResult, statusWithDisputes } from './field/disputes.ts'
import { comparisonOutcome, contrastScope, publicComparison, sameDeployment } from './contrast-contract.ts'
import { componentChanges } from './contrast.ts'
import { repeatEvidence } from './repeat-evidence.ts'
import { canRecallSession } from './knowledge-filter.ts'
import { canReceiveHistoricalSource, resolveComparisonSource } from './controls.ts'
import type { KnowledgeItem, MethodReceipt, MethodResult, PublicPairs, PublicRepeats } from './knowledge-contract.ts'

export const methodTables = `
    CREATE TABLE IF NOT EXISTS method_specs(
      id TEXT NOT NULL, version INTEGER NOT NULL, scope TEXT NOT NULL, rules TEXT NOT NULL, script TEXT,
      PRIMARY KEY(id,version), FOREIGN KEY(id,version) REFERENCES revisions(id,version) ON DELETE CASCADE
    ) STRICT;
    CREATE TABLE IF NOT EXISTS method_reviews(
      id TEXT NOT NULL, version INTEGER NOT NULL, project TEXT NOT NULL, run TEXT NOT NULL,
      active INTEGER NOT NULL, reviewed INTEGER NOT NULL,
      PRIMARY KEY(id,version,project), FOREIGN KEY(id,version) REFERENCES revisions(id,version) ON DELETE CASCADE
    ) STRICT;
    CREATE TABLE IF NOT EXISTS method_grants(
      id TEXT NOT NULL, version INTEGER NOT NULL, project TEXT NOT NULL, allowed INTEGER NOT NULL,
      PRIMARY KEY(id,version,project), FOREIGN KEY(id,version) REFERENCES revisions(id,version) ON DELETE CASCADE
    ) STRICT;
  `

function digest(value: string) {
  return createHash('sha256').update(value).digest('hex')
}

function citedVersion(item: ResearchEvidence, sources: Source[]) {
  if (item.kind === 'analysis') {
    // sourceIds lists every mounted document. Only the cited calculation
    // and its recorded result are known to have been selected.
    if (!item.code || (!item.excerpt && !item.outputs?.length) || item.sha256 !== digest(item.code)) return
    return JSON.stringify(['analysis', item.sha256, digest(item.excerpt), item.packages?.sha256,
      item.outputs?.map(file => [file.name, file.sha256])])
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
export function sourceVersions(run: Run, candidate = run.selectedAttempt) {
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
    ...(files && outputs ? [outputs, openCollection(files), replyMode(files)] : []),
    // caseKey deliberately omits all service grading. Include the empty
    // contract too: a legacy digest cannot attest that no checks applied.
    ...(files?.service ? [serviceGrading(files.service)] : []),
  ])
}

type RuleHistory = Pick<Records, 'get'>

function publicContracts(run: Run, records?: RuleHistory) {
  const cases: Record<string, string> = {}
  const regressions: Record<string, string> = {}
  const seen = new Set<string>()
  // A correction applies to descendants, even when a later trial exercises
  // another input. Follow only this branch and this project's public records.
  let current: Run | undefined = run
  while (current && !seen.has(current.id)) {
    seen.add(current.id)
    if ((current.projectId ?? current.id) !== (run.projectId ?? run.id) ||
        current.goal !== run.goal || current.reference !== run.reference) break
    if (current !== run && !canRecallSession(current, run, records)) break
    const { trial, fileTask, expected, scoring, exact }: Run = current
    // Older runs may retain a user-supplied contract only on the comparison.
    // Prefer the submitted inputs over a subsequently bound review plan.
    const trialKey = trial && digest(caseKey(trial, fileTask))
    if (trialKey && (expected !== undefined || scoring || fileTask || exact)) {
      cases[trialKey] ??= publicContract({
        expected: expected ?? '', match: exact || (!!fileTask && !scoring) ? 'exact' : 'rubric', scoring, fileTask,
      })
    }
    for (const row of current.comparisons ?? []) {
      if (!publicComparison(row)) continue
      if (row.sourceRunId && !canReceiveHistoricalSource(run, resolveComparisonSource(current, row, records), records)) continue
      const { check, kind, source } = row
      if (kind !== 'regression' && !(kind === 'development' && source === 'user')) continue
      // A copied regression can predate a correction in an intervening
      // parent. Use it only when no direct user trial survives on the branch.
      const contracts = kind === 'regression' ? regressions : cases
      contracts[digest(caseKey(check.prompt, check.fileTask))] ??= publicContract(check)
    }
    // Removing the expected result from an existing trial is also a change.
    if (trialKey) cases[trialKey] ??= specification(['', 'rubric', null, null, null, null])
    current = current.parentId ? records?.get(current.parentId, run.projectId ?? run.id) : undefined
  }
  return { ...regressions, ...cases }
}

export function rules(run: Run, records?: RuleHistory, candidate?: number) {
  const versions = sourceVersions(run, candidate)
  if (!versions) return ''
  const base = digest(JSON.stringify([run.goal, run.reference, versions, ...(run.dailyRequest ? [run.dailyRequest] : [])]))
  const cases = publicContracts(run, records)
  return JSON.stringify([base, Object.fromEntries(Object.entries(cases).sort())])
}

// Different answers or comparators on the same input are relevant to a
// comparison. Adding an unrelated example does not change prior conditions.
export function compatibleRules(a: string, b: string): boolean {
  if (!a || !b) return false
  if (a === b) return true
  const read = (s: string): [string, Record<string, string>] => JSON.parse(s)
  const [left, before] = read(a)
  const [right, after] = read(b)
  if (left !== right) return false
  return Object.entries(before).every(([key, value]) => !(key in after) || after[key] === value)
}

export function sameRules(a: Run, b: Run, aCandidate?: number, bCandidate?: number, records?: RuleHistory) {
  return compatibleRules(rules(a, records, aCandidate), rules(b, records, bCandidate))
}

export function sameExecution(a: Run, b: Run) {
  return !!a.executionEnvironment && a.executionEnvironment === b.executionEnvironment &&
    a.mode === b.mode && (a.harness ?? 'codex') === (b.harness ?? 'codex') &&
    a.harnessVersion === b.harnessVersion && a.actor === b.actor && a.modelRoute === b.modelRoute &&
    (a.actorWireApi ?? actorWire(a.harness ?? 'codex')) === (b.actorWireApi ?? actorWire(b.harness ?? 'codex')) &&
    a.actorThinkingLevel === b.actorThinkingLevel && a.planner === b.planner &&
    a.plannerThinkingLevel === b.plannerThinkingLevel &&
    a.grader === b.grader && a.graderThinkingLevel === b.graderThinkingLevel
}

export const evidenceTables = `
    CREATE TABLE method_observations(
      id TEXT NOT NULL, version INTEGER NOT NULL, project TEXT NOT NULL, run TEXT NOT NULL, operation TEXT NOT NULL,
      result TEXT NOT NULL, at INTEGER NOT NULL,
      observationId TEXT NOT NULL, generation TEXT, warning INTEGER,
      failure TEXT CHECK(failure IN ('timeout','sandbox','output_limit','encoding','execution','withheld')),
      PRIMARY KEY(id,version,project,run,observationId),
      FOREIGN KEY(id,version) REFERENCES revisions(id,version) ON DELETE CASCADE
    ) STRICT;
    CREATE TABLE method_feedback(
      id TEXT NOT NULL, version INTEGER NOT NULL, project TEXT NOT NULL, run TEXT NOT NULL,
      seq INTEGER PRIMARY KEY, at INTEGER NOT NULL,
      result TEXT NOT NULL CHECK(result IN ('effective','not_applicable','clear')), reason TEXT,
      FOREIGN KEY(id,version) REFERENCES revisions(id,version) ON DELETE CASCADE
    ) STRICT;
    CREATE INDEX feedback_by_run ON method_feedback(id,version,project,run,seq);
    CREATE VIEW current_feedback AS
      SELECT * FROM method_feedback WHERE result!='clear' AND seq IN
        (SELECT max(seq) FROM method_feedback GROUP BY id,version,project,run);
  `

export type PublicAssessment = { status: 'measured' | 'conflict'; repeats?: PublicRepeats }

export function deploymentReplay(run: Run, baseline?: Skill[]) {
  if (run.assessment?.comparison === 'repeat' || sameDeployment(run.assessment?.scope)) return true
  const selected = run.skills ?? (run.skill ? [run.skill] : run.attempts?.[(run.selectedAttempt ?? 0) - 1]?.skills)
  return !!baseline && !!selected && sameDeployment(contrastScope(componentChanges(baseline, selected)))
}

// Missing and foreign baselines cannot stand in for a bare deployment.
export function publicBaseline(run: Run, records: Records, target = run) {
  // A standalone contrast uses the full parent installation on the left.
  const { id } = comparisonVersion(run)
  if (!id) return []
  const project = run.projectId ?? run.id
  const baseline = records.get(id, project)
  if (!baseline || baseline.id !== id || (baseline.projectId ?? baseline.id) !== project) return
  if (!canRecallSession(baseline, target, records)) return
  return baseline.skills ?? (baseline.skill ? [baseline.skill] : [])
}

// Repeats are observations of the same input, never additional public pairs.
export function addRepeats(target: { repeats?: PublicRepeats }, source?: PublicRepeats) {
  for (const side of ['original', 'candidate'] as const) {
    const counts = source?.[side]
    if (!counts) continue
    const result = ((target.repeats ??= {})[side] ??= { pass: 0, fail: 0, uncertain: 0 })
    for (const status of ['pass', 'fail', 'uncertain'] as const) result[status] += counts[status]
  }
}

// The optional assessment map lets recall_project explain excluded cases
// without presenting conflicting scores as a reliable historical judgment.
export function publicPairs(
  rows: Comparison[],
  eligiblePrompt: (row: Comparison) => string | undefined,
  assessments?: Map<Comparison, PublicAssessment>,
  run?: Run,
) {
  const objections = run && currentDisputes(run)
  const positions = new Map(run?.comparisons?.map((row, index) => [row, index + 1]))
  const tickets = new Map(run?.executionHistory?.map(t => [t.id, t]))
  const pairs = new Map<string, { original: boolean; candidate: boolean } | null>()
  const contracts = new Map<string, string>()
  const keys = new Map<Comparison, string>()
  for (const row of rows) {
    if (
      !publicComparison(row) ||
      (row.review && row.review.status !== 'accept') ||
      !eligiblePrompt(row)
    )
      continue
    const outcome = comparisonOutcome(row)
    if (outcome === 'unresolved') continue
    const conflict = outcome === 'conflict'
    if (!conflict && row.kind !== 'ablation') {
      const comparison = positions.get(row)
      if (criterionTiming(row) !== 'prior') continue
      if (run && comparison) {
        if (tickets.size && !freshPair(row, tickets, run.assessment)) continue
        if ((['original', 'candidate'] as const).some(side => {
          const result = evidenceResult(run, { comparison, side }, objections)
          return result !== 'pass' && result !== 'fail'
        })) continue
      }
    }
    if (row.kind === 'ablation') {
      assessments?.set(row, { status: conflict ? 'conflict' : 'measured' })
      continue
    }
    const key = caseKey(row.check.prompt, row.check.fileTask)
    keys.set(row, key)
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
  const result: PublicPairs = { total: 0, original: 0, candidate: 0, improved: 0, regressed: 0 }
  const measured = [...keys].flatMap(([row, key]) => pairs.get(key) ? [row] : [])
  // The same graded answer receiving opposite verdicts also undermines
  // the first measurement. Different answers remain separate observations.
  const disputes = new Set<Comparison>()
  const read = objections && statusWithDisputes(objections, measured)
  const repeats = (['original', 'candidate'] as const).map(side => ({
    side, evidence: repeatEvidence(measured, side, 'development', [], disputes, read),
  }))
  for (const row of disputes) pairs.set(keys.get(row)!, null)
  for (const [row, key] of keys)
    assessments?.set(row, { status: pairs.get(key) ? 'measured' : 'conflict' })
  for (const { side, evidence } of repeats) {
    for (const [row, readings] of evidence) {
      if (!readings.length || !pairs.get(keys.get(row)!)) continue
      const counts = { pass: 0, fail: 0, uncertain: 0 }
      for (const reading of readings) if (reading.status !== 'observed') counts[reading.status]++
      addRepeats(result, { [side]: counts })
      const assessment = assessments?.get(row)
      if (assessment) addRepeats(assessment, { [side]: counts })
    }
  }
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

export function state(
  db: DatabaseSync, item: KnowledgeItem, scope?: Run, context?: string,
): KnowledgeItem {
  const { id, version } = item
  const spec = db.prepare('SELECT * FROM method_specs WHERE id=? AND version=?').get(id, version)
  const project = scope ? (scope.projectId ?? scope.id) : item.projectId
  const review = db
    .prepare('SELECT * FROM method_reviews WHERE id=? AND version=? AND project=?')
    .get(id, version, project)
  const general = spec?.scope === 'general'
  const disabledByOwner = project !== item.projectId && !!db.prepare(
    'SELECT 1 FROM method_reviews WHERE id=? AND version=? AND project=? AND active=0',
  ).get(id, version, item.projectId)
  const result: KnowledgeItem = {
    ...item,
    appliesTo: general ? 'general' : 'rules',
    scopeRunId: scope?.id ?? item.runId,
    state: disabledByOwner || review?.active === 0 ? 'inactive' : 'active',
    ...(disabledByOwner && { disabledByOwner }),
    // A difference describes the conditions. It never controls access or execution.
    ...(project === item.projectId && !general && context !== undefined && !compatibleRules(context, String(spec?.rules ?? '')) &&
      { contextChanged: true }),
    ...(review && { reviewedAt: Number(review.reviewed) }),
  }
  if (typeof spec?.script === 'string') {
    const grant = db
      .prepare('SELECT allowed FROM method_grants WHERE id=? AND version=? AND project=?')
      .get(id, version, project)
    result.script = spec.script
    result.authorized = grant ? !!grant.allowed : project === item.projectId
  }
  return result
}

export interface Observation {
  operation: 'test' | 'apply'
  result: MethodResult
  receipt: MethodReceipt
}
export function observe(db: DatabaseSync, run: Run, item: KnowledgeItem, observation: Observation, generation?: string) {
  // A repeated call has a new receipt. A replay of that receipt counts once.
  const { receipt } = observation
  db.prepare(`INSERT OR IGNORE INTO method_observations
    (id,version,project,run,operation,result,at,observationId,generation,failure,warning)
    VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(
    item.id,
    item.version,
    run.projectId ?? run.id,
    run.id,
    observation.operation,
    observation.result,
    Date.now(),
    receipt.observationId,
    generation ?? null,
    receipt.failure ?? null,
    Number(!!receipt.warning),
  )
}
