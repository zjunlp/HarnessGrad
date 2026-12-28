import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Comparison } from '../contract.ts'
import { conditionTitle, type AcceptanceCondition } from '../src/acceptance-contract.ts'
import { contrastStatus, independentCases, independentRequirements } from '../src/evidence-overlap.ts'
import { evaluateAnswers, prepareGrading } from '../src/evaluation/engine.ts'
import { reviewFileProbe } from '../src/file-probes.ts'

const context = {
  model: { apiKey: 'synthetic', baseUrl: '', model: 'offline' },
  signal: new AbortController().signal,
  grade: async () => assert.fail('unexpected model request'),
}
const condition: AcceptanceCondition = {
  id: 'C1', kind: 'behavior', requirement: 'deliver both arrays', description: 'empty picks', method: 'file', status: 'missing',
}
const title = conditionTitle(condition)
const path = 'picks.json'
const outputs = { [path]: '[]', 'exceptions.json': '["A"]' }
const removal = {
  requirement: 1, hypothesis: 'omit the empty list',
  derivation: 'A cannot ship, so the queue is empty.', changes: [{ path, remove: true }],
}

async function measured(contrasts: object[]) {
  const row: Comparison = {
    kind: 'validation', source: 'user',
    check: {
      label: 'dispatch', purpose: title, prompt: 'Allocate all orders.', expected: '', match: 'exact',
      fileTask: { inputs: { 'order.csv': 'id,stock\nA,0\n' }, outputs },
    },
  }
  row.review = await reviewFileProbe({
    ...context, goal: title, previous: [], check: row.check, requirements: [title], fixedRequirements: [1],
  }, async () => ({
    issues: [],
    origins: [{ requirement: 1, method: 'original', delivery: '@delivery', records: [{ source: 'inputs/order.csv', lines: [2] }] }],
    contrasts,
  }))
  const grading = await prepareGrading(row, context)
  assert.equal(grading.status, 'validated', grading.reason)
  row.candidate = { output: '', artifacts: { ...outputs }, durationMs: 1, skillRead: null }
  ;[row.candidateVerdict] = await evaluateAnswers(row, ['candidate'], context)
  assert.equal(row.candidateVerdict.status, 'pass')
  return { row }
}

test('inventory, empty and unchanged content exercise only the actual comparison', async () => {
  for (const [changes, criterion, kind, status] of [
    [removal.changes, '@delivery', 'missing', 'verified'],
    [[{ path, replace: '' }], '@file:' + path, 'empty', 'verified'],
    [[], 'Q1', undefined, 'indistinguishable'],
  ] as const) {
    const { row } = await measured([{ ...removal, changes }])
    const origin = row.review!.origins![0]
    const link = origin.contrasts![0]
    assert.equal(link.criterion, criterion)
    assert.equal(link.changes?.[0]?.kind, kind)
    assert.equal(contrastStatus(row, origin, link), status)
    assert.equal(row.candidateVerdict!.status, 'pass')
    delete row.grading!.reviewBinding
    assert.equal(contrastStatus(row, origin, link), 'unverified')
  }
})

test('binary metadata does not prove the contents, erase a readable observation or make a repeated input novel', () => {
  const row: Comparison = {
    kind: 'validation', source: 'user',
    check: {
      label: 'read', purpose: 'read', prompt: 'Process the invoice', expected: '', match: 'exact',
      fileTask: {
        inputs: { 'input.bin': 'YQ==' }, outputs: { 'output.bin': 'Yg==' },
        encodings: { 'input.bin': 'base64', 'output.bin': 'base64' },
      },
    },
    review: {
      status: 'accept', reason: 'offline', covers: ['text', 'binary'],
      independentCoverage: ['text', 'binary'],
      origins: [
        { requirement: 'text', method: 'original', records: [{ source: 'prompt', lines: [1], digest: 'fixture' }] },
        { requirement: 'binary', method: 'original', records: [{ source: 'inputs/input.bin', lines: [], digest: 'fixture' }] },
      ],
    },
  }
  assert.equal(independentCases([row]).has(row), true)
  assert.deepEqual(independentRequirements(row), ['text'])
  const prior = structuredClone(row)
  prior.kind = 'development'
  prior.check.fileTask!.outputs = { 'new.txt': 'different answer' }
  delete prior.check.fileTask!.encodings!['output.bin']
  assert.equal(independentCases([row, prior]).size, 0)
})

test('a fixed binary file is measured only by the bound submission and the byte comparator', async () => {
  const fixed: AcceptanceCondition = { ...condition, verification: 'fixed' }
  const path = 'report.bin'
  const row: Comparison = {
    kind: 'validation', source: 'user',
    check: {
      label: 'report', purpose: title, prompt: 'Return the fixed report.', expected: '', match: 'exact',
      fileTask: { inputs: {}, outputs: { [path]: 'YQ==' }, encodings: { [path]: 'base64' } },
    },
    review: {
      status: 'accept', reason: 'offline', covers: [title], independentCoverage: [],
      origins: [{ requirement: title, method: 'unknown', records: [], delivery: '@file:' + path }],
    },
  }
  const grading = await prepareGrading(row, context)
  assert.equal(grading.status, 'validated', grading.reason)
  assert.deepEqual(independentRequirements(row, [fixed], 'candidate'), [])
  row.candidate = {
    output: '', artifacts: { [path]: 'YQ==' }, artifactEncodings: { [path]: 'base64' }, durationMs: 1, skillRead: null,
  }
  ;[row.candidateVerdict] = await evaluateAnswers(row, ['candidate'], context)
  assert.equal(row.candidateVerdict.status, 'pass')
  assert.deepEqual(independentRequirements(row, [fixed]), [title])
  assert.deepEqual(independentRequirements(row, [condition]), [])
  const method = grading.methods.find(m => m.path === path)!
  method.kind = 'text'
  assert.deepEqual(independentRequirements(row, [fixed]), [])
  method.kind = 'bytes'
  row.candidate.artifacts![path] = 'Yg=='
  assert.deepEqual(independentRequirements(row, [fixed]), [])
})

test('a reviewed transformation is distinct from reusing exposed data as a new sample', async () => {
  const { row } = await measured([])
  const origin = row.review!.origins![0]
  origin.method = 'derived'
  assert.deepEqual(independentRequirements(row), [])
  origin.transformation = 'Hold orders fixed and change only the available inventory.'
  assert.deepEqual(independentRequirements(row), [title])
  const prior = structuredClone(row)
  prior.kind = 'development'
  prior.check.expected = 'Changed reference'
  assert.equal(independentCases([row, prior]).size, 0)
  origin.method = 'reused'
  assert.deepEqual(independentRequirements(row), [])
})
