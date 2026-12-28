import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Comparison } from '../contract.ts'
import { conditionTitle, type AcceptanceCondition } from '../src/acceptance-contract.ts'
import { contrastStatus } from '../src/evidence-overlap.ts'
import { reviewFileProbe } from '../src/file-probes.ts'
import { ReviewIssue } from '../src/review-session.ts'
import { evaluateAnswers, prepareGrading } from '../src/evaluation/engine.ts'

const ctx = {
  model: { apiKey: 'synthetic', baseUrl: '', model: 'offline' },
  signal: new AbortController().signal,
  grade: async () => assert.fail('unexpected model call'),
}
const conditions: AcceptanceCondition[] = ['alphabetical', 'first name'].map((requirement, i) => ({
  id: 'C' + (i + 1), kind: 'behavior', requirement, description: 'list', method: 'check', status: 'missing',
}))
const names = 'names.csv'
const first = 'first.csv'
const changes = [
  { path: names, replace: 'name\nB\nA\n' },
  { path: first, replace: 'name\nB\n' },
]
const wrong = { changes, requirement: 1, hypothesis: 'keep input order', derivation: 'Keeping input order puts B first.' }

function status(row: Comparison, index = 0) {
  const origin = row.review!.origins![0]
  return contrastStatus(row, origin, origin.contrasts![index])
}

async function prepare(contrasts: unknown[], sequence = 'B\nA') {
  const requirements = conditions.map(conditionTitle)
  const sorted = sequence.split('\n').sort()
  const row: Comparison = {
    kind: 'validation', source: 'user',
    check: {
      label: 'names', purpose: 'sort', prompt: 'Report sorted names and first name.', expected: '', match: 'exact',
      fileTask: {
        inputs: { 'raw.csv': 'name\n' + sequence + '\n' },
        outputs: { [names]: 'name\n' + sorted.join('\n') + '\n', [first]: 'name\n' + sorted[0] + '\n' },
      },
    },
  }
  row.review = await reviewFileProbe({
    ...ctx, check: row.check, goal: 'sort', previous: [], requirements, fixedRequirements: [1, 2],
  }, async () => ({
    issues: [],
    origins: [1, 2].map(requirement => ({
      requirement, method: 'original', delivery: '@file:' + (requirement === 1 ? names : first),
      records: [{ source: 'inputs/raw.csv', lines: [2, 3] }],
    })),
    contrasts,
  }))
  const record = await prepareGrading(row, ctx)
  assert.equal(record.status, 'validated', record.reason)
  return row
}

async function answer(row: Comparison) {
  row.original = { output: '', artifacts: row.check.fileTask!.outputs, durationMs: 1, skillRead: null }
  ;[row.originalVerdict] = await evaluateAnswers(row, ['original'], ctx)
  assert.equal(row.originalVerdict.status, 'pass')
  return row
}

test('one pair of controls can test several explanations without proving any of them', async () => {
  const row = await answer(await prepare([wrong, {
    ...wrong, hypothesis: 'descending order', derivation: 'Descending order also yields B then A.',
  }, { ...wrong, changes: [changes[0]] }]))
  assert.equal(row.review!.controls!.length, 3)
  assert.deepEqual(row.review!.origins![0].contrasts!.map((link, i) =>
    [link.negative, status(row, i)]), [[2, 'joint'], [2, 'joint'], [3, 'verified']])
  assert.equal(row.originalVerdict!.status, 'pass')
  await assert.rejects(prepare([{ ...wrong, requirement: 3 }]), ReviewIssue)
  await assert.rejects(prepare([{ ...wrong, criterion: 'nonexistent' }]), ReviewIssue)
})

test('a joint rejection requires the original files, receipt, and actual failing checks', async () => {
  const row = await answer(await prepare([wrong]))
  assert.equal(status(row), 'joint')
  for (const change of [
    (r: Comparison) => { delete r.grading!.reviewBinding },
    (r: Comparison) => {
      for (const path of [names, first]) r.grading!.checks[1].actual['@file:' + path] = 'pass'
    },
    (r: Comparison) => { r.grading!.checks[1].source = 'author' },
    (r: Comparison) => { r.grading!.checks[1].actual['@delivery'] = 'fail' },
    (r: Comparison) => { r.review!.origins![0].contrasts![0].criterion = '@file:' + first },
    (r: Comparison) => { r.review!.origins![0].contrasts![0].targets = ['@file:' + names] },
    (r: Comparison) => { r.review!.controls![1].artifacts![first] = 'different' },
  ]) {
    const updated = structuredClone(row)
    change(updated)
    assert.equal(status(updated), 'unverified')
  }
})

test('an equivalent sibling edit is recorded without manufacturing a second error', async () => {
  const edits = [changes[0], { path: first, replace: 'name\n"A"\n' }]
  const row = await answer(await prepare([{ ...wrong, changes: edits }]))
  assert.equal(status(row), 'verified')
  const link = row.review!.origins![0].contrasts![0]
  assert.deepEqual(link.targets, ['@file:' + names])
  assert.deepEqual(link.changes, [
    { path: names, kind: 'content' }, { path: first, kind: 'equivalent' },
  ])
  assert.equal(row.grading!.checks[1].actual['@file:' + first], 'pass')
  const equivalent = await answer(await prepare([{ ...wrong, changes: [edits[1]] }]))
  assert.equal(status(equivalent), 'indistinguishable')
  assert.equal(equivalent.grading!.checks[1].exploratory, true)
})
