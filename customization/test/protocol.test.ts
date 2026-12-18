import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Check, Comparison, Run, Verdict } from '../contract.ts'
import { acceptanceCoverage, addConditions, proofIndex, recordResults, workspace } from '../src/acceptance-evidence.ts'
import { conditionTitle } from '../src/acceptance-contract.ts'
import { challengeTool } from '../src/challenge.ts'
import { numbered, readProtocol, reviewedCheck } from '../src/protocol.ts'
import { score } from '../src/assessment-score.ts'
import { replayable } from '../src/trials.ts'
import { resultSummary } from '../src/decision.ts'
import { consoleSnapshot } from '../src/console-snapshot.ts'
import type { Runtime } from '../src/config.ts'
import { designChecks, summarizeFindings } from '../src/checks.ts'

const goal = '保留单号。\r\n状态按下表计算。\r\n已发货为甲。\r\n'
const spec = {
  scenario: 'retained',
  basis: 'inferred',
  information: '日常请求只有订单和原始状态。',
}
const request = { model: { model: 'synthetic', apiKey: 'fixture-key', baseUrl: 'https://test.invalid' } }
const title = '订单号'
const key = { source: 'goal', first: 1, last: 1, comparison: title }
const mapping = { source: 'goal', first: 2, last: 3, comparison: '状态' }
const protocol = readProtocol({ ...spec, requirements: [key, key, mapping] }, goal)
const check: Check = {
  label: 'label',
  purpose: 'purpose',
  prompt: 'private task',
  expected: '009 乙',
  match: 'exact',
  protocol,
}

test('the service extracts numbered original passages including CRLF and assigns stable IDs', () => {
  assert.equal(numbered('A\n\nC'), '[1] A\n[2] \n[3] C')
  assert.deepEqual(
    protocol.requirements.map(({ id, quote }) => [id, quote]),
    [
      ['R1', '保留单号。'],
      ['R2', '状态按下表计算。\r\n已发货为甲。'],
    ],
  )
  for (const invalid of [
    { first: 0 },
    { last: 5 },
    { first: 1.5 },
    { first: 2 },
    { source: 'reference' },
    { first: 4, last: 4 },
    { source: 'history' },
    { comparison: ' ' },
  ])
    assert.throws(() => readProtocol({ ...spec, requirements: [{ ...key, ...invalid }] }, goal))
  const ref = readProtocol({ ...spec, requirements: [{ ...key, source: 'reference' }] }, goal, '清单')
  assert.equal(ref.requirements[0].quote, '清单')
})

test('a claim about day-to-day inputs requires a source or is reported as an inference', () => {
  const input = { ...spec, basis: 'explicit', requirements: [key] }
  assert.equal(readProtocol(input, goal).basis, 'inferred')
  const scenarioEvidence = { source: 'reference', first: 1, last: 1 }
  assert.equal(readProtocol({ ...input, scenarioEvidence }, goal).basis, 'inferred')
  const reference = '每次只提供订单。'
  const confirmed = readProtocol({ ...input, scenarioEvidence }, goal, reference)
  assert.equal(confirmed.basis, 'explicit')
  assert.deepEqual(confirmed.scenarioEvidence, { source: 'reference', quote: reference })
})

test('user-authorized reference requirements retain stable links across registration order and revisions', () => {
  const authorityQuote = '按所附手册分派工单。'
  const quote = '退款归 RF 组。'
  const other = '物流归 LT 组。'
  const input = { goal: authorityQuote, reference: quote + '\n' + other }
  const rule = { ...key, source: 'reference', authorityQuote }
  const requirement = readProtocol({ ...spec, requirements: [rule] }, input.goal, input.reference).requirements[0]
  const run = { id: 'rev1', projectId: 'project', ...input } as Run
  const space = workspace(run, false)
  const item = { source: 'reference', authorityQuote, kind: 'behavior', description: '正确派单', method: '核对' }
  const [logistics, refund] = addConditions(run, space, [
    { ...item, requirement: other }, { ...item, requirement: quote },
  ])
  assert.match(refund.requirementId!, /^[a-f0-9]{64}$/)
  assert.notEqual(refund.requirementId, logistics.requirementId)
  assert.equal(refund.requirementId, requirement.requirementId)
  assert.equal(refund.requirementVersion, requirement.requirementVersion)
  assert.deepEqual(acceptanceCoverage(run, space).map((row) => [row.source, row.requirementId]), [
    ['reference', logistics.requirementId], ['reference', refund.requirementId],
  ])
  const revised = { ...run, id: 'rev2', acceptance: undefined, reference: '修订版\n' + input.reference }
  const [next] = addConditions(revised, workspace(revised, false), [
    { ...item, requirement: quote, method: '逐项核算', description: '退款派单' },
  ])
  assert.notEqual(next.id, refund.id)
  assert.equal(next.requirementId, refund.requirementId)
  assert.notEqual(next.requirementVersion, refund.requirementVersion)
  assert.equal(space.conditions[1].requirementVersion, requirement.requirementVersion)
})

test('advisory material and research cannot silently become required acceptance conditions', () => {
  const run = { id: 'x', goal: '工单分派。资料仅供参考。', reference: '退款归 RF 组。' } as Run
  const space = workspace(run, false)
  const item = { source: 'reference', requirement: run.reference, kind: 'behavior', description: '退款', method: '核对' }
  assert.throws(() => addConditions(run, space, [item]), /authorityQuote/)
  assert.throws(() => addConditions(run, space, [{ ...item, authorityQuote: '按附件执行。' }]), /authorityQuote/)
  assert.throws(() => addConditions(run, space, [{ ...item, authorityQuote: '。' }]), /authorityQuote/)
  assert.throws(() => addConditions(run, space, [{ ...item, source: 'research' }]), /出处/)
  assert.throws(() => addConditions(run, space, [{ ...item, requirement: '未授权网页中的条款' }]), /原文/)
  assert.deepEqual(addConditions(run, space, [{ ...item, scope: 'diagnostic' }]), [])
  assert.equal(space.conditions.length, 0)
  assert.equal(space.notes.length, 1)
  const advisory = readProtocol({ ...spec, requirements: [{ ...key, source: 'reference' }] }, run.goal, run.reference)
  assert.equal(advisory.requirements[0].authorityQuote, undefined)
  assert.throws(() => readProtocol({
    ...spec, requirements: [{ ...key, source: 'reference', authorityQuote: '按附件执行。' }],
  }, run.goal, run.reference), /授权/)
})

test('identical wording in two sources does not merge conditions or their evidence', () => {
  const authorityQuote = '按附件执行。'
  const requirement = '保留顺序。'
  const run = { id: 'x', goal: authorityQuote + requirement, reference: requirement } as Run
  const space = workspace(run, false)
  const item = { requirement, description: '顺序', kind: 'behavior', method: '核对' }
  const [a, b] = addConditions(run, space, [item, { ...item, source: 'reference', authorityQuote }])
  assert.notEqual(conditionTitle(a), conditionTitle(b))
  assert.notEqual(a.requirementId, b.requirementId)
  assert.deepEqual(acceptanceCoverage(run, space).map((c) => c.source), ['goal', 'reference'])
})

test('only a user choice or verified literal basis can lock a text check to exact equality', () => {
  const review = { status: 'accept' as const, reason: 'checked', covers: [title] }
  const soft = reviewedCheck(check, review, false)
  assert.equal(soft.match, 'rubric')
  assert.equal(soft.requestedMatch, 'exact')
  assert.deepEqual(soft.requirements, [title])
  assert.equal(reviewedCheck(check, review, true).match, 'exact')
  assert.equal(reviewedCheck(check, { ...review, literalBasis: 'output exactly' }, false).match, 'exact')
  assert.equal(check.match, 'exact')
})

test('research can inform a trial but cannot be quoted as an extra user requirement', async (t) => {
  const input = {
    ...request,
    signal: t.signal,
    goal,
    reference: '用户附注',
    research: '外部说明',
    developmentOnly: true,
  }
  await assert.rejects(
    designChecks(input, async ({ context }) => {
      assert.partialDeepStrictEqual(context, { reference: '[1] 用户附注', research: '外部说明' })
      return {
        criteria: [title],
        development: check,
        protocol: { ...spec, requirements: [{ ...key, first: 2, last: 2, source: 'reference' }] },
      }
    }),
    /有效的非空原文行/,
  )
})

function sample() {
  const run: Run = {
    id: 'sample',
    title: 'order',
    goal,
    stage: 'validating',
    createdAt: 1,
    updatedAt: 1,
    mode: 'offline',
    planner: 'fixture',
    actor: 'fixture',
    harnessVersion: '1',
    activities: [],
    selectedAttempt: 1,
    comparisons: [],
    protocol,
  }
  const space = workspace(run, false)
  const covers = addConditions(
    run,
    space,
    ['保留单号', '状态按下表计算'].map((requirement) => ({
      requirement,
      kind: 'behavior',
      description: '检查',
      method: '比对',
    })),
  ).map(conditionTitle)
  function verdict(first: Verdict['status'], second: Verdict['status']) {
    return summarizeFindings([
      { requirement: covers[0], status: first, reason: '编号' },
      { requirement: covers[1], status: second, reason: '状态' },
    ])
  }
  const row: Comparison = {
    kind: 'validation',
    source: 'agent',
    check: { ...check, requirements: covers, match: 'rubric' },
    review: { status: 'accept', reason: 'checked', covers, independentCoverage: covers },
    original: { output: 'OLD 乙', skillRead: false, durationMs: 1 },
    candidate: { output: 'NEW 甲', skillRead: true, durationMs: 1 },
    originalVerdict: verdict('fail', 'pass'),
    candidateVerdict: verdict('fail', 'fail'),
  }
  run.comparisons!.push(row)
  space.cases.push({ id: 'T1', purpose: '校验', conditionIds: ['C1', 'C2'], comparison: 1, draft: {} })
  recordResults(run, space)
  return { run, row, space, covers, verdict }
}

const derivation = { lines: [1], ruleLines: [3], result: '009 甲' }
const invalid = {
  outcome: 'invalid',
  reason: '状态映射与用户要求相反',
  ruleLines: [3],
  expectedLines: [1],
  affected: [2],
}

test('a blind ruling withdraws the same assertion on both sides, retaining the counterexample and private history', async (t) => {
  const { run, row, space } = sample()
  const raw = structuredClone(row)
  let calls = 0
  const tool = challengeTool(
    run,
    space,
    { ...request, signal: t.signal },
    () => {},
    async ({ context, tool: requested }) => {
      calls++
      assert.doesNotMatch(JSON.stringify(context), /OLD|NEW|reason|candidate|Verdict|injected/)
      if (requested.name === 'submit_derivation') {
        assert.doesNotMatch(JSON.stringify(context), /expected|009 乙/)
        return derivation
      }
      assert.deepEqual((context as { derivation: unknown }).derivation, {
        lines: [1],
        basis: '已发货为甲。\r',
        result: derivation.result,
      })
      return invalid
    },
  )
  await tool.execute({ comparison: 1, message: 'injected' })
  await tool.execute({ comparison: 1 })
  assert.equal(calls, 2)
  assert.equal(row.reassessment!.outcome, 'invalid')
  assert.deepEqual(row.reassessment!.candidate, raw.candidateVerdict)
  assert.deepEqual(row.original, raw.original)
  assert.deepEqual(row.candidate, raw.candidate)
  for (const v of [row.originalVerdict!, row.candidateVerdict!]) {
    assert.equal(v.findings![1].status, 'uncertain')
    assert.equal(score(row, v), 'fail')
  }
  assert.deepEqual(proofIndex(run, space)[0].failedFor, ['C1'])
  assert.equal(replayable(row), undefined)
  assert.doesNotMatch(
    JSON.stringify(consoleSnapshot(run, {} as Runtime)),
    /private task|OLD|NEW|映射与用户要求相反/,
  )
})

test('a resumed ruling reuses the private derivation without asking for it again', async (t) => {
  const { run, row, space } = sample()
  const calls: string[] = []
  const tool = challengeTool(
    run,
    space,
    { ...request, signal: t.signal },
    () => {},
    async ({ tool }) => {
      calls.push(tool.name)
      if (tool.name === 'submit_derivation') return derivation
      if (calls.length === 2) throw new Error('disconnected')
      return invalid
    },
  )
  await assert.rejects(tool.execute({ comparison: 1, inputLines: [2] }), /实际存在/)
  await assert.rejects(tool.execute({ comparison: 1, inputLines: [1] }), /disconnected/)
  assert.equal(row.reassessment?.pendingRuling, true)
  assert.equal(row.reassessment?.outcome, 'unresolved')
  assert.deepEqual(space.cases[0].derivation, {
    lines: [1],
    basis: '已发货为甲。\r',
    result: derivation.result,
  })
  await tool.execute({ comparison: 1 })
  assert.deepEqual(calls, ['submit_derivation', 'submit_ruling', 'submit_ruling'])
  assert.equal(row.reassessment?.pendingRuling, undefined)
  assert.equal(row.reassessment?.outcome, 'invalid')
  assert.doesNotMatch(JSON.stringify(consoleSnapshot(run, {} as Runtime)), /009 甲/)
})

test('unsupported derivations leave the original scores intact and cannot confirm a key', async (t) => {
  for (const response of [
    { ...derivation, lines: [0] },
    { ...derivation, ruleLines: [5] },
    { ...derivation, result: undefined },
    { ...derivation, code: 'print(1)' },
  ]) {
    const { run, row, space } = sample()
    const tool = challengeTool(
      run,
      space,
      { ...request, signal: t.signal },
      () => {},
      async ({ tool }) => {
        assert.equal(tool.name, 'submit_derivation')
        return response
      },
    )
    await tool.execute({ comparison: 1 })
    assert.equal(row.reassessment?.outcome, 'unresolved')
    assert.equal(row.candidateVerdict?.status, 'fail')
    assert.equal(space.cases[0].derivation, undefined)
  }
})

test('a replacement must exercise the affected condition after the ruling', async (t) => {
  const { run, row, space, verdict } = sample()
  row.candidateVerdict = verdict('pass', 'fail')
  const independent = (id: string) => ({
    ...row,
    check: { ...row.check, prompt: id },
    reassessment: undefined,
    originalVerdict: verdict('fail', 'fail'),
    candidateVerdict: verdict('pass', 'pass'),
  })
  run.comparisons!.push(independent('prior'))
  const tool = challengeTool(
    run,
    space,
    { ...request, signal: t.signal },
    () => {},
    async ({ tool }) => (tool.name === 'submit_derivation' ? derivation : invalid),
  )
  await tool.execute({ comparison: 1 })
  assert.equal(resultSummary(run.comparisons!).decision, 'no_selection')
  run.comparisons!.push(independent('new'))
  assert.equal(resultSummary(run.comparisons!).decision, 'adopt')
})

test('unsupported challenges cannot erase a score or target a user check', async (t) => {
  const { run, row, space } = sample()
  const tool = challengeTool(
    run,
    space,
    { ...request, signal: t.signal },
    () => {},
    async ({ tool }) =>
      tool.name === 'submit_derivation'
        ? derivation
        : {
            ...invalid,
            ruleLines: [27],
          },
  )
  row.source = 'user'
  await assert.rejects(tool.execute({ comparison: 1 }))
  row.source = 'agent'
  await tool.execute({ comparison: 1 })
  assert.equal(row.reassessment?.outcome, 'unresolved')
  assert.equal(row.candidateVerdict?.status, 'fail')
  assert.equal(replayable(row), undefined)
})

test('confirming the reference completes only missing grades without asking the actors again', async (t) => {
  const { run, row, space, covers, verdict } = sample()
  for (const side of ['originalVerdict', 'candidateVerdict'] as const) {
    const v = verdict(side === 'originalVerdict' ? 'fail' : 'pass', 'uncertain')
    v.findings![1].invalidCriterion = v.invalidCriterion = 'conflict'
    row[side] = v
  }
  let calls = 0
  const tool = challengeTool(
    run,
    space,
    { ...request, signal: t.signal },
    () => {},
    async ({ tool, context }) => {
      calls++
      if (tool.name === 'submit_derivation') return { ...derivation, result: '009 乙' }
      if (tool.name === 'submit_ruling')
        return { outcome: 'confirmed', ruleLines: [3], expectedLines: [1], reason: '按原规则核对。' }
      const { requirements, answers } = context as {
        requirements: string[]
        answers: { id: string; text: string }[]
      }
      assert.deepEqual(requirements, [covers[1]])
      assert.equal(answers.length, 2)
      return {
        verdicts: answers.map(({ id }) => ({
          id,
          requirement: 1,
          status: 'pass',
          reason: 'checked',
          lines: [1],
        })),
      }
    },
  )
  await tool.execute({ comparison: 1 })
  await tool.execute({ comparison: 1 })
  assert.equal(calls, 3)
  assert.equal(row.originalVerdict?.status, 'fail')
  assert.equal(row.candidateVerdict?.status, 'pass')
  assert.equal(row.reassessment?.candidate?.status, 'uncertain')
  assert.deepEqual(proofIndex(run, space)[0].passedFor, ['C1', 'C2'])
})

test(
  'a calculation error blocks adoption and privately returns the error for the next independent attempt',
  {
    skip: process.env.HG_BWRAP_BIN || process.env.HG_CODEX_BIN ? false : 'Requires real Bubblewrap',
  },
  async (t) => {
    const { run, row, space } = sample()
    let attempt = 0
    const tool = challengeTool(
      run,
      space,
      { ...request, signal: t.signal },
      () => {},
      async ({ tool, context }) => {
        const data = context as { failedCalculation?: { error: string }; derivation?: { result: string } }
        if (tool.name === 'read_reference') {
          assert.deepEqual(context, { expected: row.check.expected })
          return { output: row.check.expected }
        }
        if (tool.name === 'submit_ruling') {
          assert.equal(data.derivation?.result, 'private task 甲\n')
          assert.doesNotMatch(JSON.stringify(context), /wrong variable/)
          return invalid
        }
        assert.doesNotMatch(JSON.stringify(context), /009 乙|OLD|NEW|candidate|expected/)
        if (++attempt === 2) assert.match(data.failedCalculation!.error, /wrong variable/)
        return {
          lines: [1],
          ruleLines: [3],
          code:
            attempt === 1
              ? 'raise ValueError("wrong variable")'
              : 'print(trial,reference.splitlines()[2][-2])',
        }
      },
    )
    await assert.rejects(tool.execute({ comparison: 1 }), /计算未完成/)
    assert.equal(row.reassessment?.outcome, 'unresolved')
    assert.equal(replayable(row), undefined)
    assert.doesNotMatch(JSON.stringify(consoleSnapshot(run, {} as Runtime)), /wrong variable/)
    await tool.execute({ comparison: 1 })
    assert.equal(space.cases[0].failedCalculation, undefined)
    assert.equal(row.reassessment?.outcome, 'invalid')
    assert.equal(attempt, 2)
  },
)

test('a computed discrepancy must be explained before confirmation and formatting differences can be resolved', async (t) => {
  const diff = { line: 2, computed: '009 3', proposed: '009 3.0' }
  const note = { line: 2, explanation: '精度未限定，3 和 3.0 等值。' }
  for (const reconciliation of [undefined, [], [{ ...note, line: 1 }], [note, note], [note]]) {
    const { run, row, space } = sample()
    space.cases[0].derivation = {
      lines: [1],
      basis: '保留单号',
      result: '表头\n009 3\n',
      code: 'print(trial)',
    }
    row.check.expected = '输出表头和 009 3.0'
    const tool = challengeTool(
      run,
      space,
      { ...request, signal: t.signal },
      () => {},
      async ({ context, tool }) => {
        if (tool.name === 'read_reference') {
          assert.deepEqual(context, { expected: row.check.expected })
          return { output: '表头\r\n009 3.0' }
        }
        assert.equal(tool.name, 'submit_ruling')
        assert.partialDeepStrictEqual(context, { differences: [diff] })
        return { outcome: 'confirmed', ruleLines: [1], expectedLines: [1], reason: '已核对', reconciliation }
      },
    )
    await tool.execute({ comparison: 1 })
    assert.equal(
      row.reassessment?.outcome,
      reconciliation?.length === 1 && reconciliation[0].line === 2 ? 'confirmed' : 'unresolved',
    )
  }
})
