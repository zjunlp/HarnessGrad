import { interpretationTools } from '../src/task-interpretation.ts'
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
import { inspectTrialExecution } from '../src/diagnosis.ts'
import { readInteractionEvidence } from '../src/environments/interaction-evidence.ts'
import { runWorkspace } from '../src/environments/workspace.ts'
import { digest, execution } from '../src/execution.ts'
import { publicFiles } from '../src/file-task.ts'
import { developmentContext } from '../src/field/public-context.ts'
import { authorEvidence } from '../src/planner-evidence.ts'
import { modelJSON } from '../src/planner-data.ts'
import { publicReviewData } from '../src/public-evidence.ts'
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
    validation: { prompt, fileTask: { inputs, outputs: {}, service: {
      ...service, routes: [{ ...routes[0], response: 'Private case fact' }, routes[1]],
    } } },
  }
  records.put(run)
  let executed = 0
  const observe = publicObserver(run, records, 'fixture-credential', browser, async (row, skills) => {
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
  const result = (await observe({ observeOnly: true, prompt, service, inputs }, 0, []))!
  const ticket = run.executionHistory![0]
  const direct = inspectTrialExecution(run, [], [], records.environmentRoot, records)
  const operations = await direct.execute({ execution: ticket.id, view: 'operations' }) as typeof result
  const full = await direct.execute({ execution: ticket.id }) as typeof result
  const peer = JSON.parse(publicReviewData(run, 0, ticket.id, [], undefined, undefined, records))
  const space = { candidate: 0 } as AcceptanceSpace
  const context = developmentContext({ run, baseline: [], records, environmentRoot: records.environmentRoot,
    request: { model: runtime.planner, signal: t.signal }, log() {}, session: async () => {} }, space)!
  const reviewer = context.read(1)

  const journal = readInteractionEvidence(records.environmentRoot, run.id, ticket.receipt!)
  assert.equal(journal.coverage[0].status, 'complete')
  const rejectedAttempt = journal.events.find(event => event.stage === 'attempted' && event.path === '/write')
  assert.ok(rejectedAttempt?.request)
  assert.ok(journal.events.some(event => event.stage === 'rejected' && event.request === rejectedAttempt!.request))
  assert.ok(journal.events.some(event => event.stage === 'accepted' && event.path === '/record'))
  for (const projection of [result, operations, full, peer, reviewer]) {
    assert.deepEqual(projection.audit, journal)
    assert.doesNotMatch(JSON.stringify(projection), /Private case fact|fixture-credential/)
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
  assert.equal(owner.check()({ ...entry, body: modelJSON({ ...operations, hidden: 'Private case fact' }) }), false)
  const [revise, recheck] = interpretationTools(run, model.apiKey, records)
  await revise.execute({ reason: 'Use the stated operation.', crossCase: [
    { source: 'goal', quote: prompt, check: { kind: 'operation', expect: 'required' } },
  ] })
  const recheckArgs = { execution: ticket.id, reason: 'Check the existing record.',
    ruleApplications: [{ id: 'X1', status: 'applicable', targets: [{ method: 'GET', path: '/record' }] }] }
  assert.partialDeepStrictEqual(await recheck.execute(recheckArgs), { finding: { status: 'pass' } })
  for (const projection of [context.read(1), await direct.execute({ execution: ticket.id, view: 'operations' }),
    JSON.parse(publicReviewData(run, 0, ticket.id, [], undefined, undefined, records))]) {
    assert.deepEqual(projection.serviceRechecks, [{ ...run.serviceRechecks![0], current: true }])
  }
  assert.deepEqual(trialOutcomes(run), [])
  const seal = ticket.receipt!
  ticket.receipt = { ...seal, complete: false }
  await assert.rejects(recheck.execute(recheckArgs), /公开服务执行/)
  ticket.receipt = seal
  const submission = run.publicObservations![0]
  // Plan Section 4.1: later selecting an already-accessible material as validation does not retroactively revoke access.
  run.additionalValidations = [{ prompt, fileTask: submission.check.fileTask }]
  const freshOperations = await direct.execute({ execution: ticket.id, view: 'operations' })
  assert.equal(owner.check()({ ...entry, body: modelJSON(freshOperations) }), true)
  assert.ok(context.read(1))
  assert.equal(executed, 1)

  delete run.additionalValidations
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
  const peerPartial = JSON.parse(publicReviewData(run, 0, attempt.id, [], undefined, undefined, records))
  const reviewerPartial = developmentContext({ run, baseline: [], records, environmentRoot: records.environmentRoot,
    request: { model, signal: t.signal }, log() {}, session: async () => {} }, space)!.read(2)
  assert.notEqual(partial.audit.reason, 'completed')
  assert.equal(partial.audit.coverage[0].status, 'partial')
  assert.ok(partial.audit.events.some(event => event.stage === 'accepted' && event.path === '/record'))
  assert.deepEqual(peerPartial.audit, partial.audit)
  assert.deepEqual(reviewerPartial.audit, partial.audit)
  assert.equal(peerPartial.submission, 'not_submitted')
  assert.equal(reviewerPartial.graded, false)
  assert.deepEqual(run.comparisons, [])
})
