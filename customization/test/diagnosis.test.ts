import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { json } from 'node:stream/consumers'
import { test } from 'node:test'
import type { Attempt, Comparison, Run } from '../contract.ts'
import { NeedsClarification } from '../src/checks.ts'
import { coordinate } from '../src/coordinator.ts'
import { designTool } from '../src/designer.ts'
import { diagnose, diagnosticProbe, hypothesis } from '../src/diagnosis.ts'
import { reviewImplementation } from '../src/diagnosis-review.ts'
import { runSession } from '../src/planner.ts'
import { Records } from '../src/records.ts'

const name = 'zone-route'
const purpose = '同一张工单同时请求取货和复核。'
const finding = {
  component: name,
  path: 'SKILL.md',
  risk: '未处理复核优先级。',
  purpose,
  contrast: { expected: '复核优先', alternative: '取货优先' },
}
const report = { summary: '单条规则不能处理同时触发的状况。', findings: [finding] }
const prediction = { candidate: 0, examples: [1], cause: '未设业务代码。', prediction: 'prediction-marker' }
const model = {
  apiKey: 'synthetic-fixture-key',
  model: 'deepseek-v4.1-flash-1017',
  baseUrl: 'http://127.0.0.1:0/v1',
}

function fixture(): Run {
  return {
    id: 'diagnosis-test',
    goal: '用单一代码对仓库工单分流。',
    reference: '复核优先 H，普通取货 Q。',
    trial: '工单 #0007 取货',
    validation: { prompt: 'private-holdout', expected: 'private-key' },
    stage: 'planning',
    createdAt: 1,
    updatedAt: 1,
    planner: 'fixture',
    actor: 'fixture',
    harnessVersion: 'fixture',
    harness: 'codex',
    activities: [],
    mode: 'offline',
    title: 'fixture',
    policy: 'independent',
  }
}

function row(): Comparison {
  return {
    kind: 'development',
    source: 'user',
    check: {
      label: '公开分流',
      purpose: '区分普通取货',
      prompt: '工单 #0007 取货',
      expected: 'Q',
      match: 'exact',
    },
    original: { output: '取货', skillRead: null, durationMs: 1 },
    originalVerdict: { status: 'fail', reason: '未按代码分流。' },
    candidate: {
      output: 'Q',
      skillRead: false,
      commands: [{ command: 'python3', exitCode: 3 }],
      durationMs: 2,
    },
    candidateVerdict: { status: 'pass', reason: '代码匹配。' },
  }
}
function attempt(...comparisons: Comparison[]): Attempt {
  return {
    skills: [
      {
        name,
        summary: 'writer-summary',
        markdown: '普通取货写 Q。',
        files: { 'references/catalog.md': 'catalog-marker' },
      },
    ],
    reason: 'writer-marker',
    changes: [],
    hypothesis: prediction,
    comparisons,
  }
}

test('a tool failure is observable but an inconsistent score on identical text gives no gain', () => {
  const trial = row()
  trial.candidate!.output = trial.original!.output
  trial.candidate!.executions = [{ kind: 'python', component: 'lookup', entry: 'run.py', status: 'failed' }]
  const [diagnosis] = diagnose([trial], attempt(trial))
  assert.equal(diagnosis.result, 'uncertain')
  assert.match(diagnosis.observations.join(' '), /核对评分.*lookup\/run.py 调用失败/)
})

test('only measured public cases support diagnoses, predictions and probe contrasts', () => {
  const gain = row(),
    regression = row(),
    uncertain = row(),
    ungraded = row(),
    privateRow = row(),
    stale = row()
  regression.originalVerdict!.status = 'pass'
  regression.candidateVerdict!.status = 'fail'
  regression.check.fileTask = { inputs: {}, outputs: { 'report.csv': 'Q' } }
  uncertain.candidateVerdict!.status = 'uncertain'
  ungraded.check.expected = ''
  privateRow.kind = 'validation'
  const rows = [gain, regression, uncertain, ungraded, privateRow, stale]
  const version = attempt(...structuredClone(rows))
  version.comparisons![5].kind = 'validation'
  const observations = diagnose(rows, version)
  assert.deepEqual(
    observations.map((r) => r.result),
    ['gain', 'regression', 'uncertain', 'ungraded'],
  )
  assert.match(observations[0].observations.join(' '), /未确认.*python3 退出码 3/)
  assert.match(observations[1].observations.join(' '), /report\.csv/)
  assert.deepEqual(hypothesis(prediction, 1, [version], rows), prediction)
  for (const change of [{ candidate: 2 }, { examples: [5] }, { examples: [6] }, { examples: [7] }])
    assert.throws(() => hypothesis({ ...prediction, candidate: 1, ...change }, 1, [version], rows), /试用/)
  assert.throws(() => diagnosticProbe({ review: 1, finding: 1 }, 1, 2, []), /未找到/)
  assert.throws(
    () => diagnosticProbe({ purpose, contrast: { expected: 'Q', alternative: 'Q' } }, 1, 2, []),
    /相同/,
  )
  const width = { expected: '输出 Q', alternative: '输出 Ｑ' }
  assert.deepEqual(diagnosticProbe({ purpose, contrast: width }, 1, 2, []).contrast, width)
  const { contrast } = finding
  assert.deepEqual(diagnosticProbe({ purpose, contrast }, 1, 2, []), {
    purpose,
    contrast,
    example: 2,
    candidate: 1,
  })
})

test('the independent review uses installed files and matched public rows only, and invalidates on change', async () => {
  const run = fixture()
  const hidden = row()
  hidden.kind = 'validation'
  hidden.check.prompt = 'private-holdout'
  const example = row()
  example.check.scoring = {
    criteria: [{ id: 'code', kind: 'python', requirement: '分流', script: 'route' }],
    scripts: { route: 'private-source' },
    tests: [{ name: 'private-example', output: 'H', expected: { code: 'fail' } }],
  }
  const version = attempt(structuredClone(example), hidden)
  run.rounds = [{ candidate: 1, at: 2, comparisons: [hidden], feedback: 'feedback-marker' }]
  const options = {
    run,
    attempts: [version],
    publicCases: [example, row()],
    request: { signal: new AbortController().signal, model },
  }
  let calls = 0
  const reviewer = reviewImplementation(options, async (input) => {
    calls++
    const sent = JSON.stringify(input.context)
    assert.doesNotMatch(sent, /private-|writer-|prediction-marker|feedback-marker/)
    assert.match(sent, /catalog-marker/)
    assert.match(sent, /工单 #0007/)
    return report
  })
  const review = await reviewer.execute({ candidate: 1 })
  assert.deepEqual(run.implementationReviews?.[0]?.examples, [1])
  const pair = { review: 1, finding: 1 }
  const history = run.implementationReviews!
  assert.deepEqual(
    diagnosticProbe({ ...pair, contrast: finding.contrast }, 1, 2, history),
    diagnosticProbe(pair, 1, 2, history),
  )
  assert.throws(
    () =>
      diagnosticProbe({ ...pair, contrast: { ...finding.contrast, expected: 'an override' } }, 1, 2, history),
    /与审查记录/,
  )
  assert.deepEqual(await reviewer.execute({ candidate: 1 }), { ...Object(review), reused: true })
  await reviewer.execute({ candidate: 1, focus: '检查触发顺序' })
  version.skills[0].markdown += '新修订'
  await reviewer.execute({ candidate: 1 })
  version.comparisons![1] = row()
  await reviewer.execute({ candidate: 1 })
  assert.equal(calls, 4)
  assert.deepEqual(run.implementationReviews?.at(-1)?.examples, [1, 2])
  const bad = reviewImplementation(options, async () => ({
    ...report,
    findings: [{ ...finding, path: 'missing.py' }],
  }))
  await assert.rejects(bad.execute({ candidate: 1, focus: '检查路径' }), /实际文件/)
  const controller = new AbortController()
  const cancelled = reviewImplementation(
    { ...options, request: { model, signal: controller.signal } },
    async () => {
      controller.abort()
      return report
    },
  )
  await assert.rejects(cancelled.execute({ candidate: 1, focus: '检查取消' }), { name: 'AbortError' })
  assert.equal(run.implementationReviews?.length, 4)
})

type Payload = {
  messages: { role: string; content: string }[]
  model: string
  tools: { function: { name: string } }[]
}

test(
  'real Pi independently reviews, resumes from SQLite, tests the counterexample and revises',
  {
    skip: process.env.HG_CUSTOMIZATION_PI_BIN ? false : 'Set HG_CUSTOMIZATION_PI_BIN to Pi 1.10.0',
  },
  async (t) => {
    const author = {
      name,
      description: '按仓库的分流规则处理工单。',
      body: '遇到取货则标注 Q。',
      summary: '按工单类别标注代码。',
    }
    const revision = {
      candidate: 1,
      examples: [2],
      cause: '复核条件缺失。',
      prediction: '同时包含两种条件时应按复核分流。',
    }
    const calls: [string, object][] = [
      ['prepare_trial', {}],
      ['propose_candidate', { reason: 'writer-marker', author: [author], hypothesis: prediction }],
      ['tool_search', { query: 'review_implementation', limit: 1 }],
      ['review_implementation', { candidate: 1 }],
      ['submit_implementation_review', report],
      ['ask_user', { question: '确认复核条件的适用范围？' }],
      ['tool_search', { query: 'review_implementation', limit: 1 }],
      ['review_implementation', { candidate: 1 }],
      ['add_probe', { review: 1, finding: 1 }],
      ['tool_search', { query: 'read_candidate', limit: 1 }],
      ['read_candidate', { candidate: 1, name }],
      [
        'propose_candidate',
        {
          reason: '修正条件顺序。',
          edit: [
            {
              from: name,
              summary: '复核优先。',
              changes: [
                { path: 'SKILL.md', before: author.body, after: '先判断复核，标注 H。否则取货写 Q。' },
              ],
            },
          ],
          hypothesis: revision,
        },
      ],
      ['finish', { candidate: 2, reason: '公开试用覆盖两种情形。' }],
    ]
    const requests: Payload[] = []
    const server = createServer(async (req, res) => {
      const payload = (await json(req)) as Payload
      const index = requests.length
      requests.push(payload)
      if (!calls[index] || req.headers.authorization !== 'Bearer ' + model.apiKey)
        return res.writeHead(403).end()
      const [name, args] = calls[index]
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      function send(delta: object, finish_reason: string | null = null) {
        const chunk = {
          id: 'session-' + index,
          object: 'chat.completion.chunk',
          model: payload.model,
          created: 1,
          choices: [{ index: 0, delta, finish_reason }],
        }
        res.write('data: ' + JSON.stringify(chunk) + '\n\n')
      }
      send({ role: 'assistant', reasoning_content: 'synthetic-private-' + index })
      send({
        tool_calls: [
          {
            index: 0,
            type: 'function',
            id: 'call_' + index,
            function: { name, arguments: JSON.stringify(args) },
          },
        ],
      })
      send({}, 'tool_calls')
      res.end(
        'data: ' +
          JSON.stringify({ choices: [], usage: { prompt_tokens: 15, completion_tokens: 7 } }) +
          '\n\ndata: [DONE]\n\n',
      )
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const records = new Records(':memory:')
    t.after(() => {
      records.close()
      server.close()
      server.closeAllConnections()
    })
    const address = server.address()
    assert.ok(address && typeof address !== 'string')
    const purposes: string[] = []
    let uses = 0
    async function unexpected(): Promise<never> {
      throw new Error('unexpected fixture call')
    }
    const ctx: Parameters<typeof coordinate>[0] = {
      run: fixture(),
      records,
      log() {},
      request: {
        signal: AbortSignal.timeout(30_000),
        model: { ...model, baseUrl: 'http://127.0.0.1:' + address.port + '/v1' },
        onUsage() {
          uses++
        },
      },
      engines: {
        session: runSession,
        designTool,
        designChecks: unexpected,
        grade: unexpected,
        createTask: unexpected,
        reviewTask: unexpected,
        actors: {},
      },
      tasks: {
        history: [],
        trial: async () => ({ kind: 'development', source: 'user', check: row().check }),
        probe: async (purpose) => {
          purposes.push(purpose)
          return {
            kind: 'development',
            source: 'agent',
            check: { ...row().check, purpose, prompt: '工单 #0008 取货并复核', expected: 'H' },
          }
        },
        validation: async () => [
          {
            kind: 'validation',
            source: 'user',
            check: { ...row().check, prompt: 'private-holdout', expected: 'private-key' },
          },
        ],
      },
      async original(c) {
        c.original = { output: '取货', skillRead: null, durationMs: 1 }
        c.originalVerdict = { status: 'fail', reason: '未按代码分流。' }
      },
      async candidate(c, skills) {
        const output =
          c.check.prompt.includes('复核') && skills[0].markdown.includes('先判断复核') ? 'H' : 'Q'
        c.candidate = { output, skillRead: true, durationMs: 1 }
        c.candidateVerdict = { status: output === c.check.expected ? 'pass' : 'fail', reason: '核对代码。' }
      },
    }
    await assert.rejects(coordinate(ctx), NeedsClarification)
    records.put(ctx.run)
    ctx.run = records.get(ctx.run.id)!
    assert.equal(ctx.run.implementationReviews?.length, 1, JSON.stringify(ctx.run.steps))
    const checks = await coordinate(ctx)
    assert.deepEqual(
      checks.map((c) => c.kind),
      ['development', 'development', 'validation'],
    )
    assert.equal(uses, calls.length)
    assert.equal(requests.length, calls.length)
    for (const [i, [method]] of calls.entries()) {
      assert.ok(requests[i].tools.some(t => t.function.name === method), method)
    }
    const reviewer = requests[calls.findIndex(([name]) => name === 'submit_implementation_review')]
    assert.deepEqual(
      reviewer.tools.map((t) => t.function.name),
      ['submit_implementation_review'],
    )
    assert.deepEqual(
      reviewer.messages.map((m) => m.role),
      ['system', 'user'],
    )
    assert.doesNotMatch(JSON.stringify(reviewer), /synthetic-private-|writer-marker|prediction-marker/)
    assert.match(JSON.stringify(reviewer), /遇到取货则标注 Q。/)
    assert.match(JSON.stringify(reviewer), /工单 #0007/)
    assert.doesNotMatch(JSON.stringify(requests), /private-holdout|private-key/)
    assert.doesNotMatch(JSON.stringify(ctx.run), /synthetic-private-|synthetic-fixture-key/)
    assert.match(JSON.stringify(requests[calls.findLastIndex(([tool]) => tool === 'review_implementation')].messages), /implementationReviews/)
    assert.match(JSON.stringify(requests[calls.findIndex(([tool]) => tool === 'add_probe')].messages), /reused/)
    assert.deepEqual(purposes, [purpose])
    assert.deepEqual(ctx.run.diagnosticProbes, [
      { example: 2, candidate: 1, review: 1, finding: 1, purpose, contrast: finding.contrast },
    ])
    assert.equal(ctx.run.implementationReviews?.length, 1)
    assert.deepEqual(
      ctx.run.attempts?.map((a) => a.hypothesis),
      [prediction, revision],
    )
    assert.deepEqual(
      ctx.run.attempts?.map((a) => a.diagnostics?.map((d) => d.result)),
      [
        ['gain', 'fail'],
        ['gain', 'gain'],
      ],
    )
    assert.equal(ctx.run.selectedAttempt, 2)
    const comparison = ctx.run.contrasts?.[0]
    assert.equal(comparison?.candidate, 2)
    assert.equal(comparison?.report.control, 1)
    assert.deepEqual(
      comparison?.report.checks.map((item) => item.outcome),
      ['bothPass', 'gain'],
    )
    assert.match(JSON.stringify(requests.at(-1)?.messages), /revision/)
    assert.equal(ctx.run.steps?.find((s) => s.tool === 'read_candidate')?.outcome, 'done')
  },
)
