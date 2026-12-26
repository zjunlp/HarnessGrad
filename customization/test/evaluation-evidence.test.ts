import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Comparison } from '../contract.ts'
import { controlEvidence } from '../src/evaluation-contract.ts'
import {
  currentGrading,
  evaluateAnswers,
  prepareGrading,
  rebindVerdict,
  type GradingContext,
} from '../src/evaluation/engine.ts'
import { bindScoring, scoringInputs } from '../src/evaluation/plan.ts'
import { regradeSavedComparison } from '../src/evaluation/regrade.ts'
import type { Control, ScoringPlan } from '../src/evaluation/types.ts'
import { digest } from '../src/execution.ts'
import type { Execution } from '../src/project-contract.ts'

const ctx: GradingContext = {
  model: { model: 'fixture', apiKey: 'offline', baseUrl: 'https://model.invalid' },
  signal: new AbortController().signal,
  grade: async () => assert.fail('Unexpected model evaluation'),
}
const setup = (scoring?: ScoringPlan): Comparison => ({
  kind: 'development',
  source: 'user',
  check: { purpose: 'review', expected: '', match: 'rubric', prompt: 'demo', label: 'trial', scoring },
  original: { output: 'before', skillRead: null, durationMs: 1 },
  candidate: { output: 'after', skillRead: true, durationMs: 2 },
})
const good = { 'events.csv': 'time\n1\n2', 'stations.csv': 'id\nA\nB' }
const wrongEvents = { ...good, 'events.csv': 'time\n2\n1' }
const wrongStations = { ...good, 'stations.csv': 'id\nB\nA' }
const e = '@file:events.csv'
const s = '@file:stations.csv'
function tables(controls: Control[]) {
  const row = setup()
  row.check.fileTask = { inputs: {}, outputs: good }
  row.review = { status: 'accept', reason: 'order', controls }
  return row
}

test('a failure on one file cannot certify the order check on the other file', async () => {
  const row = tables([
    { name: 'sorted', artifacts: good, expected: { [e]: 'pass', [s]: 'pass' } },
    { name: 'events', artifacts: wrongEvents, expected: { [e]: 'fail' } },
    { name: 'stations', artifacts: wrongStations, expected: { [s]: 'fail' } },
    {
      name: 'both',
      artifacts: { ...wrongEvents, 'stations.csv': wrongStations['stations.csv'] },
      expected: { [e]: 'fail', [s]: 'fail' },
    },
  ])
  const record = await prepareGrading(row, ctx)
  assert.equal(record.status, 'validated', record.reason)
  assert.equal(record.checks[1].actual[s], 'pass')
  assert.deepEqual(record.checks[1].triggered, [e])
  assert.equal(record.checks[2].actual.Q1, 'fail')
  assert.deepEqual(controlEvidence(record, e), { positive: [1], negative: [2], joint: [4] })
  assert.deepEqual(controlEvidence(record, s), { positive: [1], negative: [3], joint: [4] })
  const mismatched = await prepareGrading(
    tables([{ name: 'events', artifacts: wrongStations, expected: { [e]: 'fail' } }]),
    ctx,
  )
  assert.equal(mismatched.status, 'invalid')
  assert.equal(mismatched.checks[0].actual[e], 'pass')
  assert.ok(mismatched.checks[0].triggered?.includes(s))
  assert.deepEqual(controlEvidence(mismatched, e).negative, [])
  assert.doesNotMatch(JSON.stringify(mismatched), /time\\n1/)
})

test('the reviewer sees the actual input scope and a conflicting declaration blocks evaluation', () => {
  const row = tables([])
  const rule = {
    kind: 'model' as const,
    id: 'all',
    expected: 'cross-check',
    requirement: 'compare',
    requiredFiles: ['stations.csv', 'events.csv'],
  }
  row.check.scoring = { criteria: [rule] }
  assert.deepEqual(scoringInputs(row.check).methods[0].reads, ['prompt', 'inputs', 'inventory', 'reply', 'output'])
  assert.throws(() => bindScoring(row.check), /all.*requiredFiles.*正文/)
  row.check.scoring.criteria[0] = { ...rule, path: 'stations.csv' }
  assert.throws(() => bindScoring(row.check), /requiredFiles.*stations.csv/)
  row.check.scoring.criteria[0].requiredFiles = ['stations.csv']
  assert.doesNotThrow(() => bindScoring(row.check))
})

test('a stored grade binds a particular completed attempt and the actual evidence visible to each method', async () => {
  const row = setup({ criteria: [{ id: 'msg', kind: 'text', requirement: 'reply', expected: 'before' }] })
  row.candidate!.output = row.original!.output
  row.executionIds = { original: 'one', candidate: 'two' }
  const receipts = (['original', 'candidate'] as const).map((side): Execution => ({
    id: row.executionIds![side]!,
    side,
    status: 'completed',
    task: 'text',
    revision: 1,
    version: 'actor',
    components: 'demo',
    input: 'prompt',
    environment: 'demo',
    scope: 'development',
    at: 10,
    endedAt: 20,
    answerDigest: digest(row[side]),
  }))
  const context = { ...ctx, receipts }
  await prepareGrading(row, context)
  ;[row.originalVerdict] = await evaluateAnswers(row, ['original'], context)
  row.candidateVerdict = rebindVerdict(row, 'candidate', row.originalVerdict, context)
  const first = row.originalVerdict.binding!
  const second = row.candidateVerdict.binding!
  assert.deepEqual(first.observations, second.observations)
  assert.equal(second.integrity, 'verified')
  assert.equal(second.executionId, 'two')
  assert.equal(second.endedAt, 20)
  assert.notEqual(first.answerSha256, second.answerSha256)
  assert.equal(currentGrading(row, context), true)
  receipts[1].environment = 'moved'
  assert.equal(currentGrading(row, context), false)
  receipts[1].environment = 'demo'
  receipts[1].status = 'interrupted'
  await assert.rejects(evaluateAnswers(row, ['candidate'], context), /回执/)
  receipts[1].status = 'completed'
  row.candidate!.output = 'tampered'
  await assert.rejects(regradeSavedComparison(row, { reason: 'review' }, context), /回执/)
  assert.equal(row.revisions, undefined)
})

test('author tests cannot certify reviewer evidence and changing controls does not reroll the grade', async () => {
  const plan: ScoringPlan = {
    criteria: [{ kind: 'model', id: 'review', requirement: 'explain', expected: 'justify' }],
    tests: [{ name: 'yes', output: 'ok', expected: { review: 'pass' } }],
  }
  const row = setup(plan)
  const calls: string[][] = []
  const context: GradingContext = {
    ...ctx,
    grade: async ({ outputs }) => {
      calls.push(outputs)
      return outputs.map((text) => ({ status: text === 'no' ? 'fail' : 'pass', reason: 'checked' }))
    },
  }
  await prepareGrading(row, context)
  assert.deepEqual(controlEvidence(row.grading, 'review').positive, [])
  assert.deepEqual(controlEvidence(row.grading, 'review', false).positive, [1])
  ;[row.originalVerdict, row.candidateVerdict] = await evaluateAnswers(
    row,
    ['original', 'candidate'],
    context,
  )
  const revised = structuredClone(plan)
  revised.tests!.push({ name: 'negative', output: 'no', expected: { review: 'fail' } })
  await regradeSavedComparison(row, { reason: 'additional check', scoring: revised }, context)
  assert.deepEqual(calls, [['ok'], ['before', 'after'], ['no']])
  assert.deepEqual(row.revisions![0].affected, [])
  assert.deepEqual(row.revisions![0].retained, ['review'])
  assert.equal(row.revisions![0].authority, 'user')
  assert.equal(row.candidateVerdict.version, row.grading!.version)
  const before = structuredClone(row)
  revised.tests![1].expected.review = 'pass'
  await assert.rejects(
    regradeSavedComparison(row, { reason: 'wrong control', scoring: revised }, context),
    /未通过验证/,
  )
  assert.deepEqual(structuredClone(row), before)
})

test('the repaired draft retains only controls that actually passed with the same dependencies', async () => {
  const row = setup({
    criteria: [{ id: 'word', kind: 'model', requirement: 'word', expected: 'yes' }],
    tests: [
      { name: 'ok', output: 'yes', expected: { word: 'pass' } },
      { name: 'incorrect', output: 'no', expected: { word: 'pass' } },
    ],
  })
  const inputs: string[] = []
  const context: GradingContext = {
    ...ctx,
    grade: async ({ outputs }) => {
      inputs.push(...outputs)
      return outputs.map((text) => ({ status: text === 'yes' ? 'pass' : 'fail', reason: 'checked' }))
    },
  }
  const failed = await prepareGrading(row, context)
  assert.equal(failed.status, 'invalid')
  row.check.scoring!.tests![1].expected.word = 'fail'
  const repaired = await prepareGrading(row, context)
  assert.equal(repaired.status, 'validated')
  assert.equal(repaired.checks[0].reusedFrom, failed.version)
  assert.equal(repaired.checks[1].reusedFrom, undefined)
  assert.deepEqual(inputs, ['yes', 'no', 'no'])
})

test('revising one method in a combined control keeps the unrelated model control and both findings', async () => {
  const plan: ScoringPlan = {
    criteria: [
      { kind: 'model', id: 'meaning', requirement: 'explain', expected: 'justification' },
      { kind: 'text', id: 'word', requirement: 'wording', expected: 'before' },
    ],
    tests: [{ name: 'combined', output: 'either', expected: { meaning: 'pass', word: 'fail' } }],
  }
  const row = setup(plan)
  row.check.originalRequirements = { meaning: 'Explain the decision', word: 'Copy exactly' }
  const context: GradingContext = {
    ...ctx,
    grade: async ({ outputs }) => outputs.map(() => ({ status: 'pass', reason: 'accepted' })),
  }
  await prepareGrading(row, context)
  ;[row.originalVerdict, row.candidateVerdict] = await evaluateAnswers(
    row,
    ['original', 'candidate'],
    context,
  )
  const revised = structuredClone(plan)
  revised.criteria[1].expected = 'after'
  await regradeSavedComparison(row, { reason: 'wording', scoring: revised }, ctx)
  assert.deepEqual(row.check.originalRequirements, { meaning: 'Explain the decision' })
  assert.deepEqual(row.grading?.checks[0].retained, ['meaning'])
  assert.deepEqual(row.revisions![0].affected, ['word'])
  assert.equal(row.originalVerdict.status, 'fail')
  assert.equal(row.candidateVerdict.status, 'pass')
})

test(
  'trace-dependent regrading cannot treat missing historical observations as a negative observation',
  { skip: process.env.HG_BWRAP_BIN || process.env.HG_CODEX_BIN ? false : 'Requires Bubblewrap' },
  async () => {
    const row = setup({
      criteria: [{ id: 'tool', kind: 'python', trace: true, script: 'calls', requirement: 'observed' }],
      scripts: {
        calls: `def grade(task, answer, params):
    seen = bool(answer['executions'])
    return {'tool':{'status':'pass' if seen else 'fail','reason':'observations','evidence':str(seen)}}`,
      },
      tests: [
        { name: 'none', executions: [], expected: { tool: 'fail' } },
        {
          name: 'observed',
          executions: [{ kind: 'python', status: 'succeeded' }],
          expected: { tool: 'pass' },
        },
      ],
    })
    await prepareGrading(row, ctx)
    await assert.rejects(evaluateAnswers(row, ['original'], ctx), /缺少可核对的执行记录/)
    row.original!.executions = []
    row.candidate!.output = row.original!.output
    row.candidate!.executions = [{ kind: 'python', status: 'succeeded', component: 'x', entry: 'tool.py' }]
    const [first, second] = await evaluateAnswers(row, ['original', 'candidate'], ctx)
    assert.equal(first.binding?.traceCoverage, 'none_observed')
    assert.equal(second.binding?.traceCoverage, 'observed')
    assert.notDeepEqual(first.binding?.observations, second.binding?.observations)
    assert.throws(() => rebindVerdict(row, 'candidate', first, ctx), /不能复用评分/)
  },
)

test(
  'changing shared logic regrades both siblings atomically and preserves an independent model assessment',
  { skip: process.env.HG_BWRAP_BIN || process.env.HG_CODEX_BIN ? false : 'Requires Bubblewrap' },
  async () => {
    const code = (fail: string) => `def grade(task, answer, params):
    text = answer["output"]
    ok = text != "wrong" and text != "${fail}"
    return {k: {"status":"pass" if ok else "fail", "reason":"checked", "evidence":str(ok)} for k in task["criteria"]}`
    const plan: ScoringPlan = {
      criteria: [
        { kind: 'python', script: 'shared', id: 'events', requirement: 'events' },
        { kind: 'python', script: 'shared', id: 'stations', requirement: 'stations' },
        { kind: 'model', id: 'reply', requirement: 'explain', expected: 'justify' },
      ],
      scripts: { shared: code('before') },
      tests: [
        { name: 'yes', output: 'ok', expected: { events: 'pass', stations: 'pass' } },
        { name: 'no', output: 'wrong', expected: { events: 'fail', stations: 'fail' } },
      ],
    }
    const row = setup(plan)
    const context: GradingContext = {
      ...ctx,
      grade: async ({ outputs }) => outputs.map(() => ({ status: 'pass', reason: 'reviewed once' })),
    }
    await prepareGrading(row, context)
    ;[row.originalVerdict, row.candidateVerdict] = await evaluateAnswers(
      row,
      ['original', 'candidate'],
      context,
    )
    assert.equal(row.originalVerdict.status, 'fail')
    const revised = { ...plan, scripts: { shared: code('after') } }
    await regradeSavedComparison(row, { reason: 'correct shared calculation', scoring: revised }, ctx)
    assert.deepEqual(row.revisions![0].affected, ['events', 'stations'])
    assert.deepEqual(row.revisions![0].retained, ['reply'])
    assert.deepEqual(
      row.originalVerdict.findings?.map((f) => f.status),
      ['pass', 'pass', 'pass'],
    )
    assert.deepEqual(
      row.candidateVerdict.findings?.map((f) => f.status),
      ['fail', 'fail', 'pass'],
    )
    const before = structuredClone(row)
    revised.scripts.shared = code('after').replace('ok =', 'if text == "after": raise ValueError()\n    ok =')
    await assert.rejects(
      regradeSavedComparison(row, { reason: 'one error', scoring: revised }, ctx),
      /已保留原判/,
    )
    assert.deepEqual(structuredClone(row), before)
  },
)

test('a mixed failed control retains only the matching assertion on identical visible evidence', async () => {
  const row = tables([])
  row.check.scoring = {
    criteria: [
      { id: 'meaning', requirement: 'explanation', kind: 'model', expected: 'explain' },
      { id: 'event', requirement: 'records', kind: 'text', path: 'events.csv', expected: good['events.csv'] },
    ],
    tests: [
      { name: 'mixed', output: 'yes', artifacts: wrongEvents, expected: { meaning: 'pass', event: 'pass' } },
    ],
  }
  const calls: string[] = []
  const context: GradingContext = {
    ...ctx,
    grade: async ({ outputs }) => {
      calls.push(...outputs)
      return outputs.map(() => ({ status: 'pass', reason: 'explained' }))
    },
  }
  const failed = await prepareGrading(row, context)
  assert.equal(failed.status, 'invalid')
  row.check.scoring.tests![0].artifacts = good
  const restored = JSON.parse(JSON.stringify(failed))
  delete row.grading
  const repaired = await prepareGrading(row, ctx, restored)
  assert.equal(repaired.status, 'validated')
  assert.equal(repaired.checks[0].reusedFrom, failed.version)
  assert.deepEqual(repaired.checks[0].retained, ['meaning'])
  assert.equal(repaired.checks[0].actual.event, 'pass')
  assert.deepEqual(calls, ['yes'])

  for (const change of ['answer', 'expected', 'origin', 'method']) {
    const copy = structuredClone(row)
    delete copy.grading
    const plan = copy.check.scoring!
    if (change === 'answer') plan.tests![0].output = 'changed'
    if (change === 'expected') plan.tests![0].expected.meaning = 'fail'
    if (change === 'origin') {
      copy.review!.controls = plan.tests
      delete plan.tests
    }
    if (change === 'method') plan.criteria[0].expected = 'different'
    const result = await prepareGrading(copy, context, restored)
    assert.equal(result.checks[0].reusedFrom, undefined)
  }
  assert.deepEqual(calls, ['yes', 'changed', 'yes', 'yes', 'yes'])
})
