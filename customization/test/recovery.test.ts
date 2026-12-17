import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import type { Comparison, Run, StartRequest } from '../contract.ts'
import { api } from '../src/api.ts'
import { example, type Runtime } from '../src/config.ts'
import { designTool } from '../src/designer.ts'
import { Records, terminal } from '../src/records.ts'
import { Workflow, type Engines } from '../src/workflow.ts'

const model = { model: 'fixture', apiKey: 'local-test-key', baseUrl: 'https://example.invalid' }
const runtime: Runtime = {
  planner: model,
  actor: model,
  status: {
    example,
    mode: 'offline',
    planner: model.model,
    actor: model.model,
    available: true,
    harnesses: [{ id: 'codex', versions: ['fixture'] }],
  },
}
const route = '/api/customization/runs'
const start: StartRequest = {
  operationId: randomUUID(),
  goal: '整理业务记录',
  trial: '汇总数据',
  fileTask: { inputs: { 'a.txt': '01', 'b.txt': '02' }, outputs: { 'sum.txt': '3' } },
  validation: { prompt: '独立输入', expected: 'PRIVATE' },
}

async function directory(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'hg-recovery-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return join(dir, 'customization.sqlite')
}

function service(t: TestContext, path = ':memory:', block = false) {
  const db = new Records(path)
  const started = Promise.withResolvers<void>()
  let calls = 0
  const unexpected = async () => assert.fail('unexpected engine call')
  const engines: Engines = {
    designTool,
    designChecks: unexpected,
    createTask: unexpected,
    reviewTask: unexpected,
    actors: { codex: { answer: unexpected, verify: unexpected } },
    grade: unexpected,
    session: async ({ tools, signal }) => {
      calls++
      started.resolve()
      if (block)
        await new Promise((_, reject) =>
          signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
        )
      await tools.find((tool) => tool.name === 'ask_user')!.execute({ question: '请确认适用规则' })
    },
  }
  const flow = new Workflow(structuredClone(runtime), db, engines)
  const app = api(flow)
  const post = (payload: object, url = route) => app.inject({ method: 'POST', url, payload })
  const lookup = (id: string) => app.inject({ method: 'GET', url: '/api/customization/operations/' + id })
  const completed = (id: string): Promise<Run> => {
    const current = db.get(id)!
    if (terminal(current.stage)) return Promise.resolve(current)
    return new Promise((resolve) => {
      const off = db.watch(id, (run) => {
        if (terminal(run.stage)) {
          off()
          resolve(run)
        }
      })
    })
  }
  let closed = false
  async function close() {
    if (closed) return
    closed = true
    await flow.close()
    await app.close()
    db.close()
  }
  t.after(close)
  return { app, db, flow, post, lookup, close, completed, started: started.promise, calls: () => calls }
}

test('run snapshots expose progress and final evidence links while retaining private checkpoints only on the host', async (t) => {
  const { app, db, post, completed, calls } = service(t)
  const run = await completed((await post(start)).json().id)
  const url = route + '/' + run.id
  const space: NonNullable<Run['acceptance']> = {
    id: 'space',
    candidate: 1,
    startedAt: 1,
    updatedAt: 2,
    status: 'running',
    conditions: [
      {
        id: 'c',
        requirement: 'rule',
        description: 'description',
        method: 'compare',
        status: 'passed',
        reason: 'pending verdict',
        proofIds: ['p'],
      },
    ],
    proofs: [
      {
        id: 'p',
        at: 2,
        kind: 'verify_python',
        status: 'pass',
        summary: 'verified',
        operationId: 'check-operation',
        conditionIds: ['c'],
        comparison: 2,
        detail: '{"stdout":"RAW output"}',
      },
    ],
    cases: [
      {
        id: 'case',
        purpose: 'boundary',
        conditionIds: ['c'],
        comparison: 2,
        draft: { input: { prompt: 'RAW pending' } },
        error: 'RAW error',
      },
    ],
    notes: ['RAW notes'],
    resources: {
      projectId: run.id,
      runId: run.id,
      spaceId: 'space',
      sources: [],
      evidence: [],
      findings: [],
      jobs: [],
      methods: [],
      applications: [],
      files: [{ id: 'f', name: 'input.txt', content: 'RAW file' }],
    },
  }
  const report = { ...space, id: 'prior', status: 'completed' as const, summary: 'private-review-summary' }
  const answer = { output: 'RAW answer', durationMs: 1, skillRead: null }
  const row: Comparison = {
    kind: 'validation', source: 'agent',
    review: { status: 'accept', reason: 'RAW review' },
    check: { label: 'RAW label', prompt: 'RAW input', expected: 'RAW key', purpose: 'RAW purpose', match: 'exact' },
    candidate: answer, candidateVerdict: { status: 'pass', reason: 'RAW verdict' },
  }
  const publicRow: Comparison = {
    kind: 'development', source: 'user',
    check: { label: 'Public', prompt: 'Public task', expected: 'A', purpose: 'Public check', match: 'exact' },
  }
  const comparisons = [publicRow, row, { ...publicRow, kind: 'regression' as const }]
  const rounds = [{ at: 2, candidate: 1, comparisons, feedback: 'retry', acceptance: report }]
  const paused: Run = {
    ...run, stage: 'paused', resumable: true, acceptance: space, rounds, comparisons, candidate: answer,
    attempts: [{ reason: 'try', changes: [], skills: [], comparisons: [row], answer, verdict: row.candidateVerdict }],
    delivery: { trial: row, trials: [row] },
    contrasts: [{ candidate: 1, report: {
      control: 0, changes: [], checks: [{ example: 2, before: ['RAW contrast'], after: [], outcome: 'gain' }],
    } }],
    reservedChecks: [row], probeDraft: { purpose: 'RAW draft', check: row.check },
    evaluationPlan: { requirements: [], targets: [{ purpose: 'RAW plan', requirements: [] }] },
    coverage: [{ requirement: 'RAW goal', status: 'passed', source: 'goal', checks: [2], independent: [2] }],
  }
  db.put(paused)
  const get = async () => (await app.inject({ method: 'GET', url })).json()
  const events = await app.inject({ method: 'GET', url: url + '/events' })
  const delta = await app.inject({ method: 'GET', url: url + '/events?delta=1' })
  for (const view of [
    await get(),
    JSON.parse(events.payload.slice('data: '.length)),
    JSON.parse(delta.payload.slice('data: '.length)),
    (await post(start)).json(),
    (await post({}, url + '/pause')).json(),
    (await post({}, url + '/cancel')).json(),
  ]) {
    assert.doesNotMatch(JSON.stringify(view), /RAW|pending verdict|verified|boundary|private-review-summary/)
    assert.deepEqual(view.acceptance.proofs, [])
    assert.deepEqual(view.rounds[0].acceptance.proofs, [])
    assert.equal(view.comparisons[0].check.label, 'Public')
    assert.equal(view.comparisons[1].kind, 'validation')
    assert.equal(view.comparisons[2].kind, 'regression')
    assert.equal(view.probeDraft, undefined)
    assert.equal(view.reservedChecks, undefined)
    assert.deepEqual(view.validation, start.validation)
    assert.deepEqual(view.acceptance.progress, {
      reviewed: 1,
      conditions: 1,
      cases: 1,
      reviewedCases: 1,
      rejectedDrafts: 0,
      executedCases: 1,
      answers: { original: 0, candidate: 1 },
      gradedCases: 1,
      proofs: 1,
      lastKind: 'verify_python',
    })
    assert.deepEqual(view.rounds[0].acceptance.progress, view.acceptance.progress)
  }
  assert.equal(calls(), 1)
  assert.deepEqual(db.get(run.id)?.acceptance, space)
  assert.deepEqual(db.get(run.id)?.rounds, rounds)
  assert.deepEqual(db.get(run.id)?.comparisons, comparisons)
  assert.deepEqual(db.get(run.id)?.reservedChecks, [row])
  db.put({ ...run, activities: db.get(run.id)!.activities, stage: 'paused', resumable: true, acceptance: space, rounds })
  const resumed = await post({}, url + '/resume')
  assert.equal(resumed.statusCode, 202)
  assert.equal(resumed.json().acceptance.progress.cases, 1)
  assert.doesNotMatch(resumed.payload, /RAW|pending verdict|verified|boundary|private-review-summary/)
  await completed(run.id)
  const access = {
    ...space.proofs[0],
    kind: 'inspect_research',
    id: 'access',
    detail: JSON.stringify({
      records: [{ evidenceId: 'source' }, { evidenceId: 'RAW private' }],
      raw: 'RAW',
    }),
  }
  report.proofs = [...report.proofs, access]
  db.put({
    ...run,
    activities: db.get(run.id)!.activities,
    evidence: [{ id: 'source', kind: 'document', title: 'guide', at: 1, excerpt: 'sample' }],
    stage: 'unchanged',
    acceptance: report,
    rounds: [{ ...rounds[0], comparisons: [] }],
  })
  const activated = (await post({}, url + '/activate')).json()
  for (const final of [activated.acceptance, activated.rounds[0].acceptance]) {
    assert.equal(final.summary, 'private-review-summary')
    assert.equal(final.proofs[0].comparison, 2)
    assert.equal(final.proofs[0].summary, 'verified')
    assert.equal(final.proofs[0].operationId, 'check-operation')
    assert.deepEqual(final.proofs[1].sourceEvidenceIds, ['source'])
    assert.deepEqual(final.conditions[0].proofIds, ['p'])
    assert.equal(final.cases[0].comparison, 2)
  }
  assert.doesNotMatch(JSON.stringify(activated), /RAW/)
  db.put({
    ...run,
    activities: db.get(run.id)!.activities,
    acceptance: { ...space, status: 'waiting', question: 'Please confirm the rule' },
  })
  const waiting = (await get()).acceptance
  assert.equal(waiting.question, 'Please confirm the rule')
  assert.doesNotMatch(JSON.stringify(waiting), /RAW|pending verdict|verified|boundary/)
})

test('finished reviews expose checked outputs on demand and filtered draft feedback, never raw receipts', async (t) => {
  const { app, db, post, completed } = service(t)
  const run = await completed((await post(start)).json().id)
  const url = route + '/' + run.id
  const check = (id: string, round = '0') => app.inject({ url: url + '/acceptance/' + round + '/checks/' + id })
  const result = { code: 'print(3)', expected: '3\n', stdout: '3\n' }
  const receipt = { ...result, executed: true, stderr: 'RAW stderr', ignored: 'RAW inputs' }
  const proof = {
    at: 2, kind: 'verify_python', status: 'pass' as const, summary: 'Result', conditionIds: [],
  }
  const acceptance: NonNullable<Run['acceptance']> = {
    id: 'RAW workspace', candidate: 0, startedAt: 1, updatedAt: 2, status: 'completed',
    conditions: [], notes: ['RAW notes'],
    proofs: [
      { ...proof, id: 'ok', detail: JSON.stringify(receipt) },
      { ...proof, id: 'sensitive', detail: JSON.stringify({ ...receipt, stdout: model.apiKey }) },
      { ...proof, id: 'copy', detail: JSON.stringify({ ...receipt, code: 'print("RAW notes")' }) },
      { ...proof, id: 'broken', detail: 'RAW' },
      { ...proof, id: 'wrong', detail: JSON.stringify(receipt), kind: 'inspect_component' },
    ],
    cases: [{
      id: 'T1', purpose: 'Sort', conditionIds: [], draft: {
        rejected: [
          { stage: 'input', reason: 'Duplicate input', input: { prompt: 'RAW rejected' } },
          { stage: 'review', reason: 'Authorization: Bearer abc' },
        ],
      },
    }],
  }
  const previous = {
    ...acceptance,
    proofs: [{ ...proof, id: 'ok', kind: 'probe_script', detail: JSON.stringify({
      ...receipt, component: 'sort', path: 'scripts/sort.py', stdin: 'RAW stdin',
    }) }],
  }
  const rounds = [{ at: 2, candidate: 1, feedback: 'retry', comparisons: [], acceptance: previous }]
  db.put({ ...run, stage: 'paused', acceptance, rounds })
  assert.equal((await check('ok')).statusCode, 404)
  assert.equal((await check('ok', '1')).statusCode, 404)
  db.put({ ...run, stage: 'unchanged', acceptance, rounds })
  const view = (await app.inject({ url })).json()
  assert.doesNotMatch(JSON.stringify(view), /RAW|abc|print|stderr|stdout|rejected"/)
  assert.equal(view.acceptance.progress.rejectedDrafts, 2)
  assert.equal(view.acceptance.proofs[0].hasCheck, true)
  assert.deepEqual(view.acceptance.cases[0].rejections, [
    { stage: 'input', reason: 'Duplicate input' }, { stage: 'review' },
  ])
  const response = await check('ok')
  assert.equal(response.headers['cache-control'], 'no-store')
  assert.deepEqual(response.json(), result)
  assert.deepEqual((await check('ok', '1')).json(), {
    script: 'sort/scripts/sort.py', expected: result.expected, stdout: result.stdout,
  })
  for (const id of ['sensitive', 'copy', 'broken', 'wrong', 'unknown']) {
    const hidden = await check(id)
    assert.equal(hidden.statusCode, 404)
    assert.doesNotMatch(hidden.payload, /RAW|local-test-key/)
  }
  assert.equal((await check('ok', '01')).statusCode, 404)
  assert.equal((await check('ok', '2')).statusCode, 404)
  db.put({ ...run, stage: 'unchanged', acceptance: { ...acceptance, status: 'running' } })
  assert.equal((await check('ok')).statusCode, 404)
})

test('rejected draft answers and files stay out of feedback and check receipts across reviews', async (t) => {
  const { app, db, post, completed } = service(t)
  const run = await completed((await post(start)).json().id)
  const url = route + '/' + run.id
  const result = { code: 'print(3)', expected: '3\n', stdout: '3\n' }
  const proof = (id: string, fields: Partial<typeof result>) => ({
    id, at: 2, kind: 'verify_python', status: 'pass' as const, summary: 'Result', conditionIds: [],
    detail: JSON.stringify({ ...result, ...fields, executed: true }),
  })
  const acceptance: NonNullable<Run['acceptance']> = {
    id: 'current', candidate: 0, startedAt: 1, updatedAt: 2, status: 'completed',
    conditions: [], notes: [],
    proofs: [
      proof('safe', {}),
      proof('code', { code: 'print("Raw rejected input")' }),
      proof('expected', { expected: 'value: 042\n' }),
      proof('stdout', { stdout: 'actual: discarded result\n' }),
      proof('previous', { code: 'print("A")' }),
    ],
    cases: [
      { id: 'T1', purpose: 'Sort', conditionIds: [], draft: { rejected: [{
        stage: 'review', reason: '预期结果 ０４２ 不符合条件',
        check: { label: 'Case', prompt: 'Raw rejected input', purpose: 'Sort', match: 'exact', expected: '042' },
      }] } },
      { id: 'T2', purpose: 'Format', conditionIds: [], draft: { rejected: [
        { stage: 'review', reason: '不能使用其他题稿的答案 042', check: {
          label: 'File', prompt: 'Write file', purpose: 'Format', match: 'exact', expected: '',
          fileTask: { inputs: { 'in.txt': '原稿' }, outputs: { 'out.txt': 'discarded result' } },
        } },
        { stage: 'input', reason: '不能复制原稿内容' },
        { stage: 'input', reason: 'Duplicate data' },
      ] } },
    ],
  }
  const previous = {
    ...acceptance, id: 'previous', proofs: [proof('old', { code: "print('042')" })],
    cases: [{ id: 'T1', purpose: 'Route', conditionIds: [], draft: { rejected: [{
      stage: 'review' as const, reason: '答案A有误',
      check: { label: 'Old', prompt: 'Route order', purpose: 'Route', match: 'exact' as const, expected: 'A' },
    }] } }],
  }
  const rounds = [{ at: 2, candidate: 1, feedback: 'retry', comparisons: [], acceptance: previous }]
  db.put({ ...run, stage: 'unchanged', acceptance, rounds })
  const view = (await app.inject({ url })).json()
  assert.deepEqual(view.acceptance.cases[0].rejections, [{ stage: 'review' }])
  assert.deepEqual(view.acceptance.cases[1].rejections, [
    { stage: 'review' }, { stage: 'input' }, { stage: 'input', reason: 'Duplicate data' },
  ])
  assert.deepEqual(view.rounds[0].acceptance.cases[0].rejections, [{ stage: 'review' }])
  const check = (id: string, round = '0') => app.inject({ url: url + '/acceptance/' + round + '/checks/' + id })
  assert.deepEqual((await check('safe')).json(), result)
  for (const id of ['code', 'expected', 'stdout', 'previous']) assert.equal((await check(id)).statusCode, 404)
  assert.equal((await check('old', '1')).statusCode, 404)
  assert.deepEqual(db.get(run.id)?.acceptance, acceptance)
})

test('concurrent starts with the same UUID and reordered JSON execute just once', async (t) => {
  const { post, db, calls, started } = service(t, ':memory:', true)
  const copy = {
    validation: { expected: 'PRIVATE', prompt: '独立输入' },
    fileTask: { outputs: { 'sum.txt': '3' }, inputs: { 'b.txt': '02', 'a.txt': '01' } },
    operationId: start.operationId!.toUpperCase(),
    trial: start.trial,
    goal: start.goal,
  }
  const [a, b] = await Promise.all([post(start), post(copy)])
  assert.equal(a.statusCode, 202, a.payload)
  assert.equal(b.statusCode, 202, b.payload)
  const id = a.json().id
  assert.equal(id, b.json().id)
  assert.equal(db.list().length, 1)
  await started
  for (const change of [
    { goal: start.goal + ' ' },
    { parentId: 'different-project' },
    { policy: 'repair' },
    { validation: { ...start.validation, expected: 'PRIVATE-CHANGED' } },
    { fileTask: { ...start.fileTask, inputs: { 'a.txt': '1', 'b.txt': '02' } } },
  ]) {
    const conflict = await post({ ...start, ...change })
    assert.equal(conflict.statusCode, 409)
    assert.doesNotMatch(conflict.payload, /PRIVATE|独立输入|整理业务记录/)
  }
  assert.equal((await post({}, route + '/' + id + '/pause')).json().stage, 'paused')
  const retry = await post(copy)
  assert.equal(retry.json().stage, 'paused')
  assert.equal(retry.json().id, id)
  assert.equal(retry.json().operationId, undefined)
  assert.equal(calls(), 1)
})

test('a failed validation reserves nothing, while fresh or omitted UUIDs allow intentional repeats', async (t) => {
  const { post, db, calls, completed } = service(t)
  for (const operationId of [null, 42, '', 'not-a-uuid', randomUUID() + 'x'])
    assert.equal((await post({ ...start, operationId })).statusCode, 400)
  assert.equal((await post({ ...start, goal: ' ' })).statusCode, 400)
  assert.equal(db.list().length, 0)
  const initial = await post(start)
  const parent = await completed(initial.json().id)
  assert.equal(parent.stage, 'waiting', parent.error)
  const repeat = { goal: '新项目' }
  const responses = await Promise.all([
    post(repeat),
    post(repeat),
    post({ ...repeat, operationId: randomUUID() }),
  ])
  for (const res of responses) {
    const run = await completed(res.json().id)
    assert.equal(run.projectId, run.id)
  }
  assert.equal(db.list().length, 4)
  assert.equal(calls(), 4)
})

test('concurrent replies to a waiting question share one successor even with different transport IDs', async (t) => {
  const { post, lookup, db, calls, completed } = service(t)
  const parent = await completed((await post(start)).json().id)
  const input = { goal: '补充', parentId: parent.id }
  const ids = [randomUUID(), randomUUID()]
  const responses = await Promise.all([
    post(input),
    ...ids.map((operationId) => post({ ...input, operationId })),
  ])
  const child = await completed(responses[0].json().id)
  assert.equal(child.projectId, parent.id)
  for (const res of responses) assert.equal(res.json().id, child.id)
  for (const operationId of ids) {
    assert.equal((await lookup(operationId)).json().id, child.id)
    assert.equal((await post({ goal: 'unrelated', operationId })).statusCode, 409)
  }
  assert.equal((await post({ ...input, goal: '冲突' })).statusCode, 409)
  assert.equal(db.list().length, 2)
  assert.equal(calls(), 2)
})

test('a waiting question survives restart and identical retries retrieve it even when the model is unavailable', async (t) => {
  const path = await directory(t)
  const before = service(t, path)
  const waiting = await before.completed(before.flow.start(start).id)
  await before.close()
  const after = service(t, path)
  after.flow.runtime.status.available = false
  const lookup = await after.lookup(start.operationId!.toUpperCase())
  assert.equal(lookup.statusCode, 200)
  assert.deepEqual(lookup.json(), { id: waiting.id })
  assert.equal(lookup.headers['cache-control'], 'no-store')
  assert.equal((await after.lookup(randomUUID())).statusCode, 404)
  assert.equal((await after.lookup('bad-id')).statusCode, 404)
  const res = await after.post(start)
  assert.equal(res.statusCode, 202)
  assert.equal(res.json().id, waiting.id)
  assert.equal(res.json().question, '请确认适用规则')
  assert.equal((await after.post({ ...start, goal: '另一项工作' })).statusCode, 409)
  assert.equal((await after.post({ ...start, operationId: randomUUID() })).statusCode, 503)
  assert.equal(after.calls(), 0)
})

test('failure between snapshot and UUID writes rolls back both and schedules nothing', async (t) => {
  const path = await directory(t)
  const { db, post, calls, completed } = service(t, path)
  const faults = new DatabaseSync(path)
  try {
    faults.exec(
      "CREATE TRIGGER reject_request BEFORE INSERT ON start_requests BEGIN SELECT RAISE(ABORT, 'fixture'); END",
    )
    assert.equal((await post(start)).statusCode, 500)
    assert.equal(db.list().length, 0)
    assert.equal(calls(), 0)
    faults.exec('DROP TRIGGER reject_request')
    const retry = await post(start)
    assert.equal(retry.statusCode, 202)
    await completed(retry.json().id)
    assert.equal(calls(), 1)
  } finally {
    faults.close()
  }
})

test('exit after enqueue but before dispatch leaves a recoverable snapshot without automatic replay', async (t) => {
  const path = await directory(t)
  // Synchronous exit deliberately prevents the scheduled promise from running.
  const child = spawnSync(
    process.execPath,
    [
      '--experimental-strip-types',
      '--input-type=module',
      '-e',
      [
        'import { Records } from ' + JSON.stringify(new URL('../src/records.ts', import.meta.url).href),
        'import { Workflow } from ' + JSON.stringify(new URL('../src/workflow.ts', import.meta.url).href),
        'const records = new Records(' + JSON.stringify(path) + ')',
        'const flow = new Workflow(' + JSON.stringify(runtime) + ', records, {})',
        'flow.start(' + JSON.stringify(start) + ')',
        'process.exit(17)',
      ].join('\n'),
    ],
    // Pin the same isolation executable in the enqueue and recovery processes.
    { encoding: 'utf8', env: { HOME: tmpdir(), HG_BWRAP_BIN: process.env.HG_BWRAP_BIN } },
  )
  assert.equal(child.status, 17, child.stderr)
  const { post, db, started, calls } = service(t, path, true)
  const paused = (await post(start)).json()
  assert.equal(paused.stage, 'paused')
  assert.equal(paused.resumable, true)
  assert.equal(calls(), 0)
  assert.equal(db.list().length, 1)
  const action = (name: string) => post({}, route + '/' + paused.id + '/' + name)
  const attempts = await Promise.all([action('resume'), action('resume')])
  assert.deepEqual(attempts.map((r) => r.statusCode).sort(), [202, 409])
  await started
  assert.equal(db.claimResume({ ...paused, stage: 'queued' }, 'paused', paused.updatedAt), false)
  assert.equal(calls(), 1)
  assert.equal((await action('cancel')).json().stage, 'cancelled')
  assert.equal((await post(start)).json().stage, 'cancelled')
  assert.equal((await action('resume')).statusCode, 409)
  assert.equal(calls(), 1)
})

test('a recorded stop request between cancellation and shutdown cannot be resumed', async (t) => {
  const path = await directory(t)
  const before = service(t, path, true)
  const { id } = before.flow.start(start)
  await before.started
  let requested: Run | undefined
  before.db.watch(id, (run) => {
    if (run.stage === 'pausing') requested = structuredClone(run)
  })
  await before.flow.cancel(id)
  assert.ok(requested)
  before.db.put({ ...requested, activities: before.db.get(id)!.activities })
  await before.close()
  const after = service(t, path)
  assert.equal((await after.post(start)).json().stage, 'cancelled')
  assert.equal((await after.post({}, route + '/' + id + '/resume')).statusCode, 409)
  assert.equal(after.calls(), 0)
})

function withCapacity<T>(limit: string, create: () => T): T {
  const previous = process.env.HG_CUSTOMIZATION_CONCURRENCY
  try {
    process.env.HG_CUSTOMIZATION_CONCURRENCY = limit
    return create()
  } finally {
    if (previous === undefined) delete process.env.HG_CUSTOMIZATION_CONCURRENCY
    else process.env.HG_CUSTOMIZATION_CONCURRENCY = previous
  }
}

const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve))

test('the oldest queued run gets a slot after a failure, and retries do not move it or add work', async (t) => {
  const { flow, db, calls, completed } = withCapacity('1', () => service(t, ':memory:', true))
  const order: string[] = []
  const session = flow.engines.session
  flow.engines.session = async (input) => {
    const { goal } = input.context as StartRequest
    order.push(goal)
    if (goal === 'broken') throw new Error('模拟错误')
    return session(input)
  }
  const first = flow.start({ goal: 'first' })
  const broken = flow.start({ goal: 'broken' })
  const third = flow.start(start)
  const last = flow.start({ goal: 'last' })
  await nextTurn()
  assert.deepEqual(order, ['first'])
  assert.equal(db.get(third.id)?.resumedAt, undefined)
  assert.equal(flow.start(start).id, third.id)
  assert.equal(db.list().length, 4)
  await flow.pause(first.id)
  assert.equal((await completed(broken.id)).stage, 'failed')
  await nextTurn()
  assert.deepEqual(order, ['first', 'broken', start.goal])
  assert.equal(db.get(last.id)?.stage, 'queued')
  assert.equal(flow.resume(first.id).stage, 'queued')
  assert.throws(() => flow.resume(first.id), /只能继续/)
  await flow.cancel(third.id)
  await nextTurn()
  assert.deepEqual(order, ['first', 'broken', start.goal, 'last'])
  assert.equal(db.get(first.id)?.stage, 'queued')
  await flow.cancel(last.id)
  await nextTurn()
  assert.deepEqual(order, ['first', 'broken', start.goal, 'last', 'first'])
  assert.equal(calls(), 4)
})

test('pause, cancel and shutdown drain pending jobs without dispatch, even after reopening', async (t) => {
  const path = await directory(t)
  const before = withCapacity('2', () => service(t, path, true))
  const active = [before.flow.start({ goal: 'a' }), before.flow.start({ goal: 'b' })]
  const waiting = before.flow.start(start)
  const removed = before.flow.start({ goal: 'removed' })
  const waitingAgain = before.flow.start({ goal: 'later' })
  await nextTurn()
  assert.equal(before.calls(), 2)
  const pause = await before.flow.pause(waiting.id)
  assert.equal(pause.stage, 'paused')
  assert.equal(pause.elapsedMs, 0)
  assert.equal(before.flow.resume(waiting.id).stage, 'queued')
  assert.equal((await before.flow.cancel(removed.id)).stage, 'cancelled')
  await before.close()
  assert.equal(before.calls(), 2)
  const after = service(t, path)
  assert.equal(after.calls(), 0)
  for (const row of [...active, waiting, waitingAgain]) assert.equal(after.db.get(row.id)?.stage, 'paused')
  assert.equal(after.flow.start(start).stage, 'paused')
  assert.equal(after.db.get(removed.id)?.stage, 'cancelled')
  assert.throws(() => after.flow.resume(removed.id), /只能继续/)
  assert.equal((await after.completed(after.flow.resume(waiting.id).id)).stage, 'waiting')
  assert.equal(after.calls(), 1)
})

test('time spent waiting does not consume the configured running deadline or elapsed time', async (t) => {
  const { flow, db, completed, app } = withCapacity('1', () => service(t, ':memory:', true))
  const status = async () => (await app.inject({ url: '/api/customization/status' })).json()
  assert.equal((await status()).timeoutMs, undefined)
  const first = flow.start({ goal: 'occupied' })
  await nextTurn()
  flow.runtime.timeoutMs = 100
  assert.equal((await status()).timeoutMs, 100)
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  const pending = flow.start({ goal: 'queued' })
  t.mock.timers.tick(1000)
  assert.equal(db.get(pending.id)?.stage, 'queued')
  assert.equal(db.get(pending.id)?.deadlineAt, undefined)
  assert.equal(db.get(first.id)?.deadlineAt, undefined)
  await flow.cancel(first.id)
  await nextTurn()
  assert.equal(db.get(pending.id)?.resumedAt, Date.now())
  assert.equal(db.get(pending.id)?.deadlineAt, Date.now() + 100)
  t.mock.timers.tick(99)
  await nextTurn()
  assert.notEqual(db.get(pending.id)?.stage, 'failed')
  t.mock.timers.tick(1)
  const failed = await completed(pending.id)
  assert.equal(failed.stage, 'failed')
  assert.equal(failed.elapsedMs, 100)
  assert.equal(failed.deadlineAt, undefined)
  assert.match(failed.error!, /0\.1 秒时限/)
  // The record watcher fires before the scheduler releases its in-process slot.
  await nextTurn()
  t.mock.timers.tick(3000)
  flow.runtime.timeoutMs = 200
  flow.resume(pending.id)
  await nextTurn()
  const resumed = db.get(pending.id)!
  assert.equal(resumed.elapsedMs, 100)
  assert.equal(resumed.deadlineAt, Date.now() + 200)
  t.mock.timers.tick(50)
  const paused = await flow.pause(pending.id)
  assert.equal(paused.elapsedMs, 150)
  assert.equal(paused.deadlineAt, undefined)
})

test('an empty limit preserves concurrent starts and malformed limits fail at startup', async (t) => {
  const { flow, calls, db } = withCapacity(' ', () => service(t, ':memory:', true))
  for (const value of ['0', '-1', '1.5', 'Infinity', 'NaN']) {
    assert.throws(
      () => withCapacity(value, () => new Workflow(runtime, db, flow.engines)),
      /HG_CUSTOMIZATION_CONCURRENCY/,
    )
  }
  for (const goal of ['a', 'b', 'c']) flow.start({ goal })
  await nextTurn()
  assert.equal(calls(), 3)
})
