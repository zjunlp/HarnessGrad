import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { json } from 'node:stream/consumers'
import { setTimeout } from 'node:timers/promises'
import { test, type TestContext } from 'node:test'
import { runSession, type AgentTool, type DecisionUsage } from '../src/planner.ts'
import { discoveryTools } from '../src/discovery-tools.ts'
import { analysisTool } from '../src/analysis-tool.ts'
import { probeScriptTool } from '../src/dependency-probe.ts'
import { Records } from '../src/records.ts'
import { plannerSession } from '../src/planner-checkpoint.ts'
import { refused } from '../src/tool-operations.ts'
import { RunCatalog } from '../src/run-catalog.ts'
import { currentActivity } from '../src/activity.ts'
import type { ActivityTrace, Run } from '../contract.ts'
import { fixtureOrigin } from './discovery-fixture.ts'

const realPi = {
  skip: process.env.HG_CUSTOMIZATION_PI_BIN ? false : 'Set HG_CUSTOMIZATION_PI_BIN to the local Pi SDK executable',
}
type Payload = {
  messages: { role: string; content: string; reasoning_content?: string; tool_call_id?: string }[]
  model: string
  thinking: { type: string }
  reasoning_effort?: string
  tools: { function: { name: string } }[]
}

async function simulation(
  t: TestContext,
  turns: string[][],
  argumentsFor?: (name: string, payload: Payload) => object,
  promptTokens?: number[],
) {
  const requests: Payload[] = []
  const events: number[] = []
  const usage: DecisionUsage[] = []
  const token = 'local-fake-secret'
  const server = createServer(async (req, res) => {
    const payload = (await json(req)) as Payload
    const index = requests.length
    requests.push(payload)
    if (req.headers.authorization !== 'Bearer ' + token || !turns[index]) return res.writeHead(403).end()
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    function send(delta: object, finish_reason: string | null = null) {
      res.write(
        'data: ' +
          JSON.stringify({
            id: 'session-' + index,
            object: 'chat.completion.chunk',
            model: payload.model,
            created: 1,
            choices: [{ index: 0, delta, finish_reason }],
          }) +
          '\n\n',
      )
    }
    send({ role: 'assistant', reasoning_content: 'synthetic-private-' + index })
    if (turns[index].length) {
      send({
        tool_calls: turns[index].map((name, i) => ({
          index: i,
          type: 'function',
          id: `call_${index}_${i}`,
          function: { name, arguments: JSON.stringify(argumentsFor?.(name, payload) ?? { item: i + 1 }) },
        })),
      })
      send({}, 'tool_calls')
    } else {
      send({ content: '还有一步。' })
      send({}, 'stop')
    }
    const counters = { prompt_tokens: promptTokens?.[index] ?? 16 + index, completion_tokens: 7 }
    res.end('data: ' + JSON.stringify({ choices: [], usage: counters }) + '\n\ndata: [DONE]\n\n')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.close()
    server.closeAllConnections()
  })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  let done = false
  const tool = (name: string, execute: AgentTool['execute']): AgentTool => ({
    name,
    description: name,
    parameters: {
      type: 'object',
      properties: { item: { type: 'integer' } },
      required: ['item'],
      additionalProperties: false,
    },
    execute,
  })
  const inspect = tool('inspect_item', async ({ item }) => {
    events.push(Number(item))
    await setTimeout(10)
    events.push(-Number(item))
    return { item, found: [{ status: '已读取' }] }
  })
  const finish = tool('finish', async () => {
    done = true
    events.push(10)
    return { ok: true }
  })
  const input = {
    signal: AbortSignal.timeout(20000),
    instructions: '先处理记录，再收尾。',
    context: { goal: '核对两项记录' },
    model: {
      apiKey: token,
      model: 'deepseek-v4.1-flash-1017',
      thinkingLevel: 'low' as const,
      baseUrl: `http://127.0.0.1:${address.port}/v1`,
    },
    finish: 'finish',
    isDone: () => done,
    onUsage: (u: DecisionUsage) => usage.push(u),
    tools: [
      inspect, finish,
      tool('other', async () => {
        done = true
        events.push(20)
        return null
      }),
    ],
  }
  return { input, requests, events, usage, inspect, finish }
}

test(
  'one real Pi session replays DeepSeek reasoning and serial tools to the same model',
  realPi,
  async (t) => {
    const { input, requests, events, usage } = await simulation(t, [
      ['inspect_item', 'inspect_item'],
      ['finish'],
    ])
    await runSession(input)
    assert.deepEqual(events, [1, -1, 2, -2, 10])
    assert.equal(requests.length, 2)
    assert.deepEqual(usage, [
      { input: 16, output: 7 },
      { input: 17, output: 7 },
    ])
    assert.deepEqual(
      requests[0].tools.map((t) => t.function.name).sort(),
      ['finish', 'inspect_item', 'other'],
    )
    for (const body of requests) {
      assert.equal(body.thinking.type, 'enabled')
      assert.equal(body.reasoning_effort, 'low')
      assert.equal(body.messages[0].content, input.instructions)
      assert.doesNotMatch(JSON.stringify(body), /<cwd>|hg-session-|local-fake-secret/)
    }
    const second = requests[1].messages
    assert.deepEqual(
      second.map((m) => m.role),
      ['system', 'user', 'assistant', 'tool', 'tool'],
    )
    assert.equal(second[2].reasoning_content, 'synthetic-private-0')
    assert.equal(second[3].tool_call_id, 'call_0_0')
    assert.deepEqual(JSON.parse(second[3].content), { item: 1, found: [{ status: '已读取' }] })
    assert.equal(second[4].tool_call_id, 'call_0_1')
    assert.doesNotMatch(JSON.stringify(usage), /synthetic-private/)
  },
)

test('a plain message gets one reminder and any host tool can finish', realPi, async (t) => {
  const { input, requests, events } = await simulation(t, [[], ['other', 'finish']])
  await runSession(input)
  assert.deepEqual(events, [20])
  assert.equal(requests.length, 2)
  assert.match(JSON.stringify(requests[1].messages.at(-1)), /finish/)
  await runSession(input)
  assert.equal(requests.length, 2)
})

test('two consecutive plain messages fail without a third request', realPi, async (t) => {
  const { input, requests } = await simulation(t, [[], []])
  await assert.rejects(runSession(input), /连续两次/)
  assert.equal(requests.length, 2)
})

test('a fatal host exception is propagated by identity and never sent to Pi', realPi, async (t) => {
  const { input, requests, events, inspect } = await simulation(t, [['inspect_item', 'finish']])
  const failure = new Error('private host stack')
  inspect.execute = async () => {
    throw failure
  }
  await assert.rejects(runSession(input), (error) => error === failure)
  assert.deepEqual(events, [])
  assert.equal(requests.length, 1)
})

test('cancellation can stop a session waiting for a pending host tool', realPi, async (t) => {
  const { input, requests, events, inspect } = await simulation(t, [['inspect_item', 'finish']])
  const controller = new AbortController()
  const waiting = Promise.withResolvers<void>()
  input.signal = AbortSignal.any([controller.signal, input.signal])
  inspect.execute = async () => {
    controller.abort()
    await waiting.promise
  }
  await assert.rejects(runSession(input), { name: 'AbortError' })
  waiting.resolve()
  assert.deepEqual(events, [])
  assert.equal(requests.length, 1)
})

test('a withheld tool result gives Pi a safe receipt and leaves unrelated work available', realPi, async (t) => {
  const { input, requests, inspect, events } = await simulation(t, [['inspect_item'], ['finish']])
  inspect.execute = async () => ({ debug: { apiKey: input.model.apiKey } })
  const notices: unknown[] = []
  await runSession({ ...input, onToolRejection: text => notices.push(text),
    onWorkspaceActivity: (_role, text, trace) => notices.push({ text, trace }) })
  assert.deepEqual(events, [10])
  assert.equal(requests.length, 2)
  const receipt = JSON.parse(requests[1].messages.at(-1)!.content)
  assert.partialDeepStrictEqual(receipt, { withheld: true, saved: false, failedStep: 'inspect_item' })
  assert.match(receipt.error, /疑似凭据/)
  assert.doesNotMatch(JSON.stringify([notices, requests]), /local-fake-secret|debug|apiKey/)
})

test('Pi corrects invalid structure before execution and receives ordinary code unchanged', realPi, async t => {
  const code = 'line="3.14159"\ntoken = line.strip()\nprint(token)'
  const { input, inspect, requests } = await simulation(t, [['inspect_item'], ['inspect_item'], ['finish']],
    name => name === 'finish' ? { item: 1 } : { code: requests.length === 1 ? 'invalid\0argument' : code })
  inspect.parameters = { type: 'object', properties: { code: { type: 'string' } }, required: ['code'] }
  const calls: unknown[] = []
  inspect.execute = async args => { calls.push(args); return args }
  const problems: string[] = []
  await runSession({ ...input, onToolRejection: text => problems.push(text) })
  assert.deepEqual(calls, [{ code }])
  assert.equal(problems.length, 1)
  assert.match(problems[0], /未执行.*空字符/)
  assert.equal(requests[1].messages.at(-1)?.content, problems[0])
  assert.deepEqual(JSON.parse(requests[2].messages.at(-1)!.content), { code })
})

test('neither accepted nor schema-rejected calls containing credentials can reach another Pi turn', realPi, async t => {
  for (const valid of [true, false]) {
    const { input, inspect, requests, events } = await simulation(t, [['inspect_item'], ['finish']],
      name => name === 'finish' ? { item: 1 } : { code: 'token="local-fake-secret"' })
    if (valid) inspect.parameters = { type: 'object', properties: { code: { type: 'string' } } }
    const problems: string[] = []
    await assert.rejects(runSession({ ...input, onToolRejection: text => problems.push(text) }))
    if (valid) assert.match(problems[0], /受保护凭据/)
    assert.doesNotMatch(JSON.stringify(problems), /local-fake-secret/)
    assert.deepEqual(events, [])
    assert.equal(requests.length, 1)
  }
})

test('Pi can execute and review ordinary Python assignments in the real analysis sandbox', {
  skip: !process.env.HG_CUSTOMIZATION_PI_BIN || !(process.env.HG_BWRAP_BIN || process.env.HG_CODEX_BIN),
}, async t => {
  const code = [
    'line = " 3.14159 "',
    'token = line.strip()',
    'secret = float(token)',
    'password = {"value": secret}',
    'print(password["value"])',
  ].join('\n')
  const { input, finish, requests } = await simulation(t, [['analyze_python'], ['finish']],
    name => name === 'finish' ? { item: 1 } : { code })
  await runSession({ ...input, tools: [analysisTool({ signal: t.signal, onActivity() {} }), finish] })
  assert.equal(requests.length, 2)
  assert.equal(JSON.parse(requests[1].messages.at(-1)!.content).stdout, '3.14159\n')
})

test('invalid tools get a safe hint and returned business errors remain structured', realPi, async (t) => {
  const { input, requests, usage, inspect } = await simulation(t, [['read'], ['inspect_item'], ['finish']])
  const error = { error: '请先提交约定的输入格式。' }
  inspect.execute = async () => {
    assert.equal(usage.length, 2)
    return error
  }
  await runSession(input)
  assert.equal(requests.length, 3)
  assert.match(requests[1].messages.at(-1)!.content, /工具名或调用参数无效/)
  assert.deepEqual(JSON.parse(requests[2].messages.at(-1)!.content), error)
  assert.equal(usage.length, 3)
})

test('Pi receipts distinguish validation, search, script execution and deferred reviewer reads without transcript data', realPi, async t => {
  const actions = [
    ['opaque_private_name', { value: 'opaque_private_argument' }],
    ['read_session_history', {}],
    ['tool_search', {}],
    ['tool_search', { query: 'opaque_private_query', limit: 0 }],
    ['tool_search', { query: 'read_session_history', limit: 1 }],
    ['read_session_history', {}],
    ['inspect_records', { item: 'opaque_private_argument' }],
    ['tool_search', { query: 'inspect_experiment', limit: 1 }],
    ['inspect_experiment', {}],
    ['codemode', { code: 'return (await tools.read_session_history({})).items.length' }],
    ['codemode', { code: 'throw new Error("opaque_private_script")' }],
    ['submit_assessment', { item: 1 }],
  ] as const
  const { input, requests, events, inspect: item, finish } = await simulation(t, actions.map(([name]) => [name]),
    () => actions[requests.length - 1][1])
  const receipts: { text: string; trace: ActivityTrace }[] = []
  await runSession({
    ...input,
    tools: [{ ...item, name: 'inspect_records' }, { ...finish, name: 'submit_assessment' }],
    finish: 'submit_assessment',
    onToolRejection(text) { receipts.push({ text, trace: currentActivity()! }) },
    onWorkspaceActivity(role, text, trace) {
      assert.equal(role, 'reviewer')
      receipts.push({ text, trace })
    },
  })
  assert.deepEqual(events, [10])
  assert.equal(requests.length, actions.length)
  const terminal = receipts.map(r => r.trace).filter(trace => trace.state !== 'started')
  assert.deepEqual(terminal.map(r => [r.tool, r.state, r.toolFailure]), [
    [undefined, 'rejected', 'unknown_tool'],
    ['read_session_history', 'rejected', 'inactive_tool'],
    ['tool_search', 'rejected', 'invalid_arguments'],
    ['tool_search', 'failed', 'execution'],
    ['tool_search', 'completed', undefined],
    ['read_session_history', 'completed', undefined],
    ['inspect_records', 'rejected', 'invalid_arguments'],
    ['tool_search', 'completed', undefined],
    ['inspect_experiment', 'completed', undefined],
    ['read_session_history', 'completed', undefined],
    ['codemode', 'completed', undefined],
    ['codemode', 'failed', 'execution'],
  ])
  assert.deepEqual(terminal[4].loadedTools, ['read_session_history'])
  assert.ok(terminal.every(r => r.work === 'acceptance' && r.operationId))
  assert.equal(new Set(terminal.map(r => r.operationId)).size, terminal.length)
  assert.ok(terminal.every(r => r.state === 'rejected' ? r.durationMs === undefined : r.durationMs! >= 0))
  assert.doesNotMatch(JSON.stringify(receipts), /opaque_private|local-fake-secret|synthetic-private|call_\d|await tools|throw new/)
  assert.match(requests.at(-1)!.messages.at(-1)!.content, /codemode 执行失败/)
  assert.doesNotMatch(requests.at(-1)!.messages.at(-1)!.content, /opaque_private/)
})

test('Pi must observe pending tool results before choosing a version', realPi, async (t) => {
  const { input, events, requests } = await simulation(t, [['inspect_item', 'finish'], ['finish']])
  const blocked: ActivityTrace[] = []
  await runSession({ ...input, onWorkspaceActivity: (_role, _text, trace) => blocked.push(trace) })
  assert.deepEqual(blocked.map(r => [r.tool, r.state, r.toolFailure]), [['finish', 'rejected', 'blocked']])
  assert.deepEqual(events, [1, -1, 10])
  assert.equal(requests.length, 2)
  assert.match(requests[1].messages.at(-1)!.content, /读取本轮工具结果/)
})

test('real Pi returns search and inspection identities to import a run-only component', realPi, async (t) => {
  const records = new Records(':memory:')
  const env = process.env
  process.env = { ...env, HG_CUSTOMIZATION_RESEARCH: 'on' }
  t.after(() => {
    records.close()
    process.env = env
  })
  const run = { id: 'unique', stage: 'planning', goal: 'Look up fields', goalAllowOutboundSearch: true } as Run
  records.put(run)
  const remote = fixtureOrigin()
  const catalog = new RunCatalog([], run.id, 'pi')
  const { input, requests } = await simulation(
    t,
    [['search_plugins'], ['inspect_plugin'], ['import_plugin'], ['finish']],
    (name, request) => {
      if (name === 'search_plugins') return { query: 'csv', providers: ['skills-sh'] }
      const previous = JSON.parse(request.messages.at(-1)!.content)
      if (name === 'inspect_plugin') return { id: previous.candidates?.[0]?.id }
      if (name === 'import_plugin') return { inspectionId: previous.inspectionId }
      return { item: 1 }
    },
  )
  input.tools.push(
    ...discoveryTools({
      run,
      records,
      catalog,
      apiKey: input.model.apiKey,
      transport: () => remote.io,
      signal: input.signal,
    }),
  )
  await runSession(input)
  assert.equal(requests.length, 4)
  assert.equal(run.discoveries?.length, 1)
  const response = JSON.parse(requests[3].messages.at(-1)!.content)
  assert.equal(response.components[0].catalogId, run.discoveries![0].catalogId)
  assert.equal(catalog.read(response.components[0].catalogId).name, 'sample-table')
  assert.equal(records.loadedComponents(run)[0].origin?.version, remote.rev)
})

test('Pi reports paths from the declared schema and can correct them in the next message', realPi, async (t) => {
  const { input, requests, events, inspect } = await simulation(t, [['inspect_item'], ['inspect_item'], ['finish']],
    (name) => name === 'finish' ? { item: 1 } : requests.length === 1
      ? { plan: { private_field: 'sensitive-data' } }
      : { plan: { items: ['a'] } })
  inspect.parameters = {
    type: 'object', required: ['plan'], properties: { plan: {
      type: 'object', required: ['items'], additionalProperties: false,
      properties: { items: { type: 'array', items: { type: 'string' } } },
    } },
  }
  inspect.execute = async () => events.push(20)
  const problems: string[] = []
  await runSession({ ...input, onToolRejection: (text) => problems.push(text) })
  assert.equal(problems.length, 1)
  assert.match(problems[0], /plan.items 缺少必填字段/)
  assert.doesNotMatch(problems[0], /private_field|sensitive-data/)
  assert.equal(requests[1].messages.at(-1)?.content, problems[0])
  assert.deepEqual(events, [20, 10])
})

test('an unchanged invalid batch cannot spin silently without dispatching any tool', realPi, async (t) => {
  const { input, requests, events } = await simulation(t, [['inspect_item'], ['inspect_item']], () => ({}))
  await assert.rejects(runSession(input), /重复提交相同/)
  assert.equal(requests.length, 2)
  assert.deepEqual(events, [])
})

test('Pi correlates out-of-order reads and steering while preserving the order of writes', realPi, async t => {
  const { input, requests, events, inspect: item, finish } = await simulation(t, [
    ['inspect_trial_execution', 'inspect_trial_execution'],
    ['prepare_trial', 'prepare_trial'],
    ['finish'],
  ])
  const { promise, resolve } = Promise.withResolvers<void>()
  const delivered: string[] = []
  let push: ((notice: import('../src/planner-checkpoint.ts').PlannerNotice) => void) | undefined
  let detached = false
  const read = { ...item, name: 'inspect_trial_execution', async execute({ item }: Record<string, unknown>) {
    if (item === 1) await promise
    else {
      push?.({ id: 'notice', mode: 'steer', text: '追加说明：只查看公开案例。' })
      resolve()
    }
    events.push(100 + Number(item))
    return { item }
  } }
  await runSession({
    ...input,
    subscribeNotices(send) {
      push = send
      return () => { detached = true }
    },
    onNoticeDelivered(id) { delivered.push(id) },
    tools: [read, { ...item, name: 'prepare_trial' }, { ...item, name: 'propose_candidate' }, finish],
  })
  assert.deepEqual(events, [102, 101, 1, -1, 2, -2, 10])
  assert.deepEqual(delivered, ['notice'])
  assert.equal(detached, true)
  assert.equal(requests.length, 3)
  assert.match(JSON.stringify(requests[1].messages), /只查看公开案例/)
  const replies = requests[1].messages.filter(m => m.role === 'tool')
  assert.deepEqual(replies.map(r => [r.tool_call_id, JSON.parse(r.content).item]), [['call_0_0', 1], ['call_0_1', 2]])
})

test('Pi restores the approved checkpoint and acknowledges no queued follow-up after submission', realPi, async t => {
  const { input, requests, finish } = await simulation(t, [['inspect_item'], ['finish']])
  const delivered: string[] = []
  let sendLater: (() => void) | undefined
  const submit = finish.execute
  finish.execute = (args) => {
    sendLater?.()
    return submit(args)
  }
  await runSession({
    ...input,
    checkpoint: {
      schema: 1, identity: 'approved-checkpoint', role: 'author', revision: 2,
      candidate: 1, confirmed: { inspect_item: 1 },
    },
    subscribeNotices(send) {
      sendLater = () => send({ id: 'late', mode: 'followUp', text: '后台下载完成' })
      return () => {}
    },
    onNoticeDelivered(id) { delivered.push(id) },
  })
  assert.deepEqual(delivered, [])
  assert.equal(requests.length, 2)
  assert.match(JSON.stringify(requests[0]), /approved-checkpoint/)
  assert.match(JSON.stringify(requests[0]), /核对两项记录/)
})

test('after Pi compaction an author can inspect a previous result without repeating a trial', realPi, async t => {
  const calls = ['prepare_trial', 'inspect_trial_execution', 'read_session_history', 'finish']
  const { input, requests, inspect: item, finish } = await simulation(t, calls.map(name => [name]),
    name => name === 'read_session_history' ? { sequence: 1 } : { item: 1 }, [25, 7800, 85, 100])
  let trials = 0
  let compactions = 0
  await runSession({
    ...input, model: { ...input.model, contextWindow: 8192, maxTokens: 2048 },
    onMetrics(delta) { compactions += delta.compactions ?? 0 },
    tools: [
      { ...item, name: 'prepare_trial', async execute() {
        trials++
        return { candidate: 3, verdict: { status: 'pass' }, record: 'measured-first-' + 'p'.repeat(7600) }
      } },
      { ...item, name: 'inspect_trial_execution', async execute() { return { record: 'z'.repeat(7600) } } },
      { ...item, name: 'propose_candidate' }, finish,
    ],
  })
  assert.equal(trials, 1)
  assert.ok(compactions > 0)
  assert.equal(requests.length, calls.length)
  const third = requests[2]
  assert.ok(third.tools.some(t => t.function.name === 'read_session_history'))
  assert.match(JSON.stringify(third.messages), /\\"candidate\\":3,\\"verdict\\":\\"pass\\"/)
  assert.doesNotMatch(JSON.stringify(third.messages), /measured-first-/)
  assert.match(requests[3].messages.at(-1)!.content, /measured-first-/)
})

test('Pi rediscovers the same large result after compaction and a service restart without another trial', realPi, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'hg-pi-reopen-'))
  const path = join(dir, 'run.sqlite')
  let records = new Records(path)
  t.after(async () => {
    records.close()
    await rm(dir, { recursive: true, force: true })
  })
  const run: Run = {
    id: 'demo', projectId: 'project', mode: 'offline', title: 'demo', goal: 'demo',
    stage: 'planning', phase: 'agent', createdAt: 1, updatedAt: 1, activities: [], resumable: true,
    planner: 'offline', actor: 'offline', harnessVersion: '1',
  }
  records.put(run)
  const calls = ['prepare_trial', 'list_plugins', 'read_session_history', 'read_tool_result',
    'list_plugins', 'read_session_history', 'read_tool_result', 'finish']
  const job = { id: crypto.randomUUID(), stepId: crypto.randomUUID(), status: 'running', summary: 'omit-job-details' }
  const recovered: string[] = []
  const { input, requests, inspect: item, finish } = await simulation(t, calls.map(name => [name]), (name, payload) => {
    if (name === 'read_session_history') return { tool: 'prepare_trial', find: 'fixture-tail' }
    if (name === 'read_tool_result') {
      const ref = JSON.parse(payload.messages.at(-1)!.content).items[0].resultRef
      recovered.push(ref)
      return { resultRef: ref, find: 'fixture-tail' }
    }
    return { item: 1 }
  }, [25, 7800, 85])
  let trials = 0
  let inspected = false
  let compactions = 0
  const session = {
    ...input, model: { ...input.model, contextWindow: 4096, maxTokens: 2048 },
    onMetrics(delta: { compactions?: number }) { compactions += delta.compactions ?? 0 },
    tools: [
      { ...item, name: 'prepare_trial', async execute() {
        trials++
        return { job, output: 'skip-prefix-'.repeat(2000) + 'fixture-tail' }
      } },
      { ...item, name: 'list_plugins', async execute() {
        if (inspected) throw new Error('synthetic interruption')
        inspected = true
        return { record: 'z'.repeat(7600) }
      } },
      { ...item, name: 'inspect_trial_job' }, { ...item, name: 'propose_candidate' }, finish,
    ],
  }
  await assert.rejects(plannerSession(run, records, 'author', runSession)(session), /synthetic interruption/)
  assert.ok(compactions > 0)
  assert.ok(JSON.stringify(requests[2].messages).includes(job.id))
  assert.match(JSON.stringify(requests[2].messages), /running/)
  assert.doesNotMatch(JSON.stringify(requests[2].messages), /omit-job-details|skip-prefix-/)
  records.close()
  records = new Records(path)
  const resumed = records.get(run.id)!
  assert.equal(resumed.stage, 'paused')
  resumed.stage = 'planning'
  await plannerSession(resumed, records, 'author', runSession)(session)
  assert.equal(trials, 1)
  assert.equal(requests.length, calls.length)
  assert.ok(requests[5].tools.some(t => t.function.name === 'read_session_history'))
  assert.doesNotMatch(JSON.stringify(requests[5]), /synthetic-private-|fixture-tail|skip-prefix-/)
  assert.equal(recovered.length, 2)
  assert.equal(recovered[0], recovered[1])
  for (const i of [4, 7]) assert.match(requests[i].messages.at(-1)!.content, /fixture-tail/)
})

test('a real Pi review can repair one invalid source in the same private session', realPi, async t => {
  const { reviewTask } = await import('../src/task-review.ts')
  const submit = 'submit_task_review'
  const origin = { requirement: 1, method: 'original', records: [{ source: 'prompt', lines: [1] }] }
  const { input, requests, usage } = await simulation(t, [[submit], [submit]], () =>
    requests.length === 1 ? {
      issues: [], origins: [{ ...origin, records: [{ source: 'prompt', lines: [999] }] }],
    } : {
      baseRevision: 1, replaceAt: { origins: 0 }, origins: [origin],
    })
  const reviewed = await reviewTask({
    model: input.model, signal: input.signal, onUsage: input.onUsage, requirements: ['code'],
    goal: 'report order number', userProvided: true, kind: 'validation',
    check: { label: 'test', purpose: 'report', prompt: 'order 8', expected: '8', match: 'exact' },
  })
  assert.equal(reviewed.status, 'accept')
  assert.deepEqual(reviewed.independentCoverage, ['code'])
  assert.equal(requests.length, 2)
  assert.equal(usage.length, 2)
  assert.deepEqual(requests[0].tools.map(t => t.function.name), [submit])
  assert.equal(requests[1].messages.at(-1)?.role, 'tool')
  assert.partialDeepStrictEqual(JSON.parse(requests[1].messages.at(-1)!.content), {
    revision: 1, path: 'origins.0.records.0.lines', code: 'lines',
  })
})

test('repeated Pi schema rejections stop the private review without replaying a malformed call on resume', realPi, async t => {
  const { reviewTask } = await import('../src/task-review.ts')
  const { SubmissionIssue } = await import('../src/planner.ts')
  const submit = 'submit_task_review'
  const { input, requests } = await simulation(t, [[submit], [submit]], () => ({ unexpected: 'discard-me' }))
  let saved: import('../src/task-draft.ts').ReviewAttempt | undefined
  const review = () => reviewTask({
    model: input.model, signal: input.signal, goal: 'report code', userProvided: true, kind: 'validation',
    check: { label: 'test', purpose: 'report', prompt: 'code 8', expected: '8', match: 'exact' },
    repair: { saved, save(state) { saved = state } },
  })
  await assert.rejects(review(), SubmissionIssue)
  assert.equal(saved?.stopped, true)
  assert.doesNotMatch(JSON.stringify(saved), /discard-me/)
  await assert.rejects(review(), SubmissionIssue)
  assert.equal(requests.length, 2)
})

test('a workspace file can be submitted to a single role tool without a batch', realPi, async t => {
  const actions = [
    ['work_write', { path: 'parameters', content: '{"item":17}' }],
    ['work_write', { path: 'body', content: 'long input' }],
    ['work_submit', { tool: 'prepare_trial', args: { $json: 'parameters' } }],
    ['work_submit', { tool: 'propose_candidate', args: { body: { $text: 'body' } } }],
    ['work_submit', { tool: 'prepare_trial', args: { item: { $text: 'body' } } }],
    ['work_submit', { tool: 'prepare_trial', args: { $json: 'absent' } }],
    ['finish', { item: 1 }],
  ] as const
  const { input, requests, events, inspect, finish } = await simulation(t, actions.map(([name]) => [name]),
    () => actions[requests.length - 1][1])
  const proposals: unknown[] = []
  await runSession({ ...input, tools: [
    { ...inspect, name: 'prepare_trial' },
    { ...inspect, name: 'propose_candidate', parameters: { type: 'object', required: ['body'],
      properties: { body: { type: 'string' } } },
      async execute(data) { proposals.push(data); return { candidate: 1 } } },
    finish,
  ] })
  const initial = requests[0].tools.map(tool => tool.function.name)
  assert.ok(initial.includes('work_submit'))
  assert.ok(!initial.includes('run_experiment') && !initial.includes('inspect_experiment'))
  assert.deepEqual(events, [17, -17, 10])
  assert.deepEqual(proposals, [{ body: 'long input' }])
  for (const index of [5, 6]) assert.equal(JSON.parse(requests[index].messages.at(-1)!.content).dispatched, false)
})

test('a real Pi session keeps edits local and routes a checked manifest through normal tool permissions', realPi, async t => {
  const actions = [
    ['tool_search', { query: 'run_experiment', limit: 1 }],
    ['work_write', { path: 'case.json', content: '{"item":41}' }],
    ['work_edit', { path: '/work/case.json', edits: [{ oldText: '41', newText: '42' }] }],
    ['work_read', { path: 'case.json' }],
    ['work_read', { path: '../outside' }],
    ['run_experiment', { steps: [
      { tool: 'prepare_trial', args: { item: 1 } }, { tool: 'prepare_trial', args: { extraneous: true } },
    ] }],
    ['run_experiment', { steps: [
      { tool: 'prepare_trial', args: { $json: 'case.json' }, saveAs: 'reply.json' },
      { tool: 'prepare_trial', args: { item: 3 } },
    ] }],
    ['work_read', { path: 'reply.json' }],
    ['tool_search', { query: 'read_session_history', limit: 1 }],
    ['read_session_history', { tool: 'prepare_trial' }],
    ['finish', { item: 1 }],
  ] as const
  const { input, requests, events, inspect: item, finish } = await simulation(t, actions.map(([name]) => [name]),
    () => actions[requests.length - 1][1])
  const markers: string[] = []
  await runSession({
    ...input,
    tools: [{ ...item, name: 'prepare_trial' }, { ...item, name: 'propose_candidate' }, finish],
    onWorkspaceActivity(role, text, trace) {
      assert.equal(role, 'planner')
      assert.doesNotMatch(text, /case.json|reply.json/)
      markers.push(trace.tool + '/' + trace.state)
    },
  })
  assert.deepEqual(events, [42, -42, 3, -3, 10])
  const response = (index: number) => JSON.parse(requests[index + 2].messages.at(-1)!.content)
  assert.equal(response(2).output, '{"item":42}')
  assert.ok(response(3).error)
  assert.equal(response(4).step, 2)
  assert.equal(response(5).results[1].value.item, 3)
  assert.equal(JSON.parse(response(6).output).item, 42)
  assert.deepEqual(response(8).items.map((i: { tool: string }) => i.tool), ['prepare_trial', 'prepare_trial'])
  assert.ok(markers.includes('run_experiment/rejected'))
  assert.ok(markers.includes('work_edit/completed'))
  assert.ok(markers.includes('run_experiment/completed'))
  assert.doesNotMatch(JSON.stringify(requests), /hg-session-|local-fake-secret/)
})

test('author Plan retains script observations across paging and saveAs and stops on timeout', {
  skip: !process.env.HG_CUSTOMIZATION_PI_BIN || !(process.env.HG_BWRAP_BIN || process.env.HG_CODEX_BIN),
}, async t => {
  const path = 'scripts/main.py'
  const probe = probeScriptTool({ signal: t.signal, skills: () => [{
    name: 'sample', kind: 'tool', summary: 'test', entry: path,
    markdown: '---\nname: sample\ndescription: sample\n---\nRun scripts/main.py',
    files: { [path]: 'import sys, time\nif "slow" in sys.argv: time.sleep(30)\nprint("x" * 9000)' },
  }] })
  const actions = [
    ['tool_search', { query: 'run_experiment', limit: 1 }],
    ['run_experiment', { command: `python3 - <<'PY'
from hg_experiment import Plan
args = dict(candidate=0, component="sample", path="scripts/main.py")
p = Plan()
p.add("probe_script", dict(args, timeout=5), save_as="saved.json")
p.add("probe_script", dict(args, argv=["slow"], timeout=0.4), save_as="slow.json")
p.add("prepare_trial", {"item": 13})
p.emit()
PY` }],
    ['work_read', { path: 'saved.json' }],
    ['work_read', { path: 'slow.json' }],
    ['finish', { item: 1 }],
  ] as const
  const { input, requests, events, inspect: item, finish } = await simulation(t, actions.map(([name]) => [name]),
    () => actions[requests.length - 1][1])
  await runSession({
    ...input, tools: [{ ...item, name: 'prepare_trial' }, { ...item, name: 'propose_candidate' }, probe, finish],
  })
  const response = (index: number) => JSON.parse(requests[index + 2].messages.at(-1)!.content)
  const batch = response(0)
  assert.partialDeepStrictEqual(batch, { state: 'failed', stoppedAt: 2 })
  assert.deepEqual(events, [10])
  const saved = JSON.parse(response(1).output)
  assert.equal(saved.stdout, 'x'.repeat(9000) + '\n')
  assert.ok(batch.results[0].resultRef)
  assert.partialDeepStrictEqual(saved, {
    ok: true, exitCode: 0, timing: { requestedMs: 5000, limitMs: 5000, timedOut: false, sandboxReady: true },
  })
  assert.partialDeepStrictEqual(batch.results[0], {
    state: 'completed', saved: 'saved.json', timing: saved.timing, exitCode: 0,
  })
  const slow = JSON.parse(response(2).output)
  assert.partialDeepStrictEqual(slow, { ok: false, timing: { requestedMs: 400, timedOut: true } })
  assert.deepEqual(batch.results[1].value, slow)
})

test('a reviewer can save a script batch without replacing the step state', realPi, async t => {
  const actions = [
    ['tool_search', { query: 'run_experiment', limit: 1 }],
    ['run_experiment', { steps: [{ tool: 'probe_script', args: { item: 1 }, saveAs: 'read.json' }] }],
    ['submit_assessment', { item: 1 }],
  ] as const
  const { input, requests, inspect, finish } = await simulation(t, actions.map(([name]) => [name]),
    () => actions[requests.length - 1][1])
  await runSession({
    ...input, finish: 'submit_assessment', tools: [
      { ...inspect, name: 'run_probe' },
      { ...inspect, name: 'probe_script', async execute() {
        return { index: 3, state: 'interrupted', total: 2, observed: 1, variants: [{ stdout: 'x'.repeat(9000) }] }
      } },
      { ...finish, name: 'submit_assessment' },
    ],
  })
  const batch = JSON.parse(requests[2].messages.at(-1)!.content)
  assert.partialDeepStrictEqual(batch.results[0], {
    state: 'completed', saved: 'read.json', index: 3, total: 2, observed: 1,
  })
  assert.ok(batch.results[0].resultRef)
})

test('isolated acceptance terminal can build CLI and SDK submissions without receiving host files or capabilities', {
  skip: !process.env.HG_CUSTOMIZATION_PI_BIN || !(process.env.HG_BWRAP_BIN || process.env.HG_CODEX_BIN),
}, async t => {
  const actions = [
    ['tool_search', { query: 'run_experiment', limit: 1 }],
    ['work_shell', { command: 'pwd; ls -A; test ! -e /etc/passwd && test ! -e /proc/self/environ && echo isolated' }],
    ['work_shell', { command: "hg-experiment run_probe '{\"item\":5}' > plan.json" }],
    ['run_experiment', { path: 'plan.json' }],
    ['run_experiment', { command: "python3 -c 'from hg_experiment import Plan; Plan().add(\"run_probe\", {\"item\":6}).emit()'" }],
    ['run_experiment', { command: "hg-experiment submit_assessment '{\"item\":9}'" }],
    ['run_experiment', { command: "hg-experiment prepare_trial '{\"item\":10}'" }],
    ['submit_assessment', { item: 1 }],
  ] as const
  const { input, requests, events, inspect: item, finish } = await simulation(t, actions.map(([name]) => [name]),
    () => actions[requests.length - 1][1])
  await runSession({
    ...input, finish: 'submit_assessment', tools: [
      { ...item, name: 'run_probe' },
      { ...finish, name: 'submit_assessment' },
    ],
    onWorkspaceActivity(role) { assert.equal(role, 'reviewer') },
  })
  const response = (index: number) => JSON.parse(requests[index + 2].messages.at(-1)!.content)
  assert.equal(response(0).output, '/work\nisolated\n')
  assert.equal(response(1).exitCode, 0)
  assert.equal(response(2).results[0].value.item, 5)
  assert.equal(response(3).results[0].value.item, 6)
  assert.ok(response(4).error)
  assert.ok(response(5).error)
  assert.deepEqual(events, [5, -5, 6, -6, 10])
})

test('a rejected experiment step stops the batch and keeps earlier results and tool history', realPi, async t => {
  const actions = [
    ['tool_search', { query: 'run_experiment', limit: 1 }],
    ['run_experiment', { steps: [
      { tool: 'prepare_trial', args: { item: 1 }, saveAs: 'same' },
      { tool: 'prepare_trial', args: { item: 2 }, saveAs: 'same/child' },
    ] }],
    ['run_experiment', { steps: [
      { tool: 'prepare_trial', args: { item: 3 }, saveAs: 'first.json' },
      { tool: 'prepare_trial', args: { item: 4 } },
      { tool: 'prepare_trial', args: { item: 5 } },
    ] }],
    ['work_read', { path: 'first.json' }],
    ['run_experiment', { steps: [
      { tool: 'prepare_trial', args: { item: 6 } },
      { tool: 'prepare_trial', args: { item: 7 } },
    ] }],
    ['work_read', {}],
    ['finish', { item: 1 }],
  ] as const
  const { input, requests, events, inspect: tool, finish } = await simulation(t, actions.map(([name]) => [name]),
    name => name === 'work_read' && requests.length === 6
      ? { path: JSON.parse(requests.at(-1)!.messages.at(-1)!.content).resultsPath }
      : actions[requests.length - 1][1])
  await runSession({
    ...input, tools: [
      { ...tool, name: 'prepare_trial', async execute({ item }) {
        events.push(Number(item))
        if (item === 4) return refused({ error: '待确认' }, '4', ['confirmation'])
        if (Number(item) > 5) return { item, content: 'x'.repeat(5000) }
        return { item }
      } },
      { ...tool, name: 'propose_candidate' }, finish,
    ],
  })
  const response = (index: number) => JSON.parse(requests[index + 2].messages.at(-1)!.content)
  assert.equal(response(0).step, 2)
  assert.equal(response(1).stoppedAt, 2)
  assert.equal(response(1).results[1].value.error, '待确认')
  assert.equal(response(1).results[1].value.dispatched, false)
  assert.equal(JSON.parse(response(2).output).item, 3)
  assert.equal(response(3).count, 2)
  assert.equal(JSON.parse(response(4).output)[1].value.item, 7)
  assert.deepEqual(events, [3, 4, 6, 7, 10])
})

test('Pi stops after a pending job, waits, then resumes from the next step even when a measurement scored zero', realPi, async t => {
  const job = { id: crypto.randomUUID(), status: 'running' }
  const steps = [{ tool: 'prepare_trial', args: { item: 1 } }, { tool: 'prepare_trial', args: { item: 2 } }]
  const turns = ['tool_search', 'run_experiment', 'wait_trial_job', 'inspect_experiment', 'run_experiment', 'finish']
  const response = (index: number) => JSON.parse(requests[index + 2].messages.at(-1)!.content)
  const { input, requests, events, inspect: tool, finish } = await simulation(t, turns.map(name => [name]), name => {
    if (name === 'tool_search') return { query: 'run_experiment', limit: 1 }
    if (name === 'run_experiment') return requests.length === 2 ? { steps } : { steps, resume: response(0).batchId }
    if (name === 'inspect_experiment') return { batchId: response(0).batchId }
    return { item: 1 }
  })
  await runSession({ ...input, tools: [
    { ...tool, name: 'prepare_trial', async execute({ item }) {
      events.push(Number(item))
      return item === 1 ? { job } : { verdict: { status: 'pass' } }
    } },
    { ...tool, name: 'propose_candidate' },
    { ...tool, name: 'wait_trial_job', async execute() {
      events.push(99)
      return { job: { ...job, status: 'completed' }, result: { verdict: { status: 'fail' }, score: 0 } }
    } },
    finish,
  ] })
  assert.deepEqual(events, [1, 99, 2, 10])
  assert.equal(response(0).state, 'waiting')
  assert.equal(response(0).stoppedAt, 1)
  assert.equal(response(2).steps[0].state, 'completed')
  assert.equal(response(2).nextStep, 2)
  assert.equal(response(3).state, 'completed')
  assert.equal(response(3).results[0].step, 2)
})

test('nested failed job result is checked before paging and prohibits subsequent batch steps', realPi, async t => {
  const steps = [{ tool: 'wait_trial_job', args: { item: 1 } }, { tool: 'prepare_trial', args: { item: 2 } }]
  const { input, requests, events, inspect: tool, finish } = await simulation(t, [['tool_search'], ['run_experiment'], ['finish']], name =>
    name === 'tool_search' ? { query: 'run_experiment', limit: 1 } :
    name === 'run_experiment' ? { steps } : { item: 1 })
  const activity: string[] = []
  await runSession({ ...input, tools: [
    { ...tool, name: 'prepare_trial' }, { ...tool, name: 'propose_candidate' },
    { ...tool, name: 'wait_trial_job', async execute() {
      return { job: { id: crypto.randomUUID(), status: 'failed' }, result: { error: 'x'.repeat(12000) } }
    } },
    finish,
  ], onWorkspaceActivity(_role, _text, trace) { activity.push(trace.state!) } })
  assert.deepEqual(events, [10])
  const value = JSON.parse(requests[2].messages.at(-1)!.content)
  assert.equal(value.state, 'failed')
  assert.equal(value.stoppedAt, 1)
  assert.ok(value.results[0].value.resultRef)
  assert.deepEqual(activity.slice(-2), ['started', 'rejected'])
})

test('Pi preserves an unrelated draft when a new experiment result is withheld', realPi, async t => {
  const actions = [
    ['tool_search', { query: 'run_experiment', limit: 1 }],
    ['work_write', { path: 'draft.txt', content: 'unrelated-draft' }],
    ['run_experiment', { steps: [
      { tool: 'prepare_trial', args: { item: 1 }, saveAs: 'secret.json' },
      { tool: 'prepare_trial', args: { item: 2 } },
    ] }],
    ['work_read', { path: 'draft.txt' }],
    ['work_read', { path: 'secret.json' }],
    ['finish', { item: 1 }],
  ] as const
  const { input, requests, inspect: tool, finish } = await simulation(t, actions.map(([name]) => [name]), () =>
    actions[requests.length - 1][1])
  let calls = 0
  await runSession({ ...input, tools: [
    { ...tool, name: 'prepare_trial', async execute() { calls++; return { text: 'private-short-payload', key: input.model.apiKey } } },
    { ...tool, name: 'propose_candidate' }, finish,
  ], authorEvidence: {
    current: () => true, eligible: () => true, check: () => () => false,
    journal: { last: 0, append() { assert.fail() }, previous() { return undefined }, probe() { return undefined }, *list() {} },
  } })
  const response = (index: number) => JSON.parse(requests[index + 2].messages.at(-1)!.content)
  assert.equal(calls, 1)
  assert.equal(response(1).withheld, true)
  assert.match(response(1).missing, /疑似凭据/)
  assert.ok(response(1).next)
  assert.equal(response(1).results[0].state, 'completed')
  assert.equal(response(1).state, 'planned')
  assert.equal(response(2).output, 'unrelated-draft')
  assert.ok(response(3).error)
  assert.doesNotMatch(JSON.stringify(requests), /private-short-payload|local-fake-secret/)
})

test('revoking access to an observation clears saved results and derived workspace files before reuse', {
  skip: !process.env.HG_CUSTOMIZATION_PI_BIN || !(process.env.HG_BWRAP_BIN || process.env.HG_CODEX_BIN),
}, async t => {
  let allowed = true
  const actions = [
    ['tool_search', { query: 'run_experiment', limit: 1 }],
    ['run_experiment', { steps: [{ tool: 'inspect_trial_execution', args: { item: 1 }, saveAs: 'a.json' }] }],
    ['work_shell', { command: 'cp a.json b.json' }],
    ['work_read', { path: 'a.json' }],
    ['run_experiment', { steps: [{ tool: 'prepare_trial', args: { $json: 'b.json' } }] }],
    ['work_shell', { command: 'ls -A' }],
    ['work_write', { path: 'a b', content: 'correct' }],
    ['work_write', { path: 'a\u3000b', content: 'collision' }],
    ['work_read', { path: 'a b' }],
    ['work_write', { path: 'bad', content: '\ud800' }],
    ['work_shell', { command: 'ls -A' }],
    ['work_reset', {}],
    ['work_shell', { command: 'ls -A' }],
    ['finish', { item: 1 }],
  ] as const
  const { input, requests, events, inspect: tool, finish } = await simulation(t, actions.map(([name]) => [name]), () => {
    if (requests.length === 4) allowed = false
    return actions[requests.length - 1][1]
  })
  await runSession({ ...input, tools: [
    { ...tool, name: 'inspect_trial_execution', async execute() { return { item: 12 } } },
    { ...tool, name: 'prepare_trial' }, { ...tool, name: 'propose_candidate' }, finish,
  ], authorEvidence: {
    current: () => true, eligible: () => true, check: () => () => allowed,
    journal: { last: 0, append() {}, previous() { return undefined }, probe() { return undefined }, *list() {} },
  } })
  const response = (index: number) => JSON.parse(requests[index + 2].messages.at(-1)!.content)
  assert.equal(response(1).exitCode, 0)
  assert.match(response(2).error, /清除/)
  assert.ok(response(3).error)
  assert.equal(response(4).output, '')
  assert.ok(response(6).error)
  assert.equal(response(7).output, 'correct')
  assert.ok(response(8).error)
  assert.equal(response(9).output, 'a b\n')
  assert.equal(response(10).cleared, true)
  assert.equal(response(11).output, '')
  assert.deepEqual(events, [10])
})

test('a failed script can yield to a direct review without ending the session', realPi, async (t) => {
  const broken = { code: 'return JSON.parse(await tools.inspect_records({item: 3}))' }
  const actions = [
    ['codemode', broken], ['codemode', broken],
    ['inspect_records', { item: 3 }],
    ['codemode', { code: 'return (await tools.inspect_records({item: 7})).found[0]' }],
    ['submit_assessment', { item: 1 }],
  ] as const
  const { input, requests, events, inspect: item, finish } = await simulation(t, actions.map(([name]) => [name]),
    () => actions[requests.length - 1][1])
  const hints: string[] = []
  await runSession({
    ...input, finish: 'submit_assessment',
    tools: [{ ...item, name: 'inspect_records' }, { ...finish, name: 'submit_assessment' }],
    onToolRejection(text) { hints.push(text) },
  })
  const visible = requests.map(p => p.tools.some(t => t.function.name === 'codemode'))
  assert.deepEqual(visible, [true, true, false, true, true])
  assert.equal(hints.length, 2)
  assert.match(hints[0], /已调用 inspect_records/)
  assert.match(hints[0], /SyntaxError.*第 1 行.*内置 parse/)
  assert.doesNotMatch(hints[0], /<input>|codemode\.js|unexpected token|\(native\)/)
  assert.match(hints[1], /相同脚本重复失败/)
  assert.equal(requests[2].messages.at(-1)!.content, hints[1])
  assert.doesNotMatch(JSON.stringify(requests[0].tools), /codemode\.md|raw body/i)
  assert.match(JSON.stringify(requests[0].tools), /code: string/)
  assert.doesNotMatch(JSON.stringify(hints), /item|已读取|call_\d|synthetic-private/)
  assert.deepEqual(events, [3, -3, 3, -3, 3, -3, 7, -7, 10])
})

test('repeating the same unavailable script cannot loop after a direct route was offered', realPi, async t => {
  const { input, requests, inspect: item, finish } = await simulation(t, [['codemode'], ['codemode'], ['codemode']],
    () => ({ code: 'throw new Error("private-script")' }))
  await assert.rejects(runSession({
    ...input, finish: 'submit_assessment',
    tools: [{ ...item, name: 'inspect_records' }, { ...finish, name: 'submit_assessment' }],
  }), /重复提交相同/)
  assert.equal(requests.length, 3)
})

test('Pi script diagnostics distinguish a source error from a runtime parse before any lookup', realPi, async t => {
  const scripts = [
    'return (',
    'return JSON.parse("private_input")',
    'text("Script error:\\nSyntaxError: hidden"); throw new TypeError("hidden")',
    'return await tools.inspect_records({item: 7})',
  ]
  const { input, requests, events, inspect: item, finish } = await simulation(t, [...scripts.map(() => ['codemode']), ['submit_assessment']],
    name => name === 'codemode' ? { code: scripts[requests.length - 1] } : { item: 1 })
  await runSession({
    ...input, finish: 'submit_assessment',
    tools: [{ ...item, name: 'inspect_records' }, { ...finish, name: 'submit_assessment' }],
  })
  const [syntax, parse, type] = requests.slice(1, 4).map(p => p.messages.at(-1)!.content)
  assert.match(syntax, /SyntaxError.*第 2 行.*末尾/)
  assert.doesNotMatch(syntax, /内置 parse/)
  assert.match(parse, /SyntaxError.*第 1 行.*内置 parse/)
  assert.match(type, /TypeError.*第 1 行/)
  assert.doesNotMatch(type, /SyntaxError/)
  assert.doesNotMatch([syntax, parse, type].join(''), /private_input|hidden|codemode\.js|\(native\)|已调用/)
  assert.deepEqual(events, [7, -7, 10])
})
