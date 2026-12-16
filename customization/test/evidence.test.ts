import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import type { Check, Comparison, FileTask, Run } from '../contract.ts'
import { resultSummary } from '../src/decision.ts'
import { designTool } from '../src/designer.ts'
import { assessCoverage, planEvidence } from '../src/evidence.ts'
import { independentCases } from '../src/evidence-overlap.ts'
import { caseTool } from '../src/acceptance-cases.ts'
import { addConditions, workspace } from '../src/acceptance-evidence.ts'
import { createFileProbe } from '../src/file-probes.ts'
import { SubmissionIssue } from '../src/planner.ts'
import { Records } from '../src/records.ts'
import { requestRevision } from '../src/review-round.ts'
import { createTask, reviewTask } from '../src/task-review.ts'
import { CheckIssue, trials, type IndependentDraft } from '../src/trials.ts'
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

test('a previous run in the same project excludes development inputs and marks old measurements as history', async (t) => {
  const { run, open, records } = fixture(t, {
    reviewTask: async () => ({ status: 'accept', reason: 'checked', covers: [goal], novelCoverage: [] }),
  })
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
  run.validation = { prompt: 'public probe', expected: 'new answer' }
  await assert.rejects(open().validation(prior), /重复/)
  run.validation = { prompt: 'already measured', expected: 'new answer' }
  const rows = await open().validation(prior)
  assert.equal(rows[0].source, 'history')
  assert.equal(independentCases(rows).size, 0)
})

test('the reviewer can flag a renamed record without changing a user-supplied check', async (t) => {
  let reviewed = 0
  const { run, open } = fixture(t, {
    reviewTask: (input) =>
      reviewTask(input, async ({ context }) => {
        reviewed++
        assert.doesNotMatch(JSON.stringify(context), /001,ship/)
        return { ...accepted, independence: 'revise' }
      }),
  })
  run.fileTask = csvTask('001')
  run.validation = { prompt: run.trial!, expected: '', fileTask: csvTask('002') }
  const tasks = open()
  const first = await tasks.trial()
  const [next] = await tasks.validation([first.check])
  assert.equal(reviewed, 1)
  assert.equal(next.review?.status, 'overlap')
  assert.deepEqual(next.check.fileTask, run.validation.fileTask)
  const cases = [measured(first), measured(next)]
  assert.equal(resultSummary(cases, 'independent').decision, 'review')
  assert.equal(resultSummary(cases, 'specified').decision, 'recommend')
})

test('a new boundary can have the same output and still receive independent coverage after review', async (t) => {
  const maximum = (rows: string) => ({ inputs: { 'items.csv': 'x\n' + rows }, outputs: { 'out.txt': '2' } })
  const { run, open } = fixture(t, {
    reviewTask: (input) =>
      reviewTask(input, async ({ context }) => {
        assert.equal((context as { inputs: Record<string, string> }).inputs['items.csv'], 'x\n2\n2')
        return { ...accepted, covers: [1], novelCoverage: [1] }
      }),
  })
  run.goal = '取最大值，并列时只输出一次。'
  run.trial = '找最大值'
  run.fileTask = maximum('1\n2')
  const first = await open().trial()
  const next = await open().checkIndependent({
    purpose: '并列最大值',
    prior: [first.check],
    draft: {},
    requirements: [run.goal],
    check: question(run.trial, maximum('2\n2')),
  })
  assert.deepEqual(next.review?.novelCoverage, [run.goal])
  assert.equal(independentCases([first, next]).has(next), true)
  assert.equal(independentCases([next, first, { ...first, check: next.check }]).size, 0)
  assert.equal(resultSummary([measured(first), measured(next)]).decision, 'recommend')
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
        assert.ok((tool.parameters.required as string[]).includes('novelCoverage'))
        return { ...accepted, covers: [1, 3], novelCoverage: [3], note: 'PRIVATE' }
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
  assert.deepEqual(next.review?.novelCoverage, [requirements[2].requirement])
  run.comparisons = [first, next].map(measured)
  const coverage = assessCoverage(run)!
  assert.deepEqual(coverage[0].independent, [2])
  assert.deepEqual(coverage[2].independent, [2])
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

test('free-form private review text stays out of progress reports and clarification requests', async (t) => {
  const { run, open, reports } = fixture(t, {
    reviewTask: async ({ check }) => ({
      status: check.prompt === 'PRIVATE repeat' ? 'overlap' : 'clarify',
      reason: 'PRIVATE reason',
      question: 'PRIVATE question',
    }),
  })
  const prior = [question(run.trial!)]
  run.validation = { prompt: 'PRIVATE repeat', expected: 'PRIVATE expected' }
  assert.equal((await open().validation(prior))[0].review?.status, 'overlap')
  delete run.reservedChecks
  run.validation = { prompt: 'PRIVATE dispute', expected: 'PRIVATE expected' }
  await assert.rejects(open().validation(prior), (e) => {
    assert.ok(e instanceof Error)
    assert.match(e.message, /优先级/)
    assert.doesNotMatch(e.message, /PRIVATE/)
    return true
  })
  assert.doesNotMatch(reports.join(''), /PRIVATE/)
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
        const first = input.check.prompt === 'HIDDEN-1'
        return {
          ...accepted,
          prompt: 'accept',
          covers: first ? [1, 2, 3] : [4],
          novelCoverage: first ? [3] : [4],
        }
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
      [[1, 2], [2], 'passed'],
      [[2], [2], 'passed'],
      [[3], [3], 'passed'],
    ],
  )
  assert.equal(resultSummary(resumed.comparisons, 'independent', coverage).decision, 'recommend')
  assert.doesNotMatch(JSON.stringify([reports, coverage, resumed.evaluationPlan]), /HIDDEN|hidden result/)
  resumed.selectedAttempt = 1
  resumed.comparisons[2].candidateVerdict = { status: 'fail', reason: 'private' }
  assert.equal(assessCoverage(resumed)!.at(-1)?.status, 'unverified')
  resumed.comparisons[1].candidateVerdict = { status: 'fail', reason: 'private combined task' }
  const unresolved = assessCoverage(resumed)!
  assert.deepEqual(unresolved.map((c) => c.status), ['unverified', 'unverified', 'unverified', 'unverified'])
  assert.deepEqual(unresolved[0].checks, [1, 2])
  assert.equal(resultSummary(resumed.comparisons, 'independent', unresolved).decision, 'review')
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

for (const files of [false, true]) {
  test(`independent ${files ? 'file' : 'text'} checks resume from the last private checkpoint`, async (t) => {
    const [author, solver, reviewer] = files
      ? ['submit_file_inputs', 'submit_file_outputs', 'submit_file_review']
      : ['submit_input', 'submit_task', 'submit_task_review']
    const calls: string[] = []
    const anchors = [reference, requirements[2].requirement]
    const next = csvTask('NEW-INPUT', 'refund', 'NEW-ANSWER')
    const prompt = files ? 'public paid' : 'NEW-INPUT refund pending'
    let saved = '{}'
    const restore = (): IndependentDraft => JSON.parse(saved)
    const { run, open, reports } = fixture(t, {
      createTask: (input) =>
        createTask(input, async ({ tool, context }) => {
          calls.push(tool.name)
          assert.doesNotMatch(JSON.stringify(context), /hidden result|001,ship|DEVELOPMENT|NEW-ANSWER/)
          if (tool.name === author) return files ? { inputs: next.inputs } : { prompt }
          assert.equal(tool.name, solver)
          assert.equal(restore().stage, 'answer')
          assert.match(JSON.stringify(context), /NEW-INPUT/)
          if (calls.length === 2) throw new Error('solver interrupted')
          return files
            ? { outputs: next.outputs }
            : { check: { label: 'refund', purpose: 'priority', expected: 'NEW-ANSWER', match: 'exact' } }
        }),
      reviewTask: (input) =>
        reviewTask(input, async ({ tool, context }) => {
          calls.push(tool.name)
          assert.equal(tool.name, reviewer)
          assert.deepEqual(restore().check, input.check)
          assert.deepEqual((context as { requirements: string[] }).requirements, anchors)
          assert.doesNotMatch(JSON.stringify(context), /hidden result|001,ship|DEVELOPMENT/)
          assert.match(JSON.stringify(context), /NEW-ANSWER/)
          if (calls.length === 4) return {} // A malformed review is not a rejection.
          return { ...accepted, prompt: 'accept', covers: [2], novelCoverage: [] }
        }),
    })
    if (files) run.fileTask = csvTask('001')
    run.evidence = [{ id: '1', at: 1, kind: 'analysis', title: 'prior work', excerpt: 'DEVELOPMENT' }]
    const prior = [question(run.trial!, run.fileTask)]
    const resume = () => {
      const draft = restore()
      const tasks = open(run, () => {
        saved = JSON.stringify(draft)
      })
      return tasks.checkIndependent({ purpose: targets[0].purpose, prior, draft, requirements: anchors })
    }
    await assert.rejects(resume(), /solver interrupted/)
    const pending = restore()
    assert.equal(pending.stage, 'answer')
    assert.deepEqual(pending.input, { prompt, ...(files && { inputs: next.inputs }) })
    assert.equal(pending.check, undefined)
    await assert.rejects(resume(), SubmissionIssue)
    const { stage, check } = restore()
    assert.equal(stage, 'review')
    assert.ok(check)
    const result = await resume()
    assert.deepEqual(result.check, check)
    assert.equal(result.kind, 'validation')
    assert.equal(result.review?.status, 'accept')
    assert.deepEqual(result.review?.covers, [anchors[1]])
    assert.deepEqual(result.review?.novelCoverage, [])
    assert.ok(independentCases([result]).has(result))
    assert.deepEqual(calls, [author, solver, solver, reviewer, reviewer])
    assert.doesNotMatch(JSON.stringify(reports), /NEW-INPUT|NEW-ANSWER|DEVELOPMENT|hidden result|001,ship/)
  })
}

test('a submitted exact case needs a fresh review of both independence and actual coverage', async (t) => {
  const seen: string[] = []
  const { open, run, reports } = fixture(t, {
    planEvidence: forbidden,
    acceptanceSession: forbidden,
    reviewTask: async ({ check, requirements, userProvided }) => {
      assert.equal(userProvided, false)
      assert.deepEqual(requirements, [reference])
      seen.push(check.prompt)
      if (seen.length === 1) return { status: 'overlap', reason: 'private overlap' }
      return { status: 'accept', reason: 'checked', covers: seen.length === 2 ? [] : [reference] }
    },
  })
  const prior = [question(run.trial!)]
  const tasks = open()
  assert.deepEqual(await tasks.validation(prior), []) // the acceptance agent owns new cases
  const draft: IndependentDraft = {}
  const submit = (prompt: string) =>
    tasks.checkIndependent({
      purpose: 'private condition',
      prior,
      draft,
      requirements: [reference],
      check: question(prompt),
    })
  await assert.rejects(submit(run.trial!), /重复/)
  await assert.rejects(submit('private overlap'), CheckIssue)
  await assert.rejects(submit('private unrelated'), CheckIssue)
  assert.equal(draft.stage, 'review')
  assert.equal(draft.check, undefined)
  assert.deepEqual(
    draft.rejected?.map((c) => c.check?.prompt),
    [run.trial!, 'private overlap', 'private unrelated'],
  )
  const row = await submit('private missing field')
  assert.deepEqual(seen, ['private overlap', 'private unrelated', 'private missing field'])
  assert.equal(row.kind, 'validation')
  assert.equal(row.source, 'agent')
  assert.deepEqual(row.review?.covers, [reference])
  assert.equal(row.original, undefined)
  assert.equal(row.candidate, undefined)
  assert.doesNotMatch(reports.join(''), /private|hidden result/)
})

test('a submitted file case must preserve declared paths, encoding and scoring rules', async (t) => {
  let reviewed = 0
  const { open, run } = fixture(t, {
    reviewTask: async ({ userProvided }) => {
      reviewed++
      assert.equal(userProvided, false)
      return { status: 'accept', reason: 'checked', covers: [reference] }
    },
  })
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
  await assert.rejects(submit(changed), /判定方式/)
  changed.evaluators = files.evaluators
  await assert.rejects(submit({ ...changed, inputs: { 'other.csv': 'x' } }), /清单/)
  await assert.rejects(submit({ ...changed, outputs: { 'other.csv': 'x' } }), /判定方式|格式/)
  await assert.rejects(submit({ ...changed, encodings: { 'items.csv': 'base64' } }), /文件任务/)
  await assert.rejects(submit({ ...changed, inputs: files.inputs }), /重复/)
  assert.equal(reviewed, 0)
  const prompt = '  other task\n'
  assert.equal((await submit(changed, prompt)).check.prompt, prompt)
  assert.equal((await submit(changed)).review?.status, 'accept')
  assert.equal(reviewed, 2)
})

test('an impossible scenario returns to authoring, an incorrect answer only repeats derivation and review', async (t) => {
  const calls: string[] = []
  const { open, run } = fixture(t, {
    createTask: (input) =>
      createTask(input, async ({ tool, context }) => {
        calls.push(tool.name)
        const { feedback } = context as { feedback?: string }
        if (tool.name === 'submit_input') {
          if (calls.length === 1) return { prompt: 'private ambiguous' }
          assert.match(feedback!, /换一个/)
          assert.doesNotMatch(JSON.stringify(context), /private|hidden result/)
          return { prompt: 'private pending' }
        }
        if (calls.length === 2) return { invalid: true }
        if (calls.length === 6) {
          assert.match(feedback!, /重新推导/)
          assert.doesNotMatch(JSON.stringify(context), /wrong answer|reviewer note/)
        }
        return {
          check: { ...question('ignored'), expected: calls.length === 4 ? 'wrong answer' : 'corrected' },
        }
      }),
    reviewTask: (input) =>
      reviewTask(input, async ({ tool }) => {
        calls.push(tool.name)
        return {
          ...accepted,
          prompt: 'accept',
          covers: [1],
          novelCoverage: [1],
          answer: calls.length === 5 ? 'revise' : 'accept',
          reason: 'reviewer note',
        }
      }),
  })
  const draft: IndependentDraft = {}
  const retry = () =>
    open().checkIndependent({
      purpose: 'refund pending',
      prior: [question(run.trial!)],
      draft,
      requirements: [reference],
    })
  await assert.rejects(retry(), SubmissionIssue)
  assert.equal(draft.stage, 'answer')
  assert.equal(draft.rejected?.[0].input?.prompt, 'private ambiguous')
  await assert.rejects(retry(), CheckIssue)
  assert.equal(draft.input?.prompt, 'private pending')
  assert.equal(draft.rejected?.[1].check?.expected, 'wrong answer')
  const result = await retry()
  assert.equal(result.check.expected, 'corrected')
  assert.equal(result.check.prompt, 'private pending')
  assert.deepEqual(calls, [
    'submit_input',
    'submit_task',
    'submit_input',
    'submit_task',
    'submit_task_review',
    'submit_task',
    'submit_task_review',
  ])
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
    reviewTask: async () => ({ status: 'accept', reason: 'checked' }),
  })
  const prior = [question(run.trial!)]
  await assert.rejects(open().probe('refund', prior), /从已保存的输入继续推导/)
  const resumed: Run = JSON.parse(JSON.stringify(run))
  assert.deepEqual(resumed.probeDraft?.input, { prompt: 'new probe' })
  const result = await open(resumed).probe('refund', prior)
  assert.equal(result.check.prompt, 'new probe')
  assert.equal(resumed.probeDraft, undefined)
  assert.deepEqual(calls, ['submit_input', 'submit_task', 'submit_task'])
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

test('a planned file task without attachments can verify a known branch using another request', async (t) => {
  const calls: string[] = []
  const { run, open, reports } = fixture(t, {
    planEvidence: (input) =>
      planEvidence(input, async () => ({
        requirements,
        targets: [{ purpose: 'several paid parcels', requirements: [2] }],
      })),
    createTask: (input) =>
      createTask(input, async ({ tool }) => {
        calls.push(tool.name)
        if (tool.name === 'submit_file_inputs') return { prompt: '  PRIVATE paid parcels X and Y\n' }
        return { outputs: { 'out.txt': 'X ship\nY ship' } }
      }),
    reviewTask: (input) =>
      reviewTask(input, async ({ tool }) => {
        calls.push(tool.name)
        return { ...accepted, covers: [2], novelCoverage: [] }
      }),
  })
  run.fileTask = { inputs: {}, outputs: { 'out.txt': 'ship' } }
  const tasks = open()
  const first = await tasks.trial()
  const [row] = await tasks.validation([first.check])
  assert.equal(row.check.prompt, '  PRIVATE paid parcels X and Y\n')
  assert.deepEqual(row.review?.novelCoverage, [])
  assert.equal(run.evaluationPlan?.targets[0].status, 'verified')
  run.comparisons = [first, row].map(measured)
  assert.deepEqual(assessCoverage(run)?.[1].independent, [2])
  assert.deepEqual(calls, ['submit_file_inputs', 'submit_file_outputs', 'submit_file_review'])
  assert.doesNotMatch(JSON.stringify(reports), /PRIVATE|hold/)
})

for (const attached of [false, true]) {
  test(
    'run_case reviews delegated and explicit file prompts ' +
      (attached ? 'with' : 'without') +
      ' attachments',
    async (t) => {
      const inputs: FileTask['inputs'] = attached ? { 'items.csv': 'x\n1' } : {}
      const calls: string[] = []
      const prompts = ['  PRIVATE auto\n', '  PRIVATE explicit\n', '  PRIVATE complete\n']
      const { run, open, reports } = fixture(t, {
        createTask: (input) =>
          createTask(input, async ({ tool, context }) => {
            calls.push(tool.name)
            assert.doesNotMatch(JSON.stringify(context), /OLD-ANSWER|MANUAL/)
            if (tool.name === 'submit_file_inputs') {
              assert.deepEqual(tool.parameters.required, [attached ? 'inputs' : 'prompt'])
              assert.doesNotMatch(JSON.stringify(context), /Missing information|evaluators/)
              return { prompt: prompts[0], ...(attached && { inputs }) }
            }
            assert.equal(tool.name, 'submit_file_outputs')
            assert.ok(prompts.includes((context as { prompt: string }).prompt))
            return { outputs: { 'out.txt': 'NEW-ANSWER' } }
          }),
        reviewTask: (input) =>
          reviewTask(input, async ({ tool, context }) => {
            calls.push(tool.name)
            assert.equal(tool.name, 'submit_file_review')
            assert.doesNotMatch(JSON.stringify(context), /OLD-ANSWER/)
            const { prompt } = context as { prompt: string }
            if (prompt === 'PRIVATE reworded')
              return { ...accepted, independence: 'revise', covers: [1], novelCoverage: [] }
            assert.ok(prompts.includes(prompt))
            return { ...accepted, covers: [1], novelCoverage: [1] }
          }),
      })
      run.goal = '生成收据'
      run.trial = '第一份收据'
      run.selectedAttempt = 1
      run.fileTask = {
        inputs,
        outputs: { 'out.txt': 'OLD-ANSWER' },
        evaluators: { 'out.txt': { kind: 'text' } },
      }
      const tasks = open()
      run.comparisons = [await tasks.trial()]
      const space = workspace(run, false)
      addConditions(run, space, [
        { requirement: run.goal, description: 'scope', kind: 'behavior', method: 'inspect' },
      ])
      space.resources = {
        projectId: run.projectId!,
        runId: run.id,
        spaceId: space.id,
        sources: [],
        evidence: [],
        findings: [],
        jobs: [],
        methods: [],
        applications: [],
        files: [{ id: 'out', name: 'out.txt', content: 'MANUAL' }],
      }
      const tool = caseTool(
        run,
        space,
        {
          checkIndependent: tasks.checkIndependent,
          async execute(row) {
            calls.push('execute')
            row.candidateVerdict = { status: 'pass', reason: 'fixture' }
          },
        },
        t.signal,
        (s) => reports.push(s),
        'fixture',
      )
      const conditionIds = ['C1']
      const proposals = [{}, { prompt: prompts[1] }, { prompt: prompts[2], outputFiles: ['out'] }]
      for (const [i, proposal] of proposals.entries()) {
        const result = (await tool.execute({ purpose: 'case ' + i, conditionIds, ...proposal })) as {
          check: Check
        }
        assert.equal(result.check.prompt, prompts[i])
        assert.deepEqual(result.check.fileTask?.inputs, inputs)
        assert.deepEqual(result.check.fileTask?.evaluators, run.fileTask.evaluators)
        assert.equal(result.check.fileTask?.outputs['out.txt'], i === 2 ? 'MANUAL' : 'NEW-ANSWER')
      }
      const rejected = (await tool.execute({
        purpose: 'repeat',
        conditionIds,
        prompt: 'PRIVATE reworded',
        outputFiles: ['out'],
      })) as { error: string }
      assert.match(rejected.error, /复用/)
      assert.deepEqual(calls, [
        'submit_file_inputs',
        'submit_file_outputs',
        'submit_file_review',
        'execute',
        'submit_file_outputs',
        'submit_file_review',
        'execute',
        'submit_file_review',
        'execute',
        'submit_file_review',
      ])
      assert.doesNotMatch(JSON.stringify(reports), /PRIVATE|OLD-ANSWER|NEW-ANSWER|MANUAL/)
    },
  )
}
