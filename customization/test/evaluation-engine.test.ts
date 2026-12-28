import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Answer, Comparison } from '../contract.ts'
import { grade } from '../src/checks.ts'
import { effectiveStatus } from '../src/assessment-score.ts'
import { evaluateAnswers, prepareGrading, type GradingContext } from '../src/evaluation/engine.ts'
import type { ScoringPlan } from '../src/evaluation/types.ts'
import { readScoring } from '../src/evaluation/plan.ts'
import { contentGap } from '../src/field/content-gap.ts'
import { taskInput } from '../src/execution.ts'

const native = { skip: process.env.HG_BWRAP_BIN || process.env.HG_CODEX_BIN ? false : 'Requires Bubblewrap' }
const ctx: GradingContext = {
  model: { model: 'fixture', apiKey: 'unlikely-secret', baseUrl: 'https://model.invalid' },
  signal: new AbortController().signal,
  grade: async () => assert.fail('unexpected reviewer call'),
}
const answer = (output: string): Answer => ({ output, skillRead: null, durationMs: 1 })
const row = (scoring: ScoringPlan): Comparison => ({
  kind: 'development',
  source: 'user',
  check: {
    purpose: 'review',
    expected: 'private reference',
    match: 'rubric',
    label: 'case',
    prompt: 'Return a record and explain your choice',
    scoring,
  },
  original: answer('before'),
  candidate: answer('after'),
})

test('only the manifest scope changes between a missing criterion and an explicit presence check', async () => {
  const task = row({ criteria: [{ id: 'value', kind: 'text', expected: 'ok', path: 'report', requirement: 'report' }] })
  const files = { inputs: {}, deliverables: ['log', 'report'], outputs: {} }
  task.check.fileTask = files
  task.original!.artifacts = { log: '', report: 'bad' }
  task.candidate!.artifacts = { log: '', report: 'ok' }
  const initial = await prepareGrading(task, ctx)
  ;[task.originalVerdict, task.candidateVerdict] = await evaluateAnswers(task, ['original', 'candidate'], ctx)
  assert.equal(task.originalVerdict.status, 'fail')
  assert.equal(contentGap(task, 'original'), false)
  assert.equal(task.candidateVerdict.status, 'uncertain')
  assert.match(task.candidateVerdict.reason, /已交付.*report.*尚未核对.*log/)
  assert.equal(contentGap(task, 'candidate'), true)
  const scoped = row(task.check.scoring!)
  scoped.check.fileTask = { ...files, presenceOnly: ['log'] }
  scoped.candidate = task.candidate
  assert.equal(taskInput(task.check), taskInput(scoped.check))
  const next = await prepareGrading(scoped, ctx)
  assert.equal(initial.methods[0].dependency, next.methods[0].dependency)
  assert.notEqual(initial.methods[1].dependency, next.methods[1].dependency)
  ;[scoped.originalVerdict, scoped.candidateVerdict] = await evaluateAnswers(scoped, ['original', 'candidate'], ctx)
  assert.equal(scoped.originalVerdict.status, 'uncertain')
  assert.equal(scoped.originalVerdict.findings?.every(f => f.outcome === 'error'), true)
  assert.equal(contentGap(scoped, 'original'), false)
  assert.equal(effectiveStatus(scoped, 'candidate'), 'pass')
  assert.equal(contentGap(scoped, 'candidate'), false)
})

test('required replies cannot pass by matching an empty string, with or without attachments', async () => {
  const tasks: Comparison['check']['fileTask'][] = [undefined, { inputs: { source: '' }, outputs: {} },
    { inputs: {}, outputs: {}, deliverables: ['log'], presenceOnly: ['log'], reply: 'optional' }]
  for (const fileTask of tasks) {
    const optional = fileTask?.reply === 'optional'
    const task = row({
      criteria: [{ id: 'body', requirement: 'reply', kind: 'text', expected: '' }],
      tests: [{ name: 'omitted', output: '', expected: { body: optional ? 'not_applicable' : 'fail' } }],
    })
    task.check.fileTask = fileTask
    task.candidate = { ...answer(''), ...(optional && { artifacts: { log: '' } }) }
    assert.equal((await prepareGrading(task, ctx)).status, 'validated')
    ;[task.candidateVerdict] = await evaluateAnswers(task, ['candidate'], ctx)
    assert.equal(task.candidateVerdict.status, optional ? 'uncertain' : 'fail')
    assert.equal(task.candidateVerdict.findings?.[0].outcome, optional ? 'not_applicable' : undefined)
  }
})

test('criteria and controls preserve exact file names and collected empty content', async () => {
  const path = ' report.txt '
  const files = { [path]: '', toString: 'ok' }
  const task = row({
    criteria: [{ id: 'log', requirement: 'empty report', kind: 'text', path, expected: '' }],
    tests: [{ name: 'exact', artifacts: files, expected: { log: 'pass' } }],
  })
  task.check.fileTask = { inputs: {}, outputs: files, evaluators: {}, encodings: {} }
  task.original!.artifacts = { 'report.txt': '', toString: 'ok' }
  task.candidate!.artifacts = files
  const record = await prepareGrading(task, ctx)
  assert.equal(record.status, 'validated', record.reason)
  const results = await evaluateAnswers(task, ['original', 'candidate'], ctx)
  assert.deepEqual(results.map(v => v.status), ['fail', 'pass'])
})

test('an inapplicable model criterion adds no coverage and cannot hide an independent failure', async () => {
  const task = row({
    criteria: [
      { id: 'conditional', requirement: 'special case', kind: 'model', expected: 'only on a refund' },
      { id: 'ordinary', requirement: 'reply', kind: 'text', expected: 'after' },
    ],
    tests: [{ name: 'scope', output: 'after', expected: { conditional: 'not_applicable', ordinary: 'pass' } }],
  })
  const context: GradingContext = { ...ctx, grade: input => grade(input, async ({ context }) => ({
    verdicts: (context as { answers: { id: string }[] }).answers.map(({ id }) =>
      ({ id, requirement: 1, status: 'not_applicable', reason: 'no refund', lines: [1] })),
  })) }
  const record = await prepareGrading(task, context)
  assert.equal(record.status, 'validated', record.reason)
  const results = await evaluateAnswers(task, ['original', 'candidate'], context)
  assert.deepEqual(results.map(v => v.status), ['fail', 'pass'])
  assert.ok(results.every(v => v.findings?.[0].outcome === 'not_applicable'))
})

test('a relation checks totals only when both files are available, without assuming per-row correctness', native, async () => {
  const paths = ['orders', 'invoices']
  const same = { orders: '2 8', invoices: '6 4' }
  const task = row({
    criteria: [{ id: 'total', kind: 'python', script: 'sum', requirement: 'equal totals', requiredFiles: paths }],
    scripts: { sum: `def grade(task, answer, params):
    values = [sum(map(int, answer["artifacts"][p].split())) for p in ["orders","invoices"]]
    return {"total":{"status":"pass" if values[0] == values[1] else "fail","reason":"totals","evidence":str(values)}}` },
    tests: [
      { name: 'equal', artifacts: same, expected: { total: 'pass', '@delivery': 'pass' } },
      { name: 'different', artifacts: { ...same, orders: '5' }, expected: { total: 'fail' } },
      { name: 'missing', artifacts: { orders: '2 8' }, expected: { total: 'uncertain', '@delivery': 'fail' } },
    ],
  })
  task.check.fileTask = { inputs: {}, deliverables: paths, presenceOnly: paths, outputs: {} }
  task.original = { ...answer(''), artifacts: { orders: '2 8' } }
  task.candidate = { ...answer(''), artifacts: same }
  const record = await prepareGrading(task, ctx)
  assert.equal(record.status, 'validated', record.reason)
  ;[task.originalVerdict, task.candidateVerdict] = await evaluateAnswers(task, ['original', 'candidate'], ctx)
  assert.equal(effectiveStatus(task, 'original'), 'fail')
  assert.equal(effectiveStatus(task, 'original', 'equal totals'), 'uncertain')
  assert.equal(effectiveStatus(task, 'candidate'), 'pass')
  assert.equal(effectiveStatus(task, 'candidate', 'equal entries'), 'uncertain')
})

test('the reviewed method, inputs and judge are fixed before either answer is graded', async () => {
  const task = row({ criteria: [{ id: 'id', requirement: 'code', kind: 'model', expected: 'review' }] })
  const record = await prepareGrading(task, ctx)
  assert.equal(record.status, 'validated')
  const clone = structuredClone(task)
  assert.equal(
    (await prepareGrading(clone, { ...ctx, model: { ...ctx.model, apiKey: 'rotated' } })).version,
    record.version,
  )
  await assert.rejects(prepareGrading(clone, { ...ctx, model: { ...ctx.model, model: 'changed' } }), /锁定/)
  clone.check.scoring!.criteria[0].expected = 'rewritten'
  await assert.rejects(evaluateAnswers(clone, ['candidate'], ctx), /固定/)
  task.check.prompt = 'different'
  await assert.rejects(evaluateAnswers(task, ['original'], ctx), /固定/)
})

test('exploratory rejections are retained without vetoing the formal grader', async () => {
  const task = row({
    criteria: [{ id: 'answer', requirement: 'code', kind: 'text', expected: 'OK' }],
    tests: [{ name: 'supplied check', output: 'OK', expected: { answer: 'pass' } }],
  })
  task.review = {
    status: 'accept', reason: 'reviewed', covers: ['code'],
    controls: [
      { name: 'reference', output: 'OK', expected: { answer: 'pass' } },
      { name: 'experiment', output: 'OK', expected: { answer: 'fail' } },
    ],
    origins: [{
      requirement: 'code', method: 'original', records: [],
      contrasts: [{ criterion: 'answer', hypothesis: 'extra text',
        derivation: 'test the supplied spelling', positive: 1, negative: 2 }],
    }],
  }
  const formal = structuredClone(task)
  const shared = structuredClone(task)
  const record = await prepareGrading(task, ctx)
  assert.equal(record.status, 'validated')
  assert.deepEqual(record.checks.map(c => [c.exploratory, c.passed]), [[undefined, true], [true, true], [true, false]])
  assert.equal(record.checks[2].actual.answer, 'pass')
  assert.equal((await evaluateAnswers(task, ['original'], ctx))[0].status, 'fail')
  delete task.review!.origins![0].contrasts
  await assert.rejects(prepareGrading(task, ctx), /锁定/)
  await assert.rejects(evaluateAnswers(task, ['original'], ctx), /固定/)
  formal.check.scoring!.tests![0].expected.answer = 'fail'
  assert.equal((await prepareGrading(formal, ctx)).status, 'invalid')
  delete shared.review!.origins![0].contrasts
  assert.equal((await prepareGrading(shared, ctx)).status, 'invalid')
})

test('optional model errors remain observable and a script can be run without controls', async () => {
  const task = row({ criteria: [{ id: 'answer', requirement: 'code', kind: 'model', expected: 'OK' }] })
  task.review = {
    status: 'accept', reason: 'reviewed', covers: ['code'],
    controls: [
      { name: 'positive', output: 'OK', expected: { answer: 'pass' } },
      { name: 'negative', output: 'bad', expected: { answer: 'fail' } },
    ],
    origins: [{
      requirement: 'code', method: 'original', records: [],
      contrasts: [{ criterion: 'answer', hypothesis: 'extra text',
        derivation: 'test the supplied spelling', positive: 1, negative: 2 }],
    }],
  }
  const script = structuredClone(task)
  const record = await prepareGrading(task, { ...ctx, grade: async () => { throw Error('private error') } })
  assert.equal(record.status, 'validated')
  assert.equal(record.checks.length, 2)
  assert.ok(record.checks.every(c => c.exploratory && !c.passed && c.reason))
  assert.doesNotMatch(JSON.stringify(record), /private error/)
  script.check.scoring = {
    criteria: [{ id: 'answer', requirement: 'code', kind: 'python', script: 'check' }],
    scripts: { check: 'def grade(task, answer, params): return {}' },
  }
  delete script.review
  const ready = await prepareGrading(script, ctx)
  assert.equal(ready.status, 'validated', ready.reason)
  assert.deepEqual(ready.checks, [])
  assert.equal(script.candidateVerdict, undefined)
})

test('mixed criteria run only the control under test and retain pre-dispute model findings', async () => {
  const task = row({
    criteria: [
      {
        id: 'updated',
        requirement: 'correct value',
        kind: 'csv',
        path: 'data.csv',
        expected: 'id,value\nA,1',
        key: 'id',
        absoluteTolerance: 0,
      },
      { id: 'reason', requirement: 'explanation', kind: 'model', expected: 'justify choice' },
    ],
    tests: [
      { name: 'equivalence', artifacts: { 'data.csv': 'id,value\nA,1.0' }, expected: { updated: 'pass' } },
    ],
  })
  task.check.fileTask = { inputs: {}, outputs: { 'data.csv': 'id,value\nA,1' } }
  const record = await prepareGrading(task, ctx)
  assert.equal(record.status, 'validated', record.reason)
  task.original!.artifacts = {}
  task.candidate!.artifacts = { 'data.csv': 'id,value\nA,1.0' }
  task.candidate!.extraArtifactCount = 1
  let calls = 0
  const scores = await evaluateAnswers(task, ['original', 'candidate'], {
    ...ctx,
    grade: async ({ check, outputs, target }) => {
      calls++
      assert.deepEqual(target, { kind: 'reply' })
      assert.deepEqual(outputs, ['before', 'after'])
      assert.deepEqual(check.requirements, ['explanation'])
      assert.doesNotMatch(JSON.stringify(check), /data.csv|private reference|equivalence/)
      return outputs.map(() => ({
        status: 'uncertain',
        reason: 'questionable criterion',
        invalidCriterion: 'disputed reference',
        initialFindings: [{ status: 'pass', reason: 'original judgment', requirement: 'explanation' }],
      }))
    },
  })
  assert.equal(calls, 1)
  assert.deepEqual(
    scores[0].findings?.map((f) => [f.id, f.status]),
    [
      ['updated', 'fail'],
      ['reason', 'uncertain'],
      ['@delivery', 'fail'],
    ],
  )
  assert.deepEqual(
    scores[1].findings?.map((f) => f.status),
    ['pass', 'uncertain', 'fail'],
  )
  assert.equal(scores[1].initialFindings?.find((f) => f.id === 'reason')?.status, 'pass')
  assert.equal(scores[1].status, 'fail')
})

test('custom comparisons preserve declared file constraints and reject undeclared targets', async () => {
  const task = row({
    criteria: [{ id: 'message', requirement: 'explanation', kind: 'text', expected: 'after' }],
  })
  task.check.fileTask = {
    inputs: {},
    outputs: { 'data.json': '{"a":1}' },
    evaluators: { 'data.json': { kind: 'json' } },
  }
  task.candidate!.artifacts = { 'data.json': '{"a":2}' }
  await prepareGrading(task, ctx)
  const [result] = await evaluateAnswers(task, ['candidate'], ctx)
  assert.equal(result.findings?.find((f) => f.id === '@file:data.json')?.status, 'fail')
  assert.equal(result.status, 'fail')
  const invalid = row({
    criteria: [{ id: 'bad', requirement: 'r', kind: 'text', expected: 'x', path: 'missing' }],
  })
  assert.equal((await prepareGrading(invalid, ctx)).status, 'invalid')
  assert.throws(() =>
    readScoring({ criteria: [{ id: 'bad', requirement: 'r', kind: 'text', expected: 'x', trace: true }] }),
  )
})

const code = `import json
def grade(task, answer, params):
    entries = json.loads(task["prompt"])
    supplied = json.loads(answer["output"])
    keys = set(k for k, _ in entries)
    missing = len(keys - supplied.keys())
    ambiguous = any(len({v for k, v in entries if k == key}) > 1 for key in supplied)
    valid = all((k,v) in map(tuple,entries) for k,v in supplied.items())
    return {"keys":{"status":"fail" if missing else "pass","reason":"compare the distinct input keys","evidence":str(missing)+" missing","value":missing},
            "tie":{"status":"clarify" if ambiguous else ("pass" if valid else "fail"),"reason":"conflicting tied values" if ambiguous else "compare values","evidence":"same key and priority"}}`
const scriptPlan: ScoringPlan = {
  criteria: [
    {
      id: 'keys',
      kind: 'python',
      script: 'validate',
      requirement: 'keep keys',
      metric: { name: 'omissions', unit: 'records', direction: 'lower' },
    },
    { id: 'tie', kind: 'python', script: 'validate', requirement: 'keep correct values' },
  ],
  scripts: { validate: code },
  tests: [
    {
      name: 'complete',
      output: '{"a":1,"b":2}',
      expected: { keys: 'pass', tie: 'pass' },
      values: { keys: 0 },
    },
    { name: 'incomplete', output: '{"a":0}', expected: { keys: 'fail', tie: 'fail' }, values: { keys: 1 } },
  ],
}
test(
  'controls block broken scripts, incorrect metrics and constant graders before grading',
  native,
  async () => {
    for (const variant of ['bug', 'constant', 'metric']) {
      const task = row(structuredClone(scriptPlan))
      task.check.prompt = '[["a",1],["b",2]]'
      const plan = task.check.scoring!
      if (variant === 'metric') plan.tests![0].values!.keys = 3
      else
        plan.scripts!.validate =
          variant === 'bug'
            ? 'raise RuntimeError("do not leak")'
            : code.replace('if missing else', 'if False else')
      const record = await prepareGrading(task, ctx)
      assert.equal(record.status, variant === 'bug' ? 'error' : 'invalid')
      assert.doesNotMatch(JSON.stringify(record), /do not leak/)
      assert.ok(record.checks.some((t) => !t.passed))
      await assert.rejects(evaluateAnswers(task, ['original'], ctx), /固定/)
    }
  },
)

test('a missing record and an undefined tie-break remain separate findings', native, async () => {
  const plan = structuredClone(scriptPlan)
  plan.tests = [
    {
      name: 'all keys',
      output: '{"a":1,"b":2}',
      expected: { keys: 'pass', tie: 'clarify' },
      values: { keys: 0 },
    },
    { name: 'missing', output: '{"a":1}', expected: { keys: 'fail', tie: 'pass' }, values: { keys: 1 } },
    { name: 'wrong', output: '{"a":3}', expected: { keys: 'fail', tie: 'fail' } },
  ]
  const task = row(plan)
  task.check.prompt = '[["a",1],["b",2],["b",3]]'
  task.original = answer('{"b":2}')
  task.candidate = answer('{"a":1,"b":3}')
  const record = await prepareGrading(task, ctx)
  assert.equal(record.status, 'validated', record.reason)
  ;[task.originalVerdict, task.candidateVerdict] = await evaluateAnswers(task, ['original', 'candidate'], ctx)
  assert.equal(effectiveStatus(task, 'original', 'keep keys'), 'fail')
  assert.equal(effectiveStatus(task, 'candidate', 'keep keys'), 'pass')
  assert.equal(task.originalVerdict.findings?.[0].metric?.value, 1)
  assert.equal(task.candidateVerdict.findings?.[1].outcome, 'clarify')
  assert.equal(effectiveStatus(task, 'candidate'), 'uncertain')
})

test('a Python file check replaces the implicit comparator on just its declared path', native, async () => {
  const task = row({
    criteria: [{ id: 'total', kind: 'python', requirement: 'amount', script: 'read', path: 'total.txt' }],
    scripts: {
      read: `def grade(task, answer, params):
    raw = answer["artifacts"].get("total.txt")
    if raw == "unknown":
        status = "not_applicable"
    else:
        status = "pass" if raw and float(raw)==18 else "fail"
    return {"total":{"status":status,"reason":"match amount","evidence":"numeric value"}}`,
    },
    tests: [
      { name: 'Equivalent', artifacts: { 'total.txt': '18.0' }, expected: { total: 'pass' } },
      { name: 'Incorrect', artifacts: { 'total.txt': '17.0' }, expected: { total: 'fail' } },
    ],
  })
  task.check.fileTask = { inputs: {}, outputs: { 'total.txt': '18', 'currency.txt': 'EUR' } }
  task.original!.artifacts = { 'total.txt': '18.00', 'currency.txt': 'USD' }
  task.candidate!.artifacts = { 'total.txt': '18.00', 'currency.txt': 'EUR' }
  const result = await prepareGrading(task, ctx)
  assert.equal(result.status, 'validated', result.reason)
  const [before, after] = await evaluateAnswers(task, ['original', 'candidate'], ctx)
  assert.deepEqual(
    before.findings?.map((f) => [f.id, f.status]),
    [
      ['total', 'pass'],
      ['@file:currency.txt', 'fail'],
      ['@delivery', 'pass'],
    ],
  )
  assert.equal(after.status, 'pass')
  const notApplicable = row(task.check.scoring!)
  notApplicable.check.fileTask = { inputs: {}, outputs: { 'total.txt': '18' } }
  notApplicable.candidate!.artifacts = { 'total.txt': 'unknown' }
  await prepareGrading(notApplicable, ctx)
  ;[notApplicable.candidateVerdict] = await evaluateAnswers(notApplicable, ['candidate'], ctx)
  assert.equal(notApplicable.candidateVerdict.status, 'uncertain')
  assert.notEqual(effectiveStatus(notApplicable, 'candidate'), 'pass')
})

test('multi-part grading reports positions without disclosing private controls or replaying cached work', async () => {
  const messages: string[] = []
  const task = row({
    criteria: ['A', 'B'].map(id => ({ id, kind: 'model', expected: 'hidden', requirement: 'private ' + id })),
    tests: ['one', 'two'].map(name => ({ name, output: 'hidden sample', expected: { A: 'pass', B: 'pass' } })),
  })
  const grading: GradingContext = {
    ...ctx, gradingProgress: message => messages.push(message),
    grade: async ({ outputs }) => outputs.map(() => ({ status: 'pass', reason: 'private finding' })),
  }
  const record = await prepareGrading(task, grading)
  assert.equal(record.status, 'validated', record.reason)
  const parts = ['正在核对模型评分项（1/2）', '正在核对模型评分项（2/2）']
  assert.deepEqual(messages, ['正在验证评分样例（1/2）', ...parts, '正在验证评分样例（2/2）', ...parts])
  messages.length = 0
  await prepareGrading(task, grading)
  assert.deepEqual(messages, [])
  await evaluateAnswers(task, ['candidate'], grading)
  assert.deepEqual(messages, parts)
})

test('file judgments name the visible artifact and leave whole-submission checks to the host', async () => {
  const requirement = 'Deliver a.txt and b.txt'
  const task = row({
    criteria: [{ id: 'local', kind: 'model', path: 'a.txt', expected: 'first value', requirement }],
    tests: [{ name: 'projection', artifacts: { 'a.txt': 'A' }, expected: { local: 'pass' } }],
  })
  task.check.fileTask = { inputs: {}, outputs: { 'a.txt': 'A', 'b.txt': 'private sibling' } }
  task.original!.artifacts = { 'a.txt': 'A' }
  task.candidate!.artifacts = { ...task.check.fileTask.outputs }
  const seen: string[] = []
  const grading: GradingContext = { ...ctx, grade: input => grade(input, async ({ context }) => {
    const target = { kind: 'artifact', path: 'a.txt' }
    assert.partialDeepStrictEqual(context, { target, sourceRequirement: requirement })
    const visible = context as { requirements: string[]; answers: { id: string; text: string }[] }
    assert.ok(!visible.requirements.includes(requirement))
    assert.doesNotMatch(JSON.stringify(context), /private sibling/)
    seen.push(visible.answers[0].text)
    return { verdicts: visible.answers.map(({ id }) =>
      ({ id, requirement: 1, status: 'pass', lines: [1], reason: 'present' })) }
  }) }
  const record = await prepareGrading(task, grading)
  assert.equal(record.status, 'validated', record.reason)
  const [missing, full] = await evaluateAnswers(task, ['original', 'candidate'], grading)
  assert.equal(seen.length, 2)
  assert.equal(missing.status, 'fail')
  assert.equal(full.status, 'pass', full.reason)
  assert.equal(missing.findings?.find(f => f.id === 'local')?.status, 'pass')
  assert.equal(missing.findings?.find(f => f.id === '@delivery')?.status, 'fail')
})
