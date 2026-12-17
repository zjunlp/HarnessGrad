import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Check, Comparison, Run } from '../contract.ts'
import { acceptanceCoverage, addConditions, assessConditions, proofIndex, recordResults, workspace } from '../src/acceptance-evidence.ts'
import { conditionTitle } from '../src/acceptance-contract.ts'
import { resultSummary } from '../src/decision.ts'
import { contrastStatus, independentRequirements } from '../src/evidence-overlap.ts'
import { prepareGrading, evaluateAnswers } from '../src/evaluation/engine.ts'
import { reviewFileProbe } from '../src/file-probes.ts'
import { SubmissionIssue } from '../src/planner.ts'

const goal = '按站号排序'
const context = {
  model: { apiKey: 'synthetic', baseUrl: '', model: 'offline' },
  signal: new AbortController().signal,
}
const accepted = {
  evidence: 'accept', information: 'accept', independence: 'accept', answer: 'accept', format: 'accept',
}
const ordered = 'station\nA\nB\n'
const swapped = 'station\nB\nA\n'
const outputs = { 'events.csv': ordered, 'stations.csv': ordered }
function check(rows: string): Check {
  return {
    label: 'events', purpose: goal, prompt: '处理附件', expected: '', match: 'exact',
    fileTask: { inputs: { 'raw.csv': rows }, outputs },
  }
}
const source = 'inputs/raw.csv'

test('reordering and mixing old revision records with new stations cannot refresh the revision check', async () => {
  const previous = [check('station,rev\nA,1\nA,2\n')]
  const current = check('station,rev\nA,2\nB,1\nA,1\nC,1\n')
  const requirements = ['latest revision', 'new station', 'transformed', 'unknown']
  const origins = [
    { requirement: 1, method: 'original', records: [{ source, lines: [2, 4] }] },
    { requirement: 2, method: 'original', records: [{ source, lines: [3, 5] }] },
    { requirement: 3, method: 'derived', records: [{ source, lines: [3] }] },
  ]
  const review = (entries: unknown) =>
    reviewFileProbe({ ...context, goal, previous, requirements, check: current }, async ({ tool }) => {
      assert.ok((tool.parameters.required as string[]).includes('origins'))
      return {
        ...accepted, covers: [1, 2, 3, 4], independentCoverage: [1, 2, 3, 4],
        novelCoverage: [], origins: entries,
      }
    })
  const result = await review(origins)
  assert.deepEqual(result.independentCoverage, ['new station'])
  assert.deepEqual(result.origins?.map((o) => o.method), ['reused', 'original', 'derived', 'unknown'])
  assert.match(result.origins![0].records[0].digest, /^[0-9a-f]{64}$/)
  assert.doesNotMatch(JSON.stringify(result.origins), /A,1|A,2/)
  for (const invalid of [
    [...origins, origins[0]],
    [{ ...origins[0], records: [{ source: 'outputs/events.csv', lines: [1] }] }],
    [{ ...origins[0], records: [{ source, lines: [1000] }] }],
  ]) await assert.rejects(review(invalid), SubmissionIssue)
})

function fixture() {
  const run: Run = {
    id: 'offline', title: 'offline', createdAt: 0, updatedAt: 0, mode: 'offline',
    stage: 'validating', planner: 'fixture', actor: 'fixture', harnessVersion: 'fixture',
    activities: [], selectedAttempt: 1, goal, policy: 'independent', comparisons: [],
  }
  const space = workspace(run, false)
  const [condition] = addConditions(run, space, [
    { kind: 'behavior', requirement: goal, description: '事件表', method: '按文件核对' },
  ])
  return { run, space, title: conditionTitle(condition) }
}

async function compare(title: string, variant: 'same' | 'joint' | 'other' | 'isolated') {
  const task = check(variant === 'same' ? ordered : swapped)
  const target = '@file:events.csv'
  const wrong = {
    'events.csv': variant === 'other' ? ordered : swapped,
    'stations.csv': ['joint', 'other'].includes(variant) ? swapped : ordered,
  }
  const review = await reviewFileProbe(
    { ...context, check: task, goal, requirements: [title], previous: [] },
    async () => ({
      ...accepted, covers: [1], independentCoverage: [1], novelCoverage: [],
      origins: [{
        requirement: 1, method: 'original', records: [{ source, lines: [2, 3] }],
        contrast: {
          hypothesis: 'use first occurrence',
          derivation: variant === 'same' ? 'A before B either way' : 'B before A if unsorted',
          criterion: target, positive: 1, negative: variant === 'same' ? 1 : 2,
        },
      }],
      controls: [
        { name: 'positive', artifacts: outputs, expected: { [target]: 'pass' } },
        { name: 'negative', artifacts: wrong, expected: {
          [variant === 'other' ? '@file:stations.csv' : target]: 'fail',
        } },
      ],
    }),
  )
  const row: Comparison = {
    check: task, review, kind: 'validation', source: 'user',
    original: { output: '', durationMs: 1, skillRead: null, artifacts: wrong },
    candidate: { output: '', durationMs: 1, skillRead: true, artifacts: outputs },
  }
  const grading = await prepareGrading(row, context)
  assert.equal(grading.status, 'validated', grading.reason)
  const [before, after] = await evaluateAnswers(row, ['original', 'candidate'], context)
  row.originalVerdict = before
  row.candidateVerdict = after
  assert.equal(before.status, 'fail')
  assert.equal(after.status, 'pass')
  return row
}

test('only a distinguishable input and an isolated rejection on the intended file can close a hypothesis', async () => {
  const { run, space, title } = fixture()
  for (const variant of ['same', 'joint', 'other', 'isolated'] as const) {
    const row = await compare(title, variant)
    const status = contrastStatus(row, row.review!.origins![0])
    assert.equal(status, variant === 'joint' ? 'joint' : variant === 'isolated' ? 'verified' : 'indistinguishable')
    assert.deepEqual(independentRequirements(row), variant === 'isolated' ? [title] : [])
    assert.equal(resultSummary([row]).decision, variant === 'isolated' ? 'recommend' : 'review')
    if (variant === 'same' || variant === 'isolated') run.comparisons!.push(row)
  }
  const [weak, strong] = run.comparisons!
  const generic = structuredClone(strong)
  delete generic.review!.origins![0].contrast
  const incomplete = resultSummary([weak, generic])
  assert.equal(incomplete.decision, 'review')
  assert.match(incomplete.conclusion, /错误假设/)
  assert.doesNotMatch(JSON.stringify(incomplete), /events\.csv|use first occurrence|input[s]?\/raw/)
  recordResults(run, space)
  const proofs = proofIndex(run, space)
  assert.deepEqual(proofs[0].passedFor, [])
  assert.deepEqual(proofs[1].passedFor, ['C1'])
  assert.equal(assessConditions(run, space, [
    { id: 'C1', reason: 'second case distinguishes order', proofIds: [proofs[1].id], status: 'passed' },
  ], 'complete').error, undefined)
  const coverage = acceptanceCoverage(run, space)
  assert.deepEqual(coverage[0].independent, [2])
  assert.deepEqual(space.conditions[0].contrasts?.map((item) => item.status), ['indistinguishable', 'verified'])
  assert.equal(resultSummary(run.comparisons!, 'independent', coverage).decision, 'recommend')
})
