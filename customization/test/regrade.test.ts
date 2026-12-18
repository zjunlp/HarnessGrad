import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { Comparison, Run, Verdict } from '../contract.ts'
import { recordResults, workspace } from '../src/acceptance-evidence.ts'
import { challengeTool } from '../src/challenge.ts'
import { effectiveStatus } from '../src/assessment-score.ts'
import { grade as builtin, summarizeFindings } from '../src/checks.ts'
import { sameCheck } from '../src/evidence-overlap.ts'
import { currentGrading, evaluateAnswers, prepareGrading } from '../src/evaluation/engine.ts'
import { EnvironmentIntegrityError, runWorkspace } from '../src/environments/index.ts'
import { sha256 } from '../src/environments/store.ts'
import { digest } from '../src/execution.ts'
import { regradeSavedComparison } from '../src/evaluation/regrade.ts'
import type { ScoringPlan } from '../src/evaluation/types.ts'
import { SubmissionIssue } from '../src/planner.ts'

const model = { model: 'offline', apiKey: 'fixture-secret', baseUrl: 'https://example.invalid' }
const reason = 'Verify application of the recorded requirement.'
const request = (signal: AbortSignal) => ({ signal, model })
const grade: typeof builtin = (input) => builtin(input, async () => assert.fail('no language model'))
const expected = '009'
function sample() {
  const row: Comparison = {
    kind: 'development',
    source: 'user',
    check: { prompt: 'Read 009', expected, match: 'exact', label: 'id', purpose: 'preserve digits' },
    original: { output: '9', skillRead: false, durationMs: 77 },
    candidate: {
      output: expected,
      skillRead: true,
      durationMs: 15,
      commands: [{ command: 'private-command', exitCode: 0 }],
      executions: [{ kind: 'python', status: 'succeeded', component: 'private-component', entry: 'entry' }],
    },
    originalVerdict: { status: 'pass', reason: 'old result' },
    candidateVerdict: { status: 'fail', reason: 'old result' },
  }
  const run: Run = {
    id: 'fixture',
    title: 'fixture',
    goal: 'Preserve digits.\nUse the supplied spelling.',
    stage: 'validating',
    createdAt: 1,
    updatedAt: 1,
    mode: 'offline',
    planner: 'fixture',
    actor: 'fixture',
    harnessVersion: '1',
    activities: [],
    selectedAttempt: 1,
    comparisons: [row],
  }
  const space = workspace(run, false)
  recordResults(run, space)
  return { row, run, space }
}

test('saved public, historical file and installed answers regrade atomically without actor access', async (t) => {
  const ctx = { ...request(t.signal), grade }
  for (const target of ['public', 'history', 'installed']) {
    const { row } = sample()
    if (target !== 'public') {
      row.kind = 'regression'
      row.source = 'history'
      row.check.fileTask = { inputs: {}, outputs: { 'out.txt': expected } }
      row.original!.artifacts = { 'out.txt': '9' }
      row.candidate!.artifacts = { 'out.txt': expected }
      // Identical chat replies do not imply identical delivered files.
      row.original!.output = row.candidate!.output = 'done'
    }
    if (target === 'installed') {
      delete row.original
      delete row.originalVerdict
    }
    const old = structuredClone(row)
    const result = await regradeSavedComparison(row, { reason }, ctx)
    assert.equal(result, row)
    assert.deepEqual(row.original, old.original)
    assert.deepEqual(row.candidate, old.candidate)
    assert.equal(row.candidateVerdict?.status, 'pass')
    assert.equal(row.originalVerdict?.status, target === 'installed' ? undefined : 'fail')
    assert.equal(row.grading?.status, 'validated')
    assert.equal(row.grading?.version, row.candidateVerdict?.version)
    assert.equal(row.revisions?.[0].version, row.grading?.version)
    assert.deepEqual(row.revisions?.[0].original, old.originalVerdict)
    assert.deepEqual(row.revisions?.[0].candidate, old.candidateVerdict)
    await assert.rejects(regradeSavedComparison(row, { reason: 'again' }, ctx), /重复评分/)
    assert.equal(row.revisions?.length, 1)
  }
})

test('new controls must validate before either score can change and prior versions remain archived', async (t) => {
  const { row } = sample()
  const ctx = { ...request(t.signal), grade }
  await prepareGrading(row, ctx)
  const old = structuredClone(row)
  const scoring: ScoringPlan = {
    criteria: [{ id: 'id', requirement: 'digits', kind: 'text', expected }],
    tests: [{ name: 'no loss', output: '9', expected: { id: 'pass' } }],
  }
  await assert.rejects(regradeSavedComparison(row, { reason, scoring }, ctx), /未通过验证/)
  assert.deepEqual(row, old)
  scoring.tests![0].expected.id = 'fail'
  await regradeSavedComparison(row, { reason, scoring }, ctx)
  assert.notEqual(row.grading!.version, old.grading!.version)
  assert.equal(row.revisions![0].grading?.version, old.grading!.version)
  assert.equal(row.originalVerdict!.version, row.candidateVerdict!.version)
  assert.equal(effectiveStatus(row, 'candidate'), 'pass')
  const saved = JSON.stringify(row)
  await assert.rejects(regradeSavedComparison(row, { reason: '' }, ctx), SubmissionIssue)
  await assert.rejects(regradeSavedComparison(row, { reason, scoring }, ctx), /重复评分/)
  assert.equal(JSON.stringify(row), saved)
  const incomplete = { ...row, original: undefined }
  await assert.rejects(regradeSavedComparison(incomplete, { reason }, ctx), /封存/)
})

test('anonymous independent review authorizes one paired regrade of the disputed item only', async (t) => {
  const { run, row, space } = sample()
  row.check.match = 'rubric'
  row.check.requirements = ['spelling', 'digits']
  const prior = (status: Verdict['status']) =>
    summarizeFindings([
      { requirement: 'spelling', status, reason: 'unrelated' },
      { requirement: 'digits', status: 'fail', reason: 'incorrect reading' },
    ])
  row.originalVerdict = prior('fail')
  row.candidateVerdict = prior('pass')
  const raw = structuredClone(row)
  const calls: string[] = []
  const tool = challengeTool(
    run,
    space,
    request(t.signal),
    () => {},
    async ({ context, tool }) => {
      calls.push(tool.name)
      assert.doesNotMatch(
        JSON.stringify(context),
        /candidate|original|private-|durationMs|skillRead|injected/,
      )
      if (tool.name === 'submit_grading_review') {
        const data = context as { answers: { output: string }[] }
        assert.deepEqual(data.answers.map((a) => a.output).sort(), ['009', '9'])
        return {
          decision: 'correct',
          reason: 'The second requirement was misread.',
          ruleLines: [1],
          affected: ['Q2'],
        }
      }
      assert.equal(tool.name, 'submit_grades')
      const { requirements, answers } = context as { requirements: string[]; answers: { id: string }[] }
      assert.deepEqual(requirements, ['digits'])
      assert.equal(answers.length, 2)
      return {
        verdicts: answers.map(({ id }) => ({ id, requirement: 1, lines: [1], status: 'pass', reason })),
      }
    },
  )
  await tool.execute({ comparison: 1, kind: 'grade', reason: 'injected', criterion: 'Q2', inputLines: [1] })
  await tool.execute({ comparison: 1, kind: 'grade', reason: 'another', criterion: 'Q1' })
  assert.deepEqual(calls, ['submit_grading_review', 'submit_grades'])
  assert.equal(row.reassessment?.outcome, 'confirmed')
  assert.equal(row.revisions?.[0].dispute?.reason, 'injected')
  assert.equal(row.revisions?.[0].basis, 'Preserve digits.')
  assert.equal(row.revisions?.[0].status, 'applied')
  assert.deepEqual(row.revisions?.[0].candidate, raw.candidateVerdict)
  assert.deepEqual(row.originalVerdict!.initialFindings, raw.originalVerdict?.findings)
  assert.equal(row.originalVerdict?.status, 'fail')
  assert.equal(row.candidateVerdict?.status, 'pass')
  assert.equal(effectiveStatus(row, 'original', 'spelling'), 'fail')
  assert.equal(effectiveStatus(row, 'candidate', 'digits'), 'pass')
  assert.equal(space.proofs[0].status, 'pass')
})

test('an appeal verifies both sealed objects before disclosure and again after the reviewer returns', async (t) => {
  for (const missing of ['before', 'during', 'never']) {
    const { row, run, space } = sample()
    const root = mkdtempSync(join(tmpdir(), 'hg-review-'))
    t.after(() => rmSync(root, { recursive: true, force: true }))
    run.executionHistory = []
    row.executionIds = {}
    const context = { ...request(t.signal), grade, receipts: run.executionHistory }
    await prepareGrading(row, context)
    for (const side of ['original', 'candidate'] as const) {
      const id = 'attempt-' + side
      const { durationMs: _duration, ...body } = row[side]!
      const { receipt } = await runWorkspace(
        {
          root,
          projectId: run.id,
          operationId: id,
          attemptId: id,
          version: 'v1',
          prompt: row.check.prompt,
        },
        () => body,
      )
      row.executionIds[side] = id
      run.executionHistory.push({
        id,
        side,
        status: 'completed',
        task: row.check.prompt,
        revision: 1,
        version: 'v1',
        components: 'demo',
        input: 'prompt',
        environment: 'demo',
        scope: 'development',
        at: 1,
        endedAt: 2,
        answerDigest: digest(row[side]),
        receipt,
      })
    }
    ;[row.originalVerdict, row.candidateVerdict] = await evaluateAnswers(
      row,
      ['original', 'candidate'],
      context,
    )
    const old = structuredClone([row.originalVerdict, row.candidateVerdict])
    const object = join(root, sha256(run.id), 'objects', run.executionHistory[1].receipt!.evidenceDigest)
    if (missing === 'before') rmSync(object)
    let calls = 0
    const tool = challengeTool(
      run,
      space,
      { ...request(t.signal), environmentRoot: root },
      () => {},
      async (input) => {
        calls++
        assert.doesNotMatch(
          JSON.stringify(input.context),
          /hg-review-|answerSha256|executionId|receiptSha256/,
        )
        if (missing === 'during') rmSync(object)
        return { decision: 'correct', reason, ruleLines: [1], affected: ['Q1'] }
      },
    )
    const review = tool.execute({ comparison: 1, kind: 'grade', reason })
    if (missing === 'never') {
      await review
      assert.equal(row.revisions?.[0].status, 'applied')
      assert.equal(row.candidateVerdict.binding?.integrity, 'verified')
    } else {
      await assert.rejects(review, EnvironmentIntegrityError)
      assert.deepEqual([row.originalVerdict, row.candidateVerdict], old)
    }
    assert.equal(calls, missing === 'before' ? 0 : 1)
  }
})

test('unsubstantiated, out-of-scope and upheld disputes cannot trigger another grade', async (t) => {
  for (const decision of [
    { decision: 'upheld', ruleLines: [1] },
    { decision: 'correct', ruleLines: [99], affected: ['Q1'] },
    { decision: 'correct', ruleLines: [1], affected: ['absent'] },
    { decision: 'correct', ruleLines: [1], affected: ['Q1'], code: 'never' },
  ]) {
    const { run, row, space } = sample()
    let calls = 0
    const tool = challengeTool(
      run,
      space,
      request(t.signal),
      () => {},
      async () => {
        calls++
        return { ...decision, reason }
      },
    )
    await assert.rejects(tool.execute({ comparison: 1, kind: 'grade' }), /依据/)
    await assert.rejects(tool.execute({ comparison: 1, kind: 'program', reason }), /脚本/)
    await assert.rejects(tool.execute({ comparison: 1, kind: 'grade', reason, criterion: 'missing' }))
    assert.equal(row.revisions?.length, undefined)
    await tool.execute({ comparison: 1, kind: 'grade', reason })
    await tool.execute({ comparison: 1, kind: 'grade', reason })
    assert.equal(calls, 1)
    assert.equal(row.revisions?.[0]?.status, decision.decision === 'upheld' ? 'upheld' : 'unresolved')
    assert.equal(row.candidateVerdict?.status, 'fail')
    assert.equal(row.originalVerdict?.status, 'pass')
  }
})

test('an interrupted regrade resumes its sealed approval and cannot change dispute scope', async (t) => {
  const { run, row, space } = sample()
  row.check.match = 'rubric'
  const calls: string[] = []
  const tool = challengeTool(
    run,
    space,
    request(t.signal),
    () => {},
    async ({ tool, context }) => {
      calls.push(tool.name)
      if (tool.name === 'submit_grading_review')
        return { decision: 'correct', reason, ruleLines: [1], affected: ['Q1'] }
      if (calls.length === 2) throw new Error('disconnected')
      const answers = (context as { answers: { id: string }[] }).answers
      return { verdicts: answers.map(({ id }) => ({ id, lines: [1], status: 'pass', reason })) }
    },
  )
  await assert.rejects(tool.execute({ comparison: 1, kind: 'grade', reason }), /disconnected/)
  assert.equal(row.reassessment?.pendingGrade, true)
  assert.equal(effectiveStatus(row, 'original'), 'uncertain')
  assert.equal(row.candidateVerdict?.status, 'fail')
  assert.equal(row.originalVerdict?.status, 'pass')
  await tool.execute({ comparison: 1, kind: 'program', reason: 'another' })
  assert.deepEqual(calls, ['submit_grading_review', 'submit_grades', 'submit_grades'])
  assert.equal(row.reassessment?.pendingGrade, undefined)
  assert.equal(row.revisions?.length, 1)
  assert.equal(row.revisions![0].dispute?.kind, 'grade')
  assert.equal(row.revisions![0].status, 'applied')
})

test(
  'a program correction sees no live answers, preserves controls and must pass them before replacement',
  {
    skip: !process.env.HG_BWRAP_BIN && !process.env.HG_CODEX_BIN && 'Requires real Bubblewrap',
  },
  async (t) => {
    for (const valid of [false, true]) {
      const { run, row, space } = sample()
      row.source = 'agent'
      row.original!.output = 'old-live-9'
      row.candidate!.output = 'new-live-009'
      row.check.scoring = {
        criteria: [{ id: 'digits', requirement: 'keep digits', kind: 'python', script: 'check' }],
        scripts: { check: 'def grade(task, answer, params): return {}' },
      }
      row.review = {
        status: 'accept',
        reason,
        controls: [
          { name: 'ok', output: 'ok-009', expected: { digits: 'pass' } },
          { name: 'short', output: 'bad-9', expected: { digits: 'fail' } },
        ],
      }
      const old = structuredClone(row)
      const fixed = [
        'def grade(task, answer, params):',
        valid ? '    ok = answer["output"].endswith(task["prompt"].split()[-1])' : '    ok = True',
        '    return {"digits": {"status":"pass" if ok else "fail","reason":"suffix","evidence":"digits"}}',
      ].join('\n')
      let calls = 0
      const tool = challengeTool(
        run,
        space,
        request(t.signal),
        () => {},
        async ({ context, tool }) => {
          calls++
          assert.equal(tool.name, 'submit_grading_review')
          assert.doesNotMatch(JSON.stringify(context), /old-live|new-live|private-|old result|injected/)
          return { decision: 'correct', ruleLines: [1], reason: 'The checker omits the result.', code: fixed }
        },
      )
      await tool.execute({ comparison: 1, kind: 'program', reason: 'injected', criterion: 'digits' })
      await tool.execute({ comparison: 1, kind: 'program', reason: 'retry' })
      assert.equal(calls, 1)
      assert.equal(row.revisions![0].status, valid ? 'applied' : 'unresolved')
      assert.deepEqual(row.revisions![0].scoring, old.check.scoring)
      assert.deepEqual(row.review.controls, old.review?.controls)
      assert.deepEqual(row.check.scoring?.criteria, old.check.scoring?.criteria)
      if (valid) {
        assert.equal(row.grading?.checks.length, 2)
        assert.equal(row.check.scoring?.scripts?.check, fixed)
        assert.equal(row.originalVerdict?.status, 'fail')
        assert.equal(row.candidateVerdict?.status, 'pass')
      } else {
        assert.deepEqual(row.check, old.check)
        assert.deepEqual(row.originalVerdict, old.originalVerdict)
        assert.deepEqual(row.candidateVerdict, old.candidateVerdict)
      }
    }
  },
)

test('a named grade appeal cannot reroll a sibling model judgment on the same requirement', async (t) => {
  const { run, row, space } = sample()
  row.source = 'history'
  row.kind = 'regression'
  row.check.scoring = {
    criteria: ['one', 'two'].map((id) => ({
      kind: 'model',
      requirement: 'digits',
      expected: 'check ' + id,
      id,
    })),
  }
  const prior = summarizeFindings(
    ['one', 'two'].map((id) => ({
      id,
      kind: 'model',
      requirement: 'digits',
      status: 'fail',
      reason: 'prior ' + id,
    })),
  )
  row.originalVerdict = row.candidateVerdict = prior
  const calls: string[] = []
  const tool = challengeTool(
    run,
    space,
    request(t.signal),
    () => {},
    async ({ tool, context }) => {
      calls.push(tool.name)
      if (tool.name === 'submit_grading_review')
        return { decision: 'correct', ruleLines: [1], reason, affected: ['two'] }
      const { answers, expected } = context as { answers: { id: string }[]; expected: string }
      assert.equal(expected, '[1] check two')
      return {
        verdicts: answers.map(({ id }) => ({ id, lines: [1], requirement: 1, status: 'pass', reason })),
      }
    },
  )
  await tool.execute({ comparison: 1, kind: 'grade', criterion: 'two', reason })
  assert.deepEqual(calls, ['submit_grading_review', 'submit_grades'])
  for (const v of [row.originalVerdict, row.candidateVerdict]) {
    assert.deepEqual(v.findings![0], prior.findings![0])
    assert.equal(v.findings![1].status, 'pass')
    assert.equal(v.status, 'fail')
  }
})

test('a contested answer key must be checked without seeing either side before missing grades can be filled', async (t) => {
  const { run, row, space } = sample()
  row.originalVerdict = { status: 'uncertain', reason, invalidCriterion: 'suspect' }
  const tool = challengeTool(
    run,
    space,
    request(t.signal),
    () => {},
    async () => assert.fail('no review'),
  )
  await assert.rejects(tool.execute({ comparison: 1, kind: 'grade', reason }), /判据争议/)
  assert.equal(row.reassessment, undefined)
})

test('a concurrent appeal cannot open a second review or replace the reason on file', async (t) => {
  const { run, row, space } = sample()
  const waiting = Promise.withResolvers<void>()
  let calls = 0
  const tool = challengeTool(
    run,
    space,
    request(t.signal),
    () => {},
    async () => {
      calls++
      await waiting.promise
      return { decision: 'upheld', reason, ruleLines: [1] }
    },
  )
  const first = tool.execute({ comparison: 1, kind: 'grade', reason })
  const concurrent = tool.execute({ comparison: 1, kind: 'grade', reason: 'alternate' })
  waiting.resolve()
  await first
  await assert.rejects(concurrent, /复核中/)
  assert.equal(row.revisions?.[0].dispute?.reason, reason)
  assert.equal(calls, 1)
})

test('a named key is reviewed blind and only its missing judgments are completed against the actual comparator', async (t) => {
  const { row, run, space } = sample()
  row.kind = 'validation'
  row.source = 'agent'
  row.review = { status: 'accept', reason, covers: ['keep', 'order'] }
  row.check.expected = 'unrelated narrative'
  row.check.scoring = {
    criteria: [
      { id: 'keep-id', requirement: 'keep', kind: 'model', expected },
      { id: 'sort', requirement: 'order', kind: 'model', expected: 'ascending' },
    ],
  }
  const prior = summarizeFindings([
    { id: 'keep-id', requirement: 'keep', status: 'uncertain', reason, invalidCriterion: 'please verify' },
    { id: 'sort', requirement: 'order', status: 'fail', reason: 'still wrong' },
  ])
  row.originalVerdict = row.candidateVerdict = prior
  space.cases.push({ id: 'K', purpose: 'digits', conditionIds: [], comparison: 1, draft: {} })
  const calls: string[] = []
  const tool = challengeTool(
    run,
    space,
    request(t.signal),
    () => {},
    async ({ context, tool }) => {
      calls.push(tool.name)
      if (tool.name === 'submit_derivation') {
        assert.doesNotMatch(JSON.stringify(context), /expected|ascending|still wrong|unrelated narrative/)
        return { ruleLines: [1], lines: [1], result: expected }
      }
      if (tool.name === 'submit_ruling') {
        assert.doesNotMatch(JSON.stringify(context), /private-|still wrong|unrelated narrative/)
        assert.partialDeepStrictEqual(context, { expected: '[1] 009\n[2] ascending' })
        return { outcome: 'confirmed', ruleLines: [1], expectedLines: [1], reason }
      }
      assert.partialDeepStrictEqual(context, { expected: '[1] 009', requirements: ['keep'] })
      const { answers } = context as { answers: { id: string }[] }
      return {
        verdicts: answers.map(({ id }) => ({ id, lines: [1], status: 'pass', requirement: 1, reason })),
      }
    },
  )
  await tool.execute({ comparison: 1 })
  assert.deepEqual(calls, ['submit_derivation', 'submit_ruling', 'submit_grades'])
  assert.equal(row.candidateVerdict?.findings?.[0].status, 'pass')
  assert.equal(row.candidateVerdict?.findings?.[1].status, 'fail')
  assert.equal(row.originalVerdict?.status, 'fail')
  assert.equal(row.check.expected, 'unrelated narrative')
})

test(
  'a failed actual script run cannot replace either grade even when every control passed',
  {
    skip: !process.env.HG_BWRAP_BIN && !process.env.HG_CODEX_BIN && 'Requires real Bubblewrap',
  },
  async (t) => {
    const { row } = sample()
    const saved = structuredClone(row)
    const scoring: ScoringPlan = {
      criteria: [{ id: 'digits', kind: 'python', script: 'compare', requirement: 'preserve digits' }],
      scripts: {
        compare: [
          'def grade(task, answer, params):',
          '    mark, digits = answer["output"].split("-", 1)',
          '    return {"digits": {"status":"pass" if len(digits)==3 else "fail","reason":"width","evidence":"digits"}}',
        ].join('\n'),
      },
      tests: [
        { name: 'complete', output: 'n-009', expected: { digits: 'pass' } },
        { name: 'short', output: 'n-9', expected: { digits: 'fail' } },
      ],
    }
    row.original!.output = saved.original!.output = 'n-9'
    await assert.rejects(
      regradeSavedComparison(row, { reason, scoring }, { ...request(t.signal), grade }),
      /完整结果/,
    )
    assert.deepEqual(row, saved)
  },
)

test('automatic script correction cannot rewrite user-supplied or archived programs', async (t) => {
  for (const source of ['user', 'history'] as const) {
    const { run, row, space } = sample()
    row.source = source
    row.check.scoring = {
      criteria: [{ id: 'code', kind: 'python', requirement: 'keep digits', script: 'check' }],
      scripts: { check: 'def grade(task, answer, params): return {}' },
    }
    const original = structuredClone(row)
    const tool = challengeTool(
      run,
      space,
      request(t.signal),
      () => {},
      async () => assert.fail('no replacement'),
    )
    await assert.rejects(tool.execute({ comparison: 1, kind: 'program', reason }), /不能替换/)
    assert.deepEqual(row, original)
  }
})

test(
  'approved program fixes atomically regrade sealed repeats and preserve their identities on restart',
  { skip: !process.env.HG_BWRAP_BIN && !process.env.HG_CODEX_BIN && 'Requires real Bubblewrap' },
  async (t) => {
    const script = (suffix: string, error = false) =>
      [
        'def grade(task, answer, params):',
        '    raw = answer["output"]',
        ...(error ? ['    if raw.startswith("tail"): raise ValueError()'] : []),
        '    ok = raw.endswith("' + suffix + '")',
        '    return {"digits":{"status":"pass" if ok else "fail","reason":"width","evidence":"digits"}}',
      ].join('\n')
    const { row, run } = sample()
    row.source = 'agent'
    row.kind = 'validation'
    row.check.scoring = {
      criteria: [
        { id: 'digits', kind: 'python', script: 'check', requirement: 'keep digits' },
        { id: 'other', kind: 'model', expected: 'reader check', requirement: 'other' },
      ],
      scripts: { check: script('9') },
    }
    row.review = {
      status: 'accept',
      reason,
      controls: [
        { name: 'ok', output: 'ok-009', expected: { digits: 'pass' } },
        { name: 'wrong', output: 'bad-8', expected: { digits: 'fail' } },
      ],
    }
    run.executionHistory = []
    const ctx = {
      ...request(t.signal),
      receipts: run.executionHistory,
      grade: async ({ outputs }: Parameters<typeof builtin>[0]) =>
        outputs.map(() => ({ status: 'pass' as const, reason: 'retained model grade' })),
    }
    await prepareGrading(row, ctx)
    row.repetitions = ['repeat-009', 'tail-9'].map((output) => ({
      kind: row.kind,
      source: row.source,
      check: row.check,
      review: row.review,
      grading: row.grading,
      candidate: { output, skillRead: true, durationMs: 1 },
    }))
    for (const [i, target] of [row, ...row.repetitions].entries()) {
      for (const side of ['original', 'candidate'] as const) {
        const answer = target[side]
        if (!answer) continue
        const id = side + i
        target.executionIds = { ...target.executionIds, [side]: id }
        run.executionHistory.push({
          id,
          side,
          status: 'completed',
          task: 'echo',
          revision: 1,
          version: 'actor',
          scope: row.kind,
          environment: 'offline',
          components: 'fixture',
          input: 'input',
          at: 1,
          endedAt: 2,
          answerDigest: digest(answer),
        })
        const [verdict] = await evaluateAnswers(target, [side], ctx)
        target[side === 'original' ? 'originalVerdict' : 'candidateVerdict'] = verdict
      }
    }
    for (const scenario of ['tail-error', 'tampered', 'ok']) {
      const saved = JSON.parse(JSON.stringify(run)) as Run
      const target = saved.comparisons![0]
      const previous = structuredClone(target)
      let reviews = 0
      const tool = challengeTool(
        saved,
        saved.acceptance!,
        { ...request(t.signal), environmentRoot: tmpdir() },
        () => {},
        async ({ context, tool }) => {
          reviews++
          assert.equal(tool.name, 'submit_grading_review')
          assert.doesNotMatch(
            JSON.stringify(context),
            /tail-9|repeat-009|private-command|retained model grade/,
          )
          return {
            decision: 'correct',
            ruleLines: [1],
            reason,
            code: script('009', scenario === 'tail-error'),
          }
        },
      )
      const review = () => tool.execute({ comparison: 1, kind: 'program', reason, criterion: 'digits' })
      if (scenario === 'tampered') {
        target.repetitions![0].candidate!.output = 'edited'
        await assert.rejects(review(), /回执/)
        assert.equal(reviews, 0)
        continue
      }
      await review()
      assert.equal(reviews, 1)
      if (scenario === 'tail-error') {
        assert.equal(target.reassessment?.outcome, 'unresolved')
        assert.deepEqual(target.repetitions, previous.repetitions)
        assert.deepEqual(target.grading, previous.grading)
        assert.deepEqual(target.originalVerdict, previous.originalVerdict)
        assert.deepEqual(target.candidateVerdict, previous.candidateVerdict)
        continue
      }
      assert.equal(target.reassessment?.outcome, 'confirmed')
      const resumed = JSON.parse(JSON.stringify(target)) as Comparison
      assert.notEqual(resumed.grading!.version, previous.grading!.version)
      assert.deepEqual(
        resumed.repetitions!.map((r) => r.candidateVerdict?.status),
        ['pass', 'fail'],
      )
      for (const [i, repeat] of resumed.repetitions!.entries()) {
        assert.equal(sameCheck(resumed, repeat), true)
        assert.equal(currentGrading(repeat, ctx), true)
        assert.deepEqual(repeat.executionIds, previous.repetitions![i].executionIds)
        assert.deepEqual(repeat.revisions![0].candidate, previous.repetitions![i].candidateVerdict)
        assert.deepEqual(repeat.revisions![0].affected, ['digits'])
        assert.deepEqual(repeat.revisions![0].retained, ['other'])
      }
    }
  },
)
