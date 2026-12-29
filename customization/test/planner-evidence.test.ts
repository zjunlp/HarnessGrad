import { bindTrial, publicRef } from './public-trial-fixture.ts'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import type { AgentStep, Comparison, Run } from '../contract.ts'
import { probeScriptTool } from '../src/dependency-probe.ts'
import { publicEvidenceTool } from '../src/cooperation-review.ts'
import { publicExample } from '../src/designer.ts'
import { inspectTrialExecution } from '../src/diagnosis.ts'
import type { Runtime } from '../src/config.ts'
import { runWorkspace } from '../src/environments/workspace.ts'
import { digest, execution as startExecution, taskInput } from '../src/execution.ts'
import { publicFiles } from '../src/file-task.ts'
import { methods, version } from '../src/evaluation/bindings.ts'
import { plannerCompaction } from '../src/planner-compaction.ts'
import { resumeProjection } from '../src/planner-checkpoint.ts'
import { modelJSON } from '../src/planner-data.ts'
import { withPlannerResults } from '../src/planner-tools.ts'
import { probeRejection, scopeFeedback } from '../src/probe-feedback.ts'
import { linkPublicEvidence, publicProbeFiles, publicReviewData } from '../src/public-evidence.ts'
import { Records } from '../src/records.ts'
import { publicTrialAnswer } from '../src/task-environment-context.ts'
import { publicObservationResult } from '../src/public-execution-evidence.ts'
import { recordStep } from '../src/step-observation.ts'
import { trialJobs } from '../src/trial-jobs.ts'
import { diagnoseTrial } from '../src/trial-diagnostics.ts'
import { trialOutcomes } from '../src/trial-outcomes.ts'
import { dispatchTool, type SessionInput } from '../src/session-tools.ts'
import { plannerOperations } from '../src/tool-operations.ts'

const model = { model: 'offline', apiKey: 'fixture-credential', baseUrl: 'https://fixture.invalid' }
const tail = '诊断结尾🧭'
const large = '公开内容'.repeat(1200) + tail
const hidden = '私有"验收"场景'

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'hg-session-history-'))
  const path = join(dir, 'run.sqlite')
  let records = new Records(path)
  t.after(() => {
    records.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const row: Comparison = {
    kind: 'development', publicCase: publicRef(), source: 'user',
    check: { label: 'demo', prompt: 'input', match: 'exact', expected: 'output', purpose: 'sample',
      fileTask: { inputs: {}, outputs: {}, deliverables: ['x.png'], encodings: { 'x.png': 'base64' } } },
    original: { output: 'output', durationMs: 5, skillRead: null,
      artifacts: { 'x.png': 'ZmFrZQ==' }, artifactEncodings: { 'x.png': 'base64' } },
  }
  const receipt = {
    id: randomUUID(), task: 'demo', scope: 'development', status: 'completed', side: 'original',
    at: 1, revision: 1, input: taskInput(row.check), version: 'fixture', environment: 'demo', components: 'none',
    answerDigest: digest(row.original),
  } as const
  row.executionIds = { original: receipt.id }
  const run: Run = {
    id: randomUUID(), projectId: randomUUID(), mode: 'offline', title: 'demo', goal: 'demo',
    stage: 'planning', createdAt: 1, updatedAt: 1, activities: [], resumable: true,
    planner: model.model, actor: 'offline', harnessVersion: '1', conversation: { revision: 1, messages: [] },
    executionHistory: [receipt, { ...receipt, id: randomUUID(), scope: 'validation' }],
    comparisons: [row],
  }
  bindTrial(run, row, receipt)
  records.put(run)
  const values: Record<string, unknown> = {
    diagnose_trial: {
      execution: receipt.id, diagnosticOnly: true, ok: false, truncated: true, stdout: large,
      artifacts: { 'x.png': 'ZmFrZQ==' }, artifactEncodings: { 'x.png': 'base64' },
    },
    prepare_trial: { candidate: 0, status: 'done' },
    propose_candidate: null, finish: null,
  }
  let calls = 0
  function start(owner = run, overrides: Partial<SessionInput> = {}, durable = false) {
    const input: SessionInput = {
      signal: new AbortController().signal, model, instructions: 'offline', context: {}, finish: 'finish',
      isDone: () => false,
      tools: Object.keys(values).map(name => ({
        name, description: name, parameters: { type: 'object' },
        ...(name === 'diagnose_trial' && { repeatable: diagnoseTrial(owner, [], [], t.signal).repeatable }),
        async execute() { calls++; return values[name] },
      })),
      ...overrides,
    }
    if (durable) input.operations = plannerOperations(owner, 'author', input, records)
    return withPlannerResults({ ...input, ...resumeProjection(owner, 'author', input, records) })
  }
  return {
    run, values, path, start, calls: () => calls, persist: (value: Run) => records.put(value),
    restart() {
      records.close()
      records = new Records(path)
      return records.get(run.id)!
    },
  }
}

async function call(session: SessionInput, name: string, args: Record<string, unknown> = {}) {
  return JSON.parse((await dispatchTool(session, { kind: 'tool', name, args })).output)
}

test('transport recovery rechecks the original result after restart and protects a revoked receipt', async t => {
  const f = fixture(t)
  const check = f.run.comparisons![0].check
  f.values.prepare_trial = { example: 1, check }
  const send = (input: SessionInput, id = 'same', args = {}) =>
    dispatchTool(input, { kind: 'tool', id, args, name: 'prepare_trial' })
  const first = f.start(f.run, {}, true)
  const original = await send(first)
  assert.deepEqual(JSON.parse(original.output), f.values.prepare_trial)
  assert.equal((await send(first)).output, original.output)
  const restored = f.restart()
  const session = f.start(restored, {}, true)
  assert.equal((await send(session)).output, original.output)
  restored.comparisons![0].kind = 'validation'
  const withheld = await send(session)
  assert.equal(JSON.parse(withheld.output).withheld, true)
  assert.doesNotMatch(withheld.output, /"check"/)
  assert.equal((await send(session, 'same', { note: 'edited' })).blocked, true)
  assert.equal(f.calls(), 1)
  f.values.prepare_trial = { status: 'new request' }
  assert.deepEqual(JSON.parse((await send(session, 'replacement', { note: 'edited' })).output), f.values.prepare_trial)
  assert.equal(f.calls(), 2)
})

test('job recovery, the author and the public peer see the same measured scope after restart', async t => {
  const f = fixture(t)
  const { run } = f
  const row = run.comparisons![0]
  const ticket = { ...run.executionHistory![0], id: randomUUID() }
  delete row.check.fileTask
  row.check.prompt = 'Keep order 01'
  row.check.expected = '01'
  row.original = { output: '01', durationMs: 2, skillRead: null }
  row.originalVerdict = { status: 'pass', reason: 'exact match' }
  row.review = { status: 'accept', reason: 'private review reason',
    scopeLimits: [{ kind: 'measurement', goalLines: [1], requirement: 99 }] }
  ticket.input = taskInput(row.check)
  ticket.answerDigest = digest(row.original)
  bindTrial(run, row, ticket)
  const execution = ticket.id
  row.executionIds = { original: execution }
  run.executionHistory!.push(ticket)
  const expected = scopeFeedback(row).scopeLimits
  assert.ok(expected?.length)
  const outcomes = trialOutcomes(run)
  assert.deepEqual(outcomes[0].scopeLimits, expected)
  const job = { id: randomUUID(), stepId: randomUUID(), startedAt: 1, status: 'completed' as const,
    tool: 'prepare_trial', executions: [execution] }
  run.trialJobs = [job]
  f.persist(run)
  const owner = f.restart()
  const jobs = trialJobs(owner, t.signal, () => {})
  f.values.wait_trial_job = await jobs.tools.find(item => item.name === 'wait_trial_job')!.execute({ id: job.id })
  f.values.prepare_trial = { outcomes, ...scopeFeedback(row), check: row.check, original: row.original }
  const inspect = inspectTrialExecution(owner, owner.comparisons!, [])
  f.values.inspect_trial_execution = await inspect.execute({ execution, view: 'answer' })
  const session = f.start(owner)
  const answer = await call(session, 'inspect_trial_execution')
  assert.equal(answer.submission, 'verified')
  assert.deepEqual(answer.scopeLimits, expected)
  assert.deepEqual((await call(session, 'prepare_trial')).scopeLimits, expected)
  const restored = await call(session, 'wait_trial_job')
  assert.ok(restored.recovered)
  assert.deepEqual(restored.job.outcomes[0].scopeLimits, expected)
  const peer = JSON.parse(publicReviewData(owner, 0))
  assert.deepEqual(peer.measurements[0].scopeLimits, expected)
  assert.deepEqual(JSON.parse(publicReviewData(owner, 0, execution)).measurement.scopeLimits, expected)
  assert.doesNotMatch(JSON.stringify(peer), /private review reason|requirement/)
  // Credentials and sealed/revoked rows remain blocked structurally.
  f.values.diagnose_trial = { execution, stdout: 'Authorization: Bearer secret-token' }
  assert.ok((await call(session, 'diagnose_trial')).withheld)
  owner.comparisons![0].kind = 'validation'
  assert.ok((await call(session, 'inspect_trial_execution')).withheld)
})

test('a rejected background probe retains the public correction after restart without storing reviewer prose', async t => {
  const f = fixture(t)
  const jobs = trialJobs(f.run, t.signal, () => {})
  const step: AgentStep = { id: randomUUID(), tool: 'add_probe', startedAt: 1, summary: 'probe' }
  const review = probeRejection([{ dimension: 'format', basis: 'private-basis', excerpt: '', conflict: '',
    locations: { basis: { source: 'goal', first: 1, last: 1 },
      excerpt: { source: 'outputs/private-name.txt', first: 3, last: 4 } } }], true)
  await jobs.start(step, { background: true }, async () => {
    step.outcome = 'error'
    step.result = 'review failed'
    return { error: step.result, probeReview: { ...review, resume: 'private-comment' } }
  })
  const id = f.run.trialJobs![0].id
  await jobs.tools.find(tool => tool.name === 'wait_trial_job')!.execute({ id })
  f.persist(f.run)
  const owner = f.restart()
  assert.doesNotMatch(JSON.stringify(owner.trialJobs), /private-/)
  const restored = trialJobs(owner, t.signal, () => {})
  f.values.wait_trial_job = await restored.tools.find(item => item.name === 'wait_trial_job')!.execute({ id })
  const reply = await call(f.start(owner), 'wait_trial_job')
  assert.equal(reply.job.status, 'failed')
  assert.equal(reply.recovered, true)
  assert.deepEqual(reply.result.probeReview, review)
  assert.deepEqual(reply.receipts, [])
})

test('reopening SQLite preserves the original public handle and call order, without repeating a trial', async t => {
  const f = fixture(t)
  const code = 'token = line.strip()'
  Object.assign(f.values.diagnose_trial as object, { code })
  const first = f.start()
  const ref = await call(first, 'diagnose_trial', { raw: 'never-save-argument' })
  assert.ok(ref.resultRef && ref.diagnosticOnly && ref.truncated && !ref.ok)
  assert.equal(ref.bytes, Buffer.byteLength(modelJSON(f.values.diagnose_trial)))
  await call(first, 'prepare_trial')
  const owner = f.restart()
  assert.equal(owner.stage, 'paused')
  assert.doesNotMatch(JSON.stringify(owner), /诊断结尾|never-save-argument|resultRef/)
  owner.selectedAttempt = 1
  const second = f.start(owner)
  assert.match(JSON.stringify(second.context), /read_session_history/)
  assert.doesNotMatch(JSON.stringify(second.context), /诊断结尾|公开内容/)
  const index = await call(second, 'read_session_history', { tool: 'diagnose_trial', find: tail })
  assert.deepEqual(index.items, [{ sequence: 1, tool: 'diagnose_trial', resultRef: ref.resultRef }])
  assert.deepEqual((await call(second, 'read_session_history', { sequence: 1 })).result, ref)
  assert.deepEqual((await call(second, 'read_session_history', { sequence: 2 })).result, f.values.prepare_trial)
  assert.deepEqual((await call(second, 'read_session_history', { find: 'never-save-argument' })).items, [])
  assert.ok((await call(second, 'read_session_history', { find: tail, sequence: 1 })).error)
  const page = await call(second, 'read_tool_result', { resultRef: ref.resultRef, find: tail })
  assert.ok(page.content.startsWith(tail))
  assert.ok(page.content.includes(code))
  assert.equal(page.sha256, ref.sha256)
  assert.doesNotMatch(page.content, /ZmFrZQ/)
  assert.match(page.content, /"contentOmitted":true/)
  assert.equal(f.calls(), 2)
  for (let i = 0; i < 32; i++) await call(second, 'prepare_trial')
  const listing = await call(second, 'read_session_history', { tool: 'prepare_trial' })
  assert.equal(listing.items.length, 32)
  assert.equal(listing.nextAfter, 33)
  const third = f.start(f.restart())
  assert.deepEqual((await call(third, 'read_session_history', { after: listing.nextAfter })).items,
    [{ sequence: 34, tool: 'prepare_trial' }])
})

test('lookup requires the same author scope, current tool and a public execution on every read', async t => {
  const f = fixture(t)
  const first = f.start()
  const { resultRef } = await call(first, 'diagnose_trial')
  const owner = f.restart()
  const read = (session: SessionInput) => call(session, 'read_tool_result', { resultRef, find: tail })
  async function denied(session: SessionInput) {
    assert.ok((await read(session)).error)
    assert.ok((await call(session, 'read_session_history', { sequence: 1 })).error)
    assert.deepEqual((await call(session, 'read_session_history', { find: tail })).items, [])
  }
  const resumed = f.start(owner)
  assert.ok((await read(resumed)).content)
  for (const patch of [
    { id: randomUUID() }, { projectId: randomUUID() }, { parentId: randomUUID() },
    { conversation: { revision: 2, messages: [] } },
    { executionHistory: [] },
  ]) await denied(f.start({ ...owner, ...patch }))
  await denied(f.start(owner, { model: { ...model, baseUrl: 'https://other.invalid' } }))
  await denied(f.start(owner, { model: { ...model, apiKey: '公开内容公开内容' } }))
  const review = withPlannerResults({
    ...resumed, finish: 'submit_assessment',
    tools: ['submit_assessment', 'inspect_records', 'diagnose_trial'].map(name => ({
      name, description: name, parameters: {}, execute: async () => null,
    })),
  })
  await denied(review)
  delete f.values.diagnose_trial
  await denied(f.start(owner))
  const row = owner.comparisons![0]
  row.kind = 'validation'
  await denied(resumed)
  row.kind = 'development'
  row.original!.output = 'changed'
  await denied(resumed)
  row.original!.output = 'output'
  owner.executionHistory![0].scope = 'validation'
  await denied(resumed)
  owner.executionHistory![0].scope = 'development'
  assert.ok((await read(resumed)).content)
  owner.conversation!.nextRunId = randomUUID()
  await denied(resumed)
})

test('no arguments, knowledge, secrets, binary bodies or private receipts in durable results, and damaged bytes fail closed', async t => {
  const f = fixture(t)
  const privateId = f.run.executionHistory![1].id
  Object.assign(f.values, {
    read_knowledge: { body: 'revocable-method-' + large },
    inspect_trial_job: { job: { executions: [privateId] }, result: { answer: large } },
    wait_trial_job: { result: { executions: [{ id: privateId }] } },
    check_candidate: { execution: privateId, text: large },
    analyze_python: { stdout: 'password=sk-synthetic-value-9876 ' + large },
    add_probe: { text: model.apiKey + large },
    compare_variant: { text: '-----BEGIN PRIVATE KEY-----\nMIIE...' },
  })
  const session = f.start()
  const { resultRef } = await call(session, 'diagnose_trial', { raw: 'never-save-argument' })
  for (const name of ['read_knowledge', 'inspect_trial_job', 'wait_trial_job', 'check_candidate', 'analyze_python'])
    await call(session, name)
  const blocked = await call(session, 'add_probe')
  assert.partialDeepStrictEqual(blocked, { withheld: true, saved: false, failedStep: 'add_probe' })
  assert.match(blocked.error, /疑似凭据/)
  assert.doesNotMatch(JSON.stringify(blocked), /fixture-credential|公开内容|resultRef/)
  assert.ok((await call(session, 'compare_variant')).withheld)
  const db = new DatabaseSync(f.path)
  try {
    const stored = db.prepare('SELECT * FROM planner_results').all()
    assert.equal(stored.length, 1)
    assert.equal(stored[0].body, modelJSON(f.values.diagnose_trial))
    assert.doesNotMatch(JSON.stringify(stored), /private|PRIVATE KEY|never-save-argument|ZmFrZQ|password|fixture-credential|revocable/)
    db.prepare('UPDATE planner_results SET body=?').run(JSON.stringify({ answer: large + 'altered' }))
  } finally {
    db.close()
  }
  const next = f.start(f.restart())
  assert.ok((await call(next, 'read_tool_result', { resultRef })).error)
  assert.deepEqual((await call(next, 'read_session_history')).items, [])
})

test('the journal never invents observations from private run snapshots', async t => {
  const f = fixture(t)
  const owner = f.restart()
  assert.deepEqual(owner.executionHistory, f.run.executionHistory)
  const session = f.start(owner)
  assert.deepEqual((await call(session, 'read_session_history')).items, [])
  const { resultRef } = await call(session, 'diagnose_trial')
  const next = f.start(f.restart())
  assert.ok((await call(next, 'read_tool_result', { resultRef, find: tail })).content)
})

test('execution lists preserve the original authorized set across a restart and recheck every member', async t => {
  const f = fixture(t)
  const { run } = f
  const [completed, hidden] = run.executionHistory!
  const failed = { ...completed, id: randomUUID(), task: large, status: 'failed' as const, retryOf: hidden.id }
  run.executionHistory!.push(failed, { ...failed, id: randomUUID(), scope: 'installation' })
  const row = run.comparisons![0]
  row.originalVerdict = { status: 'pass', reason: 'original result' }
  row.materialGroupId = 'public-case'
  run.materialGroups = [{ id: row.materialGroupId, label: 'group', purpose: 'development',
    mandatory: false, allowOutboundSearch: false, allowDistribution: false, caseCount: 1 }]
  f.persist(run)
  const inspect = inspectTrialExecution(run, run.comparisons!, [])
  const list = await inspect.execute({}) as { executions: { id: string }[]; outcomes: { execution: string }[] }
  assert.deepEqual(list.executions.map(item => item.id), [completed.id, failed.id])
  assert.deepEqual(list.outcomes.map(item => item.execution), [completed.id])
  assert.ok(!modelJSON(list).includes(hidden.id))
  const tool = 'inspect_trial_execution'
  f.values[tool] = { ...list, remainingSeconds: 42 }
  const session = f.start()
  const { resultRef } = await call(session, tool)
  assert.ok(resultRef)
  f.values[tool] = await inspect.execute({ execution: failed.id, view: 'files' })
  assert.partialDeepStrictEqual(await call(session, tool), { execution: failed.id, submission: 'not_submitted' })
  for (const invalid of [
    { ...list, executions: [...list.executions, { id: hidden.id }] },
    { ...list, executions: [...list.executions, list.executions[0]] },
    { ...list, executions: [{ ...list.executions[0], status: 'failed' }, list.executions[1]] },
    { ...list, outcomes: [{ ...list.outcomes[0], grade: 'fail' }] },
    { ...list, error: 'not an error receipt', extra: 'unbound text' },
    { ...f.values[tool] as object, execution: hidden.id },
  ]) {
    f.values[tool] = invalid
    const blocked = await call(session, tool)
    assert.equal(blocked.withheld, true)
    assert.ok(!JSON.stringify(blocked).includes(hidden.id))
  }
  run.executionHistory!.push({ ...failed, id: randomUUID(), task: 'later task', retryOf: failed.id })
  f.persist(run)
  const restored = f.start(f.restart())
  const read = () => call(restored, 'read_tool_result', { resultRef, find: tail })
  assert.ok((await read()).content)
  assert.equal((await call(restored, 'read_session_history')).items.length, 2)
  run.materialGroups[0].revokedAt = 10
  f.persist(run)
  assert.ok((await read()).error)
  assert.deepEqual((await call(restored, 'read_session_history')).items, [{ sequence: 2, tool }])
})

test('a public execution lookup with no authorized attempts is an empty list', async t => {
  const f = fixture(t)
  f.run.executionHistory!.shift()
  f.persist(f.run)
  f.values.inspect_trial_execution = await inspectTrialExecution(f.run, f.run.comparisons!, []).execute({})
  assert.deepEqual(await call(f.start(), 'inspect_trial_execution'), { executions: [], outcomes: [] })
})

test('compaction keeps only validated job IDs and statuses for the correct tools and role', () => {
  const job = { id: randomUUID(), status: 'running' }
  const research = { id: randomUUID(), status: 'done' }
  const privateJob = { id: 'ace-' + randomUUID(), status: 'error' }
  function summary(finish: string) {
    const tools = [
      'prepare_trial', 'inspect_trial_job', 'wait_trial_job', 'cancel_trial_job', 'read_candidate',
      'download_source', 'analyze_python', 'list_research_jobs', 'wait_research_job', 'read_session_history',
    ].map(name => ({ name, description: name, parameters: {} }))
    const state = plannerCompaction({ tools, finish, prompt: '{}' })
    state.completed('prepare_trial', { job: { ...job, summary: hidden, progress: { text: hidden } } })
    state.completed('wait_trial_job', { job: { ...job, status: 'done' } })
    state.completed('cancel_trial_job', { job: { id: hidden, status: 'cancelled' } })
    state.completed('read_candidate', { job: { ...job, stepId: randomUUID() } })
    state.completed('download_source', { job: { ...research, url: hidden } })
    state.completed('analyze_python', { job: privateJob })
    state.completed('wait_research_job', { job: { ...research, status: hidden } })
    return JSON.parse(state.summary())
  }
  const author = summary('finish')
  assert.deepEqual(author.latestResults, { prepare_trial: { job }, download_source: { job: research } })
  const review = summary('submit_assessment')
  assert.deepEqual(review.latestResults, { analyze_python: { job: privateJob } })
})

function dailyTrials(t: TestContext, output = '', submitted = 'result.txt', baselineId?: string) {
  const f = fixture(t)
  const { run } = f
  const row = run.comparisons![0]
  const prompt = '请按日常要求整理。'
  const check = (body: string) => ({
    prompt,
    fileTask: { actorView: 'daily' as const, inputs: { 'source.txt': body }, outputs: { 'result.txt': 'report-' + body } },
  })
  if (baselineId) run.parentId = run.baselineId = baselineId
  Object.assign(row.check, check('public-source'))
  row.check.fileTask!.service = { routes: [{ method: 'GET', path: '/lookup', response: large }] }
  row.original = { output, durationMs: 5, skillRead: null, artifacts: { [submitted]: large },
    service: { calls: [{ method: 'GET', path: '/lookup', status: 200 }] } }
  const receipt = { ...run.executionHistory![0], id: randomUUID(), input: taskInput(row.check),
    answerDigest: digest(row.original) }
  row.executionIds = { original: receipt.id }
  bindTrial(run, row, receipt)
  run.executionHistory!.push(receipt)
  const other: Comparison = { ...row, publicCase: publicRef(2), check: { ...row.check, ...check('different-public-source') },
    executionIds: undefined, original: undefined }
  run.comparisons!.push(other)
  run.trial = run.dailyRequest = prompt
  run.fileTask = row.check.fileTask
  f.persist(run)
  return { ...f, row, execution: receipt.id, check }
}

test('a public trial reply and its replay use the effective file terms without changing the original', async t => {
  const f = dailyTrials(t)
  const { run, row } = f
  const check = publicExample(row.check)
  assert.equal(check.fileTask?.outputMode, 'open')
  assert.equal(check.fileTask?.reply, 'optional')
  const trial = { example: 1, check, original: publicTrialAnswer(row, 'original'), outcomes: trialOutcomes(run) }
  f.values.add_probe = trial
  const { resultRef } = await call(f.start(), 'add_probe')
  assert.ok(resultRef)
  const owner = f.restart()
  const resumed = f.start(owner)
  const read = () => call(resumed, 'read_tool_result', { resultRef, find: tail })
  assert.ok((await read()).content)
  const source = owner.comparisons![0].check.fileTask!
  assert.equal(source.outputMode, undefined)
  assert.equal(source.reply, undefined)
  for (const change of [{ outputMode: 'fixed' }, { reply: 'required' }, { inputs: { 'source.txt': 'another source' } }]) {
    f.values.add_probe = { ...trial, check: { ...check, fileTask: { ...check.fileTask, ...change } } }
    assert.equal((await call(f.start(owner), 'add_probe')).withheld, true)
  }
  assert.ok((await read()).content)
  source.reply = 'required'
  assert.ok((await read()).error)
})

test('public check reads verify the frozen plan and withhold script details on every replay', async t => {
  const f = dailyTrials(t)
  const { row, run } = f
  const execution = randomUUID()
  const ctx = { model, signal: t.signal }
  row.check.scoring = {
    criteria: [{
      id: 'structure', kind: 'python', requirement: '结构', script: 'grade',
      modules: { helper: 'hidden-module' }, params: { name: 'hidden-param' },
    }],
    scripts: { grade: 'hidden-script' },
  }
  row.check.fileTask!.outputs['result.txt'] = large
  row.grading = { status: 'validated', version: version(row, ctx), methods: methods(row.check, ctx), checks: [] }
  const ticket = { ...run.executionHistory!.find(e => e.id === f.execution)!, id: execution }
  row.executionIds = { original: execution }
  bindTrial(run, row, ticket)
  run.executionHistory!.push(ticket)
  f.persist(run)
  const inspect = inspectTrialExecution(run, run.comparisons!, [])
  const read = async () => inspect.execute({ execution, view: 'check' })
  const check = await read()
  assert.partialDeepStrictEqual(check, {
    scope: { deliverables: ['result.txt'], unchecked: [] },
    criteria: [{ id: 'structure' }, { path: 'result.txt', kind: 'text', expected: large }],
  })
  assert.doesNotMatch(JSON.stringify(check), /hidden-/)
  assert.equal(JSON.parse(publicReviewData(run, 0)).cases[0].expectedRole, 'summary')
  f.values.inspect_trial_execution = check
  const { resultRef } = await call(f.start(), 'inspect_trial_execution')
  assert.ok(resultRef)
  const owner = f.restart()
  const session = f.start(owner)
  const restored = await inspectTrialExecution(owner, owner.comparisons!, []).execute({ execution, view: 'check' })
  assert.deepEqual(restored, check)
  const page = () => call(session, 'read_tool_result', { resultRef, find: tail })
  const recovered = await page()
  assert.ok(recovered.content, JSON.stringify(recovered))
  owner.comparisons![0].check.fileTask!.outputs['result.txt'] = 'changed'
  assert.ok((await page()).error)
  row.kind = 'validation'
  await assert.rejects(read())
})

test('a freely named file on a daily request survives paging and restart', async t => {
  const f = dailyTrials(t, '', 'reports/actual.txt')
  const { run, execution, row } = f
  const inspect = inspectTrialExecution(run, run.comparisons!, [])
  const context = await inspect.execute({ execution, view: 'context' })
  const file = await inspect.execute({ execution, file: 'artifacts/reports/actual.txt' })
  assert.partialDeepStrictEqual(file, { text: large })
  const details = await inspect.execute({ execution })
  const probe = { check: row.check, original: publicTrialAnswer(row, 'original'), example: 1 }
  assert.equal(probe.original?.artifacts, undefined)
  f.values.inspect_trial_execution = context
  f.values.add_probe = probe
  const session = f.start()
  const one = await call(session, 'inspect_trial_execution')
  assert.ok(one.resultRef)
  assert.ok((await call(session, 'read_tool_result', { resultRef: one.resultRef, find: tail })).content)
  f.values.inspect_trial_execution = file
  const two = await call(session, 'inspect_trial_execution')
  assert.ok(two.resultRef)
  f.values.inspect_trial_execution = details
  await call(session, 'inspect_trial_execution')
  const four = await call(session, 'add_probe')
  assert.deepEqual((await call(session, 'read_session_history')).items.map((e: {sequence: number}) => e.sequence), [1, 2, 3, 4])
  const owner = f.restart()
  const resumed = f.start(owner)
  assert.deepEqual((await call(resumed, 'read_session_history')).items.map((e: {sequence: number}) => e.sequence), [1, 2, 3, 4])
  for (const [ref, original] of [[one, context], [two, file], [four, probe]] as const) {
    let body = ''
    for (let offset = 0; ;) {
      const page = await call(resumed, 'read_tool_result', { resultRef: ref.resultRef, offset })
      assert.equal(page.error, undefined)
      body += page.content
      if (page.nextOffset === undefined) break
      offset = page.nextOffset
    }
    assert.equal(body, modelJSON(original))
  }
  assert.deepEqual((await call(resumed, 'read_session_history', { sequence: 3 })).result, JSON.parse(modelJSON(details)))
  assert.equal(f.calls(), 4)
  // Sealing the underlying comparison still revokes all journal reads immediately.
  owner.comparisons![0].kind = 'validation'
  f.persist(owner)
  const sealed = f.start(f.restart())
  assert.deepEqual((await call(sealed, 'read_session_history')).items, [])
  assert.ok((await call(sealed, 'read_tool_result', { resultRef: one.resultRef })).error)
  assert.ok((await call(sealed, 'read_tool_result', { resultRef: two.resultRef })).error)
  assert.ok((await call(sealed, 'read_session_history', { sequence: 4 })).error)
})

test('public trial metadata enforces structural binding, revocation and secret boundaries', async t => {
  const f = dailyTrials(t)
  const { run, execution, row } = f
  const context = await inspectTrialExecution(run, run.comparisons!, []).execute({ execution, view: 'context' })
  f.values.inspect_trial_execution = context
  f.values.read_candidate = { text: 'Authorization: Bearer secret-token ' + large }
  f.values.add_probe = { check: row.check, diagnosis: { text: large, answer: 'api_key=sk-1234567890abcdef' } }
  f.values.check_candidate = { check: f.check('unmatched-public-input'), value: large }
  const session = f.start()
  const first = await call(session, 'inspect_trial_execution')
  const page = (s = session) => call(s, 'read_tool_result', { resultRef: first.resultRef, find: tail })
  assert.ok((await page()).content)
  for (const name of ['read_candidate', 'add_probe', 'check_candidate']) {
    const blocked = await call(session, name)
    assert.ok(!blocked.resultRef && blocked.error, name)
    assert.doesNotMatch(JSON.stringify(blocked), /secret-token|secret-key|公开内容/)
  }
  row.kind = 'validation'
  assert.ok((await page()).error)
  assert.deepEqual((await call(session, 'read_session_history')).items, [])
})

test('unmeasured preparation history checks extra cases again after restart and on every read', async t => {
  const f = fixture(t)
  const { run } = f
  const row = run.comparisons![0]
  const group = { id: 'extra', label: 'more', purpose: 'development' as const,
    mandatory: false, allowOutboundSearch: false, allowDistribution: false, caseCount: 1 }
  run.materialGroups = [group]
  const check = { ...row.check, prompt: 'extra trial', expected: large }
  run.comparisons!.push({ source: 'user', kind: 'development', materialGroupId: group.id, publicCase: publicRef(2), check })
  f.values.prepare_trial = { check: row.check, example: 1, extraCases: [{ example: 2, check }] }
  f.persist(run)
  const saved = await call(f.start(), 'prepare_trial')
  assert.ok(saved.resultRef)
  const owner = f.restart()
  const resumed = f.start(owner)
  const read = () => call(resumed, 'read_tool_result', { resultRef: saved.resultRef, find: tail })
  assert.ok((await read()).content)
  run.materialGroups[0].revokedAt = 12
  f.persist(run)
  assert.ok((await read()).error)
  assert.deepEqual((await call(resumed, 'read_session_history', { find: tail })).items, [])
})

test('candidate and background trial returns need a matching public source, including after a restart', async t => {
  // Exercise paging with the actual reply. An open collection's files are
  // retrieved on demand and are no longer copied into the model's result.
  const f = dailyTrials(t, large)
  const { run, row, execution } = f
  const candidate = { ...row, candidate: row.original }
  run.primaryCaseId = row.caseId ?? row.publicCase!.id
  run.comparisons!.reverse()
  run.attempts = [{ skills: [], reason: 'trial', changes: [], comparisons: [candidate] }]
  run.trialJobs = [{ id: randomUUID(), stepId: randomUUID(), startedAt: 1, status: 'completed',
    tool: 'add_probe', executions: [execution] }]
  f.persist(run)
  f.values.check_candidate = { candidate: 1, answer: publicTrialAnswer(candidate, 'candidate') }
  f.values.wait_trial_job = { job: run.trialJobs[0], result: { check: row.check, original: publicTrialAnswer(row, 'original') } }
  const session = f.start()
  const first = await call(session, 'check_candidate')
  const job = await call(session, 'wait_trial_job')
  const owner = f.restart()
  const resumed = f.start(owner)
  const read = (resultRef: string) => call(resumed, 'read_tool_result', { resultRef, find: tail })
  assert.ok((await read(first.resultRef)).content)
  assert.ok((await read(job.resultRef)).content)
  owner.attempts![0].comparisons![0].kind = 'validation'
  delete owner.trialJobs
  assert.ok((await read(first.resultRef)).error)
  assert.ok((await read(job.resultRef)).error)
  assert.deepEqual((await call(resumed, 'read_session_history', { find: tail })).items, [])
})

test('tool errors with credentials are redacted while public diagnosis results remain accessible', async t => {
  const f = dailyTrials(t)
  const { run, execution } = f
  f.values.diagnose_trial = { execution, stdout: large, error: 'Authorization: Bearer secret-error-token' }
  const session = f.start()
  const failed = await call(session, 'diagnose_trial')
  assert.match(failed.error, /原工具报告错误/)
  assert.doesNotMatch(JSON.stringify(failed), /secret-error-token/)
  f.values.diagnose_trial = { execution, stdout: large + 'password=sk-synthetic-value-9876' }
  const denied = await call(session, 'diagnose_trial')
  assert.ok(denied.error && !denied.resultRef)
  assert.deepEqual((await call(session, 'read_session_history')).items, [])
  f.values.diagnose_trial = { execution, stdout: large + run.dailyRequest }
  assert.ok((await call(session, 'diagnose_trial')).resultRef)
})

test('parent review vocabulary cannot invalidate a public job, its pages or its verified outcome', async t => {
  const f = dailyTrials(t, '', 'result.txt', randomUUID())
  const { run, execution, row } = f
  const parent = structuredClone(run)
  parent.id = run.parentId!
  delete parent.parentId
  delete parent.baselineId
  const reason = 'Only the submitted inventory was checked.'
  row.originalVerdict = { status: 'uncertain', reason }
  parent.comparisons!.push({
    kind: 'validation', source: 'user', check: { ...row.check, ...f.check('independent-input'), expected: '', label: 'independent check' },
    originalVerdict: { status: 'uncertain', reason },
  })
  parent.acceptance = {
    proofs: [{ kind: 'comparison', summary: row.check.label }],
    notes: ['never-show-review-note'],
    field: {
      access: [{ sections: ['input', 'answer', 'check'] }],
      calculations: [{ code: 'private-calculation-body', stdout: 'private-calculation-output' }],
      report: { findings: [{ action: 'trial', text: 'reviewer-only-finding' }],
        choices: { reuse: { candidate: 'trial' } }, observations: [{ recorded: 'pass', side: 'candidate' }] },
    },
  } as unknown as Run['acceptance']
  f.persist(parent)
  const id = randomUUID()
  run.trialJobs = [{ id, tool: 'prepare_trial', status: 'completed', executions: [execution],
    stepId: randomUUID(), startedAt: 1, endedAt: 2 }]
  f.persist(run)
  const jobs = trialJobs(run, t.signal, () => {})
  const recovered = await jobs.tools.find(t => t.name === 'wait_trial_job')!.execute({ id }) as { job: object }
  f.values.wait_trial_job = recovered
  f.values.inspect_trial_job = { job: recovered.job }
  const session = f.start()
  const first = await call(session, 'wait_trial_job')
  assert.equal(first.job.outcomes[0].grade, 'uncertain')
  assert.equal(first.job.outcomes[0].execution, execution)
  assert.equal((await call(session, 'inspect_trial_job')).job.status, 'completed')
  f.values.wait_trial_job = { job: recovered.job, result: { check: row.check, original: publicTrialAnswer(row, 'original') } }
  const paged = await call(session, 'wait_trial_job')
  assert.ok(paged.resultRef)
  assert.equal(paged.outcomes[0].grade, 'uncertain')
  for (const secret of ['Authorization: Bearer token-1', 'password=sk-synthetic-value-9876', '-----BEGIN PRIVATE KEY-----']) {
    f.values.diagnose_trial = { execution, stdout: secret }
    const withheld = await call(session, 'diagnose_trial')
    assert.ok(withheld.withheld)
    assert.ok(!JSON.stringify(withheld).includes(secret))
  }
  const resumed = f.start(f.restart())
  assert.equal((await call(resumed, 'read_session_history')).items.length, 3)
  assert.ok((await call(resumed, 'read_tool_result', { resultRef: paged.resultRef, find: tail })).content)
})

test('restricted prose never buries an independently verified public receipt or enters replay', async t => {
  const f = dailyTrials(t, 'public report\ndifferent row')
  const { run, row } = f
  const secret = 'Authorization: Bearer leaked-secret-token'
  row.originalVerdict = { status: 'pass', reason: 'public grade' }
  const facts = trialOutcomes(run)
  assert.equal(facts.length, 1)
  const id = randomUUID()
  const job = { id, tool: 'add_probe', status: 'completed' as const, executions: [f.execution],
    stepId: randomUUID(), startedAt: 1, endedAt: 2 }
  run.trialJobs = [job]
  f.persist(run)
  const reply = { check: row.check, original: publicTrialAnswer(row, 'original'), outcomes: facts }
  f.values.prepare_trial = { ...reply, text: model.apiKey }
  f.values.add_probe = { ...reply, text: secret }
  f.values.wait_trial_job = { job: { ...job, outcomes: facts }, result: f.values.add_probe }
  const initial = f.start()
  for (const tool of ['prepare_trial', 'add_probe', 'wait_trial_job']) {
    const partial = await call(initial, tool)
    assert.deepEqual(partial, { detailsWithheld: true, missing: '部分明细含疑似凭据，已隐藏。', outcomes: JSON.parse(modelJSON(facts)),
      ...(tool === 'wait_trial_job' && { job: { id, tool: job.tool, status: job.status } }) })
  }
  f.values.add_probe = { ...reply, text: secret, outcomes: [{ ...facts[0], grade: 'fail' }] }
  assert.ok((await call(initial, 'add_probe')).withheld)
  const owner = f.restart()
  const resumed = f.start(owner)
  assert.equal((await call(resumed, 'read_session_history')).items.length, 3)
  await assert.rejects(call(resumed, 'read_session_history', { find: secret }), /无效的工具请求/)
  assert.deepEqual((await call(resumed, 'read_session_history', { find: 'different row' })).items, [])
  const saved = (await call(resumed, 'read_session_history', { sequence: 2 })).result
  assert.equal(saved.outcomes[0].grade, 'pass')
  assert.match(saved.missing, /疑似凭据/)
  owner.comparisons![0].original!.output = 'replaced after publication'
  assert.deepEqual((await call(resumed, 'read_session_history')).items, [])
})

test('a protected draft keeps only the saved candidate receipt and loses access if the draft disappears', async t => {
  const f = fixture(t)
  f.run.attempts = [{ skills: [], reason: 'draft', changes: [], comparisons: [] }]
  f.persist(f.run)
  f.values.propose_candidate = { candidate: 1, draft: true, reason: 'sensitive ' + model.apiKey }
  const receipt = await call(f.start(), 'propose_candidate')
  assert.partialDeepStrictEqual(receipt, { candidate: 1, draft: true, detailsWithheld: true })
  assert.match(receipt.missing, /疑似凭据/)
  assert.doesNotMatch(JSON.stringify(receipt), /sensitive|fixture-credential/)
  const owner = f.restart()
  const session = f.start(owner)
  assert.deepEqual((await call(session, 'read_session_history', { sequence: 1 })).result, receipt)
  owner.attempts = []
  assert.deepEqual((await call(session, 'read_session_history')).items, [])
})

test('public trial results preserve JSON inputs while withholding credentials', async t => {
  const f = dailyTrials(t)
  const { run, row } = f
  row.check.fileTask!.inputs['source.txt'] = '{"time":"08:30","item":"first"}'
  f.persist(run)
  const input = { check: row.check, example: 1 }
  f.values.add_probe = input
  const session = f.start()
  assert.ok((await call(session, 'add_probe')).resultRef)
  for (const [index, text] of ['password=sk-protected-cred-1234', 'api_key=sk-leaked-token-123456'].entries()) {
    f.values.add_probe = { ...input, text }
    assert.ok((await call(session, 'add_probe', { prompt: 'fixture ' + index })).withheld)
  }
})

test('a public sibling with the same layout cannot keep a revoked case available in a batch', async t => {
  const f = dailyTrials(t)
  f.values.check_candidate = { candidate: 0, cases: f.run.comparisons!.map(row => ({
    check: row.check, original: publicTrialAnswer(row, 'original'),
  })) }
  const session = f.start()
  const ref = await call(session, 'check_candidate')
  assert.ok(ref.resultRef)
  f.row.kind = 'validation'
  assert.ok((await call(session, 'read_tool_result', { resultRef: ref.resultRef })).error)
  assert.deepEqual((await call(session, 'read_session_history')).items, [])
})

test('a paged observation stays ungraded and follows the verified public receipt across a restart', async t => {
  const f = dailyTrials(t)
  const { run, row } = f
  const check = {
    ...row.check, expected: '',
    fileTask: { ...row.check.fileTask!, deliverables: ['execution'], outputs: {} },
  }
  run.publicObservations = [{
    check, kind: 'development', source: 'agent', candidateNo: 0, revision: 1, observeOnly: true,
  }]
  const observed = run.publicObservations[0]
  const root = join(dirname(f.path), 'environments')
  const item = startExecution(run, { actor: model } as Runtime, observed, 'original', [])
  const execution = item.id
  const { answer, receipt } = await runWorkspace({
    root, projectId: run.projectId!, attemptId: execution, operationId: execution,
    version: item.version, prompt: check.prompt, files: publicFiles(check), service: check.fileTask.service,
  }, () => ({ output: large, skillRead: null, artifacts: { 'execution': 'file' } }))
  observed.original = { ...answer, durationMs: 5 }
  observed.executionIds = { original: execution }
  Object.assign(item, { status: 'completed', receipt, answerDigest: digest(observed.original) })
  run.executionEnvironment = item.environment
  run.executionHistory!.push(item)
  run.comparisons = []
  const job = { id: randomUUID(), stepId: randomUUID(), startedAt: 1, endedAt: 2,
    status: 'completed' as const, tool: 'add_probe', executions: [execution] }
  run.trialJobs = [job]
  f.persist(run)
  const issued = publicObservationResult(run, observed, item, false, root)
  const inspected = await inspectTrialExecution(run, [], []).execute({ execution, view: 'answer' })
  f.values.add_probe = { ...issued, remainingSeconds: 42 }
  f.values.inspect_trial_execution = { ...inspected as object, remainingSeconds: 0 }
  const jobs = trialJobs(run, t.signal, () => {})
  const restored = await jobs.tools.find(item => item.name === 'wait_trial_job')!.execute({ id: job.id }) as { job: object }
  f.values.wait_trial_job = { job: restored.job, result: f.values.add_probe, remainingSeconds: 41 }
  const initial = f.start()
  const summary = await call(initial, 'add_probe')
  const reply = await call(initial, 'inspect_trial_execution')
  const waited = await call(initial, 'wait_trial_job')
  assert.ok(waited.resultRef, waited.error)
  assert.ok(reply.resultRef, reply.error)
  assert.ok(summary.resultRef)
  assert.partialDeepStrictEqual(summary, {
    execution, candidate: 0, diagnosticOnly: true, observeOnly: true, graded: false, reused: false, durationMs: 5,
  })
  const resumed = f.restart()
  const session = f.start(resumed)
  const read = (resultRef: string) => call(session, 'read_tool_result', { resultRef, find: tail })
  assert.deepEqual(await inspectTrialExecution(resumed, [], []).execute({ execution, view: 'answer' }), inspected)
  f.values.wait_trial_job = { job: { ...restored.job, summary: 'tampered' }, result: f.values.add_probe }
  assert.ok((await call(session, 'wait_trial_job')).error)
  for (const extra of [{ remainingSeconds: 'invalid' }, { remainingSeconds: -1 }, { extra: 'forged' }]) {
    f.values.add_probe = { ...issued, ...extra }
    assert.ok((await call(session, 'add_probe')).error)
  }
  for (const result of [summary, reply, waited]) {
    const page = await read(result.resultRef)
    assert.ok(page.content, (result === summary ? 'summary ' : 'reply ') + page.error)
  }
  const ticket = resumed.executionHistory!.find(t => t.id === execution)!
  ticket.receipt!.complete = false
  for (const result of [summary, reply, waited]) assert.ok((await read(result.resultRef)).error)
  ticket.receipt!.complete = true
  const submitted = resumed.publicObservations![0].original!
  submitted.output = 'changed'
  for (const result of [summary, reply, waited]) assert.ok((await read(result.resultRef)).error)
  ticket.answerDigest = digest(submitted)
  assert.ok((await read(reply.resultRef)).error)
  assert.deepEqual((await call(session, 'read_session_history', { find: tail })).items, [])
})

test('public collaboration rechecks the submission digest and excludes sealed rows', t => {
  const f = dailyTrials(t, 'public answer')
  const data = () => JSON.parse(publicReviewData(f.run, 0))
  assert.equal(data().cases[0].original.output, 'public answer')
  f.row.original!.output = 'modified answer'
  assert.deepEqual(data().cases[0].original, { unavailable: true })
  assert.doesNotMatch(publicReviewData(f.run, 0), /modified answer/)
  f.row.kind = 'validation'
  assert.equal(data().cases.some((c: { example: number }) => c.example === 1), false)
})

test('a script probe withholds credentials and sealed rows', async t => {
  const f = dailyTrials(t)
  const probe = { ok: true, exitCode: 0, stdout: 'source.txt -> result.txt' }
  f.values.probe_script = probe
  const session = f.start()
  assert.deepEqual(await call(session, 'probe_script'), probe)
  for (const [index, text] of ['Authorization: Bearer secret-token', 'password=sk-synthetic-value-9876'].entries()) {
    f.values.probe_script = { ...probe, stdout: text }
    assert.ok((await call(session, 'probe_script', { argv: [String(index)] })).withheld)
  }
  f.run.comparisons!.forEach(row => { row.kind = 'validation' })
  f.values.probe_script = { ...probe, execution: f.execution }
  assert.ok((await call(session, 'probe_script')).withheld)
})

test('a restricted result links only to the matching public answer and rechecks it on replay', async t => {
  const f = dailyTrials(t, 'visible response')
  const { row, run, execution } = f
  const outcomes = trialOutcomes(run)
  f.values.add_probe = { check: row.check, original: publicTrialAnswer(row, 'original'), outcomes, text: 'Authorization: Bearer leaked-secret' }
  const partial = await call(f.start(), 'add_probe')
  assert.ok(partial.detailsWithheld)
  const linked = JSON.parse(linkPublicEvidence(run, modelJSON(partial)))
  assert.deepEqual(linked.evidence, [{tool:'read_public_evidence', args:{ candidate:0, execution }}])
  const args = linked.evidence[0].args
  const body = publicReviewData(run, args.candidate, args.execution)
  assert.equal(JSON.parse(body).answer.output,'visible response')
  assert.doesNotMatch(body,/leaked-secret|different-public-source/)
  assert.throws(()=>publicReviewData(run, 1, execution))
  row.kind = 'validation'
  assert.throws(()=>publicReviewData(run, 0, execution))
  assert.equal(linkPublicEvidence(run, modelJSON(partial)),modelJSON(partial))
})

test('public probe diagnostics page through the same observation and recheck permission before each page',
  { skip: !process.env.HG_BWRAP_BIN && !process.env.HG_CODEX_BIN }, async t => {
    const f = fixture(t)
    const probe = probeScriptTool({
      signal: t.signal,
      skills: () => [{
        name: 'demo', kind: 'skill', summary: 'test',
        markdown: '---\nname: demo\ndescription: test\n---\nrun scripts/results.py',
        files: { 'scripts/results.py': 'import sys\nprint("sample" * 1200 + "public-end-7130")\nprint("unit warning", file=sys.stderr)' },
      }],
    })
    const result = await probe.execute({ candidate: 0, component: 'demo', path: 'scripts/results.py',
      argv: ['--format', 'public table'], inputs: {}, outputs: ['missing.txt'] })
    const step: AgentStep = { tool: 'probe_script', startedAt: 1, summary: 'probe' }
    recordStep(step, f.run, model.apiKey, { candidate: 0 }, result)
    f.run.steps = [step]
    f.values.probe_script = result
    await call(f.start(), 'probe_script')
    const probeRef = step.scriptProbe!.probeRef
    f.persist(f.run)
    const run = f.restart()
    const resumed = f.start(run)
    const reader = publicEvidenceTool({ run, log() {} }, model.apiKey, resumed.authorEvidence)
    const args = { candidate: 0, probeRef }
    const first = await reader.execute(args) as { next: number; digest: string; text: string }
    assert.ok(first.next && first.digest, JSON.stringify(first))
    const next = { ...args, offset: first.next, digest: first.digest }
    assert.ok('error' in (await reader.execute({ ...next, digest: 'other' }) as object))
    const last = await reader.execute(next) as { text: string; next: number | null }
    assert.equal(last.next, null)
    const recovered = JSON.parse(first.text + last.text)
    assert.match(recovered.stdout, /public-end-7130/)
    assert.equal(recovered.stderr, 'unit warning\n')
    assert.partialDeepStrictEqual(recovered.command, {
      program: 'python3', argv: ['--format', 'public table'], cwd: '/work', entry: '.agents/skills/demo/scripts/results.py',
    })
    assert.match(recovered.error, /missing.txt/)
    assert.equal(recovered.complete, false)
    run.conversation = { revision: 1, messages: [], nextRunId: randomUUID() }
    assert.ok('error' in (await reader.execute(next) as object))
    assert.equal(f.calls(), 1)
  })

test('the reviewer sees truncation and cannot read an attachment if the recorded flag changes',
  { skip: !process.env.HG_BWRAP_BIN && !process.env.HG_CODEX_BIN }, async t => {
    const f = fixture(t)
    const row = f.run.comparisons![0]
    row.check.fileTask = { inputs: { 'in.txt': 'public sample' }, outputs: {}, deliverables: ['out.txt'] }
    f.persist(f.run)
    const probe = probeScriptTool({
      signal: t.signal,
      publicCases: [row],
      skills: () => [{
        name: 'demo', kind: 'skill', summary: 'test',
        markdown: '---\nname: demo\ndescription: test\n---\nrun scripts/overflow.py',
        files: {
          'scripts/overflow.py': 'print("line " * 500000)',
        },
      }],
    })
    const overflow = await probe.execute({ candidate: 1, example: 1, component: 'demo', path: 'scripts/overflow.py' })
    const overflowStep: AgentStep = { tool: 'probe_script', startedAt: 9, summary: 'truncated probe' }
    recordStep(overflowStep, f.run, model.apiKey, { candidate: 1 }, overflow)
    f.run.steps = [overflowStep]
    const summary = JSON.parse(publicReviewData(f.run, 1)).scriptProbes[0]
    assert.equal(summary.truncated, true)
    assert.equal(summary.ok, false)
    assert.doesNotMatch(JSON.stringify(summary), /line line/)
    f.values.probe_script = overflow
    const testing = f.start()
    await call(testing, 'probe_script')
    const inspect = () => publicProbeFiles(f.run, 1, summary.probeRef, testing.authorEvidence)
    assert.partialDeepStrictEqual(JSON.parse(inspect()!), { complete: false, probe: { truncated: true } })
    overflowStep.scriptProbe!.truncated = false
    assert.equal(inspect(), undefined)
  })

function isolatedObservation(t: TestContext) {
  const f = fixture(t)
  const row = f.run.comparisons![0]
  const header = 'reusable-heading'
  row.check.fileTask = { inputs: { 'in.txt': 'public sample' }, outputs: {}, deliverables: ['out.txt'] }
  f.persist(f.run)
  const probe = probeScriptTool({
    signal: t.signal,
    publicCases: [row],
    skills: () => [{
      name: 'demo', kind: 'skill', summary: 'test',
      markdown: '---\nname: demo\ndescription: test\n---\nrun scripts/run.py',
      files: {
        'scripts/run.py': 'import sys\nprint("public-stat-1739")\nprint("public-warning", file=sys.stderr)\nfrom pathlib import Path\nPath("out.txt").write_text("reusable-heading\\nparsed in.txt created out.txt public cell")',
        'scripts/alternative.py': 'from pathlib import Path\nPath("out.txt").write_text("reusable-heading\\nparsed in.txt created out.txt public cell")',
        'scripts/leaked.py': 'print("Authorization: " + "Bearer " + "leaked-secret")',
      },
    }],
  })
  return { f, row, header, probe }
}

const isolated = { skip: !process.env.HG_BWRAP_BIN && !process.env.HG_CODEX_BIN }

test('a probe reports withheld output and keeps timing without leaking credentials', isolated, async t => {
  const { f, probe } = isolatedObservation(t)
  const args = { candidate: 1, example: 1, component: 'demo', path: 'scripts/leaked.py' }
  const leaked = await probe.execute(args) as { timing: unknown }
  f.values.probe_script = leaked
  const partial = await call(f.start(), 'probe_script', args)
  assert.ok(leaked.timing)
  assert.equal(partial.ok, false)
  assert.equal(partial.artifacts, undefined)
  assert.deepEqual(partial.timing, leaked.timing)
  assert.doesNotMatch(JSON.stringify(partial), /leaked-secret/)
  // A consumer must be able to distinguish withheld output from a script failure without parsing the localized error.
  assert.equal(partial.detailsWithheld, true)
})

test('a probe preserves file lines and verifies artifact origin after restart', isolated, async t => {
  const { f, row, header, probe } = isolatedObservation(t)
  const reply = await probe.execute({ candidate: 1, example: 1, component: 'demo', path: 'scripts/run.py' }) as object
  const step: AgentStep = { tool: 'probe_script', startedAt: 10, summary: 'public probe' }
  recordStep(step, f.run, model.apiKey, {candidate: 1}, reply)
  f.run.steps = [step]
  const measurements = () => JSON.parse(publicReviewData(f.run,1)).scriptProbes
  assert.equal(measurements()[0].outputFiles,1)
  assert.ok(measurements()[0].timing.sandboxReady)
  const second = await probe.execute({ candidate: 1, example: 1, component: 'demo', path: 'scripts/alternative.py' })
  const alternate: AgentStep = { tool: step.tool, startedAt: 11, summary: 'alternate' }
  recordStep(alternate, f.run, model.apiKey, { candidate: 1 }, second)
  f.run.steps.push(alternate)
  const [first, other] = measurements()
  assert.equal(first.component, 'demo')
  assert.match(first.dependencySha256, /^[0-9a-f]{64}$/)
  assert.equal(first.dependencySha256, other.dependencySha256)
  assert.equal(first.inputDigest, other.inputDigest)
  assert.equal(first.componentSha256, other.componentSha256)
  assert.deepEqual([first.path, other.path], ['scripts/run.py', 'scripts/alternative.py'])
  assert.doesNotMatch(JSON.stringify(measurements()),/public cell|public sample/)
  assert.deepEqual(JSON.parse(publicReviewData(f.run,0)).scriptProbes,[])
  row.kind = 'validation'
  assert.deepEqual(measurements(),[])
  row.kind = 'development'
  f.values.probe_script = { ...reply, remainingSeconds: 30 }
  const session = f.start()
  const original = await call(session, 'probe_script')
  assert.equal(original.artifacts?.['out.txt'], header + '\nparsed in.txt created out.txt public cell', JSON.stringify(original))
  assert.ok(original.timing.sandboxReady)
  assert.equal(original.probeOrigin, undefined)
  const ref = step.scriptProbe!.probeRef
  const open = (s = session) => publicProbeFiles(f.run, 1, ref, s.authorEvidence)
  assert.deepEqual(JSON.parse(open()!).artifacts, original.artifacts)
  assert.deepEqual(JSON.parse(open()!).inputs, { 'in.txt': 'public sample' })
  // A reviewer uses the original public material in its own private workspace.
  // That does not retract the publisher's receipt or grant new reads.
  f.run.fileTask = row.check.fileTask
  f.run.acceptance = { proofs: [], resources: { files: [
    { name: 'in.txt', content: 'public sample' },
  ] }, field: { scriptProbes: [{ publicInput: { cite: 'E1C' }, results: [
    { artifacts: { 'out.txt': original.artifacts['out.txt'] }, stdout: 'private diagnostics' },
  ] }] } } as unknown as Run['acceptance']
  assert.deepEqual(JSON.parse(open()!).artifacts, original.artifacts)
  assert.doesNotMatch(open()!, /private diagnostics/)
  const reopened = f.start(f.run)
  assert.deepEqual(JSON.parse(open(reopened)!).artifacts, original.artifacts)
  assert.partialDeepStrictEqual(JSON.parse(open(reopened)!), {
    stdout: 'public-stat-1739\n', stderr: 'public-warning\n', probe: { truncated: false },
  })
  const reviewCase: Comparison = { kind: 'validation', source: 'user', check: {
    ...row.check, label: 'review', prompt: 'other', purpose: 'independent check',
    expected: 'hidden cell', fileTask: { inputs: { 'in.txt': 'review input' }, outputs: {}, deliverables: ['out.txt'] },
  } }
  f.run.comparisons!.push(reviewCase)
  assert.ok(open(reopened))
  f.run.comparisons![0].kind = 'validation'
  assert.equal(open(reopened), undefined)
  f.run.comparisons![0].kind = 'development'
  // Structural revocation (sealing) revokes the probe; unrelated wording overlap does not.
  assert.ok(open())
  const stored = session.authorEvidence!.journal.probe(ref)!
  assert.equal(session.authorEvidence!.check()({ ...stored, sequence: 333 }), false)
  const earlier = structuredClone(row)
  earlier.check.prompt = 'Different prompt, same attachments'
  f.run.comparisons!.unshift(earlier)
  assert.equal(open(), undefined)
  earlier.publicCase = publicRef(2)
  assert.equal(JSON.parse(open()!).probe.example, 1)
  row.kind = 'validation'
  assert.equal(open(), undefined)
  row.kind = 'development'
  f.run.comparisons!.shift()
  assert.equal(JSON.parse(open()!).probe.example, 1)
  assert.notEqual(session.authorEvidence!.check()(stored, true), true)
  step.scriptProbe!.path = other.path
  assert.equal(open(), undefined)
  step.scriptProbe!.path = first.path
  step.scriptProbe!.dependencySha256 = 'invalid'
  assert.equal(open(), undefined)
  step.scriptProbe!.dependencySha256 = first.dependencySha256
  assert.equal(publicProbeFiles(f.run, 0, ref, session.authorEvidence), undefined)
  assert.equal(publicProbeFiles(f.run, 1, 'forged', session.authorEvidence), undefined)
  const owner = f.restart()
  const resumed = f.start(owner)
  assert.deepEqual((await call(resumed, 'read_session_history', {sequence:1})).result, original)
  assert.deepEqual(JSON.parse(open(resumed)!).artifacts,original.artifacts)
  owner.comparisons![0].kind = 'validation'
  assert.equal(open(resumed), undefined)
  assert.deepEqual((await call(resumed,'read_session_history')).items,[])
  owner.comparisons![0].kind = 'development'
  const db = new DatabaseSync(f.path)
  try { db.prepare('UPDATE planner_results SET probe_files=? WHERE probe_ref=?').run('{}',ref) }
  finally { db.close() }
  assert.equal(open(resumed), undefined)
})

test('compaction keeps the latest findings, outstanding issues and user context in order', () => {
  const tools = ['record_finding', 'record_experiment', 'propose_candidate', 'read_session_history']
    .map(name => ({ name, description: name, parameters: {} }))
  const session = plannerCompaction({ tools, prompt: '{}', finish: 'finish' })
  const count = 100
  for (let i = 1; i <= count; i++) {
    session.completed('record_finding', { finding: { claim: 'finding-' + i, relation: 'supports' } })
    session.completed('propose_candidate', { error: 'problem-' + i })
  }
  session.delivered('note', 'Preserve leading zeros.')
  session.completed('propose_candidate', { candidate: 1, hypothesis: { cause: 'numeric conversion' } })
  session.completed('propose_candidate', { candidate: 2, verdict: { status: 'pass' } })
  session.completed('record_experiment', { conclusion: 'supported', lesson: 'Read identifiers as strings.' })
  const summary = JSON.parse(session.summary())
  assert.partialDeepStrictEqual(summary.timeline.slice(-2), [
    { candidate: 1, hypothesis: 'numeric conversion' }, { candidate: 2, verdict: 'pass' },
  ])
  assert.deepEqual(summary.supplements, ['Preserve leading zeros.'])
  assert.match(summary.recordedConclusions.at(-1), /Read identifiers as strings/)
  assert.match(summary.recordedConclusions.at(-2), /finding-100/)
  assert.match(summary.openIssues.at(-1), /problem-100/)
  assert.equal(summary.recordedConclusions.length + (summary.droppedConclusions ?? 0), count + 1)
  assert.equal(summary.openIssues.length + (summary.droppedIssues ?? 0), count)
})

test('package and installation diagnostics remain pageable after restart only with the original candidate', async t => {
  const f = fixture(t)
  f.run.attempts = [{ skills: [], reason: 'draft', changes: [], comparisons: [] }]
  f.persist(f.run)
  f.values.propose_candidate = { candidate: 1, draft: true, preparationError: 'incompatible wheel',
    packageDiagnostics: [{ argv: ['uv', 'pip', 'install'], exitCode: 1, stderr: large }] }
  f.values.bind_delivery_probe = { candidate: 1, ok: true, bound: true, source: 'agent',
    diagnostics: { probes: [{ component: 'helper', entry: 'scripts/helper.py', stderr: large }] } }
  const first = f.start()
  const draft = await call(first, 'propose_candidate')
  const checked = await call(first, 'bind_delivery_probe')
  assert.equal(draft.preparationError, 'incompatible wheel')
  assert.equal(checked.bound, true)
  const run = f.restart()
  const resumed = f.start(run)
  for (const { resultRef } of [draft, checked]) {
    assert.ok(resultRef)
    const page = await call(resumed, 'read_tool_result', { resultRef, find: tail })
    assert.ok(JSON.stringify(page).includes(tail))
  }
  run.attempts = []
  assert.deepEqual((await call(resumed, 'read_session_history')).items, [])
})
