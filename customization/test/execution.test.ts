import { EnvironmentEngine, EnvironmentIntegrityError, EnvironmentPending, runWorkspace, workspaceManifest } from '../src/environments/index.ts'
import { recoverSubmission, verifySubmission } from '../src/sealed-submission.ts'
import { actorUsage, experimentSummary } from '../src/experiment-summary.ts'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import type { Comparison, Run, Skill } from '../contract.ts'
import { example, type Runtime } from '../src/config.ts'
import { digest, environmentDigest, execution, lockEnvironment, matchingAnswer, prepareExecution, priorSubmission } from '../src/execution.ts'
import { DependencyError } from '../src/dependency-runtime.ts'
import { fixedFileDigest, fixedNativeDigest } from '../src/fixed-runtime.ts'
import { Records } from '../src/records.ts'
import { Workflow } from '../src/workflow.ts'

const model = { model: 'fixture', baseUrl: 'https://example.invalid', apiKey: 'private-test-token' }
const runtime: Runtime = {
  actor: model,
  planner: model,
  status: {
    harnesses: [{ id: 'codex', versions: ['fixture'] }],
    mode: 'offline',
    available: true,
    example,
    actor: model.model,
    planner: model.model,
  },
}
const run: Run = {
  id: 'first',
  projectId: 'project',
  title: 'trial',
  goal: 'process an input file',
  createdAt: 1,
  updatedAt: 2,
  actor: model.model,
  planner: model.model,
  harness: 'codex',
  harnessVersion: 'fixture',
  mode: 'offline',
  stage: 'unchanged',
  activities: [],
  conversation: { revision: 1, messages: [] },
}
const row: Comparison = {
  kind: 'development',
  source: 'user',
  check: {
    label: 'trial',
    prompt: 'make a report',
    expected: '',
    match: 'exact',
    purpose: 'test',
    fileTask: { inputs: { 'in.txt': 'alpha' }, outputs: { 'out.txt': 'SECRET' } },
  },
}
const one: Skill = { name: 'one', summary: 'One', markdown: 'First' }
const two: Skill = { name: 'two', summary: 'Two', markdown: 'Second' }

test('only browser trials require a matching browser installation, grading-only edits preserve inputs', {
  skip: process.env.HG_CUSTOMIZATION_PLAYWRIGHT ? false : 'Set HG_CUSTOMIZATION_PLAYWRIGHT for Chromium',
}, () => {
  const project = structuredClone(run)
  const task = structuredClone(row)
  task.check.fileTask!.service = {
    browser: { title: 'Report' },
    routes: [{ method: 'GET', path: '/report', label: 'Download', response: 'hidden' }],
  }
  const issue = () => execution(project, runtime, task, 'candidate', [])
  const ticket = issue()
  assert.match(project.browserEnvironment!, /^[a-f0-9]{64}$/)
  assert.doesNotMatch(JSON.stringify(ticket), /hidden|Download|\.sock/)
  task.check.fileTask!.service.routes[0].expect = 'required'
  assert.equal(issue().version, ticket.version)
  task.check.fileTask!.service.routes[0].label = 'View'
  assert.notEqual(issue().version, ticket.version)
  project.browserEnvironment = digest('different runtime')
  const changed = prepareExecution(project, runtime, task, 'candidate', [])
  assert.equal(changed.ticket.failureOrigin, 'platform')
  assert.match(changed.error!.message, /浏览器/)
  assert.ok(execution(project, runtime, row, 'original', []))
})

test('an unsatisfied Python requirement on the default platform cannot yield a usable execution identity', t => {
  const saved = process.env
  process.env = { ...saved }
  delete process.env.HG_CUSTOMIZATION_SKILL_PACKAGES
  t.after(() => { process.env = saved })
  for (const spec of [{ packages: ['sample-data==1'] }, { python: '>=999' }]) {
    const skills = [{ ...one, runtime: spec }]
    const { ticket, error } = prepareExecution(run, runtime, row, 'candidate', skills)
    assert.ok(error instanceof DependencyError)
    assert.equal(ticket.status, 'failed')
    assert.equal(ticket.failureOrigin, 'candidate')
    assert.equal(ticket.dependencies, undefined)
    assert.equal(ticket.receipt, undefined)
    assert.doesNotMatch(JSON.stringify(ticket), /private-test-token|SECRET/)
    assert.throws(() => execution(run, runtime, row, 'candidate', skills), DependencyError)
  }
})

test('execution version describes the input the actor saw and never includes grading material or a credential', () => {
  const issue = (task = row, actor = runtime.actor, plugins = [one, two]) =>
    execution(run, { ...runtime, actor }, task, 'candidate', plugins)
  const ticket = issue()
  const changed = structuredClone(row)
  changed.check.fileTask!.outputs!['out.txt'] = 'CORRECTION'
  changed.check.label = 'task 2'
  assert.equal(issue(changed).version, ticket.version)
  assert.equal(issue(row, { ...model, apiKey: 'rotated' }).version, ticket.version)
  assert.doesNotMatch(JSON.stringify(ticket), /private-test-token|SECRET/)
  assert.notEqual(issue(row, { ...model, thinkingLevel: 'high' }).version, ticket.version)
  assert.notEqual(issue(row, { ...model, baseUrl: 'https://other.invalid' }).version, ticket.version)
  assert.notEqual(issue(row, model, [two, one]).version, ticket.version)
  assert.equal(issue(row, model, [{ ...one, summary: 'alternative name' }, two]).version, ticket.version)
  changed.check.fileTask!.inputs['in.txt'] = 'alpha\n'
  assert.notEqual(issue(changed).version, ticket.version)
  changed.check.fileTask!.inputs['in.txt'] = 'alpha'
  changed.check.fileTask!.outputs = { 'report.txt': 'SECRET' }
  assert.notEqual(issue(changed).version, ticket.version)
})

function sealed(ticket: ReturnType<typeof execution>) {
  return {
    operationId: ticket.id, attemptId: ticket.id, sessionId: ticket.id, version: ticket.version,
    requestDigest: 'fixture', evidenceDigest: 'fixture', complete: true, cleanupPending: false,
  }
}

test('only unambiguous public answers can be reused across revisions in one project', () => {
  const ticket = execution(run, runtime, row, 'original', [])
  const answer = { output: 'ok', skillRead: null, durationMs: 15 }
  const saved = { ...ticket, receipt: sealed(ticket), status: 'completed' as const, answerDigest: digest(answer) }
  const measured = { ...row, original: answer, executionIds: { original: ticket.id } }
  const previous = { ...run, comparisons: [measured], executionHistory: [saved] }
  const next = {
    ...run,
    id: 'second',
    parentId: run.id,
    goal: 'updated',
    conversation: { revision: 2, messages: [] },
  }
  assert.ok(matchingAnswer(saved, ticket, answer))
  assert.equal(matchingAnswer({ ...saved, environment: 'other' }, ticket, answer), false)
  assert.equal(matchingAnswer(saved, ticket, { ...answer, output: 'edited' }), false)
  assert.equal(priorSubmission(next, previous, row, ticket)?.id, ticket.id)
  assert.equal(priorSubmission({ ...next, projectId: 'elsewhere' }, previous, row, ticket), undefined)
  assert.equal(priorSubmission(next, previous, row, { ...ticket, scope: 'installation' }), undefined)
  assert.equal(priorSubmission(next, previous, row, { ...ticket, side: 'candidate' }), undefined)
  assert.equal(priorSubmission(next, previous, row, { ...ticket, scope: 'validation' }), undefined)
  for (const changed of [
    { source: 'agent' as const }, { caseId: 'other' }, { materialGroupId: 'other' },
  ]) assert.equal(priorSubmission(next, previous, { ...row, ...changed }, ticket), undefined)
  assert.equal(priorSubmission(next, { ...previous, executionHistory: [{ ...saved, receipt: undefined }] }, row, ticket), undefined)
  const revoked = { id: 'development-inputs', label: 'Inputs', purpose: 'development' as const,
    mandatory: true, caseCount: 1, allowOutboundSearch: false,
    allowDistribution: false, revokedAt: 1 }
  assert.equal(priorSubmission(next, { ...previous, materialGroups: [revoked] }, row, ticket), undefined)
  assert.equal(priorSubmission({ ...next, materialGroups: [revoked] }, previous, row, ticket), undefined)
  previous.executionHistory.push({ ...saved, id: 'repeated' })
  previous.comparisons.push({ ...measured, executionIds: { original: 'repeated' } })
  assert.equal(priorSubmission(next, previous, row, ticket), undefined)
})

// These files are byte fixtures. The tests never launch them.
function installed(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'hg-execution-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const bin = join(root, 'bin/codex')
  const host = join(root, 'bin/codex-code-mode-host')
  const rg = join(root, 'codex-path/rg')
  const path = join(root, 'codex-resources/bwrap')
  for (const directory of ['bin', 'codex-path', 'codex-resources']) mkdirSync(join(root, directory))
  for (const file of [bin, host, rg, path]) writeFileSync(file, 'initial', { mode: 0o755 })
  const version = run.harnessVersion
  const config: Runtime = {
    ...runtime,
    binaries: { codex: new Map([[version, bin]]), opencode: new Map(), pi: new Map(), 'deepseek-harness': new Map() },
    launchers: {
      codex: new Map([[version, { bin, path, sha256: fixedFileDigest(path) }]]),
      opencode: new Map(), pi: new Map(), 'deepseek-harness': new Map(),
    },
  }
  return { root, config, bin, host, rg, path }
}

test('the same DeepSeek Harness, endpoint and model cannot reuse receipts across protocols', () => {
  const base = { ...run, harness: 'deepseek-harness' as const }
  const responses = { ...base, actorWireApi: 'openai-responses' as const }
  const chat = { ...base, actorWireApi: 'openai-completions' as const }
  assert.equal(environmentDigest(base, runtime), environmentDigest(chat, runtime))
  assert.notEqual(environmentDigest(responses, runtime), environmentDigest(chat, runtime))
  assert.throws(() => lockEnvironment(responses, { ...runtime, actor: { ...model, wireApi: 'openai-completions' } }),
    /答题协议/)
  const old = execution(chat, runtime, row, 'original', [])
  const current = execution(responses, runtime, row, 'original', [])
  assert.notEqual(old.version, current.version)
})

test('environment binds native helpers and the pinned launcher, without persisting metadata churn', (t) => {
  const { root, config, bin, host, rg, path } = installed(t)
  const ticket = execution(run, config, row, 'original', [])
  assert.ok(!JSON.stringify(ticket).includes(root))
  for (const file of [bin, host, path]) {
    utimesSync(file, 10, 10)
    writeFileSync(file + '.new', 'initial', { mode: 0o755 })
    renameSync(file + '.new', file)
  }
  assert.equal(environmentDigest(run, config), ticket.environment)
  writeFileSync(host, 'changed')
  assert.notEqual(environmentDigest(run, config), ticket.environment)
  writeFileSync(host, 'initial')
  writeFileSync(path, 'changed')
  assert.throws(() => environmentDigest(run, config), /Bubblewrap/)
  writeFileSync(path, 'initial')
  rmSync(rg)
  assert.throws(() => environmentDigest(run, config))
})

test('identical releases at distinct roots cannot resume or transfer an existing scored submission', (t) => {
  const before = installed(t)
  const moved = installed(t)
  assert.equal(fixedNativeDigest('codex', before.bin), fixedNativeDigest('codex', moved.bin))
  const previous = structuredClone(run)
  lockEnvironment(previous, before.config)
  const original = { output: 'unchanged', skillRead: null, durationMs: 1 }
  const originalVerdict = { status: 'pass' as const, reason: 'checked' }
  const ticket = execution(previous, before.config, row, 'original', [])
  const saved = { ...ticket, receipt: sealed(ticket), status: 'completed' as const, answerDigest: digest(original) }
  previous.executionHistory = [saved]
  previous.comparisons = [{ ...row, original, originalVerdict, executionIds: { original: ticket.id } }]
  const snapshot = structuredClone(previous)
  assert.throws(() => lockEnvironment(previous, moved.config), /环境/)
  assert.throws(() => execution(previous, moved.config, row, 'original', []), /环境/)
  assert.deepEqual(previous, snapshot)
  const next = { ...run, parentId: previous.id, id: 'second', conversation: { revision: 2, messages: [] } }
  const current = execution(next, moved.config, row, 'original', [])
  assert.notEqual(ticket.environment, current.environment)
  assert.equal(priorSubmission(next, previous, row, current), undefined)
  assert.equal(priorSubmission(next, previous, row, ticket)?.id, ticket.id)
  assert.equal(priorSubmission(next, { ...previous, executionEnvironment: current.environment }, row, ticket), undefined)
  delete previous.executionEnvironment
  saved.environment = 'legacy-stat-only'
  assert.throws(() => lockEnvironment(previous, before.config), /环境/)
  assert.equal(previous.executionEnvironment, undefined)
  assert.equal(priorSubmission(next, previous, row, ticket), undefined)
})

test('workflow refuses a moved installation before resuming, preserving the graded run and receipts', async (t) => {
  const before = installed(t)
  const moved = installed(t)
  const paused: Run = {
    ...run, resumable: true, stage: 'paused', actorThinkingLevel: 'default', plannerThinkingLevel: 'default',
  }
  lockEnvironment(paused, before.config)
  const original = { output: 'saved', skillRead: null, durationMs: 1 }
  const receipt = execution(paused, before.config, row, 'original', [])
  paused.executionHistory = [{ ...receipt, status: 'completed', answerDigest: digest(original) }]
  paused.comparisons = [{
    ...row, original, originalVerdict: { status: 'pass', reason: 'checked' }, executionIds: { original: receipt.id },
  }]
  const records = new Records(':memory:')
  const unexpected = (): never => assert.fail('resume must not dispatch a model call')
  const workflow = new Workflow(moved.config, records, {
    actors: {}, session: unexpected, designChecks: unexpected, designTool: unexpected, createTask: unexpected,
    reviewTask: unexpected, grade: unexpected,
  })
  try {
    records.put(paused)
    const saved = records.get(paused.id)
    assert.throws(() => workflow.resume(paused.id), /答题环境/)
    assert.deepEqual(records.get(paused.id), saved)
  } finally {
    await workflow.close()
    records.close()
  }
})

test('a crash after workspace sealing restores the original answer only in its project', async t => {
  const records = new Records(':memory:')
  t.after(() => records.close())
  const root = records.environmentRoot
  const ticket = execution(run, runtime, row, 'original', [])
  const attempt = { root, projectId: 'project', operationId: ticket.id, attemptId: ticket.id, version: ticket.version }
  let calls = 0
  const { receipt } = await runWorkspace({ ...attempt, prompt: 'make a report' }, () => {
    calls++
    return { output: 'done', skillRead: null, artifacts: { 'out.txt': 'report' } }
  })
  const interrupted = { ...ticket, status: 'interrupted' as const }
  const recovered = recoverSubmission(root, 'project', interrupted)!
  assert.deepEqual(recovered.receipt, receipt)
  assert.equal(recovered.answer.artifacts?.['out.txt'], 'report')
  assert.equal(calls, 1)
  assert.equal(recoverSubmission(root, 'other', interrupted), undefined)
  const sealed = { ...ticket, receipt }
  verifySubmission(root, 'project', sealed, recovered.answer)
  assert.throws(() => verifySubmission(root, 'other', sealed, recovered.answer), EnvironmentIntegrityError)
  assert.throws(() => verifySubmission(root, 'project', sealed,
    { ...recovered.answer, artifacts: { 'out.txt': 'different' } }), EnvironmentIntegrityError)
  assert.throws(() => verifySubmission(root, 'project', ticket, recovered.answer), EnvironmentIntegrityError)
})

for (const reason of ['failed', 'cancelled', 'budget'] as const)
test(`an issued attempt waits until an authoritative stop (${reason}) and closes without scoring`, t => {
  const records = new Records(':memory:')
  t.after(() => records.close())
  const root = records.environmentRoot
  const engine = new EnvironmentEngine(root, 'project')
  t.after(() => engine.dispose())
  const ticket = execution(run, runtime, row, 'original', [])
  engine.start(ticket.id, { attemptId: ticket.id, version: ticket.version, manifest: workspaceManifest, initial: {} })
  engine.claim(ticket.id, { dispatch: true })
  assert.throws(() => recoverSubmission(root, 'project', ticket), EnvironmentPending)
  const status = engine.lookup(ticket.id)!
  assert.throws(() => engine.confirmStopped(ticket.id, status.generation + 1, 'failed'))
  assert.throws(() => recoverSubmission(root, 'project', ticket), EnvironmentPending)
  engine.confirmStopped(ticket.id, status.generation, reason)
  assert.equal(recoverSubmission(root, 'project', ticket), undefined)
  assert.equal(engine.lookup(ticket.id)?.phase, 'closed')
  assert.equal(recoverSubmission(root, 'project', ticket), undefined)
})

test('dispatch binds components and dependencies before the actor starts', t => {
  const records = new Records(':memory:')
  t.after(() => records.close())
  const attempt = execution(run, runtime, row, 'candidate', [one])
  const active = { ...run, stage: 'planning' as const, executionHistory: [attempt] }
  records.put(active)
  for (const change of [{ input: 'other' }, { components: 'other' },
                        { environment: 'other' }, { dependencies: { ...attempt.dependencies!, sha256: 'other' } }]) {
    assert.throws(() => records.put({ ...active, executionHistory: [{ ...attempt, status: 'completed', ...change }] }),
      /与已派发任务不一致/)
    assert.equal(records.get(run.id)?.executionHistory?.[0].status, 'running')
  }
})

test('a measured gain needs two fresh deployments and undisputed first answers', () => {
  const item: Comparison = {
    ...row, check: { ...row.check, fileTask: undefined, expected: 'ok' },
    original: { output: 'wrong', skillRead: null, durationMs: 1 },
    candidate: { output: 'ok', skillRead: false, durationMs: 1 },
    originalVerdict: { status: 'fail', reason: 'wrong' },
    // Reusing a grade for matching output does not reuse the answer.
    candidateVerdict: { status: 'pass', reason: 'ok', reusedFrom: { executionId: 'old', side: 'candidate' } },
  }
  const before = execution(run, runtime, item, 'original', [])
  const after = execution(run, runtime, item, 'candidate', [one])
  before.status = after.status = 'completed'
  item.executionIds = { original: before.id, candidate: after.id }
  const sample = { ...run, comparisons: [item], executionHistory: [before, after] }
  assert.equal(experimentSummary(sample).comparablePairs.gains, 1)
  assert.equal(experimentSummary({ ...sample, executionHistory: [after] }).comparablePairs.comparable, 0)
  for (const change of [
    { status: 'reused' as const }, { reusedFrom: { runId: run.id, id: 'prior' } }, { status: 'interrupted' as const },
    { components: before.components }, { version: before.version }, { input: 'changed' },
    { environment: 'changed' }, { taskEnvironment: 'changed' },
  ]) {
    const summary = experimentSummary({ ...sample, executionHistory: [before, { ...after, ...change }] })
    assert.equal(summary.comparablePairs.inconclusive, 1)
    assert.equal(summary.original.failed, 1)
  }
  item.repetitions = [{ ...item, executionIds: { candidate: 'repeat' }, original: undefined, originalVerdict: undefined }]
  const contested = experimentSummary({ ...sample, acceptance: {
    id: 'review', candidate: 1, status: 'completed', startedAt: 1, updatedAt: 2,
    conditions: [], cases: [], proofs: [], notes: [],
    field: { disputes: [{ link: { comparison: 1, side: 'candidate', observation: 'A1' },
      cite: 'A1', execution: after.id, reason: 'review' }] },
  } })
  assert.equal(contested.comparablePairs.inconclusive, 1)
  assert.equal(contested.original.failed, 1)
  assert.equal(contested.candidate.first.uncertain, 1)
  assert.equal(contested.candidate.repeats.passed, 1)
  const visible = experimentSummary({ ...sample, comparisons: [
    { ...item, candidateVerdict: { ...item.candidateVerdict!, disputed: true } },
  ] })
  assert.deepEqual(visible, contested)
})

test('coverage includes unanswered slots, identifies failures and separates paid attempts from answer reuse', () => {
  const attempts = Array.from({ length: 10 }, () => execution(run, runtime, row, 'candidate', [one]))
  const rows = attempts.map((attempt, index): Comparison => {
    attempt.status = index < 8 ? 'completed' : 'failed'
    if (index === 8) attempt.failureOrigin = 'candidate'
    if (index === 9) attempt.failureOrigin = 'platform'
    return { ...row, executionIds: { candidate: attempt.id }, candidateOnly: true,
      ...(index < 8 && { candidate: { output: 'ok', skillRead: true, durationMs: 1 },
        candidateVerdict: { status: 'pass', reason: 'ok' } }) }
  })
  const report = experimentSummary({ ...run, stage: 'ready', skills: [one], comparisons: rows, executionHistory: attempts })
  assert.equal(report.original.planned, 0)
  assert.deepEqual(report.candidate, {
    planned: 10,
    completed: 8,
    running: 0,
    pending: 0,
    assessed: 8,
    passed: 8,
    failed: 0,
    unavailable: 1,
    unknown: 1,
    error: 2,
    failedAttempts: 2,
    reused: 0,
    reusedPassed: 0,
    reusedFailed: 0,
    observations: { total: 0, completed: 0, failed: 0 },
    distinctInputs: 1,
    first: { passed: 8, failed: 0, uncertain: 0, ungraded: 0, unmeasured: 0, error: 2 },
    repeats: { passed: 0, failed: 0, uncertain: 0, ungraded: 0, unmeasured: 0, error: 0 },
    daily: { total: 0, passed: 0, failed: 0, uncertain: 0, unmeasured: 0 },
    executionFacts: {
      withCommands: 0,
      commandFailures: 0,
      commandSuccesses: 0,
      commandUnknown: 0,
      withComponents: 0,
      componentFailures: 0,
      componentSuccesses: 0,
      componentUnknown: 0,
      withArtifacts: 0,
      recoveredArtifactCount: 0,
      extraArtifactCount: 0,
      commandSucceededButVerdictFailed: 0,
      commandFailedButVerdictPassed: 0,
      verdictPassed: 8,
      verdictFailed: 0,
    },
  })
  const measured = { ...attempts[0], trace: { source: 'codex' as const, capture: 'partial' as const,
    reads: [], calls: [], gaps: [], usage: { input: 20, output: 1, requests: 3, reportedRequests: 2 } } }
  assert.equal(actorUsage(attempts), undefined)
  const unmetered = { ...measured, trace: { ...measured.trace, usage: undefined, requests: 2 } }
  assert.deepEqual(actorUsage([unmetered, unmetered]), {
    requests: 2, reportedRequests: 0, attempts: 1, reportedAttempts: 0,
  })
  assert.deepEqual(actorUsage([measured, { ...measured, status: 'reused' },
    { ...attempts[9], operationId: 'failed', trace: { ...measured.trace, usage: undefined, requests: 2 } }, attempts[8]]), {
    input: 20, output: 1, requests: 5, reportedRequests: 2, attempts: 2, reportedAttempts: 1,
  })
})
