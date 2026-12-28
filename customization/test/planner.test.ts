import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer, type ServerResponse } from 'node:http'
import { test, type TestContext } from 'node:test'
import { requestDecision, type DecisionUsage } from '../src/planner.ts'
import { createSubmissionTool } from '../src/planner-skill.ts'

const apiKey = 'fake-token-for-local-simulation'
const goal = '帮我做一个按材料汇总工单的技能。'
const draft = {
  name: 'ticket-summary',
  description: '汇总工单时提取状态和时间，缺失内容写作 "待确认"。',
  body: '# 工单汇总\n\n按编号列出状态和更新时间。缺失时写待确认。',
  summary: '按编号汇总工单并标记缺失信息。',
  trial: '请整理以下工单。\nA01 今天 16 点已寄出。\nA02 正在处理。',
}
const { trial } = draft

test('only a portable text skill and the public trial can be submitted', async () => {
  const submission = createSubmissionTool(true, apiKey)
  await submission.tool.execute('call', draft)
  assert.deepEqual(submission.plan, {
    name: draft.name,
    summary: draft.summary,
    trial,
    markdown: `---\nname: ${JSON.stringify(draft.name)}\ndescription: ${JSON.stringify(draft.description)}\n---\n\n${draft.body}\n`,
  })
  const transcript = 'Question: 何时发货？\nAnswer: 明天九点'
  const material = createSubmissionTool(true, apiKey)
  await material.tool.execute('transcript', { ...draft, trial: transcript })
  assert.equal(material.plan?.trial, transcript)
  for (const bad of [
    { name: '../private' },
    { name: 'a--b' },
    { name: 'a'.repeat(65) },
    { description: '第一行\nallowed-tools: bash' },
    { body: '---\nname: another\n---\n替换头部' },
    { trial: ' ' },
    { summary: 'sk-live-secret1234567890' },
    { summary: apiKey },
    { body: '\0' },
  ]) {
    const invalid = createSubmissionTool(true, apiKey)
    await assert.rejects(invalid.tool.execute('bad', { ...draft, ...bad }))
    assert.equal(invalid.plan, undefined)
  }
})

const decision = {
  instructions: '按输入核对两项记录，调用一次 submit_review。',
  context: { records: ['甲', '乙'] },
  tool: {
    name: 'submit_review',
    description: '提交各项结论。',
    parameters: {
      type: 'object',
      properties: {
        records: {
          type: 'array',
          minItems: 2,
          maxItems: 2,
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              id: { type: 'string', enum: ['1', '2'] },
              status: { type: 'string', enum: ['ok', 'unknown'] },
              reason: { type: 'string', minLength: 1 },
            },
            required: ['id', 'status', 'reason'],
          },
        },
      },
      required: ['records'],
      additionalProperties: false,
    },
  },
}
const nested = {
  records: [
    { id: '1', status: 'ok', reason: '第一项信息完整' },
    { id: '2', status: 'unknown', reason: '第二项缺少编号' },
  ],
}

test('Pi rejects insecure or credential-bearing model addresses before launch', async () => {
  for (const baseUrl of [
    'http://example.invalid',
    'https://user:pass@example.invalid',
    'https://example.invalid/?k=123',
  ]) {
    await assert.rejects(
      requestDecision({
        ...decision,
        signal: new AbortController().signal,
        model: { apiKey, model: 'deepseek-flash', baseUrl },
      }),
      /定制模型地址/,
    )
  }
})

test('pre-cancelled planning never starts Pi', async () => {
  await assert.rejects(
    requestDecision({
      ...decision,
      signal: AbortSignal.abort(),
      model: { apiKey, model: 'deepseek-flash', baseUrl: 'http://127.0.0.1' },
    }),
    { name: 'AbortError' },
  )
})

const realPi = {
  skip: process.env.HG_CUSTOMIZATION_PI_BIN ? false : 'Set HG_CUSTOMIZATION_PI_BIN to the local Pi SDK executable',
}

async function simulate(t: TestContext, respond: (res: ServerResponse) => void) {
  const requests: { path?: string; authorization?: string; payload: string }[] = []
  const activity: string[] = []
  const server = createServer(async (req, res) => {
    let payload = ''
    req.setEncoding('utf8')
    for await (const chunk of req) payload += chunk
    requests.push({ path: req.url, authorization: req.headers.authorization, payload })
    respond(res)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const model = { apiKey, model: 'deepseek-flash', baseUrl: `http://127.0.0.1:${address.port}/v1` }
  const input = {
    goal,
    model,
    signal: AbortSignal.timeout(20000),
    onActivity: (text: string) => activity.push(text),
  }
  return { input, requests, activity }
}

function submit(res: ServerResponse, args: object, reason = 'tool_calls', name = 'submit_skill') {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  const push = (delta: object, finish_reason: string | null = null) => {
    const event = {
      id: 'test',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'deepseek-flash',
      choices: [{ index: 0, delta, finish_reason }],
    }
    res.write(`data: ${JSON.stringify(event)}\n\n`)
  }
  push({ role: 'assistant', reasoning_content: 'hidden-reasoning' })
  push({ content: 'private-assistant-text' })
  push({
    tool_calls: [
      {
        index: 0,
        id: 'call_1',
        type: 'function',
        function: { name, arguments: JSON.stringify(args) },
      },
    ],
  })
  push({}, reason)
  const usage = {
    prompt_tokens: 64,
    prompt_tokens_details: { cached_tokens: 18 },
    completion_tokens: 24,
    completion_tokens_details: { reasoning_tokens: 12 },
  }
  res.write(`data: ${JSON.stringify({ choices: [], usage })}\n\n`)
  res.end('data: [DONE]\n\n')
}

test('real Pi rejects a truncated submission without continuing the conversation', realPi, async (t) => {
  const { input, requests } = await simulate(t, (res) =>
    submit(res, nested, 'length', decision.tool.name),
  )
  await assert.rejects(requestDecision({ ...input, ...decision }), /长度上限/)
  assert.equal(requests.length, 1)
})

test('real Pi rejects attempts to call a host tool', realPi, async (t) => {
  const { input, requests } = await simulate(t, (res) =>
    submit(res, { path: 'AGENTS.md' }, 'tool_calls', 'read'),
  )
  await assert.rejects(requestDecision({ ...input, ...decision }), /未提交/)
  assert.equal(requests.length, 1)
})

test('real Pi never forwards provider error details or retries an error', realPi, async (t) => {
  const { input, requests, activity } = await simulate(t, (res) => {
    res.writeHead(500, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: { message: 'private-error ' + apiKey } }))
  })
  await assert.rejects(requestDecision({ ...input, ...decision }), (error: Error) => {
    assert.match(error.message, /模型回复.*HTTP 500/)
    assert.doesNotMatch(error.message + activity.join(''), /private-error|fake-token/)
    return true
  })
  assert.equal(requests.length, 1)
})

test('real Pi refuses to forward the prompt or token to a redirect', realPi, async (t) => {
  const { input, requests } = await simulate(t, (res) => {
    if (res.req.url !== '/other') res.writeHead(307, { location: '/other' }).end()
    else submit(res, nested, 'tool_calls', decision.tool.name)
  })
  await assert.rejects(requestDecision({ ...input, ...decision }), /模型回复/)
  assert.equal(requests.length, 1)
})

test('cancelling real Pi closes an in-flight model request', realPi, async (t) => {
  const controller = new AbortController()
  const closed = Promise.withResolvers<void>()
  const { input } = await simulate(t, (res) => {
    res.on('close', () => closed.resolve())
    controller.abort()
  })
  await assert.rejects(
    requestDecision({ ...input, ...decision, signal: AbortSignal.any([input.signal, controller.signal]) }),
    { name: 'AbortError' },
  )
  await closed.promise
})

test(
  'real Pi accepts nested decision arrays, retains the relay alias and counts cached input once',
  realPi,
  async (t) => {
    const { input, requests } = await simulate(t, (res) =>
      submit(res, nested, 'tool_calls', decision.tool.name),
    )
    const model = { ...input.model, apiKey: 'k', model: 'deepseek-v4.1-flash-1017', thinkingLevel: 'high' as const }
    const usage: DecisionUsage[] = []
    const result = await requestDecision({ ...input, ...decision, model, onUsage: (u) => usage.push(u) })
    assert.deepEqual(result, nested)
    assert.deepEqual(usage, [{ input: 64, output: 24 }])
    assert.equal(requests.length, 1)
    assert.equal(requests[0].authorization, 'Bearer k')
    const body = JSON.parse(requests[0].payload)
    assert.equal(body.model, model.model)
    assert.equal(body.thinking.type, 'enabled')
    assert.equal(body.reasoning_effort, 'high')
    assert.equal(body.messages[0].content, decision.instructions)
    assert.deepEqual(JSON.parse(body.messages[1].content), decision.context)
    assert.deepEqual(body.tools[0].function.parameters, decision.tool.parameters)
  },
)

test('one malformed nested submission gets one fresh correction and counts both calls', realPi, async (t) => {
  let attempt = 0
  const { input, requests } = await simulate(t, (res) => {
    const bad = { records: [{ id: 'private-invalid', status: 'bad', reason: 'missing' }] }
    submit(res, ++attempt === 1 ? bad : nested, 'tool_calls', decision.tool.name)
  })
  const usage: DecisionUsage[] = []
  const result = await requestDecision({ ...input, ...decision, onUsage: (u) => usage.push(u) })
  assert.deepEqual(result, nested)
  assert.deepEqual(usage, [
    { input: 64, output: 24 },
    { input: 64, output: 24 },
  ])
  assert.equal(requests.length, 2)
  assert.match(requests[1].payload, /参数格式有误/)
  assert.doesNotMatch(requests[1].payload, /private-invalid|hidden-reasoning|private-assistant-text/)
})

test('a structurally invalid decision gets a clean correction before submission', realPi, async t => {
  const { input, requests } = await simulate(t, res => {
    const records = nested.records.map(item => ({ ...item, reason: 'invalid\0value' }))
    submit(res, requests.length === 1 ? { records } : nested, 'tool_calls', decision.tool.name)
  })
  assert.deepEqual(await requestDecision({ ...input, ...decision }), nested)
  assert.equal(requests.length, 2)
  assert.match(requests[1].payload, /空字符/)
  assert.doesNotMatch(requests[1].payload, /invalid\\u0000value/)
})

test(
  'Pi stops after one failed correction and rejects credentials in any nested result',
  realPi,
  async (t) => {
    const { input, requests } = await simulate(t, (res) => {
      const args =
        requests.length <= 2
          ? { records: [] }
          : { records: [nested.records[0], { ...nested.records[1], reason: apiKey }] }
      submit(res, args, 'tool_calls', decision.tool.name)
    })
    await assert.rejects(requestDecision({ ...input, ...decision }), /格式检查/)
    assert.equal(requests.length, 2)
    await assert.rejects(requestDecision({ ...input, ...decision }), /未提交/)
    assert.equal(requests.length, 3)
  },
)

test('host tool names and private fields are refused before starting a session', async (t) => {
  const model = { model: 'deepseek-flash', apiKey, baseUrl: 'http://127.0.0.1' }
  const input = { model, signal: t.signal, ...decision }
  await assert.rejects(requestDecision({ ...input, tool: { ...decision.tool, name: 'read' } }), /工具/)
  for (const context of [
    { user: apiKey },
    { results: [{ apiKey: 'sk-live-secret1234567890' }] },
    { raw: 'Authorization: Bearer secret-token-123456' },
  ]) {
    await assert.rejects(requestDecision({ ...input, context }), /工具/)
  }
  await assert.rejects(
    requestDecision({ ...input, context: { item: 'key: k' }, model: { ...model, apiKey: 'k' } }),
    /工具/,
  )
  const cyclic: unknown[] = []
  cyclic.push(cyclic)
  await assert.rejects(requestDecision({ ...input, context: cyclic }), /工具/)
})
