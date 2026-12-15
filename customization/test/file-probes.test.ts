import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { text } from 'node:stream/consumers'
import { test } from 'node:test'
import type { Check } from '../contract.ts'
import { checkFileContract, createFileProbe, fileExamples, reviewFileProbe } from '../src/file-probes.ts'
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
      assert.deepEqual((context as { inputs: object }).inputs, broken)
      return { ...accepted, evidence: allow ? 'accept' : 'revise' }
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
      assert.deepEqual((context as { inputs: object }).inputs, changed)
      return { ...accepted, independence: 'revise' }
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
      goal: probe.goal,
      reference: probe.reference,
      prompt: previous.prompt,
      purpose: check.purpose,
      inputs,
      outputs,
      previous: [{ prompt: previous.prompt, inputs: original.inputs, outputs: Object.keys(outputs) }],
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
    const rounds = new Map<string, object>([
      ['submit_file_inputs', { inputs }],
      ['submit_file_outputs', { outputs }],
      ['submit_file_review', accepted],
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
    assert.equal((await reviewFileProbe({ ...args, check: generated })).status, 'accept')
    assert.deepEqual(calls, [...rounds.keys()])
    assert.doesNotMatch(bodies.join(''), /私有旧答案|私有规则/)
    assert.doesNotMatch(bodies[0], /业务要求|内部资料/)
    assert.doesNotMatch(bodies[1], /新答案|覆盖多个编号/)
    assert.match(bodies[2], /新答案/)
  },
)
