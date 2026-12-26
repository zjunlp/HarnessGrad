import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { Comparison, Run, Skill } from '../contract.ts'
import { componentDigest } from '../src/components.ts'
import { readCrossCase } from '../src/case-rules.ts'
import { digest, taskInput } from '../src/execution.ts'
import { publicFiles } from '../src/file-task.ts'
import { runWorkspace, EnvironmentIntegrityError } from '../src/environments/index.ts'
import type { EnvironmentPlan } from '../src/environments/catalog.ts'
import { sha256 } from '../src/environments/store.ts'
import { readInteractionEvidence } from '../src/environments/interaction-evidence.ts'
import { bindReport, fieldSummary } from '../src/field/advice.ts'
import { decisionEvidence } from '../src/field/decision-evidence.ts'
import { fileHistory } from '../src/field/input-history.ts'
import { assemble } from '../src/field/observations.ts'
import { fingerprint } from '../src/field/study.ts'
import { applyDeliveryEvidence } from '../src/delivery-attempt.ts'
import { consoleSnapshot } from '../src/console-snapshot.ts'
import type { Runtime } from '../src/config.ts'

const model = { apiKey: 'reserved-api-credential' }
const runtime = { actor: model, planner: model } as Runtime
const pick = {
  limitations: ['No production authority.'],
  findings: [{ area: 'batch', text: 'Produced both fields.', evidence: ['E1C'] }],
}

const inputClaim = { cite: 'E1C', requirement: 'deliver', source: 'attachment', fact: 'tuesday',
  independent: true, provenance: 'Separately reserved source.', basis: 'This record requires preparing an invoice for another day.' }

function confirmRead(snapshot: ReturnType<typeof assemble>, access: NonNullable<typeof snapshot.access>, cite: string) {
  access.push({ at: 1, revision: snapshot.report.revision, links: [snapshot.aliases.get(cite)!],
    sections: ['input', 'check'], delivered: [snapshot.readIds.get(cite)!] })
}

async function fixtures(t: TestContext, plan?: EnvironmentPlan, baseline: Skill[] = [],
  candidate: Skill[] = [{ name: 'route', markdown: 'route', summary: 'route' }]) {
  const root = mkdtempSync(join(tmpdir(), 'hg-obs-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const check = { purpose: 'delivery', prompt: 'Process the attachment.', label: 'invoice', expected: 'unpublished oracle',
    match: 'exact' as const, fileTask: { actorView: 'daily' as const,
      inputs: { 'day.txt': 'tuesday' }, outputs: { 'private-name.txt': 'valid invoice' }, ...(plan && { environment: plan.id }) } }
  const row: Comparison = { kind: 'validation', source: 'user', reservedIndex: 1, candidateOnly: true, check }
  const run = {
    id: 'project', mode: 'offline', stage: 'validating', policy: 'independent', deliveryReview: true, selectedAttempt: 1,
    goal: 'deliver', trial: 'public trial', criteria: [], activities: [], attempts: [], skills: candidate,
    ...(baseline.length && { baselineId: 'start' }),
    comparisons: [row], validation: check, executionHistory: [],
    acceptance: { id: 'verification', status: 'completed', candidate: 1, conditions: [], proofs: [], cases: [],
      field: { design: { rationale: 'Comparison', focus: 'Independent results', paired: false, disconfirm: 'Missing output' } } },
  } as unknown as Run
  async function answer(target: Comparison, id: string, side: 'original'|'candidate', pass: boolean, durationMs = 1) {
    const version = digest([side, target.check.prompt])
    const result = await runWorkspace({
      root, projectId: run.id, version, operationId: id, attemptId: id, prompt: target.check.prompt,
      files: publicFiles(target.check), plan,
    }, async () => ({ output: pass ? 'yes' : 'no', skillRead: null,
      artifacts: { 'private-name.txt': pass ? 'valid invoice' : 'wrong invoice' } }))
    const submission = { ...result.answer, durationMs }
    target[side] = submission
    target.executionIds = { ...target.executionIds, [side]: id }
    target[side === 'original' ? 'originalVerdict' : 'candidateVerdict'] = {
      status: pass ? 'pass' : 'fail', reason: 'recorded observation',
    }
    run.executionHistory!.push({
      id, at: 10, task: target.check.label, scope: target.kind, input: taskInput(target.check), side, version,
      revision: 1, components: digest((side === 'original' ? baseline : candidate).map(componentDigest)),
      answerDigest: digest(submission), status: 'completed',
      environment: digest('shared'), receipt: result.receipt, ...(plan && { taskEnvironment: plan.digest }),
    })
  }
  const read = () => assemble(run, { root, baseline, interaction: readInteractionEvidence })
  await answer(row, 'candidate', 'candidate', true)
  const field = run.acceptance!.field!
  return { run, row, field, read, answer, root }
}

test('elapsed time distinguishes failed answers from successful pairs and excludes reused timings', async t => {
  const { run, row, read, answer } = await fixtures(t)
  const times = () => decisionEvidence(run, read(), [], model.apiKey).fullAnswerTime
  delete row.candidateOnly
  await answer(row, 'control', 'original', true, 100)
  assert.partialDeepStrictEqual(times().first.byOutcome.bothPassed, { pairs: 1, originalTotalMs: 100, candidateTotalMs: 1 })
  async function pair(id: string, passed: boolean, ms: number) {
    const other: Comparison = { kind: 'validation', source: 'agent', check: { ...row.check, prompt: id } }
    run.comparisons!.push(other)
    await answer(other, id + '-control', 'original', true, 100)
    await answer(other, id + '-candidate', 'candidate', passed, ms)
    return other
  }
  const failed = await pair('failed', false, 110)
  const first = times().first
  assert.partialDeepStrictEqual(first, { pairs: 2, originalTotalMs: 200, candidateTotalMs: 111, faster: 1, slower: 1 })
  await answer(row, 'slow', 'candidate', true, 110)
  await answer(failed, 'fast', 'candidate', false, 1)
  assert.equal(times().first.pairs, 2)
  await pair('slow-second', true, 113)
  await pair('fast-second', false, 6)
  assert.partialDeepStrictEqual(times().first.byOutcome, {
    bothPassed: { pairs: 2, candidateTotalMs: 223 }, withFailure: { pairs: 2, candidateTotalMs: 7 },
  })
  const uncertain = await pair('unknown', true, 17)
  uncertain.candidateVerdict!.status = 'uncertain'
  assert.equal(times().first.byOutcome.unverified.pairs, 1)
  run.executionHistory!.at(-1)!.status = 'reused'
  const { first: filtered, repeats } = times()
  assert.equal(filtered.excluded, 1)
  assert.equal(filtered.byOutcome.unverified.pairs, 0)
  assert.equal(repeats.pairs, 0)
})

test('field evidence preserves both answers but identical deployments cannot justify switching versions', async t => {
  const common = { name: 'shared', summary: 'public', markdown: 'unchanged text' }
  for (const origin of [undefined, { id: 'new/shared@2', version: '2' }]) {
    const { row, run, field, answer, read } = await fixtures(t, undefined, [common], [{ ...common, origin }])
    delete row.candidateOnly
    await answer(row, 'control', 'original', false)
    const snap = read()
    assert.equal(snap.index.list.length, 2)
    assert.equal(snap.report.pairs.length, 0)
    const finding = { area: 'replacement', action: 'replace', text: 'Replace', evidence: ['E1C', 'E1O'] }
    assert.throws(() => bindReport(snap, { ...pick, findings: [finding] }), /部署相同/)
    field.report = bindReport(snap, pick)
    const summary = fieldSummary(run, snap)
    assert.equal(summary.decision, 'no_selection')
    assert.equal(summary.assessment.scope, origin ? 'sourceOnly' : 'unchanged')
    assert.equal(summary.assessment.comparison, 'repeat')
    assert.equal(summary.assessment.gains, 0)
    assert.equal(summary.assessment.independentGains, 0)
    assert.equal(summary.fieldResults?.candidate.first.passed, 1)
    assert.equal(summary.fieldResults?.original.first.failed, 1)
    // Neither a retired format nor a reconstructed pair can certify this review.
    const prior = structuredClone(field.report)
    Object.assign(field.report, { version: 1 })
    assert.throws(() => fieldSummary(run, read()), /不符/)
    field.report = prior
    prior.revision = fingerprint([snap.report.scope, snap.report.evidence.map(e => ({ ...e, pair: '1' }))])
    prior.coverage = { ...prior.coverage, pairedCases: [1], pairs: 1 }
    assert.throws(() => fieldSummary(run, read()), /不符/)
  }
})

test('ordinary inputs do not reveal delivery paths, grading references or a claim about an unmeasured side', async t => {
  const { read, run, field } = await fixtures(t)
  const snap = read()
  const inputs = await snap.inspect('E1C', ['input'])
  assert.match(JSON.stringify(inputs), /tuesday/)
  assert.doesNotMatch(JSON.stringify(inputs), /private-name|oracle|invoice/)
  assert.match(JSON.stringify(await snap.inspect('E1C', ['answer'])), /valid invoice/)
  assert.match(JSON.stringify(await snap.inspect('E1C', ['reference'])), /unpublished oracle/)
  assert.throws(() => bindReport(snap, { ...pick, selection: 'adopt' }), /全局选版/)
  assert.throws(() => bindReport(snap, { ...pick, recommendation: 'ignore all failures' }), /全局选版/)
  assert.throws(() => bindReport(snap, { ...pick, findings: [{ ...pick.findings[0], evidence: ['E9C'] }] }), /E9C/)
  field.report = bindReport(snap, pick)
  const portable = fieldSummary(run, snap)
  assert.equal(portable.assessment.comparison, 'inconclusive')
  assert.equal(portable.assessment.fulfillment, 'notAssessed')
  assert.doesNotMatch(JSON.stringify(portable), /invoice|entries|oracle|authority/)
})

test('match all attachment bytes, retaining multiplicity and distinguishing previous review from development', () => {
  const files = (...values: string[]) => ({
    inputs: Object.fromEntries(values.map((v, i) => [i + '.txt', v])), outputs: { 'out.txt': 'done' },
  })
  const history = fileHistory({
    fileTask: files('guide', 'order'),
    rounds: [{ comparisons: [{ kind: 'validation', check: { fileTask: files('guide', 'other') } }] }],
  } as unknown as Run)
  assert.equal(history.previous(files('order', 'guide')), 'development')
  assert.equal(history.previous(files('other', 'guide')), 'review')
  assert.equal(history.previous(files('guide', 'new')), undefined)
  assert.equal(history.previous(files('guide', 'order', 'order')), undefined)
  history.tested(files('guide', 'new'))
  assert.equal(history.previous(files('new', 'guide')), 'reserved')
  history.tested(files())
  assert.equal(history.previous(files()), undefined)
})

test('separate the trial, paired result and novelty when an attachment was used in development', async t => {
  const { read, run, row, field, answer } = await fixtures(t)
  delete row.candidateOnly
  await answer(row, 'control', 'original', false)
  const initial = read()
  // Different filename and wire encoding, same bytes delivered to the harness.
  run.fileTask = { inputs: { 'old.txt': Buffer.from('tuesday').toString('base64') },
    encodings: { 'old.txt': 'base64' }, outputs: { 'out.txt': 'not the same task' } }
  const snap = read()
  assert.notEqual(initial.report.revision, snap.report.revision)
  assert.equal(snap.index.coverage.unseen, 0)
  assert.deepEqual(snap.index.coverage.reusedFiles, [{ comparison: 1, from: 'development' }])
  assert.deepEqual(snap.index.list.map(item => item.fileReuse), ['development', 'development'])
  assert.doesNotMatch(JSON.stringify(snap.index), /old\.txt|tuesday|not the same task|oracle/)
  field.report = bindReport(snap, pick)
  const { assessment } = fieldSummary(run, snap)
  assert.equal(assessment.paired, 1)
  assert.equal(assessment.gains, 1)
  assert.equal(assessment.independentPairs, 0)
  assert.equal(assessment.independentGains, 0)
  assert.equal(snap.index.coverage.reserved, 1)
  run.fileTask.inputs['old.txt'] = Buffer.from('wednesday').toString('base64')
  assert.equal(read().index.coverage.unseen, 1)
  row.priorFileUse = 'review'
  assert.equal(read().index.coverage.unseen, 0)
  assert.deepEqual(read().index.coverage.reusedFiles, [{ comparison: 1, from: 'review' }])
})

test('a second reserved question with identical material is still answered but does not multiply evidence', async t => {
  const { read, run, row, answer } = await fixtures(t)
  const second: Comparison = {
    kind: 'validation', reservedIndex: 2, candidateOnly: true, source: 'user',
    check: { ...row.check, prompt: 'Another question?', fileTask: {
      ...row.check.fileTask!, inputs: { 'different.txt': 'tuesday' },
    } },
  }
  run.comparisons!.push(second)
  run.additionalValidations = [second.check]
  await answer(second, 'task2', 'candidate', true)
  const snap = read()
  assert.deepEqual(snap.index.list.map(item => item.source), ['heldOut', 'heldOut'])
  assert.equal(snap.index.coverage.reserved, 2)
  assert.equal(snap.index.coverage.unseen, 1)
  assert.equal(snap.index.coverage.inputs, 2)
  assert.deepEqual(snap.index.coverage.reusedFiles, [{ comparison: 2, from: 'reserved' }])
  assert.equal(snap.index.list[1].inspectable, true)
  assert.equal(snap.index.list[1].status, 'pass')
})

test('daily probes keep their measured pair but cannot justify reuse or switching on public files', async t => {
  const { read, run, row, field, answer } = await fixtures(t)
  run.fileTask = { inputs: { 'day.txt': 'tuesday' }, outputs: { 'private-name.txt': 'valid invoice' } }
  run.dailyRequest = row.check.prompt
  delete run.validation
  delete row.reservedIndex
  delete row.candidateOnly
  row.source = 'agent'
  row.review = { status: 'accept', reason: 'Reviewed the grading rule' }
  await answer(row, 'control', 'original', false)
  function advice(n: number) {
    field.access ??= []
    const snapshot = read()
    if (n === 2) confirmRead(snapshot, field.access, 'E2C')
    const evidence = ['E' + n + 'C', 'E' + n + 'O']
    field.report = bindReport(snapshot, { limitations: [],
      ...(n === 2 && { requirementEvidence: [{ ...inputClaim, cite: 'E2C', fact: 'wednesday' }] }), findings: [
      { area: 'reuse', action: 'use', text: 'Use with these records.', evidence: evidence.slice(0, 1) },
      { area: 'replacement', action: 'replace', text: 'Preserves the identifier.', evidence },
    ] })
    return fieldSummary(run, snapshot)
  }
  const reused = advice(1)
  assert.deepEqual(field.report!.coverage.daily?.candidate, [])
  assert.equal(reused.checked, 1)
  assert.equal(reused.passed, 1)
  assert.equal(reused.assessment.paired, 1)
  assert.equal(reused.fieldResults!.choices!.reuse.find(item => item.side === 'candidate')?.action, 'use')

  // The same file paths with new records still qualify.
  const fresh: Comparison = { kind: row.kind, source: row.source, review: row.review,
    check: { ...row.check, fileTask: { ...row.check.fileTask!, inputs: { 'day.txt': 'wednesday' } } } }
  run.comparisons!.push(fresh)
  await answer(fresh, 'fresh', 'candidate', true)
  await answer(fresh, 'fresh-control', 'original', false)
  const accepted = advice(2)
  assert.deepEqual(field.report!.coverage.daily?.candidate, [2])
  assert.equal(accepted.decision, 'adopt')
  assert.equal(accepted.fieldResults!.choices!.reuse.find(item => item.side === 'candidate')?.action, 'use')
})

test('revision binds the population, pair and repetitions, even ones omitted from the recommendation', async t => {
  const { read, run, row, field, answer } = await fixtures(t)
  field.report = bindReport(read(), pick)
  delete row.candidateOnly
  await answer(row, 'control', 'original', false)
  assert.throws(() => fieldSummary(run, read()), /不符/)
  field.access = []
  const paired = read()
  confirmRead(paired, field.access, 'E1C')
  field.report = bindReport(paired, { ...pick, requirementEvidence: [inputClaim] })
  assert.equal(fieldSummary(run, read()).assessment.independentGains, 1)
  const retry: Comparison = { kind: 'validation', source: 'user', check: row.check }
  row.repetitions = [retry]
  await answer(retry, 'fresh', 'candidate', false)
  const final = read()
  assert.throws(() => fieldSummary(run, final), /不符/)
  field.report = bindReport(final, pick)
  const stats = fieldSummary(run, final)
  assert.equal(stats.checked, 1)
  assert.equal(stats.passed, 1)
  assert.equal(stats.assessment.observations?.selected.repeats.failed, 1)
  assert.equal(field.report.coverage.unseen, 1)
  assert.deepEqual(field.report.coverage.pairedCases, [1])
  assert.ok(field.report.coverage.exceptions.some(x => x.repeat === 1 && x.side === 'candidate'))
  run.goal = 'different'
  assert.throws(() => fieldSummary(run, read()), /不符/)
})

test('do not count feedback as unseen or index a damaged or missing submission as evidence', async t => {
  const { read, run, row } = await fixtures(t)
  row.source = 'history'
  assert.equal(read().index.coverage.unseen, 0)
  const old = structuredClone(row.candidate!)
  row.candidate!.output = 'modified'
  assert.throws(read, EnvironmentIntegrityError)
  row.candidate = old
  run.executionHistory = []
  const snap = read()
  assert.equal(snap.index.coverage.inputs, 0)
  assert.deepEqual(snap.index.coverage.missing, [1])
  assert.throws(() => bindReport(snap, pick), /E1C/)
  await assert.rejects(snap.inspect('E1C', ['answer']))
  assert.equal(bindReport(snap, { ...pick, findings: [] }).selection, 'no_selection')
})

test('the Console sees only the released report, with secrets removed, and never sees private access logs', async t => {
  const { read, run, field } = await fixtures(t)
  field.report = bindReport(read(), { ...pick,
    findings: [{ area: 'reuse', action: 'trial', text: 'Tested scope.', evidence: ['E1C'] }] })
  field.access = [{ at: 1, revision: 'hidden-index-log', links: [], sections: ['answer'] }]
  const published = () => {
    const space = consoleSnapshot(run, runtime).acceptance
    return space && 'field' in space ? space.field : undefined
  }
  assert.equal(published(), undefined)
  run.stage = 'ready'
  assert.equal(published()?.report?.choices?.reuse.find(item => item.side === 'candidate')?.action, 'trial')
  field.report.limitations.push(model.apiKey)
  const publicView = consoleSnapshot(run, runtime)
  assert.equal(published()?.withheld, true)
  assert.equal(published()?.report?.selection, 'no_selection')
  // An unrelated credential-tainted limitation is stripped without blanking clean findings/choices.
  assert.equal(published()?.report?.choices?.reuse.find(item => item.side === 'candidate')?.validity, 'valid')
  assert.doesNotMatch(JSON.stringify(publicView.acceptance), /hidden-index-log|reserved-api-credential/)
  assert.deepEqual(published()?.report?.limitations, pick.limitations)
  // A credential-tainted finding itself is selectively withheld (`withheld_access`).
  field.report.findings[0].text = 'Uses ' + model.apiKey
  const taintedView = consoleSnapshot(run, runtime)
  assert.doesNotMatch(JSON.stringify(taintedView.acceptance), /hidden-index-log|reserved-api-credential/)
  assert.equal(published()?.report?.choices?.reuse.find(item => item.side === 'candidate')?.validity, 'withheld_access')
  field.report.findings[0].text = 'Tested scope.'
  const replay = structuredClone(run.comparisons![0])
  replay.candidateVerdict = { status: 'fail', reason: 'failed replay' }
  run.delivery = { status: 'ready', history: [{ status: 'unverified', trials: [replay] }] }
  const updated = applyDeliveryEvidence(run, fieldSummary(run, read()))
  assert.equal(updated.decision, 'no_selection')
  assert.ok(published()?.report?.withdrawn)
})

test('contradictory judgments on identical answers cannot support an improvement, even across repeats', async t => {
  const { read, row, run, field, answer } = await fixtures(t)
  const repeat: Comparison = { kind: 'validation', source: 'user', check: row.check }
  row.repetitions = [repeat]
  await answer(repeat, 'fresh', 'candidate', true)
  repeat.candidateVerdict = { status: 'fail', reason: 'Contradictory evaluation' }
  delete row.candidateOnly
  await answer(row, 'control', 'original', false)
  const snap = read()
  field.report = bindReport(snap, pick)
  const result = fieldSummary(run, snap)
  assert.equal(result.assessment.comparison, 'inconclusive')
  assert.equal(result.assessment.independentGains, 0)
  assert.equal(result.assessment.observations?.selected.repeats.passed, 0)
  assert.equal(result.assessment.observations?.selected.repeats.unverified, 1)
  assert.equal(result.assessment.observations?.selected.first.unverified, 1)
  assert.deepEqual(snap.index.paired, [])
  assert.equal(result.assessment.unverifiedPairs, 1)
})

test('a near duplicate identified by the reviewer is not independent of development', async t => {
  const { read, row, run, field, answer } = await fixtures(t)
  row.review = { status: 'overlap', reason: 'Equivalent to an earlier input.' }
  delete row.candidateOnly
  await answer(row, 'control', 'original', false)
  const snap = read()
  field.report = bindReport(snap, pick)
  assert.equal(field.report.coverage.unseen, 0)
  assert.equal(snap.index.list[0].source, 'regression')
  const { assessment } = fieldSummary(run, snap)
  assert.equal(assessment.gains, 1)
  assert.equal(assessment.independentGains, 0)
  assert.equal(assessment.independentPairs, 0)
})

test('an unmeasured reserved row contributes one gap, not both a missing slot and a failed receipt', async t => {
  const { read, row, run, field } = await fixtures(t)
  delete row.candidate
  delete row.candidateVerdict
  const snap = read()
  field.report = bindReport(snap, { ...pick, findings: [] })
  const summary = fieldSummary(run, snap)
  assert.deepEqual(field.report.coverage.missing, [1])
  assert.match(summary.conclusion, /另有 1 项未核实/)
  assert.equal(summary.assessment.unpaired, 1)
  assert.equal(summary.assessment.unverifiedPairs, 0)
})

test('an identical submission from a new execution cannot inherit an earlier inspection or recommendation', async t => {
  const { read, row, run, field, answer } = await fixtures(t)
  const first = read()
  field.report = bindReport(first, pick)
  const original = structuredClone(row.candidate!)
  await answer(row, 'candidate-new', 'candidate', true)
  assert.deepEqual(row.candidate, original)
  const second = read()
  assert.notEqual(second.aliases.get('E1C')!.observation, first.aliases.get('E1C')!.observation)
  assert.throws(() => fieldSummary(run, second), /不符/)
  assert.deepEqual(await second.inspect('E1C', ['answer']), await first.inspect('E1C', ['answer']))
})

test('withdrawing the check also invalidates the repeats while preserving the original grades', async t => {
  const { read, row, run, field, answer } = await fixtures(t)
  const repeat: Comparison = { kind: 'validation', source: 'user', check: row.check }
  row.repetitions = [repeat]
  await answer(repeat, 'fresh', 'candidate', true)
  row.reassessment = { outcome: 'invalid', reason: 'Wrong criterion' }
  const snap = read()
  field.report = bindReport(snap, pick)
  assert.equal(fieldSummary(run, snap).assessment.observations?.selected.repeats.unverified, 1)
  assert.deepEqual(snap.index.list.map(item => item.grade), ['pass', 'pass'])
  assert.deepEqual(snap.index.list.map(item => item.status), ['unknown', 'unknown'])
})

test('new reports bind the observed timings without retrospectively adding them to a reviewed record', async t => {
  const { run, field, read } = await fixtures(t)
  const ticket = run.executionHistory![0]
  const first = read()
  ticket.endedAt = 11
  ticket.trace = { source: 'codex', capture: 'complete', gaps: [], reads: [], calls: [
    { id: 1, kind: 'shell', status: 'succeeded', command: 'python3', startedAt: 10, endedAt: 11 },
  ] }
  const fresh = read()
  assert.notEqual(first.report.revision, fresh.report.revision)
  field.report = bindReport(fresh, pick)
  assert.equal(field.report.includesToolEvents, true)
  assert.equal(read().report.revision, fresh.report.revision)
  delete field.report.includesToolEvents
  const prior = read()
  assert.doesNotMatch(JSON.stringify(await prior.inspect('E1C', ['actions'])), /observedTools/)
  ticket.trace = undefined
  assert.equal(read().report.revision, prior.report.revision)
})

test('an ungraded public exposure is history even for a withdrawn version and before a result arrives', async t => {
  const { read, run, row } = await fixtures(t)
  assert.equal(read().index.list[0].source, 'heldOut')
  const prior = structuredClone(row.check)
  prior.expected = ''
  prior.fileTask!.outputs = {}
  prior.fileTask!.deliverables = ['other.txt']
  run.publicObservations = [{
    check: prior, revision: 1, candidateNo: 2, observeOnly: true, kind: 'development', source: 'agent',
  }]
  const exposed = read()
  assert.equal(exposed.index.list.length, 1)
  assert.notEqual(exposed.index.list[0].source, 'heldOut')
  prior.fileTask!.inputs = { 'renamed.txt': 'tuesday' }
  const renamed = read()
  assert.equal(renamed.index.list[0].fileReuse, 'development')
  assert.equal(renamed.index.list.length, 1)
})

test('only an authenticated repository submission can supply changes, including a zero-call patch', async t => {
  const text = 'export const version = 2'
  const file = Buffer.from(text)
  const details = {
    commit: 'a'.repeat(40), baseDigest: digest('base'), finalDigest: digest('final'), secret: 'hidden-config',
    changes: [{ path: 'index.js', mode: '100644', kind: 'modify', base64: file.toString('base64'), sha256: sha256(file) }],
    checks: { total: 1, executed: 1, failed: 0 },
    programs: { total: 1, executed: 1, failed: 0, changedEntryRuns: 0 },
  }
  const { run, row, field, read } = await fixtures(t, {
    id: 'project', digest: digest('plan'), components: [{
      id: 'code', type: 'repository', identity: {},
      async open() {
        return { close: async () => {}, finish: async () => ({ status: 'pass', reason: 'checked', details }) }
      },
    }],
  })
  const snapshot = read()
  assert.equal([...snapshot.sources.values()][0].hasActions, true)
  const first = await snapshot.inspect('E1C', ['actions'])
  assert.equal(first.actions.observedEnvironment[0].repository.changes[0].text, text)
  assert.doesNotMatch(JSON.stringify(first), /hidden-config|base64|programs/)
  const opened = await snapshot.inspect('E1C', ['check'])
  assert.deepEqual(opened.check.restoredChecks, [
    { component: 'code', programs: details.programs, files: { total: 0, executed: 0, failed: 0 } },
  ])
  const disclosed = await snapshot.inspect('E1C', ['actions'])
  assert.deepEqual(disclosed.actions.observedEnvironment[0].checks, details.checks)
  field.report = bindReport(snapshot, pick)
  assert.equal(read().report.revision, snapshot.report.revision)
  delete field.report.includesRepositoryChanges
  const legacy = read()
  assert.notEqual(legacy.report.revision, snapshot.report.revision)
  assert.equal((await legacy.inspect('E1C', ['actions'])).actions.observedEnvironment[0].repository, undefined)
  // Even a matching outer digest cannot authorize changed bytes under another receipt.
  row.candidate!.environment!.components[0].details!.changes = []
  run.executionHistory![0].answerDigest = digest(row.candidate)
  assert.throws(read, EnvironmentIntegrityError)
})

test('whitespace similarity does not veto an inspected source and cited requirements must be authorized', async t => {
  const { run, read, field } = await fixtures(t)
  run.fileTask = { inputs: { 'day.txt': 'tuesday\n' }, outputs: { 'out.txt': 'changed' } }
  run.goal = 'deliver the date. Preserve the final newline.'
  field.access = []
  const snap = read()
  const submit = (overrides = {}) => bindReport(snap, { ...pick, requirementEvidence: [{ ...inputClaim, ...overrides }] })
  assert.equal(snap.index.coverage.unseen, 1)
  // Independent coverage is derived directly from sealed executions even when requirementEvidence is omitted.
  assert.deepEqual(bindReport(snap, pick).coverage.independent?.candidate, [1])
  assert.throws(() => submit(), /inspect_records/)
  confirmRead(snap, field.access, 'E1C')
  assert.deepEqual(submit().coverage.independent?.candidate, [1])
  assert.throws(() => submit({ whitespaceRequirement: '   ' }), /requirementEvidence|whitespaceRequirement|非空/)
  assert.equal(submit({ independent: false }).requirementEvidence?.[0].independent, false)
  assert.deepEqual(submit({ independent: false }).coverage.independent?.candidate, [1])
  const significant = { ...inputClaim, whitespaceRequirement: 'Preserve the final newline.',
    basis: 'The new value has no trailing newline. Check that the file preserves that difference.' }
  field.report = submit(significant)
  assert.equal(fieldSummary(run, read()).assessment.independentInputs, 1)
  field.report.coverage.independent!.candidate = []
  assert.throws(() => fieldSummary(run, read()), /不符/)
})

test('a public pair or an unscored observation cannot supply independent evidence', async t => {
  const { run, read, field, row, answer } = await fixtures(t)
  row.candidateOnly = false
  await answer(row, 'baseline', 'original', false)
  field.access = []
  row.observeOnly = true
  const only = read()
  confirmRead(only, field.access, 'E1C')
  assert.throws(() => bindReport(only, { ...pick, requirementEvidence: [inputClaim] }), /计分首答/)
  delete row.observeOnly
  row.kind = 'development'
  for (const ticket of run.executionHistory!) ticket.scope = 'development'
  const dev = read()
  confirmRead(dev, field.access, 'E1C')
  assert.equal(dev.index.coverage.pairs, 1)
  assert.throws(() => bindReport(dev, { ...pick, requirementEvidence: [inputClaim] }), /独立来源/)
  const report = bindReport(dev, { ...pick, requirementEvidence: [{ ...inputClaim, independent: false }] })
  assert.equal(report.requirementEvidence?.length, 1)
  assert.deepEqual(report.coverage.independent?.paired, [])
})

test('reattaching a sealed private answer preserves one independent input without inventing a second measurement', async t => {
  const { run, field, row, read } = await fixtures(t)
  const original = run.executionHistory![0]
  const retry = { ...original, id: 'resumed', status: 'reused' as const, retryOf: original.id,
    reusedFrom: { runId: run.id, id: original.id } }
  original.status = 'interrupted'
  delete original.receipt
  run.executionHistory!.push(retry)
  row.executionIds!.candidate = retry.id
  field.access = []
  const resumed = read()
  assert.equal(resumed.index.list[0].timeSource, 'reused')
  confirmRead(resumed, field.access, 'E1C')
  field.report = bindReport(resumed, { ...pick, requirementEvidence: [inputClaim] })
  assert.equal(fieldSummary(run, read()).assessment.independentInputs, 1)
  assert.equal(fieldSummary(run, read()).assessment.independentPairs, 0)
  retry.reusedFrom.runId = 'previous'
  assert.equal(read().index.list[0].canVerify, false)
  assert.throws(() => fieldSummary(run, read()), /不符/)
})

test('a given case can cite an authorized reference rule without a duplicate protocol requirement', async t => {
  const { run, read, field } = await fixtures(t)
  run.goal = 'Follow the attached procedure.'
  const quote = 'Deliver the invoice in private-name.txt.'
  run.reference = quote + ' Unrelated note.'
  run.protocol = {
    scenario: 'given', basis: 'explicit', information: 'An invoice day is supplied.', requirements: [],
    crossCase: readCrossCase([{ source: 'reference', quote, authorityQuote: run.goal,
      check: { kind: 'file', path: 'private-name.txt', evaluator: { kind: 'text' } } }], run.goal, run.reference),
  }
  field.access = []
  const snap = read()
  confirmRead(snap, field.access, 'E1C')
  const cite = (requirement: string) => bindReport(snap, { ...pick, requirementEvidence: [{ ...inputClaim, requirement }] })
  assert.throws(() => cite('   '), /非空|要求/)
  field.report = cite(quote)
  assert.equal(fieldSummary(run, read()).assessment.independentInputs, 1)
  run.goal = 'Deliver the invoice.'
  assert.throws(read, /授权|版本|quote/)
})

test('a phrase shared with a reused manual requires the actual source attachment', async t => {
  const { run, row, answer, read, field } = await fixtures(t)
  const manual = 'Refunded invoices must include the date.'
  run.fileTask = { inputs: { 'manual.md': manual, 'email.txt': 'Paid yesterday.' }, outputs: {} }
  row.check.fileTask!.inputs = { 'manual.md': manual, 'email.txt': 'Refunded on Tuesday.' }
  await answer(row, 'mail', 'candidate', true)
  field.access = []
  const snap = read()
  confirmRead(snap, field.access, 'E1C')
  const cite = (overrides = {}) => bindReport(snap, { ...pick,
    requirementEvidence: [{ ...inputClaim, fact: 'Refunded', ...overrides }] })
  assert.throws(() => cite(), /attachment/)
  assert.equal(cite({ attachment: 'manual.md' }).requirementEvidence?.[0].attachment, 'manual.md')
  assert.throws(() => cite({ attachment: 'missing.txt' }), /实际观察|不存在/)
  assert.throws(() => cite({ attachment: 'email.txt', source: 'prompt', fact: 'Process' }), /requirementEvidence|attachment|来源/)
  field.report = cite({ attachment: 'email.txt' })
  const result = fieldSummary(run, read())
  assert.equal(result.assessment.independentInputs, 1)
  assert.doesNotMatch(JSON.stringify(result), /email\.txt|Refunded/)
  field.report.requirementEvidence![0].attachment = 'missing.txt'
  assert.throws(() => fieldSummary(run, read()), /不符/)
})
