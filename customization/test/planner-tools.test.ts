import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import type { Run } from '../contract.ts'
import { acceptanceResources } from '../src/acceptance-resources.ts'
import { workspace } from '../src/acceptance-evidence.ts'
import { knowledgeStore } from '../src/knowledge-store.ts'
import { knowledgeTools } from '../src/knowledge.ts'
import { modelJSON } from '../src/planner-data.ts'
import { runSession } from '../src/planner.ts'
import { plannerSkills, plannerTools, readOnlyTool, withPlannerResults } from '../src/planner-tools.ts'
import { plannerResults } from '../src/planner-results.ts'
import { Records } from '../src/records.ts'
import { dispatchTool, type AgentTool, type SessionInput } from '../src/session-tools.ts'

const model = { apiKey: 'fixture-credential', model: 'offline', baseUrl: 'https://fixture.invalid' }
function tool(name: string, value?: unknown): AgentTool {
  return { name, description: name, parameters: { type: 'object', properties: {} }, async execute() { return value } }
}
function input(extra: AgentTool[] = [], acceptance = false): SessionInput {
  const finish = acceptance ? 'submit_assessment' : 'finish'
  const names = acceptance ? ['add_conditions', 'plan_cases'] : ['prepare_trial', 'propose_candidate']
  return {
    model, finish, isDone: () => false, signal: new AbortController().signal, instructions: 'fixture',
    context: {}, tools: [...names.map((name) => tool(name)), ...extra, tool(finish)],
  }
}
function call(session: SessionInput, name: string, args: Record<string, unknown> = {}): Promise<any> {
  const found = session.tools.find((tool) => tool.name === name)
  assert.ok(found)
  return found.execute(args)
}
function run(id: string): Run {
  return {
    id, projectId: id, title: 'test run', stage: 'validating', goal: 'fixture task', mode: 'offline',
    planner: 'offline', actor: 'offline', harnessVersion: 'fixture', createdAt: 0, updatedAt: 0, activities: [],
  }
}

test('single decisions and narrowly scoped lookup sessions keep exactly their own declarations', async () => {
  const basic = { ...input(), tools: [tool('read_review_context'), tool('finish')] }
  const native = plannerTools({} as any, basic.tools, basic.finish)
  assert.deepEqual(native.registered, ['read_review_context', 'finish'])
  assert.deepEqual(native.declared, native.registered)
  assert.equal(native.instructions, '')
  assert.deepEqual(native.extensionFactories, [])
  assert.equal(withPlannerResults(basic), basic)
  for (const name of ['finish', 'submit_assessment', 'read_source', 'check_candidate', 'inspect_execution',
    'read_skill_file', 'save_knowledge', 'apply_method', 'ask_user', 'update_case', 'tool_search', 'unknown',
    'diagnose_trial', 'wait_trial_job', 'cancel_trial_job'])
    assert.equal(readOnlyTool(name), false)
  for (const name of ['list_plugins', 'inspect_trial_execution', 'inspect_trial_job', 'acceptance_state', 'read_evaluation_file'])
    assert.equal(readOnlyTool(name), true)
  const host = input([tool('save_knowledge'), tool('list_plugins', { items: [] })])
  const nested = (name: string) => dispatchTool(host, { kind: 'tool', name, args: {}, scripted: true })
  await assert.rejects(nested('save_knowledge'), /无效/)
  await assert.rejects(nested('read_evaluation_file'), /无效/)
  assert.deepEqual(JSON.parse((await nested('list_plugins')).output), { items: [] })
})

test('result pages round trip the redacted UTF-8 JSON without dropping errors or pretending truncated analysis succeeded', async () => {
  const payload = {
    error: '输出不完整', truncated: true, ok: false, stdout: '🧭小节'.repeat(10_000) + '检索终点',
    answer: { artifactEncodings: { 'a.png': 'base64' }, artifacts: { 'a.png': 'ZmFrZQ==' } },
  }
  const author = withPlannerResults(input([tool('analyze_python', payload)]))
  const review = withPlannerResults(input([], true))
  const ref = await call(author, 'analyze_python')
  assert.equal(ref.truncated, true)
  assert.equal(ref.ok, false)
  assert.equal(ref.error, payload.error)
  assert.equal(ref.bytes, Buffer.byteLength(modelJSON(payload)))
  assert.doesNotMatch(JSON.stringify(ref), /小节|ZmFrZQ/)
  const resultRef = ref.resultRef
  assert.ok((await call(review, 'read_tool_result', { resultRef })).error)
  let actual = ''
  let offset = 0
  do {
    const result = await call(author, 'read_tool_result', { resultRef, offset, length: 437 })
    assert.equal(result.offset, offset)
    actual += result.content
    offset = result.nextOffset
  } while (offset !== undefined)
  assert.equal(actual, modelJSON(payload))
  assert.equal(createHash('sha256').update(actual).digest('hex'), ref.sha256)
  const find = (find: string, length: number) => call(author, 'read_tool_result', { resultRef, find, length })
  const first = await find('🧭', 1)
  assert.equal(first.content, '🧭')
  assert.ok((await call(author, 'read_tool_result', { resultRef, offset: first.offset + 1 })).error)
  assert.equal((await find('检索终点', 12)).content, '检索终点')
  assert.equal((await find('ZmFrZQ', 16)).found, false)
  assert.deepEqual((await call(author, 'read_session_history')).items, [{ sequence: 1, tool: 'analyze_python' }])
  assert.deepEqual((await call(author, 'read_session_history', { sequence: 1 })).result, ref)
  assert.deepEqual((await call(review, 'read_session_history')).items, [])
  const results = plannerResults(author.signal, model.apiKey)
  assert.throws(() => results.save('x', { ...payload, token: model.apiKey }), /不适合/)
})

test('history preserves call order, ignores its own reads, checks scope again and never archives arguments', async () => {
  let release!: (value: unknown) => void
  const slow = new Promise((done) => { release = done })
  let complete = false
  const author = withPlannerResults({
    ...input([tool('read_candidate', slow), tool('inspect_trial_execution', { result: 'B' })]),
    resumeDetails: { details: { first: 'only in the current author session' } },
    isDone: () => complete,
  })
  const { details } = (author.context as any).resumeDetails
  assert.match((await call(author, 'read_tool_result', { resultRef: details.resultRef })).content, /only in/)
  const first = call(author, 'read_candidate', { privateArgument: 'do not archive' })
  await call(author, 'inspect_trial_execution')
  release({ result: 'A' })
  await first
  for (let i = 0; i < 34; i++) await call(author, 'inspect_trial_execution')
  const history = await call(author, 'read_session_history')
  const more = await call(author, 'read_session_history', { after: history.nextAfter })
  assert.equal(history.items.length + more.items.length, 36)
  assert.equal(history.items[0].tool, 'read_candidate')
  const record = await call(author, 'read_session_history', { sequence: 1 })
  assert.deepEqual(record, { sequence: 1, tool: 'read_candidate', result: { result: 'A' } })
  complete = true
  assert.ok((await call(author, 'read_session_history', { sequence: 1 })).error)
  assert.ok((await call(author, 'read_tool_result', { resultRef: details.resultRef })).error)
})

test('shared method indexes and both forms of recall respect revocation even after re-sharing', async (t) => {
  const old = process.env.HG_CUSTOMIZATION_DIR
  delete process.env.HG_CUSTOMIZATION_DIR
  const records = new Records(':memory:')
  t.after(() => {
    records.close()
    if (old !== undefined) process.env.HG_CUSTOMIZATION_DIR = old
  })
  const source = run('source')
  const target = run('target')
  records.put(source)
  records.put(target)
  const store = knowledgeStore(records)
  const text = { title: '统计换行', body: '先读数据格式。'.repeat(900), basis: 'synthetic evidence' }
  const { id } = store.change(source, { kind: 'method', text }, 'user')
  const share = (enabled: boolean) => store.share(id, 1, enabled, target.id)
  const tools = knowledgeTools(target, records).map((entry) => ({ ...entry }))
  const receiver = withPlannerResults(input(tools))
  assert.deepEqual(plannerSkills(receiver.tools), [])
  assert.ok((await call(receiver, 'read_knowledge', { id })).error)
  share(true)
  assert.deepEqual(plannerSkills(receiver.tools), [{ id, version: 1, scope: 'project', title: text.title }])
  await call(receiver, 'search_knowledge')
  const { resultRef } = await call(receiver, 'read_knowledge', { id })
  assert.match((await call(receiver, 'read_tool_result', { resultRef })).content, /先读数据格式/)
  share(false)
  assert.deepEqual(plannerSkills(receiver.tools), [])
  assert.ok((await call(receiver, 'read_tool_result', { resultRef })).error)
  assert.ok((await call(receiver, 'read_session_history', { sequence: 2 })).error)
  share(true)
  assert.ok((await call(receiver, 'read_session_history', { sequence: 3 })).error)
  assert.ok((await call(receiver, 'read_tool_result', { resultRef })).error)
  assert.ok((await call(receiver, 'read_knowledge', { id })).resultRef)
})

test('private method locations and result references expire with the acceptance workspace', async (t) => {
  const owner = run('owner')
  const space = workspace(owner, true)
  const base = input([], true)
  const resources = acceptanceResources({ run: owner, space, request: base, log() {} })
  t.after(() => resources.close())
  const reviewer = withPlannerResults(input(resources.tools, true))
  await call(reviewer, 'save_evaluation_method', { title: '私有工具', body: '核对表格', basis: '说明' })
  const [entry] = plannerSkills(reviewer.tools)
  assert.equal(entry.scope, 'evaluation')
  assert.equal(entry.title, '私有工具')
  const file = await call(reviewer, 'save_evaluation_file', { name: 'trial.txt', content: '私有'.repeat(3000) })
  const { resultRef } = await call(reviewer, 'read_evaluation_file', { id: file.file?.id ?? file.id })
  assert.match((await call(reviewer, 'read_tool_result', { resultRef })).content, /私有/)
  delete owner.acceptance
  assert.deepEqual(plannerSkills(reviewer.tools), [])
  await assert.rejects(call(reviewer, 'list_evaluation_methods'), /工作区/)
  assert.deepEqual((await call(reviewer, 'read_session_history')).items, [])
  assert.ok((await call(reviewer, 'read_tool_result', { resultRef })).error)
})

const native = { skip: !process.env.HG_CUSTOMIZATION_PI_BIN && 'Requires local Pi 1.10.0' }
test('worker sends a scoped native skill index, loads a tool on demand and retrieves the tail of a large result', native, async (t) => {
  const old = process.env.HG_CUSTOMIZATION_DIR
  delete process.env.HG_CUSTOMIZATION_DIR
  const records = new Records(':memory:')
  t.after(() => {
    records.close()
    if (old !== undefined) process.env.HG_CUSTOMIZATION_DIR = old
  })
  const author = run('author')
  const foreign = run('other')
  records.put(author)
  records.put(foreign)
  const store = knowledgeStore(records)
  const text = { title: '按公开字段核对', body: '不在目录中显示正文'.repeat(1000) + '尾部证据', basis: '检查字段' }
  const { id } = store.change(author, { kind: 'method', text }, 'user')
  store.change(foreign, { kind: 'method', text: { ...text, title: '其他项目未共享的方法' } }, 'user')
  const requests: { tools: { function: { name: string } }[]; messages: { content: string }[] }[] = []
  const server = createServer(async (req, res) => {
    let payload = ''
    req.setEncoding('utf8')
    for await (const chunk of req) payload += chunk
    const body = JSON.parse(payload)
    const step = requests.push(body)
    const ref = step === 3 && body.messages.at(-1)?.content.match(/"resultRef":"([\w-]+)"/)?.[1]
    const actions = [
      { name: 'tool_search', args: { query: 'read_knowledge', limit: 1 } },
      { name: 'read_knowledge', args: { id } },
      { name: 'read_tool_result', args: { resultRef: ref || 'missing', find: '尾部证据', length: 12 } },
      { name: 'codemode', args: { code: 'return {verified:(await tools.search_knowledge({kind:"method"})).items[0].version}' } },
    ]
    const action = actions[step - 1] ?? { name: 'finish', args: {} }
    const send = (delta: object, finish_reason: string | null = null) =>
      res.write('data: ' + JSON.stringify({
        id: 'fixture-' + step, object: 'chat.completion.chunk', created: 1, model: 'deepseek-flash',
        choices: [{ index: 0, delta, finish_reason }],
      }) + '\n\n')
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    send({ role: 'assistant', reasoning_content: 'fixture' })
    send({ tool_calls: [{ index: 0, id: 'call_' + step, type: 'function',
      function: { name: action.name, arguments: JSON.stringify(action.args) } }] })
    send({}, 'tool_calls')
    res.end('data: [DONE]\n\n')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const planning = input(knowledgeTools(author, records))
  let done = false
  planning.tools.find((item) => item.name === 'finish')!.execute = async () => { done = true }
  await runSession({
    ...planning, signal: AbortSignal.timeout(30_000), isDone: () => done,
    model: { ...model, model: 'deepseek-flash', baseUrl: 'http://127.0.0.1:' + address.port + '/v1' },
  })
  assert.equal(requests.length, 5)
  const names = requests.map((request) => request.tools.map((entry) => entry.function.name))
  assert.ok(names[0].includes('tool_search') && names[0].includes('codemode'))
  assert.ok(!names[0].includes('read_knowledge'))
  assert.ok(names[1].includes('read_knowledge'))
  assert.ok(names[2].includes('read_tool_result'))
  const system = requests[0].messages[0].content
  assert.match(system, /<available_skills>/)
  assert.ok(system.includes('hg-method://project/' + id + '/1/SKILL.md'))
  assert.doesNotMatch(JSON.stringify(requests), /不在目录中显示正文|其他项目未共享的方法|hg-session-|fixture-credential/)
  assert.match(requests[3].messages.at(-1)!.content, /尾部证据/)
  assert.match(requests[4].messages.at(-1)!.content, /"verified":\s*1/)
})

test('Pi native discovery loads deferred writes for the model, while scripts aggregate only authorized structured reads', native, async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'hg-tool-discovery-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const sdk = resolve(dirname(await realpath(process.env.HG_CUSTOMIZATION_PI_BIN!)), '../..', 'dist')
  const pi = await import(join(sdk, 'index.js'))
  const { createAssistantMessageEventStream } = await import(join(sdk, '../../pi-ai/dist/utils/event-stream.js'))
  const names = ['prepare_trial', 'propose_candidate', 'read_candidate', 'read_knowledge', 'save_knowledge',
    'list_research_jobs', 'wait_research_job', 'cancel_research_job', 'compare_without', 'finish',
    'inspect_trial_execution', 'diagnose_trial', 'inspect_trial_job', 'wait_trial_job', 'cancel_trial_job']
  const loadout = plannerTools(pi, names.map((name) => ({ name })), 'finish', [
    { scope: 'project', id: 'skill-1', version: 1, title: '核对 <字段>' },
    { scope: 'evaluation', id: 'hidden', version: 1, title: 'private-title' },
  ])
  assert.match(loadout.instructions, /<available_skills>/)
  assert.match(loadout.instructions, /hg-method:\/\/project\/skill-1\/1\/SKILL.md/)
  assert.match(loadout.instructions, /核对 &lt;字段&gt;/)
  assert.doesNotMatch(loadout.instructions, /private-title|hidden|\/home\/|\/tmp\//)
  const calls: string[] = []
  const definitions = names.map((name) => ({
    ...tool(name), label: name, ...loadout.options(name),
    async execute(id: string) {
      calls.push(name + ':' + loadout.scripted(id))
      return { content: [{ type: 'text', text: 'plain' }], structuredContent: { count: 9 }, details: {} }
    },
  }))
  const settingsManager = pi.SettingsManager.inMemory({
    cacheWarming: 'off', compaction: { enabled: false }, retry: { enabled: false, provider: { maxRetries: 0 } },
  })
  const resourceLoader = new pi.DefaultResourceLoader({
    cwd, agentDir: cwd, settingsManager, systemPrompt: 'offline', noExtensions: true, noContextFiles: true,
    noSkills: true, noPromptTemplates: true, noThemes: true, extensionFactories: loadout.extensionFactories,
  })
  await resourceLoader.reload()
  const modelRuntime = await pi.ModelRuntime.create({ modelsPath: null, refreshOnCreate: false })
  await modelRuntime.setRuntimeApiKey('deepseek', 'fake')
  const model = modelRuntime.getModel('deepseek', 'deepseek-flash')
  const { session } = await pi.createAgentSession({
    cwd, agentDir: cwd, settingsManager, resourceLoader, modelRuntime, model, customTools: definitions,
    sessionManager: pi.SessionManager.inMemory(cwd), tools: loadout.registered,
  })
  t.after(() => session.dispose())
  assert.equal(await loadout.bind(session), true)
  assert.deepEqual(session.getActiveToolNames().sort(), [...loadout.declared].sort())
  assert.ok(!session.getActiveToolNames().includes('save_knowledge'))
  let turn = 0
  async function act(name: string, args: unknown) {
    let text = ''
    session.agent.streamFunction = () => {
      const stream = createAssistantMessageEventStream()
      const content = [{ type: 'toolCall', id: 'fixture-' + ++turn, name, arguments: args }]
      const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 }
      const message = { role: 'assistant', content, api: model.api, provider: model.provider, model: model.id,
        stopReason: 'toolUse', timestamp: Date.now(), usage: { ...usage, cost: { ...usage, total: 0 } } }
      stream.push({ type: 'start', partial: message })
      stream.push({ type: 'done', reason: 'toolUse', message })
      stream.end()
      return stream
    }
    session.agent.finishTurn = ({ toolResults }: any) => {
      text = toolResults[0]?.content.map((part: { text: string }) => part.text).join('')
      return { action: 'end' }
    }
    await session.prompt('fixture', { expandPromptTemplates: false })
    return text
  }
  await act('tool_search', { query: 'save_knowledge', limit: 1 })
  assert.ok(session.getActiveToolNames().includes('save_knowledge'))
  await act('tool_search', { query: '消融实验', limit: 1 })
  assert.ok(session.getActiveToolNames().includes('compare_without'))
  assert.ok(!session.getCallableToolNames().includes('compare_without'))
  const code = [
    'const value = await tools.read_knowledge({})',
    'return {sum:value.count+2, writes:"save_knowledge" in tools, end:"finish" in tools,',
    'native:typeof process, http:typeof fetch, models:typeof models, names:ALL_TOOLS.map(t=>t.name)}',
  ].join('\n')
  const output = await act('codemode', { code })
  assert.match(output, /"sum":\s*11/)
  assert.match(output, /"writes":\s*false/)
  assert.match(output, /"end":\s*false/)
  for (const key of ['native', 'http', 'models']) assert.match(output, new RegExp('"' + key + '":\\s*"undefined"'))
  assert.doesNotMatch(output, /save_knowledge|finish|compare_without|propose_candidate|tool_search/)
  assert.deepEqual(calls, ['read_knowledge:true'])
  await act('codemode', { code: 'await tools.save_knowledge({})' })
  assert.deepEqual(calls, ['read_knowledge:true'])
  await act('save_knowledge', {})
  assert.deepEqual(calls, ['read_knowledge:true', 'save_knowledge:false'])
  loadout.observe('propose_candidate', { candidate: 1 })
  loadout.observe('inspect_trial_execution', { executions: [] })
  loadout.observe('prepare_trial', { job: { id: 'trial', stepId: 'public' } })
  assert.ok(['diagnose_trial', 'inspect_trial_job', 'wait_trial_job', 'cancel_trial_job']
    .every(name => session.getActiveToolNames().includes(name)))
  assert.ok(!session.getActiveToolNames().includes('cancel_research_job'))
  assert.ok(session.getCallableToolNames().includes('inspect_trial_job'))
  for (const name of ['diagnose_trial', 'wait_trial_job', 'cancel_trial_job'])
    assert.ok(!session.getCallableToolNames().includes(name))
  loadout.observe('analyze_python', { job: { id: 'job' } })
  assert.ok(['read_candidate', 'cancel_research_job', 'wait_research_job', 'save_knowledge']
    .every((name) => session.getActiveToolNames().includes(name)))
})
