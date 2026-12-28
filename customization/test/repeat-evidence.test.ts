import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Comparison, Run } from '../contract.ts'
import { conditionTitle, type AcceptanceCondition, type AcceptanceSpace } from '../src/acceptance-contract.ts'
import { acceptanceCoverage, assessConditions, proofIndex, recordResults } from '../src/acceptance-evidence.ts'
import { repeatEvidence } from '../src/repeat-evidence.ts'
import { consoleSnapshot } from '../src/console-snapshot.ts'
import type { Runtime } from '../src/config.ts'
import { resultSummary } from '../src/decision.ts'
import { evaluateAnswers, prepareGrading, type GradingContext } from '../src/evaluation/engine.ts'
import { digest, taskInput } from '../src/execution.ts'
import type { Execution } from '../src/project-contract.ts'

async function fixture() {
  const conditions: AcceptanceCondition[] = ['A', 'B'].map(id => ({
    id, kind: 'behavior', requirement: 'Copy ' + id, description: 'Exact value', method: 'Compare text', status: 'missing',
  }))
  const covers = conditions.map(conditionTitle)
  const space: AcceptanceSpace = {
    id: 'test', startedAt: 1, updatedAt: 1, status: 'running', notes: [], candidate: 1, conditions,
    proofs: [], cases: [],
  }
  const receipts: Execution[] = []
  const ctx: GradingContext = {
    signal: new AbortController().signal, model: { model: 'test', baseUrl: 'https://model.invalid', apiKey: 'offline' },
    receipts, grade: async () => assert.fail('No model expected'),
  }
  async function measure(n: number, partial: boolean, wrongRepeat: boolean) {
    const outputs: Record<string, string> = { 'a.txt': 'A' + n, 'b.txt': 'B' + n }
    const row: Comparison = {
      kind: 'validation', source: 'agent',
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
        input: taskInput(row.check), environment: 'demo', at: 10, endedAt: 20, answerDigest: digest(item[side]),
      })
      const [v] = await evaluateAnswers(item, [side], ctx)
      assert.equal(v.status, wrong ? 'fail' : 'pass')
      item[side === 'original' ? 'originalVerdict' : 'candidateVerdict'] = v
    }
    await answer(row, 'original', n + '-original', true)
    await answer(row, 'candidate', n + '-candidate', false)
    await answer(repeat, 'candidate', n + '-repeat', wrongRepeat)
    row.repetitions = [repeat]
    space.cases.push({ id: 'T' + n, comparison: n,
      conditionIds: ['A', 'B'], purpose: 'copy', draft: {} })
    return row
  }
  const rows = [await measure(1, true, true), await measure(2, false, false)]
  const run = { stage: 'validating', comparisons: rows, acceptance: space, selectedAttempt: 1 } as Run
  recordResults(run, space)
  return { space, rows, run }
}

test('partial coverage and a passing replacement never hide a measured repeat failure', async () => {
  const { space, rows, run } = await fixture()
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
  const readings = [...repeatEvidence(rows, 'candidate', 'validation', space.conditions).values()].flat()
  assert.equal(readings.length, 2)
  assert.equal(readings.filter(item => item.status === 'fail').length, 1)
  assert.deepEqual(readings[0].failedFor, ['A'])
  const result = resultSummary(rows, coverage, undefined, { acceptance: space })
  assert.equal(result.assessment.fulfillment, 'unmet')
  const runtime = { actor: { apiKey: 'offline-actor' }, planner: { apiKey: 'offline-planner' } } as Runtime
  const live = consoleSnapshot(run, runtime)
  assert.equal(live.acceptance?.conditions?.length ?? 0, 0)
  run.stage = 'ready'
  space.status = 'completed'
  assert.equal(consoleSnapshot(run, runtime).acceptance!.conditions[0].status, 'failed')
})

test('conflicting repeat verdicts for identical outputs cannot supply a pass', async () => {
  const { space, rows } = await fixture()
  const first = rows[0]
  const repeat = first.repetitions![0]
  repeat.candidate = first.candidate
  const readings = [...repeatEvidence(rows, 'candidate', 'validation', space.conditions).values()].flat()
  assert.equal(readings[0].status, 'uncertain')
  assert.deepEqual(readings[0].unresolvedFor, ['A'])
  assert.equal(resultSummary(rows, undefined, undefined, { acceptance: space }).assessment.fulfillment, 'unverified')
})
