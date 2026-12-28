import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { Comparison, Run, Skill } from '../contract.ts'
import { componentDigest } from '../src/components.ts'
import { evidenceReport } from '../src/evidence-report.ts'
import { digest, taskInput } from '../src/execution.ts'
import { evaluateAnswers, prepareGrading } from '../src/evaluation/engine.ts'
import { publicFiles } from '../src/file-task.ts'
import { runWorkspace, EnvironmentIntegrityError } from '../src/environments/index.ts'
import type { EnvironmentPlan } from '../src/environments/catalog.ts'
import { sha256 } from '../src/environments/store.ts'
import { readInteractionEvidence } from '../src/environments/interaction-evidence.ts'
import { bindReport, fieldSummary } from '../src/field/advice.ts'
import { fileHistory } from '../src/field/input-history.ts'
import { assemble } from '../src/field/observations.ts'
import { fingerprint } from '../src/field/study.ts'
import { consoleSnapshot } from '../src/console-snapshot.ts'
import type { Runtime } from '../src/config.ts'

const model = { apiKey: 'reserved-api-credential' }
const runtime = { actor: model, planner: model } as Runtime
const pick = {
  limitations: ['No production authority.'],
  findings: [{ area: 'batch', text: 'Produced both fields.', evidence: ['E1C'] }],
}

async function fixtures(t: TestContext, plan?: EnvironmentPlan, baseline: Skill[] = [],
  candidate: Skill[] = [{ name: 'route', markdown: 'route', summary: 'route' }]) {
  const root = mkdtempSync(join(tmpdir(), 'hg-obs-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const check = { purpose: 'delivery', prompt: 'Process the attachment.', label: 'invoice', expected: 'unpublished oracle',
    match: 'exact' as const, fileTask: { actorView: 'daily' as const,
      inputs: { 'day.txt': 'tuesday' }, outputs: { 'private-name.txt': 'valid invoice' }, ...(plan && { environment: plan.id }) } }
  const row: Comparison = { kind: 'validation', source: 'agent', candidateOnly: true, check }
  const run = {
    id: 'project', mode: 'offline', stage: 'validating', trialMandatory: true, trialMode: 'grade', deliveryReview: true, selectedAttempt: 1,
    goal: 'deliver', trial: 'public trial', criteria: [], activities: [], attempts: [], skills: candidate,
    ...(baseline.length && { baselineId: 'start' }),
    comparisons: [row], executionHistory: [],
    acceptance: { id: 'verification', status: 'completed', candidate: 1, conditions: [], proofs: [], cases: [],
      field: {} },
  } as unknown as Run
  async function answer(target: Comparison, id: string, side: 'original'|'candidate', pass: boolean, durationMs = 1) {
    if (!target.grading && !target.observeOnly)
      await prepareGrading(target, { model: { ...model, model: 'fixture', baseUrl: '' }, signal: t.signal })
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
      status: pass ? 'pass' : 'fail', reason: 'recorded observation', version: target.grading?.version,
    }
    run.executionHistory!.push({
      id, at: 10, task: target.check.label, scope: target.kind, input: taskInput(target.check), side, version,
      revision: 1, components: digest((side === 'original' ? baseline : candidate).map(componentDigest)),
      answerDigest: digest(submission), status: 'completed',
      environment: digest('shared'), receipt: result.receipt, grading: target.grading?.version, ...(plan && { taskEnvironment: plan.digest }),
    })
  }
  const read = () => assemble(run, { root, baseline, interaction: readInteractionEvidence })
  await answer(row, 'candidate', 'candidate', true)
  const field = run.acceptance!.field!
  return { run, row, field, read, answer, root }
}

test('an original-only development probe and repeat never create missing candidate submissions', async t => {
  const { run, row, read, answer, field } = await fixtures(t)
  const probe: Comparison = {
    kind: 'development', source: 'agent', originalOnly: true,
    check: { ...row.check, prompt: 'Original probe' },
  }
  const repeat: Comparison = { kind: probe.kind, source: probe.source, check: probe.check }
  run.comparisons!.push(probe)
  probe.repetitions = [repeat]
  await answer(probe, 'probe', 'original', true)
  await answer(repeat, 'again', 'original', false)
  const state = read()
  assert.deepEqual(state.index.list.map(item => item.cite), ['E1C', 'E2O', 'E2OR1'])
  field.report = bindReport(state, { ...pick, findings: [{ ...pick.findings[0], assessment: 'meets' }] })
  const { assessment } = fieldSummary(run, state)
  assert.equal(field.report.findings[0].assessment, 'meets')
  assert.equal(assessment.observations?.selected.first.unmeasured, 0)
  assert.equal(assessment.observations?.selected.repeats.unmeasured, 0)
  assert.equal(assessment.observations?.baseline?.first.passed, 1)
  assert.equal(assessment.observations?.baseline?.repeats.failed, 1)
  assert.deepEqual([assessment.paired, assessment.unpaired, assessment.unverifiedPairs], [0, 2, 0])
  const report = evidenceReport({ ...run, stage: 'ready', assessment })
  assert.deepEqual(report?.items?.map(item => item.comparison), [1, 2])
  assert.deepEqual(report?.items?.[1].readings.map(r => [r.side, r.status]), [['original', 'pass'], ['original', 'fail']])
  assert.equal(report?.development.unmeasured, 0)
})

test('a fresh user input alone does not certify what a bespoke script checked', async t => {
  const { row, read } = await fixtures(t)
  row.check.inputSource = 'user'
  row.grading!.methods = [{ id: 'invoice', kind: 'python', requirement: 'deliver' }]
  row.grading!.explicit = true
  row.candidateVerdict = { status: 'pass', version: row.grading!.version, reason: 'script returned pass', findings: [
    { id: 'invoice', kind: 'python', requirement: 'deliver', status: 'pass', reason: 'scripted' },
  ] }
  const snapshot = read()
  assert.equal(snapshot.index.list[0].status, 'pass')
  assert.deepEqual(bindReport(snapshot, pick).coverage.measured?.candidate, [1])
  const opinion = bindReport(snapshot, { findings: [{ area: 'batch', assessment: 'meets', text: 'I find this usable.' }] })
  assert.deepEqual(opinion.coverage.measured?.candidate, [1])
})

test('a reused check failing cannot make an inconclusive independent check count', async t => {
  const { row, read } = await fixtures(t)
  row.review = { status: 'accept', reason: 'field', covers: ['fresh', 'seen'], independentCoverage: ['fresh'],
    origins: [{ requirement: 'fresh', method: 'original', records: [
      { source: 'inputs/day.txt', lines: [1], digest: digest(['inputs/day.txt', 'tuesday']) },
    ] }] }
  row.grading!.methods = [{ id: 'fresh', kind: 'text', requirement: 'fresh' }, { id: 'seen', kind: 'text', requirement: 'seen' }]
  row.grading!.explicit = true
  row.candidateVerdict = { status: 'fail', version: row.grading!.version, reason: 'one defect', findings: [
    { id: 'fresh', requirement: 'fresh', status: 'uncertain', reason: 'not verified' },
    { id: 'seen', requirement: 'seen', status: 'fail', reason: 'prior input' },
  ] }
  assert.deepEqual(bindReport(read(), pick).coverage.measured?.candidate, [1])
  row.candidateVerdict.findings![0].status = 'pass'
  assert.deepEqual(bindReport(read(), pick).coverage.measured?.candidate, [1])
})

test('answer inspection distinguishes measured duration from time on reused submissions', async t => {
  const { run, row, read, answer } = await fixtures(t)
  delete row.candidateOnly
  await answer(row, 'control', 'original', false, 100)
  const initial = read()
  assert.partialDeepStrictEqual(await initial.inspect('E1O', ['answer']), {
    answer: { durationMs: 100, timeSource: 'measured' },
  })
  run.executionHistory!.at(-1)!.status = 'reused'
  const restored = read()
  assert.partialDeepStrictEqual(await restored.inspect('E1O', ['answer']), {
    answer: { durationMs: 100, timeSource: 'reused' },
  })
  assert.partialDeepStrictEqual(await restored.inspect('E1C', ['answer']), {
    answer: { durationMs: 1, timeSource: 'measured' },
  })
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
    field.report = bindReport(snap, { ...pick, findings: [finding] })
    assert.equal(field.report.findings[0].action, 'replace')
    const summary = fieldSummary(run, snap)
    assert.match(summary.limitations.join(''), /部署相同/)
    assert.equal(summary.assessment.scope, origin ? 'sourceOnly' : 'unchanged')
    assert.equal(summary.assessment.contribution, 'unchanged')
    assert.equal(summary.assessment.comparison, 'repeat')
    assert.equal(summary.assessment.gains, 0)
    assert.equal(summary.assessment.observations?.selected.first.passed, 1)
    assert.equal(summary.assessment.observations?.baseline?.first.failed, 1)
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
  assert.throws(() => bindReport(snap, { ...pick, findings: [{ ...pick.findings[0], evidence: ['E9C'] }] }), /E9C/)
  field.report = bindReport(snap, pick)
  const portable = fieldSummary(run, snap)
  assert.equal(portable.assessment.comparison, 'inconclusive')
  // The fixture promises a public trial but only supplies a validation row.
  assert.equal(portable.assessment.fulfillment, 'unverified')
  assert.ok(portable.assessment.gapDetails!.selected.length)
  assert.doesNotMatch(JSON.stringify(portable), /invoice|entries|oracle|authority/)
})

test('match all attachment bytes, retaining multiplicity and distinguishing previous review from development', () => {
  const files = (...values: string[]) => ({
    inputs: Object.fromEntries(values.map((v, i) => [i + '.txt', v])), outputs: { 'out.txt': 'done' },
  })
  const history = fileHistory({
    fileTask: files('guide', 'order'),
    developmentCases: [
      { id: 'extra', case: { fileTask: files('guide', 'extra') } },
      { id: 'withheld', case: { fileTask: files('guide', 'new') } },
    ],
    developmentInputIds: ['extra'],
    comparisons: [{ kind: 'validation', source: 'history', check: { fileTask: files('guide', 'other') } }],
  } as unknown as Run)
  assert.equal(history.previous(files('order', 'guide')), 'development')
  assert.equal(history.previous(files('extra', 'guide')), 'development')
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
  assert.deepEqual(snap.index.coverage.reusedFiles, [{ comparison: 1, from: 'development' }])
  assert.deepEqual(snap.index.list.map(item => item.fileReuse), ['development', 'development'])
  assert.doesNotMatch(JSON.stringify(snap.index), /old\.txt|tuesday|not the same task|oracle/)
  field.report = bindReport(snap, pick)
  const { assessment } = fieldSummary(run, snap)
  assert.equal(assessment.paired, 1)
  assert.equal(assessment.gains, 1)
  run.fileTask.inputs['old.txt'] = Buffer.from('wednesday').toString('base64')
  assert.equal(read().index.coverage.reusedFiles, undefined)
  row.priorFileUse = 'review'
  assert.deepEqual(read().index.coverage.reusedFiles, [{ comparison: 1, from: 'review' }])
})

test('rephrasing a review question with the same attachment does not create a second independent result', async t => {
  const { read, run, row, answer } = await fixtures(t)
  row.check.inputSource = 'user'
  const second: Comparison = {
    kind: 'validation', candidateOnly: true, source: 'agent',
    check: { ...row.check, prompt: 'Another question?', fileTask: {
      ...row.check.fileTask!, inputs: { 'different.txt': 'tuesday' },
    } },
  }
  run.comparisons!.push(second)
  await answer(second, 'task2', 'candidate', true)
  const snap = read()
  assert.deepEqual(snap.index.list.map(item => item.source), ['exploration', 'exploration'])
  assert.equal(snap.index.coverage.inputs, 2)
  assert.deepEqual(snap.index.coverage.reusedFiles, [{ comparison: 2, from: 'reserved' }])
  assert.equal(snap.index.list[1].inspectable, true)
  assert.equal(snap.index.list[1].status, 'pass')
  const report = bindReport(snap, pick)
  assert.deepEqual(report.coverage.measured?.candidate, [1, 2])
})

test('daily measurements distinguish new records and reused files independently of the opinion', async t => {
  const { read, run, row, field, answer } = await fixtures(t)
  run.fileTask = { inputs: { 'day.txt': 'tuesday' }, outputs: { 'private-name.txt': 'valid invoice' } }
  run.dailyRequest = row.check.prompt
  delete row.candidateOnly
  row.review = { status: 'accept', reason: 'Reviewed the grading rule' }
  await answer(row, 'control', 'original', false)
  function advice(n: number) {
    const snapshot = read()
    const evidence = ['E' + n + 'C', 'E' + n + 'O']
    field.report = bindReport(snapshot, { limitations: [],
      findings: [
      { area: 'reuse', action: 'use', text: 'Use with these records.', evidence: evidence.slice(0, 1) },
      { area: 'replacement', action: 'replace', text: 'Preserves the identifier.', evidence },
    ] })
    return fieldSummary(run, snapshot)
  }
  const reused = advice(1)
  assert.deepEqual(field.report!.coverage.daily?.candidate, [1])
  assert.equal(reused.checked, 1)
  assert.equal(reused.passed, 1)
  assert.equal(reused.assessment.paired, 1)
  assert.equal(field.report!.findings[0].action, 'use')

  // The same file paths with new records still qualify.
  const fresh: Comparison = { kind: row.kind, source: row.source, review: row.review,
    check: { ...row.check, inputSource: 'user', fileTask: { ...row.check.fileTask!, inputs: { 'day.txt': 'wednesday' } } } }
  run.comparisons!.push(fresh)
  await answer(fresh, 'fresh', 'candidate', true)
  await answer(fresh, 'fresh-control', 'original', false)
  const accepted = advice(2)
  assert.deepEqual(field.report!.coverage.daily?.candidate, [1, 2])
  assert.equal(accepted.assessment.paired, 2)
  assert.deepEqual(field.report!.findings.map(item => item.action), ['use', 'replace'])
})

test('revision binds the population, pair and repetitions, even ones omitted from the recommendation', async t => {
  const { read, run, row, field, answer } = await fixtures(t)
  field.report = bindReport(read(), pick)
  delete row.candidateOnly
  await answer(row, 'control', 'original', false)
  assert.throws(() => fieldSummary(run, read()), /不符/)
  row.source = 'user'
  const paired = read()
  field.report = bindReport(paired, pick)
  const retry: Comparison = { kind: 'validation', source: row.source, check: row.check }
  row.repetitions = [retry]
  await answer(retry, 'fresh', 'candidate', false)
  const final = read()
  assert.throws(() => fieldSummary(run, final), /不符/)
  field.report = bindReport(final, pick)
  const stats = fieldSummary(run, final)
  assert.equal(stats.checked, 1)
  assert.equal(stats.passed, 1)
  assert.equal(stats.assessment.observations?.selected.repeats.failed, 1)
  assert.deepEqual(field.report.coverage.pairedCases, [1])
  assert.ok(field.report.coverage.exceptions.some(x => x.repeat === 1 && x.side === 'candidate'))
  run.goal = 'different'
  assert.throws(() => fieldSummary(run, read()), /不符/)
})

test('feedback is marked as regression and damaged or missing submissions cannot supply evidence', async t => {
  const { read, run, row } = await fixtures(t)
  row.source = 'history'
  assert.equal(read().index.list[0].source, 'regression')
  const old = structuredClone(row.candidate!)
  row.candidate!.output = 'modified'
  assert.throws(read, EnvironmentIntegrityError)
  row.candidate = old
  run.executionHistory = []
  const snap = read()
  assert.equal(snap.index.coverage.inputs, 0)
  assert.deepEqual(snap.index.coverage.exceptions, [{ comparison: 1, side: 'candidate', state: 'unknown' }])
  assert.throws(() => bindReport(snap, pick), /E1C/)
  await assert.rejects(snap.inspect('E1C', ['answer']))
  assert.deepEqual(bindReport(snap, { ...pick, findings: [] }).findings, [])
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
  assert.equal(published()?.report?.findings[0]?.action, 'trial')
  field.report.limitations.push(model.apiKey)
  const publicView = consoleSnapshot(run, runtime)
  assert.equal(published()?.withheld, true)
  // An unrelated credential-tainted limitation is stripped without blanking clean findings.
  assert.equal(published()?.report?.findings[0]?.withheld, undefined)
  assert.doesNotMatch(JSON.stringify(publicView.acceptance), /hidden-index-log|reserved-api-credential/)
  assert.deepEqual(published()?.report?.limitations.slice(0, -1), pick.limitations)
  assert.match(published()?.report?.limitations.at(-1) ?? '', /凭据/)
  // A credential-tainted finding itself is selectively withheld.
  field.report.findings[0].text = 'Uses ' + model.apiKey
  const taintedView = consoleSnapshot(run, runtime)
  assert.doesNotMatch(JSON.stringify(taintedView.acceptance), /hidden-index-log|reserved-api-credential/)
  assert.ok(published()?.report?.findings[0]?.withheld)
  field.report.findings[0].text = 'Tested scope.'
  const replay = structuredClone(run.comparisons![0])
  replay.candidateVerdict = { status: 'fail', reason: 'failed replay' }
  run.delivery = { status: 'ready', history: [{ status: 'unverified', trials: [replay] }] }
  assert.equal(published()?.report?.findings[0].text, 'Tested scope.')
  assert.ok(published()?.report?.findings.length)
})

test('contradictory judgments on identical answers cannot support an improvement, even across repeats', async t => {
  const { read, row, run, field, answer } = await fixtures(t)
  const repeat: Comparison = { kind: 'validation', source: row.source, check: row.check }
  row.repetitions = [repeat]
  await answer(repeat, 'fresh', 'candidate', true)
  repeat.candidateVerdict = { status: 'fail', reason: 'Contradictory evaluation' }
  delete row.candidateOnly
  await answer(row, 'control', 'original', false)
  const snap = read()
  field.report = bindReport(snap, pick)
  const result = fieldSummary(run, snap)
  assert.equal(result.assessment.comparison, 'inconclusive')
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
  assert.equal(snap.index.list[0].source, 'regression')
  const { assessment } = fieldSummary(run, snap)
  assert.equal(assessment.gains, 1)
})

test('an unmeasured review case contributes one gap', async t => {
  const { read, row, run, field } = await fixtures(t)
  delete row.candidate
  delete row.candidateVerdict
  const snap = read()
  field.report = bindReport(snap, { ...pick, findings: [] })
  const summary = fieldSummary(run, snap)
  assert.deepEqual(field.report.coverage.exceptions, [{ comparison: 1, side: 'candidate', state: 'unknown' }])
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

test('a withdrawn source hides the first answer and repeats while other probes stay readable', async t => {
  const { run, row, read, answer } = await fixtures(t)
  row.materialGroupId = 'supplement'
  const repeat: Comparison = { kind: 'validation', source: row.source, check: row.check }
  row.repetitions = [repeat]
  await answer(repeat, 'repeat', 'candidate', true)
  const other: Comparison = {
    kind: 'validation', source: 'agent', candidateOnly: true, check: { ...row.check, prompt: 'Separate task' },
  }
  run.comparisons!.push(other)
  await answer(other, 'other', 'candidate', true)
  assert.ok(read().index.list.every(item => item.inspectable))
  run.materialGroups = [{
    id: 'supplement', label: 'supplement', purpose: 'development', caseCount: 1,
    mandatory: false, allowOutboundSearch: false, allowDistribution: false, revokedAt: 2,
  }]
  const snapshot = read()
  assert.deepEqual(snapshot.index.list.map(item => item.inspectable), [false, false, true])
  assert.ok(!JSON.stringify(snapshot.index).includes(row.check.prompt))
  await assert.rejects(snapshot.inspect('E1CR1', ['answer']))
  assert.ok((await snapshot.inspect('E2C', ['answer'])).answer)
})

test('the review revision includes the observed timings', async t => {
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
  assert.equal(read().report.revision, fresh.report.revision)
  assert.match(JSON.stringify(await fresh.inspect('E1C', ['actions'])), /observedTools/)
  ticket.trace = undefined
  assert.notEqual(read().report.revision, fresh.report.revision)
})

test('an ungraded public exposure is history even for a withdrawn version and before a result arrives', async t => {
  const { read, run, row } = await fixtures(t)
  assert.equal(read().index.list[0].source, 'exploration')
  const prior = structuredClone(row.check)
  prior.expected = ''
  prior.fileTask!.outputs = {}
  prior.fileTask!.deliverables = ['other.txt']
  run.publicObservations = [{
    check: prior, revision: 1, candidateNo: 2, observeOnly: true, kind: 'development', source: 'agent',
  }]
  const exposed = read()
  assert.equal(exposed.index.list.length, 1)
  assert.equal(exposed.index.list[0].source, 'regression')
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
  // Even a matching outer digest cannot authorize changed bytes under another receipt.
  row.candidate!.environment!.components[0].details!.changes = []
  run.executionHistory![0].answerDigest = digest(row.candidate)
  assert.throws(read, EnvironmentIntegrityError)
})

test('an unsigned input origin stays unverified despite positive reviews and file inspections', async t => {
  const { run, read, field } = await fixtures(t)
  const snapshot = read()
  const first = bindReport(snapshot, { text: 'Consider using this.' })
  const [finding] = first.findings
  assert.equal(finding.author, 'reviewer')
  assert.deepEqual(finding.target, { kind: 'run' })
  assert.deepEqual(finding.links, [])
  assert.equal('choices' in first, false)
  assert.equal('selection' in first, false)
  await snapshot.inspect('E1C', ['input', 'answer'])
  field.report = bindReport(snapshot, {
    findings: [
      { id: 'initial', area: 'batch', assessment: 'meets', text: 'Pass in my view.', evidence: ['E1C'] },
      { area: 'reuse', target: 'candidate', action: 'use', condition: 'Short records', text: 'Use for short records.' },
      { area: 'reuse', target: 'candidate', action: 'avoid', condition: 'Long records', text: 'Avoid on long records.' },
      { area: 'batch', supersedes: 'initial', text: 'I found a counterexample.', assessment: 'violates' },
    ],
  })
  assert.deepEqual(field.report.coverage, first.coverage)
  assert.deepEqual(field.report.findings[1].target, { kind: 'candidate', side: 'candidate', candidate: 1 })
  assert.equal(field.report.findings[0].links[0].executionId, 'candidate')
  assert.equal(field.report.findings[3].supersedes, 'initial')
  field.report.coverage.measured!.candidate = []
  assert.throws(() => fieldSummary(run, read()), /不符/)
})

test('a scored public pair and an unscored observation have different measurement counts', async t => {
  const { run, read, row, answer } = await fixtures(t)
  row.candidateOnly = false
  await answer(row, 'baseline', 'original', false)
  row.observeOnly = true
  const only = read()
  const observation = bindReport(only, { findings: [{ ...pick.findings[0], assessment: 'meets' }] })
  assert.deepEqual(observation.coverage.measured?.candidate, [])
  assert.equal(observation.findings[0].assessment, 'meets')
  delete row.observeOnly
  row.kind = 'development'
  for (const ticket of run.executionHistory!) ticket.scope = 'development'
  const dev = read()
  assert.equal(dev.index.coverage.pairs, 1)
  const report = bindReport(dev, pick)
  assert.deepEqual(report.coverage.pairedCases, [1])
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
  row.check.inputSource = 'user'
  const resumed = read()
  assert.equal(resumed.index.list[0].timeSource, 'reused')
  field.report = bindReport(resumed, pick)
  assert.deepEqual(field.report.coverage.measured?.candidate, [1])
  retry.reusedFrom.runId = 'previous'
  assert.equal(read().index.list[0].timeSource, 'reused')
  assert.throws(() => fieldSummary(run, read()), /不符/)
})

test('citing a source validates the object without demanding a verbatim quote', async t => {
  const { run, read } = await fixtures(t)
  const snap = read()
  const cite = (id: string, sourceRunId?: string) => bindReport(snap, {
    findings: [{ area: 'batch', text: 'Reference the material.', originalRefs: [{ kind: 'material', id, sourceRunId }] }],
  })
  assert.equal(cite('goal').findings[0].originalRefs![0].id, 'goal')
  assert.throws(() => cite('missing-document'))
  assert.throws(() => cite('goal', run.id + '-different'))
})

test('a paired answer can show both a gain and a regression across independent criteria', async t => {
  const { run, read, answer } = await fixtures(t)
  const row: Comparison = { kind: 'validation', source: 'agent',
    check: { prompt: 'Deliver a response', expected: '', label: 'choice', match: 'exact', purpose: 'response', scoring: {
      criteria: [
        { id: 'ok', kind: 'text', requirement: 'confirm', expected: 'yes' },
        { id: 'deny', kind: 'text', requirement: 'deny', expected: 'no' },
      ],
    } },
    review: { status: 'accept', reason: 'per criterion', covers: ['confirm', 'deny'],
      origins: ['confirm', 'deny'].map(requirement => ({
        requirement, method: 'original', records: [
          { source: 'prompt', lines: [1], digest: digest(['prompt', 'Deliver a response']) },
        ],
      })),
    },
  }
  run.comparisons = [row]
  const ctx = { model: { ...model, model: 'fixture', baseUrl: '' }, signal: t.signal,
    receipts: run.executionHistory, grade: async () => assert.fail('no model') }
  await prepareGrading(row, ctx)
  await answer(row, 'prior', 'original', false)
  await answer(row, 'after', 'candidate', true)
  ;[row.originalVerdict, row.candidateVerdict] = await evaluateAnswers(row, ['original', 'candidate'], ctx)
  const report = bindReport(read(), pick)
  assert.deepEqual(report.coverage.pairedCases, [1])
  assert.deepEqual(report.coverage.measured, { candidate: [1], original: [1] })
  const contrary = bindReport(read(), { findings: [
    { area: 'batch', text: 'The answer violates this requirement.', assessment: 'violates',
      evidence: [{ cite: 'E1C', criterion: 'deny' }] },
  ] })
  assert.equal(contrary.findings[0].links[0].criterion, 'deny')
  assert.deepEqual(contrary.coverage, report.coverage)
  const ticket = run.executionHistory!.find(t => t.id === 'after')!
  delete ticket.grading
  assert.deepEqual(bindReport(read(), pick).coverage.measured?.candidate, [])
})
