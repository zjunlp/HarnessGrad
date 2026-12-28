import { authorTrialActions } from '../src/public-trial-actions.ts'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { text } from 'node:stream/consumers'
import { test } from 'node:test'
import type { PublicObservation, Run, TaskService } from '../contract.ts'
import type { AcceptanceSpace } from '../src/acceptance-contract.ts'
import type { Runtime } from '../src/config.ts'
import { publicTrialSubmission } from '../src/trial-files.ts'
import { inspectTrialExecution } from '../src/diagnosis.ts'
import { readInteractionEvidence } from '../src/environments/interaction-evidence.ts'
import { runWorkspace } from '../src/environments/workspace.ts'
import { digest, execution } from '../src/execution.ts'
import { publicFiles } from '../src/file-task.ts'
import { developmentContext } from '../src/field/public-context.ts'
import { authorEvidence } from '../src/planner-evidence.ts'
import { modelJSON } from '../src/planner-data.ts'
import { publicReviewData } from '../src/public-evidence.ts'
import { prepareProbe } from '../src/prepare-probe.ts'
import { publicObserver } from '../src/public-observation.ts'
import { Records } from '../src/records.ts'
import { trialOutcomes } from '../src/trial-outcomes.ts'

function call(socketPath: string, method: string, path: string) {
  return new Promise<number | undefined>((resolve, reject) => {
    request({ socketPath, method, path, agent: false }, res => {
      text(res).then(() => resolve(res.statusCode), reject)
    }).on('error', reject).end()
  })
}

for (const browser of [false, true]) test(`public ${browser ? 'browser' : 'service'} observations expose one sealed audit to both Agents`, {
  skip: browser && !process.env.HG_CUSTOMIZATION_PLAYWRIGHT ? 'Set HG_CUSTOMIZATION_PLAYWRIGHT for Chromium' : false,
}, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'hg-public-audit-'))
  const records = new Records(join(dir, 'runs.sqlite'))
  t.after(() => { records.close(); rmSync(dir, { recursive: true, force: true }) })
  const model = { model: 'fixture', apiKey: 'fixture-credential', baseUrl: 'https://fixture.invalid' }
  const runtime = { actor: model, planner: model } as Runtime
  const prompt = 'Read the record and leave it unchanged.'
  const routes: TaskService['routes'] = [
    { method: 'GET', path: '/record', from: 'open', response: 'Already complete', ...(browser && { label: 'Read record' }) },
    { method: 'POST', path: '/write', from: 'closed', response: 'Changed', ...(browser && { label: 'Commit' }) },
  ]
  const service: TaskService = { initial: 'open', routes, ...(browser && { browser: { title: 'Record' } }) }
  const inputs = { 'handbook.txt': 'Read the record first.' }
  const run: Run = {
    id: 'public-audit', title: 'Record', mode: 'offline', stage: 'planning', createdAt: 1, updatedAt: 1,
    planner: 'offline', actor: 'offline', harnessVersion: 'fixture', goal: prompt, activities: [], comparisons: [], executionHistory: [],
    dailyRequest: prompt, trial: prompt, fileTask: { inputs, outputs: {}, service },
  }
  records.put(run)
  let executed = 0
  const observe = publicObserver(run, records, async (row, skills) => {
    executed++
    const ticket = execution(run, runtime, row, 'original', skills)
    run.executionEnvironment = ticket.environment
    run.executionHistory!.push(ticket)
    const { answer, receipt } = await runWorkspace({
      root: records.environmentRoot, projectId: run.id, attemptId: ticket.id, operationId: ticket.id,
      version: ticket.version, prompt, files: publicFiles(row.check), service: row.check.fileTask!.service,
    }, async ({ files }) => {
      const socket = files!.serviceSocket!
      if (browser) assert.equal(await call(socket, 'GET', '/browser'), 200)
      assert.equal(await call(socket, 'POST', browser ? '/browser/2' : '/write'), 409)
      assert.equal(await call(socket, browser ? 'POST' : 'GET', browser ? '/browser/1' : '/record'), 200)
      return { output: 'Already complete', skillRead: null }
    })
    row.original = { ...answer, durationMs: 5 }
    row.executionIds = { original: ticket.id }
    Object.assign(ticket, { status: 'completed', receipt, answerDigest: digest(row.original) })
    records.put(run)
  })
  const prepared = await prepareProbe(run, { observeOnly: true, prompt, service, inputs }, {
    fallback: 'delegate', read: () => undefined, records, apiKey: model.apiKey,
  })
  assert.equal(prepared.mode, 'observe')
  const result = (await observe(prepared, 0, []))!
  const ticket = run.executionHistory![0]
  const direct = inspectTrialExecution(run, [], [], records.environmentRoot, records)
  const operations = await direct.execute({ execution: ticket.id, view: 'operations' }) as typeof result
  const full = await direct.execute({ execution: ticket.id }) as typeof result
  const peer = JSON.parse(publicReviewData(run, 0, ticket.id, [], undefined, records))
  const space = { candidate: 0 } as AcceptanceSpace
  const context = developmentContext({ run, baseline: [], records, environmentRoot: records.environmentRoot,
    request: { model: runtime.planner, signal: t.signal }, log() {}, session: async () => {} }, space)!
  const reviewer = context.read(1)
  assert.equal(context.diagnostics()[0].firstAttempt, ticket.id)
  // A retry can authenticate an earlier sealed answer without changing the
  // interrupted execution receipt or counting another answer.
  const recovered = structuredClone(run)
  recovered.executionHistory![0].status = 'interrupted'
  recovered.publicObservations![0].reusedExecutions = {
    original: { executionId: ticket.id, sourceRunId: run.id, reusedAt: Date.now(), conditions: {} },
  }
  const resumed = developmentContext({ run: recovered, baseline: [], records, environmentRoot: records.environmentRoot,
    request: { model: runtime.planner, signal: t.signal }, log() {}, session: async () => {} }, space)!
  assert.partialDeepStrictEqual(resumed.diagnostics()[0], { status: 'interrupted', recovered: true, firstAttempt: ticket.id })
  assert.partialDeepStrictEqual(resumed.read(1), { answer: { output: 'Already complete' } })

  const journal = readInteractionEvidence(records.environmentRoot, run.id, ticket.receipt!)
  assert.equal(journal.coverage[0].status, 'complete')
  const rejectedAttempt = journal.events.find(event => event.stage === 'attempted' && event.path === '/write')
  assert.ok(rejectedAttempt?.request)
  assert.ok(journal.events.some(event => event.stage === 'rejected' && event.request === rejectedAttempt!.request))
  assert.ok(journal.events.some(event => event.stage === 'accepted' && event.path === '/record'))
  for (const projection of [result, operations, full, peer, reviewer]) {
    assert.deepEqual(projection.audit, journal)
    assert.doesNotMatch(JSON.stringify(projection), /fixture-credential/)
  }
  assert.equal(result.graded, false)
  assert.equal(reviewer.graded, false)
  assert.equal(peer.graded, false)
  assert.deepEqual(trialOutcomes(run), [])
  assert.deepEqual(run.comparisons, [])
  assert.equal(executed, 1)

  const owner = authorEvidence(run, records, {
    model: runtime.planner, instructions: '', context: {}, signal: t.signal, finish: 'finish', isDone: () => false,
    tools: [direct, { ...direct, name: 'add_probe' }],
  })
  const entry = { sequence: 1, tool: 'inspect_trial_execution', body: modelJSON(operations) }
  assert.equal(owner.check()(entry), true)
  assert.equal(owner.check()({ ...entry, tool: 'add_probe', body: modelJSON(result) }), true)
  assert.equal(owner.check()({ ...entry, body: modelJSON({ ...operations,
    audit: { ...operations.audit, events: [] } }) }), false)
  assert.equal(owner.check()({ ...entry, body: modelJSON({ ...operations, hidden: 'unrecorded fact' }) }), false)
  const recheck = authorTrialActions(run, records, [], [], model.apiKey, {
    grading: () => ({ model: runtime.planner, signal: t.signal }), repeat: async () => assert.fail('unexpected repeat'),
  }, async () => assert.fail('unexpected observation')).find(t => t.name === 'attach_criterion')!
  const recheckArgs = { execution: ticket.id, reason: 'Check the existing record.',
    serviceChecks: [{ method: 'GET', path: '/record', expect: 'required' }] }
  assert.partialDeepStrictEqual(await recheck.execute(recheckArgs), { verdict: { status: 'pass' } })
  for (const projection of [context.read(1), await direct.execute({ execution: ticket.id, view: 'check' }),
    JSON.parse(publicReviewData(run, 0, ticket.id, [], undefined, records))]) {
    assert.deepEqual(JSON.parse(JSON.stringify(projection.assessments)), JSON.parse(JSON.stringify(run.observationAssessments)))
  }
  assert.deepEqual(trialOutcomes(run), [])
  const seal = ticket.receipt!
  ticket.receipt = { ...seal, complete: false }
  await assert.rejects(recheck.execute(recheckArgs), /公开试用或观察/)
  ticket.receipt = seal
  const submission = run.publicObservations![0]
  const oldId = submission.sample!.id
  submission.sample!.id = 'different'
  assert.equal(publicTrialSubmission(run, ticket), undefined)
  submission.sample!.id = oldId
  assert.ok(publicTrialSubmission(run, ticket))
  const freshOperations = await direct.execute({ execution: ticket.id, view: 'operations' })
  assert.equal(owner.check()({ ...entry, body: modelJSON(freshOperations) }), true)
  assert.ok(context.read(1))
  assert.equal(executed, 1)

  const incomplete: PublicObservation = {
    kind: 'development', source: 'agent', observeOnly: true, candidateNo: 0, revision: 1,
    check: { label: 'Interrupted open inspection', purpose: 'Check observable progress', prompt: 'Read a new record.',
      expected: '', match: 'rubric', fileTask: { inputs: {}, outputs: {}, service } },
  }
  run.publicObservations!.push(incomplete)
  const attempt = execution(run, runtime, incomplete, 'original', [])
  run.executionHistory!.push(attempt)
  incomplete.executionIds = { original: attempt.id }
  const failure = new Error('fixture interruption')
  await assert.rejects(runWorkspace({
    root: records.environmentRoot, projectId: run.id, attemptId: attempt.id, operationId: attempt.id,
    version: attempt.version, prompt: incomplete.check.prompt, files: publicFiles(incomplete.check), service,
  }, async ({ files }) => {
    if (browser) assert.equal(await call(files!.serviceSocket!, 'GET', '/browser'), 200)
    assert.equal(await call(files!.serviceSocket!, browser ? 'POST' : 'GET', browser ? '/browser/1' : '/record'), 200)
    throw failure
  }), failure)
  attempt.status = 'failed'
  records.put(run)
  const partial = await direct.execute({ execution: attempt.id, view: 'operations' }) as typeof result
  const peerPartial = JSON.parse(publicReviewData(run, 0, attempt.id, [], undefined, records))
  const view = developmentContext({ run, baseline: [], records, environmentRoot: records.environmentRoot,
    request: { model, signal: t.signal }, log() {}, session: async () => {} }, space)!
  const reviewerPartial = view.read(2)
  assert.partialDeepStrictEqual(view.diagnostics().find(row => row.executionId === attempt.id),
    { firstAttempt: attempt.id, observation: 2, status: 'failed' })
  assert.notEqual(partial.audit.reason, 'completed')
  assert.equal(partial.audit.coverage[0].status, 'partial')
  assert.ok(partial.audit.events.some(event => event.stage === 'accepted' && event.path === '/record'))
  assert.deepEqual(peerPartial.audit, partial.audit)
  assert.deepEqual(reviewerPartial.audit, partial.audit)
  assert.equal(peerPartial.submission, 'not_submitted')
  assert.equal(reviewerPartial.graded, false)
  assert.deepEqual(run.comparisons, [])
})
