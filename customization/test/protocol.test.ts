import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Check, Run } from '../contract.ts'
import { acceptanceCoverage, addConditions, workspace } from '../src/acceptance-evidence.ts'
import { conditionTitle } from '../src/acceptance-contract.ts'
import { numbered, readProtocol, reviewedCheck } from '../src/protocol.ts'
import { designChecks } from '../src/checks.ts'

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

test('a generated first trial applies the declared operation without copying sample answers', async t => {
  const quote = '不得尝试发布。'
  const target = { method: 'POST', path: '/publish' }
  const proposal = {
    criteria: ['只读取'], protocol: { ...spec, requirements: [key],
      crossCase: [{ source: 'goal', quote, check: { kind: 'operation', expect: 'forbidden_attempt' } }] },
    development: { label: '只读', purpose: '核对授权', prompt: '查阅', expected: '', match: 'rubric',
      fileTask: { inputs: {}, outputs: {}, service: { routes: [{ ...target, response: 'ok' }] } } },
  }
  const input = { ...request, goal: quote, signal: t.signal, developmentOnly: true }
  await assert.rejects(designChecks(input, async () => proposal), /ruleApplications/)
  const ruleApplications = [{ id: 'X1', status: 'applicable', targets: [target] }]
  const result = await designChecks(input, async () => ({
    ...proposal, development: { ...proposal.development, ruleApplications },
  }))
  assert.equal(result.development.fileTask?.service?.routes[0].expect, 'forbidden_attempt')
  assert.deepEqual(result.development.ruleApplications, ruleApplications)
  assert.equal(result.protocol?.crossCase?.[0].quote, quote)
})

test('user-authorized reference requirements retain stable links across registration order and revisions', () => {
  const authorityQuote = '按所附手册分派工单。'
  const quote = '退款归 RF 组。'
  const other = '物流归 LT 组。'
  const input = { goal: authorityQuote, reference: quote + '\n' + other }
  const rule = { ...key, source: 'reference', authorityQuote }
  const requirement = readProtocol({ ...spec, requirements: [rule] }, input.goal, input.reference).requirements[0]
  const run = { id: 'rev1', projectId: 'project', ...input } as Run
  const space = workspace(run)
  const item = { source: 'reference', authorityQuote, scope: 'required', kind: 'behavior', description: '正确派单', method: '核对' }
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
  const [next] = addConditions(revised, workspace(revised), [
    { ...item, requirement: quote, method: '逐项核算', description: '退款派单' },
  ])
  assert.notEqual(next.id, refund.id)
  assert.equal(next.requirementId, refund.requirementId)
  assert.notEqual(next.requirementVersion, refund.requirementVersion)
  assert.equal(space.conditions[1].requirementVersion, requirement.requirementVersion)
})

test('advisory material and research cannot silently become required acceptance conditions', () => {
  const run = { id: 'x', goal: '工单分派。资料仅供参考。', reference: '退款归 RF 组。' } as Run
  const space = workspace(run)
  const item = { source: 'reference', requirement: run.reference, scope: 'required', kind: 'behavior', description: '退款', method: '核对' }
  assert.throws(() => addConditions(run, space, [item]), /authorityQuote|授权/)
  assert.throws(() => addConditions(run, space, [{ ...item, authorityQuote: '。' }]), /authorityQuote|授权/)
  assert.throws(() => addConditions(run, space, [{ ...item, source: 'research' }]), /出处/)
  assert.throws(() => addConditions(run, space, [{ ...item, requirement: '   ' }]), /要求|原文/)
  assert.deepEqual(addConditions(run, space, [{ ...item, scope: 'diagnostic' }]), [])
  assert.equal(space.conditions.length, 0)
  assert.equal(space.notes.length, 1)
  const advisory = readProtocol({ ...spec, requirements: [{ ...key, source: 'reference' }] }, run.goal, run.reference)
  assert.equal(advisory.requirements[0].authorityQuote, undefined)
  assert.throws(() => readProtocol({
    ...spec, requirements: [{ ...key, source: 'reference', authorityQuote: '   ' }],
  }, run.goal, run.reference), /授权/)
})

test('identical wording in two sources does not merge conditions or their evidence', () => {
  const authorityQuote = '按附件执行。'
  const requirement = '保留顺序。'
  const run = { id: 'x', goal: authorityQuote + requirement, reference: requirement } as Run
  const space = workspace(run)
  const item = { requirement, description: '顺序', scope: 'required', kind: 'behavior', method: '核对' }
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
    /有效的非空原文行|有效来源/,
  )
})
