import { refused } from '../src/tool-operations.ts'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { json } from 'node:stream/consumers'
import { test, type TestContext } from 'node:test'
import { PlannerStalled, requestDecision, runSession, type AgentTool, type NativeSearchEvent } from '../src/planner.ts'
import { modelEndpoint } from '../src/planner-relay.ts'

const realPi = {
  skip: process.env.HG_CUSTOMIZATION_PI_BIN ? false : 'Set HG_CUSTOMIZATION_PI_BIN to the local Pi SDK executable',
}
const source = { url: 'https://example.org/private-source', title: 'private-source-title' }
const action = { type: 'search', query: 'private-query', sources: [source] }
const name = 'lookup_item'
const modelKey = 'private-fixture-token'
const role = '只使用指定工具。'
const marker = 'synthetic-private'
type Payload = {
  model: string
  stream: boolean
  reasoning?: { effort: string }
  reasoning_effort?: string
  thinking?: { type: string }
  store?: boolean
  tools: { type: string; name?: string; strict?: boolean; function?: { name: string } }[]
  include?: string[]
  input: { role?: string; content?: string; type: string; call_id?: string; output?: string }[]
  messages: { role: string; content: string; server_tool_calls?: unknown[] }[]
}

async function harness(t: TestContext, responses: boolean, script: (index: number) => string) {
  const bodies: Payload[] = []
  const targets: string[] = []
  const observed: NativeSearchEvent[] = []
  const usage: { input: number; output: number }[] = []
  const executed: string[] = []
  const server = createServer(async (req, res) => {
    const body = (await json(req)) as Payload
    if (req.headers.authorization !== 'Bearer ' + modelKey) return res.writeHead(401).end()
    bodies.push(body)
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.end(script(bodies.length - 1))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const original = globalThis.fetch
  // The relay sees the literal official route. The host's only transport is a
  // loopback mock, even if the SDK requests the wrong path.
  t.mock.method(globalThis, 'fetch', async (input: URL, init: RequestInit) => {
    targets.push(String(input))
    return original('http://127.0.0.1:' + address.port + input.pathname, init)
  })
  const fields = [
    'HG_CUSTOMIZATION_SEARCH_PROVIDER',
    'HG_CUSTOMIZATION_PI_WIRE_API',
    'HG_CUSTOMIZATION_RESEARCH',
  ]
  const env = new Map(fields.map((field) => [field, process.env[field]]))
  process.env.HG_CUSTOMIZATION_SEARCH_PROVIDER = 'native'
  process.env.HG_CUSTOMIZATION_PI_WIRE_API = responses ? 'openai-responses' : 'openai-completions'
  delete process.env.HG_CUSTOMIZATION_RESEARCH
  t.after(() => {
    server.close()
    server.closeAllConnections()
    for (const [field, value] of env) {
      if (value === undefined) delete process.env[field]
      else process.env[field] = value
    }
  })
  function tool(id: string): AgentTool {
    return {
      name: id,
      description: '提交指定编号。',
      parameters: {
        type: 'object',
        properties: { item: { type: 'integer' } },
        required: ['item'],
        additionalProperties: false,
      },
      async execute(args) {
        executed.push(id)
        return { public_result: args.item }
      },
    }
  }
  const model = {
    apiKey: modelKey,
    baseUrl: responses ? 'https://api.openai.com/v1' : 'https://api.deepseek.com/v1',
    model: responses ? 'gpt-6-luna' : 'deepseek-flash',
  }
  const lookup = tool(name)
  const input = {
    instructions: role,
    hostedSearch: true,
    model,
    signal: AbortSignal.timeout(30_000),
    context: { task: '检查并提交。' },
    finish: 'finish',
    isDone: () => executed.includes('finish'),
    tools: [lookup, tool('finish')],
    onNativeSearch: (value: NativeSearchEvent) => {
      observed.push(value)
    },
    onUsage: (value: { input: number; output: number }) => {
      usage.push(value)
    },
  }
  return { input, bodies, observed, usage, executed, targets, lookup }
}

function sse(...chunks: object[]) {
  return chunks.map((chunk) => 'data: ' + JSON.stringify(chunk) + '\n\n').join('') + 'data: [DONE]\n\n'
}
function response(index: number, terminal = 'completed', withCall = true, tool?: { name: string; args: object }) {
  const hosted = { id: 'ws_' + index, type: 'web_search_call', status: 'completed', action }
  const fn = {
    type: 'function_call',
    id: 'fc_' + index,
    call_id: 'call_' + index,
    arguments: JSON.stringify(tool?.args ?? { item: index + 1 }),
    name: tool?.name ?? (index === 0 ? name : 'finish'),
    status: 'completed',
  }
  const start = { id: 'resp_' + index, status: 'in_progress', output: [] }
  const reasoning = {
    id: 'rs_' + index,
    type: 'reasoning',
    summary: [],
    encrypted_content: marker + '-encrypted',
  }
  const output = [
    ...(index === 0 && withCall ? [reasoning] : []),
    ...(index === 0 ? [hosted] : []),
    ...(withCall ? [fn] : []),
  ]
  const completed = {
    ...start,
    status: terminal,
    ...(terminal === 'incomplete' && { incomplete_details: { reason: 'max_output_tokens' } }),
    output,
    usage: { input_tokens: 12, output_tokens: 8, total_tokens: 20 },
  }
  return sse(
    { type: 'response.created', response: start },
    ...output.flatMap((item, output_index) => [
      {
        type: 'response.output_item.added',
        output_index,
        item: { ...item, status: 'in_progress', arguments: '' },
      },
      ...(item.type === 'function_call'
        ? [{ type: 'response.function_call_arguments.delta', output_index, delta: fn.arguments }]
        : item.type === 'web_search_call'
          ? [{ type: 'response.web_search_call.completed', item_id: hosted.id, output_index }]
          : []),
      { type: 'response.output_item.done', output_index, item },
    ]),
    ...(terminal ? [{ type: 'response.' + terminal, response: completed }] : []),
  )
}
function chat(index: number) {
  const header = { model: 'deepseek-flash', id: 'chat' + index, object: 'chat.completion.chunk' }
  const call = {
    type: 'deepseek_web_search',
    id: 'ws',
    action,
    status: 'completed',
    signature: marker + '-signature',
  }
  return sse(
    {
      ...header,
      choices: [{ index: 0, delta: { role: 'assistant', reasoning_content: marker }, finish_reason: null }],
    },
    ...(index === 0
      ? [
          {
            ...header,
            choices: [
              {
                index: 0,
                delta: { server_tool_calls: [{ calls: [call] }] },
                server_tool_event: { type: 'call_completed', step: 0, call },
                finish_reason: null,
              },
            ],
          },
        ]
      : []),
    {
      ...header,
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [
              {
                type: 'function',
                index: 0,
                id: 'call_' + index,
                function: {
                  name: index === 0 ? name : 'finish',
                  arguments: JSON.stringify({ item: index + 1 }),
                },
              },
            ],
          },
          finish_reason: null,
        },
      ],
    },
    { ...header, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
    {
      ...header,
      choices: [],
      usage: {
        prompt_tokens: 12,
        completion_tokens: 8,
        ...(index === 0 && { server_tool_use: { tool_search: 1 } }),
      },
    },
  )
}

for (const responses of [true, false]) {
  const protocol = responses ? 'Responses' : 'Chat Completions'
  test(
    'real Pi ' + protocol + ' keeps local tools, hosted search and stateless continuation apart',
    realPi,
    async (t) => {
      const { input, bodies, observed, usage, executed, targets } = await harness(
        t,
        responses,
        responses ? response : chat,
      )
      await runSession({
        ...input,
        model: { ...input.model, thinkingLevel: responses ? 'medium' : 'off' },
      })
      assert.deepEqual(executed, [name, 'finish'])
      assert.equal(bodies.length, 2)
      assert.deepEqual(usage, [
        { input: 12, output: 8 },
        { input: 12, output: 8 },
      ])
      assert.deepEqual(observed, [
        {
          label: responses ? 'OpenAI' : 'DeepSeek',
          status: 'completed',
          sourceCount: 1,
          ...(!responses && { requests: 1 }),
        },
      ])
      assert.doesNotMatch(JSON.stringify([usage, observed]), /private|signature|query|https:/)
      for (const [i, body] of bodies.entries()) {
        assert.equal(targets[i], input.model.baseUrl + (responses ? '/responses' : '/chat/completions'))
        assert.deepEqual(
          body.tools.map((tool) => tool.name ?? tool.function?.name ?? tool.type).sort(),
          [name, 'finish', responses ? 'web_search' : 'deepseek_web_search'].sort(),
        )
        assert.equal(body.stream, true)
        if (responses) assert.equal(body.reasoning?.effort, 'medium')
        else assert.deepEqual(body.thinking, { type: 'disabled' })
        assert.equal(body.reasoning_effort, undefined)
        assert.doesNotMatch(JSON.stringify(body), /private-fixture-token|hg-session-|<cwd>/)
        if (responses) {
          assert.equal(body.store, false)
          assert.ok(
            body.tools.filter((tool) => tool.type === 'function').every((tool) => tool.strict === false),
          )
          assert.equal(body.input[0].content, role)
          assert.equal(body.messages, undefined)
          assert.ok(body.include?.includes('web_search_call.action.sources'))
        } else assert.equal(body.messages[0].content, role)
      }
      if (responses) {
        const continuation = bodies[1].input.slice(2)
        assert.deepEqual(
          continuation.map((i) => i.type),
          ['reasoning', 'web_search_call', 'function_call', 'function_call_output'],
        )
        assert.match(JSON.stringify(continuation[0]), /synthetic-private-encrypted/)
        assert.equal(continuation[3].call_id, 'call_0')
        assert.equal(continuation[2].call_id, 'call_0')
        assert.match(JSON.stringify(continuation[3].output), /public_result/)
      } else {
        assert.match(JSON.stringify(bodies[1].messages[2].server_tool_calls), /synthetic-private-signature/)
        assert.match(bodies[1].messages[3].content, /public_result/)
      }
    },
  )
  test('a single ' + protocol + ' decision cannot issue hosted searches', realPi, async (t) => {
    const { input, bodies, observed } = await harness(t, responses, responses ? response : chat)
    const result = await requestDecision({ ...input, tool: input.tools[0] })
    assert.deepEqual(result, { item: 1 })
    assert.equal(bodies.length, 1)
    assert.deepEqual(
      bodies[0].tools.map((t) => t.type),
      ['function'],
    )
    assert.ok(!bodies[0].include?.includes('web_search_call.action.sources'))
    assert.equal(bodies[0].reasoning, undefined)
    assert.equal(bodies[0].thinking, undefined)
    assert.equal(bodies[0].reasoning_effort, undefined)
    assert.deepEqual(observed, [])
  })
}
for (const role of ['author', 'acceptance'] as const) {
  test('catalog Responses preserves Pi script results and native search for ' + role, realPi, async t => {
    const finish = role === 'author' ? 'finish' : 'submit_assessment'
    const names = role === 'author' ? ['prepare_trial', 'propose_candidate', 'read_candidate'] : ['inspect_records']
    const { input, bodies, observed, lookup } = await harness(t, true, index =>
      response(index, 'completed', true, index === 0
        ? { name: 'codemode', args: { code: 'return {observed:12+5}' } }
        : { name: finish, args: { item: 2 } }))
    const model = { ...input.model, model: 'gpt-6.2-sol', thinkingLevel: 'high' as const }
    let finished = false
    await runSession({
      ...input, model, finish, isDone: () => finished,
      ...(role === 'acceptance' && { checkpoint: {
        schema: 1, identity: 'fixture', role, revision: 1, candidate: 1, confirmed: {},
      } }),
      tools: [...names.map(name => ({ ...lookup, name })), {
        ...lookup, name: finish, async execute() { finished = true },
      }],
    })
    assert.equal(finished, true)
    assert.equal(bodies.length, 2)
    for (const body of bodies) {
      assert.equal(body.tools.find(tool => tool.name === 'codemode')?.type, 'function')
      assert.ok(body.tools.some(tool => tool.type === 'web_search'))
      assert.equal(body.reasoning?.effort, 'high')
    }
    const result = bodies[1].input.find(item => item.type === 'function_call_output')
    assert.match(result?.output ?? '', /"observed":\s*17/)
    assert.ok(bodies[1].input.some(item => item.type === 'web_search_call'))
    assert.equal(observed[0]?.status, 'completed')
  })
}

test('unchanged business refusals stop Pi turns even with distinct call IDs and changed arguments', realPi, async t => {
  const { input, bodies, lookup } = await harness(t, false, i => i > 3 ? chat(i) : chat(i + 1).replace('"finish"', '"' + name + '"'))
  let count = 0
  lookup.execute = async () => { count++; return refused({ error: 'provide the missing field' }, 'lookup', ['input']) }
  await assert.rejects(runSession(input), PlannerStalled)
  assert.equal(count, 2)
  assert.equal(bodies.length, 2)
})

test('real Pi refuses a Responses tool call without a terminal response event', realPi, async (t) => {
  const { input, executed, bodies } = await harness(t, true, () => response(1, ''))
  await assert.rejects(runSession(input), /完整的模型回复/)
  assert.deepEqual(executed, [])
  assert.equal(bodies.length, 1)
})
test('a provider rejection cannot trigger a protocol fallback or tool execution', realPi, async (t) => {
  const { input, executed, bodies } = await harness(t, true, () => response(1, 'failed'))
  await assert.rejects(runSession(input), /完整的模型回复/)
  assert.deepEqual(executed, [])
  assert.equal(bodies.length, 1)
})
test(
  'a configured relay gets the native tool beside Pi functions without a prior test',
  realPi,
  async (t) => {
    const { input, bodies, targets, observed } = await harness(t, true, response)
    input.model.baseUrl = 'https://relay.example.org/provider/v1/responses'
    input.model.model = 'gpt-6.2-sol'
    await runSession(input)
    assert.deepEqual(targets, [input.model.baseUrl, input.model.baseUrl])
    for (const body of bodies) {
      assert.deepEqual(
        body.tools.map((t) => t.type).sort(),
        ['function', 'function', 'web_search'],
      )
      assert.ok(body.include?.includes('web_search_call.action.sources'))
      for (const tool of body.tools) if (tool.type === 'function') assert.equal(tool.strict, false)
    }
    assert.equal(observed[0]?.status, 'completed')
    assert.equal(observed[0]?.sourceCount, 1)
  },
)

test('a disabled research policy and unknown models never receive hosted tools', realPi, async (t) => {
  const { input, bodies, observed, executed } = await harness(t, false, () => chat(1))
  process.env.HG_CUSTOMIZATION_RESEARCH = 'off'
  await runSession(input)
  delete process.env.HG_CUSTOMIZATION_RESEARCH
  executed.length = 0
  input.model.baseUrl = 'https://relay.example.org/v1'
  input.model.model = 'unknown'
  await runSession(input)
  executed.length = 0
  input.model.model = 'deepseek-flash'
  input.model.baseUrl = 'https://api.deepseek.com/v1'
  delete process.env.HG_CUSTOMIZATION_SEARCH_PROVIDER
  await runSession(input)
  assert.equal(bodies.length, 3)
  for (const body of bodies)
    assert.deepEqual(
      body.tools.map((t) => t.type),
      ['function', 'function'],
    )
  assert.deepEqual(observed, [])
})
test('protocol mismatch and unknown protocols fail before connecting', realPi, async (t) => {
  const { input, targets } = await harness(t, true, () => response(1))
  assert.throws(() => modelEndpoint('https://api.openai.com/v1/chat/completions', 'openai-responses'), /协议/)
  process.env.HG_CUSTOMIZATION_PI_WIRE_API = 'unknown'
  await assert.rejects(runSession(input), /HG_CUSTOMIZATION_PI_WIRE_API/)
  assert.deepEqual(targets, [])
})

test(
  'a search-only Responses turn remains in the same session until a local tool finishes',
  realPi,
  async (t) => {
    const { input, executed, bodies, observed } = await harness(t, true, (i) =>
      i === 0 ? response(0, 'completed', false) : response(i),
    )
    await runSession(input)
    assert.deepEqual(executed, ['finish'])
    assert.equal(bodies.length, 2)
    assert.equal(observed.length, 1)
    assert.deepEqual(
      bodies[1].input.slice(2).map((item) => item.role ?? item.type),
      ['web_search_call', 'user'],
    )
  },
)

test('a truncated Responses reply cannot commit even complete-looking arguments', realPi, async (t) => {
  const { input, executed, bodies } = await harness(t, true, () => response(1, 'incomplete'))
  const failures: string[] = []
  await assert.rejects(runSession({
    ...input, onWorkspaceActivity(_role, _text, trace) { failures.push(trace.tool + '/' + trace.toolFailure) },
  }), /长度上限/)
  assert.deepEqual(failures, ['finish/truncated'])
  assert.deepEqual(executed, [])
  assert.equal(bodies.length, 1)
})

for (const responses of [true, false]) {
  test('multi-turn ' + (responses ? 'Responses' : 'Chat') + ' sessions need explicit search permission', realPi, async (t) => {
    const { input, bodies, observed } = await harness(t, responses, () => responses ? response(1) : chat(1))
    const { hostedSearch: _permission, ...privateSession } = input
    await runSession(privateSession)
    assert.equal(bodies.length, 1)
    assert.deepEqual(bodies[0].tools.map(tool => tool.type), ['function', 'function'])
    assert.doesNotMatch(JSON.stringify(bodies[0]), /web_search|enable_search|search_options|include_tool_usage/)
    assert.deepEqual(observed, [])
  })
}

for (const responses of [true, false]) {
  test('Pi compacts a long ' + (responses ? 'Responses' : 'Chat') + ' session without a summary model request', realPi, async t => {
    const script = responses ? response : chat
    const { input, bodies, executed, observed, lookup } = await harness(t, responses, index => {
      const data = script(index)
      if (index !== 1) return data
      return data.replaceAll('finish"', name + '"').replaceAll(/"(input_tokens|prompt_tokens)":12/g, '"$1":7800')
        .replaceAll('"total_tokens":20', '"total_tokens":7808')
    })
    lookup.execute = async ({ item }) => {
      executed.push(name)
      return { item, body: 'abc'.repeat(2700) }
    }
    const metrics: Partial<import('../contract.ts').PlannerMetrics>[] = []
    await runSession({
      ...input, model: { ...input.model, contextWindow: 8192, maxTokens: 2048 },
      onMetrics(update) { metrics.push(update) },
    })
    assert.equal(bodies.length, 3)
    assert.deepEqual(executed, [name, name, 'finish'])
    assert.equal(observed.length, 1)
    assert.ok(metrics.some(m => m.compactions === 1), JSON.stringify(metrics))
    assert.equal(metrics.some(m => m.compactionFailures), false)
    const context = JSON.stringify(responses ? bodies[2].input : bodies[2].messages)
    assert.match(context, /returnedToolCalls/)
    assert.match(context, /检查并提交/)
    assert.doesNotMatch(context, /private-source-title|private-query|server_tool_calls/)
  })
}
