import { bindTrial, publicRef } from './public-trial-fixture.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { join } from 'node:path'
import { api } from '../src/api.ts'
import { Records } from '../src/records.ts'
import { Workflow } from '../src/workflow.ts'
import { makeEngines, makeRuntime, tempDir } from './workflow-fixture.ts'
import type { AgentStep, Answer, Attempt, Comparison, Run } from '../contract.ts'
import { inspectTrialExecution } from '../src/diagnosis.ts'
import { sha256 } from '../src/environments/store.ts'
import { digest, taskInput } from '../src/execution.ts'
import { withPlannerResults } from '../src/planner-tools.ts'
import type { Execution } from '../src/project-contract.ts'
import { dispatchTool } from '../src/session-tools.ts'
import { publicTaskReport, publicTrialAnswer, taskOperations } from '../src/task-environment-context.ts'
import { attachTrialExecution, trialProgress } from '../src/trial-control.ts'
import { trialJobs } from '../src/trial-jobs.ts'
import { publicTrialSubmission, trialFiles } from '../src/trial-files.ts'
import { trialOutcomes } from '../src/trial-outcomes.ts'

const execution = 'public-candidate'
const script = "console.log('hello')"
const binary = Buffer.from([0, 255, 254])
const pin = sha256('profile')

function fixture() {
  const change = {
    path: 'app.js', kind: 'modify', mode: '100644',
    base64: Buffer.from(script).toString('base64'), sha256: sha256(script),
  }
  const candidate: Answer = {
    output: 'done', durationMs: 12, skillRead: null,
    artifacts: { 'plot.png': binary.toString('base64'), 'other.txt': 'private-extra' },
    service: { calls: [{ method: 'POST', path: '/save', status: 403 }],
      browser: { driver: 'private-driver', chromium: 'private-browser',
        actions: [{ action: 'click', button: 1, label: 'Save', call: 1, pageDigest: 'private-digest' }] } },
    artifactEncodings: { 'plot.png': 'base64' },
    environment: {
      id: 'profile', digest: pin, components: [
        { id: 'site', type: 'web', status: 'fail', reason: 'rejected', calls: [
          { tool: 'click', ok: true, sequence: 2, durationMs: 0, digest: 'private-request',
            facts: { httpStatus: 403, path: '/confirm', effect: 'rejected', reason: 'http_rejected', recovery: ['observe'] } },
        ], details: { body: 'private-response', total: 3, passed: 1, requests: 2, blocked: 0 } },
        { id: 'code', type: 'repository', status: 'pass', reason: 'passed', calls: [],
          details: { changes: [change, { path: 'old.js', kind: 'delete' }],
            checks: { total: 7, executed: 7, failed: 0, hidden: 'private-rules' } } },
        { id: 'auth', type: 'web', status: 'uncertain', reason: 'unknown', calls: [
          { tool: 'observe', ok: true, sequence: 1, digest: 'private-signature',
            facts: { httpStatus: 200, path: '/auth?private-key', reason: 'private-detail', recovery: ['private-value?'] } },
        ] },
      ],
    },
  }
  const base: Comparison = {
    kind: 'development', publicCase: publicRef(), source: 'user',
    check: { label: 'case', prompt: 'run', expected: '', match: 'exact', purpose: 'trial',
      fileTask: { environment: 'profile', inputs: { 'info.txt': 'private-input' },
        outputs: { 'report.txt': 'private-reference' }, deliverables: ['plot.png', 'report.txt'],
        encodings: { 'plot.png': 'base64' } } },
  }
  const row: Comparison = { ...structuredClone(base), candidate, executionIds: { candidate: execution } }
  const attempt: Attempt = { comparisons: [row], reason: 'fix', skills: [], changes: [] }
  const item: Execution = {
    id: execution, scope: 'development', revision: 1, at: 1, side: 'candidate', status: 'completed',
    task: 'case', version: 'version', components: 'skills', environment: 'engine', taskEnvironment: pin,
    input: taskInput(base.check), answerDigest: digest(candidate),
  }
  const run: Run = {
    id: 'public', title: 'case', mode: 'offline', stage: 'planning', createdAt: 1, updatedAt: 1, goal: 'case',
    planner: 'offline', actor: 'offline', harnessVersion: 'offline', activities: [],
    taskEnvironments: { profile: pin }, executionEnvironment: 'engine', fileTask: base.check.fileTask,
    comparisons: [base], attempts: [attempt], executionHistory: [item],
  }
  bindTrial(run, row, item)
  const inspect = inspectTrialExecution(run, [base], [attempt])
  const session = withPlannerResults({
    model: { baseUrl: '', model: 'offline', apiKey: 'fixture-credential' },
    finish: 'finish', isDone: () => false, signal: new AbortController().signal, instructions: '', context: {},
    tools: [inspect, ...['prepare_trial', 'propose_candidate', 'finish'].map(name => ({ ...inspect, name }))],
  })
  async function view(args: Record<string, unknown> = {}) {
    const result = await dispatchTool(session, { kind: 'tool', name: inspect.name, args: { execution, ...args } })
    assert.doesNotMatch(result.output, /private-/)
    assert.ok(!result.output.includes(binary.toString('base64')))
    assert.ok(!result.output.includes(Buffer.from(script).toString('base64')))
    return JSON.parse(result.output)
  }
  return { view, run, item, row, base, attempt, change, candidate,
    files: () => trialFiles(run, [base], [attempt], execution) }
}

function openFixture() {
  const result = fixture()
  const { run, item, row, base, candidate } = result
  for (const trial of [base, row]) trial.check.fileTask!.actorView = 'daily'
  candidate.artifacts = { '汇总/自选名字.txt': 'new bytes\r\n', 'image.dat': binary.toString('base64'), empty: '' }
  candidate.artifactEncodings = { 'image.dat': 'base64' }
  candidate.extraArtifactCount = 2
  candidate.artifactOmissions = { type: 1, size: 1 }
  item.input = taskInput(base.check)
  item.answerDigest = digest(candidate)
  bindTrial(run, row, item)
  return result
}

test('open submissions expose collected paths and omissions, fetching contents only on demand', async () => {
  const { row, view, files, candidate, item } = openFixture()
  const answer = publicTrialAnswer(row, 'candidate')!
  assert.equal(answer.collection?.open, true)
  assert.deepEqual(answer.collection.present, ['empty', 'image.dat', '汇总/自选名字.txt'])
  assert.equal(answer.extraArtifactCount, 2)
  assert.doesNotMatch(JSON.stringify(answer), /new bytes|private-/)
  const detail = await view({ view: 'files' })
  assert.deepEqual(detail.collection.omissions, { type: 1, size: 1 })
  assert.equal((await view({ file: 'artifacts/汇总/自选名字.txt' })).text, 'new bytes\r\n')
  assert.match((await view({ file: 'artifacts/image.dat' })).next, /diagnose_trial/)
  assert.deepEqual(files()['artifacts/image.dat'], binary)
  assert.equal(files()['artifacts/empty'].length, 0)
  delete candidate.artifacts
  delete candidate.artifactEncodings
  delete candidate.artifactOmissions
  delete candidate.extraArtifactCount
  item.answerDigest = digest(candidate)
  const unavailable = await view({ view: 'files' })
  assert.equal(unavailable.collection.unavailable, true)
  assert.deepEqual(unavailable.missing, [])
})

test('public originals survive storage and require a current, authorized and unambiguous execution', async t => {
  const { run, item, candidate } = openFixture()
  const records = new Records(join(tempDir(t), 'records.db'))
  records.claimNext = () => undefined
  const flow = new Workflow(makeRuntime(), records, makeEngines())
  const app = api(flow)
  t.after(async () => { await flow.close(); await app.close(); records.close() })
  run.stage = 'paused'
  records.put(run)
  const load = (path: string) => app.inject({ url: '/api/customization/runs/' + run.id +
    '/executions/' + execution + '/file?' + new URLSearchParams({ path }) })
  const data = await load('artifacts/image.dat')
  assert.equal(data.statusCode, 200, data.body)
  assert.deepEqual(data.rawPayload, binary)
  assert.equal(data.headers['x-harnessgrad-sha256'], sha256(binary))
  assert.equal(data.headers['x-harnessgrad-delivery-format'], 'artifact')
  assert.equal(data.headers['cache-control'], 'no-store')
  assert.equal((await load('artifacts/汇总/自选名字.txt')).body, 'new bytes\r\n')
  assert.equal((await load('artifacts/empty')).statusCode, 200)
  for (const path of ['artifacts/../image.dat', 'repo/app.js', 'inputs/info.txt', 'artifacts/plot.png', 'image.dat'])
    assert.equal((await load(path)).statusCode, 404)
  candidate.artifacts!['empty'] = 'changed'
  records.put(run)
  assert.equal((await load('artifacts/image.dat')).statusCode, 404)
  candidate.artifacts!['empty'] = ''
  const privateRow: Comparison = { ...run.comparisons![0], kind: 'validation', executionIds: { [item.side]: execution } }
  records.put({ ...run, comparisons: [...run.comparisons!, privateRow] })
  assert.equal((await load('artifacts/image.dat')).statusCode, 404)
  run.materialGroups = [{
    id: 'development-inputs', label: 'Public trial', purpose: 'development',
    mandatory: false, allowOutboundSearch: false, allowDistribution: false, caseCount: 1, revokedAt: 3,
  }]
  records.put(run)
  assert.equal((await load('artifacts/image.dat')).statusCode, 404)
})

test('answer returns only the verified public reply, including an empty reply', async () => {
  const { view, candidate, item } = fixture()
  const read = () => view({ view: 'answer' })
  assert.deepEqual(await read(), { execution, submission: 'verified', output: 'done' })
  await assert.rejects(view({ view: 'answer', call: 1 }), /混用/)
  await assert.rejects(view({ view: 'answer', file: 'repo/app.js' }), /混用/)
  candidate.output = ''
  await assert.rejects(read(), /公开答卷/)
  item.answerDigest = digest(candidate)
  assert.deepEqual(await read(), { execution, submission: 'verified', output: '' })
  candidate.output = 'Authorization: Bearer secret-token-123456'
  item.answerDigest = digest(candidate)
  await assert.rejects(read(), /受保护/)
  item.status = 'interrupted'
  item.late = { ...candidate, output: 'late' }
  await assert.rejects(read(), /公开答卷/)
})

test('model sees ordered cross-component operations, a business rejection, checks and addressable files', async () => {
  const { view, run, item, files, row } = fixture()
  const original = structuredClone(run)
  const detail = await view()
  assert.equal(detail.submission, 'verified')
  assert.deepEqual(detail.service, {
    calls: [{ method: 'POST', path: '/save', status: 403 }],
    browser: { actions: [{ action: 'click', button: 1, label: 'Save', call: 1 }] },
  })
  const summary = publicTrialAnswer(row, 'candidate')!
  assert.doesNotMatch(JSON.stringify(summary), /private-/)
  assert.deepEqual(Object.keys(summary.artifacts!), ['plot.png'])
  assert.equal(summary.extraArtifactCount, 1)
  assert.deepEqual(summary.collection?.present, ['plot.png'])
  assert.deepEqual(summary.collection?.missing, ['report.txt'])
  assert.equal(summary.collection?.extra, 1)
  assert.doesNotMatch(JSON.stringify(summary.collection), /other\.txt|private-/)
  assert.equal(detail.extraArtifactCount, 1)
  assert.equal(detail.operationSource, 'submission')
  assert.equal(detail.order, 'complete')
  assert.deepEqual(detail.operations, [
    { tool: 'auth.observe', sequence: 1, ok: true, facts: { httpStatus: 200 } },
    { tool: 'site.click', sequence: 2, durationMs: 0, ok: true, facts: {
      httpStatus: 403, path: '/confirm', effect: 'rejected', reason: 'http_rejected', recovery: ['observe'],
    } },
  ])
  assert.deepEqual((await view({ operation: 2 })).operation, detail.operations[1])
  assert.deepEqual(detail.taskEnvironment.components[0].checks, { total: 3, executed: 3, failed: 2 })
  assert.deepEqual(detail.taskEnvironment.components[0].measurements, { requests: 2, blocked: 0, total: 3, passed: 1 })
  assert.deepEqual(await view({ view: 'operations' }), {
    execution, order: 'complete', operationSource: 'submission', operations: detail.operations,
    service: detail.service, taskEnvironment: detail.taskEnvironment, audit: detail.audit,
  })
  assert.equal(detail.audit.reason, 'unverified')
  assert.ok(detail.audit.events.every((event: { seq: number }) => event.seq === 0))
  assert.deepEqual((await view({ view: 'files' })).manifest, detail.manifest)
  assert.equal((await view({ view: 'files' })).operations, undefined)
  assert.deepEqual(detail.taskEnvironment.components[1].checks, { total: 7, executed: 7, failed: 0 })
  assert.deepEqual(detail.missing, ['report.txt'])
  assert.deepEqual(detail.manifest, [
    { path: 'artifacts/plot.png', source: 'artifact', kind: 'file', binary: true, bytes: binary.length, sha256: sha256(binary) },
    { path: 'repo/app.js', source: 'repository', kind: 'modify', binary: false, bytes: script.length, sha256: sha256(script) },
    { path: 'repo/old.js', source: 'repository', kind: 'delete' },
  ])
  assert.deepEqual(detail.manifest, publicTrialSubmission(run, item)?.manifest)
  assert.equal((await view({ file: 'repo/app.js' })).text, script)
  assert.equal((await view({ file: 'repo/old.js' })).text, undefined)
  assert.match((await view({ file: 'artifacts/plot.png' })).next, /diagnose_trial/)
  assert.deepEqual((await view({ artifact: 'plot.png' })).artifacts['plot.png'],
    { binary: true, bytes: binary.length, contentOmitted: true })
  assert.deepEqual(files(), { 'repo/app.js': Buffer.from(script), 'artifacts/plot.png': binary })
  files()['repo/app.js'].fill(0)
  assert.equal(files()['repo/app.js'].toString(), script)
  await assert.rejects(view({ file: 'repo/../app.js' }), /完整路径/)
  await assert.rejects(view({ file: 'artifacts/other.txt' }), /完整路径/)
  await assert.rejects(view({ file: 'repo/app.js', operation: 1 }), /分别/)
  assert.deepEqual(run, original)
})

test('missing, repeated or invalid sequence numbers never imply a valid chronology', async () => {
  const { candidate, item, view } = fixture()
  const report = candidate.environment!
  for (const sequence of [undefined, 1, -1, 2.1, 8]) {
    report.components[0].calls[0].sequence = sequence
    assert.equal(taskOperations(report).order, 'unavailable')
  }
  report.components[0].calls[0].sequence = 1
  item.answerDigest = digest(candidate)
  await assert.rejects(view({ operation: 1 }), /唯一/)
  report.components[1].details!.checks = { total: 1, executed: 2, failed: 3 }
  assert.equal(publicTaskReport(report).components[1].checks, undefined)
})

test('unfinished trials show only observations from their own operation, never unconfirmed files', async () => {
  const { run, item, view, files } = fixture()
  item.status = 'interrupted'
  item.operationId = 'answer-public'
  item.unconfirmed = { artifacts: { 'report.txt': 'private-incomplete' } }
  const operation = { sequence: 1, ok: false, durationMs: 168, facts: { effect: 'unknown' as const, reason: 'response_lost' } }
  run.activities.push(
    { at: 1, role: 'service', text: 'private-detail', trace: { parentId: 'answer-private', tool: 'private-op', operation } },
    { at: 2, role: 'service', text: 'private-body', trace: { parentId: 'answer-public', tool: 'site.submit', operation } },
  )
  const detail = await view()
  assert.equal(detail.submission, 'not_submitted')
  assert.equal(detail.manifest, undefined)
  assert.equal(detail.operationSource, 'activity')
  assert.deepEqual(detail.operations, [{ ...operation, tool: 'site.submit' }])
  assert.equal((await view({ operation: 1 })).operation.facts.effect, 'unknown')
  assert.throws(files, /公开试用/)
})

test('public submissions follow the case environment lock, including an additional task with a different profile', async () => {
  for (const main of [undefined, 'other']) {
    const { view, run, files, base, row, item } = fixture()
    run.fileTask = main ? { environment: main, inputs: {}, outputs: {} } : undefined
    run.taskEnvironments = { profile: pin, other: sha256('other') }
    assert.equal((await view({ view: 'files' })).submission, 'verified')
    assert.deepEqual(files()['repo/app.js'], Buffer.from(script))
    run.taskEnvironments.profile = sha256('new profile version')
    assert.throws(files, /公开试用/)
    delete run.taskEnvironments.profile
    assert.throws(files, /公开试用/)
    run.taskEnvironments.profile = pin
    base.source = row.source = 'agent'
    bindTrial(run, row, item)
    assert.throws(files, /公开试用/)
  }
})

test('a peer observation has a readable submission but no grade or fallback to another case', async () => {
  const { run, base, view, row, item, attempt } = fixture()
  for (const record of [base, row]) {
    record.source = 'reviewer'
    record.observeOnly = true
    record.check.fileTask!.outputs = {}
  }
  item.input = taskInput(row.check)
  bindTrial(run, row, item)
  assert.equal((await view({ view: 'answer' })).output, 'done')
  assert.equal(trialOutcomes(run)[0].grade, 'ungraded')
  row.candidateVerdict = { status: 'pass', reason: 'No grading contract' }
  assert.equal(publicTrialSubmission(run, item), undefined)
  delete row.candidateVerdict
  const other = { ...structuredClone(row), executionIds: {} }
  other.check.purpose = 'Previous contract'
  attempt.comparisons!.unshift(other)
  assert.equal(publicTrialSubmission(run, item)?.submitted, row.candidate)
  other.check = structuredClone(row.check)
  assert.equal(publicTrialSubmission(run, item), undefined)
})

test('a private, stale or mismatched receipt cannot authorize the text reader or a diagnostic mount', async () => {
  for (const invalidate of [
    ({ row }) => { row.kind = 'validation' },
    ({ row }) => { row.check.prompt = 'changed' },
    ({ row, run }) => { run.comparisons!.push({ ...row, kind: 'validation' }) },
    ({ item }) => { item.revision++ },
    ({ item }) => { item.input = 'wrong' },
    ({ item }) => { item.side = 'original' },
    ({ item }) => { item.scope = 'ablation' },
    ({ item }) => { item.taskEnvironment = 'changed' },
    ({ item }) => { item.environment = 'wrong' },
    ({ item, run }) => { run.executionHistory!.push({ ...item }) },
    ({ item, run }) => { run.executionHistory = [structuredClone(item), { ...item, scope: 'validation' }] },
    ({ candidate }) => { candidate.output = 'different answer' },
  ] satisfies ((example: ReturnType<typeof fixture>) => void)[]) {
    const example = fixture()
    invalidate(example)
    assert.throws(example.files, /公开试用/)
    await assert.rejects(example.view({ file: 'repo/app.js' }), /完整路径|有效的执行编号/)
  }
})

test('validate paths, content hashes and encoding even with a matching overall answer digest', async () => {
  for (const invalidate of [
    ({ change }) => { change.path = '../private' },
    ({ change }) => { change.path = '/host' },
    ({ change }) => { change.path = '.env' },
    ({ change }) => { change.path = 'old.js' },
    ({ change }) => { change.sha256 = sha256('other bytes') },
    ({ change }) => { change.mode = '120000' },
    ({ change }) => { change.base64 += '\n' },
    ({ candidate }) => { candidate.artifacts!['plot.png'] += '\n' },
    ({ candidate }) => { delete candidate.artifactEncodings },
  ] satisfies ((example: ReturnType<typeof fixture>) => void)[]) {
    const example = fixture()
    invalidate(example)
    example.item.answerDigest = digest(example.candidate)
    assert.throws(example.files, /公开试用/)
    const detail = await example.view()
    assert.equal(detail.submission, 'unverified')
    assert.equal(detail.manifest, undefined)
    assert.equal(detail.taskEnvironment, undefined)
  }
})

test('a selected public repeat retains its own submission, never a private repeat or a displaced candidate', () => {
  const { base, attempt, row, files, run } = fixture()
  attempt.comparisons = [structuredClone(base), row]
  assert.throws(files, /公开试用/)
  base.repetitions = [structuredClone(row)]
  assert.deepEqual(files()['repo/app.js'], Buffer.from(script))
  base.repetitions[0].check.prompt = 'wrong'
  assert.throws(files, /公开试用/)
  base.repetitions[0].check = structuredClone(base.check)
  run.comparisons!.push({ ...base, kind: 'validation' })
  assert.throws(files, /公开试用/)
})

test('a complete environment receipt must belong to the selected attempt and measured version', () => {
  const { item, files } = fixture()
  const receipt = {
    attemptId: execution, operationId: execution, version: item.version, complete: true, cleanupPending: false,
    requestDigest: 'request', evidenceDigest: 'evidence', sessionId: 'session',
  }
  item.receipt = receipt
  assert.deepEqual(files()['repo/app.js'], Buffer.from(script))
  for (const change of [{ complete: false }, { attemptId: 'other' }, { version: 'other' }]) {
    item.receipt = { ...receipt, ...change }
    assert.throws(files, /公开试用/)
  }
})

test('job outcomes bind the measured candidate and distinguish grading from component execution', async t => {
  const { run, row, candidate, item } = fixture()
  candidate.executions = [{ kind: 'python', component: 'demo', entry: 'run.py', status: 'succeeded' }]
  item.answerDigest = digest(candidate)
  row.candidateVerdict = { status: 'uncertain', reason: 'Only the inventory was checked' }
  run.selectedAttempt = 2
  run.attempts!.push({ skills: [], reason: 'other version', changes: [], comparisons: [
    { ...row, executionIds: {}, candidateVerdict: { status: 'pass', reason: 'different grade' } },
  ] })
  run.trialJobs = [{ id: 'job', stepId: 'step', tool: 'propose_candidate', startedAt: 1,
    endedAt: 5, status: 'completed', executions: [item.id] }]
  const tools = trialJobs(run, t.signal, () => {}).tools
  for (const tool of tools.slice(0, 2)) {
    const result = await tool.execute({ id: 'job' }) as { job: { outcomes: unknown[] } }
    assert.deepEqual(result.job.outcomes, [{ example: 1, source: 'user', candidate: 1, execution: item.id,
      timeSource: 'measured', traceCapture: 'unavailable',
      status: 'completed', durationMs: candidate.durationMs, grade: 'uncertain',
      reason: row.candidateVerdict.reason, calls: candidate.executions }])
  }
  row.kind = 'validation'
  assert.doesNotMatch(JSON.stringify(await tools[0].execute({ id: 'job' })), /Only the inventory|run\.py|different grade/)
})

test('job progress and retries cannot refer to a private answer or an ambiguous operation', async () => {
  const { run, item, view } = fixture()
  item.operationId = 'span'
  item.status = 'interrupted'
  item.retryOf = 'private-case'
  const hidden = { ...item, id: 'private-case', scope: 'validation' as const }
  run.executionHistory!.push(hidden)
  run.activities.push({
    at: 3, role: 'service', text: 'private', trace: {
      work: 'answer', stepId: 'step', parentId: 'span', state: 'completed', tool: 'private-tool',
      operation: { sequence: 1, ok: true, durationMs: 0 },
    },
  })
  run.trialJobs = [{
    id: 'job', stepId: 'step', tool: 'prepare_trial', startedAt: 1, endedAt: 5,
    status: 'interrupted', executions: [item.id, hidden.id],
  }]
  const tools = trialJobs(run, new AbortController().signal, () => {}).tools
  const inspect = tools.find(tool => tool.name === 'inspect_trial_job')!
  const status = await inspect.execute({ id: 'job' })
  assert.doesNotMatch(JSON.stringify(status), /private-/)
  assert.match(JSON.stringify(status), /public-candidate/)
  const detail = await view()
  assert.equal(detail.retryOf, undefined)
  assert.equal(detail.operationSource, 'unavailable')
  const list = await inspectTrialExecution(run, [], []).execute({})
  assert.doesNotMatch(JSON.stringify(list), /private-/)
})

test('task context binds actual tools and returned control state without page content or reference data', async () => {
  const { view, candidate, item } = fixture()
  const site = candidate.environment!.components[0]
  site.offered = ['observe', 'fill']
  site.guide = { tools: { observe: 'read controls', unexpected: 'private-hidden' } }
  Object.assign(site.calls[0].facts!, { target: 8, controls: [
    { id: 14, enabled: true, writable: false, value: 'private-form', label: 'private-page' },
  ] })
  item.answerDigest = digest(candidate)
  const result = await view({ view: 'context' })
  assert.deepEqual(result.components[0].tools, ['observe', 'fill'])
  assert.deepEqual(result.components[0].hints, { observe: 'read controls' })
  assert.deepEqual(result.operations[1].facts.controls, [{ id: 14, enabled: true, writable: false }])
  assert.equal(result.operations[1].facts.target, 8)
  assert.deepEqual(result.inputs, ['info.txt'])
})

test('explicit diagnostic replay preserves binary inputs, checks protected values and binds a historical input digest', () => {
  const { run, base, row, attempt, item } = fixture()
  const task = base.check.fileTask!
  task.inputs = { 'image.png': binary.toString('base64') }
  task.encodings!['image.png'] = 'base64'
  row.check = structuredClone(base.check)
  item.input = taskInput(base.check)
  bindTrial(run, row, item)
  const read = () => trialFiles(run, [base], [attempt], execution, true)
  assert.deepEqual(read()['inputs/image.png'], binary)
  task.inputs['image.png'] = Buffer.from('{"api_key":"sk_live_abc123def456"}').toString('base64')
  row.check = structuredClone(base.check)
  assert.throws(read, /摘要/)
  item.input = taskInput(base.check)
  bindTrial(run, row, item)
  assert.throws(read, /受保护/)
})

test('a progress cursor wakes on new operations and completed jobs recover public receipts without rerunning', async () => {
  const { run, item } = fixture()
  const signal = new AbortController().signal
  const jobs = trialJobs(run, signal, () => {})
  const step: AgentStep = { id: 'step', tool: 'prepare_trial', startedAt: 1, summary: 'trial' }
  const progress = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<void>()
  await jobs.start(step, { background: true }, async () => {
    attachTrialExecution(item)
    await progress.promise
    trialProgress()
    await finish.promise
    step.outcome = 'done'
    return { planned: true }
  })
  const id = run.trialJobs![0].id
  const wait = jobs.tools.find(t => t.name === 'wait_trial_job')!
  const change = wait.execute({ id, after: 0 })
  progress.resolve()
  assert.match(JSON.stringify(await change), /"cursor":1/)
  assert.equal(run.trialJobs![0].status, 'running')
  assert.match(JSON.stringify(await wait.execute({ id, after: 0 })), /"cursor":1/)
  assert.match(JSON.stringify(await wait.execute({ id, after: 2 })), /error/)
  finish.resolve()
  assert.match(JSON.stringify(await wait.execute({ id })), /planned/)
  await jobs.close()
  const resumed = trialJobs(structuredClone(run), signal, () => {})
  const read = await resumed.tools.find(t => t.name === 'wait_trial_job')!.execute({ id })
  assert.deepEqual((read as { receipts: unknown }).receipts, [
    { execution: item.id, status: 'completed', side: 'candidate', task: item.task },
  ])
  await resumed.close()
})

test('concurrent public progress associates the last activity with its actual execution', async t => {
  const { run, item } = fixture()
  item.status = 'running'
  item.operationId = 'first-span'
  const second = { ...item, id: 'other', operationId: 'second-span' }
  run.executionHistory!.push(second)
  run.activities.push({
    at: 3, role: 'candidate', text: 'first execution', trace: {
      work: 'answer', stepId: 'step', parentId: 'first-span', state: 'completed', tool: 'open', caseNo: 1,
      operation: { sequence: 1, ok: true, durationMs: 0 },
    },
  })
  run.trialJobs = [{
    id: 'job', stepId: 'step', tool: 'check_candidate', startedAt: 1, status: 'running', executions: [item.id, second.id],
  }]
  const inspect = trialJobs(run, t.signal, () => {}).tools.find(tool => tool.name === 'inspect_trial_job')!
  const { job } = JSON.parse(JSON.stringify(await inspect.execute({ id: 'job' })))
  assert.equal(job.progress.execution, item.id)
  assert.deepEqual(job.progress.running, [item.id, second.id])
  assert.equal(job.progress.operationCount, 1)
})
