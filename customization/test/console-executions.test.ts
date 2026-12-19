import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Activity, AgentStep, Answer, Comparison, Run } from '../contract.ts'
import { configuration } from '../src/config.ts'
import { consoleSnapshot } from '../src/console-snapshot.ts'
import { inspectTrialExecution } from '../src/diagnosis.ts'
import { sha256 } from '../src/environments/store.ts'
import { digest, taskInput } from '../src/execution.ts'
import type { Execution } from '../src/project-contract.ts'
import { recordStep } from '../src/step-observation.ts'

const runtime = configuration({})
const profile = sha256('workspace')
function fixture() {
  const bytes = Buffer.from('const count = 1')
  const change = {
    kind: 'add', path: 'app.js', mode: '100644', sha256: sha256(bytes), base64: bytes.toString('base64'),
  }
  const original: Answer = {
    output: 'Here', durationMs: 12, skillRead: null, artifacts: { 'result.txt': 'ready' },
    environment: { id: 'workspace', digest: profile, components: [
      { id: 'code', type: 'repository', status: 'pass', reason: 'Verified', calls: [],
        details: { changes: [{ ...change, stdin: 'private-input' }],
          checks: { total: 2, executed: 2, failed: 0, test: 'private-test' } } },
      { id: 'site', type: 'web', status: 'fail', reason: 'Rejected',
        details: { passed: 1, requests: 2, headers: 'private-header', blocked: 'private-value' },
        calls: [
          { tool: 'observe', sequence: 1, ok: true, digest: sha256('observe'),
            facts: { path: '/log?private-key', reason: 'private-reason', recovery: ['private-action?'] } },
          { tool: 'save', sequence: 2, ok: true, durationMs: 0, digest: sha256('save'),
            facts: { effect: 'rejected', path: '/submit', httpStatus: 403, reason: 'http_rejected', recovery: ['observe'] } },
        ] },
    ] },
  }
  const row: Comparison = {
    kind: 'development', source: 'user', executionIds: { original: 'answer' }, original,
    check: { label: 'Save', purpose: 'Save', match: 'exact', prompt: 'Save', expected: '',
      fileTask: { inputs: {}, outputs: {}, environment: 'workspace', deliverables: ['result.txt', 'missing.csv'] } },
  }
  const entry: Execution = {
    id: 'answer', operationId: 'public-span', scope: 'development', side: 'original', revision: 1,
    at: 100, version: 'v1', task: 'Save', input: taskInput(row.check), environment: 'fixture', components: 'fixture',
    taskEnvironment: profile, answerDigest: digest(original), status: 'completed',
  }
  const run: Run = {
    id: 'run', title: 'Trial', mode: 'offline', createdAt: 1, updatedAt: 200, stage: 'comparing', goal: 'Save',
    actor: 'offline', planner: 'offline', harnessVersion: 'test', activities: [], fileTask: row.check.fileTask,
    original, comparisons: [row], taskEnvironments: { workspace: profile }, executionHistory: [entry],
    trialJobs: [{ id: 'background', tool: 'prepare_trial', status: 'running', startedAt: 2, stepId: 'step',
      executions: ['answer', 'private-entry'] }],
  }
  return { run, row, entry, change, original }
}

test('Console and the execution inspector expose the same receipt-bound facts and no provider payloads', async () => {
  const { run, row, entry, change } = fixture()
  const before = structuredClone(run)
  const inspector = inspectTrialExecution(run, [row], [])
  const { manifest, missing, taskEnvironment } = await inspector.execute({ execution: entry.id }) as Record<string, unknown>
  const snapshot = consoleSnapshot(run, runtime)
  const evidence = snapshot.executionHistory![0].trialEvidence
  const context = await inspector.execute({ execution: entry.id, view: 'context' }) as Record<string, unknown>
  const { task, inputs, outputs, components, localResponses, scope } = context
  assert.match(String(task), /^Save/)
  assert.deepEqual(outputs, ['result.txt', 'missing.csv'])
  assert.deepEqual(evidence, {
    manifest, missing, taskEnvironment, context: { task, inputs, outputs, components, localResponses, scope },
  })
  assert.deepEqual(evidence?.manifest.map(item => item.path), ['artifacts/result.txt', 'repo/app.js'])
  assert.deepEqual(evidence?.missing, ['missing.csv'])
  assert.doesNotMatch(JSON.stringify(evidence), /base64|digest|changes|details|private-/)
  assert.deepEqual(snapshot.trialJobs![0].executions, [entry.id])
  for (const answer of [snapshot.original!, snapshot.comparisons![0].original!]) {
    const [repo, site] = answer.environment!.components
    assert.deepEqual(repo.details, { changes: [change] })
    assert.equal(site.details, undefined)
    assert.deepEqual(evidence?.taskEnvironment?.components[1].measurements, { passed: 1, requests: 2 })
    assert.equal(site.calls[0].facts, undefined)
    assert.deepEqual(site.calls[1].facts, evidence?.taskEnvironment?.components[1].calls[1].facts)
    assert.equal(site.calls[1].durationMs, 0)
  }
  assert.doesNotMatch(JSON.stringify(snapshot), /private-/)
  assert.deepEqual(run, before)
  entry.answerDigest = 'tampered'
  assert.equal(consoleSnapshot(run, runtime).executionHistory![0].trialEvidence, undefined)
  assert.equal(consoleSnapshot(run, runtime).executionHistory![0].trialSubmission, 'unverified')
})

test('local service evidence and legacy extras use the same public boundary in case, alias and receipt', async () => {
  const { run, row, original, entry } = fixture()
  const action = { action: 'click' as const, button: 1, label: 'Save', call: 1, pageDigest: sha256('page'), form: 'private-form' }
  const call = { method: 'POST' as const, path: '/cart', status: 409, token: 'private-token' }
  original.service = { calls: [call], browser: { chromium: '123', driver: '4', actions: [action] } }
  original.artifacts!['private-extra.txt'] = 'private-extra'
  entry.answerDigest = digest(original)
  const snapshot = consoleSnapshot(run, runtime)
  const detail = await inspectTrialExecution(run, [row], []).execute({ execution: entry.id }) as Record<string, unknown>
  const receipt = snapshot.executionHistory![0]
  assert.equal(receipt.trialSubmission, 'verified')
  assert.deepEqual(receipt.trialEvidence?.service, detail.service)
  assert.equal(receipt.trialEvidence?.extraArtifactCount, 1)
  assert.doesNotMatch(JSON.stringify(receipt), /pageDigest|driver|chromium|private-/)
  assert.doesNotMatch(JSON.stringify(snapshot), /private-/)
  assert.equal(snapshot.original?.service?.browser?.actions[0].pageDigest, action.pageDigest)
  assert.equal(snapshot.comparisons![0].original?.extraArtifactCount, 1)
})

test('corrupt changes do not authorize partial downloads or a diagnostic file manifest', () => {
  const { run, original, entry } = fixture()
  for (const file of [
    { path: '.env', kind: 'delete' },
    { path: 'other.js', kind: 'add', mode: '100644', base64: 'YQ==', sha256: 'wrong' },
  ]) {
    const changes = original.environment!.components[0].details!.changes as unknown[]
    changes.push(file)
    entry.answerDigest = digest(original)
    const snapshot = consoleSnapshot(run, runtime)
    assert.equal(snapshot.original!.environment!.components[0].details?.changes, undefined)
    assert.equal(snapshot.executionHistory![0].trialEvidence, undefined)
    changes.pop()
  }
})

test('an interrupted attempt exposes observations only from its own current public answer span', async () => {
  const { run, row, entry } = fixture()
  delete row.original
  delete run.original
  entry.status = 'interrupted'
  entry.unconfirmed = { artifacts: { 'result.txt': 'private-file' } }
  const event = (parentId: string, tool: string): Activity => ({
    at: 200, role: 'original', text: tool, trace: {
      parentId, tool, stepId: 'step', work: 'answer', state: 'failed',
      operation: { sequence: 1, ok: false, durationMs: 4,
        facts: { effect: 'unknown', reason: 'response_lost', path: '/foo?private-param' } },
    },
  })
  run.executionHistory!.push(
    { ...entry, id: 'private-entry', operationId: 'holdout', scope: 'validation' },
    { ...entry, id: 'private-stale', operationId: 'obsolete', revision: 2 },
  )
  run.activities = [event('holdout', 'private-validation.click'), event('public-span', 'site.save'),
    event('obsolete', 'private-old.save'), event('unlinked', 'private-other.save')]
  const snapshot = consoleSnapshot(run, runtime)
  const item = snapshot.executionHistory![0]
  assert.equal(item.trialEvidence, undefined)
  assert.equal(snapshot.activities.length, run.activities.length)
  assert.equal(snapshot.activities.filter(a => a.trace?.operation).length, 1)
  const result = await inspectTrialExecution(run, [row], []).execute({ execution: entry.id }) as Record<string, unknown>
  assert.deepEqual(item.trialOperations, result.operations)
  assert.deepEqual(item.trialOperations?.map(c => c.tool), ['site.save'])
  assert.doesNotMatch(JSON.stringify(snapshot), /private-/)
  run.executionHistory![1].operationId = 'public-span'
  const ambiguous = consoleSnapshot(run, runtime)
  assert.equal(ambiguous.executionHistory![0].trialOperations, undefined)
  assert.ok(ambiguous.activities.every(event => !event.trace?.operation))
})

test('sealed cases, including aliases and execution links, stay hidden after release', () => {
  const { run, row, entry, original } = fixture()
  row.kind = 'validation'
  row.seal = { binding: 'private-binding', risks: [], durations: {} }
  entry.scope = 'validation'
  run.stage = 'ready'
  run.attempts = [{ answer: original, comparisons: [row], reason: 'Implement', changes: [], skills: [] }]
  const snapshot = consoleSnapshot(run, runtime)
  assert.equal(snapshot.original, undefined)
  assert.equal(snapshot.attempts![0].answer, undefined)
  assert.deepEqual(snapshot.executionHistory, [])
  assert.deepEqual(snapshot.trialJobs![0].executions, [])
  assert.doesNotMatch(JSON.stringify(snapshot), /private-|http_rejected|app\.js|base64/)
})

test('monitor and diagnosis steps store public references without retaining tool output or code', () => {
  const { run, entry } = fixture()
  for (const tool of ['inspect_trial_job', 'wait_trial_job', 'cancel_trial_job']) {
    const step: AgentStep = { tool, summary: tool, startedAt: 1 }
    recordStep(step, run, '', {}, { job: { id: 'background' }, result: { answer: 'private-answer' } })
    assert.equal(step.trialJobId, 'background')
    assert.doesNotMatch(JSON.stringify(step), /private-/)
  }
  for (const tool of ['inspect_trial_execution', 'diagnose_trial']) {
    const step: AgentStep = { tool, summary: tool, startedAt: 1 }
    recordStep(step, run, '', { code: 'private-code' }, { execution: entry.id, ok: true, stdout: 'private-output' })
    assert.equal(step.trialExecution, entry.id)
    assert.doesNotMatch(JSON.stringify(step), /private-/)
  }
})
