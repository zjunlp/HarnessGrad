import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Comparison, Run } from '../contract.ts'
import { conditionTitle } from '../src/acceptance-contract.ts'
import { addConditions, workspace } from '../src/acceptance-evidence.ts'
import { resultSummary } from '../src/decision.ts'
import { reviewScenario } from '../src/evidence.ts'
import { evidenceReport } from '../src/evidence-report.ts'
import { declareScenarios, scenarioCheck, scenarioProtocol } from '../src/usage-scenarios.ts'

const request = '核对'
const detail = '请把今天的两笔未税金额 40 和 2 元相加。'
const model = { model: 'fixture', apiKey: 'offline-test-key', baseUrl: 'https://example.invalid' }
function setup() {
  const run: Run = {
    id: 'synthetic', title: 'audit', mode: 'offline', stage: 'validating', planner: 'fixture',
    actor: 'fixture', harnessVersion: '1', createdAt: 1, updatedAt: 1, activities: [],
    policy: 'independent', deliveryReview: true, dailyRequest: request, goal: '每天只说核对并输出总价',
  }
  declareScenarios(run, [{ request }], model.apiKey)
  const space = run.acceptance = workspace(run)
  const covers = addConditions(run, space, ['日常话术', '合计'].map((description, i) => ({
    scope: 'required', kind: 'behavior', requirement: run.goal, method: '试用', description,
    ...(!i && { dailyRequest: request }),
  }))).map(conditionTitle)
  return { run, space, covers }
}

test('a reused result cannot supply a missing independent measurement for an everyday request', () => {
  const { run, space, covers } = setup()
  const row: Comparison = {
    kind: 'validation', source: 'agent',
    check: scenarioCheck(run, {
      prompt: request, purpose: 'check', label: 'invoice', expected: '42', match: 'rubric', requirements: covers,
    }, true),
    review: { status: 'accept', reason: 'reviewed', covers, independentCoverage: [covers[0]] },
    candidate: { output: '41', durationMs: 1, skillRead: true },
    candidateVerdict: { status: 'fail', reason: 'wrong sum', findings: [
      { requirement: covers[0], status: 'uncertain', reason: 'inconclusive' },
      { requirement: covers[1], status: 'fail', reason: 'wrong sum' },
    ] },
    original: { output: '42', durationMs: 1, skillRead: false },
    originalVerdict: { status: 'pass', reason: 'correct' },
  }
  run.comparisons = [row]
  space.candidate = 1
  space.status = 'completed'
  run.stage = 'ready'
  const report = () => {
    run.assessment = resultSummary([row], 'independent', undefined, undefined, run).assessment
    return evidenceReport(run)!
  }
  const unknown = report()
  assert.deepEqual(unknown.scenarios[0].tested, [1])
  assert.deepEqual(unknown.scenarios[0].independent, [])
  assert.equal(unknown.independent.failed, 0)
  assert.equal(run.assessment?.independentPairs, 0)
  // Fresh evidence of another behavior still does not verify the trigger.
  row.review!.independentCoverage = [covers[1]]
  assert.deepEqual(report().scenarios[0].independent, [])
  assert.equal(run.assessment?.independentPairs, 1)
  row.review!.independentCoverage = covers
  row.candidateVerdict!.findings![0].status = 'fail'
  assert.deepEqual(report().scenarios[0].independent, [1])
  assert.equal(report().independent.failed, 1)
  delete space.conditions[0].dailyRequest
  assert.deepEqual(report().scenarios[0].tested, [1])
  assert.deepEqual(report().scenarios[0].independent, [])
  assert.match(run.assessment!.gaps!.join(''), /日常请求/)
})


test('reviewers receive the fixed daily wording only when this case can measure it', () => {
  const { run } = setup()
  const protocol = scenarioProtocol(run)!
  const check: Comparison['check'] = { prompt: detail, label: 'sum', purpose: 'sum', match: 'rubric', expected: '42', protocol }
  const result = reviewScenario(check)
  assert.equal(result.requestScope, 'other')
  assert.equal('dailyRequest' in result.protocol!, false)
  assert.equal(result.protocol!.scenario, 'unknown')
  assert.equal(result.protocol!.basis, 'inferred')
  assert.equal(result.protocol!.scenarioEvidence, undefined)
  assert.equal(check.protocol?.dailyRequest, request)
  const exact = { ...check, prompt: request }
  assert.deepEqual(reviewScenario(exact), { protocol, requestScope: 'daily' })
  const instructed: Comparison['check'] = {
    ...exact, fileTask: { inputs: {}, outputs: { 'result.txt': '42' }, actorView: 'instructed' },
  }
  assert.deepEqual(reviewScenario(instructed), result)
})
