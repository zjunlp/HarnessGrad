import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Comparison, Run } from '../contract.ts'
import { conditionTitle, type AcceptanceCondition, type AcceptanceSpace } from '../src/acceptance-contract.ts'
import { acceptanceCoverage, assessConditions, proofIndex, recordResults } from '../src/acceptance-evidence.ts'
import { createPlan, planGaps } from '../src/case-plan.ts'
import { consoleSnapshot } from '../src/console-snapshot.ts'
import type { Runtime } from '../src/config.ts'
import { resultSummary } from '../src/decision.ts'
import { evaluateAnswers, prepareGrading, type GradingContext } from '../src/evaluation/engine.ts'
import { digest } from '../src/execution.ts'
import type { Execution } from '../src/project-contract.ts'

async function fixture() {
  const conditions: AcceptanceCondition[] = ['A', 'B'].map(id => ({
    id, kind: 'behavior', requirement: 'Copy ' + id, description: 'Exact value', method: 'Compare text', status: 'missing',
  }))
  const covers = conditions.map(conditionTitle)
  const plan = createPlan({
    rationale: 'Check both files and repeat once',
    items: [{ category: 'routine', capability: 'copy', purpose: 'new files', evidence: 'compare each output',
      count: 1, method: 'paired', repeats: 1, conditionIds: ['A', 'B'] }],
  }, conditions)
  const space: AcceptanceSpace = {
    id: 'test', startedAt: 1, updatedAt: 1, status: 'running', notes: [], candidate: 1, conditions,
    proofs: [], cases: [], casePlan: plan,
  }
  const receipts: Execution[] = []
  const ctx: GradingContext = {
    signal: new AbortController().signal, model: { model: 'test', baseUrl: 'https://model.invalid', apiKey: 'offline' },
    receipts, grade: async () => assert.fail('No model expected'),
  }
  async function measure(n: number, partial: boolean, wrongRepeat: boolean) {
    const outputs: Record<string, string> = { 'a.txt': 'A' + n, 'b.txt': 'B' + n }
    const row: Comparison = {
      kind: 'validation', source: 'agent', planId: 'V1', planSample: 1,
      check: {
        purpose: 'copy', label: 'copy' + n, prompt: 'Copy A and B into their respective files.',
        match: 'rubric', expected: '', fileTask: { inputs: { 'data.txt': Object.values(outputs).join('\n') }, outputs },
        scoring: { criteria: Object.keys(outputs).map((path, i) => ({
          kind: 'text', path, id: conditions[i].id, requirement: covers[i], expected: outputs[path],
        })) },
      },
      review: { status: 'accept', reason: 'scope', covers, independentCoverage: partial ? covers.slice(0, 1) : covers },
    }
    const grading = await prepareGrading(row, ctx)
    assert.equal(grading.status, 'validated')
    const repeat: Comparison = { kind: 'validation', source: 'agent', check: row.check, review: row.review, grading }
    const answer = async (item: Comparison, side: 'candidate' | 'original', id: string, wrong: boolean) => {
      item[side] = {
        output: '', skillRead: null, durationMs: 1, artifacts: { ...outputs, ...(wrong && { 'a.txt': 'incorrect' }) },
      }
      ;(item.executionIds ??= {})[side] = id
      receipts.push({
        id, side, status: 'completed', scope: 'validation', task: 'file', revision: 1, version: 'actor', components: 'demo',
        input: digest(row.check), environment: 'demo', at: 10, endedAt: 20, answerDigest: digest(item[side]),
      })
      const [v] = await evaluateAnswers(item, [side], ctx)
      assert.equal(v.status, wrong ? 'fail' : 'pass')
      item[side === 'original' ? 'originalVerdict' : 'candidateVerdict'] = v
    }
    await answer(row, 'original', n + '-original', true)
    await answer(row, 'candidate', n + '-candidate', false)
    await answer(repeat, 'candidate', n + '-repeat', wrongRepeat)
    row.repetitions = [repeat]
    space.cases.push({ id: 'T' + n, comparison: n, planId: 'V1', planSample: 1,
      conditionIds: ['A', 'B'], purpose: 'copy', draft: {} })
    return row
  }
  const rows = [await measure(1, true, true), await measure(2, false, false)]
  const run = { stage: 'validating', comparisons: rows, acceptance: space, selectedAttempt: 1 } as Run
  recordResults(run, space)
  return { plan, space, rows, run }
}

test('partial coverage and a passing replacement never hide a measured repeat failure', async () => {
  const { plan, space, rows, run } = await fixture()
  const claims = space.conditions.map(({ id }) => ({
    id, status: 'passed', reason: 'latest first answer passed', proofIds: [space.proofs[1].id],
  }))
  const proofs = proofIndex(run, space)
  assert.deepEqual(proofs[0].failedFor, ['A'])
  assert.match(assessConditions(run, space, claims, 'complete').error!, /反例/)
  assert.equal(assessConditions(run, space, [
    { id: 'A', status: 'failed', proofIds: [proofs[0].id], reason: 'Repeat changed A' },
  ], 'complete').error, undefined)
  const coverage = acceptanceCoverage(run, space)
  assert.deepEqual(coverage.map(x => x.status), ['failed', 'passed'])
  for (const together of [false, true]) {
    plan.items[0].together = together
    const { progress, repeatFailed, failed } = planGaps(plan, rows, 1, space)
    assert.equal(progress.measured, 1)
    assert.equal(progress.observedInputs, 2)
    assert.equal(progress.measuredRepeats, 1)
    assert.equal(progress.observedRepeats, 2)
    assert.equal(progress.failedRepeats, 1)
    assert.equal(repeatFailed, true)
    assert.deepEqual([...failed], ['A'])
    const result = resultSummary(rows, 'independent', coverage, undefined, { acceptance: space })
    assert.equal(result.assessment.fulfillment, 'unmet')
    assert.equal(result.decision, 'no_selection')
  }
  const runtime = { actor: { apiKey: 'offline-actor' }, planner: { apiKey: 'offline-planner' } } as Runtime
  const live = consoleSnapshot(run, runtime).acceptance!.casePlan!.progress!
  assert.equal(live.observedRepeats, 2)
  assert.equal(live.failedRepeats, undefined)
  assert.equal(live.readings, undefined)
  run.stage = 'ready'
  space.status = 'completed'
  assert.deepEqual(consoleSnapshot(run, runtime).acceptance!.casePlan!.progress!.readings![0].failedFor, ['A'])
})

test('a withdrawal removes only the affected verdict and conflicting outputs cannot supply a pass', async () => {
  const { plan, space, rows } = await fixture()
  const first = rows[0]
  const repeat = first.repetitions![0]
  const gaps = () => planGaps(plan, rows, 1, space)
  first.reassessment = { outcome: 'invalid', reason: 'Invalid check', affected: [conditionTitle(space.conditions[0])] }
  assert.equal(gaps().repeatFailed, false)
  assert.deepEqual(gaps().readings[0].measuredFor, ['B'])
  delete first.reassessment
  repeat.candidate = first.candidate
  assert.equal(gaps().repeatUncertain, true)
  assert.equal(gaps().repeatFailed, false)
  assert.equal(gaps().progress.uncertainRepeats, 1)
  assert.deepEqual(gaps().readings[0].unresolvedFor, ['A'])
  assert.equal(resultSummary(rows, 'independent', undefined, undefined, { acceptance: space }).decision, 'no_selection')
})
