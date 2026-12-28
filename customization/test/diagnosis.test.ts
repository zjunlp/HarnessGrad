import { publicRef } from './public-trial-fixture.ts'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { json } from 'node:stream/consumers'
import { test } from 'node:test'
import type { Attempt, Comparison, Run } from '../contract.ts'
import type { Exchange } from '../src/cooperation-contract.ts'
import { publicReviewData } from '../src/cooperation-review.ts'
import { NeedsClarification } from '../src/checks.ts'
import { coordinate } from '../src/coordinator.ts'
import { designTool } from '../src/designer.ts'
import { diagnose, diagnosticProbe, hypothesis } from '../src/diagnosis.ts'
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
    trialSide: 'both',
  }
}

function row(): Comparison {
  return {
    kind: 'development', publicCase: publicRef(),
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
  regression.candidate!.artifacts = {}
  uncertain.candidateVerdict!.status = 'uncertain'
  ungraded.check.expected = ''
  privateRow.kind = 'validation'
  const rows = [gain, regression, uncertain, ungraded, privateRow, stale]
  rows.forEach((r, i) => { r.publicCase = publicRef(i + 1) })
  const version = attempt(...structuredClone(rows))
  version.comparisons![5].kind = 'validation'
  const observations = diagnose(rows, version)
  assert.deepEqual(
    observations.map((r) => r.result),
    ['gain', 'regression', 'uncertain', 'ungraded'],
  )
  assert.match(observations[0].observations.join(' '), /未确认.*python3 退出码 3/)
  assert.match(observations[1].observations.join(' '), /缺少交付文件 report\.csv/)
  delete version.comparisons![1].candidate!.artifacts
  const unavailable = diagnose(rows, version)[1].observations.join(' ')
  assert.match(unavailable, /未取得有效文件采集记录/)
  assert.doesNotMatch(unavailable, /缺少交付文件/)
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

test('unified peer review materials expose installed files and matched public rows only, and diagnosticProbe binds to exchange findings', () => {
  const run = fixture()
  const hidden = row()
  hidden.kind = 'validation'
  hidden.check.prompt = 'private-holdout'
  hidden.check.expected = 'private-key'
  const example = row()
  example.check.scoring = {
    criteria: [{ id: 'code', kind: 'python', requirement: '分流', script: 'route' }],
    scripts: { route: 'private-source' },
    tests: [{ name: 'private-example', output: 'H', expected: { code: 'fail' } }],
  }
  const version = attempt(structuredClone(example), hidden)
  run.attempts = [version]
  run.comparisons = [example, { ...row(), publicCase: publicRef(2) }, hidden]
  const material = publicReviewData(run, 1)
  assert.doesNotMatch(material, /private-holdout|private-key|writer-marker|prediction-marker/)
  assert.match(material, /catalog-marker/)
  assert.match(material, /工单 #0007/)

  const exchange: Exchange = {
    id: '1/review-1',
    revision: 1,
    candidate: 1,
    question: '请逐文件核查分流规则。',
    focus: '复核优先级',
    files: [{ component: name, path: 'SKILL.md' }],
    examples: [1],
    requestedAt: 1,
    repliedAt: 2,
    reply: report.summary,
    findings: [finding],
  }
  const history = [exchange]
  const byIndex = { review: 1, finding: 1 }
  assert.deepEqual(
    diagnosticProbe({ ...byIndex, contrast: finding.contrast }, 1, 2, history),
    diagnosticProbe(byIndex, 1, 2, history),
  )
  assert.deepEqual(
    diagnosticProbe({ review: exchange.id, finding: 1 }, 1, 2, history),
    { candidate: 1, example: 2, review: exchange.id, finding: 1, purpose, contrast: finding.contrast },
  )
  assert.throws(
    () =>
      diagnosticProbe({ ...byIndex, contrast: { ...finding.contrast, expected: 'an override' } }, 1, 2, history),
    /与审查记录/,
  )
  assert.throws(() => diagnosticProbe({ review: 'missing', finding: 1 }, 1, 2, history), /未找到/)
})

type Payload = {
  messages: { role: string; content: string }[]
  model: string
  tools: { function: { name: string } }[]
}

test(
  'real Pi binds probes to peer review findings, resumes from SQLite, tests the counterexample and revises',
  {
    skip: process.env.HG_CUSTOMIZATION_PI_BIN ? false : 'Set HG_CUSTOMIZATION_PI_BIN to the local Pi SDK executable',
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
      ['ask_user', { question: '确认复核条件的适用范围？' }],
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
      const [toolName, args] = calls[index]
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
            function: { name: toolName, arguments: JSON.stringify(args) },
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
    const run = fixture()
    run.trialId = crypto.randomUUID()
    run.collaboration = {
      exchanges: [
        {
          id: '1/review-1',
          revision: 1,
          candidate: 1,
          question: '请核查复核优先级遗漏。',
          focus: '复核优先级',
          requestedAt: 1,
          repliedAt: 2,
          reply: report.summary,
          findings: [finding],
        },
      ],
    }
    const ctx: Parameters<typeof coordinate>[0] = {
      run,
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
        trial: async () => ({
          kind: 'development', source: 'user', check: row().check,
          caseId: run.trialId, materialGroupId: 'development-inputs',
        }),
        probe: async (probePurpose) => {
          purposes.push(probePurpose)
          return {
            kind: 'development',
            source: 'agent',
            check: { ...row().check, purpose: probePurpose, prompt: '工单 #0008 取货并复核', expected: 'H' },
          }
        },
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
    assert.equal(ctx.run.collaboration?.exchanges.length, 1, JSON.stringify(ctx.run.steps))
    const checks = await coordinate(ctx)
    assert.deepEqual(
      checks.map((c) => c.kind),
      ['development', 'development'],
    )
    assert.equal(ctx.run.phase, 'evaluation')
    assert.equal(uses, calls.length)
    assert.equal(requests.length, calls.length)
    for (const [i, [method]] of calls.entries()) {
      assert.ok(requests[i].tools.some(t => t.function.name === method), method)
    }
    assert.doesNotMatch(JSON.stringify(ctx.run), /synthetic-private-|synthetic-fixture-key/)
    assert.deepEqual(purposes, [purpose])
    assert.deepEqual(ctx.run.diagnosticProbes, [
      { example: 2, candidate: 1, review: 1, finding: 1, purpose, contrast: finding.contrast },
    ])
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
