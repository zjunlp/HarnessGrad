import { readCrossCase, type RuleApplication } from '../src/case-rules.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Check, TaskService } from '../contract.ts'
import { designChecks, readCheck } from '../src/checks.ts'
import { taskBrowserStatus } from '../src/environments/task-browser.ts'
import { checkFileContract, createFileProbe, fileExamples, reviewFileProbe } from '../src/file-probes.ts'
import { publicFiles } from '../src/file-task.ts'
import { SubmissionIssue } from '../src/planner.ts'
import {
  readServiceInput, serviceChecks, serviceChecksSchema, serviceInput, taskServiceSchema, withServiceChecks,
} from '../src/service-contract.ts'
import type { GenerationProgress } from '../src/task-draft.ts'
import { createTask } from '../src/task-review.ts'

const query = { method: 'GET', path: '/quote' } as const
const order = { method: 'POST', path: '/order' } as const
const required = { ...query, expect: 'required' } as const
const forbidden = { ...order, expect: 'forbidden' } as const
const prompt = '查最新报价，不下单。'
const request = {
  model: { model: 'fixture', apiKey: 'offline-fixture', baseUrl: 'https://example.invalid' },
  goal: '只查报价，禁止下单。', reference: '按最新报价说明单价。', purpose: '报价变化',
  signal: new AbortController().signal,
}
const offered = (response: string): TaskService => ({
  routes: [{ ...query, response }, { ...order, response: '成功' }],
})
const original: Check = {
  inputSource: 'user', prompt, label: '报价单', purpose: request.purpose,
  expected: '旧答案', match: 'rubric',
  fileTask: { inputs: {}, outputs: {}, service: withServiceChecks(offered('原价'), [forbidden]) },
}
const examples = fileExamples([original])
const next = offered('现价')
const reviewed = { issues: [] }
const protocol = {
  scenario: 'given' as const, basis: 'explicit' as const, information: '仅查报价。', requirements: [],
  crossCase: readCrossCase([{ source: 'goal', quote: request.goal, check: { kind: 'operation', expect: 'forbidden' } }], request.goal),
}
const ruleApplications: RuleApplication[] = [{ id: 'X1', status: 'applicable', targets: [order] }]

test('a user prompt does not make a generated service rule a user requirement', () => {
  const [example] = fileExamples([{ ...original, serviceSource: 'agent' }])
  assert.equal(Object.hasOwn(example, 'fixedServiceChecks'), false)
  assert.deepEqual(example.service, serviceInput(original.fileTask!.service!))
})

test('a designer can propose an operation-only service, while a repeat cannot change only its grading', async () => {
  const development = { ...original, expected: '' }
  const validation = { ...original, fileTask: { ...original.fileTask!, service: next } }
  const plan = { development, validation, criteria: ['按最新报价说明单价'] }
  const result = await designChecks(request, async ({ tool }) => {
    assert.partialDeepStrictEqual(tool.parameters, {
      properties: { development: { properties: { fileTask: { properties: {
        service: taskServiceSchema(true, taskBrowserStatus().available),
      } } } } },
    })
    return plan
  })
  assert.equal(result.development.expected, '')
  assert.deepEqual(result.validation?.fileTask?.service, next)
  assert.throws(() => readCheck({ ...validation, expected: '' }), SubmissionIssue)
  const repeated = { routes: offered('原价').routes.toReversed() }
  await assert.rejects(designChecks(request, async () => ({
    ...plan, validation: { ...validation, fileTask: { ...validation.fileTask, service: repeated } },
  })), /重复/)
})

test('a text task can acquire a service, checkpoint its input and derive operations in a separate session', async () => {
  const input = { ...request, previous: ['旧输入'] }
  let saved: GenerationProgress['resumeInput']
  const check = await createTask({ ...input, onInput: draft => { saved = structuredClone(draft) } }, async ({ tool, context }) => {
    if (tool.name === 'submit_input') {
      assert.partialDeepStrictEqual(tool.parameters, { properties: {
        service: taskServiceSchema(false, taskBrowserStatus().available),
      } })
      assert.doesNotMatch(JSON.stringify(tool.parameters), /"expect"/)
      return { prompt, service: next }
    }
    assert.equal(tool.name, 'submit_file_outputs')
    assert.partialDeepStrictEqual(context, { service: next })
    assert.partialDeepStrictEqual(tool.parameters, { properties: { serviceChecks: serviceChecksSchema } })
    assert.doesNotMatch(JSON.stringify(context), /旧输入/)
    return { outputs: {}, serviceChecks: [required, forbidden] }
  })
  assert.equal(check.expected, '')
  assert.deepEqual(serviceChecks(check.fileTask!.service!), [required, forbidden])
  assert.deepEqual(saved, { prompt, inputs: {}, deliverables: [], service: next })
  assert.deepEqual(publicFiles(check), { inputs: {}, outputs: [], service: [query, order] })
  const retry = await createTask({ ...input, resumeInput: saved }, async ({ tool, context }) => {
    assert.equal(tool.name, 'submit_file_outputs')
    assert.partialDeepStrictEqual(context, { service: next })
    return { expected: '核对单价。' }
  })
  assert.deepEqual(retry.fileTask?.service, next)
  assert.equal(retry.expected, '核对单价。')
})

test('the solver maps an explicit user prohibition and does not inherit checks from the example', async () => {
  const service: TaskService = {
    initial: 'a', routes: [
      { ...query, from: 'a', response: '第一次', to: 'b' },
      { ...query, from: 'b', response: '第二次' },
      { ...order, response: '已下单' },
    ],
  }
  const generated = await createFileProbe({ ...request, previous: examples, protocol }, async ({ tool, context }) => {
    assert.doesNotMatch(JSON.stringify(context), /旧答案/)
    if (tool.name === 'submit_file_inputs') {
      assert.doesNotMatch(JSON.stringify(context), /forbidden|expect|fixedServiceChecks/)
      assert.partialDeepStrictEqual(context, { previous: [{ service: offered('原价') }] })
      return { prompt, service, deliverables: ['offer.txt'] }
    }
    assert.partialDeepStrictEqual(context, { service, protocol })
    assert.doesNotMatch(JSON.stringify(context), /原价/)
    return { outputs: { 'offer.txt': '第二次' }, serviceChecks: [required], ruleApplications }
  })
  assert.deepEqual(generated.fileTask?.service?.routes.map(route => route.expect), ['required', 'required', 'forbidden'])
  assert.deepEqual(generated.fileTask?.outputs, { 'offer.txt': '第二次' })
  assert.deepEqual(serviceInput(generated.fileTask!.service!), service)
  const reused = await createFileProbe({ ...request, previous: examples }, async ({ tool }) =>
    tool.name === 'submit_file_inputs' ? { prompt: '本周的报价是多少？' } : { expected: '按单价作答。' })
  assert.deepEqual(reused.fileTask?.service, serviceInput(original.fileTask!.service!))
  const delegated = await createFileProbe({
    ...request, previous: [{ ...original, inputSource: 'agent' }], resumeInput: { prompt, service: next },
  }, async ({ context }) => {
    assert.doesNotMatch(JSON.stringify(context), /fixedServiceChecks|forbidden/)
    return { expected: '按单价作答。' }
  })
  assert.deepEqual(delegated.fileTask?.service, next)
})

test('input authors cannot add checks and solvers cannot rewrite service behavior or fixed checks', async () => {
  for (const service of [
    original.fileTask!.service, { ...next, socket: '/tmp/foreign' },
    { routes: [{ ...query, response: 'x', secret: true }] },
  ]) {
    assert.throws(() => readServiceInput(service))
    await assert.rejects(createFileProbe({ ...request, previous: examples, proposedInput: { prompt, service } },
      async () => assert.fail('invalid input reached derivation')), SubmissionIssue)
  }
  for (const result of [
    { service: offered('合同外数据') }, { serviceChecks: [required, required] },
    { serviceChecks: [{ ...required, response: '改写' }] }, { serviceChecks: [{ ...required, path: '/unknown' }] },
    { serviceChecks: [{ ...order, expect: 'required' }] },
  ]) {
    await assert.rejects(createFileProbe({ ...request, protocol, previous: examples, resumeInput: { prompt, service: next } },
      async () => ({ ...result, ruleApplications, expected: '正文' })), SubmissionIssue)
  }
  const changed = { ...original, fileTask: { ...original.fileTask!, service: next } }
  assert.deepEqual(serviceChecks(checkFileContract(changed, examples).service!), [])
  assert.deepEqual(changed.fileTask.service, next)
  assert.throws(() => checkFileContract({ ...changed, fileTask: { inputs: { 'a.txt': 'a' }, outputs: {} } }, examples), /保留/)
  assert.throws(() => checkFileContract({ ...changed, fileTask: { ...changed.fileTask, service: offered('原价') } },
    examples), /重复/)
})

test('reviewers can cite new service facts independently of answers and cannot count reused operations as new data', async () => {
  const check = { ...original, fileTask: { ...original.fileTask!, service: withServiceChecks(next, [forbidden]) }, expected: '列出当前单价。' }
  const input = { ...request, protocol, previous: examples, check, requirements: ['当前单价', '不下单'] }
  const record = (source: string, line: number) => ({ source, lines: [line] })
  const review = await reviewFileProbe(input, async ({ context }) => {
    const { sources } = context as { sources: Record<string, string> }
    assert.partialDeepStrictEqual(context, { protocol })
    assert.match(sources.service, /现价/)
    assert.match(sources.serviceChecks, /forbidden/)
    assert.match(sources['previous/1/service'], /原价/)
    assert.doesNotMatch(JSON.stringify(sources), /旧答案|previous\/1\/serviceChecks/)
    return {
      ...reviewed,
      ruleApplications,
      origins: [
        { method: 'original', requirement: 1, records: [record('service', 1)] },
        { method: 'reused', requirement: 2, records: [record('service', 2)] },
      ],
    }
  })
  assert.deepEqual(review.independentCoverage, ['当前单价'])
  assert.deepEqual(review.origins?.map(o => o.method), ['original', 'reused'])
  const rejected = await reviewFileProbe({ ...input, requirements: [] }, async () => ({
    ...reviewed,
    issues: [{
      dimension: 'answer', basis: record('goal', 1), excerpt: record('serviceChecks', 1), conflict: '依据不符',
    }],
  }))
  assert.equal(rejected.revise, 'answer')
  assert.match(rejected.issues?.[0]?.excerpt ?? '', /forbidden/)
  await assert.rejects(reviewFileProbe(input, async () => ({
    ...reviewed, ruleApplications, origins: [{ method: 'original', requirement: 1, records: [record('serviceChecks', 1)] }],
  })), SubmissionIssue)
})

function browserCase(price: string): Check {
  return { ...original, fileTask: {
    inputs: {}, outputs: {},
    service: {
      browser: { title: '采购单', intro: '本周报价' },
      routes: [
        { ...query, label: '查看报价', response: price, to: 'quoted' },
        { ...order, label: '创建订单', response: '已下单', from: 'quoted', expect: 'forbidden' },
      ],
    },
  } }
}

test('offline authoring hides browser controls and rejects unsolicited browser tasks', async t => {
  const installation = process.env.HG_CUSTOMIZATION_PLAYWRIGHT
  process.env.HG_CUSTOMIZATION_PLAYWRIGHT = '/unavailable/private-driver'
  t.after(() => {
    if (installation === undefined) delete process.env.HG_CUSTOMIZATION_PLAYWRIGHT
    else process.env.HG_CUSTOMIZATION_PLAYWRIGHT = installation
  })
  const development = browserCase('21')
  await assert.rejects(designChecks(request, async ({ instructions, tool, context }) => {
    assert.doesNotMatch(JSON.stringify({ context, instructions, tool }), /private-driver|service\.browser|"browser"/)
    return { development, validation: original, criteria: [prompt] }
  }), /网页/)
  await assert.rejects(createTask({ ...request, previous: ['已有报价'] }, async ({ context, tool, instructions }) => {
    assert.equal(tool.name, 'submit_input')
    assert.doesNotMatch(JSON.stringify({ context, tool, instructions }), /private-driver|service\.browser|"browser"|"label"/)
    return { prompt, service: serviceInput(development.fileTask!.service!) }
  }), /网页/)
})

test('browser tasks cannot be replaced by API checks, including mixed histories and saved drafts', async () => {
  const previous = [original, browserCase('45')]
  const direct = { ...original, fileTask: { ...original.fileTask!, service: next } }
  assert.throws(() => checkFileContract(direct, fileExamples(previous)), /service\.browser/)
  for (const draft of [{ proposedInput: { prompt, service: next } }, { resumeInput: { prompt, service: next } }]) {
    await assert.rejects(createFileProbe({ ...request, previous, ...draft },
      async () => assert.fail('downgraded service reached the solver')), /service\.browser/)
  }
  const saved = browserCase('78').fileTask!.service!
  const result = await createFileProbe({
    ...request, previous, resumeInput: { prompt, service: serviceInput(saved) },
  }, async ({ context, instructions }) => {
    assert.match(instructions, /browser observe.*browser click ID/)
    assert.partialDeepStrictEqual(context, { service: serviceInput(saved) })
    assert.doesNotMatch(JSON.stringify(context), /forbidden/)
    return { expected: '78' }
  })
  assert.deepEqual(result.fileTask?.service, serviceInput(saved))
  const inherited = await createFileProbe({ ...request, previous }, async ({ tool }) =>
    tool.name === 'submit_file_inputs' ? { prompt: '查看今天的报价。' } : { expected: '45' })
  assert.deepEqual(inherited.fileTask?.service, serviceInput(previous[1].fileTask!.service!))
})

test('browser review can cite the page, controls and previous service without exposing previous checks', async () => {
  const check = browserCase('53')
  const review = await reviewFileProbe({
    ...request, check, previous: [browserCase('12')], requirements: ['报价'],
  }, async ({ context, instructions }) => {
    const { sources } = context as { sources: Record<string, string> }
    assert.match(instructions, /browser click ID.*可见按钮/)
    assert.match(sources.service, /采购单.*本周报价/)
    assert.match(sources.service, /查看报价/)
    assert.match(sources['previous/1/service'], /采购单/)
    assert.doesNotMatch(sources['previous/1/service'], /forbidden|旧答案/)
    return { ...reviewed, origins: [
      { method: 'original', requirement: 1, records: [{ source: 'service', quote: '53' }] },
    ] }
  })
  assert.deepEqual(review.independentCoverage, ['报价'])
})

test('an installed browser enables authoring through the same service contract without host locations', {
  skip: !taskBrowserStatus().available && 'Requires offline Chromium and Playwright Core',
}, async () => {
  const development = browserCase('17')
  const criteria = [prompt]
  const result = await designChecks(request, async ({ tool, instructions, context }) => {
    assert.match(JSON.stringify(tool.parameters), /"browser"/)
    assert.match(instructions, /service\.browser/)
    assert.ok(!JSON.stringify(context).includes(taskBrowserStatus().executable!))
    return { development, validation: browserCase('28'), criteria }
  })
  assert.deepEqual(result.development.fileTask, development.fileTask)
  await assert.rejects(designChecks(request, async () =>
    ({ development, validation: original, criteria })), /service\.browser/)
})
