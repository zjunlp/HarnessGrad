import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Check, Comparison } from '../contract.ts'
import type { ReviewRisk } from '../src/evidence.ts'
import { originContrasts } from '../src/evidence-overlap.ts'
import { fileControls } from '../src/file-controls.ts'
import { prepareGrading } from '../src/evaluation/engine.ts'
import { reviewFileProbe } from '../src/file-probes.ts'
import { reviewLibrary } from '../src/research-review.ts'
import { ReviewIssue } from '../src/review-session.ts'
import { reviewTask } from '../src/task-review.ts'

const check: Check = {
  label: 'orders', purpose: 'count paid orders', prompt: 'summarize attached orders', match: 'exact', expected: '',
  fileTask: {
    inputs: { 'orders.csv': 'status,id\nopen,A\npaid,B\npaid,C\n', 'rates.csv': 'id,rate\nA,5\nB,2\nC,3\n' },
    outputs: { 'paid.csv': 'id\nB\nC\n', 'total.csv': 'paid\n5\n' },
  },
}
const risk: ReviewRisk = {
  id: 'H1', requirement: 1, purpose: 'required', scope: 'joint', hypothesis: 'count open orders as paid',
}
const request = {
  model: { model: 'offline', apiKey: 'offline-fixture-key', baseUrl: '' }, signal: new AbortController().signal,
  goal: 'report paid orders and total', previous: [], check, risks: [risk], requirements: ['paid', 'total'],
}
const source = 'inputs/orders.csv'
const accepted = {
  evidence: 'accept', information: 'accept', independence: 'accept', answer: 'accept', format: 'accept',
  origins: [
    { requirement: 1, method: 'original', records: [
      { source, lines: [4, 2, 2] }, { quote: 'paid,B\npaid,C' }, { source, lines: [3] },
    ], novel: true },
    { requirement: 2, method: 'original', records: [{ quote: 'B,2' }], independent: false },
  ],
}
const changes = [
  { path: 'paid.csv', find: 'B\nC', replace: 'A\nB\nC' },
  { path: 'total.csv', replace: 'paid\n10\n' },
]
const joint = { riskId: 'H1', changes, derivation: 'A adds five to the total.' }
const isolated = { riskId: 'H1', changes: changes.slice(0, 1), derivation: 'Isolate A in the list.' }

test('review projects keyed conditions and gathers actual input lines only once', async () => {
  const review = await reviewFileProbe(request, async ({ tool }) => {
    const schema = JSON.stringify(tool.parameters)
    assert.doesNotMatch(schema, /additionalContrasts|independentCoverage|novelCoverage|"covers"/)
    assert.match(schema, /"changes"/)
    return accepted
  })
  assert.deepEqual(review.covers, ['paid', 'total'])
  assert.deepEqual(review.independentCoverage, ['paid'])
  assert.deepEqual(review.novelCoverage, ['paid'])
  const references = review.origins!.map(o => o.records.map(({ source, lines }) => ({ source, lines })))
  assert.deepEqual(references, [[{ source, lines: [2, 3, 4] }], [{ source: 'inputs/rates.csv', lines: [3] }]])
  assert.doesNotMatch(JSON.stringify(review), /open,A|paid,B|B,2/)
  for (const bad of [
    { quote: 'paid' }, { source: 'outputs/paid.csv', lines: [1] }, { source: 'reply', lines: [1] },
    { source: 'previous/1/prompt', lines: [1] }, { source, lines: [42] }, { source, lines: [5] },
  ]) await assert.rejects(reviewFileProbe(request, async () => ({
    ...accepted, origins: [{ ...accepted.origins[0], records: [bad] }],
  })), (error) => {
    assert.ok(error instanceof ReviewIssue)
    assert.match(error.detail.path, /^origins\.0\.records\.0/)
    return true
  })
})

test('two edits for one error generate a complete pair, a second observation shares its positive only', async () => {
  const before = structuredClone(check)
  const review = await reviewFileProbe(request, async () => ({
    ...accepted, contrasts: [joint, isolated, joint, { ...isolated, changes: [] }],
  }))
  assert.deepEqual(check, before)
  const links = originContrasts(review.origins![0])
  assert.deepEqual(links.map(({ riskId, positive, negative, criterion }) =>
    [riskId, positive, negative, criterion]), [
    ['H1', 1, 2, 'Q1'], ['H1', 1, 3, '@file:paid.csv'], ['H1', 1, 1, 'Q1'],
  ])
  assert.equal(review.controls?.length, 3)
  assert.deepEqual(review.controls![0].artifacts, check.fileTask!.outputs)
  assert.equal(review.controls![2].artifacts!['total.csv'], check.fileTask!.outputs['total.csv'])
  assert.deepEqual(review.controls![1].expected, {
    '@file:paid.csv': 'fail', '@file:total.csv': 'fail', Q1: 'fail', '@delivery': 'pass',
  })
  const row: Comparison = { check, kind: 'validation', source: 'user', review }
  const grading = await prepareGrading(row, request)
  assert.equal(grading.status, 'validated', grading.reason)
  assert.equal(grading.checks[1].joint, true)
  assert.equal(grading.checks[2].actual['@file:total.csv'], 'pass')
  assert.ok(grading.checks.every(c => c.source === 'reviewer' && c.passed && c.sample))
})

test('a literal file edit cannot select another artifact, ambiguous substring or script-based reference', () => {
  const edit = { path: 'paid.csv', find: 'B', replace: '$&' }
  assert.equal(fileControls(check, [edit]).controls[1].artifacts!['paid.csv'], 'id\n$&\nC\n')
  for (const bad of [{ path: '../paid.csv' }, { path: '__proto__' }, { find: '\n' }, { find: 'not present' }])
    assert.throws(() => fileControls(check, [{ ...edit, ...bad }]), ReviewIssue)
  assert.throws(() => fileControls({ ...check, scoring: { criteria: [] } }, [edit]), ReviewIssue)
})

test('an unresolved attachment is isolated after repair, a broken required answer still blocks', async () => {
  const review = async (raw: Record<string, unknown>) => reviewFileProbe({
    ...request, reviewLibrary: reviewLibrary(request.signal, async ({ tools, isDone }) => {
      const submit = tools.find(t => t.name === 'submit_file_review')!
      const feedback = await submit.execute(raw)
      assert.ok(!isDone())
      assert.partialDeepStrictEqual(feedback, { revision: 1 })
      await submit.execute({ baseRevision: 1 })
    }),
  })
  const broken = { ...isolated, changes: [{ ...changes[0], find: 'nonexistent' }] }
  const result = await review({ ...accepted, contrasts: [broken, joint] })
  assert.deepEqual(result.pendingEvidence, [{ code: 'find', path: 'contrasts.0.changes.0.find', riskId: 'H1' }])
  assert.equal(result.status, 'accept')
  assert.equal(result.controls?.length, 2)
  assert.deepEqual(originContrasts(result.origins![0]).map(c => c.criterion), ['Q1'])
  await assert.rejects(review({ ...accepted, contrasts: [broken], answer: 'revise' }))
  await assert.rejects(review({ ...accepted, contrasts: [broken], scoring: { criteria: [] } }))
})

test('repair replaces the single invalid origin in the same reviewer session and preserves the other rows', async () => {
  const review = await reviewFileProbe({
    ...request, reviewLibrary: reviewLibrary(request.signal, async ({ tools, isDone }) => {
      const submit = tools.find(t => t.name === 'submit_file_review')!
      const feedback = await submit.execute({
        ...accepted,
        origins: [accepted.origins[0], { ...accepted.origins[1], records: [{ source, lines: [999] }] }],
        contrasts: [isolated],
      })
      assert.partialDeepStrictEqual(feedback, { code: 'lines', path: 'origins.1.records.0.lines', revision: 1 })
      assert.ok(!isDone())
      await submit.execute({ baseRevision: 1, replaceAt: { origins: 1 }, origins: [accepted.origins[1]] })
      assert.ok(isDone())
    }),
  })
  assert.deepEqual(review.covers, ['paid', 'total'])
  assert.equal(review.controls?.length, 2)
  assert.equal(review.pendingEvidence, undefined)
})

test('single-line text permits omitted citations and applies independence and novelty separately', async () => {
  const plain = { ...check, fileTask: undefined, prompt: 'status for A', expected: 'pending' }
  const review = await reviewTask({ ...request, userProvided: true, check: plain }, async () => ({
    ...accepted, prompt: 'accept', origins: [
      { requirement: 1, method: 'original', records: [] },
      { requirement: 2, method: 'original', independent: false, novel: true },
    ],
  }))
  assert.deepEqual(review.independentCoverage, ['paid'])
  assert.deepEqual(review.novelCoverage, ['total'])
  assert.deepEqual(review.origins!.map(o => o.records.map(r => r.lines)), [[[1]], [[1]]])
})
