import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import type { Check, Comparison, FileTask, Run } from '../contract.ts'
import { designTool } from '../src/designer.ts'
import { independentCases } from '../src/evidence-overlap.ts'
import { SubmissionIssue } from '../src/planner.ts'
import { Records } from '../src/records.ts'
import { createTask } from '../src/task-review.ts'
import { trials, type IndependentDraft } from '../src/trials.ts'
import type { Engines } from '../src/workflow.ts'

const request = {
  model: { model: 'offline', baseUrl: 'https://fixture.invalid', apiKey: 'fixture' },
  signal: new AbortController().signal,
}
const forbidden = async () => assert.fail('unexpected model call')
const goal = 'Keep the code. Paid parcels ship. Refunds take priority.'
const reference = 'Missing information goes to review.'

function fixture(t: TestContext, overrides: Partial<Engines> = {}) {
  const records = new Records(':memory:')
  t.after(() => records.close())
  const run: Run = {
    id: 'run',
    projectId: 'project',
    mode: 'offline',
    stage: 'validating',
    policy: 'independent',
    deliveryReview: true,
    planner: 'fixture',
    actor: 'fixture',
    harnessVersion: 'fixture',
    title: goal,
    goal,
    reference,
    trial: 'public paid',
    expected: 'ship',
    exact: true,
    createdAt: 0,
    updatedAt: 0,
    activities: [],
    skills: [{ name: 'demo', markdown: 'fixture', summary: 'fixture' }],
  }
  const engines: Engines = {
    designTool,
    createTask: forbidden,
    reviewTask: forbidden,
    designChecks: forbidden,
    session: forbidden,
    grade: forbidden,
    actors: {},
    ...overrides,
  }
  const reports: string[] = []
  const open = (state = run, checkpoint?: () => void) =>
    trials(state, undefined, records, engines, request, (text) => {
      reports.push(text)
      checkpoint?.()
    })
  return { run, open, reports, records }
}

function measured(c: Comparison): Comparison {
  return {
    ...c,
    original: { output: 'before', skillRead: false, durationMs: 1 },
    candidate: { output: 'fixture', skillRead: true, durationMs: 1 },
    originalVerdict: { status: 'fail', reason: 'fixture' },
    candidateVerdict: { status: 'pass', reason: 'fixture' },
  }
}

function csvTask(code: string, state = 'paid', dispatch = 'ship'): FileTask {
  return {
    inputs: { 'items.csv': 'token,status\n' + code + ',' + state + '\n' },
    outputs: { 'dispatch.csv': 'token,result\n' + code + ',' + dispatch + '\n' },
  }
}

function question(prompt: string, fileTask?: FileTask): Check {
  return { prompt, label: 'fixture', expected: 'hidden result', purpose: 'check', match: 'exact', fileTask }
}

test('independence follows reviewed inputs and provenance even without a new branch', () => {
  const task: Comparison = {
    kind: 'validation',
    source: 'agent',
    check: question('route orders', csvTask('A')),
    review: { status: 'accept', reason: 'checked', covers: [goal], novelCoverage: [] },
  }
  const other: Comparison = { ...task, source: 'user', check: question('route orders', csvTask('B')) }
  const copy = { ...task, check: { ...task.check, fileTask: csvTask('A', 'paid', 'another answer') } }
  assert.deepEqual([...independentCases([task, copy, other])], [task, other])
  const unlinked = { ...other, review: { ...other.review!, covers: [] } }
  assert.ok(independentCases([unlinked]).has(unlinked))
  for (const prior of [
    { ...copy, kind: 'development' },
    { ...copy, kind: 'regression' },
    { ...copy, source: 'history' },
    { ...copy, review: { ...task.review!, status: 'overlap' } },
  ] satisfies Comparison[]) {
    assert.equal(independentCases([task, prior]).size, 0)
    assert.equal(independentCases([prior, task]).size, 0)
  }
})

test('past use marks a direct probe as history without extra model calls', async (t) => {
  const { run, open, records } = fixture(t)
  delete run.projectId
  records.put({
    ...run,
    id: 'earlier',
    projectId: run.id,
    comparisons: [
      { kind: 'development', source: 'agent', check: question('public probe') },
      measured({ kind: 'validation', source: 'agent', check: question('already measured') }),
    ],
  })
  const prior = [question(run.trial!)]
  const overlapped = await open().directProbe({
    prompt: 'public probe',
    expected: 'new answer',
    kind: 'validation',
    source: 'agent',
    prior,
  })
  assert.equal(overlapped.source, 'history')
  assert.equal(independentCases([overlapped]).size, 0)
  const measuredAgain = await open().directProbe({
    prompt: 'already measured',
    expected: 'new answer',
    kind: 'validation',
    source: 'agent',
    prior,
  })
  assert.equal(measuredAgain.source, 'history')
  assert.equal(independentCases([measuredAgain]).size, 0)
})

test('a submitted file case validates contract directly without forced model review calls', async (t) => {
  const { open, run } = fixture(t)
  const files = csvTask('001')
  files.evaluators = { 'dispatch.csv': { kind: 'csv', key: 'token' } }
  run.fileTask = files
  const prior = [question(run.trial!, files)]
  const draft: IndependentDraft = {}
  const submit = (fileTask: FileTask, prompt = run.trial!) =>
    open().checkIndependent({
      purpose: 'missing details',
      prior,
      draft,
      requirements: [reference],
      check: question(prompt, fileTask),
    })
  const changed = csvTask('002', 'missing', 'review')
  await assert.rejects(submit({ ...changed, inputs: { '../other.csv': 'x' } }), /清单|文件|路径/)
  await assert.rejects(submit({ ...changed, outputs: { '../other.csv': 'x' } }), /清单|格式|文件|路径/)
  await assert.rejects(submit({ ...changed, encodings: { 'items.csv': 'base64' } }), /文件任务|格式|编码/)
  await assert.rejects(submit({ ...changed, inputs: files.inputs }), /重复|相同输入/)
  const prompt = '  other task\n'
  assert.equal((await submit(changed, prompt)).check.prompt, prompt)
  assert.equal((await submit(changed)).review?.status, 'accept')
})

test('observation preserves the registered browser requirement even without a prior example', async t => {
  const { run, open } = fixture(t, { acceptanceSession: forbidden })
  const route = { method: 'GET' as const, path: '/items', response: 'ready' }
  run.fileTask = {
    inputs: {}, outputs: {}, service: { browser: { title: 'Items' }, routes: [{ ...route, label: 'Show' }] },
  }
  await assert.rejects(open().checkIndependent({
    purpose: 'manual', observeOnly: true, requirements: [], draft: {}, prior: [],
    input: { prompt: 'inspect', service: { routes: [route] } },
  }), /service.browser/)
})

test('an interrupted public probe reuses its input and clears the draft only after approval', async (t) => {
  const calls: string[] = []
  const { run, open } = fixture(t, {
    createTask: (input) =>
      createTask(input, async ({ tool }) => {
        calls.push(tool.name)
        if (tool.name === 'submit_input') return { prompt: 'new probe' }
        if (calls.length === 2) throw new SubmissionIssue('invalid answer')
        return { check: question('ignored') }
      }),
  })
  const prior = [question(run.trial!)]
  await assert.rejects(open().probe('refund', prior), /invalid answer|推导/)
  const resumed: Run = JSON.parse(JSON.stringify(run))
  assert.deepEqual(resumed.probeDraft?.input, { prompt: 'new probe' })
  const result = await open(resumed).probe('refund', prior)
  assert.equal(result.check.prompt, 'new probe')
  assert.equal(resumed.probeDraft, undefined)
  assert.deepEqual(calls, ['submit_input', 'submit_task', 'submit_task'])
})
