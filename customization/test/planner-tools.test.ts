import { resolveSdk } from '../src/planner-sdk.ts'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { test } from 'node:test'
import type { Run } from '../contract.ts'
import { acceptanceResources } from '../src/acceptance-resources.ts'
import { workspace } from '../src/acceptance-evidence.ts'
import { knowledgeStore } from '../src/knowledge-store.ts'
import { knowledgeTools } from '../src/knowledge.ts'
import { modelJSON } from '../src/planner-data.ts'
import { runSession } from '../src/planner.ts'
import { plannerAccess, plannerSkills, plannerTools, readOnlyTool, withPlannerResults } from '../src/planner-tools.ts'
import { memoryTool } from '../src/project-memory.ts'
import { isolatedKnowledge } from './knowledge-rules-fixture.ts'
import { isProtectedToolResult, plannerResults } from '../src/planner-results.ts'
import { Records } from '../src/records.ts'
import { dispatchTool, type AgentTool, type SessionInput } from '../src/session-tools.ts'

const model = { apiKey: 'fixture-credential', model: 'offline', baseUrl: 'https://fixture.invalid' }
function tool(name: string, value?: unknown): AgentTool {
  return { name, description: name, parameters: { type: 'object', properties: {} }, async execute() { return value } }
}
function input(extra: AgentTool[] = [], acceptance = false): SessionInput {
  const finish = acceptance ? 'submit_assessment' : 'finish'
  const names = acceptance ? ['run_probe'] : ['prepare_trial', 'propose_candidate']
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
  assert.equal(native.scope, undefined)
  assert.deepEqual(native.scriptable, [])
  assert.equal(withPlannerResults(basic), basic)
  for (const name of ['finish', 'submit_assessment', 'read_source', 'check_candidate', 'inspect_records',
    'read_skill_file', 'save_knowledge', 'apply_method', 'ask_user', 'attach_criterion', 'tool_search', 'unknown',
    'diagnose_trial', 'wait_trial_job', 'cancel_trial_job', 'repeat_probe'])
    assert.equal(readOnlyTool(name), false)
  for (const name of ['list_plugins', 'inspect_trial_execution', 'inspect_trial_job', 'acceptance_state', 'read_evaluation_file'])
    assert.equal(readOnlyTool(name), true)
  const host = input([tool('save_knowledge'), tool('list_plugins', { items: [] })])
  const nested = (name: string) => dispatchTool(host, { kind: 'tool', name, args: {}, scripted: true })
  await assert.rejects(nested('save_knowledge'), /无效/)
  await assert.rejects(nested('read_evaluation_file'), /无效/)
  assert.deepEqual(JSON.parse((await nested('list_plugins')).output), { items: [] })
})

test('scripts cannot trigger a reserved trial, read grading details or submit an assessment', async () => {
  const calls: string[] = []
  const tools = ['inspect_records', 'repeat_probe', 'submit_assessment'].map(name => ({
    ...tool(name), async execute() { calls.push(name); return { ok: true } },
  }))
  const host = input(tools, true)
  for (const { name } of tools) {
    const args = name === 'inspect_records' ? { sections: ['answer', 'check'] } : {}
    await assert.rejects(dispatchTool(host, { kind: 'tool', scripted: true, name, args }), /无效/)
  }
  await assert.rejects(dispatchTool(host, { kind: 'tool', scripted: true, name: 'inspect_records',
    args: { sections: ['reference'] } }), /无效/)
  assert.deepEqual(calls, [])
  await dispatchTool(host, { kind: 'tool', scripted: true, name: 'inspect_records',
    args: { sections: ['input', 'answer', 'actions'] } })
  await dispatchTool(host, { kind: 'tool', name: 'repeat_probe', args: {} })
  assert.deepEqual(calls, ['inspect_records', 'repeat_probe'])
})

test('scripted inspections default to the three allowed sections without changing direct or summary reads', async () => {
  const host = input([{ ...tool('inspect_records'), async execute(args) { return args } }], true)
  const inspect = async (args: Record<string, unknown>, scripted = true) => JSON.parse(
    (await dispatchTool(host, { kind: 'tool', name: 'inspect_records', args, scripted })).output)
  const query = { cites: ['E1C'] }
  assert.deepEqual(await inspect(query), { ...query, sections: ['input', 'answer', 'actions'] })
  assert.deepEqual(await inspect({ ...query, sections: ['answer'] }), { ...query, sections: ['answer'] })
  assert.deepEqual(await inspect({ comparison: 1 }), { comparison: 1 })
  assert.deepEqual(await inspect(query, false), { cites: ['E1C'] })
  const grading = { ...query, sections: ['check', 'reference'] }
  await assert.rejects(inspect(grading), /无效/)
  assert.deepEqual(await inspect(grading, false), grading)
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
  const blocked = results.save('x', { ...payload, token: model.apiKey })
  assert.ok(isProtectedToolResult(blocked))
  assert.equal(isProtectedToolResult({ ...blocked }), false)
  assert.partialDeepStrictEqual(blocked, { withheld: true, saved: false, failedStep: 'x' })
  assert.match(blocked.error, /疑似凭据/)
  assert.doesNotMatch(JSON.stringify(blocked), /fixture-credential|输出不完整|小节|resultRef/)
  const invalid = results.save('x', { warning: 'unsupported\0value' })
  assert.ok(isProtectedToolResult(invalid))
  assert.match(invalid.error, /格式无效/)
  assert.doesNotMatch(invalid.error, /凭据|unsupported/)
  const protectedPage = results.save('prepare_trial', { detailsWithheld: true, missing: '部分明细含疑似凭据，已隐藏。',
    outcomes: [{ execution: 'x', reason: 'large'.repeat(2000) }] })
  assert.ok(protectedPage.resultRef)
  assert.match(protectedPage.missing, /疑似凭据/)
})

test('session-only pages and workspace files recheck the whole result after a credential change', async t => {
  const env = process.env
  t.after(() => { process.env = env })
  const results = plannerResults(t.signal, model.apiKey)
  const value = { text: 'ordinary page'.repeat(1000) + 'rotated-fixture-value' }
  const { resultRef } = results.save('read_source', value, undefined, false, 1)
  const sources = new Set([1])
  assert.ok(resultRef && results.permits(sources))
  assert.ok(results.workspaceBody(1))
  process.env = { ...env, HG_CUSTOMIZATION_SEARCH_API_KEY: 'rotated-fixture-value' }
  assert.equal(results.permits(sources), false)
  assert.equal(results.workspaceBody(1), undefined)
  assert.deepEqual(await results.recall.execute({}), { items: [] })
  assert.ok((await results.reader.execute({ resultRef, length: 40 }) as { error?: string }).error)
  process.env = env
  assert.equal(results.workspaceBody(1), modelJSON(value))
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

test('new project records can shift pages without invalidating a still visible observation', async t => {
  const records = new Records(':memory:')
  t.after(() => records.close())
  isolatedKnowledge(t, records)
  const current = run('active')
  const prior: Run = { ...current, id: 'previous', stage: 'unchanged' }
  records.put(current)
  records.put(prior)
  const active = plannerAccess(input([memoryTool(current, records), ...knowledgeTools(current, records)]),
    new Set(), () => true)
  const first = await call(active, 'recall_project')
  assert.equal(first.records[0].runId, prior.id)
  records.put({ ...prior, id: 'newer', updatedAt: 10 })
  active.checkAccess()
  records.put({ ...prior, stage: 'planning' })
  assert.throws(active.checkAccess, /知识权限/)
})

test('private method locations and result references expire with the acceptance workspace', async (t) => {
  const owner = run('owner')
  const space = workspace(owner)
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

const native = { skip: !process.env.HG_CUSTOMIZATION_PI_BIN && 'Set HG_CUSTOMIZATION_PI_BIN to the local Pi SDK executable' }
test('Pi sends a scoped native skill index, loads a tool on demand and retrieves the tail of a large result', native, async (t) => {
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
  const activity: string[] = []
  let done = false
  planning.tools.find((item) => item.name === 'finish')!.execute = async () => { done = true }
  await runSession({
    ...planning, signal: AbortSignal.timeout(30_000), isDone: () => done,
    onWorkspaceActivity(role, _text, trace) {
      assert.equal(role, 'planner')
      if (trace.state === 'completed') activity.push(trace.tool!)
    },
    model: { ...model, model: 'deepseek-flash', baseUrl: 'http://127.0.0.1:' + address.port + '/v1' },
  })
  assert.equal(requests.length, 5)
  assert.deepEqual(activity, ['tool_search', 'read_tool_result', 'codemode'])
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
  const pi = await import(resolveSdk())
  const names = ['prepare_trial', 'propose_candidate', 'read_candidate', 'read_knowledge', 'save_knowledge',
    'list_research_jobs', 'wait_research_job', 'cancel_research_job', 'compare_variant', 'bind_delivery_probe', 'finish',
    'inspect_trial_execution', 'diagnose_trial', 'inspect_trial_job', 'wait_trial_job', 'cancel_trial_job',
    'inspect_records', 'revise_knowledge']
  const loadout = plannerTools(pi, names.map((name) => ({ name })), 'finish', [
    { scope: 'project', id: 'skill-1', version: 1, title: '核对 <字段>' },
    { scope: 'evaluation', id: 'hidden', version: 1, title: 'private-title' },
  ])
  assert.match(loadout.instructions, /<available_skills>/)
  assert.match(loadout.instructions, /hg-method:\/\/project\/skill-1\/1\/SKILL.md/)
  assert.match(loadout.instructions, /核对 &lt;字段&gt;/)
  assert.match(loadout.instructions, /bind_delivery_probe [^\n]*重装复验/)
  assert.doesNotMatch(loadout.instructions, /private-title|hidden|\/home\/|\/tmp\//)
  const calls: string[] = []
  const code = [
    'const value = await tools.read_knowledge({})',
    'return {sum:value.count+2, writes:"save_knowledge" in tools, end:"finish" in tools,',
    'native:typeof process, http:typeof fetch, models:typeof models, names:ALL_TOOLS.map(t=>t.name)}',
  ].join('\n')
  const steps: [string, object][] = [
    ['tool_search', { query: 'save_knowledge', limit: 1 }],
    ['tool_search', { query: '消融实验', limit: 1 }],
    ['codemode', { code }],
    ['codemode', { code: 'await tools.save_knowledge({})' }],
    ['save_knowledge', {}],
    ['tool_search', { query: 'revise_knowledge', limit: 1 }],
    ['codemode', { code: 'await tools.revise_knowledge({})' }],
    ['codemode', { code: 'await tools.inspect_records({ sections: ["check"] })' }],
    ['codemode', { code: 'await tools.inspect_records({ sections: ["answer"] })' }],
    ['revise_knowledge', {}],
    ['propose_candidate', {}],
    ['inspect_trial_execution', {}],
    ['prepare_trial', {}],
    ['finish', {}],
  ]
  const declared: string[][] = []
  const results: string[] = []
  const server = createServer(async (req, res) => {
    let text = ''
    for await (const chunk of req) text += chunk
    const body = JSON.parse(text)
    const step = steps[declared.length]
    if (!step) return res.writeHead(400).end()
    const [name, args] = step
    declared.push(body.tools.map((t: { function: { name: string } }) => t.function.name))
    results.push(body.messages.at(-1).content)
    const call = { index: 0, id: 'call_' + declared.length, type: 'function', function: { name, arguments: JSON.stringify(args) } }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.end('data: ' + JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [call] },
      finish_reason: 'tool_calls' }] }) + '\n\ndata: [DONE]\n\n')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  await runSession({
    ...input(), signal: AbortSignal.timeout(30_000), isDone: () => calls.includes('finish'),
    model: { ...model, baseUrl: 'http://127.0.0.1:' + address.port + '/v1' },
    tools: names.map(name => ({
      ...tool(name), async execute() {
        calls.push(name)
        if (name === 'prepare_trial') return { job: { id: 'trial', stepId: 'public' } }
        return { count: 9 }
      },
    })),
  })
  assert.ok(declared[1].includes('save_knowledge'))
  assert.ok(declared[2].includes('compare_variant'))
  const output = results[3]
  assert.match(output, /"sum":\s*11/)
  assert.match(output, /"writes":\s*false/)
  assert.match(output, /"end":\s*false/)
  for (const key of ['native', 'http', 'models']) assert.match(output, new RegExp('"' + key + '":\\s*"undefined"'))
  assert.doesNotMatch(output, /save_knowledge|finish|compare_variant|propose_candidate|tool_search/)
  assert.deepEqual(calls, ['read_knowledge', 'save_knowledge', 'inspect_records', 'revise_knowledge',
    'propose_candidate', 'inspect_trial_execution', 'prepare_trial', 'finish'])
  assert.ok(!declared[10].includes('bind_delivery_probe'))
  assert.ok(declared[11].includes('bind_delivery_probe'))
  assert.ok(['diagnose_trial', 'inspect_trial_job', 'wait_trial_job', 'cancel_trial_job'].every(name => declared.at(-1)!.includes(name)))
  assert.ok(!declared.at(-1)!.includes('cancel_research_job'))
  assert.ok(loadout.scriptable.includes('inspect_trial_job'))
  for (const name of ['diagnose_trial', 'wait_trial_job', 'cancel_trial_job', 'revise_knowledge', 'bind_delivery_probe'])
    assert.ok(!loadout.scriptable.includes(name))
  assert.ok(loadout.next('analyze_python', { job: { id: 'job' } }).includes('cancel_research_job'))
})

test('paged trial results preserve scope warnings for direct and background work', () => {
  const results = plannerResults(new AbortController().signal, model.apiKey)
  const item = { scopeLimits: [{ kind: 'contrast', meaning: '不能区分两种方法' }], answer: 'x'.repeat(18000) }
  for (const [tool, result] of Object.entries({
    add_probe: item,
    check_candidate: { extra: [item] },
    prepare_trial: item,
    wait_trial_job: { result: { cases: [item] } },
    inspect_trial_job: { job: { outcomes: [item] } },
    inspect_trial_execution: { outcomes: [item] },
    cancel_trial_job: { result: item },
  })) {
    const brief = results.save(tool, result)
    assert.ok(brief.resultRef)
    assert.deepEqual(brief.scopeLimits.reasons, ['不能区分两种方法'])
    assert.equal(brief.answer, undefined)
  }
})
