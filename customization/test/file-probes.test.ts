import { scopeFeedback } from '../src/probe-feedback.ts'
import { comparisonSnapshot } from '../src/console-snapshot.ts'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { text } from 'node:stream/consumers'
import { test } from 'node:test'
import type { Check, Comparison, EvaluationProtocol } from '../contract.ts'
import { evaluateAnswers, prepareGrading } from '../src/evaluation/engine.ts'
import { checkFileContract, createFileProbe, fileExamples, reviewFileProbe } from '../src/file-probes.ts'
import { numbered } from '../src/protocol.ts'
import { SubmissionIssue, type DecisionInput } from '../src/planner.ts'
import { startFakeOpenAIServer } from './trial-session-fixture.ts'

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
const proposal = { prompt: '按费率汇总。', inputs, deliverables: ['report.json', '备注.txt'] }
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
  issues: [],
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
      return proposal
    }
    assert.equal(request.tool.name, 'submit_file_outputs')
    assert.deepEqual(request.context, {
      goal: probe.goal,
      reference: probe.reference,
      purpose: probe.purpose,
      prompt: previous.prompt,
      inputs,
      outputs: Object.keys(outputs),
      outputMode: 'fixed',
      reply: 'optional',
    })
    return { outputs }
  })
  assert.equal(usage, 2)
  assert.equal(generated.prompt, previous.prompt)
  assert.equal(generated.purpose, probe.purpose)
  assert.deepEqual(generated.fileTask, { inputs, outputs, deliverables: proposal.deliverables })
})

test('a fixed daily request survives new fixtures and derivation retries without inherited delivery hints', async () => {
  const dailyRequest = '按惯例汇总。'
  const protocol: EvaluationProtocol = {
    scenario: 'retained', dailyRequest, basis: 'explicit', information: '按惯例处理', requirements: [],
  }
  const previous = [{ ...check, prompt: '附加说明', fileTask: original }]
  const generated = await createFileProbe({ ...probe, previous, protocol }, async request => {
    if (request.tool.name === 'submit_file_inputs') {
      assert.doesNotMatch(JSON.stringify(request.context), /附加说明|report.json|备注.txt|私有/)
      assert.ok(!Object.hasOwn(request.tool.parameters.properties as object, 'prompt'))
      return { ...proposal, prompt: '附加说明' }
    }
    assert.equal(request.tool.name, 'submit_file_outputs')
    assert.match(JSON.stringify(request.context), /report.json/)
    return { outputs }
  })
  assert.equal(generated.prompt, dailyRequest)
  assert.deepEqual(generated.fileTask, { inputs, outputs, deliverables: proposal.deliverables, actorView: 'daily' })
  assert.equal(fileExamples([generated])[0].actorView, 'daily')
  const prompt = '这是用户提供的原话，请生成 report.json。'
  const resumed = await createFileProbe({ ...probe, previous, protocol, resumeInput: { ...proposal, prompt } },
    async () => ({ outputs }))
  assert.equal(resumed.prompt, prompt)
  assert.equal(resumed.fileTask?.actorView, undefined)
  const retained = await createFileProbe({ ...probe, protocol: { ...protocol, dailyRequest: undefined } },
    async ({ tool }) => tool.name === 'submit_file_inputs' ? proposal : { outputs })
  assert.equal(retained.prompt, probe.previous[0].prompt)
  assert.equal(retained.fileTask?.actorView, undefined)
  await assert.rejects(createFileProbe({ ...probe, previous: [generated] }, async () => ({ inputs })),
    /完整的日常文件任务题面/)
  const replyOnly = await createFileProbe({ ...probe, previous, protocol }, async ({ tool }) =>
    tool.name === 'submit_file_inputs' ? { inputs: { 'other.csv': '42' }, deliverables: [] } : { expected: '42' })
  assert.equal(replyOnly.prompt, dailyRequest)
  assert.deepEqual(replyOnly.fileTask?.inputs, { 'other.csv': '42' })
  assert.deepEqual(replyOnly.fileTask?.outputs, {})
})

test('a file criterion supplies the missing JSON reference only under an explicitly authorized key and tolerances', async () => {
  const path = 'report.json'
  const rule = { kind: 'json' as const, key: 'id', absoluteTolerance: 0.1, relativeTolerance: 0.05 }
  const prior = { ...previous, fileTask: {
    ...original, outputs: { ...original.outputs, [path]: '[]' }, evaluators: { [path]: rule },
  } }
  const expected = '[{"id":"A","n":1},{"id":"B","n":20}]'
  const item = { id: 'rows', kind: 'json', requirement: 'report', path, expected }
  const goal = 'report.json 按 id 比较，绝对容差 0.1，相对容差 0.05。'
  const protocol: EvaluationProtocol = {
    scenario: 'given', basis: 'explicit', information: '交付 report.json。', requirements: [],
  }
  const unbound = await createFileProbe({ ...probe, previous: [prior], proposedInput: proposal }, async () => ({ outputs }))
  assert.equal(unbound.fileTask?.evaluators, undefined)
  const suppliedReview = await reviewFileProbe({ ...probe, check: prior, previous: [], userProvided: true },
    async ({ context }) => {
      assert.deepEqual((context as { evaluators: unknown }).evaluators, prior.fileTask.evaluators)
      return accepted
    })
  assert.equal(suppliedReview.status, 'accept')
  const derive = (criteria: unknown[], given = { '备注.txt': outputs['备注.txt'] }) => createFileProbe({
    ...probe, goal, protocol, previous: [prior], proposedInput: proposal,
  }, async () => ({ outputs: given, scoring: { criteria }, evaluators: { [path]: rule } }))
  const generated = await derive([item])
  assert.deepEqual(generated.fileTask!.outputs, { ...outputs, [path]: expected })
  assert.deepEqual(generated.scoring!.criteria, [{ ...item, ...rule }])
  assert.deepEqual(checkFileContract(generated, fileExamples([prior])), generated.fileTask)
  const row: Comparison = { kind: 'validation', source: 'user', check: generated }
  const grading = await prepareGrading(row, probe)
  assert.equal(grading.status, 'validated', grading.reason)
  assert.deepEqual(grading.methods.map(m => m.id), ['rows', '@file:备注.txt', '@file:report.json', '@delivery'])
  const answer = (n: number) => ({
    output: '', durationMs: 1, skillRead: null, artifacts: {
      ...outputs, [path]: JSON.stringify([{ id: 'B', n }, { id: 'A', n: 1.09 }]),
    },
  })
  row.original = answer(21)
  row.candidate = answer(21.1)
  const [good, bad] = await evaluateAnswers(row, ['original', 'candidate'], probe)
  assert.equal(good.status, 'pass')
  assert.equal(bad.status, 'fail')
  assert.equal(bad.findings!.find(f => f.id === '@file:report.json')!.status, 'fail')
  for (const criteria of [
    [{ ...item, kind: 'model' }], [{ ...item, kind: 'text' }], [{ ...item, key: 'n' }],
    [{ ...item, absoluteTolerance: 0.5 }], [{ ...item, relativeTolerance: 0 }],
    [{ ...item, expected: '[{"n":2}]' }], [item, { ...item, id: 'other', expected: '[]' }],
  ]) await assert.rejects(derive(criteria), /report\.json/)
  const supplied = { ...outputs, [path]: '[]' }
  await assert.rejects(derive([{ ...item, expected: '[]', absoluteTolerance: 0 }], supplied), /absoluteTolerance/)
  await assert.rejects(derive([{ ...item, expected: '[]', key: 'other' }], supplied), /key/)
  const explicit = await derive([{ ...item, expected: '[]' }], supplied)
  assert.equal(explicit.scoring!.criteria[0].absoluteTolerance, 0.1)
  const separate = await derive([{ ...item, kind: 'model' }], supplied)
  assert.deepEqual(separate.fileTask!.outputs, supplied)
  assert.deepEqual(separate.fileTask!.evaluators, prior.fileTask.evaluators)
  assert.equal(Object.hasOwn(item, 'key'), false)
  assert.equal(prior.fileTask.outputs[path], '[]')
})

test('a second CSV criterion at grading cannot narrow a fixed tolerance or move its center', async () => {
  const path = 'total.csv'
  const expected = 'total\n1.00'
  const grade = async (overrides = {}) => {
    const row: Comparison = {
      kind: 'validation', source: 'user',
      check: {
        ...check,
        fileTask: { inputs: {}, outputs: { [path]: expected }, evaluators: { [path]: { kind: 'csv', absoluteTolerance: 0.1 } } },
        scoring: { criteria: [{ kind: 'csv', id: 'number', path, requirement: 'total', expected: 'total\n1.0', ...overrides }] },
      },
      candidate: { output: '', skillRead: null, durationMs: 1, artifacts: { [path]: 'total\n1.05' } },
    }
    const record = await prepareGrading(row, probe)
    if (record.status !== 'validated') return record
    return (await evaluateAnswers(row, ['candidate'], probe))[0]
  }
  assert.equal((await grade()).status, 'pass')
  assert.equal((await grade({ absoluteTolerance: 0 })).status, 'invalid')
  assert.equal((await grade({ expected: 'total\n0.91' })).status, 'invalid')
})

test('a delegated check preserves binary input bytes and rejects a replay in another encoding', async () => {
  const prompt = 'Describe the attachment.'
  const attachment = Buffer.from('AB').toString('base64')
  const resumeInput = {
    prompt, inputs: { 'blob.dat': attachment }, encodings: { 'blob.dat': 'base64' as const }, deliverables: [],
  }
  const variant = await createFileProbe({ ...probe, previous: [], resumeInput }, async () => ({ expected: 'two bytes' }))
  assert.deepEqual(variant.fileTask?.inputs, resumeInput.inputs)
  assert.deepEqual(variant.fileTask?.encodings, resumeInput.encodings)
  await assert.rejects(createFileProbe({
    ...probe, previous: [variant], resumeInput: { prompt, inputs: { 'blob.dat': 'AB' }, deliverables: [] },
  }, async () => assert.fail('replay reached derivation')), /重复/)
})

test('a new service case keeps its own delivery scope independent of earlier files and order', async () => {
  const locked = { ...previous, fileTask: { ...original, reply: 'forbidden' as const, actorView: 'daily' as const } }
  const service = { routes: [{ method: 'GET' as const, path: '/stock', response: '42' }] }
  const scope = { conditions: ['store A'], doubts: ['confirm the date'], provenance: { source: 'inventory' } }
  for (const prior of [[locked, check], [check, locked], []]) {
    const task = await createFileProbe({
      ...probe, scope, previous: prior, resumeInput: { prompt: 'Stock?', service },
    }, async ({ context, aids }) => {
      assert.equal(aids, undefined)
      assert.partialDeepStrictEqual(context, { ...scope, purpose: probe.purpose, prompt: 'Stock?', outputs: [] })
      assert.doesNotMatch(JSON.stringify(context), /report.json|forbidden|私有旧答案/)
      return { expected: '42' }
    })
    assert.equal(task.fileTask?.reply, undefined)
    assert.equal(task.fileTask?.actorView, undefined)
    assert.deepEqual(task.fileTask?.outputs, {})
  }
})

test('delegated Pi can inspect just this binary input and derive two different answers offline', {
  skip: !!process.env.HG_CUSTOMIZATION_PI_BIN && !!(process.env.HG_BWRAP_BIN || process.env.HG_CODEX_BIN)
    ? false : 'Requires offline Pi SDK and Bubblewrap',
}, async t => {
  const reads: string[] = []
  const contexts: string[] = []
  const baseUrl = await startFakeOpenAIServer(t, ({ turn, lastToolResult, messages }) => {
    if (turn % 2) {
      contexts.push(JSON.stringify(messages))
      return { tool: { name: 'analyze_python', args: {
        code: 'print(sorted(workspace), len(workspace["input.bin"]), workspace["input.bin"][-1])',
      } } }
    }
    const text = lastToolResult?.text ?? ''
    reads.push(text)
    return { tool: { name: 'submit_file_outputs', args: { expected: text.includes('120000 41') ? '41' : '42' } } }
  })
  const model = { ...probe.model, model: 'deepseek-flash', baseUrl }
  const scope = { conditions: ['bytes in order'], doubts: ['empty file?'], provenance: { source: 'local data' } }
  for (const byte of [41, 42]) {
    const data = Buffer.alloc(120000)
    data[data.length - 1] = byte
    const result = await createFileProbe({
      ...probe, model, scope, signal: AbortSignal.timeout(30000),
      resumeInput: { prompt: 'Read last byte', inputs: { 'input.bin': data.toString('base64') }, encodings: { 'input.bin': 'base64' } },
    })
    const context = contexts.at(-1)!
    assert.match(context, /bytes in order/)
    assert.match(context, /empty file/)
    assert.match(context, /local data/)
    assert.doesNotMatch(context, /私有旧答案|report.json|rates.json|A{100}/)
    assert.match(reads.at(-1)!, new RegExp("\\['input.bin'\\] 120000 " + byte))
    assert.equal(result.expected, String(byte))
  }
})

test('unsafe input paths, invalid text and exact replays stop before any derivation', async () => {
  for (const invalid of [
    null,
    [],
    { ...inputs, '../escape': '' },
    { ...inputs, 'rates.json': 42 },
    { ...inputs, 'data/金额.csv': '\0' },
    { ...inputs, 'rates.json': '\ud800' },
    original.inputs,
  ]) {
    let count = 0
    await assert.rejects(
      createFileProbe(probe, async () => {
        count++
        return { ...proposal, inputs: invalid }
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
    createFileProbe({ ...probe, previous: [previous, check] }, async () => proposal),
    SubmissionIssue,
  )
})

test('a detailed file example keeps its business rules without inheriting a short-trigger requirement', async () => {
  const protocol: EvaluationProtocol = {
    scenario: 'retained', basis: 'explicit', information: '每天提供两份附件。', requirements: [],
    dailyRequest: '汇总。',
  }
  const fileTask = { ...check.fileTask!, actorView: 'daily' as const }
  for (const prompt of [check.prompt, protocol.dailyRequest!]) {
    const daily = prompt === protocol.dailyRequest
    const result = await reviewFileProbe({ ...probe, check: { ...check, fileTask, prompt }, protocol }, async ({ context }) => {
      assert.partialDeepStrictEqual(context, {
        requestScope: daily ? 'daily' : 'other',
        protocol: { scenario: protocol.scenario, information: protocol.information },
      })
      const input = context as { protocol: EvaluationProtocol }
      assert.equal(input.protocol.dailyRequest, daily ? prompt : undefined)
      return accepted
    })
    assert.equal(result.status, 'accept')
  }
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
      return proposal
    }
    assert.partialDeepStrictEqual(context, { protocol })
    return { outputs }
  })
  const requirements = ['关联多张表', '核对备注']
  const result = await reviewFileProbe(
    { ...probe, check: file, protocol, requirements },
    async ({ context, tool }) => {
      assert.partialDeepStrictEqual(context, { protocol })
      assert.ok(!(tool.parameters.required as string[]).includes('origins'))
      return {
        ...accepted,
        origins: [{ requirement: 1, method: 'original', records: [
          cite('inputs/data/金额.csv', 2), cite('inputs/rates.json'),
        ] }, { requirement: 2, method: 'unknown' }],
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
    tool.name === 'submit_file_inputs' ? { prompt: original.prompt, deliverables: ['values.json'], inputs: changed } : { outputs: { 'values.json': '[7,10]' } },
  )
  assert.deepEqual(derived.fileTask?.inputs, changed)
  assert.equal((await reviewFileProbe({ ...request, check: derived }, async () => accepted)).status, 'accept')
  const broken = { ...changed, 'readings.csv': changed['readings.csv'].replace('b,07,', 'b,7,') }
  const missing = await createFileProbe(request, async ({ tool }) =>
    tool.name === 'submit_file_inputs' ? { prompt: original.prompt, deliverables: ['values.json'], inputs: broken } : { outputs: { 'values.json': '[7,null]' } },
  )
  for (const allow of [true, false]) {
    const review = await reviewFileProbe({ ...request, check: missing }, async ({ context }) => {
      for (const [name, text] of Object.entries(broken))
        assert.partialDeepStrictEqual(context, { sources: { ['inputs/' + name]: numbered(text) } })
      return allow
        ? accepted
        : {
            ...accepted,
            issues: [{
              ...disputed,
              excerpt: cite('inputs/readings.csv', 3),
              conflict: '字典含 07，但不含编号 7。',
            }],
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
      tool.name === 'submit_file_inputs' ? { ...proposal, inputs: changed } : { outputs },
    )
    let reviewed = false
    const review = await reviewFileProbe({ ...probe, check: entry }, async ({ context }) => {
      reviewed = true
      for (const [name, text] of Object.entries(changed))
        assert.partialDeepStrictEqual(context, { sources: { ['inputs/' + name]: numbered(text) } })
      return {
        ...accepted,
        issues: [{
          dimension: 'independence',
          basis: cite('previous/1/prompt'),
          excerpt: cite('prompt'),
          conflict: '只改变文件表示方式。',
        }],
      }
    })
    assert.equal(reviewed, true)
    assert.equal(review.status, 'revise')
  }
})

test('a new prompt can carry task data alongside unchanged files and must survive retries verbatim', async () => {
  const prompt = '  按费率汇总第二列。\n'
  const input = { ...proposal, prompt, inputs: original.inputs }
  for (const resumeInput of [input, undefined]) {
    const calls: string[] = []
    const result = await createFileProbe({ ...probe, resumeInput }, async ({ tool, context }) => {
      calls.push(tool.name)
      if (tool.name === 'submit_file_inputs') {
        assert.ok(Object.hasOwn(tool.parameters.properties as object, 'prompt'))
        assert.ok(Object.hasOwn(tool.parameters.properties as object, 'question'))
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

test('a file task without attachments needs a prompt and may add new inputs', async () => {
  const sample = { ...previous, fileTask: { inputs: {}, outputs } }
  const variant = await createFileProbe({ ...probe, previous: [sample] }, async ({ tool }) =>
    tool.name === 'submit_file_inputs' ? { ...proposal, prompt: 'test', inputs: { extra: 'x' } } : { outputs })
  assert.deepEqual(variant.fileTask?.inputs, { extra: 'x' })
  for (const value of [
    {},
    { prompt: ' ' },
    { prompt: '\ud800' },
    { prompt: 'bad\0' },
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
    { outputs, reply: 'forbidden' },
    { outputs, presenceOnly: ['备注.txt'] },
    { outputs: { ...outputs, 'report.json': '{"x":1,"x":2}' } },
    { outputs: { ...outputs, 'report.json': '私有内容' } },
    { outputs: { ...outputs, '备注.txt': '\udfff' } },
  ]) {
    await assert.rejects(
      createFileProbe(probe, async (request) =>
        request.tool.name === 'submit_file_inputs' ? proposal : invalid,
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
        outputMode: 'fixed', replyMode: 'optional', promptedPaths: ['report.json', '备注.txt'], promptedReply: null,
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
      issues: [{ ...disputed, clarify: status === 'clarify' }],
      reason: outputs['备注.txt'],
    }))
    assert.equal(result.status, status)
    assert.doesNotMatch(JSON.stringify(result), /新答案/)
  }
  for (const answer of [undefined, ['accept'], true, '新答案']) {
    await assert.rejects(
      reviewFileProbe({ ...probe, check }, async () => ({ issues: answer })),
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
      reviewFileProbe({ ...probe, check }, async () => ({ issues: [counterexample] })),
      (error) => error instanceof SubmissionIssue && !/02,|total|私有/.test(error.message),
    )
  }
  const result = await reviewFileProbe({ ...probe, check }, async () => ({
    ...accepted,
    issues: [example],
  }))
  assert.equal(result.revise, 'answer')
  assert.deepEqual(result.issues?.[0], {
    ...example, basis: '02,4', excerpt: outputs['report.json'],
    locations: {
      basis: { source: 'inputs/data/金额.csv', first: 2, last: 2 },
      excerpt: { source: 'outputs/report.json', first: 1, last: 1 },
    },
  })
  const format = { ...example, dimension: 'format', excerpt: cite('outputNames', 2) }
  const named = await reviewFileProbe({ ...probe, check }, async () => ({ issues: [format, example] }))
  assert.equal(named.revise, 'answer')
  assert.equal(named.issues?.[0]?.excerpt, '备注.txt')
  await assert.rejects(
    reviewFileProbe({ ...probe, check }, async () => ({
      issues: [format, { ...example, excerpt: cite('inputs/rates.json') }],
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
      return proposal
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
    skip: process.env.HG_CUSTOMIZATION_PI_BIN ? false : 'Set HG_CUSTOMIZATION_PI_BIN to the local Pi SDK executable',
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
      ['submit_file_inputs', proposal],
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
    assert.deepEqual(generated.fileTask, { inputs, outputs, deliverables: proposal.deliverables })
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

test('incomplete scope is visible on an approved public case without exporting review text or sealed material', async () => {
  const entry = { kind: 'measurement', goalLines: [1, 1], arbitrary: 'do-not-echo' }
  const review = await reviewFileProbe({ ...probe, check }, async ({ tool }) => {
    assert.ok(Object.hasOwn(tool.parameters.properties!, 'scopeLimits'))
    return { ...accepted, scopeLimits: [entry, entry] }
  })
  assert.equal(review.status, 'accept')
  assert.deepEqual(review.scopeLimits, [{ kind: 'measurement', goalLines: [1] }])
  const row: Comparison = { kind: 'development', source: 'agent', check, review }
  assert.deepEqual(comparisonSnapshot(row, false).review?.scopeLimits, review.scopeLimits)
  assert.deepEqual(scopeFeedback(row).scopeLimits?.map(l => l.kind), ['measurement'])
  assert.doesNotMatch(JSON.stringify(scopeFeedback(row)), /do-not-echo|新答案|私有/)
  for (const hidden of [{ ...row, kind: 'validation' as const }]) {
    assert.deepEqual(scopeFeedback(hidden), {})
    assert.equal(comparisonSnapshot(hidden, true).review?.scopeLimits, undefined)
  }
  const rejected = await reviewFileProbe({ ...probe, check }, async () => ({
    scopeLimits: [entry], issues: [{ ...disputed, dimension: 'answer', excerpt: cite('outputs/report.json') }],
  }))
  assert.equal(rejected.status, 'revise')
  assert.equal(rejected.revise, 'answer')
})

test('delegation keeps partial file coverage measurable and distinct from a limited inventory check', async () => {
  const submit = (result: Record<string, unknown>) =>
    createFileProbe({ ...probe, resumeInput: proposal }, async () => result)
  const refs = { '备注.txt': '' }
  const partial = await submit({ outputs: refs })
  const limited = await submit({ outputs: refs, presenceOnly: ['report.json'] })
  for (const [task, expected] of [[partial, 'uncertain'], [limited, 'pass']] as const) {
    assert.deepEqual(task.fileTask?.outputs, refs)
    assert.deepEqual(task.fileTask?.deliverables, Object.keys(outputs))
    assert.equal(task.scoring, undefined)
    const review = await reviewFileProbe({ ...probe, check: task }, async ({ context }) => {
      assert.partialDeepStrictEqual(context, {
        scoringInputs: expected === 'pass' ? { presenceOnly: ['report.json'] } : { uncheckedFiles: ['report.json'] },
      })
      return accepted
    })
    assert.equal(review.status, 'accept')
    const row: Comparison = { kind: 'development', source: 'agent', check: task,
      original: { output: '', durationMs: 1, skillRead: null, artifacts: { ...outputs, ...refs } } }
    assert.equal((await prepareGrading(row, probe)).status, 'validated')
    const [verdict] = await evaluateAnswers(row, ['original'], probe)
    assert.equal(verdict.status, expected)
    assert.equal(verdict.findings?.find(f => f.id === '@file:备注.txt')?.status, 'pass')
  }
  for (const empty of [{}, { outputs: {} }]) await assert.rejects(submit(empty), /report\.json.*备注\.txt.*presenceOnly/)
  const manifest = await submit({ presenceOnly: Object.keys(outputs) })
  assert.deepEqual(manifest.fileTask?.outputs, {})
  assert.equal(manifest.expected, '')
})

test('a resumed file probe preserves a locked scope and a pathless script does not require a reply', async () => {
  const paths = ['A.csv', 'B.csv']
  const resumeInput = {
    prompt: 'Deliver both tables with equal totals.', inputs: {}, deliverables: paths,
    actorView: 'daily' as const, reply: 'forbidden' as const, presenceOnly: [paths[0]],
  }
  const scoring = {
    criteria: [{ kind: 'python', id: 'relation', requirement: 'equal totals', script: 'totals', requiredFiles: paths }],
    scripts: { totals: `def grade(task, answer, params):
    totals = [sum(map(int, answer['artifacts'][p].splitlines())) for p in ('A.csv', 'B.csv')]
    return {'relation': dict(status='pass' if totals[0] == totals[1] else 'fail', reason='compare totals', evidence=str(totals))}` },
  }
  const submit = (result: Record<string, unknown>) =>
    createFileProbe({ ...probe, previous: [], resumeInput }, async ({ context, tool }) => {
      assert.equal(tool.name, 'submit_file_outputs')
      assert.partialDeepStrictEqual(context, { presenceOnly: [paths[0]], reply: 'forbidden' })
      return result
    })
  await assert.rejects(submit({ scoring, presenceOnly: [paths[1]] }), /presenceOnly/)
  await assert.rejects(submit({ scoring, reply: 'required' }), /改写/)
  await assert.rejects(submit({ scoring, expected: 'totals' }), /expected.*scoring/)
  const relation = await submit({ scoring, presenceOnly: paths })
  assert.deepEqual(relation.scoring, scoring)
  assert.deepEqual(relation.fileTask, {
    outputs: {}, inputs: {}, deliverables: paths, reply: 'forbidden', presenceOnly: paths, actorView: 'daily',
  })
  const partial = await submit({ scoring })
  assert.deepEqual(partial.fileTask?.presenceOnly, [paths[0]])
  await reviewFileProbe({ ...probe, previous: [], check: partial }, async ({ context }) => {
    assert.partialDeepStrictEqual(context, { scoringInputs: { presenceOnly: [paths[0]], uncheckedFiles: [paths[1]] } })
    return { issues: [], controls: [
      { name: 'same', artifacts: { 'A.csv': '1', 'B.csv': '1' }, expected: { relation: 'pass' } },
      { name: 'different', artifacts: { 'A.csv': '1', 'B.csv': '2' }, expected: { relation: 'fail' } },
    ] }
  })
})
