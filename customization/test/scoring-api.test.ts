import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import type { Comparison, Run } from '../contract.ts'
import { api } from '../src/api.ts'
import { example } from '../src/config.ts'
import { evaluateAnswers, prepareGrading } from '../src/evaluation/engine.ts'
import type { ScoringPlan } from '../src/evaluation/types.ts'
import { replyIssue } from '../src/file-task.ts'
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
const examples = (...cases: object[]) => [{ id: 'grading', purpose: 'development' as const, cases }]
const draft = {
  goal: 'classify', trial: 'first', policy: 'specified' as const, scoring: python,
  materialGroups: [{ id: 'grading', purpose: 'development' as const, cases: [
    { prompt: 'second', scoring }, { prompt: 'third', scoring: python },
  ] }],
}

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'hg-score-'))
  const records = new Records(join(dir, 'saved.db'))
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
  const post = (payload: object) => app.inject({ method: 'POST', url: runs, payload })
  return { flow, records, app, post }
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
  }
  run.stage = 'ready'
  run.skills = ['one', 'two'].map((name) => ({
    name, summary: name, markdown: '---\nname: ' + name + '\ndescription: demo\n---\nDemo\n',
  }))
  run.comparisons = [row, { ...row, kind: 'validation' }]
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
  const attached = await post({ ...task, fileTask, expected: 'two orders' })
  assert.equal(attached.statusCode, 202)
  assert.ok(replyIssue(attached.json<Run>().fileTask!, { output: '', skillRead: false }))
  const deliver = { ...fileTask, deliverables: ['out.txt'], reply: 'forbidden' }
  assert.equal((await post({ ...trial, fileTask: deliver })).statusCode, 202)
  assert.equal((await post({ ...trial, fileTask: deliver, expected: 'extra' })).statusCode, 400)
  assert.equal((await post({ ...task, fileTask: deliver, scoring })).statusCode, 400)
  const plan = { criteria: [{ ...scoring.criteria[0], path: 'out.txt' }] }
  assert.equal((await post({ ...task, fileTask: deliver, scoring: plan })).statusCode, 202)
  assert.equal((await post({ ...task, fileTask: deliver, scoring: plan,
    materialGroups: examples({ prompt: 'new', fileTask }) })).statusCode, 400)
  const extra = { ...task, expected: 'result', materialGroups: examples({ prompt: 'another' }) }
  assert.equal((await post(extra)).statusCode, 400)
  const delegated = { ...extra, policy: 'independent' }
  assert.equal((await post(delegated)).statusCode, 202)
  const binary = { inputs: { 'in.bin': 'YQ==' }, encodings: { 'in.bin': 'base64' } }
  assert.equal((await post({ ...trial, fileTask: binary })).statusCode, 202)
  assert.equal((await post({ ...trial, fileTask: binary, policy: 'independent' })).statusCode, 400)
})

test('file references, presence and body criteria have distinct meanings at all user inputs', async (t) => {
  const { post, records } = await fixture(t)
  const base = { goal: 'bundle', trial: 'export', policy: 'specified' }
  const fileTask = { inputs: {}, outputs: {}, deliverables: ['log'] }
  const presence = { ...fileTask, presenceOnly: ['log'] }
  const pathPlan = { criteria: [{ ...scoring.criteria[0], path: 'log' }] }
  assert.equal((await post({ ...base, fileTask, materialGroups: examples({ prompt: 'extra', scoring }) })).statusCode, 400)
  assert.equal((await post({ ...base, scoring, materialGroups: examples({ prompt: 'extra', fileTask }) })).statusCode, 400)
  for (const testCase of [
    { fileTask, expected: 'done' }, { fileTask, scoring },
    { fileTask: presence, scoring: pathPlan }, { fileTask: presence, exact: true },
    { fileTask: { ...presence, outputs: { log: '' } } },
    { fileTask: { ...presence, presenceOnly: ['another'] } },
    { expected: 'OK', scoring },
  ]) {
    assert.equal((await post({ ...base, ...testCase })).statusCode, 400)
    assert.equal((await post({ ...base, scoring, materialGroups: examples({ prompt: 'extra', ...testCase }) })).statusCode, 400)
  }
  assert.equal(records.list().length, 0)
  const response = await post({ ...base, fileTask: presence, materialGroups: examples({ prompt: 'extra', fileTask: presence }) })
  assert.equal(response.statusCode, 202, response.body)
  assert.deepEqual(records.get(response.json().id)?.developmentCases?.[0].case.fileTask?.presenceOnly, ['log'])
  assert.equal((await post({ ...base, fileTask: { ...fileTask, outputs: { log: '' } } })).statusCode, 202)
  for (const reply of ['required', 'optional']) {
    const result = await post({ ...base, fileTask: { ...presence, reply }, expected: 'done', exact: true })
    assert.equal(result.statusCode, 202, result.body)
    assert.equal(!!replyIssue(result.json<Run>().fileTask!, { output: '', skillRead: false }), reply === 'required')
  }
})

test('JSON expectations preserve numeric source text in trials and submitted development groups', async (t) => {
  const { post, records } = await fixture(t)
  const base = { goal: 'ledger', trial: 'total', policy: 'specified' }
  const plan = (expected: unknown) => ({
    criteria: [{ id: 'sum', kind: 'json', requirement: 'sum', expected }],
    tests: [{ name: 'exact', output: '[9007199254740993]', expected: { sum: 'pass' } }],
  })
  for (const invalid of [[1], { total: 1 }, 1, null]) {
    for (const payload of [
      { ...base, scoring: plan(invalid) },
      { ...base, expected: 'done', materialGroups: examples({ prompt: 'extra', scoring: plan(invalid) }) },
    ]) {
      const result = await post(payload)
      assert.equal(result.statusCode, 400)
      assert.match(result.json().message, /expected.*JSON 原文字符串/)
    }
  }
  const text = '[9007199254740993]'
  const accepted = await post({ ...base, scoring: plan(text) })
  assert.equal(accepted.statusCode, 202, accepted.body)
  assert.deepEqual(records.get(accepted.json().id)?.scoring, plan(text))
})

test('a single negative control is accepted on its named criterion and kept private', async t => {
  const { records, post } = await fixture(t)
  const plan = { ...python, tests: python.tests!.slice(1) }
  const response = await post({ ...draft, scoring: plan })
  assert.equal(response.statusCode, 202, response.body)
  assert.doesNotMatch(response.body, /hidden-negative|task\.py/)
  assert.deepEqual(records.get(response.json<Run>().id)?.scoring, plan)
})

test('the API validates supplied plans for every input before enqueue and never returns control samples', async (t) => {
  const { records, post } = await fixture(t)
  for (const body of [
    { ...draft, trial: undefined },
    { ...draft, exact: true },
    { ...draft, scoring: { ...python, tests: [{ ...python.tests![1], expected: { unknown: 'fail' } }] } },
    { ...draft, materialGroups: examples({ prompt: 'second', scoring, exact: true }) },
    { ...draft, materialGroups: examples({ prompt: 'third', scoring: { ...python, scripts: {} } }) },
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
  const saved = records.get(receipt.id)!
  assert.deepEqual(saved.scoring, python)
  const userCases = saved.developmentCases!
  assert.deepEqual(userCases[0]?.case.scoring, scoring)
  assert.deepEqual(userCases[1]?.case.scoring, python)
  assert.equal((await post({ goal: 'demo', trial: 'input', scoring, policy: 'specified' })).statusCode, 202)
})

test('reused plans compare daily defaults without treating a changed collection mode as equivalent', async t => {
  const { flow, post } = await fixture(t)
  const trial = 'Save a report'
  const fileTask = { inputs: {}, outputs: { report: 'OK' } }
  const plan: ScoringPlan = { criteria: [{ ...scoring.criteria[0], path: 'report' }] }
  const start = await post({ goal: trial, trial, dailyRequest: trial, policy: 'specified', fileTask, scoring: plan })
  assert.equal(start.statusCode, 202, start.body)
  const parentId = start.json().id
  await flow.cancel(parentId)
  const next = { parentId, goal: trial, trial, reuseScoring: true }
  const open = await post({ ...next, fileTask: { ...fileTask, outputMode: 'open', reply: 'optional' } })
  assert.equal(open.statusCode, 202, open.body)
  const fixed = await post({ ...next, fileTask: { ...fileTask, outputMode: 'fixed' } })
  assert.equal(fixed.statusCode, 400)
})

test('plans are inherited only on explicit matching continuations or a fixed ablation', async (t) => {
  const { app, flow, records, post } = await fixture(t)
  const parent = completed(flow)
  const url = runs + '/' + parent.id
  for (const response of [await app.inject(url), await app.inject(url + '/events?delta=1')]) {
    assert.equal(response.statusCode, 200)
    assert.doesNotMatch(response.body, /hidden-|task\.py|"scoring"|"controls"/)
  }
  const input = { parentId: parent.id, goal: draft.goal, trial: draft.trial, reuseScoring: true }
  for (const body of [
    { ...input, trial: 'second' },
    { ...input, dailyRequest: 'another task' },
    { ...input, expected: 'new' },
    { ...input, materialGroups: examples({ prompt: 'different', reuseScoring: true }) },
  ]) assert.equal((await post(body)).statusCode, 400)
  const [first, second] = parent.developmentCases!
  const group = { id: second.groupId, purpose: 'development' }
  const reuse = { id: second.id, prompt: 'third', reuseScoring: true }
  for (const bad of [{ ...reuse, id: undefined }, { ...reuse, id: first.id }, { ...reuse, prompt: 'different' }])
    assert.equal((await post({ ...input, materialGroups: [{ ...group, cases: [bad] }] })).statusCode, 400)
  const extra = { id: 'new', prompt: 'fourth', expected: 'OK' }
  const child = await post({ ...input, materialGroups: [{ ...group, cases: [reuse, extra] }] })
  assert.equal(child.statusCode, 202, child.body)
  assert.deepEqual(records.get(child.json().id)?.developmentCases?.[0]?.case.scoring, python)
  await flow.cancel(child.json().id)
  const variant = { ...input, reuseScoring: undefined, reuseSkill: true, omitSkill: 'two' }
  assert.equal((await post({ ...variant, scoring })).statusCode, 400)
  assert.equal((await post({ ...variant, dailyRequest: 'another task' })).statusCode, 400)
  const accepted = await post(variant)
  assert.equal(accepted.statusCode, 202, accepted.body)
  assert.deepEqual(records.get(accepted.json().id)?.scoring, python)
})

test('the API reports initial metrics without disclosing scoring programs or controls', {
  skip: !process.env.HG_BWRAP_BIN && !process.env.HG_CODEX_BIN && 'Requires Bubblewrap',
}, async (t) => {
  const { flow, app, records } = await fixture(t)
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
  const run = flow.start({ goal: 'classify', trial: 'first', policy: 'specified', scoring: plan })
  const row: Comparison = {
    kind: 'development', source: 'user',
    check: { label: 'first', purpose: 'classify', prompt: 'first', expected: '', match: 'rubric', scoring: run.scoring },
    original: { output: 'bad', durationMs: 2, skillRead: false },
    candidate: { output: 'OK', durationMs: 3, skillRead: true },
  }
  const ctx = { model: flow.runtime.planner, signal: t.signal, grade: flow.engines.grade }
  const record = await prepareGrading(row, ctx)
  assert.equal(record.status, 'validated', record.reason)
  ;[row.originalVerdict, row.candidateVerdict] = await evaluateAnswers(row, ['original', 'candidate'], ctx)
  run.stage = 'unchanged'
  run.comparisons = [row]
  records.put(run)
  const snapshot = await app.inject(runs + '/' + run.id)
  assert.equal(snapshot.statusCode, 200)
  const [visible] = snapshot.json<Run>().comparisons!
  assert.equal(visible.candidateVerdict?.findings?.[0].metric?.value, 2)
  assert.equal(visible.originalVerdict?.findings?.[0].metric?.value, 3)
  assert.doesNotMatch(snapshot.body, /hidden-|new\.py|"scoring"|"scripts"|"controls"/)
})
