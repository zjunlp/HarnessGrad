import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { strFromU8, unzipSync } from 'fflate'
import type { Comparison, Run, Verdict } from '../contract.ts'
import { componentDigest } from '../src/components.ts'
import type { Runtime } from '../src/config.ts'
import { deliveryEvaluation, usageNotes } from '../src/delivery-field.ts'
import { inspectZip } from '../src/deploy.ts'
import { deliverBundle } from '../src/delivery.ts'
import { beginDelivery, retryDeliverySummary } from '../src/delivery-attempt.ts'
import type { DeliverySummary } from '../src/delivery-contract.ts'
import { runWorkspace } from '../src/environments/index.ts'
import { digest, taskInput } from '../src/execution.ts'
import { bindReport, fieldSummary } from '../src/field/advice.ts'
import { assemble } from '../src/field/observations.ts'
import { consoleSnapshot } from '../src/console-snapshot.ts'
import { projectRunOpinions } from '../src/opinions.ts'
import { installedEvaluation } from '../src/deployment-comparison.ts'

const skill = { name: 'demo', summary: 'local', markdown: '---\nname: demo\ndescription: demo\n---\nInspect.\n' }

async function fixture(t: TestContext, onlyOriginal = false) {
  const root = mkdtempSync(join(tmpdir(), 'hg-field-delivery-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const row: Comparison = { kind: 'validation', source: 'agent',
    check: { label: 'demo', purpose: 'private-purpose', prompt: 'private-input', match: 'exact', expected: 'yes' } }
  const run: Run = {
    id: 'example', createdAt: 1, updatedAt: 2, stage: 'paused', phase: 'packaging', policy: 'independent', deliveryReview: true,
    actor: 'stub', planner: 'stub', mode: 'offline', harnessVersion: 'fixture', title: 'example',
    activities: [], goal: 'example', comparisons: [row], executionHistory: [],
    ...(onlyOriginal ? {} : { skills: [skill], selectedAttempt: 2 }),
    acceptance: { id: 'review', startedAt: 1, updatedAt: 2, status: 'completed', candidate: onlyOriginal ? 0 : 2,
      conditions: [], proofs: [], cases: [], notes: [], field: {} },
  }
  async function answer(target: Comparison, side: 'candidate' | 'original', status: Verdict['status']) {
    const id = 'sealed-' + run.executionHistory!.length
    const version = digest([side, target.check.prompt])
    const result = await runWorkspace({ root, projectId: run.id, version, operationId: id, attemptId: id,
      prompt: target.check.prompt }, () => ({ output: status === 'pass' ? 'yes' : 'private-' + status, skillRead: null }))
    const submission = { ...result.answer, durationMs: 1 }
    target[side] = submission
    target[side === 'original' ? 'originalVerdict' : 'candidateVerdict'] = { status, reason: 'private-rationale', version: target.grading?.version }
    target.executionIds = { ...target.executionIds, [side]: id }
    run.executionHistory!.push({ id, version, side, grading: target.grading?.version, receipt: result.receipt, scope: target.kind, revision: 1,
      input: taskInput(target.check), task: 'test', at: 1, environment: digest('local'), status: 'completed',
      components: digest(side === 'candidate' ? [componentDigest(skill)] : []), answerDigest: digest(submission) })
  }
  if (!onlyOriginal) await answer(row, 'candidate', 'pass')
  await answer(row, 'original', 'fail')
  function summary() {
    const snapshot = assemble(run, { root, baseline: [] })
    const evidence = snapshot.index.list.filter(entry => entry.inspectable).map(entry => entry.cite)
    run.acceptance!.field!.report = bindReport(snapshot, {
      limitations: ['private-caution'], findings: [{ area: 'batch', text: 'private-assessment', evidence }],
    })
    return fieldSummary(run, snapshot)
  }
  return { root, run, row, summary, answer }
}

async function bundle(t: TestContext, summary: DeliverySummary) {
  let packageId = ''
  const bytes = await deliverBundle([skill], 'fixture', t.signal, async input => {
    assert.deepEqual(input.names, [skill.name])
  }, { ...summary, onBundle(id) { packageId = id } })
  const files = unzipSync(bytes)
  const manifest = JSON.parse(strFromU8(files['manifest.json']))
  // Stable ZIP manifest & README never embed mutable scores, decisions, or private text (Plan Section 6.2).
  assert.doesNotMatch(JSON.stringify(manifest), /private-|sealed-|"decision"|"fieldResults"|"limitations"/)
  const readme = strFromU8(files['README.md'])
  const inspected = inspectZip(bytes)
  assert.equal('evaluation' in inspected, false)
  const { sha256 } = inspected
  assert.doesNotMatch(readme, /private[- ]|sealed-/)
  assert.match(readme, /交付报告单独提供/)
  assert.equal(packageId, sha256)
  return { manifest, sha256 }
}

test('recommendations never reassign the packaged candidate’s counts to the starting version', async t => {
  const { run, root, row, answer } = await fixture(t)
  const second: Comparison = { kind: row.kind, check: { ...row.check, prompt: 'private-second' }, source: row.source }
  run.comparisons!.push(second)
  await answer(second, 'candidate', 'fail')
  await answer(second, 'original', 'pass')
  const packages = new Set<string>()
  for (const [action, evidence] of [
    ['retain', ['E2C', 'E2O']],
    ['replace', ['E1C', 'E1O']],
    ['split', ['E1C', 'E1O', 'E2C', 'E2O']],
    ['defer', ['E1C', 'E1O']],
  ] as const) {
    const result = consider(run, root, { area: 'replacement', action, evidence: [...evidence] })
    assert.equal('decision' in result, false)
    assert.equal('fieldResults' in result, false)
    assert.equal(result.checked, 2)
    assert.equal(result.passed, 1)
    assert.equal(result.assessment.observations?.selected.first.passed, 1)
    assert.equal(result.assessment.observations?.baseline?.first.failed, 1)
    assert.match(result.conclusion, /候选版首答通过 1 项.*起始版首答通过 1 项，未通过 1 项/)
    assert.match(result.limitations.join(' '), /起始版.*未通过/)
    assert.equal(projectRunOpinions(run).opinions[0].action, action)
    run.assessment = result.assessment
    const evaluation = deliveryEvaluation(run)
    assert.partialDeepStrictEqual(evaluation, { version: 2, passed: 1, failed: 1, original: 2, originalFailed: 1 })
    assert.doesNotMatch(JSON.stringify(evaluation), /replace|retain|defer|split|private-/)
    const { manifest, sha256 } = await bundle(t, result)
    packages.add(sha256)
    assert.equal('assessment' in manifest, false)
  }
  assert.equal(packages.size, 1)
})

test('missing controls, deliberately unpaired tasks, unknown grades and failed repeats stay distinct', async t => {
  const { run, row, answer, summary } = await fixture(t)
  const repeat: Comparison = { kind: row.kind, check: row.check, source: row.source }
  row.repetitions = [repeat]
  await answer(repeat, 'candidate', 'fail')
  const another: Comparison = { kind: row.kind, check: { ...row.check, prompt: 'private-second' },
    source: row.source, candidateOnly: true }
  await answer(another, 'candidate', 'uncertain')
  run.comparisons!.push(another)
  delete row.original
  delete row.originalVerdict
  const result = summary()
  assert.equal(result.checked, 1)
  assert.equal(result.passed, 1)
  assert.match(result.conclusion, /另有 1 项未核实.*候选版同题复测通过 0 项，未通过 1 项/)
  assert.match(result.limitations.join(' '), /起始版有 1 项未取得可核实的答卷.*仅安排了候选版/)
  const facts = result.assessment.observations!
  assert.equal(facts.selected.first.unverified, 1)
  assert.equal(facts.selected.repeats.failed, 1)
  assert.equal(facts.baseline!.first.unmeasured, 1)
  run.assessment = result.assessment
  assert.partialDeepStrictEqual(deliveryEvaluation(run), { repeatFailed: 1, originalMissing: 1, unverified: 1 })
  row.candidateOnly = true
  assert.match(summary().limitations.join(' '), /未测起始版/)
})

test('a starting-version-only evaluation attributes gaps to it and describes no package', async t => {
  const { run, summary } = await fixture(t, true)
  const result = summary()
  run.assessment = result.assessment
  assert.equal(deliveryEvaluation(run), undefined)
  assert.match(result.conclusion, /起始版首答通过 0 项，未通过 1 项/)
  assert.doesNotMatch(result.conclusion, /候选|打包/)
  assert.match(result.limitations.join(' '), /起始版.*未通过/)
})

test('delivery retry restores only the measured snapshot and checks the exact candidate', async t => {
  const { run, root } = await fixture(t)
  const result = consider(run, root, change)
  beginDelivery(run, result, {} as Runtime, root)
  run.delivery!.status = 'interrupted'
  const saved = retryDeliverySummary(run)!
  const { checked, passed, conclusion, limitations } = result
  assert.deepEqual(saved, { checked, passed, conclusion, limitations })
  saved.limitations.push('modified copy')
  result.limitations.push('modified original')
  assert.doesNotMatch(JSON.stringify(retryDeliverySummary(run)), /modified|private-/)
  assert.equal(retryDeliverySummary({ ...run, selectedAttempt: 3 }), undefined)
  assert.equal(retryDeliverySummary({ ...run, skills: [{ ...skill, markdown: skill.markdown + 'Changed' }] }), undefined)
  assert.equal(projectRunOpinions(run).opinions[0].action, 'replace')
})

type Opinion = { area: string; action?: string; assessment?: string; evidence?: string[]; text?: string; condition?: string }
function consider(run: Run, root: string, ...findings: Opinion[]) {
  const state = run.acceptance!.field!
  const snapshot = assemble(run, { root, baseline: [] })
  state.report = bindReport(snapshot, {
    findings: findings.map(f => ({ ...f, text: f.text ?? 'private conditions' })), limitations: [],
  })
  return fieldSummary(run, snapshot)
}

const currentBatch = { area: 'batch', evidence: ['E1C'], assessment: 'meets' }
const trial = { area: 'reuse', action: 'trial', evidence: ['E1C'] }
const change = { area: 'replacement', action: 'replace', evidence: ['E1C', 'E1O'] }

test('reviewer disagreement preserves both authors, the observed support and adverse results', async t => {
  const { run, root } = await fixture(t)
  consider(run, root, change)
  run.selectionRationale = { at: 2, decision: 'keep', candidate: 2, revision: 1, reason: 'Keep for now.' }
  const projection = projectRunOpinions(run)
  assert.equal('decision' in projection, false)
  assert.equal('choices' in projection, false)
  const reviewer = projection.opinions.find(op => op.author === 'reviewer')!
  assert.equal(reviewer.action, 'replace')
  assert.equal(reviewer.withheld, undefined)
  assert.deepEqual(reviewer.measurements?.map(ref => [ref.side, ref.status]), [['candidate', 'pass'], ['original', 'fail']])
  const lead = projection.opinions.find(op => op.author === 'planner')!
  assert.equal(lead.decision, 'keep')
  assert.equal(lead.text, 'Keep for now.')
  assert.equal(lead.measurements, undefined)
  assert.equal(lead.counterexamples?.[0].side, 'original')
  assert.equal(lead.evidenceRefs, undefined)
})

test('revoked advice is removed from the current summary and retained in its source', async t => {
  const { run, root } = await fixture(t)
  const summary = consider(run, root, { ...change, text: 'Restricted finding.' })
  const model = { apiKey: 'fixture-key', model: 'stub', baseUrl: 'https://example.invalid' }
  const runtime = { actor: model, planner: model } as Runtime
  const original = 'Restricted review scope.'
  run.stage = 'ready'
  run.selectionRationale = { revision: 1, candidate: 2, decision: 'keep',
    reason: 'Restricted lead reason.', reasonGrants: ['history/lead'] }
  run.stopReason = 'Restricted lead note.'
  run.acceptance!.field!.reportGrants = ['history/review']
  run.acceptance!.field!.report!.limitations.push(original)
  run.conclusion = summary.conclusion
  run.assessment = summary.assessment
  run.activities = [{ role: 'service', at: 4, text: 'Historical observation.' }]
  run.limitations = [original]
  beginDelivery(run, summary, runtime, root)
  const snapshot = consoleSnapshot(run, runtime)
  assert.equal(snapshot.activities[0].text, 'Historical observation.')
  assert.doesNotMatch(JSON.stringify(snapshot), /Restricted (lead|review|finding)/)
  assert.equal(snapshot.delivery?.assessment, undefined)
  assert.ok(snapshot.limitations?.some(text => text.includes('不可访问')))
  assert.equal(installedEvaluation(run, runtime), undefined)
  assert.equal(run.delivery!.assessment?.conclusion, summary.conclusion)
  assert.equal(run.acceptance!.field!.report!.findings[0].text, 'Restricted finding.')
  assert.equal(run.selectionRationale.reason, 'Restricted lead reason.')
})

test('uncited and incompatible recommendations remain distinct without creating test results', async t => {
  const { run, root, row } = await fixture(t)
  delete row.original
  delete row.originalVerdict
  row.candidateOnly = true
  run.recommendationRequest = 'none'
  const result = consider(run, root, { area: 'reuse', action: 'trial', condition: 'Preview' },
    { area: 'reuse', action: 'avoid', condition: 'Production' }, { area: 'replacement', action: 'defer' })
  assert.equal(result.assessment.paired, 0)
  assert.equal(result.passed, 1)
  const projected = projectRunOpinions(run)
  assert.deepEqual(projected.opinions.map(op => [op.action, op.condition]),
    [['trial', 'Preview'], ['avoid', 'Production'], ['defer', undefined]])
  assert.ok(projected.opinions.every(op => !op.links?.length && !op.evidenceRefs?.length))
  assert.ok(projected.opinions.every(op => !op.measurements))
  assert.equal('decision' in result, false)
})

test('a credential-tainted qualifier hides only its own opinion and leaves the verified ZIP unchanged', async t => {
  const { run, root } = await fixture(t)
  const before = consider(run, root, currentBatch, trial, change)
  const old = await bundle(t, before)
  const model = { apiKey: 'synthetic-credential', model: 'stub', baseUrl: 'http://127.0.0.1:1' }
  const runtime = { actor: model, planner: model } as Runtime
  const result = consider(run, root, currentBatch, trial, { ...change, condition: model.apiKey })
  const original = structuredClone(run.acceptance!.field!.report)
  const current = await bundle(t, result)
  assert.equal(current.sha256, old.sha256)
  run.assessment = result.assessment
  run.stage = 'ready'
  run.opinionRevisions = [{ id: 'r-1', author: 'user', at: 3,
    basis: model.apiKey, limitations: [] }]
  const view = consoleSnapshot(run, runtime)
  assert.equal('decision' in view, false)
  assert.equal(view.opinions?.find(op => op.purpose === 'reuse')?.action, 'trial')
  assert.ok(view.opinions?.find(op => op.purpose === 'replacement')?.withheld)
  assert.equal(view.opinions?.find(op => op.purpose === 'replacement')?.action, undefined)
  assert.equal(view.opinionRevisions, undefined)
  assert.doesNotMatch(JSON.stringify(view), /synthetic-credential|"replace"|"adopt"/)
  const report = view.acceptance && 'field' in view.acceptance ? view.acceptance.field?.report : undefined
  assert.equal(report?.findings[2].action, undefined)
  assert.ok(report?.findings[2].withheld)
  assert.deepEqual(run.acceptance!.field!.report, original)
  const installed = installedEvaluation(run, runtime)
  assert.equal(installed?.passed, 1)
  assert.doesNotMatch(JSON.stringify(installed), /private-|replace|adopt|trial/)
})

test('contrary repeats are visible beside a cited first answer without becoming extra firsts', async t => {
  const { run, root, row, answer } = await fixture(t)
  const repeat: Comparison = { kind: row.kind, check: row.check, source: row.source }
  row.repetitions = [repeat]
  await answer(repeat, 'candidate', 'fail')
  const summary = consider(run, root, trial, change)
  run.assessment = summary.assessment
  const projected = projectRunOpinions(run)
  for (const op of projected.opinions) {
    assert.ok(op.links?.every(link => !link.repeat))
    assert.ok(op.counterexamples?.some(link => link.repeat === 1 && link.side === 'candidate' && link.status === 'fail'))
  }
  assert.equal(summary.passed, 1)
  assert.equal(summary.checked, 1)
  const evaluation = deliveryEvaluation(run)!
  assert.partialDeepStrictEqual(evaluation, { passed: 1, failed: 0, repeats: 1, repeatFailed: 1 })
  assert.match(usageNotes(evaluation).text.join(' '), /候选版复答通过 0 项，未通过 1 项/)
})

test('installed counts distinguish unverified, missing and inapplicable grades', async t => {
  const { run, root } = await fixture(t)
  run.assessment = consider(run, root, trial).assessment
  const repeats = run.assessment.observations!.selected.repeats
  Object.assign(repeats, { unverified: 1, unmeasured: 2, notApplicable: 4 })
  const evaluation = deliveryEvaluation(run)!
  assert.partialDeepStrictEqual(evaluation, { repeats: 3, repeatUnverified: 1, repeatMissing: 2, excluded: 4 })
  assert.match(usageNotes(evaluation).text.join(' '), /未核实 1 项，缺测 2 项.*另有 4 项/)
  repeats.failed = -1
  assert.equal(deliveryEvaluation(run), undefined)
})

test('review samples can add distinct passing inputs but cannot substitute for the reported fault', async t => {
  const { run, row, answer, summary } = await fixture(t)
  run.trialId = 'fault'
  run.trial = 'fault'
  run.trialMode = 'grade'
  run.trialSide = 'both'
  run.trialMandatory = true
  run.repairTargetCaseId = 'fault'
  async function append(id: string, original: 'fail' | 'pass', candidate: 'fail' | 'pass', review = false) {
    const item: Comparison = {
      caseId: id, materialGroupId: 'development-inputs', kind: review ? 'validation' : 'development', source: 'user',
      check: { ...row.check, prompt: id },
    }
    run.comparisons!.push(item)
    await answer(item, 'original', original)
    await answer(item, 'candidate', candidate)
    return item
  }
  const target = await append('fault', 'fail', 'fail')
  await append('existing behavior', 'pass', 'pass')
  await append('new review sample', 'pass', 'pass', true)
  await append('existing behavior', 'pass', 'pass', true)
  const before = summary()
  assert.ok(before.assessment.gains > 0)
  assert.deepEqual(before.assessment.reportedFailure, {
    caseId: 'fault', original: 'fail', candidate: 'fail', comparable: true, otherInputsBothPassed: 2,
  })
  assert.doesNotMatch(before.conclusion, /修复/)
  await answer(target, 'candidate', 'pass')
  const after = summary()
  assert.deepEqual(after.assessment.reportedFailure, {
    caseId: 'fault', original: 'fail', candidate: 'pass', comparable: true, otherInputsBothPassed: 2,
  })
  assert.doesNotMatch(after.conclusion, /修复/)
})
