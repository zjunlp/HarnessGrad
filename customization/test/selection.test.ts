import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { Comparison, Run } from '../contract.ts'
import { checkProposal } from '../src/acceptance/decision/proposal.ts'
import { acceptanceCoverage, addConditions, assessConditions, recordResults, workspace } from '../src/acceptance-evidence.ts'
import { conditionTitle } from '../src/acceptance-contract.ts'
import { resultSummary } from '../src/decision.ts'
import { recoverInterrupted } from '../src/execution.ts'
import { consoleSnapshot } from '../src/console-snapshot.ts'
import type { Runtime } from '../src/config.ts'

const candidate = [{ name: 'rule', summary: 'rule', markdown: 'rule' }]
const runtime = { planner: {}, actor: {} } as Runtime

function reviewed(before: 'fail' | 'pass', preference = false) {
  const run: Run = {
    id: 'example', title: 'test', goal: '保留编号。尽量省时和减少请求。', policy: 'independent', mode: 'offline',
    planner: 'fixture', actor: 'test', stage: 'validating', harnessVersion: '1', activities: [],
    createdAt: 1, updatedAt: 1, selectedAttempt: 1, skills: candidate,
  }
  const space = workspace(run, false)
  const [condition] = addConditions(run, space, [
    { scope: 'required', kind: 'behavior', requirement: '保留编号', description: 'identifier', method: 'compare' },
    ...(preference ? [{ scope: 'preference', requirement: '尽量省时和减少请求', description: 'both' }] : []),
  ])
  const row: Comparison = {
    kind: 'validation', source: 'agent',
    check: { label: 'independent', prompt: 'private task', purpose: 'private', expected: '007', match: 'exact' },
    review: { status: 'accept', reason: 'private argument', covers: [conditionTitle(condition)] },
    original: { output: before === 'pass' ? '007' : '7', durationMs: 200, skillRead: false, usage: { input: 1, output: 1, reportedRequests: 1, requests: 1 } },
    originalVerdict: { status: before, reason: 'check' },
    candidate: { output: '007', durationMs: 150, skillRead: true, usage: { input: 1, output: 1, reportedRequests: 1, requests: 2 } },
    candidateVerdict: { status: 'pass', reason: 'check' },
  }
  run.comparisons = [row]
  space.cases.push({ id: 'task', purpose: 'private', conditionIds: ['C1'], draft: {}, comparison: 1 })
  space.basis = { purpose: 'final', at: 1, conditions: ['C1'], objectives: [], tradeoffs: [] }
  recordResults(run, space)
  assert.equal(assessConditions(run, space, [
    { id: 'C1', reason: 'private', status: 'passed', proofIds: ['V1P1'] },
  ], 'complete').error, undefined)
  const submit = (selection: string, proofIds?: string[], seen?: number) =>
    checkProposal(run, space, [], { selection, reason: 'private recommendation', proofIds }, seen)
  const publish = () => resultSummary([row], 'independent', acceptanceCoverage(run, space), { baseline: [], candidate }, run)
  return { run, space, row, submit, publish }
}

test('a rejected proposal keeps the observations and can be corrected without readmitting sealed information', () => {
  const { run, space, row, submit, publish } = reviewed('fail')
  acceptanceCoverage(run, space)
  const saved = structuredClone(space)
  assert.deepEqual(submit('keep')?.eligible, ['adopt', 'no_selection'])
  for (const conflict of [submit('adopt', ['V1P1'], 0), submit('adopt', ['V1P1', space.proofs[0].id]), submit('adopt', ['X'])])
    assert.ok(conflict?.error)
  assert.deepEqual(space, saved)
  assert.equal(submit('adopt'), undefined)
  assert.deepEqual(space.proposal?.proofIds, [space.proofs[0].id])
  assert.equal(space.status, 'running')
  assert.equal(publish().decision, 'no_selection')
  space.status = 'completed'
  assert.equal(publish().decision, 'adopt')
  assert.equal(publish().assessment.next?.action, 'deliver')
  assert.doesNotMatch(JSON.stringify(publish()), /private/)
  assert.doesNotMatch(JSON.stringify(consoleSnapshot(run, runtime)), /private recommendation/)
  run.stage = 'ready'
  const report = consoleSnapshot(run, runtime).acceptance!
  assert.ok('proposal' in report)
  assert.equal(report.proposal?.selection, 'adopt')
  row.candidateVerdict!.status = 'fail'
  assert.equal(publish().decision, 'no_selection')
})

test('a tradeoff needs two qualified versions, a stated preference and complete opposing observations', () => {
  const plain = reviewed('pass')
  assert.ok(plain.submit('alternatives')?.error)
  const { space, row, run, submit, publish } = reviewed('pass', true)
  assert.ok(checkProposal(run, space, [], undefined)?.error)
  assert.ok(submit('adopt')?.error)
  assert.equal(submit('alternatives'), undefined)
  space.status = 'completed'
  assert.equal(publish().decision, 'alternatives')
  assert.equal(publish().assessment.next?.owner, 'user')
  row.candidate!.usage!.requests = 1
  assert.equal(publish().decision, 'no_selection')
  assert.ok(submit('alternatives')?.error)
  delete row.candidate!.usage
  assert.ok(submit('alternatives')?.error)
  assert.equal(submit('keep'), undefined)
  assert.equal(publish().decision, 'keep')
})

test('reviewers may abstain, and a diagnostic review cannot select a release', () => {
  const { space, submit, publish } = reviewed('fail')
  space.basis!.purpose = 'diagnostic'
  assert.throws(() => submit('adopt'), /诊断/)
  space.basis!.purpose = 'final'
  assert.equal(submit('no_selection'), undefined)
  space.status = 'completed'
  const result = publish()
  assert.equal(result.decision, 'no_selection')
  assert.equal(result.assessment.fulfillment, 'met')
  assert.equal(result.assessment.comparison, 'gain')
  assert.equal(result.assessment.next?.action, 'finish')
})

test('restart during delivery identifies the interrupted work without invalidating the experiment', () => {
  const { run, space, publish } = reviewed('fail')
  space.status = 'completed'
  const { decision, assessment } = publish()
  Object.assign(run, { phase: 'packaging', stage: 'packaging', resumable: true, delivery: { status: 'running' },
    decision, assessment })
  recoverInterrupted(run)
  assert.equal(run.delivery?.status, 'interrupted')
  assert.equal(run.assessment?.next?.action, 'repair_execution')
  assert.equal(run.decision, 'adopt')
  const restored = structuredClone(run)
  recoverInterrupted(run)
  assert.deepEqual(run, restored)
})
