import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Check } from '../contract.ts'
import type { Control, ScoringPlan } from '../src/evaluation/types.ts'
import { prepareGrading } from '../src/evaluation/engine.ts'
import { createFileProbe, reviewFileProbe } from '../src/file-probes.ts'
import { createTask, reviewTask } from '../src/task-review.ts'
import { reviewedCheck } from '../src/protocol.ts'
import { SubmissionIssue } from '../src/planner.ts'

const request = {
  model: { model: 'fixture', apiKey: 'fixture', baseUrl: 'https://fixture.invalid' },
  signal: new AbortController().signal,
  goal: '把每行数字原样列出，不重复，不漏行。允许按任意顺序列出。',
  purpose: '检查完整性',
  previous: ['3\n4'],
  userProvided: false,
}
const check: Check = {
  prompt: '1\n2',
  label: '逐行列出',
  purpose: request.purpose,
  expected: '1\n2',
  match: 'rubric',
}
const accepted = {
  evidence: 'accept',
  prompt: 'accept',
  information: 'accept',
  independence: 'accept',
  answer: 'accept',
  format: 'accept',
}
const source = `def grade(task, answer, params):
    actual = answer['output'].splitlines()
    required = task['prompt'].splitlines()
    ok = sorted(actual) == sorted(required)
    return {k: dict(status='pass' if ok else 'fail', reason='逐项比对', evidence=str(actual)) for k in task['criteria']}`
const scoring: ScoringPlan = {
  criteria: [{ id: 'rows', kind: 'python', script: 'compare', requirement: 'C1' }],
  scripts: { compare: source },
}
const controls: Control[] = [
  { name: '可重排', output: '2\n1', expected: { rows: 'pass' } },
  { name: '行数对但有重复和遗漏', output: '1\n1', expected: { rows: 'fail' } },
]
const prior: ScoringPlan = {
  criteria: [
    { ...scoring.criteria[0], params: { secret: 'old-parameter' } },
    { id: 'old', kind: 'model', requirement: 'C1', expected: 'old-key' },
  ],
  scripts: scoring.scripts,
  tests: [{ name: 'old-control', output: '4\n3', expected: { rows: 'pass' } }],
}

test('a new task explicitly reuses a method without inheriting prior answers or tests', async () => {
  const requirements = [request.goal]
  const created = await createTask(
    { ...request, requirements, reusableScoring: prior },
    async ({ context, tool, instructions }) => {
      if (tool.name === 'submit_input') {
        assert.doesNotMatch(JSON.stringify(context), /requirements|reusableScoring|compare|old-/)
        return { prompt: check.prompt }
      }
      assert.match(instructions, /reusableScoring/)
      assert.partialDeepStrictEqual(context, { requirements, reusableScoring: { scripts: scoring.scripts } })
      assert.doesNotMatch(JSON.stringify(context), /old-key|old-parameter|old-control/)
      assert.match(JSON.stringify(tool.parameters), /"scoring"/)
      return { check: { ...check, scoring: { criteria: scoring.criteria } } }
    },
  )
  assert.deepEqual(created, { ...check, scoring })
  const result = await reviewTask(
    { ...request, requirements, check: { ...created, scoring: { ...scoring, tests: prior.tests } } },
    async ({ context, tool }) => {
      assert.partialDeepStrictEqual(context, { proposedScoring: scoring })
      assert.doesNotMatch(JSON.stringify(context), /old-control/)
      assert.match(JSON.stringify(tool.parameters), /"controls"/)
      return { ...accepted, covers: [1], independentCoverage: [1], novelCoverage: [], controls }
    },
  )
  assert.deepEqual(result.controls, controls)
  assert.deepEqual(result.covers, requirements)
  assert.equal(result.scoring, undefined)
  assert.deepEqual(reviewedCheck(created, result, false).scoring, scoring)
})

test('reusing a script restores only the modules of the referenced criterion', async () => {
  const modules = { lists: 'def ordered(rows): return sorted(rows)' }
  const reusableScoring: ScoringPlan = {
    criteria: [
      { ...scoring.criteria[0], modules },
      { ...scoring.criteria[0], id: 'other', script: 'other', modules: { other: 'unused = True' } },
    ],
    scripts: { compare: source.replaceAll('sorted(', "evaluators['lists'].ordered("), other: source },
  }
  const create = (plan: ScoringPlan) =>
    createTask({ ...request, reusableScoring, resumeInput: { prompt: check.prompt } }, async () => ({
      check: { ...check, scoring: plan },
    }))
  const reused = await create({ criteria: scoring.criteria })
  assert.deepEqual(reused.scoring, {
    criteria: [{ ...scoring.criteria[0], modules }],
    scripts: { compare: reusableScoring.scripts!.compare },
  })
  assert.deepEqual((await create(scoring)).scoring, scoring)
})

test(
  'the reviewer controls catch a scorer that accepts equal row counts despite a missing record',
  {
    skip: process.env.HG_BWRAP_BIN || process.env.HG_CODEX_BIN ? false : 'Requires Bubblewrap',
  },
  async (t) => {
    const ctx = {
      model: request.model,
      signal: t.signal,
      grade: async () => assert.fail('The scripted method must not call a model'),
    }
    async function validate(script: string) {
      const draft = { ...check, scoring: { ...scoring, scripts: { compare: script } } }
      const review = await reviewTask({ ...request, check: draft }, async () => ({ ...accepted, controls }))
      return prepareGrading(
        {
          source: 'agent',
          kind: 'validation',
          review,
          check: reviewedCheck(draft, review, false),
        },
        ctx,
      )
    }
    const good = await validate(source)
    assert.equal(good.status, 'validated', good.reason)
    assert.ok(good.checks.every((item) => item.passed))
    const bad = await validate(source.replaceAll('sorted(', 'len('))
    assert.equal(bad.status, 'invalid', bad.reason)
    assert.deepEqual(
      bad.checks.map((item) => item.passed),
      [true, false],
    )
  },
)

test('an independent reviewer can supply a plan, but cannot use author tests as independent evidence', async () => {
  const result = await reviewTask({ ...request, check }, async () => ({ ...accepted, scoring, controls }))
  assert.deepEqual(reviewedCheck(check, result, false).scoring, scoring)
  const proposed = { ...check, scoring: { ...scoring, tests: controls } }
  for (const invalid of [
    undefined,
    [],
    [controls[0]],
    [controls[1]],
    [...controls, { name: 'unknown', output: '1', expected: { other: 'pass' } }],
    [...controls, { name: 'bad status', output: '1', expected: { rows: 'ok' } }],
  ]) {
    await assert.rejects(
      reviewTask({ ...request, check: proposed }, async () => ({ ...accepted, controls: invalid })),
      SubmissionIssue,
    )
  }
  await assert.rejects(
    reviewTask({ ...request, check }, async () => ({
      ...accepted,
      scoring: { ...scoring, criteria: [...scoring.criteria, { ...scoring.criteria[0], id: 'duplicates' }] },
      controls,
    })),
    SubmissionIssue,
  )
  const builtin = await reviewTask({ ...request, check }, async () => ({
    ...accepted,
    controls: [{ name: '漏行', output: '1', expected: { Q1: 'fail' } }],
  }))
  assert.equal(builtin.controls?.[0].expected.Q1, 'fail')
  assert.equal(reviewedCheck(check, builtin, false).scoring, undefined)
})

test('a text criterion cannot bypass the literal basis rule or override a user-specified method', async () => {
  const exact: ScoringPlan = {
    criteria: [{ id: 'literal', kind: 'text', expected: check.expected, requirement: 'R1' }],
  }
  const proposed = { ...request, check: { ...check, scoring: exact } }
  await assert.rejects(
    reviewTask(proposed, async () => accepted),
    /逐字判据/,
  )
  const corrected = await reviewTask(proposed, async () => ({ ...accepted, scoring, controls }))
  assert.deepEqual(reviewedCheck(proposed.check, corrected, false).scoring, scoring)
  const literalBasis = '须逐字一致。'
  const approved = await reviewTask({ ...proposed, goal: literalBasis }, async ({ tool }) => {
    assert.ok(Object.hasOwn(tool.parameters.properties as object, 'literalBasis'))
    return { ...accepted, literalBasis }
  })
  assert.equal(approved.literalBasis, literalBasis)
  const user = { ...proposed, userProvided: true }
  await assert.rejects(
    reviewTask(user, async ({ tool }) => {
      assert.ok(!Object.hasOwn(tool.parameters.properties as object, 'scoring'))
      return { ...accepted, scoring, controls }
    }),
    SubmissionIssue,
  )
  assert.deepEqual(reviewedCheck(user.check, corrected, true).scoring, exact)
})

test('file probes keep scripts and controls out of the input conversation and preserve file contracts', async () => {
  const previous = [{ prompt: '请逐行列出', inputs: { 'in.txt': '3\n4' }, outputs: ['out.txt'] }]
  const inputs = { 'in.txt': check.prompt }
  const outputs = { 'out.txt': check.expected }
  const fileScoring = {
    ...scoring,
    scripts: {
      compare: source
        .replace("answer['output']", "answer['artifacts']['out.txt']")
        .replace("task['prompt']", "task['inputs']['in.txt']"),
    },
  }
  const input = { ...request, previous, reusableScoring: fileScoring }
  const created = await createFileProbe(input, async ({ tool, context }) => {
    if (tool.name === 'submit_file_inputs') {
      assert.doesNotMatch(JSON.stringify({ tool, context }), /scoring|compare|controls|reusableScoring/)
      return { inputs }
    }
    assert.match(JSON.stringify(tool.parameters), /"scoring"/)
    assert.partialDeepStrictEqual(context, { reusableScoring: fileScoring })
    return { outputs, scoring: { criteria: scoring.criteria } }
  })
  assert.deepEqual(created.scoring, fileScoring)
  const samples = controls.map(({ output, ...entry }) => ({ ...entry, artifacts: { 'out.txt': output! } }))
  const revised = await reviewFileProbe({ ...input, check: created }, async ({ context, tool }) => {
    assert.partialDeepStrictEqual(context, { proposedScoring: fileScoring })
    assert.match(JSON.stringify(tool.parameters), /"controls"/)
    return { ...accepted, scoring: { criteria: scoring.criteria }, controls: samples }
  })
  assert.deepEqual(revised.controls, samples)
  assert.deepEqual(revised.scoring, fileScoring)
  const file = reviewedCheck(created, revised, false)
  assert.equal(file.match, 'exact')
  assert.deepEqual(file.fileTask, { inputs, outputs })
  await assert.rejects(
    reviewFileProbe({ ...input, check: created }, async () => accepted),
    SubmissionIssue,
  )
})
