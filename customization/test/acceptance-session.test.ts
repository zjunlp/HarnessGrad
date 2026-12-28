import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { json } from 'node:stream/consumers'
import { test, type TestContext } from 'node:test'
import type { ActivityTrace, Run } from '../contract.ts'
import { currentActivity } from '../src/activity.ts'
import { Records } from '../src/records.ts'
import { verifyAcceptance } from '../src/acceptance.ts'
import { evaluateAnswers, prepareGrading } from '../src/evaluation/engine.ts'
import { runSession } from '../src/planner.ts'
import { plannerSession } from '../src/planner-checkpoint.ts'
import { reviewLibrary } from '../src/research-review.ts'
import { reviewTask } from '../src/task-review.ts'
import { requirementLink } from '../src/protocol.ts'

const realPi = {
  skip: process.env.HG_CUSTOMIZATION_PI_BIN ? false : 'Set HG_CUSTOMIZATION_PI_BIN to the local Pi SDK executable',
}
const goal = '输出编号时保留前导零。'
const abstain = { findings: [], limitations: ['独立验收尚未确认编号格式达标。'], disputes: [] }
const condition = {
  requirement: goal,
  description: '前导零个数与输入一致。',
  scope: 'required', kind: 'behavior',
  method: '用含多个前导零的编号逐字核对输出。',
}
const purpose = '编号以多个零开头。'
type Payload = {
  tools: { type: string; name?: string; strict?: boolean; parameters?: { required: string[] } }[]
  include?: string[]
  input: { type?: string; call_id?: string; output?: string }[]
}
type Call = { name: string; args: Record<string, unknown> | ((body: Payload) => object) }

function response(index: number, name: string, args: object) {
  const start = { id: 'resp_' + index, status: 'in_progress', output: [] }
  const call = {
    type: 'function_call',
    id: 'fc_' + index,
    call_id: 'call_' + index,
    name,
    arguments: JSON.stringify(args),
    status: 'completed',
  }
  const events = [
    { type: 'response.created', response: start },
    {
      type: 'response.output_item.added',
      output_index: 0,
      item: { ...call, status: 'in_progress', arguments: '' },
    },
    { type: 'response.function_call_arguments.delta', output_index: 0, delta: call.arguments },
    { type: 'response.output_item.done', output_index: 0, item: call },
    { type: 'response.completed', response: { ...start, status: 'completed', output: [call] } },
  ]
  return events.map((event) => 'data: ' + JSON.stringify(event) + '\n\n').join('') + 'data: [DONE]\n\n'
}

async function loopback(t: TestContext, calls: Call[]) {
  const apiKey = 'synthetic-loopback-key'
  const bodies: Payload[] = []
  const server = createServer(async (req, res) => {
    const index = bodies.length
    const call = calls[index]
    if (!call || req.url !== '/v1/responses' || req.headers.authorization !== 'Bearer ' + apiKey)
      return res.writeHead(403).end()
    let stream: string
    try {
      const body = (await json(req)) as Payload
      bodies.push(body)
      const args = typeof call.args === 'function' ? call.args(body) : call.args
      stream = response(index, call.name, args)
    } catch (error) {
      t.diagnostic(String(error))
      return res.writeHead(400).end()
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.end(stream)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.close()
    server.closeAllConnections()
  })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const model = {
    apiKey,
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    model: 'gpt-6-luna',
    wireApi: 'openai-responses' as const,
  }
  const dir = await mkdtemp(join(tmpdir(), 'hg-acceptance-session-'))
  const env = process.env
  process.env = {
    HG_CUSTOMIZATION_DIR: dir,
    TMPDIR: dir,
    HG_CUSTOMIZATION_PI_BIN: env.HG_CUSTOMIZATION_PI_BIN,
    HG_CUSTOMIZATION_SEARCH_PROVIDER: 'native',
    HG_CUSTOMIZATION_BASE_URL: model.baseUrl,
    HG_CUSTOMIZATION_MODEL: model.model,
    HG_CUSTOMIZATION_PI_WIRE_API: model.wireApi,
    HG_CUSTOMIZATION_API_KEY: apiKey,
  }
  t.after(async () => {
    process.env = env
    await rm(dir, { recursive: true, force: true })
  })
  const run: Run = {
    id: 'example',
    title: 'example',
    createdAt: 0,
    updatedAt: 0,
    stage: 'planning',
    mode: 'offline',
    planner: model.model,
    actor: 'fixture',
    harnessVersion: '1',
    activities: [],
    deliveryReview: true,
    goal,
  }
  const request = { model, signal: AbortSignal.timeout(30_000) }
  return { bodies, ctx: { run, request, session: runSession, log: () => {} } }
}

function checkAcceptanceTurns(bodies: Payload[], calls: Call[]) {
  assert.equal(bodies.length, calls.length)
  for (const [index, body] of bodies.entries()) {
    assert.ok(body.tools.every((tool) => tool.type === 'function' && tool.strict === false))
    assert.ok(body.tools.some((tool) => tool.name === calls[index].name))
    assert.ok(!body.include?.includes('web_search_call.action.sources'))
    assert.ok(!('enable_search' in body || 'web_search_options' in body || 'search_options' in body))
  }
}

function toolResult(body: Payload, index: number) {
  const result = body.input.at(-1)!
  assert.equal(result.type, 'function_call_output')
  assert.equal(result.call_id, 'call_' + index)
  assert.ok(result.output)
  return JSON.parse(result.output)
}

test('real field review keeps a rejected calculation separate from a completed Pi script', realPi, async t => {
  const calls = [
    { name: 'submit_assessment', args: { focus: '编号', disconfirm: '前导零遗漏', paired: false, rationale: '先查文件' } },
    { name: 'recompute_records', args: { code: 'print("private-inline")' } },
    { name: 'tool_search', args: { query: 'read_calculation', limit: 1 } },
    { name: 'read_calculation', args: { index: 1 } },
    { name: 'codemode', args: { code: 'return "private-result"' } },
    { name: 'probe_script', args: { component: 'sample', path: 'scripts/main.py', publicInput: 'private-cite' } },
    { name: 'acceptance_state', args: {} },
    { name: 'submit_assessment', args: { text: '没有可用答卷。' } },
  ]
  const { ctx, bodies } = await loopback(t, calls)
  const { run } = ctx
  run.stage = 'validating'
  run.comparisons = []
  const records = new Records(':memory:')
  t.after(() => records.close())
  function log(text: string, trace?: ActivityTrace) {
    run.activities.push({ role: 'reviewer', at: Date.now(), text, trace: { ...currentActivity(), ...trace } })
    records.put(run)
  }
  const request = {
    ...ctx.request,
    onWorkspaceActivity(role: string, text: string, trace: ActivityTrace) {
      assert.equal(role, 'reviewer')
      log(text, trace)
    },
  }
  const baseline = [{ name: 'sample', summary: 'helper', markdown: 'Inspect files', files: { 'scripts/main.py': 'print(1)' } }]
  await verifyAcceptance({ ...ctx, request, baseline, environmentRoot: tmpdir(), log }, {
    async checkIndependent() { assert.fail('unexpected case') },
    async execute() { assert.fail('unexpected execution') },
  })
  checkAcceptanceTurns(bodies, calls)
  assert.deepEqual(bodies[1].tools.find(t => t.name === 'recompute_records')?.parameters?.required.toSorted(), ['cites', 'code'])
  const submit = bodies[1].tools.find(t => t.name === 'submit_assessment')!.parameters!
  assert.deepEqual(submit.required, [])
  assert.doesNotMatch(JSON.stringify(submit), /"selection"|"recommendation"/)
  assert.match(JSON.stringify(submit), /"action"/)
  const saved = records.get(run.id)!
  const traces = saved.activities.map(a => a.trace!)
  assert.deepEqual(traces.find(t => t.tool === 'tool_search')?.loadedTools, ['read_calculation'])
  assert.deepEqual(traces.filter(t => ['recompute_records', 'read_calculation', 'codemode'].includes(t.tool!))
    .map(t => [t.tool, t.state, t.toolFailure]), [
      ['recompute_records', 'rejected', 'invalid_arguments'],
      ['read_calculation', 'started', undefined],
      ['read_calculation', 'rejected', undefined],
      ['codemode', 'completed', undefined],
    ])
  const diagnostics = saved.acceptance?.field?.toolDiagnostics!
  assert.deepEqual(diagnostics.map(d => [d.tool, d.stage, d.kind]), [
    ['recompute_records', 'dispatch', 'invalid_arguments'],
    ['read_calculation', 'read', 'invalid_read'],
    ['probe_script', 'source', 'public_input'],
  ])
  for (const d of diagnostics)
    assert.equal(traces.filter(t => t.operationId === d.operationId && t.state === 'rejected').length, 1)
  const visible = toolResult(bodies[7], 6).toolDiagnostics
  assert.deepEqual(visible.map((d: any) => d.reason), diagnostics.map(d => d.kind))
  assert.doesNotMatch(JSON.stringify([saved.activities, diagnostics, visible]), /private-|print|synthetic-loopback-key|main\.py/)
  assert.equal(saved.acceptance?.status, 'completed')
  assert.equal(saved.acceptance.field?.report?.findings[0].author, 'reviewer')
  assert.equal(saved.acceptance.field?.report?.findings[0].text, '没有可用答卷。')
  assert.equal(saved.acceptance.field?.calculations, undefined)
})

test('real Pi retries rejected assessment proofs without rerunning the case', realPi, async (t) => {
  const failure = '实际输出丢失了前导零。'
  // Read valid IDs from the actual tool outputs replayed in each Pi request.
  function observed(body: Payload, index: number) {
    const item = body.input.find((i) => i.type === 'function_call_output' && i.call_id === 'call_' + index)
    assert.ok(item?.output)
    return JSON.parse(item.output)
  }
  function report(status: 'passed' | 'failed', proof?: string, name = 'submit_assessment'): Call {
    const reason = status === 'failed' ? failure : '编号一致。'
    return {
      name,
      args(body) {
        const id = observed(body, 0).conditions[0].id
        const proofIds = [proof ?? observed(body, 3).proofs[0].id]
        return {
          ...(name === 'submit_assessment' && abstain), results: [{ id, status, proofIds, reason }],
        }
      },
    }
  }
  const calls: Call[] = [
    { name: 'record_assessment', args: { conditions: [condition] } },
    { name: 'acceptance_state', args: {} },
    {
      name: 'run_probe',
      args: (body) => ({
        purpose, conditionIds: ['C1'], baseline: true,
        prompt: '请输出编号 00072。',
        expected: '00072',
        match: 'exact',
      }),
    },
    { name: 'acceptance_state', args: {} },
    report('passed', 'nonexistent-proof'),
    report('passed'),
    report('failed', undefined, 'record_assessment'),
    { name: 'submit_assessment', args: { results: [], ...abstain } },
  ]
  const { ctx, bodies } = await loopback(t, calls)
  const { run } = ctx
  run.stage = 'validating'
  run.selectedAttempt = 1
  run.comparisons = []
  const actions: string[] = []
  await verifyAcceptance(ctx, {
    async checkIndependent({ check, requirements }) {
      actions.push('review')
      assert.ok(check)
      assert.equal(check.purpose, purpose)
      assert.equal(check.expected, '00072')
      assert.equal(requirements.length, 1)
      return {
        kind: 'validation',
        source: 'agent',
        check,
        review: { status: 'accept', reason: '覆盖前导零。', literalBasis: goal, covers: requirements },
      }
    },
    async execute(row) {
      actions.push('execute')
      row.original = { output: '00072', skillRead: null, durationMs: 1 }
      row.originalVerdict = { status: 'pass', reason: '编号一致。' }
      row.candidate = { output: '72', skillRead: true, durationMs: 1 }
      row.candidateVerdict = { status: 'fail', reason: failure }
    },
  })

  checkAcceptanceTurns(bodies, calls)
  assert.deepEqual(actions, ['review', 'execute'])
  const required = (name: string) =>
    bodies[0].tools.find((tool) => tool.name === name)?.parameters?.required.toSorted()
  assert.deepEqual(required('run_probe'), [])
  assert.deepEqual(required('submit_assessment'), [])
  const proof = toolResult(bodies[4], 3).proofs[0]
  assert.deepEqual(proof.conditionIds, [toolResult(bodies[1], 0).conditions[0].id])
  assert.equal(proof.status, 'fail')
  assert.equal(run.comparisons[0].candidate?.output, '72')
  assert.match(toolResult(bodies[5], 4).error, /证据编号/)
  assert.match(toolResult(bodies[6], 5).error, /未通过的实测/)
  assert.deepEqual(toolResult(bodies[7], 6).saved, ['C1'])
  assert.deepEqual(toolResult(bodies[7], 6).pending, [])
  assert.equal(run.acceptance?.status, 'completed')
  assert.deepEqual(run.acceptance.field?.report?.limitations, abstain.limitations)
  assert.deepEqual(run.acceptance.conditions[0].proofIds, [run.acceptance.proofs[0].id])
  assert.match(run.acceptance.summary!, /未通过 1 项/)
  assert.equal(run.acceptance.proofs.length, 1)
  assert.equal(run.acceptance.conditions[0].status, 'failed')
  assert.equal(proof.id, 'V1P1')
  assert.deepEqual(run.acceptance.conditions[0].proofIds, [run.acceptance.proofs[0].id])
  assert.deepEqual(run.coverage, [
    { ...requirementLink(run, 'goal', goal), source: 'goal', requirement: goal, status: 'failed', checks: [1], independent: [1] },
  ])
})

test(
  'real Pi can close a finite task with only prior evidence and a private diagnostic',
  realPi,
  async (t) => {
    const requirement = '输入只会是甲或乙，分别输出 A 或 B。'
    const mapping = { requirement, description: '两种输入的映射', method: '逐字比较', scope: 'required', kind: 'behavior' }
    const diagnostic = { ...mapping, scope: 'diagnostic', description: '偏好脚本实现', kind: 'artifact' }
    const calls: Call[] = [
      { name: 'record_assessment', args: { conditions: [mapping, diagnostic] } },
      { name: 'acceptance_state', args: {} },
      {
        name: 'submit_assessment',
        args(body) {
          const state = toolResult(body, 1)
          assert.equal(state.conditions.length, 1)
          assert.equal(state.proofs[0].priorContext, true)
          const proofIds = [state.proofs[0].id]
          const result = { id: 'C1', status: 'unverified', stopReason: '没有其他允许的输入', reason: '两种输入均已试用。', proofIds }
          return { results: [result], ...abstain }
        },
      },
    ]
    const { ctx, bodies } = await loopback(t, calls)
    ctx.run.goal = requirement
    ctx.run.reuseSkill = true
    ctx.run.stage = 'validating'
    ctx.run.comparisons = [
      {
        kind: 'development',
        source: 'user',
        check: { label: '试用', prompt: '甲\n乙', expected: 'A\nB', purpose: '两种情形', match: 'exact' },
        original: { output: 'A\nB', skillRead: null, durationMs: 1 },
        originalVerdict: { status: 'pass', reason: '一致' },
      },
    ]
    await verifyAcceptance(ctx, {
      async checkIndependent() {
        throw new Error('unexpected case review')
      },
      async execute() {
        throw new Error('unexpected case execution')
      },
    })
    checkAcceptanceTurns(bodies, calls)
    assert.equal(ctx.run.acceptance?.conditions[0].stopReason, '没有其他允许的输入')
    assert.deepEqual(ctx.run.coverage, [
      { ...requirementLink(ctx.run, 'goal', requirement), source: 'goal', requirement, status: 'unverified', checks: [1], independent: [] },
    ])
  },
)

test('delivery review can search directly and keeps completed work after hosted permission is withdrawn', realPi, async t => {
  const records = new Records(':memory:')
  t.after(() => records.close())
  const calls: Call[] = [
    { name: 'record_assessment', args: { conditions: [condition] } },
    { name: 'acceptance_state', args() {
      records.saveServiceOutboundPolicy({ hostedSearch: false })
      return {}
    } },
    { name: 'acceptance_state', args: {} },
    { name: 'record_assessment', args: { results: [{ id: 'C1', status: 'missing', reason: '缺少独立样例。', proofIds: [] }] } },
    { name: 'submit_assessment', args: { ...abstain, stopReason: '当前没有可核实的新编号。' } },
  ]
  const { ctx, bodies } = await loopback(t, calls)
  const run = ctx.run
  run.goalAllowOutboundSearch = true
  run.stage = 'validating'
  run.reuseSkill = true
  run.comparisons = []
  records.put(run)
  await verifyAcceptance({
    ...ctx, records, session: plannerSession(run, records, 'acceptance', runSession),
  }, {
    async checkIndependent() { throw new Error('unexpected recheck') },
    async execute() { throw new Error('unexpected execution') },
  })
  assert.deepEqual(bodies.map(body => body.tools.some(tool => tool.type === 'web_search')), [true, true, false, false, false])
  assert.equal(run.acceptance?.conditions.length, 1)
  assert.equal(run.acceptance?.status, 'completed')
})

test('real Pi can save one opinion before its final summary and sees the time left', realPi, async (t) => {
  const calls: Call[] = [
    { name: 'record_assessment', args: { conditions: [condition] } },
    { name: 'acceptance_state', args: {} },
    {
      name: 'record_assessment',
      args: { results: [{ id: 'C1', status: 'missing', reason: '没有新的样例。', proofIds: [] }] },
    },
    { name: 'acceptance_state', args: {} },
    { name: 'submit_assessment', args: { ...abstain, stopReason: '当前没有可独立核实的新编号。' } },
  ]
  const { ctx, bodies } = await loopback(t, calls)
  ctx.run.reuseSkill = true
  ctx.run.comparisons = []
  ctx.run.stage = 'validating'
  const logs: string[] = []
  await verifyAcceptance(
    { ...ctx, deadline: Date.now() + 90000, log: (s) => logs.push(s) },
    {
      async checkIndependent() {
        throw new Error('unexpected recheck')
      },
      async execute() {
        throw new Error('unexpected execution')
      },
    },
  )
  checkAcceptanceTurns(bodies, calls)
  const state = toolResult(bodies[4], 3)
  assert.equal(state.conditions[0].status, 'missing')
  assert.ok(state.remainingSeconds > 0 && state.remainingSeconds <= 90)
  assert.equal(ctx.run.acceptance?.status, 'completed')
  assert.equal(ctx.run.coverage?.[0].status, 'missing')
  assert.match(logs.join('\n'), /已保存 1\/1 项验收意见/)
  assert.doesNotMatch(logs.join('\n'), /没有新的样例|仍待补测|编号/)
})

test('Pi can correct a rejected scorer before any answer is executed', realPi, async (t) => {
  const probe = (kind: string) => ({
    purpose, conditionIds: ['C1'], baseline: true,
    prompt: '请输出编号 00072。',
    scoring: { criteria: [{ id: 'number', kind, expected: '00072', requirement: 'C1' }] },
  })
  const calls: Call[] = [
    { name: 'record_assessment', args: { conditions: [condition] } },
    { name: 'run_probe', args: probe('typo') },
    {
      name: 'run_probe',
      args(body) {
        assert.ok(toolResult(body, 1).error)
        return probe('text')
      },
    },
    { name: 'acceptance_state', args: {} },
    {
      name: 'submit_assessment',
      args(body) {
        const proof = toolResult(body, 3).proofs[0]
        return { ...abstain, results: [{ id: 'C1', status: 'failed', proofIds: [proof.id], reason: '丢失前导零。' }] }
      },
    },
  ]
  const { ctx, bodies } = await loopback(t, calls)
  Object.assign(ctx.run, {
    stage: 'validating', selectedAttempt: 1, comparisons: [],
  })
  let reviewed = 0
  await verifyAcceptance(ctx, {
    async checkIndependent({ check, requirements }) {
      reviewed++
      assert.equal(check?.scoring?.criteria[0].kind, 'text')
      return {
        kind: 'validation', source: 'agent', check: check!,
        review: { status: 'accept', reason: '核实编号。', covers: requirements },
      }
    },
    async execute(row) {
      row.original = { output: '00072', skillRead: null, durationMs: 1 }
      row.candidate = { output: '72', skillRead: true, durationMs: 1 }
      await prepareGrading(row, ctx.request)
      ;[row.originalVerdict, row.candidateVerdict] = await evaluateAnswers(row, ['original', 'candidate'], ctx.request)
    },
  })
  checkAcceptanceTurns(bodies, calls)
  assert.equal(reviewed, 1)
  assert.equal(ctx.run.acceptance?.conditions[0].status, 'failed')
})

test('text and file reviews can reopen a saved passage without acquiring web search', realPi, async (t) => {
  const accept = {
    issues: [],
  }
  const read = { name: 'read_review_context', args: { evidenceId: 'ref1', find: 'second-row' } }
  const calls = [
    read, { name: 'submit_task_review', args: accept },
    read, { name: 'submit_file_review', args: accept },
  ]
  const { ctx, bodies } = await loopback(t, calls)
  const library = reviewLibrary(ctx.request.signal)
  const id = 'abc123'
  const root = join(process.env.HG_CUSTOMIZATION_DIR!, 'sources', ctx.run.id, id)
  const data = 'code,value\nsecond-row,00072\n'
  await mkdir(root, { recursive: true })
  for (const part of ['original', 'text.txt']) await writeFile(join(root, part), data)
  library.register('ref1', ctx.run.id, {
    id, bytes: Buffer.byteLength(data), title: 'sample', url: 'https://example.invalid/saved.csv', excerpt: 'code,value',
  })
  const review = { ...ctx.request, goal, reviewLibrary: library, userProvided: true, reference: 'ref1 code,value' }
  const check = {
    label: '编号', purpose: '核对编号', prompt: 'private-task-marker', expected: '00072', match: 'rubric' as const,
  }
  assert.equal((await reviewTask({ ...review, check })).status, 'accept')
  const fileTask = { inputs: { 'input.txt': 'private-file-marker' }, outputs: { 'out.txt': '00072' } }
  assert.equal((await reviewTask({ ...review, check: { ...check, match: 'exact', fileTask } })).status, 'accept')
  checkAcceptanceTurns(bodies, calls)
  assert.match(JSON.stringify(bodies[0]), /private-task-marker/)
  assert.match(JSON.stringify(bodies[2]), /private-file-marker/)
  for (const index of [0, 2]) {
    assert.doesNotMatch(JSON.stringify(bodies[index]), /second-row,00072/)
    assert.match(toolResult(bodies[index + 1], index).text, /second-row,00072/)
  }
})
