import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import type { Check, Comparison, FileTask, Run } from '../contract.ts'
import { resultSummary } from '../src/decision.ts'
import { designTool } from '../src/designer.ts'
import { assessCoverage, planEvidence } from '../src/evidence.ts'
import { relabeled } from '../src/evidence-overlap.ts'
import { createFileProbe } from '../src/file-probes.ts'
import { SubmissionIssue } from '../src/planner.ts'
import { Records } from '../src/records.ts'
import { requestRevision } from '../src/review-round.ts'
import { reviewTask } from '../src/task-review.ts'
import { trials } from '../src/trials.ts'
import type { Engines } from '../src/workflow.ts'

const request = {
  model: { model: 'offline', baseUrl: 'https://fixture.invalid', apiKey: 'fixture' },
  signal: new AbortController().signal,
}
const forbidden = async () => assert.fail('unexpected model call')
const goal = 'Keep the code. Paid parcels ship. Refunds take priority.'
const reference = 'Missing information goes to review.'
const requirements = [
  { source: 'goal', requirement: 'Keep the code.', publicChecks: [1] },
  { source: 'goal', requirement: 'Paid parcels ship.', publicChecks: [1] },
  { source: 'goal', requirement: 'Refunds take priority.', publicChecks: [] },
  { source: 'reference', requirement: reference, publicChecks: [] },
]
const targets = [
  { purpose: 'refund pending on a paid parcel', requirements: [3] },
  { purpose: 'required field absent', requirements: [4] },
]
const accepted = {
  evidence: 'accept',
  information: 'accept',
  answer: 'accept',
  format: 'accept',
  independence: 'accept',
}

function fixture(t: TestContext, overrides: Partial<Engines> = {}) {
  const records = new Records(':memory:')
  t.after(() => records.close())
  const run: Run = {
    id: 'run',
    projectId: 'project',
    mode: 'offline',
    stage: 'validating',
    policy: 'independent',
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
    answer: forbidden,
    verify: forbidden,
    ...overrides,
  }
  const reports: string[] = []
  const open = (state = run) =>
    trials(state, undefined, records, engines, request, (text) => reports.push(text))
  return { run, open, reports }
}

function measured(c: Comparison): Comparison {
  return {
    ...c,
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

test('changing only carried-through CSV values cannot support an independent gain, even in old snapshots', async (t) => {
  const { run, open } = fixture(t)
  run.fileTask = csvTask('001')
  run.validation = { prompt: run.trial!, expected: '', fileTask: csvTask('002') }
  const tasks = open()
  const first = await tasks.trial()
  const [next] = await tasks.validation([first.check])
  assert.equal(next.review?.status, 'overlap')
  assert.deepEqual(next.check.fileTask, run.validation.fileTask)
  const cases = [measured(first), measured(next)]
  assert.equal(resultSummary(cases, 'independent').decision, 'review')
  assert.equal(resultSummary(cases, 'specified').decision, 'recommend')
  cases[1].review = { status: 'accept', reason: 'legacy file format check' }
  const old = resultSummary(cases)
  assert.equal(old.decision, 'review')
  assert.match(old.limitations.join(''), /未用新任务/)
  assert.doesNotMatch(JSON.stringify(old), /001|002/)
  assert.ok(relabeled(question('task', csvTask('alpha')), question('task', csvTask('omega'))))
  assert.ok(
    !relabeled(question('task', csvTask('alpha')), question('task', csvTask('omega', 'refund', 'hold'))),
  )
})

test('specified files need no extra call. Semantic review sees no prior key and reports only approved labels', async (t) => {
  const { run, open } = fixture(t, {
    planEvidence: (input) =>
      planEvidence(input, async ({ context }) => {
        assert.doesNotMatch(JSON.stringify(context), /PRIVATE/)
        assert.equal(input.generate, false)
        return { requirements, targets: [] }
      }),
    reviewTask: (input) =>
      reviewTask(input, async ({ context, tool }) => {
        assert.equal(tool.name, 'submit_file_review')
        assert.doesNotMatch(JSON.stringify(context), /001,ship/)
        assert.match(JSON.stringify(context), /PRIVATE/)
        return { ...accepted, covers: [1, 3], note: 'PRIVATE' }
      }),
  })
  run.fileTask = csvTask('001')
  run.validation = { prompt: run.trial!, expected: '', fileTask: csvTask('PRIVATE', 'refund', 'hold') }
  run.policy = 'specified'
  const specified = open()
  const first = await specified.trial()
  const explicit = await specified.validation([first.check])
  assert.ok(!explicit[0].review?.covers)
  delete run.reservedChecks
  run.policy = 'independent'
  const [next] = await open().validation([first.check])
  assert.equal(next.review?.status, 'accept')
  assert.deepEqual(next.review?.covers, [requirements[0].requirement, requirements[2].requirement])
  assert.doesNotMatch(JSON.stringify(next.review), /PRIVATE/)
})

test('a disputed user file still runs and cannot be masked by another independent gain', async (t) => {
  const { run, open } = fixture(t, {
    reviewTask: (input) =>
      reviewTask(input, async () => ({
        ...accepted,
        answer: input.check.fileTask!.inputs['items.csv'].includes('disputed') ? 'revise' : 'accept',
      })),
  })
  run.fileTask = csvTask('001')
  run.validation = { prompt: run.trial!, expected: '', fileTask: csvTask('disputed', 'refund', 'hold') }
  run.additionalValidations = [
    { prompt: run.trial!, expected: '', fileTask: csvTask('003', 'missing', 'review') },
  ]
  const tasks = open()
  const first = await tasks.trial()
  const checks = await tasks.validation([first.check])
  assert.deepEqual(
    checks.map((c) => c.review?.status),
    ['clarify', 'accept'],
  )
  const summary = resultSummary([first, ...checks].map(measured))
  assert.equal(summary.passed, 3)
  assert.equal(summary.decision, 'review')
  assert.doesNotMatch(JSON.stringify(summary), /disputed/)
})

test('planning grounds coverage in public requirements and resumes at the next unreviewed scenario', async (t) => {
  let plans = 0
  const generated: string[] = []
  const { run, open, reports } = fixture(t, {
    planEvidence: (input) =>
      planEvidence(input, async ({ context }) => {
        plans++
        assert.doesNotMatch(JSON.stringify(context), /HIDDEN|fixture|actor/)
        return { requirements, targets }
      }),
    createTask: async (input) => {
      generated.push(input.purpose)
      if (generated.length === 2) throw new Error('transport interrupted')
      return question('HIDDEN-' + generated.length)
    },
    reviewTask: (input) =>
      reviewTask(input, async () => {
        const covers = input.check.prompt === 'HIDDEN-1' ? [1, 3] : [4]
        return { ...accepted, prompt: 'accept', covers }
      }),
  })
  const tasks = open()
  const first = await tasks.trial()
  await assert.rejects(tasks.validation([first.check]), /transport interrupted/)
  assert.equal(run.reservedChecks?.length, 1)
  const resumed = structuredClone(run)
  const validations = await open(resumed).validation([first.check])
  assert.equal(plans, 1)
  assert.deepEqual(generated, [targets[0].purpose, targets[1].purpose, targets[1].purpose])
  assert.deepEqual(
    validations.map((c) => c.check.prompt),
    ['HIDDEN-1', 'HIDDEN-3'],
  )
  resumed.comparisons = [first, ...validations].map(measured)
  const coverage = assessCoverage(resumed)!
  assert.deepEqual(
    coverage.map((c) => [c.checks, c.independent, c.status]),
    [
      [[1, 2], [2], 'passed'],
      [[1], [], 'passed'],
      [[2], [2], 'passed'],
      [[3], [3], 'passed'],
    ],
  )
  assert.equal(resultSummary(resumed.comparisons, 'independent', coverage).decision, 'recommend')
  assert.doesNotMatch(JSON.stringify([reports, coverage, resumed.evaluationPlan]), /HIDDEN|hidden result/)
  resumed.selectedAttempt = 1
  resumed.comparisons[2].candidateVerdict = { status: 'fail', reason: 'private' }
  assert.equal(assessCoverage(resumed)!.at(-1)?.status, 'failed')
  assert.ok(requestRevision(resumed))
  assert.equal(resumed.evaluationPlan, undefined)
  assert.doesNotMatch(resumed.rounds![0].feedback, /HIDDEN|hidden result|private/)
  const restored = JSON.parse(JSON.stringify(resumed)) as Run
  const extra = question('extra public trial')
  const locked = await open(restored).validation([extra, first.check], 1)
  assert.equal(plans, 1)
  assert.deepEqual(locked, restored.rounds![0].comparisons.slice(1))
  assert.deepEqual(restored.evaluationPlan!.requirements[0].publicChecks, [2])
  assert.deepEqual(restored.rounds![0].evaluationPlan!.requirements[0].publicChecks, [1])
})

test('a proposed scenario is not proof of coverage. A missing requirement remains actionable after other gains', async (t) => {
  const { run, open } = fixture(t, {
    planEvidence: (input) => planEvidence(input, async () => ({ requirements, targets })),
    createTask: async ({ purpose }) => {
      if (purpose === targets[1].purpose) throw new SubmissionIssue('HIDDEN bad input')
      return question('HIDDEN-valid')
    },
    reviewTask: async () => ({ status: 'accept', reason: 'checked', covers: [requirements[2].requirement] }),
  })
  const tasks = open()
  const first = await tasks.trial()
  const checks = await tasks.validation([first.check])
  assert.equal(checks.length, 1)
  run.comparisons = [first, ...checks].map(measured)
  const coverage = assessCoverage(run)!
  assert.equal(coverage.at(-1)?.status, 'missing')
  const summary = resultSummary(run.comparisons, 'independent', coverage)
  assert.equal(summary.decision, 'review')
  assert.match(summary.limitations.join(''), /缺测/)
  assert.doesNotMatch(JSON.stringify(summary), /Missing information|HIDDEN/)
})

test('plans may have no meaningful additional cases and cannot cite invented rules or invalid check numbers', async () => {
  const input = { ...request, goal, reference, generate: true, publicChecks: [question('public')] }
  assert.deepEqual((await planEvidence(input, async () => ({ requirements, targets: [] }))).targets, [])
  for (const proposal of [
    { requirements: [{ ...requirements[0], requirement: 'made-up rule' }], targets: [] },
    { requirements: [{ ...requirements[0], publicChecks: [2] }], targets: [] },
    { requirements, targets: [{ ...targets[0], requirements: [0] }] },
  ])
    await assert.rejects(
      planEvidence(input, async () => proposal),
      SubmissionIssue,
    )
})

test('file automation preserves declared evaluators and never sends binary contents into planning or reviews', async (t) => {
  const fileTask = csvTask('001')
  fileTask.evaluators = { 'dispatch.csv': { kind: 'csv', key: 'token', absoluteTolerance: 0.1 } }
  const args = { ...request, goal, purpose: 'refund', previous: [question('public', fileTask)] }
  const changed = csvTask('002', 'refund', 'hold')
  const generated = await createFileProbe(args, async ({ tool, context }) => {
    if (tool.name === 'submit_file_inputs') {
      assert.doesNotMatch(JSON.stringify(context), /001,ship|absoluteTolerance/)
      return { inputs: changed.inputs }
    }
    assert.deepEqual((context as FileTask).evaluators, fileTask.evaluators)
    return { outputs: changed.outputs }
  })
  assert.deepEqual(generated.fileTask?.evaluators, fileTask.evaluators)
  const binary: FileTask = {
    inputs: { 'a.bin': 'AA==' },
    outputs: { 'b.txt': 'sample' },
    encodings: { 'a.bin': 'base64' },
  }
  await assert.rejects(
    createFileProbe({ ...args, previous: [question('public', binary)] }, forbidden),
    SubmissionIssue,
  )
  const { run, open } = fixture(t, { planEvidence: forbidden })
  run.fileTask = binary
  run.validation = { prompt: 'check', expected: '', fileTask: binary }
  const tasks = open()
  const first = await tasks.trial()
  const [next] = await tasks.validation([first.check])
  assert.equal(next.review?.status, 'overlap')
  assert.match(next.review!.reason, /二进制/)
})
