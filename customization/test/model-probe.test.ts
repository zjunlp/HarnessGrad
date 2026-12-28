import assert from 'node:assert/strict'
import dns from 'node:dns'
import { once } from 'node:events'
import http, { type IncomingMessage, type RequestOptions, type ServerResponse } from 'node:http'
import https from 'node:https'
import { json } from 'node:stream/consumers'
import { test, type TestContext } from 'node:test'
import type { Model } from '../src/config.ts'
import { ModelProbeFailure, probeModel } from '../src/model-probe.ts'
import { publicAddress } from '../src/research-client.ts'

const apiKey = 'sk-private-fixture'
// The response and DNS matrices test isolated HTTP fixtures. Exercise the
// installed SDK explicitly below, without forking it for every invalid frame.
const pi = process.env.HG_CUSTOMIZATION_PI_BIN
test.beforeEach(() => {
  delete process.env.HG_CUSTOMIZATION_PI_BIN
})
test.afterEach(() => {
  if (pi === undefined) delete process.env.HG_CUSTOMIZATION_PI_BIN
  else process.env.HG_CUSTOMIZATION_PI_BIN = pi
})
const openai: Model = {
  model: 'gpt-5.4',
  baseUrl: 'https://api.openai.com/v1',
  apiKey,
  wireApi: 'openai-responses',
}
const relay = { ...openai, baseUrl: 'https://relay.example.org/v1' }
const glm: Model = {
  model: 'glm-5.3-flash',
  baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
  apiKey,
  wireApi: 'openai-completions',
}
const url = 'https://example.org/private-source'
const content = 'private-output ' + url
const chat = { choices: [{ index: 0, delta: { content }, finish_reason: 'stop' }] }
const call = { type: 'function_call', call_id: 'private-id', name: 'local_test_function', arguments: '{}' }
const functionDone = { type: 'response.completed', response: { status: 'completed', output: [call] } }
function toolStream(name = call.name) {
  const delta = (part: object) => ({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, ...part }] } }] })
  return sse(
    delta({ id: 'private-id', type: 'function', function: { name, arguments: '{' } }),
    delta({ function: { arguments: '}' } }),
    { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
  ) + 'data: [DONE]\n\n'
}
const done = {
  type: 'response.completed',
  response: {
    status: 'completed',
    output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: content }] }],
  },
}
function sse(...frames: object[]) {
  return frames.map((frame) => 'data: ' + JSON.stringify(frame) + '\r\n\r\n').join('')
}
function reply(res: ServerResponse, data: string) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
  res.end(data)
}

type Body = {
  model: string
  stream: boolean
  store?: boolean
  input?: string
  messages?: { content: string }[]
  tools?: Record<string, unknown>[]
  tool_choice?: unknown
  search_options?: unknown
}
async function fixture(t: TestContext, respond: (res: ServerResponse, body: Body) => void) {
  const bodies: Body[] = []
  const paths: string[] = []
  const upstream: URL[] = []
  const authorization: (string | undefined)[] = []
  const server = http.createServer(async (req, res) => {
    paths.push(req.url!)
    authorization.push(req.headers.authorization)
    const body = (await json(req)) as Body
    bodies.push(body)
    respond(res, body)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.close()
    server.closeAllConnections()
  })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const base = 'http://127.0.0.1:' + address.port
  // No official endpoint leaves the test process. Check transport options,
  // then replay the request to the loopback HTTP fixture.
  t.mock.method(https, 'request', (url: URL, opts: RequestOptions, cb: (r: IncomingMessage) => void) => {
    upstream.push(url)
    assert.equal(opts.lookup, publicAddress)
    assert.equal(opts.agent, false)
    return http.request(
      base + url.pathname,
      { method: opts.method, headers: opts.headers, signal: opts.signal, agent: false },
      cb,
    )
  })
  return { base, bodies, paths, upstream, authorization, signal: AbortSignal.timeout(10_000) }
}

test('installed Pi constructs the planner and native search payloads for one upstream request each',
  { skip: pi ? false : 'Set HG_CUSTOMIZATION_PI_BIN to the local Pi SDK executable' }, async (t) => {
    process.env.HG_CUSTOMIZATION_PI_BIN = pi!
    const { bodies, paths } = await fixture(t, (res, body) => {
      if (body.tool_choice) return reply(res, sse({ type: 'response.web_search_call.completed', item_id: 'id' }, done))
      reply(res, body.input ? sse(functionDone) : toolStream())
    })
    const signal = AbortSignal.timeout(60_000)
    for (const model of [openai, glm]) {
      const message = await probeModel({ ...model, maxTokens: 256 }, 'planner', signal)
      assert.match(message, /完整的流式工具调用/)
      assert.match(message, /local_test_function.*未执行工具/)
      assert.doesNotMatch(message, /仅核验模型接口/)
    }
    assert.match(await probeModel(openai, 'native', signal), /搜索完成/)
    assert.deepEqual(paths, ['/v1/responses', '/api/paas/v4/chat/completions', '/v1/responses'])
    assert.equal((bodies[0] as Body & { max_output_tokens: number }).max_output_tokens, 256)
    assert.ok(bodies.every(body => body.tools?.[0]?.type === 'function'))
    assert.deepEqual(bodies.slice(0, 2).map(body => body.tools?.length), [1, 1])
    assert.deepEqual(bodies[2].tool_choice, { type: 'web_search' })
    assert.doesNotMatch(JSON.stringify(bodies), /private-fixture/)
  })

test('failed SDK setup never retries with the simplified payload', async (t) => {
  const { paths, signal } = await fixture(t, res => reply(res, sse(functionDone)))
  process.env.HG_CUSTOMIZATION_PI_BIN = '/missing/private-installation'
  await assert.rejects(probeModel(openai, 'planner', signal), /请求构造失败/)
  assert.deepEqual(paths, [])
})

test('the Pi catalog can rule out an explicit effort on one route for the same model', {
  skip: !pi && 'Set HG_CUSTOMIZATION_PI_BIN to the local Pi SDK executable',
}, async t => {
  process.env.HG_CUSTOMIZATION_PI_BIN = pi!
  const { paths, signal } = await fixture(t, res => reply(res, sse(functionDone)))
  const model = { ...openai, baseUrl: 'https://opencode.ai/inference/openai/v1' }
  await assert.rejects(probeModel({ ...model, thinkingLevel: 'off' }, 'planner', signal), /思考强度/)
  assert.deepEqual(paths, [])
  assert.match(await probeModel({ ...model, thinkingLevel: 'default' }, 'planner', signal), /local_test_function/)
  assert.equal(paths.length, 1)
})

test('planner follows its wire protocol and each actor uses its actual GLM route', async (t) => {
  const { base, signal, bodies, paths, upstream, authorization } = await fixture(t, (res, body) => {
    reply(res, body.input ? sse(functionDone) : toolStream())
  })
  const cases: [Model, Parameters<typeof probeModel>[1], RegExp][] = [
    [{ ...openai, baseUrl: base + '/v1/responses' }, 'planner', /Responses/],
    [{ ...glm, baseUrl: base + '/v1/chat/completions/' }, 'planner', /Chat Completions/],
    [{ ...glm, wireApi: undefined }, 'codex', /Responses/],
    [
      { ...glm, baseUrl: 'https://open.bigmodel.cn/api/v1', wireApi: undefined },
      'pi',
      /Chat Completions/,
    ],
  ]
  for (const [model, target, expected] of cases) {
    const result = await probeModel(model, target, signal)
    assert.match(result, expected)
    if (target === 'planner') assert.match(result, /仅核验模型接口/)
    assert.doesNotMatch(result, /private|https:/)
  }
  assert.deepEqual(paths, [
    '/v1/responses',
    '/v1/chat/completions',
    '/api/v1/responses',
    '/api/paas/v4/chat/completions',
  ])
  assert.ok(upstream.every((item) => item.hostname === 'open.bigmodel.cn'))
  assert.ok(authorization.every((value) => value === 'Bearer ' + apiKey))
  assert.deepEqual(
    bodies.map((body) => body.model),
    cases.map(([model]) => model.model),
  )
  for (const body of bodies) {
    assert.equal(body.stream, true)
    assert.equal(body.tools?.length, 1)
    assert.match(JSON.stringify(body.tools), /local_test_function/)
    if (body.input) assert.equal(body.store, false)
    else assert.ok(body.messages?.[0].content)
    assert.doesNotMatch(JSON.stringify(body), /private|web_search|enable_search/)
  }
})

test('DeepSeek Harness probes use the chosen wire, reject unsupported combinations locally and never retry', async (t) => {
  let data = toolStream()
  const { signal, paths, bodies } = await fixture(t, res => reply(res, data))
  const model = { ...glm, wireApi: undefined, thinkingLevel: 'low' as const }
  assert.match(await probeModel(model, 'deepseek-harness', signal), /Chat Completions/)
  const responses = { ...glm, wireApi: 'openai-responses' as const, thinkingLevel: 'high' as const }
  data = sse(functionDone)
  assert.match(await probeModel(responses, 'deepseek-harness', signal), /Responses/)
  assert.deepEqual(paths, ['/api/paas/v4/chat/completions', '/api/v1/responses'])
  assert.equal((bodies[0] as Body & { reasoning_effort: string }).reasoning_effort, 'low')
  assert.deepEqual((bodies[1] as Body & { reasoning: object }).reasoning, { effort: 'high' })
  await assert.rejects(probeModel({ ...responses, thinkingLevel: 'low' }, 'deepseek-harness', signal), /思考强度/)
  await assert.rejects(probeModel(glm, 'codex', signal), /答题协议/)
  for (const target of ['pi', 'opencode'] as const) await assert.rejects(probeModel(responses, target, signal), /答题协议/)
  assert.equal(paths.length, 2)
  for (data of [sse(chat), sse(functionDone), toolStream('private-wrong-tool')])
    await assert.rejects(probeModel(model, 'deepseek-harness', signal), /完整/)
  assert.equal(paths.length, 5)
})

test('native probes combine local definitions with the provider search request and recognize structured evidence', async (t) => {
  const { signal, bodies } = await fixture(t, (res, body) => {
    if (body.input) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write(': heartbeat\r\n\r\nevent: response.output_item.done\r\ndata: {"item":\r\n')
      res.write('data: {"type":"web_search_call","id":"private-id","status":"completed"}}\r\n\r\n')
      res.end(sse(done))
    } else if (body.model === 'glm-5.3-flash') reply(res, sse({ web_search: [{ link: url }] }, chat))
    else reply(res, sse(chat, { choices: [], tool_usage: { web_search: { num_requests: 1 } } }))
  })
  const qwen = { ...glm, model: 'qwen4-max', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1' }
  for (const model of [openai, glm, qwen, relay]) {
    const result = await probeModel(model, 'native', signal)
    assert.match(result, /搜索完成/)
    assert.doesNotMatch(result, /private|https:/)
  }
  assert.ok(bodies.every((body) => body.tools?.[0]?.type === 'function'))
  assert.equal(bodies[0].tools?.[0]?.strict, false)
  assert.equal(bodies[0].store, false)
  assert.match(JSON.stringify(bodies[0].input), /World Meteorological Organization/)
  assert.deepEqual(bodies[0].tool_choice, { type: 'web_search' })
  assert.deepEqual(bodies[1].tools?.[1].web_search, {
    enable: true,
    search_result: true,
    search_engine: 'search_std',
    require_search: true,
    search_intent: false,
  })
  assert.deepEqual(bodies[2].search_options, { forced_search: true })
  assert.deepEqual(bodies[3], bodies[0])
})

test('text, intent, a start event and a failed or truncated stream cannot establish a successful search', async (t) => {
  let data = ''
  const { signal, bodies } = await fixture(t, (res) => reply(res, data))
  const event = (state: string) => ({ type: 'response.web_search_call.' + state, item_id: 'private-id' })
  const qwen = { ...glm, model: 'qwen4-max', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1' }
  const local = { type: 'function_call', name: 'local_test_function', status: 'completed' }
  const toolCalls = [{ type: 'function', function: { name: 'local_test_function', arguments: '{}' } }]
  const citation = {
    type: 'response.output_text.annotation.added',
    annotation: { type: 'url_citation', url },
  }
  const cases = [
    [openai, sse(done), /检索记录/],
    [relay, sse(done), /检索记录/],
    [relay, sse(citation, done), /检索记录/],
    [
      relay,
      sse({ ...done, response: { status: 'completed', output: [{ type: 'web_search_call' }] } }),
      /检索记录/,
    ],
    [
      { ...relay, model: 'kimi-k3' },
      sse({
        ...done,
        response: {
          status: 'completed',
          output: [{ type: 'web_search_call', status: 'incomplete', action: { sources: [{ url }] } }],
        },
      }),
      /检索记录/,
    ],
    [{ ...relay, model: 'kimi-k3' }, sse(citation, done), /检索记录/],
    [{ ...relay, model: 'glm-5.3-flash' }, sse(citation, done), /检索记录/],
    [{ ...relay, model: 'qwen4-max' }, sse(citation, done), /检索记录/],
    [
      { ...glm, baseUrl: relay.baseUrl },
      sse({ choices: [{ delta: { annotations: [citation.annotation] }, finish_reason: 'stop' }] }),
      /检索记录/,
    ],
    [
      { ...glm, baseUrl: relay.baseUrl, model: 'deepseek-flash' },
      sse({
        choices: [
          {
            server_tool_event: { type: 'call_completed', call: { type: 'deepseek_read_url' } },
            finish_reason: 'stop',
          },
        ],
      }),
      /检索记录/,
    ],
    [relay, sse({ ...done, response: { status: 'completed', output: [local] } }), /检索记录/],
    [openai, sse(event('in_progress'), done), /检索记录/],
    [openai, sse(event('failed'), done), /搜索失败/],
    [openai, sse(event('completed')), /完整/],
    [openai, sse(event('completed'), { type: 'response.failed', error: { message: apiKey } }), /完整/],
    [openai, sse(event('completed'), { type: 'response.incomplete' }), /完整/],
    [glm, sse(chat), /检索记录/],
    [glm, sse({ choices: [{ delta: { tool_calls: toolCalls }, finish_reason: 'tool_calls' }] }), /完整/],
    [
      glm,
      sse({ web_search: [{ link: url }], choices: [{ delta: { content }, finish_reason: 'length' }] }),
      /完整/,
    ],
    [qwen, sse(chat, { choices: [], usage: { x_tools: { web_search: { count: 1 } } } }), /检索记录/],
  ] as const
  for (const [model, stream, reason] of cases) {
    data = stream
    await assert.rejects(probeModel(model, 'native', signal), reason)
  }
  await assert.rejects(probeModel({ ...relay, model: 'unrecognized-model' }, 'native', signal), /未适配/)
  await assert.rejects(probeModel({ ...openai, wireApi: 'openai-completions' }, 'native', signal), /不支持/)
  assert.equal(bodies.length, cases.length)
})

test('a text reply, incomplete stream or malformed tool call cannot establish usable tools', async (t) => {
  let data = ''
  const { base, signal } = await fixture(t, (res) => reply(res, data))
  const model = { ...openai, baseUrl: base }
  for (const stream of [
    sse(chat),
    sse(done),
    sse({ type: 'response.completed', response: { output: [{ ...call, call_id: '' }] } }),
    sse({ type: 'response.completed', response: { output: [{ ...call, arguments: '{"a":1}' }] } }),
    sse({ type: 'response.completed', response: { status: 'completed', output: [] } }),
    sse({ type: 'response.output_text.delta', delta: content }),
    'data: private-invalid-json\n\n',
  ]) {
    data = stream
    await assert.rejects(probeModel(model, 'planner', signal), /完整/)
  }
  data = sse({ choices: [{ delta: { reasoning_content: content }, finish_reason: 'stop' }] })
  await assert.rejects(probeModel({ ...model, wireApi: undefined }, 'pi', signal), /完整/)
})

test('do not follow redirects, retry with a different protocol or expose any provider diagnostics', async (t) => {
  let code = 401
  const { base, bodies, signal } = await fixture(t, (res) => {
    res.writeHead(code, { Location: base + '/private-destination' })
    res.end(JSON.stringify({ error: 'private-message ' + apiKey }))
  })
  for (const [status, reason] of [
    [401, /认证/],
    [403, /认证/],
    [404, /未找到/],
    [422, /协议/],
    [307, /重定向/],
    [429, /限流/],
    [503, /不可用/],
  ] as const) {
    code = status
    await assert.rejects(
      probeModel({ ...glm, baseUrl: base + '/private-base' }, 'planner', signal),
      (e: Error) => {
        assert.match(e.message, reason)
        assert.doesNotMatch(e.message, /private|https?:|sk-/)
        return true
      },
    )
  }
  assert.equal(bodies.length, 7)
})

test('reject ambiguous loopback, private addresses and mixed DNS answers before sending data', async (t) => {
  const signal = AbortSignal.timeout(5000)
  let lookups = 0
  t.mock.method(dns, 'lookup', (_host: string, _options: unknown, done: Function) => {
    lookups++
    done(null, [
      { family: 4, address: '8.8.8.8' },
      { family: 4, address: '10.0.0.1' },
    ])
  })
  for (const baseUrl of [
    'http://2130706433/v1',
    'https://127.1/v1',
    'https://169.254.169.254',
    'https://[::ffff:7f00:1]/',
    'https://10.0.0.1/v1',
    'http://relay.example.org/v1',
    'https://private@relay.example.org/v1',
    'https://relay.example.org/v1?token=private',
    'https://relay.example.org/v1',
  ]) {
    await assert.rejects(probeModel({ ...glm, baseUrl }, 'planner', signal), (e: Error) => {
      assert.doesNotMatch(e.message, /private|https?:|sk-/)
      assert.equal(e instanceof ModelProbeFailure, baseUrl === 'https://relay.example.org/v1')
      return true
    })
  }
  assert.equal(lookups, 1)
})

test('cancelling a probe closes a pending stream and hides the reason', async (t) => {
  const controller = new AbortController()
  const { base } = await fixture(t, (res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.write(': pending\n\n')
    setImmediate(() => controller.abort(new Error('private reason')))
  })
  await assert.rejects(
    probeModel({ ...glm, baseUrl: base }, 'planner', controller.signal),
    /^Error: 模型测试已取消或超时。$/,
  )
})
