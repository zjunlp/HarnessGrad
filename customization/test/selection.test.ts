import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { Comparison, Run } from '../contract.ts'
import { verifyAcceptance } from '../src/acceptance.ts'
import { summarizeField } from '../src/field/session.ts'
import { acceptanceCoverage, addConditions, assessConditions, recordResults, workspace } from '../src/acceptance-evidence.ts'
import { conditionTitle } from '../src/acceptance-contract.ts'
import { resultSummary } from '../src/decision.ts'
import { recoverInterrupted } from '../src/execution.ts'

const candidate = [{ name: 'rule', summary: 'rule', markdown: 'rule' }]

function reviewed(before: 'fail' | 'pass', preference = false) {
  const run: Run = {
    id: 'example', title: 'test', goal: '保留编号。尽量省时和减少请求。', policy: 'independent', deliveryReview: true, mode: 'offline',
    planner: 'fixture', actor: 'test', stage: 'validating', harnessVersion: '1', activities: [],
    createdAt: 1, updatedAt: 1, selectedAttempt: 1, skills: candidate,
  }
  const space = workspace(run)
  const [condition] = addConditions(run, space, [
    { scope: 'required', kind: 'behavior', requirement: '保留编号', description: 'identifier', method: 'compare' },
    ...(preference ? [{ scope: 'preference', requirement: '尽量省时和减少请求', description: 'both' }] : []),
  ])
  const row: Comparison = {
    kind: 'validation', source: 'agent',
    check: { label: 'independent', prompt: 'private task', purpose: 'private', expected: '007', match: 'exact',
      requirements: [conditionTitle(condition)] },
    review: { status: 'accept', reason: 'private argument', literalBasis: '保留编号', covers: [conditionTitle(condition)] },
    original: { output: before === 'pass' ? '007' : '7', durationMs: 200, skillRead: false, usage: { input: 1, output: 1, reportedRequests: 1, requests: 1 } },
    originalVerdict: { status: before, reason: 'check' },
    candidate: { output: '007', durationMs: 150, skillRead: true, usage: { input: 1, output: 1, reportedRequests: 1, requests: 2 } },
    candidateVerdict: { status: 'pass', reason: 'check' },
  }
  run.comparisons = [row]
  space.cases.push({ id: 'task', purpose: 'private', conditionIds: ['C1'], draft: {}, comparison: 1 })
  recordResults(run, space)
  assert.equal(assessConditions(run, space, [
    { id: 'C1', reason: 'private', status: 'passed', proofIds: ['V1P1'] },
  ], 'complete').error, undefined)
  const publish = () => resultSummary([row], acceptanceCoverage(run, space), { baseline: [], candidate }, run)
  return { run, space, row, publish }
}

test('unbound recommendations and inaccessible citations cannot select a version or erase a saved opinion', async t => {
  const { run, space, row } = reviewed('fail')
  const saved = structuredClone(space.conditions)
  const unavailable = async () => assert.fail('unexpected dispatch')
  await verifyAcceptance({
    run, log() {}, request: { model: { model: 'offline', apiKey: 'test-only', baseUrl: '' }, signal: t.signal },
    async session(session) {
      const submit = session.tools.find(t => t.name === 'submit_assessment')!
      const draft = { findings: [], limitations: [], disputes: [] }
      const invalid = [
        { proposal: { selection: 'adopt', reason: 'private reason', proofIds: ['V1P1'] } },
        { findings: [{ area: 'replacement', action: 'replace', evidence: ['E1C', 'V1P1'], text: 'private' }] },
      ]
      for (const change of invalid) {
        const response = await submit.execute({ ...draft, ...change }) as { error?: string }
        assert.ok(response.error)
        assert.equal(session.isDone(), false)
        assert.equal(space.field?.report, undefined)
        assert.deepEqual(space.conditions, saved)
      }
      await submit.execute({ ...draft, limitations: ['private'] })
    },
  }, { execute: unavailable, checkIndependent: unavailable })
  assert.deepEqual(space.conditions[0].proofIds, [space.proofs[0].id])
  assert.equal(row.candidateVerdict?.status, 'pass')
  const summary = summarizeField(run, '', [])
  assert.doesNotMatch(JSON.stringify(summary), /private/)
})

test('costs alone do not create a recommendation and a review preserves the explicit lead choice', () => {
  for (const preference of [true, false]) {
    const { run, space, publish } = reviewed('pass', preference)
    space.status = 'completed'
    const summary = publish()
    run.selectionRationale = { revision: 1, candidate: 1, decision: 'adopt', reason: 'A preference' }
    assert.deepEqual(publish(), summary)
    assert.equal(summary.assessment.comparison, 'tie')
    assert.doesNotMatch(JSON.stringify(summary), /private/)
  }
})

test('restart during delivery identifies the interrupted work without invalidating the experiment', () => {
  const { run, space, publish } = reviewed('fail')
  space.status = 'completed'
  const { assessment } = publish()
  Object.assign(run, { phase: 'packaging', stage: 'packaging', resumable: true, delivery: { status: 'running' },
    selectionRationale: { revision: 1, candidate: 1, decision: 'adopt', reason: 'Fewer errors' }, assessment })
  recoverInterrupted(run)
  assert.equal(run.delivery?.status, 'interrupted')
  assert.equal(run.nextAction?.action, 'repair_execution')
  assert.equal(run.selectionRationale?.decision, 'adopt')
  const restored = structuredClone(run)
  recoverInterrupted(run)
  assert.deepEqual(run, restored)
})
