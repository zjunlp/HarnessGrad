import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import type { Run } from '../contract.ts'
import { conditionTitle } from '../src/acceptance-contract.ts'
import { componentDigest } from '../src/components.ts'
import { readEfficiency } from '../src/decision-efficiency.ts'
import { digest } from '../src/execution.ts'
import { bindReport } from '../src/field/advice.ts'
import { assemble } from '../src/field/observations.ts'
import { projectSchema, saveExecutions } from '../src/project-journal.ts'
import { replayAcceptance } from '../tools/replay-acceptance.ts'

const secret = 'private receipt text never included in reports'

function example(id: string): Run {
  return {
    id, policy: 'independent', deliveryReview: true, stage: 'unchanged', mode: 'live', title: secret,
    goal: secret, createdAt: 1, updatedAt: 2, planner: secret, actor: secret,
    harnessVersion: '1', activities: [], decision: 'review',
    comparisons: [{
      kind: 'validation', source: 'user',
      check: { label: secret, prompt: secret, expected: secret, purpose: secret, match: 'exact' },
      original: { output: secret, durationMs: 1, skillRead: false },
      originalVerdict: { status: 'pass', reason: secret },
      review: { status: 'accept', reason: secret },
    }],
    coverage: [{ source: 'goal', requirement: secret, kinds: ['research'], checks: [], independent: [], status: 'passed' }],
    acceptance: {
      id: secret, candidate: 0, status: 'completed', startedAt: 1, updatedAt: 2, notes: [secret], cases: [],
      conditions: [{
        id: 'C1', requirement: secret, description: secret, method: secret, kind: 'research',
        status: 'passed', proofIds: ['P1'], reason: secret,
      }],
      proofs: [{ id: 'P1', at: 1, conditionIds: ['C1'], kind: 'inspect_research', summary: secret, detail: secret, status: 'uncertain' }],
    },
  }
}

function receipts(t: TestContext, runs: Run[], wal = false) {
  const dir = mkdtempSync(join(tmpdir(), 'hg-receipts-'))
  const db = new DatabaseSync(join(dir, 'runs.sqlite'))
  t.after(() => {
    if (db.isOpen) db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  if (wal) db.exec('PRAGMA journal_mode=WAL')
  db.exec('CREATE TABLE runs (id TEXT PRIMARY KEY, data TEXT)')
  const insert = db.prepare('INSERT INTO runs VALUES (?, ?)')
  if (runs.some(run => run.executionHistory)) db.exec(projectSchema)
  for (const run of runs) {
    const { executionHistory, ...snapshot } = run
    insert.run(run.id, JSON.stringify(snapshot))
    if (executionHistory) saveExecutions(db, run)
  }
  if (!wal) db.close()
  return dir
}

test('replay checks evidence separately, excludes variants and leaves receipts unchanged', t => {
  const original = example('11223344-1234-1234-1234-123456789abc')
  const dir = receipts(t, [original, { ...original, id: 'variant', parentId: original.id }])
  const before = readFileSync(join(dir, 'runs.sqlite'))
  const report = replayAcceptance(['runs.sqlite'], dir)
  assert.deepEqual(report.issues, [])
  assert.equal(report.runs, 1)
  assert.equal(report.distinctGoals, 1)
  assert.equal(report.excluded, 1)
  assert.deepEqual(report.compatibility, { recomputed: 1 })
  const selected = report.rows.find(row => row.id === '11223344')
  assert.ok(selected && 'fromEvidence' in selected)
  assert.equal(selected.savedPassed, 1)
  assert.equal(selected.recomputedPassed, 0)
  assert.equal(selected.fromEvidence.fulfillment, 'unverified')
  assert.deepEqual(report.reports, { ok: 1 })
  assert.ok(!JSON.stringify(report).includes(secret))
  assert.deepEqual(readdirSync(dir), ['runs.sqlite'])
  assert.deepEqual(readFileSync(join(dir, 'runs.sqlite')), before)
})

test('replay verifies the scoped opinion against its original review without disclosing the report', t => {
  const run = example('11223344-1234-1234-1234-123456789abc')
  run.acceptance!.field = {}
  run.acceptance!.conditions = []
  run.acceptance!.proofs = []
  const snapshot = assemble(run, { root: '', baseline: [] })
  run.acceptance!.field.report = bindReport(snapshot, { findings: [], limitations: [secret] })
  const changed = { ...run, id: '22334455-1234-1234-1234-123456789abc' }
  const dir = receipts(t, [run, changed])
  const report = replayAcceptance(['runs.sqlite'], dir)
  assert.deepEqual(report.issues, [{ id: '22334455', code: 'incompatible-receipt' }])
  const [row] = report.rows
  assert.ok(row && 'fromEvidence' in row && row.opinionRecorded)
  assert.equal(row.fromEvidence.decision, 'no_selection')
  assert.equal(row.fromEvidence.fulfillment, 'notAssessed')
  assert.ok(!JSON.stringify(report).includes(secret))
})

test('a pinned audit selects the original despite an earlier replay copy and checks the selected scores', t => {
  const run = example('11223344-1234-1234-1234-123456789abc')
  const dir = receipts(t, [run], true)
  const other = receipts(t, [{ ...run, decision: 'keep' }])
  const index = ['time', run.id, 'runs.sqlite', run.stage, run.decision, ['pass'], secret]
  writeFileSync(join(dir, 'summary.json'), JSON.stringify([index]))
  writeFileSync(join(dir, 'databases.txt'), [join(other, 'runs.sqlite'), 'runs.sqlite'].join('\n'))
  const report = replayAcceptance(['databases.txt', 'summary.json'], dir)
  assert.equal(report.duplicates, 1)
  assert.deepEqual(report.historical, { review: 1 })
  assert.deepEqual(report.issues, [])
  assert.equal(replayAcceptance(['databases.txt'], dir).issues[0]?.code, 'ambiguous-copies')
  index[5] = ['fail']
  writeFileSync(join(dir, 'summary.json'), JSON.stringify([index]))
  assert.deepEqual(replayAcceptance(['summary.json'], dir).issues, [{ code: 'audit-mismatch', id: '11223344' }])
})

test('missing receipts, mismatched revisions and unknown baselines cannot manufacture evidence', t => {
  const run = example(secret)
  run.selectedAttempt = 1
  const dir = receipts(t, [run, { ...example('bad'), baselineId: 'missing' }])
  const report = replayAcceptance(['runs.sqlite', secret], dir)
  assert.equal(report.runs, 0)
  assert.deepEqual(report.issues.map(i => i.code), ['database-unavailable', 'incompatible-receipt', 'incompatible-receipt'])
  assert.ok(!JSON.stringify(report).includes(secret))
  assert.deepEqual(readdirSync(dir), ['runs.sqlite'])
})

test('candidate replay uses the candidate verdict and reports only public choices and action codes', t => {
  const run = example('11223344-1234-1234-1234-123456789abc')
  run.stage = 'ready'
  run.skills = [{ name: 'project', summary: secret, markdown: secret }]
  run.selectedAttempt = run.acceptance!.candidate = 1
  run.acceptance!.recoveryKey = secret
  const row = run.comparisons![0]
  row.candidate = { output: secret, durationMs: 2, skillRead: true }
  row.candidateVerdict = { status: 'fail', reason: secret }
  const report = replayAcceptance(['runs.sqlite'], receipts(t, [run]))
  assert.deepEqual(report.issues, [])
  const selected = report.rows[0]
  assert.ok('fromEvidence' in selected)
  assert.deepEqual(selected.firstAnswers, { passed: 0, total: 1 })
  assert.equal(selected.fromEvidence.decision, 'no_selection')
  assert.ok(selected.fromEvidence.action)
  assert.ok(selected.fromEvidence.owner)
  assert.ok(!JSON.stringify(report).includes(secret))
})

test('replay records historical adoption but cannot issue a new choice from scores alone', t => {
  const run = example('11223344-1234-1234-1234-123456789abc')
  run.stage = 'ready'
  run.skills = [{ name: 'project', summary: secret, markdown: secret }]
  run.selectedAttempt = run.acceptance!.candidate = 1
  run.decision = 'adopt'
  run.acceptance!.conditions[0].kind = 'behavior'
  run.acceptance!.proofs[0] = { ...run.acceptance!.proofs[0], kind: 'comparison', comparison: 1, status: 'pass' }
  run.comparisons![0].review!.covers = [conditionTitle(run.acceptance!.conditions[0])]
  run.coverage = [{ source: 'goal', requirement: secret, kinds: ['behavior'], checks: [1], independent: [1], status: 'passed' }]
  const row = run.comparisons![0]
  row.candidate = { output: secret, durationMs: 2, skillRead: true }
  row.original!.output = 'different output'
  row.originalVerdict = { status: 'fail', reason: secret }
  row.candidateVerdict = { status: 'pass', reason: secret }
  run.delivery = { history: [{ trials: [{ ...row, kind: 'development', candidateVerdict: row.originalVerdict }] }] }
  const report = replayAcceptance(['runs.sqlite'], receipts(t, [run]))
  assert.deepEqual(report.issues, [])
  assert.equal(report.rows[0].historical, 'adopt')
  assert.ok(report.rows[0].fromSavedCoverage.eligible.includes('adopt'))
  assert.deepEqual(report.fromSavedCoverage, { no_selection: 1 })
  assert.deepEqual(report.afterDelivery, { no_selection: 1 })
  assert.ok(!JSON.stringify(report).includes(secret))
})

test('efficiency targets require both execution receipts from the same run', t => {
  const run = example('11223344-1234-1234-1234-123456789abc')
  const target = '平均答题耗时至少降低 20%。'
  run.goal = secret + '。' + target
  run.stage = 'ready'
  run.executionEnvironment = 'test'
  run.skills = [{ name: 'faster', summary: secret, markdown: secret }]
  const space = run.acceptance!
  run.selectedAttempt = space.candidate = 1
  space.conditions[0].kind = 'behavior'
  space.proofs[0] = { ...space.proofs[0], kind: 'comparison', comparison: 1, status: 'pass' }
  space.casePlan = {
    rationale: secret, items: [{
      id: 'V1', purpose: secret, evidence: secret, capability: secret, method: 'paired',
      category: 'routine', conditionIds: ['C1'], count: 1,
    }],
  }
  const quotes = { objectives: [target], tradeoffs: [] }
  space.basis = {
    ...quotes, purpose: 'final', at: 1, conditions: ['C1'],
    efficiency: readEfficiency(run.goal, quotes, [
      { metric: 'durationMs', role: 'objective', quote: target, target: '20%', rationale: secret },
    ]),
  }
  const row = run.comparisons![0]
  row.planId = 'V1'
  row.planSample = 1
  row.executionIds = { original: 'before', candidate: 'after' }
  row.review!.covers = [conditionTitle(space.conditions[0])]
  row.original!.durationMs = 1000
  row.candidate = { ...row.original!, durationMs: 800 }
  row.candidateVerdict = { ...row.originalVerdict! }
  run.executionHistory = (['original', 'candidate'] as const).map(side => ({
    id: row.executionIds![side]!, side, scope: row.kind, status: 'completed', at: 2, endedAt: 3,
    revision: 1, task: secret, version: '1', input: digest([row.check.prompt, undefined]),
    environment: run.executionEnvironment!, answerDigest: digest(row[side]),
    components: digest(side === 'candidate' ? run.skills!.map(componentDigest) : []),
  }))
  const incomplete = { ...run, id: '22334455-1234-1234-1234-123456789abc', executionHistory: run.executionHistory.slice(0, 1) }
  const dir = receipts(t, [run, incomplete])
  const report = replayAcceptance(['runs.sqlite'], dir)
  assert.deepEqual(report.issues, [])
  const eligible = (id: string) => {
    const row = report.rows.find(item => item.id === id)
    assert.ok(row && 'fromEvidence' in row)
    return row.fromEvidence.eligible
  }
  assert.ok(eligible('11223344').includes('adopt'))
  assert.ok(!eligible('22334455').includes('adopt'))
  assert.deepEqual(report.fromEvidence, { no_selection: 2 })
  assert.equal(report.rows.find(item => item.id === '22334455')?.afterDelivery, 'no_selection')
  assert.ok(!JSON.stringify(report).includes(secret))
})
