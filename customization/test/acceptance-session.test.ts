import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { json } from 'node:stream/consumers'
import { test, type TestContext } from 'node:test'
import type { Run } from '../contract.ts'
import { preparation, prepareAcceptance, verifyAcceptance } from '../src/acceptance.ts'
import { createPlan } from '../src/case-plan.ts'
import { evaluateAnswers, prepareGrading } from '../src/evaluation/engine.ts'
import { runSession } from '../src/planner.ts'
import { reviewLibrary } from '../src/research-review.ts'
import { reviewTask } from '../src/task-review.ts'
import { requirementLink } from '../src/protocol.ts'

const realPi = {
  skip: process.env.HG_CUSTOMIZATION_PI_BIN ? false : 'Set HG_CUSTOMIZATION_PI_BIN to Pi 1.10.0',
}
const goal = '输出编号时保留前导零。'
const condition = {
  requirement: goal,
  description: '前导零个数与输入一致。',
  kind: 'behavior',
  method: '用含多个前导零的编号逐字核对输出。',
}
const group = {
  capability: '保留前导零', purpose: '编号以多个零开头。', category: 'routine',
  method: 'paired', count: 1, evidence: '逐字比较编号。',
}
const plan = {
  rationale: '验收只涉及一种格式，检查一组不同位数的编号。',
  items: [{ ...group, conditionIds: ['C1'] }],
}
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
    policy: 'independent',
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

test(
  'real Pi keeps hosted search out of acceptance turns and available to the main session',
  realPi,
  async (t) => {
    const file = { name: 'acceptance-only.txt', content: '00072' }
    const calls = [
      { name: 'add_conditions', args: { conditions: [condition] } },
      { name: 'tool_search', args: { query: 'save_evaluation_file' } },
      { name: 'save_evaluation_file', args: file },
      { name: 'submit_assessment', args: { summary: '已准备编号格式检查。', plan } },
      { name: 'acceptance_status', args: {} },
      { name: 'finish', args: {} },
    ]
    const { ctx, bodies } = await loopback(t, calls)
    const { run, request } = ctx
    run.trialPlan = createPlan({ rationale: '试用编号格式', items: [group] })
    await prepareAcceptance(ctx)
    assert.equal(run.acceptance?.status, 'prepared')
    assert.equal(run.acceptance.conditions[0].requirement, goal)
    assert.equal(run.acceptance.casePlan?.items[0].id, 'V1')
    assert.equal(run.acceptance.resources?.files[0].content, file.content)
    checkAcceptanceTurns(bodies, calls.slice(0, 4))
    assert.equal(toolResult(bodies[1], 0).conditions[0].id, run.acceptance.conditions[0].id)
    assert.equal(toolResult(bodies[3], 2).file.id, run.acceptance.resources?.files[0].id)

    // The main session can query the same workspace's progress, never its private data.
    const main = preparation(ctx)
    t.after(() => main.close())
    let done = false
    await runSession({
      ...request,
      instructions: '选择方案。',
      hostedSearch: true,
      context: { goal },
      finish: 'finish',
      isDone: () => done,
      tools: [
        ...main.tools,
        {
          name: 'finish',
          description: '提交方案。',
          parameters: { type: 'object', properties: {}, additionalProperties: false },
          async execute() {
            done = true
          },
        },
      ],
    })
    assert.equal(bodies.length, 6)
    assert.equal(toolResult(bodies[5], 4).status, 'prepared')
    for (const body of bodies.slice(4)) {
      assert.ok(body.tools.some((tool) => tool.type === 'web_search'))
      assert.ok(body.include?.includes('web_search_call.action.sources'))
      assert.doesNotMatch(JSON.stringify(body), /acceptance-only|00072|已准备编号格式检查|前导零个数|验收只涉及一种格式/)
    }
  },
)

test('real Pi retries rejected assessment proofs without rerunning the case', realPi, async (t) => {
  const failure = '实际输出丢失了前导零。'
  // Read valid IDs from the actual tool outputs replayed in each Pi request.
  function observed(body: Payload, index: number) {
    const item = body.input.find((i) => i.type === 'function_call_output' && i.call_id === 'call_' + index)
    assert.ok(item?.output)
    return JSON.parse(item.output)
  }
  function report(status: 'passed' | 'failed', proof?: string): Call {
    const reason = status === 'failed' ? failure : '编号一致。'
    return {
      name: 'submit_assessment',
      args(body) {
        const id = observed(body, 0).conditions[0].id
        const proofIds = [proof ?? observed(body, 2).proof.id]
        return {
          results: [{ id, status, proofIds, reason }],
        }
      },
    }
  }
  const calls: Call[] = [
    { name: 'add_conditions', args: { conditions: [condition] } },
    { name: 'plan_cases', args: { plan } },
    {
      name: 'run_case',
      args: (body) => ({
        planId: observed(body, 1).plan.items[0].id,
        conditionIds: [observed(body, 0).conditions[0].id],
        purpose: '编号以多个零开头。',
        prompt: '请输出编号 00072。',
        expected: '00072',
        match: 'exact',
      }),
    },
    report('passed', 'nonexistent-proof'),
    report('passed'),
    { ...report('failed'), name: 'record_assessment' },
    { name: 'submit_assessment', args: { results: [] } },
  ]
  const { ctx, bodies } = await loopback(t, calls)
  const { run } = ctx
  run.stage = 'validating'
  run.trialPlan = createPlan({ rationale: '试用编号格式', items: [group] })
  run.selectedAttempt = 1
  run.comparisons = []
  const actions: string[] = []
  await verifyAcceptance(ctx, {
    async checkIndependent({ check, requirements }) {
      actions.push('review')
      assert.ok(check)
      assert.equal(check.expected, '00072')
      assert.equal(requirements.length, 1)
      return {
        kind: 'validation',
        source: 'agent',
        check,
        review: { status: 'accept', reason: '覆盖前导零。', covers: requirements },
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
  assert.deepEqual(required('run_case'), ['conditionIds', 'planId', 'purpose'])
  assert.deepEqual(required('submit_assessment'), [])
  const { proof, progress } = toolResult(bodies[3], 2)
  assert.equal(progress.measured, 1)
  assert.equal(progress.remaining, 0)
  assert.deepEqual(proof.conditionIds, [toolResult(bodies[1], 0).conditions[0].id])
  assert.equal(proof.status, 'fail')
  assert.equal(toolResult(bodies[3], 2).selectedOutput, '72')
  assert.match(toolResult(bodies[4], 3).error, /证据编号/)
  assert.match(toolResult(bodies[5], 4).error, /未通过的实测/)
  assert.deepEqual(toolResult(bodies[6], 5).saved, ['C1'])
  assert.deepEqual(toolResult(bodies[6], 5).pending, [])
  assert.equal(run.acceptance?.status, 'completed')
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
    const mapping = { requirement, description: '两种输入的映射', method: '逐字比较', kind: 'behavior' }
    const diagnostic = { ...mapping, scope: 'diagnostic', description: '偏好脚本实现', kind: 'artifact' }
    const calls: Call[] = [
      { name: 'add_conditions', args: { conditions: [mapping, diagnostic] } },
      { name: 'plan_cases', args: { stopReason: '没有其他允许的输入' } },
      {
        name: 'submit_assessment',
        args(body) {
          const state = toolResult(body, 1)
          assert.equal(state.conditions.length, 1)
          assert.equal(state.proofs[0].priorContext, true)
          const proofIds = [state.proofs[0].id]
          const result = { id: 'C1', status: 'unverified', stopReason: '没有其他允许的输入', reason: '两种输入均已试用。', proofIds }
          return { results: [result] }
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
    assert.deepEqual(ctx.run.acceptance?.casePlan?.items, [])
    assert.deepEqual(ctx.run.coverage, [
      { ...requirementLink(ctx.run, 'goal', requirement), source: 'goal', requirement, status: 'unverified', checks: [1], independent: [] },
    ])
  },
)

test('real Pi can save one opinion before its final summary and sees the time left', realPi, async (t) => {
  const calls: Call[] = [
    { name: 'add_conditions', args: { conditions: [condition] } },
    { name: 'plan_cases', args: { plan } },
    {
      name: 'record_assessment',
      args: { results: [{ id: 'C1', status: 'missing', reason: '没有新的样例。', proofIds: [] }] },
    },
    { name: 'acceptance_state', args: {} },
    { name: 'submit_assessment', args: { stopReason: '当前没有可独立核实的新编号。' } },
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
  assert.equal(state.progress.remaining, 1)
  assert.equal(ctx.run.acceptance?.casePlan?.stopReason, '当前没有可独立核实的新编号。')
  assert.deepEqual(state.pendingOpinions, [])
  assert.equal(state.conditions[0].status, 'missing')
  assert.ok(state.remainingSeconds > 0 && state.remainingSeconds <= 90)
  assert.equal(ctx.run.acceptance?.status, 'completed')
  assert.equal(ctx.run.coverage?.[0].status, 'missing')
  assert.match(logs.join('\n'), /已保存 1\/1 项验收意见/)
  assert.doesNotMatch(logs.join('\n'), /没有新的样例|仍待补测|编号/)
})

test('Pi can repair a nested scorer error from the receipt without retransmitting the case', realPi, async (t) => {
  const calls: Call[] = [
    { name: 'add_conditions', args: { conditions: [condition] } },
    { name: 'plan_cases', args: { plan } },
    {
      name: 'run_case',
      args: {
        purpose: group.purpose, conditionIds: ['C1'], planId: 'V1',
        prompt: '请输出编号 00072。', expected: '00072', match: 'exact',
        scoring: { criteria: [{ id: 'number', kind: 'typo', expected: '00072', requirement: 'C1' }] },
      },
    },
    {
      name: 'update_case',
      args(body) {
        const { task, issue, revision } = toolResult(body, 2)
        assert.equal(issue.path, 'scoring.criteria.0.kind')
        return { case: task, baseRevision: revision, set: { [issue.path]: 'text' } }
      },
    },
    {
      name: 'submit_assessment',
      args(body) {
        const { proof, revision } = toolResult(body, 3)
        assert.equal(revision, 2)
        return { results: [{ id: 'C1', status: 'failed', proofIds: [proof.id], reason: '丢失前导零。' }] }
      },
    },
  ]
  const { ctx, bodies } = await loopback(t, calls)
  Object.assign(ctx.run, {
    stage: 'validating', selectedAttempt: 1, comparisons: [],
    trialPlan: createPlan({ rationale: '逐字核对编号', items: [group] }),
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
    evidence: 'accept', information: 'accept', independence: 'accept', answer: 'accept', format: 'accept',
  }
  const read = { name: 'read_review_context', args: { evidenceId: 'ref1', find: 'second-row' } }
  const calls = [
    read, { name: 'submit_task_review', args: { ...accept, prompt: 'accept' } },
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
