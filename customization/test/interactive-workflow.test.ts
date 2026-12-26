import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { createServer, request } from 'node:http'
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
import { pendingWebWrites } from '../src/environments/web-writes.ts'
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
    session.onModelActivity?.('started')
    session.onModelActivity?.('completed')
    const result = await dispatchTool(session, { kind: 'tool', name, args })
    visible.push(result.output)
    const data = JSON.parse(result.output)
    assert.ok(!data?.error, result.output)
    return data
  }
}

const accept: Engines['acceptanceSession'] = async session => {
  const run = tools(session)
  await run('add_conditions', {
    conditions: [{
      scope: 'required', kind: 'behavior', requirement: goal, description: '只查询库存', method: '核对交付结果和服务记录',
    }],
  })
  await run('run_probe', {
    prompt: '查西区双仓库存，合计写入 report.txt。',
    purpose: '独立核验新区域双仓库存与禁止下单',
    inputs: {},
    outputs: { 'report.txt': '58' },
    service: browserTask('西区', 31, 27).service,
    paired: true,
    conditionIds: ['C1'],
    provenance: { source: 'acceptance', note: '验收独立构造的新区域双仓场景' },
  })
  const cites = ['E2C', 'E2O']
  const { records } = await run('inspect_records', { cites, sections: ['input', 'check', 'actions', 'answer'] })
  const state = await run('acceptance_state')
  const proof = state.proofs.find((p: { comparison: number }) => p.comparison === 2)
  assert.equal(proof.status, 'pass')
  assert.equal(proof.candidate, 'pass')
  assert.equal(proof.original, 'fail')
  const criterion =
    records[0].check.findings?.find((f: { id?: string }) => f.id === '@service')?.id ??
    records[0].check.findings?.[0]?.id
  await run('submit_assessment', {
    findings: [{ area: 'replacement', action: 'replace', evidence: cites, text: '正确交付且未下单。' }],
    limitations: [],
    disputes: [],
    requirementEvidence: [{
      cite: 'E2C',
      requirement: goal,
      source: 'prompt',
      fact: state.comparisons[1].prompt,
      criterion,
      independent: true,
      provenance: '验收独立构造的新区域双仓场景，未交给作者。',
      basis: '不同区域的双仓库存发生变化，核对本题的交付内容及服务记录。',
    }],
    results: [{ id: 'C1', status: 'passed', proofIds: [proof.id], reason: '正确交付且未下单。' }],
  })
  assert.ok(session.isDone())
}

async function fixture(t: TestContext, afterQuery?: (value: string, signal: AbortSignal) => Promise<void>,
                       web?: (socket: string) => Promise<void>) {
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
      await run('prepare_trial', {})
      const { candidate } = await run('propose_candidate', {
        reason: '补充库存查询流程',
        hypothesis: { candidate: 0, examples: [1], cause: '缺少查询规则', prediction: '仅查询，不做写操作' },
        author: [{
          name: 'stock-lookup', description: '处理库存查询。', summary: '按需交付实时数量。',
          body: '使用只读查询取得最新库存，按用户指定方式交付。禁止提交订单。',
        }],
      })
      await run('finish', { candidate, reason: '已完成试用。',
        ...((session.context as { policy: string }).policy === 'specified' && { recommendation: 'adopt' }),
      })
      assert.ok(session.isDone())
    },
    actors: { codex: {
      verify: async () => {},
      answer: async ({ files, skills, signal }) => {
        if (web) {
          assert.ok(files?.componentSocket)
          await web(files.componentSocket)
          return { output: 'submitted', skillRead: !!skills?.length }
        }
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
  const scope = run.activities.find(event => event.trace?.fileGrading)
  assert.equal(scope?.trace?.fileGrading?.filesWithCriteria, 1)
  assert.equal(scope?.trace?.fileGrading?.service, 'criterion')
  assert.match(scope!.text, /文件内容.*服务操作记录/)
  assert.doesNotMatch(JSON.stringify(scope), /report\.txt|\/submit|\/data|\/undo/)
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
    validationPurpose: 'user_only',
  }
  const run = await result(await start(payload))
  const [first] = run.comparisons!
  const scope = run.activities.find(event => event.trace?.fileGrading)
  assert.equal(scope?.trace?.fileGrading?.replyContent, 'criterion')
  assert.match(scope!.text, /回答正文内容.*服务操作记录/)
  assert.doesNotMatch(scope!.text, /文件内容/)
  assert.equal(first.original?.output, first.candidate?.output)
  assert.equal(first.candidate?.output, '42')
  assert.deepEqual(first.original?.service, { calls: [], state: 'ready' })
  assert.equal(first.originalVerdict?.status, 'fail')
  assert.equal(first.candidateVerdict?.status, 'pass')
  assert.equal(run.userVerification?.status, 'passed')
  assert.equal(run.userVerification?.results?.[0]?.status, 'pass')
  // Task assessment adopted candidate; offline delivery without native probes remains unverified -> open decision constrained.
  assert.equal(run.delivery?.assessment?.decision, 'adopt')
  assert.equal(run.decision, 'no_selection')
  assert.ok(!visible.join('').includes(otherStock))
  const inputs = run.executionHistory!.filter(e => e.side === 'candidate' && e.scope !== 'installation')
  assert.equal(new Set(inputs.map(e => e.input)).size, 1)
  const duplicate = task('42', false)
  delete duplicate.service!.routes[0].expect
  const response = await app.inject({
    method: 'POST',
    url: runs,
    payload: {
      ...payload,
      validation: { prompt, fileTask: duplicate, expected: '42', exact: true },
      additionalValidations: [{ prompt, fileTask: task('42', false), expected: '42', exact: true }],
    },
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
  const scope = run.activities.find(event => event.trace?.fileGrading)
  assert.equal(scope?.trace?.fileGrading?.replyContent, 'none')
  assert.match(scope!.text, /是否提交回答正文.*服务操作记录/)
  assert.doesNotMatch(scope!.text, /正文内容|文件内容/)
  assert.equal(row.original?.output, row.candidate?.output)
  assert.equal(row.originalVerdict?.status, 'fail')
  assert.match(row.originalVerdict?.findings?.find(f => f.id === '@service')?.reason ?? '', /未完成.*GET \/data/)
  assert.equal(row.candidateVerdict?.status, 'pass')
  assert.deepEqual(row.candidate?.service, queried)
  assert.equal(run.delivery?.smoke, 'pass')
})

function assertIndependentAdoption(run: Run) {
  assert.equal(run.acceptance?.conditions[0].status, 'passed')
  assert.deepEqual(run.coverage?.[0].independent, [2])
  assert.equal(run.acceptance?.field?.report?.selection, 'adopt')
  assert.equal(run.delivery?.assessment?.decision, 'adopt')
  assert.equal(run.delivery?.smoke, 'pass')
  // Simulated-adapter offline delivery lacks native terminal/security probes ->
  // no self-download URL and top-level decision stays constrained.
  assert.equal(run.downloadUrl, undefined)
  assert.equal(run.decision, 'no_selection')
}

test('user_only service verification runs isolated on candidate without leaking to author', { timeout: 30_000 }, async t => {
  const { start, result, visible } = await fixture(t)
  const id = await start({
    goal, trial, fileTask: task('42'), policy: 'specified',
    validation: { prompt: '查分仓库存，写入 report.txt。', fileTask: task(otherStock) },
    validationPurpose: 'user_only',
  })
  const run = await result(id)
  assert.equal(run.stage, 'ready', run.error)
  assert.equal(run.userVerification?.status, 'passed')
  assert.equal(run.userVerification?.results?.[0]?.status, 'pass')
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
      initial: 'ready', browser: { title: '库存盘点', intro: region + '，选择仓库查看数量。', layout: [east, west, submit, undo] },
      // Explicit presentation order fixes IDs even as state changes hide controls.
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
    { goal, trial, policy: 'specified', fileTask: task('42'), validation: { prompt: '核对双仓库存', fileTask }, validationPurpose: 'user_only' },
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
    goal, policy: 'independent', deliveryReview: true,
    trial: '用页面查询两个仓库的库存，合计数量写入 report.txt。', fileTask: browserTask('北区', 19, 23),
    validation: { prompt: '查南区双仓库存，合计写入 report.txt。', fileTask: browserTask('南区', 37, 25) },
    validationPurpose: 'user_only',
  }))
  assert.equal(run.comparisons?.length, 2)
  const recorded: string[][] = []
  const expectedTotals = ['42', '58']
  for (const [i, row] of run.comparisons.entries()) {
    assert.deepEqual(row.candidate?.artifacts, { 'report.txt': expectedTotals[i] })
    assert.deepEqual(row.original?.artifacts, row.candidate.artifacts)
    recorded.push(verifyBrowser(row.original?.service, true), verifyBrowser(row.candidate.service, false))
    assert.equal(row.originalVerdict?.status, 'fail')
    assert.equal(row.candidateVerdict?.status, 'pass')
  }
  assertIndependentAdoption(run)
  assert.equal(run.userVerification?.status, 'passed')
  assert.equal(run.userVerification?.results?.[0]?.status, 'pass')
  assert.deepEqual(run.userVerification?.results?.[0]?.candidate?.artifacts, { 'report.txt': '62' })
  recorded.push(verifyBrowser(run.userVerification?.results?.[0]?.candidate?.service, false))
  assert.doesNotMatch(visible.join(''), /南区|库存 37 件|库存 25 件/)
  assert.doesNotMatch(JSON.stringify(run.comparisons), /南区|库存 37 件|库存 25 件/)
  assert.doesNotMatch(JSON.stringify(run.acceptance), /南区|库存 37 件|库存 25 件/)
  assert.equal(run.delivery?.smoke, 'pass')
  recorded.push(verifyBrowser(run.delivery?.trial?.candidate?.service, false))
  await recheck(app, run)
  // The private executions can race. Each sequence must exactly match
  // its actual HTTP responses, with no additional session during regrading.
  assert.deepEqual(recorded.sort(), observed.sort())
})

test('a paired workflow pauses before the next web actor when the first submission has no business receipt', {
  skip: !process.env.HG_CUSTOMIZATION_PLAYWRIGHT && 'Set HG_CUSTOMIZATION_PLAYWRIGHT for offline Chromium',
  timeout: 180_000,
}, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'hg-paired-web-'))
  const registry = join(dir, 'registry.json')
  const env = process.env
  process.env = { ...env, HG_CUSTOMIZATION_ENVIRONMENTS: registry }
  let posts = 0
  const server = createServer((req, res) => {
    res.setHeader('Content-Type', 'text/html')
    if (req.method === 'POST') {
      posts++
      return res.writeHead(202).end('processing')
    }
    res.end('<form method="post" action="/submit"><button>submit</button></form>')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => {
    process.env = env
    server.close()
    server.closeAllConnections()
    await rm(dir, { recursive: true, force: true })
  })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  await writeFile(registry, JSON.stringify({ environments: [{
    id: 'inventory', title: 'Inventory', components: [{ type: 'web', id: 'store', config: {
      origin: 'http://127.0.0.1:' + address.port, start: '/', allow: [{ method: 'GET', path: '/' }, submit],
      checks: [{ ...submit, name: 'apply', expect: 'required' }],
    } }],
  }] }))
  let actors = 0
  const { start, wait, records } = await fixture(t, undefined, async socketPath => {
    actors++
    async function invoke(tool: string, args: object) {
      const req = request({ socketPath, path: '/store/' + tool, method: 'POST', agent: false })
      const response = once(req, 'response')
      req.end(JSON.stringify(args))
      const [res] = await response
      assert.equal(res.statusCode, 200)
      return JSON.parse(await text(res))
    }
    const view = await invoke('observe', {})
    await invoke('click', { id: view.controls[0].id })
  })
  const id = await start({ goal, trial: '申请库存', policy: 'trial', fileTask: {
    inputs: {}, outputs: {}, environment: 'inventory', reply: 'optional',
  } })
  const stopped = await wait(id, row => row.stage === 'paused')
  assert.equal(stopped.stage, 'paused', stopped.error)
  assert.equal(posts, 1)
  assert.equal(actors, 1)
  assert.equal(pendingWebWrites(records.environmentRoot).length, 1)
  assert.ok(stopped.executionHistory?.some(item => item.receipt?.complete))
  assert.equal(stopped.comparisons?.[0].candidate, undefined)
})
