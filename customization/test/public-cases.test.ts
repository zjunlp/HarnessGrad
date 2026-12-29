import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { defineExtension } from '@earendil-works/pi-durable'
import type { Comparison, Run } from '../contract.ts'
import { example, type Runtime } from '../src/config.ts'
import { probeExample } from '../src/dependency-probe.ts'
import { runWorkspace } from '../src/environments/index.ts'
import { evaluateAnswers, prepareGrading } from '../src/evaluation/engine.ts'
import { digest, execution, matchingAnswer } from '../src/execution.ts'
import { assemble } from '../src/field/observations.ts'
import { publicCitations } from '../src/field/recompute.ts'
import { reviewChannel, type CollaborationHost } from '../src/cooperation-review.ts'
import { piThinking } from '../src/thinking.ts'
import { publicScriptInputs } from '../src/field/script-input.ts'
import { prepareProbe } from '../src/prepare-probe.ts'
import { publicObserver } from '../src/public-observation.ts'
import { Records } from '../src/records.ts'
import { publicFiles } from '../src/file-task.ts'
import { boundExample, publicMeasurements, publicReviewData } from '../src/public-evidence.ts'
import { restoreTrialOrder } from '../src/trial-order.ts'
import { publicTrialSubmission } from '../src/trial-files.ts'
import { trialOutcomes } from '../src/trial-outcomes.ts'

const model = { model: 'fixture', baseUrl: 'https://example.invalid', apiKey: 'fixture-secret' }
const runtime: Runtime = {
  actor: model, planner: model,
  status: { mode: 'offline', available: true, example, actor: model.model, planner: model.model,
    harnesses: [{ id: 'codex', versions: ['fixture'] }] },
}

async function fixture(t: TestContext, records?: Records) {
  const root = records?.environmentRoot ?? await mkdtemp(join(tmpdir(), 'hg-public-cases-'))
  if (!records) t.after(() => rm(root, { recursive: true, force: true }))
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
    publicCase: { id: 'case-' + n, example: n, revision: 1 },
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

function peerTools(t: TestContext, records: Records, run: Run, runTrial: CollaborationHost['runTrial']) {
  const channel = reviewChannel({
    run, records, directory: records.cooperationRoot, log() {}, runTrial,
  }, model.apiKey, model.model, defineExtension({ name: 'meter' }), piThinking('default'), undefined, new Set(), t.signal)
  t.after(() => channel.close())
  let requestId = ''
  const api = {
    conversationId: 1, taskId: 'review',
    async readSignal() {},
    async commit(fn: Function) {
      return fn({
        doc: async () => ({ conversationId: 2, run: { inputs: [1] } }),
        conversation: async () => ({ id: 2 }),
        submission: async () => ({ type: 'input', status: 'placed', requestId }),
      })
    },
    async conversation() {
      return { async submit(input: { requestId: string }) { requestId = input.requestId; return { id: 3 } } }
    },
  }
  const ask = (args: object) => (channel.ask.execute as Function)(args, api, {})
  let index = 0
  const invoke = (name: string, args: object, callId = 'call-' + ++index) =>
    (channel.reviewer.tools!.find(tool => tool.name === name)!.execute as Function)(args, { ...api, callId }, {})
  return { ask, invoke }
}

test('an unresolved peer request protects the same input and version without blocking other trials', async t => {
  const records = new Records(':memory:')
  t.after(() => records.close())
  const { run } = await fixture(t, records)
  records.put(run)
  const calls: string[] = []
  const { ask, invoke } = peerTools(t, records, run, async ({ spec, side }) => {
    calls.push(side)
    if (calls.length === 1) throw new Error('no confirmation')
    return { prompt: spec.prompt }
  })
  assert.equal((await ask({ candidate: 1, question: '复核输入。' })).kind, 'sleep')
  const trial = { prompt: '读数', side: 'candidate', inputs: { 'a.txt': '42' } }
  const next = { ...trial, inputs: { 'a.txt': '43' } }
  const batch = { cases: [trial, next] }
  const failed = await invoke('run_review_trial', batch, 'read')
  assert.equal(failed.isError, true)
  assert.deepEqual(await invoke('run_review_trial', batch, 'read'), failed)
  const overlap = await invoke('run_review_trial', {
    cases: [{ prompt: trial.prompt, fileTask: { inputs: trial.inputs }, expected: '42', side: 'both' }],
  })
  assert.equal(JSON.parse(overlap.output[0].text).previous, 'unconfirmed')
  assert.equal((await invoke('run_review_trial', { ...trial, side: 'original' })).isError, false)
  assert.equal((await invoke('run_review_trial', next)).isError, false)
  assert.deepEqual(calls, ['candidate', 'original', 'candidate'])
})

test('peer reads and recomputation bind to the requested candidate and issued case as selection changes', async t => {
  const records = new Records(':memory:')
  t.after(() => records.close())
  const { run, item } = await fixture(t, records)
  const other = [{ name: 'demo', summary: 'different', markdown: 'This is a different version.' }]
  run.attempts!.push({ reason: 'other', changes: [], skills: other, comparisons: [] })
  run.selectedAttempt = 2
  run.skills = other
  records.put(run)
  const calls: number[] = []
  const { ask, invoke } = peerTools(t, records, run, async input => {
    calls.push(input.candidate)
    return { prompt: input.spec.prompt }
  })
  const request = { candidate: 1, examples: [3], question: '核查第三项。' }
  assert.equal((await ask({ ...request, examples: [2] })).isError, true)
  assert.equal((await ask(request)).kind, 'sleep')
  assert.equal((await ask({ ...request, examples: [1] })).isError, true)
  const read = await invoke('read_review_material', { execution: item.id })
  assert.equal(read.isError, false)
  assert.equal(JSON.parse(JSON.parse(read.output[0].text).text).answer.output, 'submitted')
  const resolve = publicCitations(run, records, 1)
  for (const key of ['E3C', 'E3C1', 'case-3', 'case-3:C', item.id])
    assert.equal(resolve(key)?.ticket.id, item.id, key)
  for (const key of ['E2C', 'E3C2', 'case-3:O']) assert.equal(resolve(key), undefined, key)
  assert.equal(publicCitations(run, records, 2)(item.id), undefined)
  const rejected = await invoke('recompute_records', { candidate: 2, cites: [item.id], code: 'print(1)' })
  assert.match(rejected.output[0].text, /有效版本号/)
  const trial = { prompt: '另一个输入', observeOnly: true }
  assert.equal((await invoke('run_review_trial', { ...trial, candidate: 2 })).isError, true)
  const response = await invoke('run_review_trial', trial, 'measure')
  assert.equal(response.isError, false, response.output[0].text)
  assert.deepEqual(await invoke('run_review_trial', trial, 'measure'), response)
  assert.deepEqual(calls, [1])
  run.attempts![0].skills[0].markdown += ' changed'
  assert.equal((await invoke('read_review_material', {})).isError, true)
  assert.equal((await invoke('run_review_trial', trial)).isError, true)
  assert.deepEqual(calls, [1])
})

test('a later browser probe does not silently supply or constrain unrelated public observations', async t => {
  const { run } = await fixture(t)
  const records = new Records(':memory:')
  t.after(() => records.close())
  const service = { routes: [{ method: 'GET' as const, path: '/item', response: 'ok' }] }
  const check = run.comparisons![1].check
  check.fileTask!.service = { ...service, browser: { title: 'Inspect' } }
  const dispatch = publicObserver(run, records, async () => { throw new Error('dispatched') })
  const observe = async (args: Record<string, unknown>) => {
    const prepared = await prepareProbe(run, args, {
      fallback: 'delegate', read: () => undefined, records, apiKey: 'offline-fixture',
    })
    assert.equal(prepared.mode, 'observe')
    return dispatch(prepared, 0, [])
  }
  const args = { prompt: 'different public observation', observeOnly: true }
  await assert.rejects(observe(args), /dispatched/)
  await assert.rejects(observe({ ...args, service }), /dispatched/)
  run.comparisons![1].kind = 'validation'
  await assert.rejects(observe(args), /dispatched/)
  await assert.rejects(observe({ ...args, candidate: 1 }), /观察对象/)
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

test('outcomes recheck the measured row even when the roster itself remains authorized', async t => {
  const { run, row, item } = await fixture(t)
  const records = new Records(':memory:')
  t.after(() => records.close())
  row.materialGroupId = 'measured'
  run.materialGroups = [{
    id: 'measured', label: 'measured', purpose: 'development',
    mandatory: false, allowOutboundSearch: false, allowDistribution: false, caseCount: 1,
  }]
  records.put(run)
  assert.equal(publicMeasurements(run, 1, records)[0].execution, item.id)
  const live = structuredClone(run)
  live.materialGroups![0].revokedAt = 3
  records.put(live)
  assert.equal(run.comparisons![1].materialGroupId, undefined)
  assert.deepEqual(publicMeasurements(run, 1, records), [])
  assert.deepEqual(trialOutcomes(run, { records }), [])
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
