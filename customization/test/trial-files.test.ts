import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Answer, Attempt, Comparison, Run } from '../contract.ts'
import { inspectTrialExecution } from '../src/diagnosis.ts'
import { sha256 } from '../src/environments/store.ts'
import { digest, taskInput } from '../src/execution.ts'
import { withPlannerResults } from '../src/planner-tools.ts'
import type { Execution } from '../src/project-contract.ts'
import { dispatchTool } from '../src/session-tools.ts'
import { publicTaskReport, publicTrialAnswer, taskOperations } from '../src/task-environment-context.ts'
import { trialJobs } from '../src/trial-jobs.ts'
import { publicTrialSubmission, trialFiles } from '../src/trial-files.ts'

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
    kind: 'development', source: 'user',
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
  })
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

test('a private, stale or mismatched receipt cannot authorize the text reader or a diagnostic mount', async () => {
  for (const invalidate of [
    ({ row }) => { row.sealed = true },
    ({ row }) => { row.kind = 'validation' },
    ({ row }) => { row.check.prompt = 'changed' },
    ({ row, run }) => { run.comparisons!.push({ ...row, kind: 'validation', sealed: true }) },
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
  run.comparisons!.push({ ...base, kind: 'validation', sealed: true })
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
