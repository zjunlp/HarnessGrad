import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { strFromU8, unzipSync } from 'fflate'
import type { Comparison, Run, Verdict } from '../contract.ts'
import { componentDigest } from '../src/components.ts'
import type { Runtime } from '../src/config.ts'
import { deliveryEvaluation, deliveryWarnings, manifestResults, reviewedPairsLimit, usageNotes } from '../src/delivery-field.ts'
import { inspectZip } from '../src/deploy.ts'
import { deliverBundle } from '../src/delivery.ts'
import { applyDeliveryEvidence, beginDelivery, retryDeliverySummary } from '../src/delivery-attempt.ts'
import type { DeliverySummary } from '../src/delivery-contract.ts'
import { runWorkspace } from '../src/environments/index.ts'
import { digest, taskInput } from '../src/execution.ts'
import { bindReport, fieldSummary } from '../src/field/advice.ts'
import { assemble } from '../src/field/observations.ts'
import { consoleSnapshot } from '../src/console-snapshot.ts'
import { installedEvaluation } from '../src/deployment-comparison.ts'

const skill = { name: 'demo', summary: 'local', markdown: '---\nname: demo\ndescription: demo\n---\nInspect.\n' }

async function fixture(t: TestContext, onlyOriginal = false) {
  const root = mkdtempSync(join(tmpdir(), 'hg-field-delivery-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const row: Comparison = { kind: 'validation', source: 'user', reservedIndex: 1,
    check: { label: 'demo', purpose: 'private-purpose', prompt: 'private-input', match: 'exact', expected: 'yes' } }
  const run: Run = {
    id: 'example', createdAt: 1, updatedAt: 2, stage: 'paused', phase: 'packaging', policy: 'independent', deliveryReview: true,
    actor: 'stub', planner: 'stub', mode: 'offline', harnessVersion: 'fixture', title: 'example',
    activities: [], goal: 'example', comparisons: [row], validation: row.check, executionHistory: [],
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
    target[side === 'original' ? 'originalVerdict' : 'candidateVerdict'] = { status, reason: 'private-rationale' }
    target.executionIds = { ...target.executionIds, [side]: id }
    run.executionHistory!.push({ id, version, side, receipt: result.receipt, scope: target.kind, revision: 1,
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

async function bundle(t: TestContext, summary: DeliverySummary & { comparison?: 'bare' | 'project' }) {
  let packageId = ''
  const bytes = await deliverBundle([skill], 'fixture', t.signal, async input => {
    assert.deepEqual(input.names, [skill.name])
  }, { ...summary, onBundle(_, id) { packageId = id } })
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
  const reportFieldResults = summary.fieldResults
    ? manifestResults(summary.fieldResults, summary.decision, summary.checked, summary.passed)
    : undefined
  const reportManifest = {
    ...manifest,
    decision: summary.decision,
    checked: summary.checked,
    passed: summary.passed,
    ...(reportFieldResults && { fieldResults: reportFieldResults }),
  }
  const evaluation = deliveryEvaluation(summary)
  const notes = evaluation ? usageNotes(evaluation) : undefined
  const reportText = notes ? [notes.headline, ...notes.text].join('\n') : summary.conclusion
  return { manifest: reportManifest, zipManifest: manifest, packageId, readme, reportText, evaluation, sha256 }
}

test('recommendations never reassign the packaged candidate’s counts to the starting version', async t => {
  const { run, root, row, answer } = await fixture(t)
  const second: Comparison = { kind: row.kind, check: { ...row.check, prompt: 'private-second' }, source: row.source }
  run.comparisons!.push(second)
  await answer(second, 'candidate', 'fail')
  await answer(second, 'original', 'pass')
  const packages = new Set<string>()
  for (const [decision, recommended, action, evidence] of [
    ['keep', ['original'], 'retain', ['E2C', 'E2O']],
    ['adopt', ['candidate'], 'replace', ['E1C', 'E1O']],
    ['alternatives', ['candidate', 'original'], 'split', ['E1C', 'E1O', 'E2C', 'E2O']],
    ['no_selection', [], 'defer', ['E1C', 'E1O']],
  ] as const) {
    const result = consider(run, root, { area: 'replacement', action, evidence: [...evidence] })
    assert.equal(result.decision, decision)
    assert.equal(result.assessment.observations?.selected.first.passed, 1)
    assert.equal(result.assessment.observations?.baseline?.first.failed, 1)
    assert.match(result.conclusion, /候选第 2 版.*候选版首答通过 1 项.*起始版首答通过 1 项，未通过 1 项/)
    assert.match(result.limitations.join(' '), /起始版.*未通过/)
    Object.assign(result.fieldResults!.original.first, { extra: 'private-attempt' })
    const { manifest, packageId, evaluation } = await bundle(t, result)
    assert.equal(evaluation?.replacement, action === 'defer' ? 'undecided' : action)
    packages.add(packageId)
    assert.equal(manifest.decision, decision)
    assert.equal(manifest.checked, 2)
    assert.equal(manifest.passed, 1)
    assert.equal(manifest.fieldResults.counted, 'candidate')
    assert.equal(manifest.fieldResults.packaged, 'candidate')
    assert.deepEqual(manifest.fieldResults.recommended, recommended)
    assert.equal(manifest.fieldResults.candidate.number, 2)
    assert.equal(manifest.fieldResults.candidate.first.passed, 1)
    assert.equal(manifest.fieldResults.original.first.failed, 1)
  }
  assert.equal(packages.size, 1)
})

test('missing controls, deliberately unpaired tasks, unknown grades and failed repeats stay distinct', async t => {
  const { run, row, answer, summary } = await fixture(t)
  const repeat: Comparison = { kind: row.kind, check: row.check, source: row.source }
  row.repetitions = [repeat]
  await answer(repeat, 'candidate', 'fail')
  const another: Comparison = { kind: row.kind, check: { ...row.check, prompt: 'private-second' },
    source: row.source, candidateOnly: true, reservedIndex: 2 }
  await answer(another, 'candidate', 'uncertain')
  run.comparisons!.push(another)
  run.additionalValidations = [another.check, { prompt: 'private-unrecorded' }]
  delete row.original
  delete row.originalVerdict
  const result = summary()
  assert.equal(result.checked, 1)
  assert.equal(result.passed, 1)
  // User-only `additionalValidations` stay strictly isolated from delivery review.
  assert.match(result.conclusion, /另有 1 项未核实.*候选版同题复测通过 0 项，未通过 1 项/)
  assert.match(result.limitations.join(' '), /起始版有 1 项未取得可核实的答卷.*仅安排了候选版/)
  const { fieldResults } = (await bundle(t, result)).manifest
  assert.equal(fieldResults.unrecordedReserved, 0)
  assert.equal(fieldResults.candidateOnly, 1)
  assert.equal(fieldResults.candidate.first.unverified, 1)
  assert.equal(fieldResults.candidate.repeats.failed, 1)
  assert.equal(fieldResults.original.first.unmeasured, 1)
  row.candidateOnly = true
  assert.match(summary().conclusion, /起始版未测/)
})

test('a starting-version-only evaluation attributes gaps to it and describes no package', async t => {
  const { summary } = await fixture(t, true)
  const result = summary()
  assert.equal(result.fieldResults, undefined)
  assert.match(result.conclusion, /起始版首答通过 0 项，未通过 1 项/)
  assert.doesNotMatch(result.conclusion, /候选|打包/)
  assert.match(result.limitations.join(' '), /起始版.*未通过/)
})

test('delivery retry restores the snapshot independently and reprojects a withdrawn recommendation', async t => {
  const { run, root, row } = await fixture(t)
  const result = consider(run, root, change)
  beginDelivery(run, result, {} as Runtime, root)
  run.delivery!.status = 'interrupted'
  const saved = retryDeliverySummary(run)!
  assert.deepEqual(saved.fieldResults, result.fieldResults)
  result.fieldResults!.candidate.first.passed = 9
  assert.equal(saved.fieldResults!.candidate.first.passed, 1)
  await assert.rejects(bundle(t, result), /统计不符/)
  saved.fieldResults!.original.first.failed = 99
  const restored = retryDeliverySummary(run)!
  assert.equal(restored.fieldResults!.original.first.failed, 1)
  assert.throws(() => beginDelivery({ ...run, selectedAttempt: 3 }, restored, {} as Runtime, root), /候选版本不符/)
  run.delivery!.trials = [{ ...row, kind: 'development', candidateVerdict: { status: 'fail', reason: 'replay' } }]
  const revised = applyDeliveryEvidence(run, restored)
  assert.equal(revised.decision, 'no_selection')
  assert.match(revised.conclusion, /复测曾未通过.*起始版首答/)
  assert.doesNotMatch(revised.conclusion, /建议换用候选版/)
  const { manifest } = await bundle(t, revised)
  assert.equal(manifest.decision, 'no_selection')
  assert.deepEqual(manifest.fieldResults.recommended, [])
  assert.equal(manifest.fieldResults.original.first.failed, 1)
  assert.equal(run.delivery!.assessment?.decision, 'adopt')
})

type Opinion = { area: string; action?: string; assessment?: string; evidence: string[]; text?: string }
function consider(run: Run, root: string, ...findings: Opinion[]) {
  const state = run.acceptance!.field!
  state.access ??= []
  const snapshot = assemble(run, { root, baseline: [] })
  const daily = run.dailyRequest === run.comparisons![0].check.prompt && snapshot.index.list[0]?.canVerify
  if (daily) state.access.push({ at: 1, revision: snapshot.report.revision, links: [snapshot.aliases.get('E1C')!],
    sections: ['input', 'check'], delivered: [snapshot.readIds.get('E1C')!] })
  state.report = bindReport(snapshot, {
    ...(daily && { requirementEvidence: [{ cite: 'E1C', requirement: 'example', source: 'prompt', fact: 'private-input',
      independent: true, provenance: 'unexposed user input', basis: 'Separate question posed for the example.' }] }),
    findings: findings.map(f => ({ ...f, text: f.text ?? 'private conditions' })), limitations: [],
  })
  return fieldSummary(run, snapshot)
}

const currentBatch = { area: 'batch', evidence: ['E1C'], assessment: 'meets' }
const trial = { area: 'reuse', action: 'trial', evidence: ['E1C'] }
const change = { area: 'replacement', action: 'replace', evidence: ['E1C', 'E1O'] }

test('a credential-tainted qualifier cannot leave a public action in the CLI, archived package or installed trial', async t => {
  const { run, root } = await fixture(t)
  const before = consider(run, root, currentBatch, trial, change)
  const old = await bundle(t, { ...before, comparison: 'project' })
  assert.equal(old.evaluation?.replacement, 'replace')
  const tainted = (item: { area: string; evidence: string[]; assessment?: string; action?: string }) => ({
    ...item,
    text: 'Bearer sk-secret-token',
  })
  const result = consider(run, root, currentBatch, tainted(trial), tainted(change))
  const original = structuredClone(run.acceptance!.field!.report)
  assert.equal(result.decision, 'no_selection')
  assert.ok(result.limitations.some(text => text.includes('受保护凭据')))
  assert.ok(result.fieldResults?.choices?.reuse.length)
  assert.ok(result.fieldResults?.choices?.reuse.every(item => item.validity === 'withheld_access'))
  const current = await bundle(t, { ...result, comparison: 'bare' })
  assert.equal(current.packageId, old.packageId)
  assert.equal(current.sha256, old.sha256, 'withholding recommendation must never alter the verified ZIP')
  assert.equal(current.manifest.decision, 'no_selection')
  assert.equal(current.evaluation?.replacement, 'undecided')
  assert.equal(current.evaluation?.reuse, 'undecided')
  assert.equal(current.evaluation?.passed, 1)
  assert.doesNotMatch(current.reportText, /建议换用候选版|有限试用/)
  const model = { apiKey: 'fixture-key', model: 'stub', baseUrl: 'http://127.0.0.1:1' }
  const runtime = { actor: model, planner: model } as Runtime
  const installed = installedEvaluation(run, runtime, old.evaluation)
  assert.equal(installed?.replacement, 'undecided')
  assert.equal(installed?.reuse, 'undecided')
  Object.assign(run, { stage: 'ready', decision: 'adopt', conclusion: 'obsolete conclusion',
    activities: [{ role: 'service', at: 2, text: 'obsolete conclusion' }],
    collaboration: { exchanges: [] }, delivery: { assessment: before } })
  const view = consoleSnapshot(run, runtime)
  assert.equal(view.decision, 'no_selection')
  assert.equal(view.delivery?.assessment?.decision, 'no_selection')
  assert.doesNotMatch(JSON.stringify(view), /建议换用候选版|有限试用|obsolete conclusion|Bearer sk-secret-token/)
  const viewField = view.acceptance && 'field' in view.acceptance ? view.acceptance.field?.report : undefined
  assert.ok(viewField?.choices?.replacement.every(item => item.validity === 'withheld_access'))
  assert.ok(viewField?.choices?.reuse.every(item => item.validity === 'withheld_access'))
  assert.deepEqual(run.acceptance!.field!.report, original)
})

test('daily wording gaps are reported in limitations and fulfillment without hard-blocking reviewer advice', async t => {
  const { run, root, row } = await fixture(t)
  const before = consider(run, root, currentBatch, trial, change)
  const old = await bundle(t, before)
  const model = { apiKey: 'fixture-key', model: 'stub', baseUrl: 'http://127.0.0.1:1' }
  const runtime = { actor: model, planner: model } as Runtime
  run.dailyRequest = 'Check the new batch'
  assert.equal(installedEvaluation(run, runtime, old.evaluation)?.replacement, 'replace')
  run.stage = 'ready'
  const uncovered = consider(run, root, currentBatch, trial, change)
  assert.equal(uncovered.decision, 'adopt')
  assert.equal(uncovered.assessment.fulfillment, 'unverified')
  assert.equal(uncovered.fieldResults?.choices?.reuse.find(item => item.side === 'candidate')?.action, 'trial')
  assert.ok(uncovered.limitations.some(text => text.includes('日常原话')))
  const next = await bundle(t, uncovered)
  assert.equal(next.evaluation?.replacement, 'replace')
  assert.equal(next.evaluation?.passed, 1)
  Object.assign(run, { decision: 'adopt', conclusion: uncovered.conclusion, delivery: { assessment: uncovered } })
  const view = consoleSnapshot(run, runtime)
  assert.equal(view.decision, 'adopt')
  const fieldReport = view.acceptance && 'field' in view.acceptance ? view.acceptance.field?.report : undefined
  assert.ok(fieldReport?.limitations.some(text => text.includes('日常原话')))
  run.dailyRequest = row.check.prompt
  const accepted = consider(run, root, currentBatch, trial, change)
  assert.equal(accepted.decision, 'adopt')
  assert.equal(accepted.assessment.fulfillment, 'notAssessed')
  assert.equal(accepted.fieldResults?.choices?.reuse.find(item => item.side === 'candidate')?.action, 'trial')
  assert.ok(!accepted.limitations.some(text => text.includes('日常原话')))
  assert.equal(installedEvaluation(run, runtime, old.evaluation)?.replacement, 'replace')
})

test('withholding only replacement conditions preserves the separately explained reuse advice', async t => {
  const { run, root } = await fixture(t)
  const snapshot = assemble(run, { root, baseline: [] })
  const model = { apiKey: 'synthetic-credential' }
  const runtime = { actor: model, planner: model } as Runtime
  run.acceptance!.field!.report = bindReport(snapshot, { findings: [
    { ...trial, text: 'Check every output.' }, { ...change, text: model.apiKey },
  ], limitations: [] })
  const result = fieldSummary(run, snapshot, runtime)
  assert.equal(result.decision, 'no_selection')
  assert.partialDeepStrictEqual(result.fieldResults?.choices?.reuse, [{ side: 'candidate', action: 'trial', validity: 'valid' }])
  assert.ok(result.fieldResults?.choices?.replacement.every(item => item.validity === 'withheld_access'))
  assert.equal((await bundle(t, result)).evaluation?.reuse, 'trial')
})

test('handoff and a bounded trial survive without controls, but cannot become replacement via another finding', async t => {
  const { root, row, run } = await fixture(t)
  row.candidateOnly = true
  const batch = consider(run, root, currentBatch)
  assert.equal(batch.decision, 'no_selection')
  assert.equal(batch.assessment.recommendation, 'proposed')
  assert.deepEqual(batch.fieldResults!.choices!.reuse, [])
  const result = consider(run, root, currentBatch, trial, { ...change, action: 'defer', evidence: ['E1C'] })
  assert.equal(result.decision, 'no_selection')
  assert.equal(result.assessment.recommendation, 'proposed')
  assert.match(result.conclusion, /可用 1 份.*有限试用.*替换起始版未定/)
  const { manifest } = await bundle(t, result)
  assert.deepEqual(manifest.fieldResults.recommended, [])
  assert.partialDeepStrictEqual(manifest.fieldResults.choices, {
    batch: { ready: 1, reviewed: 0, hold: 0, open: 0 },
    reuse: [{ side: 'candidate', action: 'trial', validity: 'valid' }],
    replacement: [],
  })
  assert.throws(() => consider(run, root, trial, { ...change, evidence: ['E1C'] }), /同题双方/)
  const noteOnly = consider(run, root, { ...trial, action: undefined })
  assert.equal(noteOnly.decision, 'no_selection')
  assert.deepEqual(noteOnly.fieldResults!.choices!.reuse, [])
  assert.throws(() => consider(run, root, { ...trial, area: 'permission' }), /action/)
  delete row.candidateOnly
  assert.throws(() => consider(run, root, { ...change, evidence: ['E1C'] }, { area: 'permission', evidence: ['E1O'] }), /同题双方/)
  assert.throws(() => consider(run, root, { ...trial, evidence: ['E1O'] }, currentBatch), /失败|正面依据/)
  assert.throws(() => consider(run, root, { ...trial, evidence: ['E1C', 'E1O'] }), /同一版本/)
  assert.throws(() => consider(run, root, { ...change, action: 'retain' }), /失败/)
  assert.throws(() => consider(run, root, { ...change, action: 'split' }), /失败/)
  const coexisting = consider(run, root, { ...change, action: 'replace' }, { ...trial, action: 'avoid' })
  assert.equal(coexisting.decision, 'adopt')
  assert.equal(coexisting.fieldResults?.choices?.reuse.find(item => item.side === 'candidate')?.action, 'avoid')
  assert.equal(consider(run, root, change).decision, 'adopt')
})

test('a failed candidate cannot recommend itself using a whole-answer claim, repeat, or unrelated control', async t => {
  const { root, run, row, answer } = await fixture(t)
  await answer(row, 'candidate', 'fail')
  await answer(row, 'original', 'pass')
  assert.throws(() => consider(run, root, currentBatch), /无法确认整份/)
  assert.throws(() => consider(run, root, trial), /失败/)
  assert.throws(() => consider(run, root, change), /失败/)
  assert.throws(() => consider(run, root, { ...change, evidence: ['E1C'] }), /同题双方/)
  assert.equal(consider(run, root, { ...change, action: 'retain' }).decision, 'keep')
  const same: Comparison = { kind: row.kind, check: row.check, source: row.source }
  row.repetitions = [same]
  await answer(same, 'candidate', 'pass')
  assert.throws(() => consider(run, root, { ...change, evidence: ['E1CR1', 'E1O'] }), /同题双方/)
  const second: Comparison = { kind: row.kind, check: { ...row.check, prompt: 'different task' }, source: row.source }
  run.comparisons!.push(second)
  await answer(second, 'candidate', 'pass')
  await answer(second, 'original', 'fail')
  assert.throws(() => consider(run, root, { ...change, evidence: ['E2C', 'E1O'] }), /同题双方/)
  const bounded = { ...trial, evidence: ['E1C', 'E2C'] }
  const mixed = consider(run, root, bounded, { ...currentBatch, evidence: ['E2C'], assessment: 'undetermined' })
  const { reportText } = await bundle(t, mixed)
  assert.match(reportText, /本批首答建议可用 0 份，暂缓 1 份，未确认 1 份/)
  assert.equal(mixed.fieldResults!.choices!.reuse.find(item => item.side === 'candidate')?.action, 'trial')
  assert.equal(mixed.fieldResults!.choices!.batch.hold, 1)
  assert.equal(mixed.fieldResults!.choices!.batch.open, 1)
  assert.equal(mixed.decision, 'no_selection')
  assert.throws(() => consider(run, root, { ...bounded, action: 'use' }), /建议使用/)
  assert.throws(() => consider(run, root, bounded, { ...currentBatch, evidence: ['E2C'], assessment: 'violates' }), /正面依据/)
  assert.equal(consider(run, root, { ...change, action: 'retain', evidence: ['E1O', 'E1C', 'E1CR1'] }).decision, 'keep')
  assert.throws(() => consider(run, root, { ...change, evidence: ['E1O', 'E1C', 'E1CR1'] }), /失败/)
  const result = consider(run, root, { ...change, action: 'split', evidence: ['E1C', 'E1O', 'E2C', 'E2O'] })
  assert.equal(result.decision, 'alternatives')
  assert.equal(result.fieldResults!.choices!.batch.hold, 1)
  assert.equal(result.fieldResults!.choices!.batch.open, 1)
  assert.equal(result.assessment.comparison, 'mixed')
  assert.throws(() => consider(run, root, { ...change, evidence: ['E1C', 'E1O', 'E2C', 'E2O'] }), /反例可另列 batch/)
  const scoped = consider(run, root, { ...change, evidence: ['E2C', 'E2O'] },
    { ...currentBatch, assessment: 'violates', evidence: ['E1C'] })
  assert.equal(scoped.decision, 'adopt')
  assert.equal(scoped.fieldResults?.choices?.batch.hold, 1)
  assert.match(scoped.conclusion, /暂缓 1 份/)
  assert.equal(scoped.assessment.losses, 1)
  run.executionHistory!.at(-1)!.environment = digest('other environment')
  assert.throws(() => consider(run, root, { ...change, evidence: ['E2C', 'E2O'] }), /同题双方/)
})

test('delivery retries withdraw a trial independently of the legacy decision and retain the batch history', async t => {
  const { root, run, row } = await fixture(t)
  const result = consider(run, root, currentBatch, trial)
  run.assessment = result.assessment
  beginDelivery(run, result, {} as Runtime, root)
  run.delivery!.status = 'interrupted'
  const saved = retryDeliverySummary(run)!
  assert.deepEqual(saved.fieldResults!.choices, result.fieldResults!.choices)
  run.delivery!.trials = [{ ...row, kind: 'development', candidateVerdict: { status: 'fail', reason: 'replay' } }]
  const revised = applyDeliveryEvidence(run, saved)
  assert.deepEqual(applyDeliveryEvidence(run, revised), revised)
  assert.equal(revised.decision, 'no_selection')
  assert.equal(run.assessment.recommendation, 'stale')
  assert.ok(run.acceptance!.field!.report!.withdrawn)
  assert.match(revised.conclusion, /复测曾未通过.*可用 1 份/)
  assert.doesNotMatch(revised.conclusion, /有限试用/)
  assert.equal(saved.fieldResults!.choices!.reuse.find(item => item.side === 'candidate')?.action, 'trial')
  Object.assign(revised.fieldResults!.choices!, { extra: 'private-history' })
  const before = await bundle(t, saved)
  const { manifest, packageId, sha256, evaluation, reportText } = await bundle(t, revised)
  assert.match(before.reportText, /有限试用/)
  assert.equal(packageId, before.packageId, 'withdrawal must not invalidate existing recheck evidence')
  assert.equal(sha256, before.sha256, 'withdrawal updates the report without rewriting the stable ZIP')
  assert.equal(evaluation?.reuse, 'undecided')
  assert.doesNotMatch(reportText, /有限试用/)
  assert.ok(manifest.fieldResults.choices.reuse.every((item: { validity?: string }) => item.validity === 'invalidated'))
  assert.equal(manifest.fieldResults.choices.batch.ready, 1)
  await assert.rejects(bundle(t, { ...revised, decision: 'adopt' }), /归档决定不一致/)
  revised.fieldResults!.choices!.batch.ready++
  await assert.rejects(bundle(t, revised), /首答统计不一致/)
})

test('an installed trial distinguishes first attempts, supplemental review and replacement without private text', async t => {
  const { root, row, run } = await fixture(t)
  row.candidateOnly = true
  const result = consider(run, root, currentBatch, trial)
  const fields = result.fieldResults!
  fields.candidate.first.unverified = 2
  fields.candidate.repeats.failed = 1
  fields.candidateOnly = 3
  fields.choices!.batch.reviewed = 2
  Object.assign(fields.choices!, { reason: 'private-conditions' })
  const { evaluation, reportText } = await bundle(t, result)
  assert.partialDeepStrictEqual(evaluation, {
    version: 2, reuse: 'trial', replacement: 'undecided',
    passed: 1, failed: 0, unverified: 2, missing: 0, ready: 1, reviewed: 2, hold: 0, open: 0, repeats: 1, original: 0,
    repeatFailed: 1,
  })
  assert.equal(evaluation?.reuseChoices?.length, 1)
  assert.match(reportText, /候选第 2 版 · 仅建议有限试用 · 是否替换起始版未定/)
  assert.match(reportText, /首答共 3 项。系统判定通过 1 项，未通过 0 项，另有 2 项未核实/)
  assert.match(reportText, /本批首答建议可用 3 份，暂缓 0 份，未确认 0 份/)
  assert.match(reportText, /2 项经验收者补充核对后建议可用，未计入系统通过数/)
  assert.match(reportText, /同题复测 1 项另计，其中未通过 1 项。本轮未测起始版/)
  assert.match(reportText, /适用条件.*验收报告/)
  assert.doesNotMatch(reportText, /checked|fieldResults|no_selection|trial/)
  assert.equal(deliveryEvaluation({ ...result, checked: 2 }), undefined)
  assert.equal(deliveryEvaluation({ ...result, decision: 'adopt' }), undefined)
  assert.equal(deliveryEvaluation({
    ...result,
    fieldResults: {
      ...fields,
      choices: { ...fields.choices!, reuse: [{ side: 'candidate', action: 'private-conditions' as never }] },
    },
  }), undefined)
  Object.assign(fields.choices!, { reviewedPairs: 1 })
  await assert.rejects(bundle(t, result), /补核对照数量无效/)
})

test('using a cited first answer keeps a contrary repeat visible in the archive and installed advice', async t => {
  const { root, run, row, answer } = await fixture(t)
  const sample: Comparison = { kind: row.kind, check: row.check, source: row.source }
  row.repetitions = [sample]
  await answer(sample, 'candidate', 'pass')
  const steady = await bundle(t, consider(run, root, currentBatch, change))
  assert.deepEqual(deliveryWarnings(steady.evaluation!), [], 'a failed control is not a failure of the recommended version')
  await answer(sample, 'candidate', 'fail')
  assert.throws(() => consider(run, root, currentBatch, change), /E1CR1/)
  const { evaluation, reportText, manifest } = await bundle(t, consider(run, root, currentBatch, {
    ...change, evidence: [...change.evidence, 'E1CR1'],
  }))
  assert.equal(manifest.decision, 'adopt')
  assert.deepEqual(manifest.fieldResults.choices, steady.manifest.fieldResults.choices)
  assert.equal(manifest.fieldResults.candidate.repeats.failed, 1)
  assert.doesNotMatch(JSON.stringify(manifest), /repeatFailed|originalFailed/)
  assert.deepEqual(deliveryWarnings(evaluation!), [{ subject: 'repeat', failed: 1, unverified: 0, missing: 0 }])
  const { headline, text } = usageNotes(evaluation!)
  assert.match(headline, /建议换用候选版.*有未通过项/)
  assert.ok(reportText.includes(headline) && text.every(line => reportText.includes(line)))
  assert.match(reportText, /候选版同题复测 1 项另计，其中未通过 1 项/)
  assert.notEqual(steady.reportText, reportText)
  // Trust only the original counts when computing deliveryEvaluation.
  const copy = consider(run, root, currentBatch, { ...change, evidence: [...change.evidence, 'E1CR1'] })
  Object.assign(copy.fieldResults!, { repeatFailed: 0, originalReuse: 'use' })
  assert.deepEqual(deliveryEvaluation(copy), evaluation)
  copy.fieldResults!.candidate.repeats.failed = -1
  assert.equal(deliveryEvaluation(copy), undefined)
})

test('retaining or trying the starting version surfaces its own missing and contrary records', async t => {
  const { root, run, row, answer } = await fixture(t)
  const second: Comparison = { kind: row.kind, check: { ...row.check, prompt: 'private-second' }, source: row.source }
  run.comparisons!.push(second)
  await answer(second, 'candidate', 'fail')
  await answer(second, 'original', 'pass')
  const retain = { ...change, action: 'retain', evidence: ['E2C', 'E2O'] }
  const { evaluation, reportText } = await bundle(t, consider(run, root, retain))
  assert.equal(evaluation?.replacement, 'retain')
  assert.deepEqual(deliveryWarnings(evaluation!), [{ subject: 'original', failed: 1, unverified: 0, missing: 0 }])
  assert.match(reportText, /起始版另有 2 项记录，其中未通过 1 项/)
  const split = await bundle(t, consider(run, root,
    { ...change, action: 'split', evidence: ['E1C', 'E1O', 'E2C', 'E2O'] }))
  assert.deepEqual(deliveryWarnings(split.evaluation!).map(issue => issue.subject), ['first', 'original'])
  delete row.original
  delete row.originalVerdict
  const next = await bundle(t, consider(run, root, { ...trial, evidence: ['E2O'] }))
  assert.equal(next.manifest.decision, 'no_selection')
  assert.equal(next.evaluation?.originalReuse, 'trial')
  assert.deepEqual(deliveryWarnings(next.evaluation!), [{ subject: 'original', failed: 0, unverified: 0, missing: 1 }])
  assert.match(next.reportText, /起始版仅建议有限试用/)
  assert.match(next.reportText, /起始版另有 2 项记录，其中缺测 1 项/)
  assert.match(usageNotes(next.evaluation!).headline, /起始版有缺测项/)
  assert.deepEqual(deliveryWarnings({ ...next.evaluation!, originalReuse: 'avoid' }), [])
})

test('repeat checks distinguish unverified results from missing answers', async t => {
  const { root, run } = await fixture(t)
  const result = consider(run, root, change)
  const fields = result.fieldResults!
  fields.candidate.repeats.unverified = 1
  fields.candidate.repeats.unmeasured = 2
  const { evaluation, reportText } = await bundle(t, result)
  assert.match(reportText, /候选版同题复测 3 项另计，其中未核实 1 项、缺测 2 项/)
  assert.partialDeepStrictEqual(evaluation, { repeatUnverified: 1, repeatMissing: 2 })
  assert.deepEqual(deliveryWarnings(evaluation!), [{ subject: 'repeat', failed: 0, unverified: 1, missing: 2 }])
})

test('replacement can cite a reviewer-confirmed pair without adding automatic passes', async t => {
  const { root, run } = await fixture(t)
  const result = consider(run, root, currentBatch, trial, change)
  const fields = result.fieldResults!
  fields.original.first.failed = 0
  fields.original.first.unverified = 1
  Object.assign(fields.choices!, { reviewedPairs: 1 })
  const { manifest, evaluation, reportText } = await bundle(t, result)
  assert.equal(manifest.fieldResults.choices.reviewedPairs, 1)
  assert.equal(evaluation?.reviewedPairs, 1)
  assert.equal(evaluation?.replacement, 'replace')
  assert.equal(evaluation?.reviewed, 0)
  assert.equal(evaluation?.passed, 1)
  assert.equal(manifest.fieldResults.original.first.passed, 0)
  assert.match(reportText, /建议换用候选版/)
  assert.match(reportText, /1 组同题对照依靠验收者补核/)
  assert.doesNotMatch(reportText, /未测起始版|没有.*同题对照/)
  fields.choices!.reviewedPairs = 2
  assert.equal(deliveryEvaluation(result), undefined)
})

test('a failed reinstall repeat withdraws the comparison note along with the replacement it describes', async t => {
  const { root, run, row } = await fixture(t)
  const result = consider(run, root, currentBatch, trial, change)
  const fields = result.fieldResults!
  fields.original.first.failed = 0
  fields.original.first.unverified = 1
  Object.assign(fields.choices!, { reviewedPairs: 1 })
  result.limitations.push(reviewedPairsLimit)
  beginDelivery(run, result, {} as Runtime, root)
  run.delivery!.trials = [{ ...row, kind: 'development', candidateVerdict: { status: 'fail', reason: 'replay' } }]
  const revised = applyDeliveryEvidence(run, result)
  assert.equal(revised.decision, 'no_selection')
  assert.ok(revised.fieldResults!.choices!.replacement.every(item => item.validity === 'invalidated'))
  assert.deepEqual(revised.limitations.slice(0, -1), result.limitations.slice(0, -1))
  assert.match(revised.limitations.at(-1)!, /复测曾未通过/)
  const { manifest, reportText, evaluation } = await bundle(t, revised)
  assert.doesNotMatch(JSON.stringify(manifest) + reportText, /换版意见含|组同题对照依靠|reviewedPairs/)
  assert.equal(evaluation?.reviewedPairs, undefined)
  assert.equal(result.limitations.at(-1), reviewedPairsLimit)
})
