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
  assert.throws(() => validateFileTask({ inputs, outputs: {}, reply: 'forbidden' }))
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
  const development = { ...check, fileTask }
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
    return { evidence: 'accept', information: 'accept', independence: 'accept', answer: 'accept', format: 'accept' }
  })
  assert.equal(review.status, 'accept')
})
