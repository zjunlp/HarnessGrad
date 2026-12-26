import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Comparison, Run } from '../contract.ts'
import { recordResults, workspace } from '../src/acceptance-evidence.ts'
import { effectiveStatus } from '../src/assessment-score.ts'
import { grade as builtin } from '../src/checks.ts'
import { prepareGrading } from '../src/evaluation/engine.ts'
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
  const space = workspace(run)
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

test('regrade propagates beforeSend into model grading calls', async (t) => {
  const { row } = sample()
  let beforeSendCalls = 0
  const scoring: ScoringPlan = {
    criteria: [{ id: 'digits', requirement: 'digits', kind: 'model', expected: 'Preserve digits' }],
  }
  await regradeSavedComparison(row, { reason, scoring }, {
    ...request(t.signal),
    beforeSend() {
      beforeSendCalls++
    },
    grade: (input) => {
      input.beforeSend?.()
      return Promise.resolve(input.outputs.map((output) => ({
        status: output === expected ? 'pass' as const : 'fail' as const,
        reason: 'checked',
      })))
    },
  })
  assert.ok(beforeSendCalls > 0)
  assert.equal(row.candidateVerdict?.status, 'pass')
  assert.equal(row.originalVerdict?.status, 'fail')
})
