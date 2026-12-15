import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { json } from 'node:stream/consumers'
import { test } from 'node:test'
import { strFromU8, unzipSync } from 'fflate'
import { runActor } from '../src/actor.ts'
import { designChecks, grade } from '../src/checks.ts'
import { configuration } from '../src/config.ts'
import { designTool } from '../src/designer.ts'
import { runSession } from '../src/planner.ts'
import { Records, terminal } from '../src/records.ts'
import { createTask, reviewTask } from '../src/task-review.ts'
import { verifyInstall } from '../src/verify-install.ts'
import { Workflow } from '../src/workflow.ts'

const native = {
  skip:
    process.env.HG_CUSTOMIZATION_PI_BIN && process.env.HG_CODEX_BIN
      ? false
      : 'Requires Pi 1.10.0 and native Codex with bundled Bubblewrap',
  timeout: 90_000,
}
const goal = '按书店规则分流，补寄用 E4，自取用 L2，只输出代码。'
const trial = '按书店规则分流：申请补寄。'
const holdout = '按书店规则分流：顾客周五自取。'
const skill = {
  name: 'shop-route',
  description: '为书店售后请求选择内部处理代码。',
  body: '书店售后分流时只返回单个代码。补寄返回 E4，自取返回 L2。',
  summary: '根据处理方式选择分流代码。',
}

type Payload = {
  model: string
  tools: { name?: string; parameters?: { required?: string[] } }[]
  input: { type?: string; output?: string }[]
}
type Call = { name: string; args: object }

// Both native clients use Responses. Only the model is scripted.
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

function plan(body: Payload): Call {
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
        ...(review.parameters?.required?.includes('covers') && { covers: [1], independentCoverage: [1] }),
      },
    }
  const outputs = body.input
    .filter((i) => i.type === 'function_call_output')
    .map((i) => JSON.parse(i.output!))
  assert.ok(outputs.length < 3)
  if (body.tools.some((t) => t.name === 'prepare_trial')) {
    assert.ok(!JSON.stringify(body).includes(holdout))
    if (!outputs.length) return { name: 'prepare_trial', args: {} }
    if (outputs.length === 1) {
      assert.equal(outputs[0].verdict.status, 'fail')
      return {
        name: 'propose_candidate',
        args: {
          reason: '原版缺少书店代码表。',
          author: [skill],
          hypothesis: { examples: [1], cause: '没有店内规则。', prediction: '补寄请求可按代码表分流。' },
        },
      }
    }
    assert.equal(outputs[1].verdict.status, 'pass')
    return { name: 'finish', args: { candidate: outputs[1].candidate, reason: '候选通过公开案例。' } }
  }
  assert.ok(body.tools.some((t) => t.name === 'run_case'))
  if (!outputs.length)
    return {
      name: 'add_conditions',
      args: {
        conditions: [
          {
            requirement: goal,
            kind: 'behavior',
            description: '按处理方式输出代码。',
            method: '核对另一种业务类型。',
          },
        ],
      },
    }
  const id = outputs[0].conditions[0].id
  if (outputs.length === 1)
    return {
      name: 'run_case',
      args: {
        conditionIds: [id],
        purpose: '检查自取分支。',
        prompt: holdout,
        expected: 'L2',
        match: 'exact',
      },
    }
  const { proof } = outputs[1]
  assert.equal(proof.status, 'pass')
  return {
    name: 'submit_assessment',
    args: {
      summary: '新分支逐字核对通过。',
      results: [{ id, status: 'passed', proofIds: [proof.id], reason: '自取代码正确。' }],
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

test('native Pi and Codex take an independent text case through verified ZIP delivery', native, async (t) => {
  const env = process.env
  const home = await mkdtemp(join(tmpdir(), 'hg-acceptance-e2e-'))
  const cwd = process.cwd()
  process.chdir(home)
  const calls: string[] = []
  const server = createServer(async (req, res) => {
    try {
      const body = (await json(req)) as Payload
      const actor = req.url === '/actor/responses'
      assert.ok(actor || req.url === '/planner/responses')
      assert.equal(req.headers.authorization, actor ? 'Bearer synthetic-actor' : 'Bearer synthetic-planner')
      const action = actor ? answer(body) : plan(body)
      calls.push(typeof action === 'string' ? 'answer' : action.name)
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
    HG_CODEX_BIN: env.HG_CODEX_BIN,
    HG_CUSTOMIZATION_PI_BIN: env.HG_CUSTOMIZATION_PI_BIN,
    HG_CUSTOMIZATION_RESEARCH: 'off',
    HG_CUSTOMIZATION_TIMEOUT_SECONDS: '75',
    HG_CUSTOMIZATION_PI_WIRE_API: 'openai-responses',
    HG_CUSTOMIZATION_MODEL: 'gpt-6-luna',
    HG_CUSTOMIZATION_API_KEY: 'synthetic-planner',
    HG_CUSTOMIZATION_BASE_URL: base + '/planner',
    HG_CUSTOMIZATION_ACTOR_MODEL: 'glm-5.3-flash',
    HG_CUSTOMIZATION_ACTOR_API_KEY: 'synthetic-actor',
    HG_CUSTOMIZATION_ACTOR_BASE_URL: base + '/actor',
  }
  const runtime = configuration()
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
    answer: runActor,
    verify: verifyInstall,
  })
  try {
    const { id } = flow.start({
      goal,
      trial,
      expected: 'E4',
      exact: true,
      policy: 'independent',
      harness: 'codex',
    })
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
    assert.deepEqual(
      calls.filter((name) => !['answer', 'exec_command'].includes(name)),
      [
        'prepare_trial',
        'submit_task_review',
        'propose_candidate',
        'finish',
        'add_conditions',
        'run_case',
        'submit_task_review',
        'submit_assessment',
      ],
    )
    assert.equal(run.decision, 'recommend')
    assert.equal(run.acceptance?.status, 'completed')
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
    const archive = unzipSync(records.archive(id)!)
    assert.equal(strFromU8(archive['skills/shop-route/SKILL.md']), run.skill?.markdown)
    assert.ok(!Object.values(archive).some((data) => strFromU8(data).includes(holdout)))
  } finally {
    await flow.close()
    records.close()
  }
})
