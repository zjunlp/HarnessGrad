import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Comparison, Run } from '../contract.ts'
import { conditionTitle } from '../src/acceptance-contract.ts'
import { acceptanceCoverage, addConditions, assessConditions, proofIndex, recordResults, workspace } from '../src/acceptance-evidence.ts'
import { checkedRevision, requestRevision, revisionOptions } from '../src/review-round.ts'
import { Records } from '../src/records.ts'
import { designTool } from '../src/designer.ts'
import { trials } from '../src/trials.ts'

function fixture() {
  const run: Run = {
    id: 'r', title: 'fixture', goal: '保留编号。按要求排序。', mode: 'offline',
    createdAt: 0, updatedAt: 0, selectedAttempt: 1, policy: 'independent',
    stage: 'validating', actor: 'fixture', planner: 'fixture', harnessVersion: 'fixture', activities: [],
  }
  const space = workspace(run, false)
  const [condition] = addConditions(run, space, [{
    kind: 'behavior', requirement: '保留编号', description: 'private-scope', method: 'private-inspection',
  }])
  const row: Comparison = {
    kind: 'validation', source: 'user',
    check: { label: 'private-label', purpose: 'private-purpose', prompt: 'private-input',
      expected: 'private-expected', match: 'exact' },
    review: { status: 'accept', reason: 'private-review', covers: [conditionTitle(condition)] },
    candidate: { output: 'private-output', durationMs: 1, skillRead: true },
    originalVerdict: { status: 'pass', reason: 'private-baseline' },
    candidateVerdict: { status: 'fail', reason: 'private-verdict' },
  }
  run.comparisons = [row]
  recordResults(run, space)
  const opinion = { id: 'C1', proofIds: ['V1P1'], status: 'failed', reason: 'private-assessment' }
  assert.equal(assessConditions(run, space, [opinion], 'complete').error, undefined)
  space.status = 'completed'
  return { run, space, row, opinion }
}

test('only an explicit, substantiated handoff reaches the author', () => {
  const { run, space, row, opinion } = fixture()
  assert.equal(requestRevision(run), false)
  space.revision = [{ id: 'C1', cause: 'format' }]
  row.reassessment = { outcome: 'unresolved', reason: 'private-ruling' }
  assert.equal(requestRevision(run), false)
  delete row.reassessment
  assessConditions(run, space, [{ ...opinion, status: 'unverified' }], 'complete')
  assert.equal(requestRevision(run), false)
  assessConditions(run, space, [opinion], 'complete')
  for (const cause of ['private-answer', '__proto__', 'constructor'])
    assert.equal(checkedRevision(revisionOptions(run), [{ id: 'C1', cause }]), undefined)
  assert.equal(requestRevision(run), true)
  assert.equal(run.rounds![0].feedback, '请核对答题表现。输出格式不符，涉及原始要求「保留编号」。')
  assert.deepEqual(run.comparisons, [])
})

test('reference feedback stays bound to the authorized user passage and retains the archived version', () => {
  const { run, space, row, opinion } = fixture()
  const authorityQuote = '按附件分派。'
  run.goal = authorityQuote
  run.reference = '退款归 RF 组。'
  space.conditions = []
  space.proofs = []
  const [rule] = addConditions(run, space, [{
    kind: 'behavior', source: 'reference', authorityQuote, requirement: run.reference,
    description: 'private-description', method: 'private-method',
  }])
  row.review!.covers = [conditionTitle(rule)]
  recordResults(run, space)
  assert.equal(assessConditions(run, space, [opinion], 'complete').error, undefined)
  space.revision = [{ id: rule.id, cause: 'incorrect' }]
  const reference = run.reference
  run.reference += '附加条款'
  assert.equal(requestRevision(run), false)
  run.reference = reference
  assert.equal(requestRevision(run), true)
  assert.match(run.rounds![0].feedback, /退款归 RF 组/)
  assert.doesNotMatch(run.rounds![0].feedback, /private/)
  run.selectedAttempt = 2
  const next = workspace(run, false)
  assert.equal(next.conditions[0].requirementVersion, rule.requirementVersion)
  assert.equal(next.conditions[0].source, 'reference')
  assert.equal(next.conditions[0].status, 'missing')
  assert.equal(run.rounds![0].acceptance!.conditions[0].status, 'failed')
})

test('final evaluation cannot return private feedback, even on a persisted explicit request', () => {
  const { run, space } = fixture()
  space.basis = { purpose: 'final', at: 1, objectives: [], tradeoffs: [], conditions: ['C1'] }
  space.revision = [{ id: 'C1', cause: 'incorrect' }]
  assert.deepEqual(revisionOptions(run), [])
  assert.equal(requestRevision(run), false)
  assert.equal(run.rounds, undefined)
})

test('reselecting a version preserves sealed findings but cannot reuse any input used for selection', () => {
  const { run, space, row } = fixture()
  const [other] = addConditions(run, space, [{
    kind: 'behavior', requirement: '按要求排序', description: 'private-sort', method: 'private-method',
  }])
  const ordered = structuredClone(row)
  ordered.check.prompt = 'private-ordered'
  ordered.review!.covers = [conditionTitle(other)]
  ordered.candidateVerdict!.status = 'pass'
  run.comparisons!.push(ordered)
  recordResults(run, space)
  assert.equal(assessConditions(run, space, [{
    id: other.id, status: 'passed', proofIds: ['V1P2'], reason: 'correct order',
  }], 'complete').error, undefined)
  assert.deepEqual(acceptanceCoverage(run, space)[1].independent, [2])
  space.revision = [{ id: 'C1', cause: 'incorrect' }]
  assert.ok(requestRevision(run))
  const sealed = structuredClone(run.rounds!)
  run.comparisons = run.rounds![0].comparisons
  const reopened = workspace(run, false)
  assert.equal(reopened.status, 'running')
  assert.equal(reopened.conditions[1].status, 'unverified')
  assert.deepEqual(acceptanceCoverage(run, reopened)[1].independent, [])
  assert.deepEqual(proofIndex(run, reopened).map((p) => p.usedInReview), [[1], [1]])
  assert.deepEqual(proofIndex(run, reopened)[0].failedFor, ['C1'])
  assert.deepEqual(revisionOptions(run), [])
  assert.deepEqual(run.rounds!, sealed)
})

test('a different candidate cannot elicit another signal on a retired input', () => {
  const { run, space, row, opinion } = fixture()
  space.revision = [{ id: 'C1', cause: 'incorrect' }]
  assert.ok(requestRevision(run))
  run.selectedAttempt = 2
  run.comparisons = [{ ...row, source: 'history' }]
  const later = workspace(run, false)
  recordResults(run, later)
  const report = { ...opinion, proofIds: ['V2P1'] }
  assert.equal(assessConditions(run, later, [report], 'complete').error, undefined)
  assert.equal(later.conditions[0].status, 'failed')
  assert.deepEqual(revisionOptions(run), [])
  later.revision = [{ id: 'C1', cause: 'order' }]
  later.status = 'completed'
  assert.equal(requestRevision(run), false)
})

test('a deferred assessment resumes on the same version without handing back the same observation', () => {
  const { run, space, row } = fixture()
  space.revision = [{ id: 'C1', cause: 'incorrect' }]
  addConditions(run, space, [{
    kind: 'behavior', requirement: '按要求排序', description: 'private-sort', method: 'private-method',
  }])
  space.deferred = ['C2']
  assert.equal(requestRevision(run), true)
  const archived = JSON.stringify(run.rounds)
  run.comparisons = [{ ...row, kind: 'development', check: { ...row.check, prompt: 'public' } }, row]
  const opened = workspace(run, false)
  assert.equal(opened.status, 'running')
  assert.equal(opened.revision, undefined)
  assert.equal(opened.proofs[0].comparison, 2)
  assert.equal(opened.proofs[0].id, space.proofs[0].id)
  assert.deepEqual(revisionOptions(run), [])
  opened.notes.push('checkpoint')
  const resumed: Run = JSON.parse(JSON.stringify(run))
  assert.deepEqual(workspace(resumed, false).notes, ['checkpoint'])
  assert.equal(JSON.stringify(run.rounds), archived)
  const other = structuredClone(row)
  other.check.prompt = 'second-private-input'
  other.review!.covers = [conditionTitle(opened.conditions[1])]
  run.comparisons.push(other)
  recordResults(run, opened)
  const opinion = { id: 'C2', status: 'failed', reason: 'private-sort', proofIds: ['V1P3'] }
  assert.equal(assessConditions(run, opened, [opinion], 'complete').error, undefined)
  opened.status = 'completed'
  opened.revision = [{ id: 'C2', cause: 'order' }]
  assert.equal(requestRevision(run), true)
  assert.equal(run.rounds!.length, 2)
  assert.doesNotMatch(run.rounds![1].feedback, /private|保留编号/)
  run.comparisons = run.rounds![1].comparisons
  assert.deepEqual(workspace(run, false).notes, ['checkpoint'])
  assert.equal(run.acceptance?.status, 'completed')
  assert.equal(requestRevision(run), false)
})

test('updated citations reopen only source verification on an unchanged installation', () => {
  const { run, space, row } = fixture()
  const [source] = addConditions(run, space, [{
    kind: 'source', requirement: '保留编号', description: 'source', method: 'private-method',
  }])
  space.proofs.push({
    id: 'citation', kind: 'inspect_citation', status: 'uncertain',
    summary: 'private', at: 1, conditionIds: [source.id],
  })
  const opinion = { id: source.id, status: 'passed', reason: 'private-source', proofIds: ['citation'] }
  assert.equal(assessConditions(run, space, [opinion], 'complete').error, undefined)
  space.revision = [{ id: 'C1', cause: 'incorrect' }]
  assert.equal(requestRevision(run), true)
  run.comparisons = [row]
  run.attempts = [{
    changes: [], skills: [], reason: 'fixture',
    citations: [{ component: 'fixture', evidenceId: 'new', claim: 'replacement' }],
  }]
  const opened = workspace(run, false)
  assert.equal(opened.status, 'running')
  assert.deepEqual(opened.conditions[0], space.conditions[0])
  assert.equal(opened.conditions[1].status, 'missing')
  assert.deepEqual(opened.proofs[1].conditionIds, [])
  assert.deepEqual(space.proofs[1].conditionIds, [source.id])
})

test('a partially withdrawn key stays in the sealed assessment and out of later grading', async (t) => {
  const { run, row } = fixture()
  const control = structuredClone(row)
  control.check.prompt = 'valid-input'
  control.check.expected = 'valid-reference'
  control.reassessment = { outcome: 'confirmed', reason: 'checked' }
  const measures = ['invalid', 'surviving']
  row.source = 'agent'
  row.check.match = 'rubric'
  row.check.requirements = measures
  row.review!.covers = measures
  row.originalVerdict = { status: 'uncertain', reason: 'withdrawn', findings: [
    { status: 'uncertain', reason: 'withdrawn', requirement: measures[0] },
    { status: 'pass', reason: 'checked', requirement: measures[1] },
  ] }
  row.candidateVerdict = { status: 'fail', reason: 'private', findings: [
    { status: 'uncertain', reason: 'withdrawn', requirement: measures[0] },
    { status: 'fail', reason: 'wrong order', requirement: measures[1] },
  ] }
  row.reassessment = {
    outcome: 'invalid', affected: [measures[0]], reason: 'private',
    original: { status: 'fail', reason: 'private-baseline' },
    candidate: { status: 'fail', reason: 'private-verdict' },
  }
  const withdrawn = structuredClone(row)
  withdrawn.check.prompt = 'withdrawn'
  withdrawn.reassessment = { outcome: 'unresolved', reason: 'private' }
  const stale = structuredClone(row)
  stale.source = 'history'
  delete stale.reassessment
  run.rounds = [
    { at: 1, candidate: 1, comparisons: [row, withdrawn, control], feedback: 'fixture' },
    { at: 2, candidate: 2, comparisons: [stale], feedback: 'fixture' },
  ]
  const archived = structuredClone(run.rounds)
  const records = new Records(':memory:')
  t.after(() => records.close())
  const forbidden = async () => assert.fail('no model should be called')
  const runner = trials(run, undefined, records, {
    designTool, session: forbidden, acceptanceSession: forbidden, grade: forbidden, actors: {},
    designChecks: forbidden, createTask: forbidden,
    async reviewTask(input) {
      assert.deepEqual(input.previous, ['valid-input', 'private-input', 'withdrawn'])
      assert.doesNotMatch(JSON.stringify(input), /private-expected|private-verdict/)
      return { status: 'accept', reason: 'checked', covers: measures }
    },
  }, { signal: t.signal, model: { baseUrl: '', model: 'fixture', apiKey: 'offline' } }, () => {})
  const locked = await runner.validation([], 1)
  assert.deepEqual(locked, archived[0].comparisons)
  const next = await runner.validation([], 3)
  assert.equal(next.length, 1)
  assert.deepEqual(next[0].check, control.check)
  assert.equal(next[0].originalVerdict?.status, 'pass')
  assert.equal(next[0].source, 'history')
  assert.equal(next[0].candidateVerdict, undefined)

  const request = { purpose: 'replacement', requirements: measures, prior: [next[0].check] }
  await assert.rejects(runner.checkIndependent({ ...request, draft: {}, check: row.check }), /重复/)
  const fresh = await runner.checkIndependent({
    ...request, draft: {}, check: { ...control.check, prompt: 'new-input' },
  })
  assert.equal(fresh.review?.status, 'accept')
  assert.deepEqual(run.rounds, archived)
})

test('reselecting a completed version restores unresolved reservations to its own plan after restart', async t => {
  const { run, space, row } = fixture()
  space.casePlan = {
    rationale: 'reserve a second observation',
    items: [{
      id: 'V2', method: 'selected', count: 2, reservedInputs: [2, 1], conditionIds: ['C1'],
      category: 'routine', purpose: 'fixture', capability: 'fixture', evidence: 'fixture',
    }],
  }
  row.reservedIndex = 2
  run.validation = { prompt: 'unreviewed', expected: 'ok', exact: true }
  run.additionalValidations = [{ prompt: row.check.prompt, expected: row.check.expected, exact: true }]
  run.pendingReviews = [1]
  space.revision = [{ id: 'C1', cause: 'incorrect' }]
  assert.ok(requestRevision(run))
  const copy = structuredClone(run)
  const records = new Records(':memory:')
  t.after(() => records.close())
  const forbidden = async () => assert.fail('unexpected model call')
  const trialsFor = (next: Run) => trials(next, undefined, records, {
    actors: {}, designTool, session: forbidden, acceptanceSession: forbidden,
    grade: forbidden, designChecks: forbidden, createTask: forbidden,
    async reviewTask({ check, previous, requirements }) {
      assert.equal(check.prompt, 'unreviewed')
      assert.deepEqual(previous, ['private-input'])
      return { status: 'accept', reason: 'ok', covers: requirements }
    },
  }, { signal: t.signal, model: { baseUrl: '', model: 'fixture', apiKey: 'offline' } }, () => {})
  copy.comparisons = await trialsFor(copy).validation([], 1)
  assert.deepEqual(copy.pendingReviews, [1])
  const restored = workspace(copy, false)
  assert.equal(restored.status, 'running')
  assert.deepEqual(copy.comparisons[0].usedInReview, [1])
  const recovered = await trialsFor(structuredClone(copy)).reviewReserved(1)
  assert.equal(recovered.planId, 'V2')
  assert.equal(recovered.planSample, 2)
  assert.equal(recovered.candidateOnly, true)
  assert.equal(recovered.usedInReview, undefined)
  assert.equal(copy.rounds![0].acceptance!.status, 'completed')
})

test('a sealed reservation cannot be dispatched as a replay or silently replaced after revision', async t => {
  const { run, space, row } = fixture()
  const unopened: Comparison = {
    kind: 'validation', source: 'user', reservedIndex: 1,
    check: { ...row.check, prompt: 'sealed-private-input' },
    seal: { risks: ['H1'], binding: 'locked', durations: { original: 10, candidate: 20 } },
    executionIds: { original: 'sealed-original', candidate: 'sealed-candidate' },
  }
  run.validation = { prompt: unopened.check.prompt, expected: 'private-expected', exact: true }
  run.comparisons!.push(unopened)
  space.revision = [{ id: 'C1', cause: 'incorrect' }]
  assert.ok(requestRevision(run))
  const archived = structuredClone(run.rounds)
  const records = new Records(':memory:')
  t.after(() => records.close())
  const forbidden = async () => assert.fail('a sealed row cannot trigger a review')
  for (const candidate of [1, 2]) {
    const copy = structuredClone(run)
    copy.selectedAttempt = candidate
    const runner = trials(copy, undefined, records, {
      actors: {}, designTool, session: forbidden, acceptanceSession: forbidden,
      grade: forbidden, designChecks: forbidden, createTask: forbidden, reviewTask: forbidden,
    }, { signal: t.signal, model: { baseUrl: '', model: 'fixture', apiKey: 'offline' } }, () => {})
    copy.comparisons = await runner.validation([], candidate)
    assert.deepEqual(copy.comparisons.map(c => c.check.prompt), [row.check.prompt])
    assert.deepEqual(copy.pendingReviews, [1])
    assert.equal(workspace(copy, false).status, 'running')
    await assert.rejects(runner.reviewReserved(1), /不能重新派发/)
    assert.deepEqual(copy.rounds, archived)
  }
})
