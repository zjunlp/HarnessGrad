// node tools/replay-acceptance.ts [--root DIR] DATABASE|databases.txt|summary.json ...
// All paths, including those inside manifests, are relative to --root (default cwd).
// A JSON audit pins the cohort and the authoritative copy of each run. Without it,
// conflicting copies are rejected. Exit 1 means missing, inconsistent or unreadable
// receipts or a failed projection check. An older summary-only receipt is counted
// as such and never included in the fromEvidence denominator.
//
// Read receipts directly. Opening a Records service would run migrations and recovery.
// Only the selected revision is evaluated. No model, actor, grader or plugin is run.
import { copyFileSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { isDeepStrictEqual, parseArgs } from 'node:util'
import type { Run } from '../contract.ts'
import { acceptanceCoverage } from '../src/acceptance-evidence.ts'
import { consoleSnapshot } from '../src/console-snapshot.ts'
import { needsDeliveryReview } from '../src/review-policy.ts'
import { summarizeField } from '../src/field/session.ts'
import { components, commissionSummary } from '../src/decision.ts'
import { executions } from '../src/project-journal.ts'

type Entry = { file: string; run: Run; baseline: Run | undefined }
type Pin = { file: string; stage: string; candidate: number; scores: unknown[] }
type Summary = ReturnType<typeof commissionSummary | typeof summarizeField>

function signature(file: string) {
  const stat = statSync(file, { throwIfNoEntry: false, bigint: true })
  return stat?.size ? [stat.ino, stat.size, stat.mtimeNs] : undefined
}

// SQLite immutable mode avoids writing a shared-memory sidecar but ignores WAL.
// For a closed, uncheckpointed database let SQLite open a private copy with its WAL.
// Reject concurrent updates rather than combining inconsistent snapshots.
function readRuns(file: string) {
  const snapshot = () => [signature(file), signature(file + '-wal'), signature(file + '-journal')]
  const start = snapshot()
  if (!start[0] || start[2]) throw new Error('unavailable database')
  const dir = start[1] && mkdtempSync(join(tmpdir(), 'hg-replay-'))
  try {
    const copy = dir && join(dir, 'receipt.sqlite')
    if (copy) {
      copyFileSync(file, copy)
      copyFileSync(file + '-wal', copy + '-wal')
    }
    const db = new DatabaseSync(copy || pathToFileURL(file).href + '?immutable=1', { readOnly: true })
    try {
      db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON')
      // Match Records.get without opening the writer. Older receipts can predate the journal.
      const journal = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='execution_receipts'").get()
      const runs = new Map<string, Run>()
      for (const { id, data } of db.prepare('SELECT id, data FROM runs').iterate()) {
        const run = JSON.parse(String(data)) as Run
        if (typeof id !== 'string' || run.id !== id || runs.has(id)) throw new Error('invalid receipt')
        const history = journal && executions(db, id)
        if (history) run.executionHistory = history
        runs.set(id, run)
      }
      if (!isDeepStrictEqual(start, snapshot())) throw new Error('database changed')
      return runs
    } finally {
      db.close()
    }
  } finally {
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
}

function scores(run: Run) {
  return run.comparisons?.map(c => (run.stage === 'ready' ? c.candidateVerdict : c.originalVerdict)?.status ?? null)
}

function measure({ file, run, baseline }: Entry): Summary {
  if (!run.comparisons || (run.baselineId && !components(baseline).length))
    throw new Error('missing comparisons or baseline')
  if (run.stage === 'ready' && !components(run).length) throw new Error('missing candidate')
  return run.acceptance?.field
    ? summarizeField(run, join(dirname(file), 'environments'), components(baseline))
    : commissionSummary(run, components(baseline))
}

// Never serialize the original summary, error text, assessment, paths, or Console responses.
// Only service-defined enums and counts may leave this process.
function facts({ assessment }: Summary) {
  const { baseline, fulfillment, comparison, gains, losses, paired, efficiency } = assessment
  return {
    baseline, fulfillment, comparison, gains, losses, paired,
    gaps: assessment.gaps?.length ?? 0,
    ...(efficiency && { efficiency: efficiency.filter(item => item.role === 'objective').map(item => item.status) }),
  }
}

function publicReport(run: Run, summary: Summary, coverage: Run['coverage']) {
  const model = { model: '', apiKey: '', baseUrl: '' }
  const { conclusion, limitations, assessment } = summary
  const view = consoleSnapshot({ ...run, conclusion, limitations, assessment, coverage }, {
    planner: model, actor: model,
    status: { available: false, harnesses: [], mode: 'offline', planner: '', actor: '', example: { goal: '', trial: '' } },
  })
  if (!isDeepStrictEqual(view.assessment, summary.assessment) ||
      view.conclusion !== summary.conclusion || !isDeepStrictEqual(view.coverage, coverage)) return 'mismatch'
  const space = view.acceptance
  if (space && ('resources' in space || 'notes' in space ||
      space.proofs.some(p => 'detail' in p) || space.cases.some(c => 'draft' in c))) return 'private-fields'
  return 'ok'
}

function replay(entry: Entry) {
  const { run } = entry
  const stored = measure(entry)
  const selected = scores(run)!
  const data = {
    stage: run.stage, deliveryRecorded: !!run.delivery,
    leadOpinionRecorded: !!run.selectionRationale?.decision,
    firstAnswers: { passed: selected.filter(v => v === 'pass').length, total: selected.length },
    fromSavedCoverage: facts(stored),
  }
  const space = run.acceptance
  if (!space) return { ...data, compatibility: 'summary-only', report: publicReport(run, stored, run.coverage) }
  if (space.status !== 'completed' || space.candidate !== (run.selectedAttempt ?? 0) ||
      (!space.field && !space.conditions?.length) || !space.proofs || !space.cases) throw new Error('inconsistent acceptance')
  // This derivation updates comparison annotations. Never run it on the source object.
  const copy = structuredClone(entry)
  const coverage = acceptanceCoverage(copy.run, copy.run.acceptance!)
  copy.run.coverage = coverage
  const rebuilt = measure(copy)
  return {
    ...data,
    compatibility: 'recomputed',
    reviewerOpinions: space.field?.report?.findings.length ?? 0,
    savedPassed: run.coverage?.filter(r => r.status === 'passed').length,
    savedRequirements: run.coverage?.length,
    recomputedPassed: coverage.filter(r => r.status === 'passed').length,
    requirements: coverage.length,
    fromEvidence: facts(rebuilt),
    report: publicReport(copy.run, rebuilt, coverage),
  }
}

function distribution(items: string[]) {
  return Object.fromEntries([...Map.groupBy(items, x => x)].map(([key, rows]) => [key, rows.length]))
}

export function replayAcceptance(files: string[], root = process.cwd()) {
  const paths = new Set<string>()
  const pins = new Map<string, Pin>()
  const issues: { code: string; id?: string }[] = []
  const short = (id: string) => /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(id) ? id.slice(0, 8) : undefined
  for (const input of files) {
    const path = resolve(root, input)
    if (input.endsWith('.json')) {
      // Audit summaries contain [time, run ID, database, stage, candidate number, selected scores, ...].
      for (const [, id, name, stage, candidate, scores] of JSON.parse(readFileSync(path, 'utf8'))) {
        if (typeof id !== 'string' || !Array.isArray(scores) || pins.has(id)) throw new Error('invalid audit index')
        const file = resolve(root, name)
        pins.set(id, { file, stage, candidate, scores })
        paths.add(file)
      }
      if (!pins.size) throw new Error('empty audit index')
    } else if (input.endsWith('.txt')) {
      for (const name of readFileSync(path, 'utf8').split(/\r?\n/)) if (name.trim()) paths.add(resolve(root, name.trim()))
    } else paths.add(path)
  }
  if (!paths.size) throw new Error('no input')
  const groups = new Map<string, Entry[]>()
  let completed = 0, excluded = 0, duplicates = 0
  for (const file of paths) {
    try {
      const runs = readRuns(file)
      for (const [id, run] of runs) {
        if (!needsDeliveryReview(run) || (run.stage !== 'ready' && run.stage !== 'unchanged')) continue
        completed++
        if (run.mode !== 'live' || run.parentId || run.comparisons?.some(c => c.kind === 'ablation')) {
          excluded++
          continue
        }
        const entries = groups.get(id) ?? []
        entries.push({ file, run, baseline: run.baselineId ? runs.get(run.baselineId) : undefined })
        groups.set(id, entries)
      }
    } catch {
      issues.push({ code: 'database-unavailable' })
    }
  }
  const rows = []
  const goals = new Set<string>()
  const targets = pins.size ? pins.keys() : groups.keys()
  for (const id of targets) {
    const pin = pins.get(id)
    const copies = groups.get(id) ?? []
    duplicates += Math.max(0, copies.length - 1)
    // Never choose an arbitrary copy when a replay saved a different receipt under the same ID.
    const entry = pin ? copies.find(c => c.file === pin.file) :
      copies.every(c => isDeepStrictEqual(c.run, copies[0].run) && isDeepStrictEqual(c.baseline, copies[0].baseline))
        ? copies[0] : undefined
    const ref = short(id)
    if (!entry) {
      issues.push({ id: ref, code: pin ? 'missing-original' : 'ambiguous-copies' })
      continue
    }
    const { run } = entry
    if (pin && (run.stage !== pin.stage || (run.selectedAttempt ?? 0) !== pin.candidate || !isDeepStrictEqual(scores(run), pin.scores))) {
      issues.push({ id: ref, code: 'audit-mismatch' })
      continue
    }
    try {
      const row = replay(entry)
      rows.push({ id: ref, ...row })
      goals.add(run.goal)
      if (row.report !== 'ok') issues.push({ id: ref, code: row.report })
    } catch {
      issues.push({ id: ref, code: 'incompatible-receipt' })
    }
  }
  return {
    databases: paths.size, completed, excluded, duplicates, audited: pins.size,
    runs: rows.length, distinctGoals: goals.size,
    fromSavedCoverage: distribution(rows.map(r => r.fromSavedCoverage.fulfillment)),
    fromEvidence: distribution(rows.flatMap(r => 'fromEvidence' in r ? [r.fromEvidence.fulfillment] : [])),
    compatibility: distribution(rows.map(r => r.compatibility)),
    reports: distribution(rows.map(r => r.report)),
    issues, rows,
  }
}

if (import.meta.main) {
  try {
    const { values, positionals } = parseArgs({ options: { root: { type: 'string' } }, allowPositionals: true })
    const report = replayAcceptance(positionals, values.root)
    console.log(JSON.stringify(report, null, 2))
    if (report.issues.length || !report.runs) process.exitCode = 1
  } catch {
    console.error('Usage: node tools/replay-acceptance.ts [--root DIR] DATABASE|databases.txt|summary.json ...')
    process.exitCode = 2
  }
}
