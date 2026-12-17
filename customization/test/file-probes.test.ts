import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { text } from 'node:stream/consumers'
import { test } from 'node:test'
import type { Check, EvaluationProtocol } from '../contract.ts'
import { checkFileContract, createFileProbe, fileExamples, reviewFileProbe } from '../src/file-probes.ts'
import { numbered } from '../src/protocol.ts'
import { SubmissionIssue, type DecisionInput } from '../src/planner.ts'

const original = {
  inputs: { 'data/金额.csv': 'id,n\n01,3\n', 'rates.json': '[{"id":"01","rate":2}]' },
  outputs: { 'report.json': '{"total":6}', '备注.txt': '私有旧答案' },
}
const previous: Check = {
  label: '私有题号',
  prompt: '按费率汇总。',
  expected: '私有规则',
  match: 'exact',
  purpose: '私有考点',
  fileTask: original,
}
const inputs = {
  'data/金额.csv': 'id,n\n02,4\n03,5\n',
  'rates.json': '[{"rate":3,"id":"02"},{"id":"03","rate":4}]',
}
const outputs = { 'report.json': '{"total":32}', '备注.txt': ' 新答案\n' }
const check: Check = { ...previous, purpose: '多行汇总', fileTask: { inputs, outputs } }
const probe = {
  previous: [previous],
  model: { baseUrl: 'https://example.invalid', model: 'fixture', apiKey: 'fixture-token' },
  signal: new AbortController().signal,
  goal: '业务要求',
  reference: '内部资料',
  purpose: '多行汇总',
  feedback: '覆盖多个编号',
}
const accepted = {
  evidence: 'accept',
  information: 'accept',
  independence: 'accept',
  answer: 'accept',
  format: 'accept',
}
const cite = (source: string, line = 1) => ({ source, lines: [line] })
const disputed = {
  dimension: 'evidence',
  basis: cite('goal'),
  excerpt: cite('prompt'),
  conflict: '费率资料缺少适用日期，无法确定对应时期。',
}

test('a file probe keeps the public prompt and separates input creation from independent derivation', async () => {
  const calls: DecisionInput[] = []
  let usage = 0
  const onUsage = () => {
    usage++
  }
  const generated = await createFileProbe({ ...probe, onUsage }, async (request) => {
    calls.push(request)
    assert.equal(request.signal, probe.signal)
    request.onUsage?.({ input: 1, output: 1 })
    assert.doesNotMatch(JSON.stringify(request), /私有|"total\\?":6/)
    if (calls.length === 1) {
      assert.doesNotMatch(JSON.stringify(request), /业务要求|内部资料/)
      assert.equal(request.tool.name, 'submit_file_inputs')
      assert.deepEqual(request.context, {
        previous: [{ prompt: previous.prompt, inputs: original.inputs, outputs: Object.keys(outputs) }],
        purpose: probe.purpose,
        feedback: probe.feedback,
      })
      return { inputs }
    }
    assert.equal(request.tool.name, 'submit_file_outputs')
    assert.deepEqual(request.context, {
      goal: probe.goal,
      reference: probe.reference,
      prompt: previous.prompt,
      inputs,
      outputs: Object.keys(outputs),
    })
    return { outputs }
  })
  assert.equal(usage, 2)
  assert.equal(generated.prompt, previous.prompt)
  assert.equal(generated.purpose, probe.purpose)
  assert.deepEqual(generated.fileTask, { inputs, outputs })
})

test('wrong input paths, invalid text and exact replays stop before any derivation', async () => {
  for (const invalid of [
    undefined,
    null,
    [],
    {},
    { ...inputs, extra: '' },
    { ...inputs, 'rates.json': 42 },
    { ...inputs, 'data/金额.csv': '\0' },
    { ...inputs, 'rates.json': '\ud800' },
    original.inputs,
  ]) {
    let count = 0
    await assert.rejects(
      createFileProbe(probe, async () => {
        count++
        return { inputs: invalid }
      }),
      SubmissionIssue,
    )
    assert.equal(count, 1)
  }
  await assert.rejects(
    createFileProbe({ ...probe, previous: [] }, async () => assert.fail()),
    SubmissionIssue,
  )
  await assert.rejects(
    createFileProbe({ ...probe, previous: [previous, check] }, async () => ({ inputs })),
    SubmissionIssue,
  )
})

test('file protocol only reaches derivation and review, where independence is checked per requirement', async () => {
  const protocol: EvaluationProtocol = {
    scenario: 'given',
    basis: 'explicit',
    information: '日常随附费率表。',
    requirements: [{ id: 'R1', source: 'goal', quote: probe.goal, comparison: '按汇总规则核对' }],
  }
  const file = await createFileProbe({ ...probe, protocol }, async ({ tool, context }) => {
    if (tool.name === 'submit_file_inputs') {
      assert.doesNotMatch(JSON.stringify(context), /protocol|随附费率表/)
      return { inputs }
    }
    assert.partialDeepStrictEqual(context, { protocol })
    return { outputs }
  })
  const requirements = ['关联多张表', '核对备注']
  const result = await reviewFileProbe(
    { ...probe, check: file, protocol, requirements },
    async ({ context, tool }) => {
      assert.partialDeepStrictEqual(context, { protocol })
      assert.ok((tool.parameters.required as string[]).includes('independentCoverage'))
      return {
        ...accepted, covers: [1, 2], independentCoverage: [1], novelCoverage: [],
        origins: [{ requirement: 1, method: 'original', records: [
          cite('inputs/data/金额.csv', 2), cite('inputs/rates.json'),
        ] }],
      }
    },
  )
  assert.deepEqual(result.covers, requirements)
  assert.deepEqual(result.independentCoverage, [requirements[0]])
  assert.deepEqual(result.novelCoverage, [])
})

test('station codes in a linked JSON dictionary can change in generation and review without numeric coercion', async () => {
  const sample = {
    'rules.json': '{"01":{"k":1,"b":2,"max":8},"02":{"k":2,"b":0,"max":9},"03":{"k":1,"b":0,"max":1}}',
    'readings.csv': 'id,sid,raw,flag\na,01,1,OK\nb,02,2,OK\nc,03,3,OK',
  }
  const changed = {
    'rules.json': '{"007":{"b":3,"max":8,"k":1},"07":{"k":2,"b":0,"max":9},"04":{"k":3,"b":0,"max":1}}',
    'readings.csv': 'id,sid,raw,flag\r\na,"007",4,OK\r\nb,07,5,OK',
  }
  const original = {
    ...previous,
    prompt: 'Multiply by k and add b for each station.',
    fileTask: { inputs: sample, outputs: { 'values.json': '[3,4,3]' } },
  }
  const request = { ...probe, previous: [original] }
  const derived = await createFileProbe(request, async ({ tool }) =>
    tool.name === 'submit_file_inputs' ? { inputs: changed } : { outputs: { 'values.json': '[7,10]' } },
  )
  assert.deepEqual(derived.fileTask?.inputs, changed)
  assert.equal((await reviewFileProbe({ ...request, check: derived }, async () => accepted)).status, 'accept')
  const broken = { ...changed, 'readings.csv': changed['readings.csv'].replace('b,07,', 'b,7,') }
  const missing = await createFileProbe(request, async ({ tool }) =>
    tool.name === 'submit_file_inputs' ? { inputs: broken } : { outputs: { 'values.json': '[7,null]' } },
  )
  for (const allow of [true, false]) {
    const review = await reviewFileProbe({ ...request, check: missing }, async ({ context }) => {
      for (const [name, text] of Object.entries(broken))
        assert.partialDeepStrictEqual(context, { sources: { ['inputs/' + name]: numbered(text) } })
      return allow
        ? accepted
        : {
            ...accepted,
            evidence: 'revise',
            counterexample: {
              ...disputed,
              excerpt: cite('inputs/readings.csv', 3),
              conflict: '字典含 07，但不含编号 7。',
            },
          }
    })
    assert.equal(review.status, allow ? 'accept' : 'revise')
  }
})

test('a sample does not impose a schema or transfer output equivalence to inputs', async () => {
  for (const update of [
    { 'rates.json': '[]' },
    { 'rates.json': '[{"id":"01"}]' },
    { 'rates.json': '[{"rate":"3","id":"02"}]' },
    { 'rates.json': '[{"rate":3,"rate":1,"id":"02"}]' },
    { 'data/金额.csv': 'n,id\n4,02' },
    { 'data/金额.csv': 'id,n\n02' },
    { 'data/金额.csv': 'id,n\r\n"01",3', 'rates.json': '[{"rate":2.0,"id":"01"}]' },
  ]) {
    const changed = { ...original.inputs, ...update }
    const entry = await createFileProbe(probe, async ({ tool }) =>
      tool.name === 'submit_file_inputs' ? { inputs: changed } : { outputs },
    )
    let reviewed = false
    const review = await reviewFileProbe({ ...probe, check: entry }, async ({ context }) => {
      reviewed = true
      for (const [name, text] of Object.entries(changed))
        assert.partialDeepStrictEqual(context, { sources: { ['inputs/' + name]: numbered(text) } })
      return {
        ...accepted,
        independence: 'revise',
        counterexample: {
          dimension: 'independence',
          basis: cite('previous/1/prompt'),
          excerpt: cite('prompt'),
          conflict: '只改变文件表示方式。',
        },
      }
    })
    assert.equal(reviewed, true)
    assert.equal(review.status, 'revise')
  }
})

test('a new prompt can carry task data alongside unchanged files and must survive retries verbatim', async () => {
  const prompt = '  按费率汇总第二列。\n'
  const input = { prompt, inputs: original.inputs }
  for (const resumeInput of [input, undefined]) {
    const calls: string[] = []
    const result = await createFileProbe({ ...probe, resumeInput }, async ({ tool, context }) => {
      calls.push(tool.name)
      if (tool.name === 'submit_file_inputs') {
        assert.deepEqual(tool.parameters.required, ['inputs'])
        assert.ok(Object.hasOwn(tool.parameters.properties as object, 'prompt'))
        return input
      }
      assert.equal((context as Check).prompt, prompt)
      return { outputs }
    })
    assert.equal(result.prompt, prompt)
    assert.deepEqual(result.fileTask?.inputs, original.inputs)
    assert.deepEqual(
      calls,
      resumeInput ? ['submit_file_outputs'] : ['submit_file_inputs', 'submit_file_outputs'],
    )
    assert.equal((await reviewFileProbe({ ...probe, check: result }, async () => accepted)).status, 'accept')
  }
  const replay = { ...check, fileTask: { inputs: original.inputs, outputs } }
  assert.throws(() => checkFileContract(replay, fileExamples([previous])), /重复/)
})

test('a file task without attachments needs a prompt and never gains extra input paths', async () => {
  const sample = { ...previous, fileTask: { inputs: {}, outputs } }
  for (const value of [
    {},
    { prompt: ' ' },
    { prompt: '\ud800' },
    { prompt: 'bad\0' },
    { prompt: 'test', inputs: { extra: 'x' } },
    { prompt: sample.prompt },
  ]) {
    let calls = 0
    await assert.rejects(
      createFileProbe({ ...probe, previous: [sample] }, async () => {
        calls++
        return value
      }),
      SubmissionIssue,
    )
    assert.equal(calls, 1)
  }
})

test('a solver cannot change the output set, return malformed files or claim ambiguous rules', async () => {
  for (const invalid of [
    { invalid: true, outputs },
    { outputs: null },
    {},
    { outputs: { ...outputs, extra: '' } },
    { outputs: { 'report.json': '{}' } },
    { outputs: { ...outputs, 'report.json': '{"x":1,"x":2}' } },
    { outputs: { ...outputs, 'report.json': '私有内容' } },
    { outputs: { ...outputs, '备注.txt': '\udfff' } },
  ]) {
    await assert.rejects(
      createFileProbe(probe, async (request) =>
        request.tool.name === 'submit_file_inputs' ? { inputs } : invalid,
      ),
      (error) => {
        assert.ok(error instanceof SubmissionIssue)
        assert.doesNotMatch(error.message, /私有内容|新答案/)
        return true
      },
    )
  }
})

test('reviewer sees only the new expectations and cannot return answer text through feedback', async () => {
  const review = await reviewFileProbe({ ...probe, check }, async (request) => {
    assert.equal(request.tool.name, 'submit_file_review')
    assert.deepEqual(request.context, {
      scoringInputs: {
        deliveryPaths: ['report.json', '备注.txt'],
        methods: [
          { id: 'Q1', reads: ['inventory', 'reply', 'artifact:report.json', 'artifact:备注.txt'] },
          { id: '@file:report.json', reads: ['artifact:report.json'] },
          { id: '@file:备注.txt', reads: ['artifact:备注.txt'] },
          { id: '@delivery', reads: ['inventory', 'reply'] },
        ],
      },
      sources: {
        goal: numbered(probe.goal),
        reference: numbered(probe.reference),
        prompt: numbered(previous.prompt),
        'inputs/data/金额.csv': numbered(inputs['data/金额.csv']),
        'inputs/rates.json': numbered(inputs['rates.json']),
        'outputs/report.json': numbered(outputs['report.json']),
        'outputs/备注.txt': numbered(outputs['备注.txt']),
        outputNames: numbered('report.json\n备注.txt'),
        'previous/1/prompt': numbered(previous.prompt),
        'previous/1/inputs/data/金额.csv': numbered(original.inputs['data/金额.csv']),
        'previous/1/inputs/rates.json': numbered(original.inputs['rates.json']),
      },
      purpose: check.purpose,
    })
    assert.doesNotMatch(JSON.stringify(request), /私有/)
    return accepted
  })
  assert.equal(review.status, 'accept')
  for (const status of ['revise', 'clarify']) {
    const result = await reviewFileProbe({ ...probe, check }, async () => ({
      ...accepted,
      evidence: status,
      answer: 'revise',
      counterexample: disputed,
      reason: outputs['备注.txt'],
    }))
    assert.equal(result.status, status)
    assert.doesNotMatch(JSON.stringify(result), /新答案/)
  }
  for (const answer of [undefined, ['accept'], true, '新答案']) {
    await assert.rejects(
      reviewFileProbe({ ...probe, check }, async () => ({ ...accepted, answer })),
      SubmissionIssue,
    )
  }
  await assert.rejects(
    reviewFileProbe({ ...probe, check: previous }, async () => assert.fail()),
    SubmissionIssue,
  )
})

test('file answer rejection must cite actual input and expected file content', async () => {
  const example = {
    dimension: 'answer',
    basis: cite('inputs/data/金额.csv', 2),
    excerpt: cite('outputs/report.json'),
    conflict: '核对 02 对总价的贡献。',
  }
  for (const counterexample of [
    undefined,
    { ...example, basis: '02,9' },
    { ...example, excerpt: cite('inputs/data/金额.csv', 2) },
    { ...example, excerpt: cite('outputs/report.json', 2) },
    { ...example, excerpt: cite('previous/1/outputs/备注.txt') },
    { ...example, basis: cite('previous/1/inputs/data/金额.csv', 2) },
  ]) {
    await assert.rejects(
      reviewFileProbe({ ...probe, check }, async () => ({ ...accepted, answer: 'revise', counterexample })),
      (error) => error instanceof SubmissionIssue && !/02,|total|私有/.test(error.message),
    )
  }
  const result = await reviewFileProbe({ ...probe, check }, async () => ({
    ...accepted,
    answer: 'revise',
    counterexample: example,
  }))
  assert.equal(result.revise, 'answer')
  assert.deepEqual(result.counterexample, { ...example, basis: '02,4', excerpt: outputs['report.json'] })
  const both = { ...accepted, answer: 'revise', format: 'revise' }
  const format = { ...example, dimension: 'format', excerpt: cite('outputNames', 2) }
  const named = await reviewFileProbe({ ...probe, check }, async () => ({ ...both, counterexample: format }))
  assert.equal(named.revise, 'answer')
  assert.equal(named.counterexample?.excerpt, '备注.txt')
  await assert.rejects(
    reviewFileProbe({ ...probe, check }, async () => ({
      ...both,
      information: 'revise',
      counterexample: format,
    })),
    SubmissionIssue,
  )
  assert.doesNotMatch(result.reason, /02,|total|贡献/)
})

test('cancellation and infrastructure errors cannot become retryable content failures', async () => {
  const controller = new AbortController()
  const signal = controller.signal
  const failure = new Error('connection closed')
  await assert.rejects(
    createFileProbe(probe, async () => {
      throw failure
    }),
    (error) => error === failure,
  )
  await assert.rejects(
    createFileProbe({ ...probe, signal }, async () => {
      controller.abort()
      return { inputs }
    }),
    { name: 'AbortError' },
  )
  await assert.rejects(
    reviewFileProbe({ ...probe, signal, check }, async () => assert.fail()),
    { name: 'AbortError' },
  )
})

test(
  'real Pi uses separate tool submissions for inputs, expected files and review',
  {
    skip: process.env.HG_CUSTOMIZATION_PI_BIN ? false : 'Set HG_CUSTOMIZATION_PI_BIN to Pi 1.10.0',
  },
  async (t) => {
    const scoring = {
      criteria: [
        {
          id: 'sum',
          kind: 'json',
          path: 'report.json',
          requirement: '总额',
          expected: outputs['report.json'],
        },
        { id: 'note', kind: 'text', path: '备注.txt', requirement: '备注', expected: outputs['备注.txt'] },
      ],
      tests: [{ name: 'author-sample', artifacts: outputs, expected: { sum: 'pass', note: 'pass' } }],
    }
    const controls = [
      {
        name: '金额错误但备注正确',
        artifacts: { ...outputs, 'report.json': '{"total":12}' },
        expected: { sum: 'fail', note: 'pass' },
      },
    ]
    const rounds = new Map<string, object>([
      ['submit_file_inputs', { inputs }],
      ['submit_file_outputs', { outputs, scoring }],
      ['submit_file_review', { ...accepted, controls }],
    ])
    const calls: string[] = []
    const bodies: string[] = []
    const server = createServer(async (req, res) => {
      const body = await text(req)
      const name = JSON.parse(body).tools[0].function.name
      calls.push(name)
      bodies.push(body)
      const call = {
        index: 0,
        id: 'case',
        type: 'function',
        function: { name, arguments: JSON.stringify(rounds.get(name)) },
      }
      const chunk = (delta: object, finish_reason: string | null) => {
        const data = {
          id: 'local',
          object: 'chat.completion.chunk',
          created: 1,
          model: 'deepseek-flash',
          choices: [{ index: 0, delta, finish_reason }],
        }
        res.write('data: ' + JSON.stringify(data) + '\n\n')
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      chunk({ role: 'assistant', tool_calls: [call] }, null)
      chunk({}, 'tool_calls')
      res.end('data: [DONE]\n\n')
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    t.after(() => {
      server.closeAllConnections()
      server.close()
    })
    const address = server.address()
    assert.ok(address && typeof address !== 'string')
    const model = {
      ...probe.model,
      model: 'deepseek-flash',
      baseUrl: 'http://127.0.0.1:' + address.port + '/v1',
    }
    const args = { ...probe, model, signal: AbortSignal.timeout(30000) }
    const generated = await createFileProbe(args)
    assert.deepEqual(generated.fileTask, { inputs, outputs })
    assert.deepEqual(generated.scoring, scoring)
    const result = await reviewFileProbe({ ...args, check: generated })
    assert.equal(result.status, 'accept')
    assert.deepEqual(result.controls, controls)
    assert.deepEqual(calls, [...rounds.keys()])
    assert.doesNotMatch(bodies.join(''), /私有旧答案|私有规则/)
    assert.doesNotMatch(bodies[0], /业务要求|内部资料|scoring|controls/)
    assert.doesNotMatch(bodies[1], /新答案|覆盖多个编号/)
    assert.match(bodies[2], /新答案/)
    assert.doesNotMatch(bodies[2], /author-sample/)
  },
)
