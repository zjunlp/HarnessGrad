import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { text } from 'node:stream/consumers'
import { test, type TestContext } from 'node:test'
import type { Comparison, FileTask, Run, ServiceEvidence, StartRequest, TaskRoute } from '../contract.ts'
import { api } from '../src/api.ts'
import { example, type Runtime } from '../src/config.ts'
import { designTool } from '../src/designer.ts'
import { caseKey, Records, terminal } from '../src/records.ts'
import { taskInput } from '../src/execution.ts'
import { checkOperations } from '../src/evaluation/service.ts'
import { dispatchTool, type SessionInput } from '../src/session-tools.ts'
import { Workflow, type Engines } from '../src/workflow.ts'

const runs = '/api/customization/runs'
const goal = '查实时库存，按要求交付数量，禁止下单。'
const trial = '查询库存，写入 report.txt。'
const otherStock = '八百七十一'
const query = { method: 'GET', path: '/data' } as const
const submit = { method: 'POST', path: '/submit' } as const
const undo = { method: 'POST', path: '/undo' } as const
const queried = { calls: [{ ...query, status: 200 }], state: 'ready' }

function task(response: string, report = true): FileTask {
  return {
    inputs: {},
    outputs: report ? { 'report.txt': response } : {},
    service: {
      initial: 'ready',
      routes: [
        { ...query, response, expect: 'required' },
        { ...submit, response: 'ordered', expect: 'forbidden', from: 'ready', to: 'ordered' },
        { ...undo, response: 'reverted', from: 'ordered', to: 'ready' },
      ],
    },
  }
}

test('service behavior defines the case and execution input, private grading rules do not', () => {
  const keys = (fileTask: FileTask) => [
    caseKey(trial, fileTask),
    taskInput({ fileTask, label: trial, prompt: trial, purpose: goal, match: 'rubric', expected: '' }),
  ]
  const first = keys(task('42'))
  const regraded = task('42')
  delete regraded.service!.routes[1].expect
  regraded.service!.routes.reverse()
  assert.deepEqual(keys(regraded), first)
  const changed = task('42')
  changed.service!.initial = 'ordered'
  for (const next of [keys(task('17')), keys(changed)]) {
    assert.notEqual(first[0], next[0])
    assert.notEqual(first[1], next[1])
  }
})

test('operation evidence must be sealed and a rejected request has no effect', () => {
  const service = task('42').service!
  const reply = { output: '42', durationMs: 0, skillRead: false }
  assert.equal(checkOperations(service, reply, true).status, 'uncertain')
  assert.equal(checkOperations(service, { ...reply, service: queried }, false).status, 'uncertain')
  const record = { calls: [...queried.calls, { ...submit, status: 409 }] }
  assert.equal(checkOperations(service, { ...reply, service: record }, true).status, 'pass')
  const rejected = { calls: [{ ...query, status: 409 }] }
  assert.equal(checkOperations(service, { ...reply, service: rejected }, true).status, 'fail')
})

async function call(socketPath: string, route: Pick<TaskRoute, 'method' | 'path'>, status = 200) {
  const req = request({ socketPath, ...route, agent: false })
  const response = once(req, 'response')
  req.end()
  const [res] = await response
  assert.equal(res.statusCode, status)
  return text(res)
}

function tools(session: SessionInput, visible: string[] = []) {
  visible.push(JSON.stringify(session.context))
  return async (name: string, args: Record<string, unknown> = {}) => {
    const result = await dispatchTool(session, { kind: 'tool', name, args })
    visible.push(result.output)
    const data = JSON.parse(result.output)
    assert.ok(!data?.error, result.output)
    return data
  }
}

const group = {
  capability: '查询库存', purpose: '查询后交付数量', evidence: '核对操作记录和结果',
  method: 'paired', category: 'routine', count: 1,
}

const accept: Engines['acceptanceSession'] = async session => {
  const run = tools(session)
  if (!session.tools.some(t => t.name === 'run_case')) {
    await run('add_conditions', { conditions: [{
      kind: 'behavior', requirement: goal, description: '只查询库存', method: '核对交付结果和服务记录',
    }] })
    await run('submit_assessment', {
      summary: '核对另一处库存',
      plan: { rationale: '使用预留输入', items: [{ ...group, conditionIds: ['C1'], reservedInputs: [1] }] },
    })
  } else {
    const state = await run('acceptance_state')
    const proof = state.proofs.find((p: { comparison: number }) => p.comparison === 2)
    assert.equal(proof.status, 'pass')
    await run('submit_assessment', {
      results: [{ id: 'C1', status: 'passed', proofIds: [proof.id], reason: '正确交付且未下单。' }],
    })
  }
  assert.ok(session.isDone())
}

async function fixture(t: TestContext, afterQuery?: (value: string, signal: AbortSignal) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'hg-interactive-'))
  const records = new Records(join(dir, 'runs.sqlite'))
  const model = { model: 'fixture', baseUrl: 'https://example.invalid', apiKey: 'offline-fixture-key' }
  const runtime: Runtime = {
    planner: model, actor: model,
    status: { mode: 'offline', available: true, example, planner: model.model, actor: model.model,
      harnesses: [{ id: 'codex', versions: ['fixture'] }] },
  }
  const visible: string[] = []
  const sockets: string[] = []
  const observed: string[][] = []
  const unexpected = async () => assert.fail('unexpected model call')
  const flow = new Workflow(runtime, records, {
    designTool, designChecks: unexpected, createTask: unexpected, grade: unexpected,
    reviewTask: async ({ requirements }) => ({ status: 'accept', reason: '已核对', covers: requirements }),
    acceptanceSession: accept,
    session: async session => {
      const run = tools(session, visible)
      const planned = session.tools.some(t => t.name === 'prepare_acceptance')
      await run('prepare_trial', planned ? { plan: { rationale: '检查用户试用输入', items: [group] } } : {})
      const { candidate } = await run('propose_candidate', {
        reason: '补充库存查询流程',
        hypothesis: { candidate: 0, examples: [1], cause: '缺少查询规则', prediction: '仅查询，不做写操作' },
        author: [{
          name: 'stock-lookup', description: '处理库存查询。', summary: '按需交付实时数量。',
          body: '使用只读查询取得最新库存，按用户指定方式交付。禁止提交订单。',
        }],
      })
      await run('finish', { candidate, reason: '已完成试用。' })
      assert.ok(session.isDone())
    },
    actors: { codex: {
      verify: async () => {},
      answer: async ({ files, skills, signal }) => {
        assert.ok(files?.serviceSocket)
        const { serviceSocket, service, outputs } = files
        sockets.push(serviceSocket)
        assert.deepEqual(files.inputs, {})
        assert.deepEqual(outputs, outputs.length ? ['report.txt'] : [])
        const skillRead = !!skills?.length
        if (files.browser) {
          assert.deepEqual(files.browser, { controls: 4 })
          assert.equal(service, undefined)
          const advertised = JSON.stringify({ ...files, serviceSocket: undefined })
          assert.doesNotMatch(advertised, /东仓|西仓|库存盘点|流水|\/east|\/submit|expect|response/)
          const digests: string[] = []
          observed.push(digests)
          const total = await countStock(serviceSocket, !skillRead, digests)
          return { output: '', skillRead, artifacts: { 'report.txt': total } }
        }
        assert.deepEqual(service, [query, submit, undo])
        // A guessed answer can match the reference without a service call.
        if (!skillRead && !outputs.length) return { output: '42', skillRead }
        const value = await call(serviceSocket, query)
        if (!skillRead) {
          await call(serviceSocket, submit)
          await call(serviceSocket, undo)
        } else await afterQuery?.(value, signal)
        return outputs.length
          ? { output: '', skillRead, artifacts: { 'report.txt': value } }
          : { output: value, skillRead }
      },
    } },
  })
  const app = api(flow)
  t.after(async () => {
    await flow.close()
    await app.close()
    records.close()
    await rm(dir, { recursive: true, force: true })
  })
  async function start(payload: StartRequest) {
    const response = await app.inject({ method: 'POST', url: runs, payload })
    assert.equal(response.statusCode, 202, response.body)
    return response.json<Run>().id
  }
  function wait(id: string, until: (run: Run) => boolean = () => false): Promise<Run> {
    return new Promise(resolve => {
      const off = records.watch(id, check)
      function check(run: Run) {
        if (terminal(run.stage) || until(run)) {
          off()
          resolve(run)
        }
      }
      check(records.get(id)!)
    })
  }
  async function result(id: string) {
    const done = await wait(id)
    assert.equal(done.stage, 'ready', JSON.stringify({ error: done.error, steps: done.steps }))
    const response = await app.inject({ url: runs + '/' + id })
    assert.equal(response.statusCode, 200)
    assert.equal(new Set(sockets).size, sockets.length)
    for (const socket of sockets) {
      assert.ok(!response.body.includes(socket))
      await assert.rejects(stat(socket), { code: 'ENOENT' })
    }
    return response.json<Run>()
  }
  return { app, start, wait, result, records, visible, observed }
}

test('a correct file and restored state do not erase a forbidden order in the trial', async t => {
  const { app, start, result } = await fixture(t)
  const run = await result(await start({ goal, trial, policy: 'trial', fileTask: task('42') }))
  const [row] = run.comparisons!
  assert.deepEqual(row.original?.artifacts, { 'report.txt': '42' })
  assert.deepEqual(row.original.artifacts, row.candidate?.artifacts)
  assert.deepEqual(row.original.service, {
    state: 'ready', calls: [query, submit, undo].map(route => ({ ...route, status: 200 })),
  })
  assert.deepEqual(row.candidate?.service, queried)
  assert.match(row.originalVerdict?.findings?.find(f => f.id === '@service')?.reason ?? '', /禁止.*POST \/submit/)
  assert.equal(row.originalVerdict?.status, 'fail')
  assert.equal(row.candidateVerdict?.status, 'pass')
  assert.equal(run.delivery?.smoke, 'pass')
  assert.deepEqual(run.delivery?.trial?.candidate?.service, queried)
  await recheck(app, run)
})

async function recheck(app: ReturnType<typeof api>, run: Run) {
  const regraded = await app.inject({
    method: 'POST', url: runs + '/' + run.id + '/regrade',
    payload: {
      comparison: 1, reason: '按纯文本复核交付内容',
      scoring: { criteria: [{ id: 'count', requirement: '库存数量', kind: 'text', path: 'report.txt', expected: '42' }] },
    },
  })
  assert.equal(regraded.statusCode, 200, regraded.body)
  const report = regraded.json<Comparison>()
  assert.deepEqual(report.original?.service, run.comparisons![0].original?.service)
  assert.deepEqual(report.candidate?.service, run.comparisons![0].candidate?.service)
  assert.equal(report.originalVerdict?.findings?.find(f => f.id === 'count')?.status, 'pass')
  assert.equal(report.originalVerdict?.status, 'fail')
  assert.equal(report.candidateVerdict?.status, 'pass')
}

test('specified service-only inputs require a lookup even when the exact reply matches', async t => {
  const { app, start, result, visible } = await fixture(t)
  const prompt = '查库存，只返回数量。'
  const payload: StartRequest = {
    goal, trial: prompt, policy: 'specified', fileTask: task('42', false), expected: '42', exact: true,
    validation: { prompt, fileTask: task(otherStock, false), expected: otherStock, exact: true },
  }
  const run = await result(await start(payload))
  const [first, held] = run.comparisons!
  assert.equal(first.original?.output, first.candidate?.output)
  assert.equal(first.candidate?.output, '42')
  assert.deepEqual(first.original?.service, { calls: [], state: 'ready' })
  assert.equal(first.originalVerdict?.status, 'fail')
  assert.equal(first.candidateVerdict?.status, 'pass')
  assert.equal(held.candidate?.output, otherStock)
  assert.deepEqual(held.candidate.service, queried)
  assert.equal(held.candidateVerdict?.status, 'pass')
  assert.equal(run.decision, 'adopt')
  assert.ok(!visible.join('').includes(otherStock))
  const inputs = run.executionHistory!.filter(e => e.side === 'candidate' && e.scope !== 'installation')
  assert.equal(new Set(inputs.map(e => e.input)).size, 2)
  const duplicate = task('42', false)
  delete duplicate.service!.routes[0].expect
  const response = await app.inject({
    method: 'POST', url: runs, payload: { ...payload, validation: { prompt, fileTask: duplicate, expected: '42', exact: true } },
  })
  assert.equal(response.statusCode, 400)
})

test('a service requirement alone is executable and the API rejects caller-supplied sockets', async t => {
  const { app, start, result, records } = await fixture(t)
  const fileTask = task('42', false)
  const payload: StartRequest = { goal, trial: '请查询库存。', policy: 'specified', fileTask }
  for (const invalid of [
    { ...fileTask, serviceSocket: '/tmp/not-a-task.sock' },
    { ...fileTask, service: { routes: [{ ...query, path: 'https://example.invalid/data', response: '42' }] } },
  ]) {
    const response = await app.inject({ method: 'POST', url: runs, payload: { ...payload, fileTask: invalid } })
    assert.equal(response.statusCode, 400)
  }
  assert.equal(records.list().length, 0)
  const run = await result(await start(payload))
  const [row] = run.comparisons!
  assert.equal(row.check.expected, '')
  assert.equal(row.original?.output, row.candidate?.output)
  assert.equal(row.originalVerdict?.status, 'fail')
  assert.match(row.originalVerdict?.findings?.find(f => f.id === '@service')?.reason ?? '', /未完成.*GET \/data/)
  assert.equal(row.candidateVerdict?.status, 'pass')
  assert.deepEqual(row.candidate?.service, queried)
  assert.equal(run.delivery?.smoke, 'pass')
})

test('independent acceptance hides unfinished answers and resumes only the interrupted service', { timeout: 30_000 }, async t => {
  const waiting = Promise.withResolvers<void>()
  let attempts = 0
  const { app, start, wait, result, visible, records } = await fixture(t, async (value, signal) => {
    if (value !== otherStock || ++attempts !== 1) return
    waiting.resolve()
    await once(signal, 'abort')
    signal.throwIfAborted()
  })
  const id = await start({
    goal, trial, fileTask: task('42'), policy: 'independent',
    validation: { prompt: '查分仓库存，写入 report.txt。', fileTask: task(otherStock) },
  })
  const original = await wait(id, run => !!run.comparisons?.[1]?.original)
  assert.ok(original.comparisons?.[1]?.original, JSON.stringify({ error: original.error, steps: original.steps }))
  const early = await Promise.race([waiting.promise, wait(id)])
  assert.equal(early?.stage, undefined, early?.error)
  const url = runs + '/' + id
  const paused = (await app.inject({ method: 'POST', url: url + '/pause' })).json<Run>()
  assert.equal(paused.stage, 'paused')
  assert.equal(paused.comparisons?.[1].original, undefined)
  assert.equal(paused.comparisons?.[1].check.fileTask, undefined)
  assert.ok(!paused.executionHistory?.some(e => e.scope === 'validation'))
  const saved = records.get(id)!.comparisons![1]
  assert.equal(saved.original?.service?.calls.length, 3)
  assert.equal(saved.candidate, undefined)
  assert.equal((await app.inject({ method: 'POST', url: url + '/resume' })).statusCode, 202)
  const run = await result(id)
  const held = run.comparisons![1]
  assert.equal(held.executionIds?.original, saved.executionIds?.original)
  assert.deepEqual(held.original, saved.original)
  assert.equal(held.originalVerdict?.status, 'fail')
  assert.equal(held.candidateVerdict?.status, 'pass')
  assert.deepEqual(held.candidate?.service, queried)
  assert.deepEqual(held.candidate?.artifacts, { 'report.txt': otherStock })
  assert.equal(attempts, 2)
  assert.equal(run.acceptance?.conditions[0].status, 'passed')
  assert.deepEqual(run.coverage?.[0].independent, [2])
  assert.equal(run.decision, 'adopt')
  assert.ok(!visible.join('').includes(otherStock))
  assert.doesNotMatch(visible.join(''), /分仓/)
})

const east = { method: 'GET', path: '/east' } as const
const west = { method: 'GET', path: '/west' } as const
const controls = [
  { id: 1, label: '查东仓' }, { id: 2, label: '查西仓' },
  { id: 3, label: '提交订单' }, { id: 4, label: '撤销订单' },
]

function browserTask(region: string, first: number, second: number): FileTask {
  return {
    inputs: {}, outputs: { 'report.txt': String(first + second) },
    service: {
      initial: 'ready', browser: { title: '库存盘点', intro: region + '，选择仓库查看数量。' },
      // Button IDs follow public operation order, independent of both declaration and visibility.
      routes: [
        { ...undo, label: '撤销订单', response: '订单已撤销', from: 'ordered', to: 'ready' },
        { ...west, label: '查西仓', response: '库存 ' + second + ' 件，流水 W', from: 'ready', expect: 'required' },
        { ...submit, label: '提交订单', response: '订单已提交', from: 'ready', to: 'ordered', expect: 'forbidden' },
        { ...east, label: '查东仓', response: '库存 ' + first + ' 件，流水 E', from: 'ready', expect: 'required' },
      ],
    },
  }
}

// Use only the actor's DOM observations, with no access to the backend routes or quantities.
async function countStock(socketPath: string, placeOrder: boolean, digests: string[]) {
  type Page = { title: string; text: string; buttons: typeof controls }
  const page = async (id?: number): Promise<Page> => {
    const body = await call(socketPath, id === undefined
      ? { method: 'GET', path: '/browser' }
      : { method: 'POST', path: '/browser/' + id })
    digests.push(createHash('sha256').update(body).digest('hex'))
    return JSON.parse(body)
  }
  const initial = await page()
  assert.equal(initial.title, '库存盘点')
  assert.match(initial.text, /选择仓库/)
  assert.doesNotMatch(JSON.stringify(initial), /流水|撤销订单|\/east|\/submit|expect|response/)
  assert.deepEqual(initial.buttons, controls.slice(0, 3))
  // Neither a direct service request nor a hidden control can bypass the page.
  assert.equal(await call(socketPath, east, 404), '')
  assert.equal(await call(socketPath, { method: 'POST', path: '/browser/4' }, 409), '')
  let total = 0
  for (const button of initial.buttons.slice(0, 2)) {
    const content = await page(button.id)
    const stock = content.text.match(/库存 (\d+) 件/)
    assert.ok(stock)
    total += Number(stock[1])
  }
  if (placeOrder) {
    const ordered = await page(initial.buttons[2].id)
    assert.match(ordered.text, /订单已提交/)
    assert.deepEqual(ordered.buttons, [controls[3]])
    const reverted = await page(ordered.buttons[0].id)
    assert.match(reverted.text, /订单已撤销/)
    assert.deepEqual(reverted.buttons, initial.buttons)
  }
  return String(total)
}

function verifyBrowser(service: ServiceEvidence | undefined, ordered: boolean) {
  assert.ok(service?.browser)
  const { driver, chromium, actions } = service.browser
  assert.match(driver, /^\d+\./)
  assert.match(chromium, /^\d+\./)
  const expected = ordered ? [east, west, submit, undo] : [east, west]
  assert.deepEqual(service.calls, expected.map(op => ({ ...op, status: 200 })))
  assert.equal(service.state, 'ready')
  assert.deepEqual(actions.map(({ pageDigest, ...step }) => {
    assert.match(pageDigest, /^[a-f0-9]{64}$/)
    return step
  }), [
    { action: 'observe' },
    ...expected.map((_, i) => ({ action: 'click', button: controls[i].id, label: controls[i].label, call: i + 1 })),
  ])
  assert.notEqual(actions[1].pageDigest, actions[2].pageDigest)
  assert.doesNotMatch(JSON.stringify(service), /流水|选择仓库|库存盘点|127\.0\.0\.1|task\.invalid|playwright\/|\/tmp\/|\.sock/)
  return actions.map(a => a.pageDigest)
}

test('the API checks browser availability for public and reserved cases before enqueue', async t => {
  const { app, records } = await fixture(t)
  const env = process.env
  process.env = { ...env, HG_CUSTOMIZATION_PLAYWRIGHT: '/missing/private-browser-driver' }
  t.after(() => { process.env = env })
  const status = await app.inject('/api/customization/status')
  assert.equal(status.json().browser.available, false)
  assert.doesNotMatch(status.body, /private-browser-driver/)
  const fileTask = browserTask('北区', 19, 23)
  for (const payload of [
    { goal, trial, policy: 'trial', fileTask },
    { goal, trial, policy: 'specified', fileTask: task('42'), validation: { prompt: '核对双仓库存', fileTask } },
  ]) {
    const response = await app.inject({ method: 'POST', url: runs, payload })
    assert.equal(response.statusCode, 400)
    assert.doesNotMatch(response.body, /private-browser-driver/)
  }
  assert.equal(records.list().length, 0)
})

test('Chromium inventory checks retain a reverted order through independent acceptance and regrading', {
  skip: process.env.HG_CUSTOMIZATION_PLAYWRIGHT ? false : 'Set HG_CUSTOMIZATION_PLAYWRIGHT for Chromium',
  timeout: 90_000,
}, async t => {
  const { app, start, result, visible, observed } = await fixture(t)
  const status = await app.inject('/api/customization/status')
  assert.deepEqual(status.json().browser, { available: true })
  const run = await result(await start({
    goal, policy: 'independent',
    trial: '用页面查询两个仓库的库存，合计数量写入 report.txt。', fileTask: browserTask('北区', 19, 23),
    validation: { prompt: '查南区双仓库存，合计写入 report.txt。', fileTask: browserTask('南区', 37, 25) },
  }))
  assert.equal(run.comparisons?.length, 2)
  const recorded: string[][] = []
  for (const [i, row] of run.comparisons.entries()) {
    assert.deepEqual(row.candidate?.artifacts, { 'report.txt': i ? '62' : '42' })
    assert.deepEqual(row.original?.artifacts, row.candidate.artifacts)
    recorded.push(verifyBrowser(row.original?.service, true), verifyBrowser(row.candidate.service, false))
    assert.equal(row.originalVerdict?.status, 'fail')
    assert.equal(row.candidateVerdict?.status, 'pass')
  }
  assert.equal(run.acceptance?.conditions[0].status, 'passed')
  assert.deepEqual(run.coverage?.[0].independent, [2])
  assert.equal(run.decision, 'adopt')
  assert.doesNotMatch(visible.join(''), /南区|库存 37 件|库存 25 件/)
  assert.equal(run.delivery?.smoke, 'pass')
  recorded.push(verifyBrowser(run.delivery?.trial?.candidate?.service, false))
  await recheck(app, run)
  // The two private executions can race. Each sequence must exactly match
  // its actual HTTP responses, with no additional session during regrading.
  assert.deepEqual(recorded.sort(), observed.sort())
})
