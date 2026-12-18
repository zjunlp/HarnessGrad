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
import { Records } from '../src/records.ts'
import { plannerSession } from '../src/planner-checkpoint.ts'
import { RunCatalog } from '../src/run-catalog.ts'
import type { Run } from '../contract.ts'
import { fixtureOrigin } from './discovery-fixture.ts'

const realPi = {
  skip: process.env.HG_CUSTOMIZATION_PI_BIN ? false : 'Set HG_CUSTOMIZATION_PI_BIN to Pi 1.10.0',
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
      tool('inspect_item', async ({ item }) => {
        events.push(Number(item))
        await setTimeout(10)
        events.push(-Number(item))
        return { item, found: [{ status: '已读取' }] }
      }),
      tool('finish', async () => {
        done = true
        events.push(10)
        return { ok: true }
      }),
      tool('other', async () => {
        done = true
        events.push(20)
        return null
      }),
    ],
  }
  return { input, requests, events, usage }
}

test(
  'one real Pi session replays DeepSeek reasoning and serial tools to the same model',
  realPi,
  async (t) => {
    const { input, requests, events, usage } = await simulation(t, [
      ['inspect_item', 'inspect_item'],
      ['finish', 'inspect_item'],
    ])
    await runSession(input)
    assert.deepEqual(events, [1, -1, 2, -2, 10])
    assert.equal(requests.length, 2)
    assert.deepEqual(usage, [
      { input: 16, output: 7 },
      { input: 17, output: 7 },
    ])
    assert.deepEqual(
      requests[0].tools.map((t) => t.function.name),
      ['inspect_item', 'finish', 'other'],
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
  const { input, requests, events } = await simulation(t, [['inspect_item', 'finish']])
  const failure = new Error('private host stack')
  input.tools[0].execute = async () => {
    throw failure
  }
  await assert.rejects(runSession(input), (error) => error === failure)
  assert.deepEqual(events, [])
  assert.equal(requests.length, 1)
})

test('cancellation can stop a worker waiting for a pending host tool', realPi, async (t) => {
  const { input, requests, events } = await simulation(t, [['inspect_item', 'finish']])
  const controller = new AbortController()
  const waiting = Promise.withResolvers<void>()
  input.signal = AbortSignal.any([controller.signal, input.signal])
  input.tools[0].execute = async () => {
    controller.abort()
    await waiting.promise
  }
  await assert.rejects(runSession(input), { name: 'AbortError' })
  waiting.resolve()
  assert.deepEqual(events, [])
  assert.equal(requests.length, 1)
})

test('private runtime fields in a tool result cannot reach the model', realPi, async (t) => {
  const { input, requests } = await simulation(t, [['inspect_item']])
  input.tools[0].execute = async () => ({ debug: { apiKey: input.model.apiKey } })
  await assert.rejects(runSession(input), /不适合发送/)
  assert.equal(requests.length, 1)
})

test('invalid tools get a safe hint and returned business errors remain structured', realPi, async (t) => {
  const { input, requests, usage } = await simulation(t, [['read'], ['inspect_item'], ['finish']])
  const error = { error: '请先提交约定的输入格式。' }
  input.tools[0].execute = async () => {
    assert.equal(usage.length, 2)
    return error
  }
  await runSession(input)
  assert.equal(requests.length, 3)
  assert.match(requests[1].messages.at(-1)!.content, /工具名或调用参数无效/)
  assert.deepEqual(JSON.parse(requests[2].messages.at(-1)!.content), error)
  assert.equal(usage.length, 3)
})

test('Pi must observe pending tool results before choosing a version', realPi, async (t) => {
  const { input, events, requests } = await simulation(t, [['inspect_item', 'finish'], ['finish']])
  await runSession(input)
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
  const run = { id: 'unique', stage: 'planning', goal: 'Look up fields' } as Run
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
  const { input, requests, events } = await simulation(t, [['inspect_item'], ['inspect_item'], ['finish']],
    (name, payload) => name === 'finish' ? { item: 1 } : requests.length === 1
      ? { plan: { private_field: 'sensitive-data' } }
      : { plan: { items: ['a'] } })
  const inspect = input.tools[0]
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
  const { input, requests, events } = await simulation(t, [
    ['inspect_trial_execution', 'inspect_trial_execution'],
    ['prepare_trial', 'prepare_trial'],
    ['finish'],
  ])
  const { promise, resolve } = Promise.withResolvers<void>()
  const delivered: string[] = []
  let push: ((notice: import('../src/planner-checkpoint.ts').PlannerNotice) => void) | undefined
  let detached = false
  const [item, finish] = input.tools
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
  const { input, requests } = await simulation(t, [['inspect_item'], ['finish']])
  const delivered: string[] = []
  let sendLater: (() => void) | undefined
  const finish = input.tools[1]
  const submit = finish.execute
  finish.execute = (args) => {
    sendLater?.()
    return submit(args)
  }
  await runSession({
    ...input,
    checkpoint: {
      schema: 1, identity: 'approved-checkpoint', role: 'author', revision: 2,
      round: 1, candidate: 1, confirmed: { inspect_item: 1 },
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
  const { input, requests } = await simulation(t, calls.map(name => [name]),
    name => name === 'read_session_history' ? { sequence: 1 } : { item: 1 }, [25, 7800, 85, 100])
  const [item, finish] = input.tools
  let trials = 0
  let compactions = 0
  await runSession({
    ...input, model: { ...input.model, contextWindow: 8192, maxTokens: 2048 },
    onMetrics(delta) { compactions += delta.compactions ?? 0 },
    tools: [
      { ...item, name: 'prepare_trial', async execute() {
        trials++
        return { planId: 'P1', verdict: { status: 'pass' }, record: 'measured-first-' + 'p'.repeat(7600) }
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
  assert.match(JSON.stringify(third.messages), /latestResults.*P1/)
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
  const calls = ['prepare_trial', 'inspect_trial_execution', 'read_session_history', 'read_tool_result',
    'inspect_trial_execution', 'read_session_history', 'read_tool_result', 'finish']
  const job = { id: crypto.randomUUID(), stepId: crypto.randomUUID(), status: 'running', summary: 'omit-job-details' }
  const recovered: string[] = []
  const { input, requests } = await simulation(t, calls.map(name => [name]), (name, payload) => {
    if (name === 'read_session_history') return { tool: 'prepare_trial', find: 'fixture-tail' }
    if (name === 'read_tool_result') {
      const ref = JSON.parse(payload.messages.at(-1)!.content).items[0].resultRef
      recovered.push(ref)
      return { resultRef: ref, find: 'fixture-tail' }
    }
    return { item: 1 }
  }, [25, 7800, 85])
  const [item, finish] = input.tools
  let trials = 0
  let inspected = false
  let compactions = 0
  const session = {
    ...input, model: { ...input.model, contextWindow: 4096, maxTokens: 2048 },
    onMetrics(delta: { compactions?: number }) { compactions += delta.compactions ?? 0 },
    tools: [
      { ...item, name: 'prepare_trial', async execute() {
        trials++
        return { planId: 'P1', job, output: 'skip-prefix-'.repeat(2000) + 'fixture-tail' }
      } },
      { ...item, name: 'inspect_trial_execution', async execute() {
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
      evidence: 'accept', prompt: 'accept', information: 'accept', independence: 'accept',
      answer: 'accept', format: 'accept', origins: [{ ...origin, records: [{ source: 'prompt', lines: [999] }] }],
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
