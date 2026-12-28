import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Answer, Check, Comparison, FileTask } from '../contract.ts'
import { designChecks, readCheck } from '../src/checks.ts'
import { createTask } from '../src/task-review.ts'
import { createFileProbe, reviewFileProbe } from '../src/file-probes.ts'
import { filePrompt, gradeFiles, publicFiles, validateFileTask } from '../src/file-task.ts'
import { evaluateAnswers, prepareGrading, type GradingContext } from '../src/evaluation/engine.ts'

const request = {
  model: { model: 'fixture', apiKey: 'fake-token', baseUrl: 'https://fixture.invalid' },
  signal: new AbortController().signal,
  goal: 'Explain the total or export the rows as requested.',
}
const context: GradingContext = { ...request, grade: async () => assert.fail('unexpected model call') }
const inputs = { 'rows.csv': 'value\n3\n5' }
const check: Check = {
  label: 'sum', purpose: 'total', prompt: 'Explain the sum.', expected: 'private reference', match: 'rubric',
  fileTask: { inputs, outputs: {} },
}
const answer = (output: string, artifacts: Answer['artifacts'] = {}): Answer =>
  ({ output, durationMs: 1, artifacts, skillRead: null })

test('attachments can require a reply without exposing private content or inventing a file', async () => {
  const view = publicFiles(check)
  assert.deepEqual(view, { inputs, outputs: [] })
  const rendered = filePrompt(check.prompt, view)
  assert.match(rendered, /rows\.csv/)
  assert.doesNotMatch(rendered, /private reference|简短说明|仅生成/)
  const row: Comparison = { kind: 'development', source: 'agent', check, original: answer(''), candidate: answer('8') }
  assert.equal((await prepareGrading(row, context)).status, 'validated')
  const grades = await evaluateAnswers(row, ['original', 'candidate'], {
    ...request,
    grade: async ({ outputs }) => {
      assert.deepEqual(outputs, ['8'])
      return [{ status: 'pass', reason: '3 + 5' }]
    },
  })
  assert.deepEqual(grades.map(g => g.status), ['fail', 'pass'])
})

test('the delivery list is validated separately from references, including empty and binary files', () => {
  const files: FileTask = {
    inputs: {}, deliverables: ['empty.txt', 'photo.png'], outputs: { 'empty.txt': '' },
    encodings: { 'photo.png': 'base64' }, reply: 'forbidden',
  }
  const task = { ...check, fileTask: files }
  const actual = answer('', { 'empty.txt': '', 'photo.png': 'AA==' })
  const view = publicFiles(task)!
  assert.deepEqual(view.outputs, files.deliverables)
  assert.match(filePrompt('只交文件', view), /不提交回答正文/)
  assert.doesNotMatch(filePrompt('只交文件', view), /简短说明/)
  assert.equal(gradeFiles(task, answer('')).status, 'fail')
  assert.equal(gradeFiles(task, actual).status, 'uncertain')
  assert.equal(gradeFiles(task, { ...actual, output: 'here' }).status, 'fail')
  assert.equal(gradeFiles({ ...task, fileTask: { ...files, reply: 'required' } }, actual).status, 'fail')
  for (const deliverables of [['empty.txt', '../unsafe'], ['empty.txt', 'EMPTY.txt'], ['photo.png']])
    assert.throws(() => validateFileTask({ ...files, deliverables }))
  assert.throws(() => validateFileTask({ inputs, outputs: {}, outputMode: 'fixed', reply: 'forbidden' }))
  assert.throws(() => validateFileTask({ ...files, evaluators: { 'photo.png': { kind: 'bytes' } } }))
})

test('a named file without a reference can be checked by path alongside the required reply', async () => {
  const task: Check = {
    ...check,
    fileTask: { inputs, outputs: {}, deliverables: ['report.json'], reply: 'required' },
    scoring: { criteria: [
      { id: 'sum', kind: 'json', path: 'report.json', expected: '{"value":8}', requirement: 'total' },
      { id: 'summary', kind: 'text', expected: '8', requirement: 'summary' },
    ] },
  }
  const artifacts = { 'report.json': '{ "value": 8 }' }
  const row: Comparison = {
    kind: 'development', source: 'user', check: task,
    original: answer('', artifacts), candidate: answer('8', artifacts),
  }
  assert.equal((await prepareGrading(row, context)).status, 'validated')
  const results = await evaluateAnswers(row, ['original', 'candidate'], context)
  assert.deepEqual(results.map(r => r.status), ['fail', 'pass'])
  assert.equal(results[0].findings?.find(f => f.id === 'sum')?.status, 'pass')
  const partial: Comparison = {
    ...row, grading: undefined, check: { ...task, scoring: { criteria: task.scoring!.criteria.slice(1) } },
  }
  await prepareGrading(partial, context)
  assert.equal((await evaluateAnswers(partial, ['candidate'], context))[0].status, 'uncertain')
  const optional: Comparison = {
    ...row, grading: undefined, check: { ...task, fileTask: { ...task.fileTask!, reply: 'optional' } },
  }
  await prepareGrading(optional, context)
  const [withoutText] = await evaluateAnswers(optional, ['original'], context)
  assert.equal(withoutText.status, 'pass')
  assert.equal(withoutText.findings?.find(f => f.id === 'summary')?.outcome, 'not_applicable')
})

test('the initial designer can produce an executable file task and must preserve fixed inputs', async () => {
  const fileTask = { inputs, deliverables: ['total.txt'], outputs: { 'total.txt': '8' } }
  const development = { label: check.label, purpose: check.purpose, prompt: check.prompt, fileTask }
  const result = await designChecks(request, async ({ tool }) => {
    assert.match(JSON.stringify(tool.parameters), /deliverables/)
    return { criteria: ['total'], development, validation: { ...check, prompt: 'New' } }
  })
  assert.deepEqual(result.development.fileTask, fileTask)
  assert.doesNotMatch(JSON.stringify(publicFiles(result.development)), /private reference|"8"/)
  assert.throws(() => readCheck(development, 'fixed request'), /追加附件/)
  assert.throws(() => readCheck({ ...development, fileTask: { ...fileTask, outputs: {} } }), /判项/)
})

test('new inputs can use a different form of delivery and cannot be rewritten during derivation', async () => {
  const fixed = { prompt: 'Export a total.', inputs, deliverables: ['value.txt'], reply: 'forbidden' as const }
  const progress: unknown[] = []
  const created = await createTask({
    ...request, previous: ['ordinary text question'], purpose: 'export', onInput: value => progress.push(value),
  }, async ({ tool, context }) => {
    if (tool.name === 'submit_input') {
      assert.doesNotMatch(JSON.stringify(context), /Explain the total/)
      return fixed
    }
    assert.equal(tool.name, 'submit_file_outputs')
    assert.deepEqual((context as { outputs: string[] }).outputs, ['value.txt'])
    return { outputs: { 'value.txt': '8' } }
  })
  assert.deepEqual(progress, [fixed])
  assert.equal(created.fileTask?.outputs['value.txt'], '8')
  const next = await createFileProbe({ ...request, previous: [created], purpose: 'written result' },
    async ({ tool, context }) => {
      assert.doesNotMatch(JSON.stringify(context), /"value.txt":"8"/)
      return tool.name === 'submit_file_inputs'
        ? { prompt: 'Explain', inputs, deliverables: [], reply: 'required' }
        : { outputs: {}, expected: 'sum is eight' }
    })
  assert.deepEqual(next.fileTask, { inputs, outputs: {}, deliverables: [], reply: 'required' })
  const review = await reviewFileProbe({ ...request, previous: [created], check: next }, async ({ context }) => {
    assert.match(JSON.stringify(context), /sum is eight/)
    return { issues: [] }
  })
  assert.equal(review.status, 'accept')
})

test('a delegated reply has the same target and obligation as the initial design, including when optional', async () => {
  const prompt = 'Export value.txt. A reply, if present, must be “8”.'
  const outputs = { 'value.txt': '8' }
  const basis = { expected: '8', match: 'exact', outputs }
  for (const reply of ['required', 'optional'] as const) {
    const fixed = { prompt, inputs, deliverables: Object.keys(outputs), reply }
    const delegated = await createTask({ ...request, purpose: 'export', previous: [], resumeInput: fixed },
      async ({ tool, context }) => {
        assert.equal(tool.name, 'submit_file_outputs')
        assert.partialDeepStrictEqual(context, { prompt, inputs, reply })
        return basis
      })
    const designed = readCheck({
      ...check, prompt, expected: '8', match: 'exact', fileTask: { inputs, outputs, deliverables: fixed.deliverables, reply },
    })
    assert.deepEqual(delegated.scoring, designed.scoring)
    assert.equal(delegated.scoring?.criteria[0].kind, 'text')
    const row: Comparison = {
      kind: 'development', source: 'agent', check: delegated,
      original: answer('', outputs), candidate: answer('9', outputs),
    }
    assert.equal((await prepareGrading(row, context)).status, 'validated')
    const [empty, wrong] = await evaluateAnswers(row, ['original', 'candidate'], context)
    assert.equal(empty.status, reply === 'optional' ? 'pass' : 'fail')
    assert.equal(wrong.status, 'fail')
  }
  for (const reply of [undefined, 'forbidden'] as const) {
    const fixed = { prompt, inputs, deliverables: Object.keys(outputs), reply }
    await assert.rejects(createTask({ ...request, purpose: 'export', previous: [], resumeInput: fixed },
      async () => basis), /reply|禁止提交正文/)
  }
})

test('the designer rejects conflicting raw promises but the reviewer cites the actual criterion', async () => {
  const bare = { prompt: 'Export the result.', label: 'export', purpose: 'value' }
  const fileTask = { inputs, deliverables: ['value.json'] }
  const scoring = { criteria: [{ kind: 'json', id: 'value', requirement: 'total', path: 'value.json', expected: '{"value":8}' }] }
  const raw = { ...bare, fileTask, scoring }
  assert.throws(() => readCheck({ ...raw, expected: '8' }), /expected.*scoring/)
  assert.throws(() => readCheck({ ...raw, match: 'exact' }), /expected/)
  assert.throws(() => readCheck({ ...raw, fileTask: { ...fileTask, presenceOnly: fileTask.deliverables } }), /presenceOnly/)
  const designed = readCheck(raw)
  assert.equal(designed.scoring?.criteria[0].expected, '{"value":8}')
  const review = await reviewFileProbe({ ...request, previous: [], check: designed }, async ({ context }) => {
    assert.partialDeepStrictEqual(context, {
      proposedScoring: { criteria: [{ id: 'value', expectedSource: 'expected/1' }] },
      sources: { 'expected/1': '[1] {"value":8}' },
    })
    assert.ok(!Object.hasOwn((context as { sources: object }).sources, 'expected'))
    return { issues: [{
      dimension: 'answer', basis: { source: 'prompt', lines: [1] },
      excerpt: { source: 'expected/1', lines: [1] }, conflict: 'Recompute the value.',
    }] }
  })
  assert.equal(review.issues?.[0].excerpt, '{"value":8}')
  await assert.rejects(reviewFileProbe({ ...request, previous: [], check: designed }, async () => ({
    issues: [], scoring: { criteria: [{ id: 'body', kind: 'model', requirement: 'total', expected: '8' }] },
  })), /reply/)
})
