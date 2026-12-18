import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import type { Comparison, Run } from '../contract.ts'
import { digest, taskInput } from '../src/execution.ts'
import { plannerCompaction } from '../src/planner-compaction.ts'
import { resumeProjection } from '../src/planner-checkpoint.ts'
import { modelJSON } from '../src/planner-data.ts'
import { withPlannerResults } from '../src/planner-tools.ts'
import { Records } from '../src/records.ts'
import { dispatchTool, type SessionInput } from '../src/session-tools.ts'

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
    kind: 'development', source: 'user',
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
    validation: { prompt: hidden }, comparisons: [row],
  }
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
  function start(owner = run, overrides: Partial<SessionInput> = {}) {
    const input: SessionInput = {
      signal: new AbortController().signal, model, instructions: 'offline', context: {}, finish: 'finish',
      isDone: () => false,
      tools: Object.keys(values).map(name => ({
        name, description: name, parameters: { type: 'object' },
        async execute() { calls++; return values[name] },
      })),
      ...overrides,
    }
    return withPlannerResults({ ...input, ...resumeProjection(owner, 'author', input, records) })
  }
  return {
    run, values, path, start, calls: () => calls,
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

test('reopening SQLite preserves the original public handle and call order, without repeating a trial', async t => {
  const f = fixture(t)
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
    { conversation: { revision: 2, messages: [] } }, { rounds: [{ comparisons: [] } as never] },
    { executionHistory: [] },
  ]) await denied(f.start({ ...owner, ...patch }))
  await denied(f.start(owner, { model: { ...model, baseUrl: 'https://other.invalid' } }))
  await denied(f.start(owner, { model: { ...model, apiKey: '公开内容公开内容' } }))
  const review = withPlannerResults({
    ...resumed, finish: 'submit_assessment',
    tools: ['submit_assessment', 'add_conditions', 'plan_cases', 'diagnose_trial'].map(name => ({
      name, description: name, parameters: {}, execute: async () => null,
    })),
  })
  await denied(review)
  delete f.values.diagnose_trial
  await denied(f.start(owner))
  const row = owner.comparisons![0]
  row.sealed = true
  await denied(resumed)
  delete row.sealed
  row.original!.output = 'changed'
  await denied(resumed)
  row.original!.output = 'output'
  owner.executionHistory![0].scope = 'validation'
  await denied(resumed)
  owner.executionHistory![0].scope = 'development'
  assert.ok((await read(resumed)).content)
  owner.validation = { prompt: tail }
  await denied(resumed)
  owner.validation = undefined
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
    check_candidate: { text: hidden + large },
    analyze_python: { stdout: 'password=fixture-only-' + large },
    add_probe: { text: model.apiKey + large },
    compare_without: { reasoning_content: 'private reasoning' },
  })
  const session = f.start()
  const { resultRef } = await call(session, 'diagnose_trial', { raw: 'never-save-argument' })
  for (const name of ['read_knowledge', 'inspect_trial_job', 'wait_trial_job', 'check_candidate', 'analyze_python'])
    await call(session, name)
  await assert.rejects(call(session, 'add_probe'), /不适合/)
  await assert.rejects(call(session, 'compare_without'), /不适合/)
  const db = new DatabaseSync(f.path)
  try {
    const stored = db.prepare('SELECT * FROM planner_results').all()
    assert.equal(stored.length, 1)
    assert.equal(stored[0].body, modelJSON(f.values.diagnose_trial))
    assert.doesNotMatch(JSON.stringify(stored), /private|never-save-argument|ZmFrZQ|password|fixture-credential|revocable/)
    db.prepare('UPDATE planner_results SET body=?').run(JSON.stringify({ answer: large + 'altered' }))
  } finally {
    db.close()
  }
  const next = f.start(f.restart())
  assert.ok((await call(next, 'read_tool_result', { resultRef })).error)
  assert.deepEqual((await call(next, 'read_session_history')).items, [])
})

test('schema 8 upgrades without inventing observations from private run snapshots', async t => {
  const f = fixture(t)
  const db = new DatabaseSync(f.path)
  try {
    db.exec('DROP TABLE planner_results; PRAGMA user_version=8')
  } finally {
    db.close()
  }
  const owner = f.restart()
  assert.deepEqual(owner.validation, f.run.validation)
  assert.deepEqual(owner.executionHistory, f.run.executionHistory)
  const session = f.start(owner)
  assert.deepEqual((await call(session, 'read_session_history')).items, [])
  const { resultRef } = await call(session, 'diagnose_trial')
  const next = f.start(f.restart())
  assert.ok((await call(next, 'read_tool_result', { resultRef, find: tail })).content)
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
    let text = ''
    state.extension({
      on(_, compact) {
        const output = compact({ preparation: { firstKeptEntryId: 'keep', tokensBefore: 8000 } })
        text = (output as { compaction: { summary: string } }).compaction.summary
      },
    })
    return JSON.parse(text)
  }
  const author = summary('finish')
  assert.deepEqual(author.latestResults, { prepare_trial: { job }, download_source: { job: research } })
  assert.match(author.instructions, /inspect_trial_job/)
  assert.match(author.instructions, /list_research_jobs/)
  const review = summary('submit_assessment')
  assert.deepEqual(review.latestResults, { analyze_python: { job: privateJob } })
  assert.doesNotMatch(review.instructions, /inspect_trial_job/)
})
