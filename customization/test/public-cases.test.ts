import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import type { Comparison, Run } from '../contract.ts'
import { example, type Runtime } from '../src/config.ts'
import { probeExample } from '../src/dependency-probe.ts'
import { runWorkspace } from '../src/environments/index.ts'
import { evaluateAnswers, prepareGrading } from '../src/evaluation/engine.ts'
import { digest, execution, matchingAnswer } from '../src/execution.ts'
import { assemble } from '../src/field/observations.ts'
import { publicScriptInputs } from '../src/field/script-input.ts'
import { publicObserver } from '../src/public-observation.ts'
import { Records } from '../src/records.ts'
import { publicFiles } from '../src/file-task.ts'
import { boundExample, publicMeasurements, publicReviewData } from '../src/public-evidence.ts'
import { restoreTrialOrder } from '../src/public-plan.ts'
import { publicTrialSubmission } from '../src/trial-files.ts'
import { trialOutcomes } from '../src/trial-outcomes.ts'

const model = { model: 'fixture', baseUrl: 'https://example.invalid', apiKey: 'fixture-secret' }
const runtime: Runtime = {
  actor: model, planner: model,
  status: { mode: 'offline', available: true, example, actor: model.model, planner: model.model,
    harnesses: [{ id: 'codex', versions: ['fixture'] }] },
}

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'hg-public-cases-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const skills = [{ name: 'demo', summary: 'convert', markdown: 'Convert the input.' }]
  const run: Run = {
    id: 'public', mode: 'offline', title: 'case', stage: 'comparing', createdAt: 1, updatedAt: 1,
    goal: 'convert', planner: 'fixture', actor: 'fixture', harnessVersion: 'fixture', activities: [],
    selectedAttempt: 1, skills, executionHistory: [],
  }
  // The visible input and the submission are identical. Only the grading
  // contracts differ, so neither a prompt nor an answer digest identifies a case.
  const rows: Comparison[] = [1, 2, 3].map(n => ({
    kind: 'development', source: 'user', candidateOnly: true,
    publicCase: { id: 'case-' + n, example: n, revision: 1, round: 0 },
    check: { label: 'case', prompt: 'convert', expected: '', purpose: 'test', match: 'exact',
      fileTask: { inputs: { 'in.txt': 'public input' }, outputs: { 'out.txt': 'reference-' + n } } },
  }))
  run.attempts = [{ reason: 'demo', changes: [], skills, comparisons: rows }]
  const row = rows[2]
  await prepareGrading(row, { model, signal: t.signal })
  const item = execution(run, runtime, row, 'candidate', skills)
  const saved = await runWorkspace({
    root, projectId: run.id, attemptId: item.id, operationId: item.id,
    version: item.version, prompt: row.check.prompt, files: publicFiles(row.check), signal: t.signal,
  }, () => ({ output: 'submitted', artifacts: { 'out.txt': 'answer' }, skillRead: null }))
  row.executionIds = { candidate: item.id }
  row.candidate = { ...saved.answer, durationMs: 1 }
  row.candidateVerdict = { status: 'fail', reason: 'different output' }
  item.receipt = saved.receipt
  item.answerDigest = digest(row.candidate)
  item.status = 'completed'
  run.executionHistory!.push(item)
  run.comparisons = structuredClone([rows[0], row])
  run.unmeasuredProbes = [{ ...structuredClone(rows[1]), caseNo: 2 }]
  return { root, run, rows, row, item }
}

test('ungraded observations preserve a later public browser constraint without consulting hidden modes', async t => {
  const { run } = await fixture(t)
  const records = new Records(':memory:')
  t.after(() => records.close())
  const service = { routes: [{ method: 'GET' as const, path: '/item', response: 'ok' }] }
  const check = run.comparisons![1].check
  check.fileTask!.service = { ...service, browser: { title: 'Inspect' } }
  const observe = publicObserver(run, records, 'offline-fixture', true, async () => { throw new Error('dispatched') })
  const args = { prompt: 'different public observation', observeOnly: true }
  await assert.rejects(observe(args, 0, []), /模拟 service/)
  await assert.rejects(observe({ ...args, service }, 0, []), /模拟服务/)
  assert.equal(run.publicObservations, undefined)
  run.comparisons![1].kind = 'validation'
  await assert.rejects(observe(args, 0, []), /dispatched/)
})

test('public outcomes separate fresh timings, trace coverage and grade on the same execution', async t => {
  const { run, item } = await fixture(t)
  const outcome = () => trialOutcomes(run, { example: 3 })[0]
  assert.equal(outcome().traceCapture, 'unavailable')
  item.trace = { source: 'codex', capture: 'partial', calls: [], reads: [], gaps: ['internal details'] }
  assert.equal(outcome().traceCapture, 'partial')
  assert.equal(outcome().grade, 'fail')
  assert.equal(outcome().timeSource, 'measured')
  assert.ok(!JSON.stringify(outcome()).includes('internal details'))
  item.status = 'reused'
  assert.equal(outcome().timeSource, 'reused')
  assert.equal(outcome().traceCapture, 'unavailable')
})

test('public script inputs, probes and answer lookup retain the issued example after selection', async t => {
  const { run, rows, row, item, root } = await fixture(t)
  const origin = probeExample(row, 3)
  assert.deepEqual(boundExample(run.comparisons!, origin, 3, run), { example: 3 })
  assert.equal(boundExample([rows[0]], origin, 3, run), undefined)
  assert.deepEqual(trialOutcomes(run, { example: 2 }), [])
  assert.equal(trialOutcomes(run, { example: 3 })[0].execution, item.id)
  assert.equal(JSON.parse(publicReviewData(run, 1, item.id)).measurement.example, 3)
  const state = assemble(run, { root, baseline: [] })
  const inputs = publicScriptInputs(run, () => state, () => false)
  assert.deepEqual(inputs.list().map(i => i.example), [3])
  assert.deepEqual(inputs.resolve(inputs.list()[0].cite)?.inputs, { 'in.txt': 'public input' })
  const restored = restoreTrialOrder(run)
  assert.deepEqual(restored.map(r => r.publicCase), rows.map(r => r.publicCase))
  assert.equal(publicMeasurements(run, 1)[0].execution, item.id)
  assert.equal(run.unmeasuredProbes, undefined)
})

test('public review exposes bound trial grade details and drops unbound verdicts', async t => {
  const { run, row, item } = await fixture(t)
  const [verdict] = await evaluateAnswers(row, ['candidate'], { model, signal: t.signal, receipts: [item] })
  row.candidateVerdict = verdict
  const finding = verdict.findings!.find(f => f.status === 'fail')!
  finding.reason = 'criterion-mismatch-detail'
  finding.requirement = 'exact-format-requirement'
  const view = () => JSON.parse(publicReviewData(run, 1, item.id)).answer
  const result = view()
  assert.ok(result.checks.some((c: { kind: string; status: string }) => c.kind === 'content' && c.status === 'fail'))
  assert.deepEqual(JSON.parse(publicReviewData(run, 1)).cases[1].candidate.checks, result.checks)
  assert.match(JSON.stringify(result.checks), /criterion-mismatch-detail/)
  assert.match(JSON.stringify(result.checks), /exact-format-requirement/)
  finding.invalidCriterion = 'withdrawn'
  assert.equal(view().checks[verdict.findings!.indexOf(finding)].status, 'invalid')
  assert.equal(view().checks[verdict.findings!.indexOf(finding)].invalidCriterion, 'withdrawn')
  verdict.binding!.executionId = 'different-execution'
  assert.equal(view().checks, undefined)
  assert.equal(view().output, 'submitted')
})

test('candidate, revision, case, side and execution must all identify the same submission', async t => {
  const { run, item, row } = await fixture(t)
  const retry = execution(run, runtime, row, 'candidate', run.skills!)
  assert.ok(matchingAnswer(item, retry, row.candidate))
  const wrong = execution(run, runtime, { ...row, publicCase: run.comparisons![0].publicCase }, 'candidate', run.skills!)
  assert.equal(matchingAnswer(item, wrong, row.candidate), false)
  for (const change of [
    (r: Run) => { r.conversation = { revision: 2, messages: [] } },
    (r: Run) => { r.comparisons![1].publicCase!.round++ },
    (r: Run) => { r.attempts![0].comparisons![2].publicCase!.id = 'other' },
    (r: Run) => { r.attempts![0].skills[0].markdown += ' changed' },
    (r: Run) => { r.executionHistory![0].publicTrial!.candidate = 2 },
    (r: Run) => { r.executionHistory![0].side = 'original' },
    (r: Run) => { r.executionHistory![0].receipt!.attemptId = 'another' },
    (r: Run) => { r.comparisons![0].publicCase!.id = 'case-3' },
    (r: Run) => { r.executionHistory!.push(structuredClone(item)) },
    (r: Run) => { r.attempts!.push(structuredClone(r.attempts![0])) },
    (r: Run) => { r.unmeasuredProbes![0].executionIds = { candidate: item.id } },
    (r: Run) => { r.comparisons!.push({ ...row, kind: 'validation' }) },
  ]) {
    const changed = structuredClone(run)
    change(changed)
    assert.deepEqual(publicMeasurements(changed, 1), [], String(change))
    assert.throws(() => publicReviewData(changed, 1, item.id), /公开/, String(change))
    assert.doesNotMatch(publicReviewData(changed, 1), /submitted/, String(change))
  }
})

test('missing case identities cannot be reconstructed from positions or file contents', async t => {
  const { run, rows, item } = await fixture(t)
  const origin = probeExample(rows[2], 3)
  for (const row of [...rows, ...run.comparisons!, ...run.unmeasuredProbes!]) delete row.publicCase
  delete item.publicTrial
  assert.equal(boundExample(run.comparisons!, origin, 3, run), undefined)
  assert.deepEqual(publicMeasurements(run, 1), [])
  assert.equal(publicTrialSubmission(run, item), undefined)
  assert.throws(() => restoreTrialOrder(run), /原始编号/)
})
