import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Comparison, Run } from '../contract.ts'
import { conditionTitle } from '../src/acceptance-contract.ts'
import { acceptanceCoverage, addConditions, assessConditions, proofIndex, recordResults, workspace } from '../src/acceptance-evidence.ts'
import { authorFeedback, beginFinalReview, canRevise, requestRevision, revisionOptions } from '../src/review-round.ts'
import { independentCases, independentRequirements, markFeedbackInputs } from '../src/evidence-overlap.ts'
import { plannedCase, privateProgress } from '../src/private-plan.ts'
import { resultSummary } from '../src/decision.ts'
import { Records } from '../src/records.ts'
import { verifyAcceptance } from '../src/acceptance.ts'
import { dispatchTool } from '../src/session-tools.ts'

function fixture(status: 'pass' | 'fail' = 'pass', candidate = 2) {
  const run: Run = {
    id: 'run', projectId: 'one', title: 'offline', createdAt: 1, updatedAt: 1, mode: 'offline',
    stage: 'validating', phase: 'evaluation', policy: 'independent', selectedAttempt: candidate,
    goal: '保留编号。', planner: 'fixture', actor: 'fixture', harnessVersion: '1', activities: [],
  }
  const space = workspace(run, false)
  const [condition] = addConditions(run, space, [{
    kind: 'behavior', requirement: '保留编号', description: 'private-scope', method: 'private-method',
  }])
  space.basis = { purpose: 'diagnostic', conditions: [condition.id], at: 1, objectives: [], tradeoffs: [] }
  space.casePlan = {
    rationale: 'private-plan', items: [{
      id: 'V1', method: 'selected', count: 1, conditionIds: ['C1'], reservedInputs: [1],
      category: 'routine', purpose: 'private-purpose', capability: 'private-capability', evidence: 'private-evidence',
    }],
  }
  const answer = { output: 'public-visible', durationMs: 1, skillRead: false }
  const pass = { status: 'pass', reason: 'public' } as const
  const row: Comparison = {
    kind: 'validation', source: 'user', planId: 'V1', planSample: 1, reservedIndex: 1, candidateOnly: true,
    check: { label: 'private-label', purpose: 'private-purpose', prompt: 'private-input', expected: 'private-answer', match: 'exact' },
    review: { status: 'accept', reason: 'private-review', covers: [conditionTitle(condition)] },
    candidate: { output: status === 'pass' ? 'private-answer' : 'private-wrong', durationMs: 1, skillRead: true },
    candidateVerdict: { status, reason: 'private-verdict' },
  }
  const trial: Comparison = {
    kind: 'development', source: 'user',
    check: { label: 'public', purpose: 'public', prompt: 'public', expected: 'public-visible', match: 'exact' },
    original: answer, candidate: answer, originalVerdict: pass, candidateVerdict: pass,
  }
  run.comparisons = [trial, row]
  recordResults(run, space)
  const opinion = {
    id: condition.id, proofIds: [space.proofs[1].id],
    status: status === 'pass' ? 'passed' : 'failed', reason: 'private-assessment',
  }
  assert.equal(assessConditions(run, space, [opinion], 'complete').error, undefined)
  space.status = 'completed'
  if (status === 'fail') space.revision = [{ id: condition.id, cause: 'format' }]
  run.coverage = acceptanceCoverage(run, space)
  return { run, space, row, trial, opinion }
}

test('a passing diagnostic hands the selected version to final review exactly once, even across restart', () => {
  const { run, space, row } = fixture()
  space.recoveryKey = 'private-old-recovery'
  space.proposal = { selection: 'adopt', reason: 'private-preference', proofIds: [] }
  assert.ok(beginFinalReview(run))
  assert.equal(run.phase, 'evaluation')
  assert.equal(run.pendingSelection, undefined)
  assert.equal(run.selectedAttempt, 2)
  assert.deepEqual(authorFeedback(run), [])
  assert.equal(run.coverage, undefined)
  assert.equal(run.rounds![0].acceptance!.basis?.purpose, 'diagnostic')
  assert.equal(run.rounds![0].acceptance!.conditions[0].status, 'passed')
  assert.equal(run.rounds![0].comparisons[1].usedInReview, undefined)
  assert.equal(run.rounds![0].coverage![0].status, 'passed')
  const resumed: Run = JSON.parse(JSON.stringify(run))
  const next = workspace(resumed, false)
  assert.equal(next.basis?.purpose, 'final')
  assert.equal(next.status, 'running')
  assert.equal(next.proposal, undefined)
  assert.equal(next.recoveryKey, undefined)
  assert.equal(next.casePlan!.items[0].reservedInputs, undefined)
  assert.equal(next.conditions[0].status, 'unverified')
  assert.equal(canRevise(resumed), false)
  assert.equal(proofIndex(resumed, next)[1].independent, false)
  assert.deepEqual(resumed.comparisons![1].usedInReview, [1])
  const progress = privateProgress(resumed, next)
  assert.equal(progress.progress?.remaining, 1)
  assert.deepEqual(progress.pendingSamples, [{ planId: 'V1', sample: 1 }])
  assert.match(progress.comparisonScope!, /paired/)
  assert.equal(plannedCase(resumed, next, { planId: 'V1' }, ['C1'])!.task, undefined)
  const fresh = structuredClone(row)
  fresh.check.prompt = 'private-second'
  delete fresh.reservedIndex
  resumed.comparisons!.push(fresh)
  recordResults(resumed, next)
  const report = { id: 'C1', status: 'passed', reason: 'confirmed', proofIds: [next.proofs[2].id] }
  assert.equal(assessConditions(resumed, next, [report], 'complete').error, undefined)
  next.status = 'completed'
  assert.equal(beginFinalReview(resumed), false)
  const coverage = acceptanceCoverage(resumed, next)
  assert.deepEqual(coverage[0].independent, [3])
  const result = resultSummary(resumed.comparisons!, 'independent', coverage, undefined, resumed)
  assert.equal(result.assessment.fulfillment, 'met')
  assert.equal(result.assessment.baseline, 'unverified')
  assert.equal(result.assessment.comparison, 'inconclusive')
  assert.equal(result.assessment.independentGains, 0)
  assert.equal(result.decision, 'no_selection')
  assert.equal(resumed.rounds!.length, 1)
  next.basis!.purpose = 'diagnostic'
  assert.equal(beginFinalReview(resumed), false)
  assert.equal(canRevise(resumed), false)
})

test('a retired input does not occupy a planned sample when reselecting or switching candidates', () => {
  for (const candidate of [2, 3]) {
    const { run, row, space } = fixture('fail')
    space.cases.push({ id: 'T1', planId: 'V1', planSample: 1, conditionIds: ['C1'], purpose: 'private', draft: {}, comparison: 2 })
    assert.equal(beginFinalReview(run), false)
    assert.ok(requestRevision(run))
    run.rounds![0].feedback = 'private-free-text'
    assert.deepEqual(authorFeedback(run), [{ candidate: 2, feedback: '请核对答题表现。输出格式不符，涉及原始要求「保留编号」。' }])
    run.selectedAttempt = candidate
    run.comparisons!.push(structuredClone(row))
    const next = workspace(run, false)
    assert.equal(next.basis!.purpose, 'final')
    assert.deepEqual(privateProgress(run, next).pendingSamples, [{ planId: 'V1', sample: 1 }])
    assert.equal(plannedCase(run, next, { planId: 'V1' }, ['C1'])?.task, undefined)
    assert.equal(requestRevision(run), false)
    run.goal += '补充约定。'
    assert.deepEqual(authorFeedback(run), [])
  }
})

test('a fresh final case can reuse the plan slot and resume without a second answer or author callback', async t => {
  const { run, space } = fixture()
  space.cases.push({
    id: 'T1', planId: 'V1', planSample: 1, conditionIds: ['C1'], purpose: 'old private case',
    draft: {}, comparison: 2,
  })
  assert.ok(beginFinalReview(run))
  const calls: string[] = []
  const check = (job: Run, pause: boolean) => verifyAcceptance({
    run: job, log() {},
    request: { signal: t.signal, model: { model: 'offline', apiKey: 'offline-fixture-key', baseUrl: '' } },
    async session(session) {
      const call = async (name: string, args: Record<string, unknown> = {}) => {
        session.onModelActivity?.('started')
        session.onModelActivity?.('completed')
        const response = await dispatchTool(session, { kind: 'tool', name, args })
        return JSON.parse(response.output)
      }
      const state = await call('acceptance_state')
      assert.equal(state.basis.purpose, 'final')
      assert.equal(state.proofs[1].independent, false)
      assert.equal(state.progress.remaining, pause ? 1 : 0)
      const measured = await call('run_case', {
        planId: 'V1', conditionIds: ['C1'], purpose: 'another format', prompt: '输出 003',
        expected: '003', match: 'exact',
      })
      assert.equal(measured.error, undefined)
      assert.equal(measured.proof.independent, true)
      if (pause) return
      await call('submit_assessment', {
        results: [{ id: 'C1', status: 'passed', proofIds: [measured.proof.id], reason: 'fresh result' }],
      })
      assert.equal(session.isDone(), true)
    },
  }, {
    async checkIndependent({ check, requirements }) {
      assert.ok(check)
      calls.push('review')
      return {
        kind: 'validation', source: 'agent', check,
        review: { status: 'accept', reason: 'verified', covers: requirements },
      }
    },
    async execute(row) {
      calls.push(row.check.prompt)
      row.candidate = { output: '003', durationMs: 1, skillRead: true }
      row.candidateVerdict = { status: 'pass', reason: 'confirmed' }
    },
  })
  await assert.rejects(check(run, true), /尚未提交/)
  const resumed: Run = JSON.parse(JSON.stringify(run))
  await check(resumed, false)
  assert.equal(resumed.acceptance!.status, 'completed')
  assert.equal(beginFinalReview(resumed), false)
  assert.deepEqual(resumed.coverage![0].independent, [3])
  assert.deepEqual(calls, ['review', '输出 003'])
})

test('sealed, unfinished, or unsubstantiated diagnostic results cannot start another assessment', () => {
  for (const pending of ['seal', 'missing', 'draft', 'grading', 'gap']) {
    const { run, row, space } = fixture()
    if (pending === 'seal') row.seal = { binding: 'locked', risks: [], durations: {} }
    if (pending === 'missing') delete row.candidateVerdict
    if (pending === 'draft') run.pendingReviews = [1]
    if (pending === 'grading') row.candidateVerdict!.status = 'uncertain'
    if (pending === 'gap') space.casePlan!.items[0].count++
    assert.equal(beginFinalReview(run), false, pending)
    assert.equal(run.rounds, undefined)
  }
})

test('selection input identity ignores expected answers and public labels, preserving earlier exclusions', () => {
  const { run, row, trial } = fixture()
  const reused = structuredClone(row)
  reused.check.expected = 'changed'
  reused.check.label = 'renamed'
  reused.usedInReview = [1]
  run.rounds = [{ candidate: 1, comparisons: [trial], at: 1, feedback: '' }, { candidate: 3, comparisons: [row], at: 2, feedback: '' }]
  const priorPublic = { ...row, check: trial.check }
  run.comparisons = [reused, priorPublic]
  markFeedbackInputs(run)
  assert.deepEqual(run.comparisons.map(r => r.usedInReview), [[1, 2], [1]])
  assert.equal(independentCases(run.comparisons).size, 0)
  assert.deepEqual(independentRequirements({ ...row, source: 'history' }), [])
})

test('the same measured failure in one project cannot return repeatedly under a new candidate number', t => {
  const records = new Records(':memory:')
  t.after(() => records.close())
  const first = fixture('fail')
  assert.ok(requestRevision(first.run, records))
  first.run.stage = 'cancelled'
  records.put(first.run)
  const { run, row } = fixture('fail', 3)
  run.id = 'later'
  row.source = 'history'
  row.candidate!.durationMs = 500
  assert.deepEqual(revisionOptions(run, records), [])
  assert.equal(requestRevision(run, records), false)
  row.candidate!.output = 'another-private-wrong'
  assert.equal(revisionOptions(run, records).length, 1)
  row.candidate!.output = 'private-wrong'
  run.harnessVersion = '2'
  assert.equal(revisionOptions(run, records).length, 1)
  run.harnessVersion = '1'
  run.projectId = 'unrelated'
  assert.ok(requestRevision(run, records))
  assert.doesNotMatch(run.rounds![0].feedback, /private/)
})
