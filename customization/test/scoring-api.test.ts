import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import type { Comparison, ManualRegrade, Run } from '../contract.ts'
import { api } from '../src/api.ts'
import { example } from '../src/config.ts'
import type { ScoringPlan } from '../src/evaluation/types.ts'
import { digest } from '../src/execution.ts'
import { Records } from '../src/records.ts'
import { Workflow } from '../src/workflow.ts'

const runs = '/api/customization/runs'
const scoring: ScoringPlan = {
  criteria: [{ id: 'code', requirement: 'classify', kind: 'text', expected: 'OK' }],
  tests: [{ name: 'reject', output: 'hidden-sample', expected: { code: 'fail' } }],
}
const python: ScoringPlan = {
  criteria: [{ id: 'old', requirement: 'classify', kind: 'python', script: 'task.py' }],
  scripts: { 'task.py': '# hidden-program' },
  tests: [
    { name: 'accept', output: 'hidden-sample', expected: { old: 'pass' } },
    { name: 'reject', output: 'hidden-negative', expected: { old: 'fail' } },
  ],
}
const draft = {
  goal: 'classify', trial: 'first', policy: 'specified' as const, scoring: python,
  validation: { prompt: 'second', scoring },
  validationPurpose: 'user_only' as const,
  additionalValidations: [{ prompt: 'third', scoring: python }],
}

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'hg-score-'))
  const path = join(dir, 'saved.db')
  const records = new Records(path)
  // Exercise the real durable queue but never run a customization session.
  records.claimNext = () => undefined
  const model = { model: 'offline', baseUrl: '', apiKey: 'local-test-key' }
  const unexpected = (): never => assert.fail('unexpected model call or actor execution')
  const flow = new Workflow({
    planner: model, actor: model,
    status: {
      mode: 'offline', available: true, planner: model.model, actor: model.model, example,
      harnesses: [{ id: 'codex', versions: ['fixture'] }],
    },
  }, records, {
    grade: unexpected, designChecks: unexpected, designTool: unexpected, session: unexpected,
    actors: { codex: { answer: unexpected, verify: unexpected } }, createTask: unexpected, reviewTask: unexpected,
  })
  const app = api(flow)
  t.after(async () => {
    await flow.close()
    await app.close()
    records.close()
    await rm(dir, { recursive: true, force: true })
  })
  const post = (payload: object, url = runs) => app.inject({ method: 'POST', url, payload })
  return { flow, records, app, post, path }
}

function completed(flow: Workflow) {
  const run = flow.start(draft)
  const row: Comparison = {
    kind: 'development', source: 'user',
    check: { label: 'first', purpose: 'demo', prompt: 'first', expected: 'ref', match: 'rubric', scoring: python },
    original: { output: 'bad', durationMs: 2, skillRead: false },
    candidate: { output: 'OK', durationMs: 3, skillRead: true },
    originalVerdict: { status: 'pass', reason: 'original' },
    candidateVerdict: { status: 'fail', reason: 'candidate' },
    review: { status: 'accept', reason: 'ok', controls: python.tests },
    revisions: [{ at: 1, reason: 'previous', scoring: python, pendingScript: { id: 'old', code: 'hidden-patch' } }],
  }
  run.stage = 'ready'
  run.decision = 'review'
  run.skills = ['one', 'two'].map((name) => ({
    name, summary: name, markdown: '---\nname: ' + name + '\ndescription: demo\n---\nDemo\n',
  }))
  run.comparisons = [row, { ...row, kind: 'validation' }]
  run.rounds = [{ at: 1, feedback: 'redo', candidate: 1, comparisons: run.comparisons }]
  run.attempts = [{ skills: [], changes: [], reason: 'test', comparisons: run.comparisons }]
  run.delivery = { trial: row, trials: [row] }
  flow.records.put(run, Buffer.from('zip'))
  return run
}

test('the API separates attachment inputs, reference data and requested delivery', async (t) => {
  const { post } = await fixture(t)
  const task = { goal: 'review', trial: 'summarize', policy: 'specified' }
  const fileTask = { inputs: { 'in.txt': 'orders' }, outputs: {} }
  const trial = { ...task, policy: 'trial', fileTask }
  for (const actorView of ['daily', 'instructed']) {
    const supplied = await post({ ...trial, dailyRequest: 'same task', fileTask: { ...fileTask, actorView } })
    assert.equal(supplied.statusCode, 202)
    assert.equal(supplied.json().dailyRequest, 'same task')
    assert.equal(supplied.json().fileTask.actorView, actorView)
  }
  assert.equal((await post({ ...trial, dailyRequest: ' ' })).statusCode, 400)
  assert.equal((await post({ ...trial, fileTask: { ...fileTask, actorView: 'other' } })).statusCode, 400)
  assert.equal((await post({ ...trial, fileTask: { inputs: fileTask.inputs } })).statusCode, 202)
  assert.equal((await post({ ...trial, fileTask: { deliverables: ['result.txt'] } })).statusCode, 202)
  assert.equal((await post(trial)).statusCode, 202)
  assert.equal((await post({ ...task, fileTask })).statusCode, 400)
  assert.equal((await post({ ...task, fileTask, expected: 'two orders' })).json().fileTask.reply, 'required')
  const deliver = { ...fileTask, deliverables: ['out.txt'], reply: 'forbidden' }
  assert.equal((await post({ ...trial, fileTask: deliver })).statusCode, 202)
  assert.equal((await post({ ...trial, fileTask: deliver, expected: 'extra' })).statusCode, 400)
  assert.equal((await post({ ...task, fileTask: deliver, scoring })).statusCode, 400)
  const plan = { criteria: [{ ...scoring.criteria[0], path: 'out.txt' }] }
  assert.equal((await post({ ...task, fileTask: deliver, scoring: plan })).statusCode, 202)
  assert.equal((await post({ ...task, fileTask: deliver, scoring: plan,
    validation: { prompt: 'new', fileTask } })).statusCode, 400)
})

test('the API validates supplied plans for every input before enqueue and never returns control samples', async (t) => {
  const { records, post } = await fixture(t)
  for (const body of [
    { ...draft, trial: undefined },
    { ...draft, exact: true },
    { ...draft, scoring: { ...python, tests: python.tests!.slice(1) } },
    { ...draft, validation: { ...draft.validation, exact: true } },
    { ...draft, additionalValidations: [{ prompt: 'third', scoring: { ...python, scripts: {} } }] },
    { ...draft, scoring: { criteria: [{ ...scoring.criteria[0], path: 'not-an-output' }] } },
    { ...draft, scoring: { ...scoring, extra: true } },
    { ...draft, reuseScoring: true },
  ]) assert.equal((await post(body)).statusCode, 400)
  assert.equal(records.list().length, 0)
  const response = await post(draft)
  assert.equal(response.statusCode, 202, response.body)
  assert.doesNotMatch(response.body, /hidden-|task\.py/)
  const receipt = response.json<Run>()
  assert.equal(receipt.hasScoring, true)
  assert.equal(receipt.scoring, undefined)
  assert.equal(receipt.validation, undefined)
  assert.equal(receipt.additionalValidations, undefined)
  const saved = records.get(receipt.id)!
  assert.deepEqual(saved.scoring, python)
  const userCases = records.userVerificationCases(receipt.id)
  assert.deepEqual(userCases[0]?.case.scoring, scoring)
  assert.deepEqual(userCases[1]?.case.scoring, python)
  assert.equal((await post({ goal: 'demo', trial: 'input', scoring, policy: 'specified' })).statusCode, 202)
})

test('plans are inherited only on explicit matching continuations or a fixed ablation', async (t) => {
  const { flow, records, post } = await fixture(t)
  const parent = completed(flow)
  const input = { parentId: parent.id, goal: draft.goal, trial: draft.trial, reuseScoring: true }
  for (const body of [
    { ...input, trial: 'second' },
    { ...input, dailyRequest: 'another task' },
    { ...input, expected: 'new' },
    { ...input, validation: { prompt: 'different', reuseScoring: true } },
  ]) assert.equal((await post(body)).statusCode, 400)
  const child = await post({ ...input, validation: { prompt: 'third', reuseScoring: true }, validationPurpose: 'user_only' })
  assert.equal(child.statusCode, 202, child.body)
  assert.deepEqual(records.userVerificationCases(child.json().id)[0]?.case.scoring, python)
  const variant = { ...input, reuseScoring: undefined, reuseSkill: true, omitSkill: 'two' }
  assert.equal((await post({ ...variant, scoring })).statusCode, 400)
  assert.equal((await post({ ...variant, dailyRequest: 'another task' })).statusCode, 400)
  const accepted = await post(variant)
  assert.equal(accepted.statusCode, 202, accepted.body)
  assert.deepEqual(records.get(accepted.json().id)?.scoring, python)
})

test('a regrade projects an isolated report and keeps the original receipts, archive and decision', async (t) => {
  const { flow, records, app, post, path } = await fixture(t)
  const run = completed(flow)
  const url = runs + '/' + run.id
  const saved = records.get(run.id)
  const payload = { comparison: 1, reason: 'reconsider', scoring }
  for (const invalid of [
    { comparison: 0 }, { comparison: 2 }, { comparison: 1.5 }, { reason: ' ' }, { scoring: undefined },
    { candidate: { output: 'fabricated' } }, { scoring: { ...scoring, tests: python.tests } },
  ]) assert.equal((await post({ ...payload, ...invalid }, url + '/regrade')).statusCode, 400)
  const waiting = flow.start(draft)
  assert.equal((await post(payload, runs + '/' + waiting.id + '/regrade')).statusCode, 409)
  const report = await post(payload, url + '/regrade')
  assert.equal(report.statusCode, 200, report.body)
  assert.equal(report.headers['cache-control'], 'no-store')
  const row = report.json<Comparison & { manualRegrade: ManualRegrade }>()
  assert.equal(row.manualRegrade.reason, payload.reason)
  assert.equal(row.manualRegrade.comparison, 1)
  assert.equal(row.manualRegrade.candidateVerdict?.status, 'pass')
  assert.equal(row.manualRegrade.grading.version, row.grading?.version)
  assert.equal(row.revisions?.at(-1)?.candidate?.status, 'fail')
  assert.equal(row.candidateVerdict?.status, 'pass')
  assert.equal(row.originalVerdict?.status, 'fail')
  assert.equal(row.grading?.checks[0].passed, true)
  assert.deepEqual(row.grading?.checks[0].actual, { code: 'fail' })
  assert.equal(row.grading?.explicit, true)
  for (const response of [report, await app.inject(url), await app.inject(url + '/events?delta=1')]) {
    assert.doesNotMatch(response.body, /hidden-|task\.py|"scoring"|"controls"|"pendingScript"/)
  }
  const visible = (await app.inject(url)).json<Run>()
  assert.deepEqual(visible.manualRegrades, [row.manualRegrade])
  assert.equal(visible.comparisons![0].candidateVerdict?.status, 'fail')
  assert.equal(visible.updatedAt, saved?.updatedAt)
  const reopened = new Records(path)
  try {
    assert.deepEqual(reopened.manualRegrades(reopened.get(run.id)!), [row.manualRegrade])
    assert.deepEqual(reopened.manualRegrades(waiting), [])
    const changed = structuredClone(run)
    changed.comparisons![0].candidate!.output = 'replaced'
    assert.deepEqual(reopened.manualRegrades(changed), [])
  } finally {
    reopened.close()
  }
  assert.deepEqual(records.get(run.id), saved)
  assert.equal(records.archive(run.id)?.toString(), 'zip')
})

test('manual regrade is claimed before dispatch and replays the same public receipt after restart', async (t) => {
  const { flow, records, post, app, path } = await fixture(t)
  const run = completed(flow)
  const url = runs + '/' + run.id + '/regrade'
  const operationId = randomUUID()
  const payload = {
    operationId, comparison: 1, reason: 'verify the saved answers',
    scoring: { criteria: [{ ...scoring.criteria[0], kind: 'model' as const }] },
  }
  const started = Promise.withResolvers<void>()
  const proceed = Promise.withResolvers<void>()
  let calls = 0
  flow.engines.grade = async ({ outputs }) => {
    calls++
    started.resolve()
    await proceed.promise
    return outputs.map((output) => ({ status: output === 'OK' ? 'pass' : 'fail', reason: 'checked' }))
  }
  const lookup = url + '/' + operationId
  assert.equal((await app.inject(lookup)).statusCode, 404)
  assert.equal((await post({ ...payload, operationId: 'bad' }, url)).statusCode, 400)
  const first = post(payload, url).then((response) => response)
  await started.promise
  const reader = new DatabaseSync(path, { readOnly: true })
  try {
    const entry = reader.prepare('SELECT * FROM manual_regrade_requests WHERE operation_id=?').get(operationId)
    assert.equal(entry?.state, 'started')
    assert.equal(entry?.receipt, null)
    assert.doesNotMatch(JSON.stringify(entry), /verify the saved answers|classify|hidden-/)
    for (const result of [await post(payload, url), await app.inject(lookup)]) {
      assert.equal(result.statusCode, 409)
      assert.match(result.json().message, /进行中/)
    }
    assert.equal(calls, 1)
    assert.deepEqual(records.manualRegrades(run), [])
  } finally {
    reader.close()
    proceed.resolve()
  }
  const done = await first
  assert.equal(done.statusCode, 200, done.body)
  assert.equal(done.json().manualRegrade.operationId, operationId)
  assert.equal((await app.inject(lookup)).body, done.body)
  assert.equal((await post({ ...payload, reason: 'different' }, url)).statusCode, 409)
  assert.equal((await post({ ...payload, scoring }, url)).statusCode, 409)
  const other = completed(flow)
  assert.equal((await app.inject(runs + '/' + other.id + '/regrade/' + operationId)).statusCode, 404)
  assert.equal((await post(payload, runs + '/' + other.id + '/regrade')).statusCode, 409)
  const reopened = new Records(path)
  const next = new Workflow(flow.runtime, reopened, flow.engines)
  const service = api(next)
  try {
    const replay = await service.inject({
      method: 'POST', url, payload: { scoring: payload.scoring, reason: payload.reason, comparison: 1, operationId: operationId.toUpperCase() },
    })
    assert.equal(replay.body, done.body)
    const retrieved = await service.inject(lookup)
    assert.equal(retrieved.body, done.body)
    assert.equal(retrieved.headers['cache-control'], 'no-store')
    assert.doesNotMatch(retrieved.body, /hidden-|task\.py|"scoring"|"controls"|"pendingScript"/)
    assert.equal(calls, 1)
    assert.equal(reopened.manualRegrades(reopened.get(run.id)!).length, 1)
    const changed = structuredClone(run)
    changed.comparisons![0].original!.output = 'replaced'
    assert.throws(() => next.regradeReceipt(changed, operationId), /不同/)
  } finally {
    await service.close()
    await next.close()
    reopened.close()
  }
  assert.equal((await post({ ...payload, operationId: randomUUID() }, url)).statusCode, 200)
  assert.equal(calls, 2)
  assert.equal(records.manualRegrades(run).length, 2)
})

test('an interrupted dispatch or failed receipt transaction cannot enqueue another regrade', async (t) => {
  const { flow, records, post, app, path } = await fixture(t)
  const run = completed(flow)
  const url = runs + '/' + run.id + '/regrade'
  const payload = { comparison: 1, reason: 'interrupted', scoring }
  const abandoned = randomUUID()
  assert.ok(records.beginRegrade(run, 1, abandoned, digest(payload)))
  assert.equal(records.beginRegrade(run, 1, abandoned, digest(payload)), false)
  const fault = new DatabaseSync(path)
  const operationId = randomUUID()
  try {
    fault.exec(`CREATE TRIGGER fail_receipt BEFORE UPDATE OF receipt ON manual_regrade_requests
      BEGIN SELECT RAISE(ABORT, 'save failed'); END`)
    const failed = await post({ ...payload, operationId }, url)
    assert.equal(failed.statusCode, 500)
    assert.match(failed.json().message, /结果未知.*计费/)
    fault.exec('DROP TRIGGER fail_receipt')
  } finally {
    fault.close()
  }
  for (const id of [abandoned, operationId]) {
    for (const result of [await post({ ...payload, operationId: id }, url), await app.inject(url + '/' + id)]) {
      assert.equal(result.statusCode, 409)
      assert.match(result.json().message, /结果未知.*计费/)
    }
  }
  assert.deepEqual(records.manualRegrades(run), [])
  assert.equal((await post({ ...payload, operationId: randomUUID() }, url)).statusCode, 200)
  assert.equal(records.manualRegrades(run).length, 1)
})

test('a restart retains the association between a manual report and its operation', async t => {
  const { flow, post, path } = await fixture(t)
  const run = completed(flow)
  const saved = await post({ comparison: 1, reason: 'check', scoring }, runs + '/' + run.id + '/regrade')
  const report = saved.json().manualRegrade
  const reopened = new Records(path)
  try {
    assert.deepEqual(reopened.manualRegrades(run), [report])
    assert.ok(reopened.regradeRequest(run, report.operationId))
    assert.equal(reopened.archive(run.id)?.toString(), 'zip')
  } finally {
    reopened.close()
  }
})

test('a timed out HTTP regrade releases capacity and never appends a partial report', async (t) => {
  const { flow, records, post } = await fixture(t)
  const run = completed(flow)
  const url = runs + '/' + run.id + '/regrade'
  const plan: ScoringPlan = { criteria: [{ ...scoring.criteria[0], kind: 'model' }] }
  flow.runtime.timeoutMs = 25
  let stopped = false
  flow.engines.grade = async ({ signal }) => new Promise((_, reject) => {
    const timeout = setTimeout(() => reject(new Error('ignored cancellation')), 3000)
    signal.addEventListener('abort', () => {
      stopped = true
      clearTimeout(timeout)
      reject(signal.reason)
    }, { once: true })
  })
  const payload = { operationId: randomUUID(), comparison: 1, reason: 'timeout test', scoring: plan }
  const result = await post(payload, url)
  assert.equal(result.statusCode, 408, result.body)
  assert.match(result.json().message, /结果未知.*计费/)
  assert.ok(result.json().message.includes(payload.operationId))
  assert.equal(stopped, true)
  assert.equal(flow.busy, false)
  assert.deepEqual(records.manualRegrades(run), [])
  flow.runtime.timeoutMs = undefined
  assert.equal((await post(payload, url)).statusCode, 409)
  assert.equal((await post({ ...payload, scoring, operationId: randomUUID() }, url)).statusCode, 200)
  assert.equal(records.manualRegrades(run).length, 1)
})

test('an isolated metric is reported without the scoring program, controls or previous revisions', {
  skip: !process.env.HG_BWRAP_BIN && !process.env.HG_CODEX_BIN && 'Requires Bubblewrap',
}, async (t) => {
  const { flow, app, post } = await fixture(t)
  const run = completed(flow)
  const url = runs + '/' + run.id
  const plan: ScoringPlan = {
    criteria: [{
      id: 'size', kind: 'python', script: 'new.py', requirement: 'classify',
      metric: { name: 'size', direction: 'lower', unit: 'chars' },
    }],
    scripts: { 'new.py': [
      '# hidden-code',
      'def grade(task, answer, params):',
      '    n = len(answer["output"])',
      '    return {"size": {"status": "pass" if n == 2 else "fail", "reason": "checked",',
      '                     "evidence": str(n), "value": n}}',
    ].join('\n') },
    tests: [
      { name: 'short', output: 'ab', expected: { size: 'pass' } },
      { name: 'long', output: 'hidden-control', expected: { size: 'fail' } },
    ],
  }
  const report = await post({ comparison: 1, reason: 'measure size', scoring: plan }, url + '/regrade')
  assert.equal(report.statusCode, 200, report.body)
  assert.equal(report.json<Comparison>().candidateVerdict?.findings?.[0].metric?.value, 2)
  const snapshot = await app.inject(url)
  assert.equal(snapshot.json<Run>().manualRegrades?.[0].originalVerdict?.findings?.[0].metric?.value, 3)
  assert.doesNotMatch(report.body + snapshot.body, /hidden-|new\.py|task\.py|"scripts"|"controls"|"pendingScript"/)
})

test('a client cancellation stops the grader without running the actor or replacing any saved result', async (t) => {
  const { flow, records } = await fixture(t)
  const run = completed(flow)
  const before = structuredClone(run)
  const client = new AbortController()
  const started = Promise.withResolvers<void>()
  flow.engines.grade = async ({ signal }) => {
    started.resolve()
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
  }
  const plan: ScoringPlan = { criteria: [{ ...scoring.criteria[0], kind: 'model' }] }
  const payload = { operationId: randomUUID(), comparison: 1, reason: 'retry', scoring: plan }
  const report = flow.regrade(run, payload, client.signal)
  await started.promise
  assert.equal(flow.busy, true)
  client.abort()
  await assert.rejects(report, /取消/)
  await assert.rejects(flow.regrade(run, payload, t.signal), /结果未知.*计费/)
  assert.deepEqual(records.manualRegrades(run), [])
  assert.equal(flow.busy, false)
  assert.deepEqual(run, before)
  assert.equal(records.get(run.id)?.decision, 'review')
})
