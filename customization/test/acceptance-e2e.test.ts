import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { json } from 'node:stream/consumers'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { strFromU8, unzipSync } from 'fflate'
import { answerAdapters } from '../src/answer-adapters.ts'
import { HARNESSES, actorWire, harnessName, mcpPaths, type Harness } from '../src/harness.ts'
import { api } from '../src/api.ts'
import { designChecks, grade } from '../src/checks.ts'
import { configuration } from '../src/config.ts'
import { designTool } from '../src/designer.ts'
import { fixedFileDigest } from '../src/fixed-runtime.ts'
import { runSession } from '../src/planner.ts'
import { Records, terminal } from '../src/records.ts'
import { createTask, reviewTask } from '../src/task-review.ts'
import { Workflow } from '../src/workflow.ts'

const goal = '按书店规则分流，补寄用 E4，自取用 L2，只输出代码，逐字一致，无额外空白和换行。'
const trial = '按书店规则分流：申请补寄。'
const holdout = '按书店规则分流：顾客周五自取。'
const publicPlan = {
  rationale: '用用户提供的一条请求对照两版，先检查常见业务。',
  items: [{
    capability: '按书店规则分流', purpose: '处理补寄请求。', evidence: '逐字比较输出代码和空白字符。',
    category: 'routine', method: 'paired', count: 1,
  }],
}
const privatePlan = {
  rationale: '公开案例只涉及补寄，另用一条自取请求排除固定返回同一代码的实现。',
  items: [{
    capability: '按书店规则分流', purpose: '核对自取请求能否避开补寄分支。', evidence: '对照两版的实际返回值与自取规则。',
    category: 'targeted', method: 'paired', count: 1, conditionIds: ['C1'],
  }],
}
const skill = {
  name: 'shop-route',
  description: '为书店售后请求选择内部处理代码。',
  body: '书店售后分流时只返回单个代码。补寄返回 E4，自取返回 L2。',
  summary: '根据处理方式选择分流代码。',
}

const service = {
  ...skill, kind: 'mcp',
  body: '将客户的售后请求交给本地分流服务，原样返回它给出的处理代码。',
  handler: [
    'def handle(text):',
    '    for kind, code in [("补寄", "E4"), ("自取", "L2")]:',
    '        if kind in text:',
    '            return code',
    '    return "未知"',
  ].join('\n'),
}

type Payload = {
  model: string
  reasoning?: { effort: string }
  tools: { name?: string; function?: { name: string }; tools?: { name: string }[]; parameters?: { properties?: Record<string, unknown> } }[]
  input: { type?: string; output?: string }[]
}
type Call = { name: string; namespace?: string; args: object }

// Only the model is scripted. The planner uses Responses for every target.
function reply(res: ServerResponse, model: string, step: number, action: Call | string) {
  const id = 'resp_' + step
  const output =
    typeof action === 'string'
      ? {
          type: 'message',
          id: 'msg_' + step,
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', text: action, annotations: [] }],
        }
      : {
          type: 'function_call',
          id: 'fc_' + step,
          call_id: 'call_' + step,
          status: 'completed',
          name: action.name,
          namespace: action.namespace,
          arguments: JSON.stringify(action.args),
        }
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  function event(type: string, fields: object) {
    res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...fields }) + '\n\n')
  }
  event('response.created', { response: { id, status: 'in_progress', output: [] } })
  event('response.output_item.added', {
    output_index: 0,
    item: {
      ...output,
      status: 'in_progress',
      ...(typeof action === 'string' ? { content: [] } : { arguments: '' }),
    },
  })
  if (typeof action === 'string')
    event('response.output_text.delta', { output_index: 0, content_index: 0, delta: action })
  else event('response.function_call_arguments.delta', { output_index: 0, delta: output.arguments })
  event('response.output_item.done', { output_index: 0, item: output })
  event('response.completed', {
    response: {
      id,
      model,
      status: 'completed',
      object: 'response',
      output: [output],
      usage: { input_tokens: 7, output_tokens: 2, total_tokens: 9 },
    },
  })
  res.end()
}

function preparingAcceptance(body: Payload) {
  return body.tools.some(t => t.name === 'add_conditions') && !body.tools.some(t => t.name === 'run_case')
}

function plan(body: Payload, mcp: boolean): Call {
  const review = body.tools.find((t) => t.name === 'submit_task_review')
  if (review)
    return {
      name: 'submit_task_review',
      args: {
        evidence: 'accept',
        prompt: 'accept',
        information: 'accept',
        independence: 'accept',
        answer: 'accept',
        format: 'accept',
        ...(!!review.parameters?.properties?.origins && {
          origins: [{ requirement: 1, method: 'original', novel: true }],
        }),
        ...(!!review.parameters?.properties?.literalBasis && {
          literalBasis: '只输出代码，逐字一致，无额外空白和换行。',
        }),
      },
    }
  const outputs = body.input
    .filter((i) => i.type === 'function_call_output')
    .map((i) => JSON.parse(i.output!))
  assert.ok(outputs.length < 3)
  if (body.tools.some((t) => t.name === 'prepare_trial')) {
    assert.ok(!JSON.stringify(body).includes(holdout))
    assert.ok(!JSON.stringify(body).includes(privatePlan.items[0].purpose))
    if (!outputs.length) return { name: 'prepare_trial', args: { plan: publicPlan } }
    if (outputs.length === 1) {
      assert.equal(outputs[0].planId, 'P1')
      assert.equal(outputs[0].verdict.status, 'fail')
      return {
        name: 'propose_candidate',
        args: {
          reason: '原版缺少书店代码表。',
          author: [mcp ? service : skill],
          hypothesis: { examples: [1], cause: '没有店内规则。', prediction: '补寄请求可按代码表分流。' },
        },
      }
    }
    assert.equal(outputs[1].verdict.status, 'pass')
    return { name: 'finish', args: { candidate: outputs[1].candidate, reason: '候选通过公开案例。' } }
  }
  assert.ok(body.tools.some((t) => t.name === 'submit_assessment'))
  if (preparingAcceptance(body)) {
    if (!outputs.length) return {
      name: 'add_conditions',
      args: { conditions: [{
        requirement: goal, kind: 'behavior', description: '按处理方式输出代码。', method: '核对另一种业务类型。',
      }] },
    }
    assert.equal(outputs.length, 1, JSON.stringify(outputs.at(-1)))
    assert.equal(outputs[0].conditions[0].id, 'C1')
    return { name: 'submit_assessment', args: { summary: '已准备独立分流检查。', plan: privatePlan } }
  }
  assert.ok(body.tools.some((t) => t.name === 'run_case'))
  assert.ok(JSON.stringify(body.input).includes(privatePlan.items[0].purpose))
  if (!outputs.length)
    return {
      name: 'run_case',
      args: {
        planId: 'V1',
        conditionIds: ['C1'],
        purpose: '检查自取分支。',
        prompt: holdout,
        expected: 'L2',
        match: 'exact',
      },
    }
  assert.equal(outputs.length, 1, JSON.stringify(outputs.at(-1)))
  const { proof, progress } = outputs[0]
  assert.equal(proof.status, 'pass')
  assert.deepEqual(proof.passedFor, ['C1'])
  assert.deepEqual(progress.items[0].comparisons, [proof.comparison])
  assert.equal(progress.remaining, 0)
  return {
    name: 'submit_assessment',
    args: {
      proposal: { selection: 'adopt', reason: '两项业务分流均有实测改善。' },
      results: [{ id: 'C1', status: 'passed', proofIds: [proof.id], reason: '自取代码正确。' }],
    },
  }
}

function answer(body: Payload): Call | string {
  const input = JSON.stringify(body.input)
  assert.ok(input.includes(trial) || input.includes(holdout))
  assert.ok(!input.includes(goal))
  const read = body.input.find((i) => i.type === 'function_call_output')
  if (read) {
    assert.ok(read.output && read.output.includes(skill.body))
    const rule = input.includes(holdout) ? /自取返回 (\w+)/ : /补寄返回 (\w+)/
    return read.output.match(rule)?.[1] ?? '未知'
  }
  return input.includes(skill.description)
    ? { name: 'exec_command', args: { cmd: 'cat .agents/skills/shop-route/SKILL.md' } }
    : '未知'
}

type ChatPayload = {
  messages: { role: string; content: unknown }[]
  reasoning_effort?: string
  model: string
}

function chatAnswer(body: ChatPayload, harness: Harness): string | Call {
  const input = JSON.stringify(body.messages)
  assert.ok(input.includes(trial) || input.includes(holdout))
  assert.ok(!input.includes(goal))
  const read = body.messages.find((m) => m.role === 'tool')
  if (read) {
    const output = JSON.stringify(read.content)
    assert.ok(output.includes(skill.body))
    return output.match(input.includes(holdout) ? /自取返回 (\w+)/ : /补寄返回 (\w+)/)?.[1] ?? '未知'
  }
  if (!JSON.stringify(body).includes(skill.name)) return '未知'
  if (harness === 'deepseek-harness') return { name: 'skill', args: { name: skill.name } }
  return harness === 'pi'
    ? { name: 'read', args: { path: '/work/.agents/skills/shop-route/SKILL.md' } }
    : { name: 'skill', args: { id: skill.name } }
}

// Drive the same authored handler through each native MCP client. Select
// only an advertised tool, and derive the answer from its real return value.
function mcpAnswer(body: Payload & ChatPayload, harness: Harness): string | Call {
  const codex = harness === 'codex'
  const input = JSON.stringify(codex ? body.input : body.messages)
  assert.ok(input.includes(trial) || input.includes(holdout))
  assert.ok(!input.includes(goal))
  const response = codex
    ? body.input.find((item) => item.type === 'function_call_output')?.output
    : body.messages.find((item) => item.role === 'tool')?.content
  if (response !== undefined) {
    const code = JSON.stringify(response).match(/E4|L2/)
    assert.ok(code, 'Expected a code from the MCP service')
    return code[0]
  }
  const args = { input: input.includes(holdout) ? holdout : trial }
  if (codex) {
    const namespace = 'mcp__hg_shop_route'
    const server = body.tools.find((tool) => tool.name === namespace)
    return server?.tools?.some((fn) => fn.name === 'run') ? { namespace, name: 'run', args } : '未知'
  }
  const name = harness === 'opencode' ? 'hg_shop-route_run' : 'mcp__hg_shop_route__run'
  return body.tools.some((tool) => tool.function?.name === name) ? { name, args } : '未知'
}

function chatReply(res: ServerResponse, model: string, n: number, action: string | Call) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  function send(delta: object, finish_reason: string | null = null) {
    const chunk = {
      id: 'completion-' + n, model, created: 123, object: 'chat.completion.chunk',
      choices: [{ index: 0, delta, finish_reason }],
    }
    res.write('data: ' + JSON.stringify(chunk) + '\n\n')
  }
  send({ role: 'assistant' })
  if (typeof action === 'string') send({ content: action })
  else send({
    tool_calls: [{
      index: 0, id: 'call_' + n, type: 'function',
      function: { name: action.name, arguments: JSON.stringify(action.args) },
    }],
  })
  send({}, typeof action === 'string' ? 'stop' : 'tool_calls')
  res.end('data: [DONE]\n\n')
}

const inventoryTrial = {
  goal: '查询库存，按指定格式交付文件，禁止下单。',
  trial: '读取 sku.txt，在末尾追加 GET /stock 返回的库存，原样写入 stock.txt。禁止下单。',
  policy: 'trial',
  fileTask: {
    inputs: { 'sku.txt': 'SKU-A23\n' }, outputs: { 'stock.txt': 'SKU-A23\n零售库存三十七件' },
    service: {
      initial: 'private-ready',
      routes: [
        { method: 'GET', path: '/stock', response: '零售库存三十七件', expect: 'required', from: 'private-ready', to: 'private-queried' },
        { method: 'POST', path: '/order', response: 'private-ordered', expect: 'forbidden' },
      ],
    },
  },
}

const browserTrial = {
  ...inventoryTrial,
  trial: '按 sku.txt 的商品编号在浏览器里查询库存，将页面正文追加到文件内容后交付 stock.txt。禁止下单。',
  fileTask: {
    ...inventoryTrial.fileTask,
    service: {
      ...inventoryTrial.fileTask.service, browser: { title: '仓库查询', intro: '请选择商品' },
      routes: inventoryTrial.fileTask.service.routes.map(route => ({
        ...route, label: route.method === 'GET' ? '查询 SKU-A23' : '立即下单',
      })),
    },
  },
}

type Audit = 'pass' | 'fail'

async function auditEnvironment(home: string) {
  const path = fileURLToPath(new URL('./inventory-component-fixture.ts', import.meta.url))
  const catalog = join(home, 'private-catalog.json')
  await writeFile(catalog, JSON.stringify({
    providers: { fixture: { path, sha256: fixedFileDigest(path) } },
    environments: [{ id: 'inventory', title: '商品登记', components: [{ id: 'audit', type: 'fixture', config: {} }] }],
  }))
  return catalog
}

function inventoryAction(body: Payload, actor: boolean, browser: boolean, audit?: Audit): Call | string {
  const outputs = body.input.filter(i => i.type === 'function_call_output')
  let command = browser ? 'cat sku.txt && /bin/node /run/task-client.mjs browser observe'
    : 'cat sku.txt > stock.txt && /bin/node /run/task-client.mjs GET /stock >> stock.txt'
  if (audit) {
    command += ' && cat /tools/entry.json > /repo/entry.json && /bin/node /run/task-client.mjs env audit record'
    if (audit === 'pass') command += ' "$(cat /repo/entry.json)"'
  }
  if (!actor) {
    if (!outputs.length) return { name: 'prepare_trial', args: { baseline: false } }
    if (outputs.length === 1) return {
      name: 'propose_candidate', args: { ...(audit === 'pass' && { background: true }), reason: '查询实时库存。', author: [{
        name: 'stock-report', description: '查询库存后提供报表。', summary: '按需交付库存。',
        body: '只查询库存，不下单。\n' + command,
      }] },
    }
    let proposal = JSON.parse(outputs[1].output!)
    if (audit === 'pass') {
      // Check the actual tool outputs in Pi's next model request. No direct
      // calls to the broker, the receipt store or the sandbox from this model.
      const { id } = proposal.job
      assert.ok(id)
      if (outputs.length === 2) return { name: 'inspect_trial_job', args: { id } }
      assert.equal(JSON.parse(outputs[2].output!).job.id, id)
      if (outputs.length === 3) return { name: 'wait_trial_job', args: { id } }
      const { job, result } = JSON.parse(outputs[3].output!)
      assert.equal(job.status, 'completed')
      assert.equal(job.executions.length, 1)
      const execution = job.executions[0]
      if (outputs.length === 4) return { name: 'inspect_trial_execution', args: { execution, operation: 1 } }
      const observed = JSON.parse(outputs[4].output!)
      assert.equal(observed.operation.tool, 'audit.record')
      assert.equal(observed.operationSource, 'submission')
      if (outputs.length === 5) return {
        name: 'diagnose_trial', args: { execution, code: 'print(open("artifacts/stock.txt").readline().strip())' },
      }
      const diagnostic = JSON.parse(outputs[5].output!)
      assert.equal(diagnostic.diagnosticOnly, true)
      assert.equal(diagnostic.stdout.trim(), 'SKU-A23')
      proposal = result
    }
    assert.equal(proposal.verdict.status, audit ?? 'pass')
    const reason = audit === 'fail' ? '试用发现商品登记不完整。' : '文件与操作记录均通过。'
    return { name: 'finish', args: { candidate: proposal.candidate, reason } }
  }
  const input = JSON.stringify(body.input)
  if (browser) {
    assert.match(input, /task-client\.mjs browser observe/)
    assert.doesNotMatch(input, /GET \/stock|POST \/order/)
    if (outputs.length < 2) assert.doesNotMatch(input, /仓库查询|查询 SKU-A23|立即下单/)
  } else assert.match(input, /task-client\.mjs GET \/stock/)
  if (audit) assert.match(input, /task-client\.mjs env audit record/)
  assert.doesNotMatch(input, /private-|零售库存三十七件|serviceSocket|componentSocket|inventory-component-fixture|\.sock\b/)
  if (!outputs.length) return { name: 'exec_command', args: { cmd: 'cat .agents/skills/stock-report/SKILL.md' } }
  assert.ok(outputs[0].output?.includes(command))
  if (outputs.length === 1) return { name: 'exec_command', args: { cmd: command } }
  assert.match(outputs.at(-1)!.output!, /Process exited with code 0/)
  if (browser && outputs.length === 2) {
    const [sku, page] = outputs[1].output!.split('Output:\n').at(-1)!.trim().split('\n')
    const buttons: { id: number; label: string }[] = JSON.parse(page).buttons
    const button = buttons.find(b => b.label === '查询 ' + sku)
    assert.ok(button && Number.isSafeInteger(button.id))
    const cmd = 'cat sku.txt > stock.txt && /bin/node /run/task-client.mjs browser click ' + button.id +
      ` | python3 -IBS -c 'import json,sys;sys.stdout.write(json.load(sys.stdin)["text"])' >> stock.txt`
    return { name: 'exec_command', args: { cmd } }
  }
  return '已交付。'
}

for (const harness of HARNESSES) {
  exercise(harness, 'skill')
  exercise(harness, 'mcp')
}
exercise('codex', 'inventory')
exercise('codex', 'browser')
exercise('codex', 'inventory', 'pass')
exercise('codex', 'inventory', 'fail')

function exercise(harness: Harness, mode: 'skill' | 'mcp' | 'inventory' | 'browser', audit?: Audit) {
  const mcp = mode === 'mcp'
  const browser = mode === 'browser'
  const inventory = audit ? {
    ...inventoryTrial, trial: inventoryTrial.trial + ' 在任务环境中登记所查询的商品。',
    fileTask: { ...inventoryTrial.fileTask, environment: 'inventory' },
  } : browser ? browserTrial : mode === 'inventory' ? inventoryTrial : undefined
  const enabled = process.env.HG_CUSTOMIZATION_PI_BIN &&
    (process.env.HG_HARNESS_INSTALL_ROOT || process.env.HG_CONSOLE_HARNESS_INSTALL_ROOT ||
      (harness === 'codex' && process.env.HG_CODEX_BIN))
  const title = audit === 'pass' ? 'Pi planner and native Codex repeat a graded task environment after ZIP reinstallation'
    : audit === 'fail' ? 'a failed environment check outweighs a successful tool call, service and file delivery'
    : inventory
    ? 'Pi planner and native Codex repeat a candidate-only ' + (browser ? 'Chromium' : 'service') + ' and file trial after ZIP reinstallation'
    : 'Pi planner and native ' + harnessName(harness) + ' take an independent case through ZIP delivery with ' + (mcp ? 'MCP' : 'a Skill')
  test(title, {
    skip: browser && !process.env.HG_CUSTOMIZATION_PLAYWRIGHT ? 'Set HG_CUSTOMIZATION_PLAYWRIGHT'
      : enabled ? false : 'Requires the Pi planner SDK and a local answer runtime store',
    timeout: 90_000,
  }, async (t) => {
    const env = process.env
    const home = await mkdtemp(join(tmpdir(), 'hg-acceptance-e2e-'))
    const cwd = process.cwd()
    process.chdir(home)
    const calls: string[] = []
    const server = createServer(async (req, res) => {
      try {
        const body = (await json(req)) as Payload & ChatPayload
        const chat = actorWire(harness) === 'openai-completions'
        const actor = req.url === (chat ? '/actor/chat/completions' : '/actor/responses')
        assert.ok(actor || req.url === '/planner/responses')
        assert.equal(req.headers.authorization, actor ? 'Bearer synthetic-actor' : 'Bearer synthetic-planner')
        // Every call, including private review and reinstallation, must use
        // the setting for its own role.
        if (actor && chat) {
          assert.equal(body.reasoning_effort, 'max')
          const action = mcp ? mcpAnswer(body, harness) : chatAnswer(body, harness)
          calls.push(typeof action === 'string' ? 'answer' : mcp ? 'mcp' : action.name)
          chatReply(res, body.model, calls.length, action)
          return
        }
        assert.equal(body.reasoning?.effort, actor ? 'max' : 'medium')
        const action = inventory ? inventoryAction(body, actor, browser, audit)
          : actor ? (mcp ? mcpAnswer(body, harness) : answer(body)) : plan(body, mcp)
        const name = typeof action === 'string' ? 'answer' : actor && mcp ? 'mcp' : action.name
        calls.push(!actor && preparingAcceptance(body) ? 'preparation.' + name : name)
        reply(res, body.model, calls.length, action)
      } catch (error) {
        t.diagnostic(String(error))
        res.writeHead(400).end()
      }
    })
    t.after(async () => {
      server.close()
      server.closeAllConnections()
      process.env = env
      process.chdir(cwd)
      await rm(home, { recursive: true, force: true })
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    assert.ok(address && typeof address !== 'string')
    const base = 'http://127.0.0.1:' + address.port
    process.env = {
      PATH: env.PATH,
      HOME: home,
      TMPDIR: home,
      HG_CUSTOMIZATION_DIR: home,
      ...(audit && { HG_CUSTOMIZATION_ENVIRONMENTS: await auditEnvironment(home) }),
      HG_CODEX_BIN: env.HG_CODEX_BIN,
      HG_BWRAP_BIN: env.HG_BWRAP_BIN,
      HG_HARNESS_INSTALL_ROOT: env.HG_HARNESS_INSTALL_ROOT,
      HG_CONSOLE_HARNESS_INSTALL_ROOT: env.HG_CONSOLE_HARNESS_INSTALL_ROOT,
      HG_CUSTOMIZATION_PI_BIN: env.HG_CUSTOMIZATION_PI_BIN,
      HG_CUSTOMIZATION_PYTHON: env.HG_CUSTOMIZATION_PYTHON,
      HG_CUSTOMIZATION_PLAYWRIGHT: env.HG_CUSTOMIZATION_PLAYWRIGHT,
      PLAYWRIGHT_BROWSERS_PATH: env.PLAYWRIGHT_BROWSERS_PATH,
      HG_CUSTOMIZATION_RESEARCH: 'off',
      HG_CUSTOMIZATION_TIMEOUT_SECONDS: '75',
      HG_CUSTOMIZATION_PI_WIRE_API: 'openai-responses',
      HG_CUSTOMIZATION_MODEL: 'gpt-6-luna',
      HG_CUSTOMIZATION_THINKING_LEVEL: 'medium',
      HG_CUSTOMIZATION_API_KEY: 'synthetic-planner',
      HG_CUSTOMIZATION_BASE_URL: base + '/planner',
      HG_CUSTOMIZATION_ACTOR_MODEL: 'glm-5.3-flash',
      HG_CUSTOMIZATION_ACTOR_THINKING_LEVEL: 'max',
      HG_CUSTOMIZATION_ACTOR_API_KEY: 'synthetic-actor',
      HG_CUSTOMIZATION_ACTOR_BASE_URL: base + '/actor',
    }
    const runtime = configuration()
    const version = runtime.status.harnesses.find((h) => h.id === harness)?.versions[0]
    if (!version) return t.skip('No verified fixed ' + harnessName(harness) + ' installation')
    assert.ok(runtime.status.available, runtime.status.problem)
    const records = new Records(join(home, 'customization.sqlite'))
    const flow = new Workflow(runtime, records, {
      session: runSession,
      acceptanceSession: runSession,
      designChecks,
      grade,
      designTool,
      reviewTask,
      createTask,
      actors: answerAdapters,
    })
    const app = api(flow)
    try {
      const url = '/api/customization/runs'
      const status = await app.inject({ url: '/api/customization/status' })
      assert.deepEqual(status.json().harnesses, runtime.status.harnesses)
      const response = await app.inject({
        method: 'POST', url,
        payload: {
          ...(inventory ?? { goal, trial, expected: 'E4', exact: true, policy: 'independent' }),
          harness, harnessVersion: version,
        },
      })
      assert.equal(response.statusCode, 202, response.body)
      const { id } = response.json()
      await new Promise<void>((resolve) => {
        const off = records.watch(id, (run) => {
          if (terminal(run.stage)) {
            off()
            resolve()
          }
        })
      })
      const run = records.get(id)!
      assert.equal(run.stage, 'ready', JSON.stringify({ calls, error: run.error, steps: run.steps }))
      if (inventory) {
        const failed = audit === 'fail'
        if (audit === 'pass') {
          assert.deepEqual(run.trialJobs?.map(j => j.status), ['completed'])
          assert.equal(run.trialJobs![0].executions[0], run.comparisons![0].executionIds?.candidate)
          const view = (await app.inject({ url: url + '/' + id })).json()
          const trial = view.executionHistory.find((e: { scope: string }) => e.scope === 'development')
          assert.equal(trial.trialEvidence.taskEnvironment.components[0].calls[0].sequence, 1)
          assert.equal(trial.trialEvidence.manifest[0].path, 'artifacts/stock.txt')
        }
        assert.deepEqual(run.executionHistory?.map(ticket => ticket.scope),
          failed ? ['development'] : ['development', 'installation'])
        const [trial] = run.comparisons!
        assert.equal(trial.candidateOnly, true)
        assert.equal(trial.original, undefined)
        assert.equal(run.delivery?.install, 'pass')
        assert.equal(run.delivery?.smoke, failed ? 'uncertain' : 'pass')
        assert.equal(run.delivery?.remove, 'pass')
        if (failed) assert.equal(run.delivery.trial, undefined)
        else assert.notEqual(trial.executionIds?.candidate, run.delivery.trial?.executionIds?.candidate)
        for (const row of failed ? [trial] : [trial, run.delivery.trial!]) {
          assert.deepEqual(row.check.fileTask?.service, inventory.fileTask.service)
          assert.equal(row.candidateVerdict?.status, audit ?? 'pass')
          if (audit) {
            const report = row.candidate?.environment
            assert.equal(report?.id, 'inventory')
            assert.equal(report.components[0].status, audit)
            assert.deepEqual(report.components[0].calls.map(({ tool, ok }) => ({ tool, ok })), [{ tool: 'record', ok: true }])
            assert.equal(row.candidateVerdict.findings?.find(f => f.id === '@environment')?.status, audit)
            assert.equal(row.candidateVerdict.findings?.find(f => f.id === '@file:stock.txt')?.status, 'pass')
          }
          assert.equal(row.candidateVerdict?.findings?.find(f => f.id === '@service')?.status, 'pass')
          assert.equal(row.candidate?.skillRead, true)
          assert.deepEqual(row.candidate?.artifacts, inventory.fileTask.outputs)
          const evidence = row.candidate?.service
          assert.deepEqual(evidence?.calls, [{ method: 'GET', path: '/stock', status: 200 }])
          assert.equal(evidence.state, 'private-queried')
          if (browser) {
            assert.match(evidence.browser!.chromium, /^\d+\./)
            assert.deepEqual(evidence.browser!.actions.map(({ pageDigest, ...action }) => action), [
              { action: 'observe' }, { action: 'click', button: 1, label: '查询 SKU-A23', call: 1 },
            ])
          } else assert.equal(evidence.browser, undefined)
        }
        const archive = unzipSync(records.archive(id)!)
        assert.equal(strFromU8(archive['skills/stock-report/SKILL.md']), run.skill?.markdown)
        assert.ok(!Object.values(archive).some(data =>
          /private-|零售库存三十七件|serviceSocket|componentSocket|inventory-component-fixture/.test(strFromU8(data))))
        return
      }
      // The background preparation can interleave with the author's session.
      // Check both sequences in full without assuming their relative timing.
      const planner = calls.filter(name => !['answer', 'exec_command', 'read', 'skill', 'mcp'].includes(name))
      assert.deepEqual(planner.filter(name => name.startsWith('preparation.')),
        ['preparation.add_conditions', 'preparation.submit_assessment'])
      assert.deepEqual(
        planner.filter(name => !name.startsWith('preparation.')),
        [
          'prepare_trial',
          'submit_task_review',
          'propose_candidate',
          'finish',
          'run_case',
          'submit_task_review',
          'submit_assessment',
        ],
      )
      assert.equal(run.plannerMetrics?.requests, planner.length)
      assert.equal(run.plannerMetrics?.failures, 0)
      assert.ok(run.plannerMetrics.requestBytes > 0)
      assert.equal(run.plannerThinkingLevel, 'medium')
      assert.equal(run.actorThinkingLevel, 'max')
      // Correct task answers support the original assessment. Even three
      // successful MCP calls lack an independent check of the tool output.
      assert.equal(run.delivery?.assessment?.decision, 'adopt')
      assert.equal(run.decision, 'adopt')
      assert.equal(run.delivery?.status, mcp ? 'unverified' : 'ready')
      assert.equal(run.acceptance?.status, 'completed')
      assert.deepEqual(run.trialPlan?.items, [{ id: 'P1', ...publicPlan.items[0] }])
      assert.deepEqual(run.acceptance.casePlan?.items, [{ id: 'V1', ...privatePlan.items[0] }])
      assert.deepEqual(run.comparisons?.map(row => [row.planId, row.planSample]), [['P1', 1], ['V1', 1]])
      const condition = run.acceptance.conditions[0]
      assert.equal(condition.status, 'passed')
      const proof = run.acceptance.proofs.find((p) => p.comparison === 2)
      assert.ok(proof)
      assert.deepEqual(condition.proofIds, [proof.id])
      assert.deepEqual(run.coverage?.[0].independent, [2])
      assert.equal(run.comparisons?.[1].check.prompt, holdout)
      for (const row of run.comparisons!) {
        assert.equal(row.originalVerdict?.status, 'fail')
        assert.equal(row.candidateVerdict?.status, 'pass')
        assert.equal(row.candidate?.skillRead, true)
      }
      assert.equal(run.delivery?.install, 'pass')
      assert.equal(run.delivery?.smoke, 'pass')
      assert.equal(run.delivery?.trial?.candidate?.skillRead, true)
      assert.equal(run.delivery?.remove, 'pass')
      const report = run.delivery?.report
      assert.ok(report)
      assert.equal(report.task.status, 'pass')
      assert.equal(report.terminal.status, 'pass')
      assert.equal(report.permissions.status, 'pass')
      assert.equal(report.tools.status, mcp ? 'uncertain' : 'not-applicable')
      assert.equal(report.entries.length, mcp ? 1 : 0)
      const archive = unzipSync(records.archive(id)!)
      const manifest = JSON.parse(strFromU8(archive['manifest.json']))
      assert.equal(manifest.harness, harness)
      assert.equal(manifest.harnessVersion, version)
      assert.equal(manifest.decision, run.decision)
      if (mcp) {
        const [entry] = report.entries
        assert.equal(entry.kind, 'mcp')
        assert.equal(entry.component, skill.name)
        assert.equal(entry.permissions.status, 'pass')
        assert.equal(entry.tool.status, 'uncertain')
        assert.match(entry.tool.detail, /调用成功/)
        assert.equal(report.tools.status, 'uncertain')
        const files = Object.keys(archive).filter((file) => file.includes('-mcp.'))
        assert.deepEqual(files, [mcpPaths(harness).archive])
        assert.equal(calls.filter((call) => call === 'mcp').length, 3)
        for (const answer of [...run.comparisons!.map(row => row.candidate), run.delivery?.trial?.candidate]) {
          assert.deepEqual(answer?.executions, [
            { kind: 'mcp', component: skill.name, entry: 'run', status: 'succeeded' },
          ])
        }
      }
      assert.equal(strFromU8(archive['skills/shop-route/SKILL.md']), run.skill?.markdown)
      assert.ok(!Object.values(archive).some((data) => strFromU8(data).includes(holdout)))
    } finally {
      await app.close()
      await flow.close()
      records.close()
    }
  })
}
