import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import type { Check, Comparison, FileTask, Run } from '../contract.ts'
import { resultSummary } from '../src/decision.ts'
import { designTool } from '../src/designer.ts'
import { assessCoverage, planEvidence } from '../src/evidence.ts'
import { evaluateAnswers } from '../src/evaluation/engine.ts'
import type { ScoringPlan } from '../src/evaluation/types.ts'
import type { EvaluationPlan } from '../src/evaluation-contract.ts'
import { independentCases } from '../src/evidence-overlap.ts'
import { caseTool } from '../src/acceptance-cases.ts'
import { addConditions, workspace } from '../src/acceptance-evidence.ts'
import { conditionTitle } from '../src/acceptance-contract.ts'
import { createFileProbe } from '../src/file-probes.ts'
import { numbered } from '../src/protocol.ts'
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
const requirements: EvaluationPlan['requirements'] = [
  { source: 'goal', requirement: 'Keep the code.', publicChecks: [1] },
  { source: 'goal', requirement: 'Paid parcels ship.', publicChecks: [1] },
  { source: 'goal', requirement: 'Refunds take priority.', publicChecks: [] },
  { source: 'reference', requirement: reference, publicChecks: [] },
]
const targets = [
  { purpose: 'refund pending on a paid parcel', requirements: [3] },
  { purpose: 'required field absent', requirements: [4] },
]
const cite = (source: string, line = 1) => ({ source, lines: [line] })
const csvOrigin = (requirement: number, lines = [2]) => ({
  requirement, method: 'original', records: [{ source: 'inputs/items.csv', lines }],
})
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

test('a disputed draft gets an independent check of its actual text before being discarded', async (t) => {
  const draft: IndependentDraft = {}
  const check = question('unseen shipment')
  const focus = { dimension: 'answer', basis: check.prompt, excerpt: check.expected }
  let visits = 0
  let derivations = 0
  const { open, reports } = fixture(t, {
    reviewTask: (input) =>
      reviewTask(input, async ({ context, tool }) => {
        if (tool.name === 'submit_derivation') {
          derivations++
          assert.doesNotMatch(JSON.stringify(context), /private opinion|hidden result/)
          return { lines: [1], ruleLines: [1], result: 'independent evidence' }
        }
        visits++
        assert.doesNotMatch(JSON.stringify(context), /private opinion/)
        const result = {
          ...accepted,
          prompt: 'accept',
          covers: [1],
          independentCoverage: [1],
          novelCoverage: [],
        }
        if (visits === 1)
          return {
            ...result,
            answer: 'revise',
            counterexample: {
              dimension: 'answer',
              basis: cite('prompt'),
              excerpt: cite('expected'),
              conflict: 'private opinion',
            },
          }
        assert.deepEqual(input.focus, focus)
        assert.partialDeepStrictEqual(context, { derivation: { result: 'independent evidence' } })
        if (visits === 2) throw new SubmissionIssue('interrupted review')
        assert.deepEqual((context as { focus: unknown }).focus, focus)
        return result
      }),
  })
  const resume = () =>
    open().checkIndependent({
      purpose: 'shipment',
      check,
      prior: [],
      draft,
      requirements: [goal],
    })
  await assert.rejects(resume(), /interrupted review/)
  const row = await resume()
  assert.equal(visits, 3)
  assert.equal(derivations, 1)
  assert.equal(row.review?.status, 'accept')
  assert.equal(row.check.expected, check.expected)
  assert.equal(row.check.match, 'rubric')
  assert.equal(draft.rejected, undefined)
  assert.doesNotMatch(reports.join(''), /hidden result|private opinion/)
})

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

test('a mixed case grants independence only to its fresh requirements and retains separate scores', (t) => {
  const { run } = fixture(t)
  const [old, fresh] = requirements.map((row) => row.requirement)
  run.evaluationPlan = {
    contextDigest: 'fixture',
    requirements: requirements.slice(0, 2),
    targets: [],
  }
  const comparison = measured({
    kind: 'validation',
    source: 'agent',
    check: question('new and repeated records'),
    review: {
      status: 'accept',
      reason: 'checked',
      covers: [old, fresh],
      independentCoverage: [fresh],
      novelCoverage: [],
    },
  })
  comparison.candidateVerdict = {
    status: 'fail',
    reason: 'identifier mismatch',
    findings: [
      { requirement: old, status: 'fail', reason: 'identifier mismatch' },
      { requirement: fresh, status: 'pass', reason: 'ship' },
    ],
  }
  run.comparisons = [comparison]
  assert.deepEqual(
    assessCoverage(run)?.map(({ independent, status }) => [independent, status]),
    [
      [[], 'unverified'],
      [[1], 'passed'],
    ],
  )
  comparison.review!.independentCoverage = []
  assert.deepEqual(
    assessCoverage(run)?.map((r) => r.independent),
    [[], []],
  )
  delete comparison.review!.independentCoverage
  assert.deepEqual(
    assessCoverage(run)?.map((r) => r.independent),
    [[1], [1]],
  )
})

test('fallback coverage respects omissions, conflicts and post-ruling replacement obligations', (t) => {
  const { run } = fixture(t)
  const [a, b] = requirements.map((r) => r.requirement)
  run.evaluationPlan = { contextDigest: 'fixture', requirements: requirements.slice(0, 2), targets: [] }
  const row = measured({
    kind: 'validation',
    source: 'agent',
    check: question('both'),
    review: { status: 'accept', reason: 'checked', covers: [a, b] },
  })
  row.candidateVerdict!.findings = [
    { requirement: a, status: 'pass', reason: 'ok' },
    { requirement: b, status: 'uncertain', outcome: 'not_applicable', reason: 'omitted' },
  ]
  row.originalVerdict!.findings = [
    { requirement: a, status: 'fail', reason: 'wrong' },
    { requirement: b, status: 'uncertain', outcome: 'not_applicable', reason: 'omitted' },
  ]
  run.comparisons = [row]
  const report = () => assessCoverage(run)!.map((r) => [r.status, r.independent])
  assert.deepEqual(report(), [
    ['passed', [1]],
    ['unverified', []],
  ])
  row.original = { ...row.candidate! }
  assert.equal(report()[0][0], 'unverified')
  delete row.original
  const withdrawn = structuredClone(row)
  withdrawn.check.prompt = 'void'
  withdrawn.reassessment = {
    outcome: 'invalid',
    reason: 'incorrect key',
    affected: [a],
    priorMeasurements: 2,
  }
  run.comparisons.push(withdrawn)
  assert.equal(report()[0][0], 'unverified')
  run.comparisons.push({ ...row, check: question('replacement') })
  assert.deepEqual(report(), [
    ['passed', [1, 3]],
    ['unverified', []],
  ])
})

test('the reviewer can flag a renamed record without changing a user-supplied check', async (t) => {
  let reviewed = 0
  const { run, open } = fixture(t, {
    reviewTask: (input) =>
      reviewTask(input, async ({ context }) => {
        reviewed++
        assert.doesNotMatch(JSON.stringify(context), /001,ship/)
        return {
          ...accepted,
          independence: 'revise',
          counterexample: {
            dimension: 'independence',
            basis: cite('previous/1/inputs/items.csv', 2),
            excerpt: cite('inputs/items.csv', 2),
            conflict: '只更换了编号。',
          },
        }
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
  assert.equal(resultSummary(cases, 'independent').decision, 'no_selection')
  assert.equal(resultSummary(cases, 'specified').decision, 'adopt')
})

test('a new boundary can have the same output and still receive independent coverage after review', async (t) => {
  const maximum = (rows: string) => ({ inputs: { 'items.csv': 'x\n' + rows }, outputs: { 'out.txt': '2' } })
  const { run, open } = fixture(t, {
    reviewTask: (input) =>
      reviewTask(input, async ({ context }) => {
        assert.partialDeepStrictEqual(context, { sources: { 'inputs/items.csv': numbered('x\n2\n2') } })
        return { ...accepted, covers: [1], independentCoverage: [1], novelCoverage: [1], origins: [csvOrigin(1, [2, 3])] }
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
  assert.equal(resultSummary([measured(first), measured(next)]).decision, 'adopt')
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
        assert.ok(!(tool.parameters.required as string[]).includes('novelCoverage'))
        return {
          ...accepted,
          covers: [1, 3],
          origins: [csvOrigin(1), csvOrigin(3)],
          independentCoverage: [1, 3],
          novelCoverage: [3],
          note: 'PRIVATE',
        }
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

test('a user scorer keeps its wording while findings follow reviewed condition IDs', async (t) => {
  const plan: ScoringPlan = {
    criteria: [
      { id: 'action', requirement: 'User dispatch policy', kind: 'model', expected: 'hold' },
      { id: 'code', requirement: 'User output format', kind: 'text', expected: '009 hold' },
    ],
    tests: [{ name: 'private-self-test', output: 'private-sample', expected: { code: 'fail' } }],
  }
  const { run, open } = fixture(t, {
    acceptanceSession: forbidden,
    reviewTask: (input) =>
      reviewTask(input, async ({ context, tool }) => {
        assert.match(JSON.stringify(tool.parameters), /criterionBindings/)
        assert.doesNotMatch(JSON.stringify(context), /private-self-test|private-sample/)
        return {
          ...accepted,
          prompt: 'accept',
          covers: [1, 2],
          independentCoverage: [2],
          novelCoverage: [],
          criterionBindings: [
            { id: 'code', requirement: 1 },
            { id: 'action', requirement: 2 },
          ],
        }
      }),
  })
  const prior = structuredClone(plan)
  run.validation = { prompt: '009 paid, refund pending', expected: '009 hold', scoring: plan }
  const space = workspace(run, false)
  const [code, , action] = addConditions(run, space, [
    { kind: 'behavior', requirement: 'Keep the code.', description: 'preserve code', method: 'compare' },
    { kind: 'artifact', requirement: 'Keep the code.', description: 'inspect file', method: 'inspect' },
    { kind: 'behavior', requirement: 'Refunds take priority.', description: 'refund first', method: 'judge' },
  ])
  const [row] = await open().validation([question(run.trial!)])
  assert.equal(row.grading?.status, 'validated')
  assert.equal(row.grading?.checks[0].passed, true)
  assert.deepEqual(plan, prior)
  assert.deepEqual(row.check.originalRequirements, {
    action: 'User dispatch policy',
    code: 'User output format',
  })
  assert.deepEqual(row.review?.covers, [conditionTitle(code), conditionTitle(action)])
  assert.deepEqual(row.review?.independentCoverage, [conditionTitle(action)])
  assert.deepEqual(row.check.scoring, {
    ...prior,
    criteria: [
      { ...prior.criteria[0], requirement: conditionTitle(action) },
      { ...prior.criteria[1], requirement: conditionTitle(code) },
    ],
  })
  row.original = { output: '009 hold', skillRead: null, durationMs: 1 }
  const [verdict] = await evaluateAnswers(row, ['original'], {
    ...request,
    grade: async ({ check }) => {
      assert.equal(check.expected, 'hold')
      assert.equal(check.purpose, 'User dispatch policy')
      assert.deepEqual(check.requirements, ['User dispatch policy'])
      return [{ status: 'pass', reason: 'checked' }]
    },
  })
  assert.deepEqual(
    verdict.findings?.map((item) => item.requirement),
    [conditionTitle(action), conditionTitle(code)],
  )
})

test('unreliable user associations cannot expand coverage or prevent the original scoring plan from running', async (t) => {
  const plan: ScoringPlan = {
    criteria: [
      { id: 'first', requirement: requirements[0].requirement, kind: 'text', expected: '009 hold' },
      { id: 'second', requirement: 'User wording', kind: 'model', expected: 'hold' },
    ],
  }
  const first = { id: 'first', requirement: 1 }
  const second = { id: 'second', requirement: 3 }
  for (const criterionBindings of [
    undefined,
    [],
    [first],
    [first, first],
    [first, { ...second, id: 'other' }],
    [first, { ...second, requirement: 2 }],
    [first, { ...second, requirement: 99 }],
    [first, { ...second, requirement: 1 }],
    [
      { ...first, requirement: 3 },
      { ...second, requirement: 1 },
    ],
    [first, second, { ...second, requirement: 1 }],
  ]) {
    const { run, open } = fixture(t, {
      planEvidence: async () => ({ requirements, targets: [] }),
      reviewTask: (input) =>
        reviewTask(input, async () => ({
          ...accepted,
          prompt: 'accept',
          covers: [1, 3],
          independentCoverage: [1, 3],
          novelCoverage: [3],
          criterionBindings,
        })),
    })
    run.validation = { prompt: '009 paid, refund pending', expected: '009 hold', scoring: plan }
    const [row] = await open().validation([question(run.trial!)])
    assert.deepEqual(row.check.scoring, plan)
    assert.equal(row.check.originalRequirements, undefined)
    assert.equal(row.grading?.status, 'validated')
    assert.deepEqual(row.review?.covers, [])
    assert.deepEqual(row.review?.independentCoverage, [])
    assert.deepEqual(row.review?.novelCoverage, [])
  }
})

test('reviewed file scorer bindings allow several user criteria for a single requirement', async (t) => {
  const output = 'dispatch.csv'
  const fileTask = csvTask('009', 'refund', 'hold')
  const scoring: ScoringPlan = {
    criteria: ['checks', 'format'].map((id) => ({
      id,
      requirement: 'User routing check',
      kind: 'csv',
      path: output,
      expected: fileTask.outputs[output],
    })),
  }
  const { run, open } = fixture(t, {
    planEvidence: async () => ({ requirements, targets: [] }),
    reviewTask: (input) =>
      reviewTask(input, async ({ tool }) => {
        assert.equal(tool.name, 'submit_file_review')
        assert.match(JSON.stringify(tool.parameters), /criterionBindings/)
        return {
          ...accepted,
          covers: [3],
          origins: [csvOrigin(3)],
          independentCoverage: [3],
          novelCoverage: [],
          criterionBindings: [...scoring.criteria].reverse().map(({ id }) => ({ id, requirement: 3 })),
        }
      }),
  })
  run.fileTask = csvTask('001')
  run.validation = { prompt: run.trial!, expected: '', fileTask, scoring }
  const [row] = await open().validation([(await open().trial()).check])
  assert.deepEqual(row.review?.independentCoverage, [requirements[2].requirement])
  assert.deepEqual(row.check.fileTask, fileTask)
  assert.deepEqual(
    row.check.scoring?.criteria,
    scoring.criteria.map((c) => ({
      ...c,
      requirement: requirements[2].requirement,
    })),
  )
})

test(
  'user Python controls support the supplied check independently of reviewer controls',
  {
    skip: process.env.HG_BWRAP_BIN || process.env.HG_CODEX_BIN ? false : 'Requires Bubblewrap',
  },
  async (t) => {
    const scoring: ScoringPlan = {
      criteria: [
        {
          id: 'code',
          requirement: 'All identifiers',
          kind: 'python',
          script: 'compare',
          params: { key: '009' },
        },
      ],
      scripts: {
        compare: `def grade(task, answer, params):
    found = params['key'] in answer['output'].split()
    return {'code': dict(status='pass' if found else 'fail', reason='checked', evidence=str(found))}`,
      },
      tests: [
        { name: 'private positive', output: '009', expected: { code: 'pass' } },
        { name: 'private negative', output: '008', expected: { code: 'fail' } },
      ],
    }
    const controls = [
      { name: 'with identifier', output: '009 hold', expected: { code: 'pass' } },
      { name: 'leading zeros dropped', output: '9 hold', expected: { code: 'fail' } },
    ]
    const { run, open } = fixture(t, {
      planEvidence: async () => ({ requirements, targets: [] }),
      reviewTask: (input) =>
        reviewTask(input, async ({ context }) => {
          assert.doesNotMatch(JSON.stringify(context), /private positive|private negative|008/)
          return {
            ...accepted,
            prompt: 'accept',
            covers: [1],
            independentCoverage: [1],
            novelCoverage: [],
            criterionBindings: [{ id: 'code', requirement: 1 }],
            ...(input.check.prompt.endsWith('hold') && { controls }),
          }
        }),
    })
    run.validation = { prompt: '009 ship', expected: '009 ship', scoring }
    run.additionalValidations = [{ prompt: '009 hold', expected: '009 hold', scoring }]
    const [retained, verified] = await open().validation([question(run.trial!)])
    assert.equal(retained.grading?.status, 'validated')
    assert.equal(retained.grading?.checks.length, 2)
    assert.deepEqual(retained.check.scoring, scoring)
    assert.deepEqual(retained.review?.independentCoverage, [])
    assert.equal(verified.grading?.status, 'validated')
    assert.equal(verified.grading?.checks.length, 4)
    assert.deepEqual(verified.check.scoring?.tests, scoring.tests)
    assert.deepEqual(verified.check.scoring?.scripts, scoring.scripts)
    assert.deepEqual(verified.check.scoring?.criteria[0].params, scoring.criteria[0].params)
    assert.deepEqual(verified.review?.independentCoverage, [requirements[0].requirement])
  },
)

test('a disputed user file still runs and cannot be masked by another independent gain', async (t) => {
  const { run, open } = fixture(t, {
    reviewTask: (input) =>
      reviewTask(input, async () =>
        input.check.fileTask!.inputs['items.csv'].includes('disputed')
          ? {
              ...accepted,
              answer: 'revise',
              counterexample: {
                dimension: 'answer',
                basis: cite('inputs/items.csv', 2),
                excerpt: cite('outputs/dispatch.csv', 2),
                conflict: 'Refund status does not match.',
              },
            }
          : accepted,
      ),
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
  assert.equal(summary.passed, 2)
  assert.equal(summary.decision, 'no_selection')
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
          independentCoverage: first ? [1, 2, 3] : [4],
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
  assert.equal(resultSummary(resumed.comparisons, 'independent', coverage).decision, 'adopt')
  assert.doesNotMatch(JSON.stringify([reports, coverage, resumed.evaluationPlan]), /HIDDEN|hidden result/)
  resumed.selectedAttempt = 1
  resumed.comparisons[2].candidateVerdict = { status: 'fail', reason: 'private' }
  assert.equal(assessCoverage(resumed)!.at(-1)?.status, 'unverified')
  resumed.comparisons[1].candidateVerdict = { status: 'fail', reason: 'private combined task' }
  const unresolved = assessCoverage(resumed)!
  assert.deepEqual(
    unresolved.map((c) => c.status),
    ['unverified', 'unverified', 'unverified', 'unverified'],
  )
  assert.deepEqual(unresolved[0].checks, [1, 2])
  assert.equal(resultSummary(resumed.comparisons, 'independent', unresolved).decision, 'no_selection')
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
          // An unsupported rejection is retryable with the original draft.
          if (calls.length === 4)
            return {
              ...accepted,
              prompt: 'accept',
              answer: 'revise',
              covers: [2],
              independentCoverage: [2],
              novelCoverage: [],
            }
          return {
            ...accepted, prompt: 'accept', covers: [2], independentCoverage: [2], novelCoverage: [],
            origins: files ? [csvOrigin(2)] : [],
          }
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
    assert.equal(restore().rejected, undefined)
    assert.ok(check)
    const result = await resume()
    assert.deepEqual(
      result.check,
      files
        ? check
        : {
            ...check,
            requestedMatch: 'exact',
            match: 'rubric',
            requirements: [anchors[1]],
          },
    )
    assert.equal(result.kind, 'validation')
    assert.equal(result.review?.status, 'accept')
    assert.deepEqual(result.review?.covers, [anchors[1]])
    assert.deepEqual(result.review?.independentCoverage, [anchors[1]])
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
        if (calls.length === 8) {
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
        if (tool.name === 'submit_derivation') return { lines: [1], ruleLines: [1], result: 'corrected' }
        return {
          ...accepted,
          prompt: 'accept',
          covers: [1],
          independentCoverage: [1],
          novelCoverage: [1],
          answer: input.check.expected === 'wrong answer' ? 'revise' : 'accept',
          ...(input.check.expected === 'wrong answer' && {
            counterexample: {
              dimension: 'answer',
              basis: cite('prompt'),
              excerpt: cite('expected'),
              conflict: 'Wrong status for pending refund.',
            },
          }),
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
  assert.equal(draft.rejected?.[1].counterexample?.excerpt, 'wrong answer')
  assert.doesNotMatch(draft.issue!, /private|wrong answer|pending refund/)
  const result = await retry()
  assert.equal(result.check.expected, 'corrected')
  assert.equal(result.check.prompt, 'private pending')
  assert.deepEqual(calls, [
    'submit_input',
    'submit_task',
    'submit_input',
    'submit_task',
    'submit_task_review',
    'submit_derivation',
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
  assert.equal(summary.decision, 'no_selection')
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
        return { ...accepted, covers: [2], independentCoverage: [2], novelCoverage: [] }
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
            const { prompt } = input.check
            assert.partialDeepStrictEqual(context, { sources: { prompt: numbered(prompt) } })
            if (prompt === 'PRIVATE reworded')
              return {
                ...accepted,
                independence: 'revise',
                covers: [1],
                independentCoverage: [],
                novelCoverage: [],
                counterexample: {
                  dimension: 'independence',
                  basis: cite('previous/1/prompt'),
                  excerpt: cite('prompt'),
                  conflict: '只更换说法。',
                },
              }
            assert.ok(prompts.includes(prompt))
            return { ...accepted, covers: [1], independentCoverage: [1], novelCoverage: [1] }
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
        files: [
          { id: 'out', name: 'out.txt', content: 'MANUAL' },
          { id: 'in', name: 'items.csv', content: 'x\n1' },
        ],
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
      const inputFiles = attached ? ['in'] : []
      await assert.rejects(tool.execute({ purpose: 'missing', conditionIds, prompt: prompts[1] }), /inputFiles/)
      const proposals = [{}, { prompt: prompts[1], inputFiles }, { prompt: prompts[2], inputFiles, outputFiles: ['out'] }]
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
        inputFiles,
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
        'submit_file_review',
      ])
      assert.doesNotMatch(JSON.stringify(reports), /PRIVATE|OLD-ANSWER|NEW-ANSWER|MANUAL/)
    },
  )
}

test('only private case review sees registered risks and its cached result is bound to that plan', async (t) => {
  const visits: string[] = []
  const { run, open, reports } = fixture(t, {
    createTask: (input) => createTask(input, async ({ context, tool }) => {
      assert.doesNotMatch(JSON.stringify(context), /hidden-policy|riskId|"risks"/)
      if (tool.name === 'submit_input') return { prompt: 'paid shipment B' }
      return { check: { label: 'paid', expected: 'ship B', purpose: 'dispatch', match: 'rubric' } }
    }),
    reviewTask: (input) => reviewTask(input, async ({ context }) => {
      const review = context as { risks?: { id: string; hypothesis: string; requirement: number }[] }
      assert.equal(review.risks![0].id, 'H1')
      assert.equal(review.risks![0].requirement, 1)
      visits.push(review.risks![0].hypothesis)
      return {
        ...accepted, prompt: 'accept', covers: [1], independentCoverage: [1], novelCoverage: [],
        origins: [{
          requirement: 1, method: 'original', records: [cite('prompt')],
          contrast: {
            riskId: 'H1', hypothesis: 'hidden-policy variant', derivation: 'shipping unchanged',
            criterion: 'Q1', positive: 1, negative: 1,
          },
        }],
      }
    }),
  })
  const space = workspace(run, false)
  const [condition] = addConditions(run, space, [{
    requirement: 'Paid parcels ship.', kind: 'behavior', description: 'dispatch', method: 'check output',
  }])
  const draft: IndependentDraft = {}
  const check = () => open().checkIndependent({
    purpose: 'dispatch', prior: [question('paid shipment A')], draft, requirements: [conditionTitle(condition)],
  })
  space.risks = [{ id: 'H1', conditionId: condition.id, hypothesis: 'hidden-policy 1', purpose: 'required', scope: 'joint' }]
  const row = await check()
  assert.equal(row.review?.origins?.[0].contrast?.riskId, 'H1')
  assert.doesNotMatch(JSON.stringify([row.check, reports]), /hidden-policy/)
  await check()
  assert.deepEqual(visits, ['hidden-policy 1'])
  // Simulate an unrelated draft restored against a different registry.
  space.risks[0].hypothesis = 'hidden-policy 2'
  await check()
  assert.deepEqual(visits, ['hidden-policy 1', 'hidden-policy 2'])
})
