import { refused } from '../src/tool-operations.ts'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import type { AgentStep, Run } from '../contract.ts'
import { argumentDigest, batchOwner, stepState, type Route } from '../src/planner-batches.ts'
import { resumeProjection } from '../src/planner-checkpoint.ts'
import { withPlannerResults } from '../src/planner-tools.ts'
import { Records } from '../src/records.ts'
import { dispatchTool, type SessionInput } from '../src/session-tools.ts'
import { trialJobs } from '../src/trial-jobs.ts'

test('only a job envelope can gate the next step and measurement scores do not change execution status', () => {
  const job = { id: crypto.randomUUID() }
  for (const status of ['failed', 'interrupted', 'cancelled', 'error']) {
    assert.equal(stepState({ job: { ...job, status } }, true).state, 'failed')
    assert.equal(stepState({ job: { ...job, status } }, false).state, 'completed')
  }
  assert.equal(stepState({ job: { ...job, status: 'completed' }, result: { error: 'failed' } }, true).state, 'failed')
  assert.equal(stepState({ job: { ...job, status: 'running' } }, true).state, 'waiting')
  assert.equal(stepState({ job: { ...job, status: 'completed' }, result: { verdict: { status: 'fail' }, score: 0 } }, true).state, 'completed')
})

test('an unpolled job’s verified refusal survives restart and a batch resumes without redoing earlier trials', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'hg-job-batch-'))
  const file = join(dir, 'batch.sqlite')
  let db = new Records(file)
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }) })
  let run: Run = {
    id: crypto.randomUUID(), title: 'batch', stage: 'planning', mode: 'offline', goal: 'public',
    planner: 'offline', actor: 'offline', harnessVersion: '1', createdAt: 1, updatedAt: 1, activities: [],
  }
  db.put(run)
  const events: string[] = []
  const ready = Promise.withResolvers<void>()
  let jobs = trialJobs(run, t.signal, () => {})
  const open = () => {
    const input: SessionInput = {
      model: { model: 'offline', baseUrl: 'https://fixture.invalid', apiKey: 'test' },
      finish: 'finish', instructions: '', context: {}, signal: t.signal, isDone: () => false,
      tools: [...jobs.tools, ...['finish', 'propose_candidate', 'prepare_trial', 'add_probe'].map(name => ({
        name, description: name, parameters: { type: 'object' },
        async execute(args: Record<string, unknown>) {
          events.push(name)
          if (name !== 'add_probe') return { prepared: true }
          const step: AgentStep = { id: crypto.randomUUID(), tool: name, startedAt: Date.now(), summary: 'probe' }
          return jobs.start(step, args, async () => {
            if (events.length === 2) {
              await ready.promise
              step.outcome = 'error'
              return refused({ error: 'busy' }, 'example', ['ready'])
            }
            step.outcome = 'done'
            return { measured: true }
          })
        },
      }))],
    }
    return withPlannerResults({ ...input, batchOwner: batchOwner(run, 'author', input, db) })
  }
  let session = open()
  const args = [{}, { background: true }]
  const steps = ['prepare_trial', 'add_probe'].map((tool, i) => ({ tool, argumentDigest: argumentDigest(args[i]) }))
  const begin = (resume?: string) => call(session, 'run_experiment', {}, { action: 'begin', steps, resume })
  const { batchId } = await begin()
  const step = (index: number) => call(session, steps[index].tool, args[index],
    { action: 'step', batchId, step: index + 1 })
  const inspect = () => call(session, 'inspect_experiment', { batchId })
  await step(0)
  const pending = await step(1)
  assert.equal(pending.state, 'waiting')
  ready.resolve()
  // Let the scheduler persist completion before a model polls for the result.
  await jobs.tools.find(tool => tool.name === 'wait_trial_job')!.execute({ id: pending.job.id })
  await jobs.close()
  db.put(run)
  db.close()
  db = new Records(file)
  run = db.get(run.id)!
  jobs = trialJobs(run, t.signal, () => {})
  t.after(() => jobs.close())
  session = open()
  assert.equal((await inspect()).state, 'waiting')
  const receipt = await call(session, 'wait_trial_job', { id: pending.job.id })
  assert.ok(receipt.recovered)
  assert.equal((await inspect()).steps[1].retryable, true)
  assert.equal((await begin(batchId)).nextStep, 2)
  const retry = await step(1)
  await call(session, 'wait_trial_job', { id: retry.job.id })
  assert.equal((await inspect()).state, 'completed')
  assert.equal((await begin()).reused, true)
  assert.deepEqual(events, ['prepare_trial', 'add_probe', 'add_probe'])
})

async function call(input: SessionInput, name: string, args: Record<string, unknown>, experiment?: Route) {
  return JSON.parse((await dispatchTool(input, { kind: 'tool', name, args, experiment })).output)
}

test('a batch can recheck a refused step without dispatching its completed prefix again', async t => {
  const attempts: string[] = []
  let ready = false
  const session = withPlannerResults({
    signal: t.signal, instructions: 'offline', context: {}, finish: 'finish', isDone: () => false,
    model: { model: 'offline', baseUrl: 'https://example.invalid', apiKey: 'fixture-token' },
    tools: ['finish', 'prepare_trial', 'propose_candidate'].map(name => ({
      name, description: name, parameters: { type: 'object' },
      async execute() {
        attempts.push(name)
        return !ready && name === 'propose_candidate'
          ? refused({ error: 'missing field' }, 'version', ['evidence']) : { ok: true }
      },
    })),
  })
  const steps = ['prepare_trial', 'propose_candidate'].map(tool => ({ tool, argumentDigest: argumentDigest({}) }))
  const start = () => call(session, 'run_experiment', {}, { action: 'begin', steps })
  const { batchId } = await start()
  const step = (step: number) => call(session, steps[step - 1].tool, {}, { action: 'step', batchId, step })
  await step(1)
  const first = await step(2)
  assert.equal(first.value.dispatched, false)
  const receipt = await call(session, 'inspect_experiment', { batchId })
  assert.equal(receipt.state, 'failed')
  assert.equal(receipt.steps[1].dispatched, false)
  assert.deepEqual((await call(session, 'propose_candidate', {})).blockedBy, first.value.blockedBy)
  ready = true
  assert.deepEqual((await start()).nextStep, 2)
  assert.equal((await step(2)).state, 'completed')
  assert.equal((await start()).reused, true)
  assert.deepEqual(attempts, ['prepare_trial', 'propose_candidate', 'propose_candidate', 'propose_candidate'])
})

test('batch receipts survive SQLite reopen, cannot reissue uncertain writes and never hold request content', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'hg-batches-'))
  const dbFile = join(dir, 'database.sqlite')
  let db = new Records(dbFile)
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }) })
  const run: Run = {
    id: crypto.randomUUID(), title: 'test', stage: 'planning', mode: 'offline', goal: 'public',
    planner: 'offline', actor: 'offline', harnessVersion: '1', phase: 'agent',
    createdAt: 1, updatedAt: 1, activities: [], resumable: true, conversation: { revision: 1, messages: [] },
  }
  db.put(run)
  const events: number[] = []
  const steps = [1, 2, 3].map(n => ({ tool: 'prepare_trial', argumentDigest: argumentDigest({ n, text: 'sensitive instructions' }) }))
  const open = () => {
    const input: SessionInput = {
      signal: new AbortController().signal, instructions: 'test', context: {}, finish: 'finish', isDone: () => false,
      model: { model: 'offline', baseUrl: 'https://example.invalid', apiKey: 'never-store-this-secret' },
      tools: ['finish', 'prepare_trial', 'propose_candidate'].map(name => ({
        name, description: name, parameters: { type: 'object' },
        operationKey: ({ n }) => n,
        async execute({ n }) {
          events.push(Number(n))
          if (n === 3) throw new Error('disconnect after dispatch')
          return { measured: true }
        },
      })),
    }
    return withPlannerResults({
      ...input, ...resumeProjection(run, 'author', input, db), batchOwner: batchOwner(run, 'author', input, db),
    })
  }
  let session = open()
  const start = (resume?: string) => call(session, 'run_experiment', {}, { action: 'begin', steps, resume })
  const { batchId } = await start()
  const submit = (step: number) => call(session, 'prepare_trial', { text: 'sensitive instructions', n: step },
    { action: 'step', batchId, step })
  const inspect = () => call(session, 'inspect_experiment', { batchId })
  await submit(1)
  db.close()
  db = new Records(dbFile)
  session = open()
  assert.equal((await inspect()).steps[0].sequence, 1)
  assert.equal((await inspect()).nextStep, 2)
  assert.ok((await start()).error)
  assert.equal((await start(batchId)).nextStep, 2)
  await assert.rejects(submit(1), /禁止重派/)
  await submit(2)
  await assert.rejects(submit(3), /disconnect after dispatch/)
  db.close()
  db = new Records(dbFile)
  session = open()
  assert.equal((await inspect()).state, 'unconfirmed')
  assert.ok((await start()).error)
  assert.ok((await start(batchId)).error)
  await assert.rejects(submit(3), /禁止重派/)
  assert.equal((await call(session, 'prepare_trial', { n: 3, text: 'new presentation' })).previous, 'pending')
  assert.deepEqual(events, [1, 2, 3])
  const completed = { action: 'begin', steps: [steps[1]] } as const
  const another = await call(session, 'run_experiment', {}, { ...completed, steps: [...completed.steps] })
  await call(session, 'prepare_trial', { n: 2, text: 'sensitive instructions' },
    { action: 'step', batchId: another.batchId, step: 1 })
  db.close()
  db = new Records(dbFile)
  session = open()
  const repeated = await call(session, 'run_experiment', {}, { ...completed, steps: [...completed.steps] })
  assert.equal(repeated.batchId, another.batchId)
  assert.equal(repeated.reused, true)
  assert.deepEqual(events, [1, 2, 3, 2])
  const sql = new DatabaseSync(dbFile)
  try {
    const rows = sql.prepare('SELECT * FROM planner_results').all()
    assert.doesNotMatch(JSON.stringify(rows), /sensitive instructions|never-store-this-secret/)
    const receipts = rows.filter(row => row.tool === 'experiment')
    assert.equal(receipts.length, 9)
    assert.doesNotMatch(JSON.stringify(receipts), /measured/)
    run.conversation!.revision++
    session = open()
    assert.ok((await inspect()).error)
    run.conversation!.revision--
    sql.prepare('UPDATE planner_results SET body=? WHERE tool=? AND sequence=1').run('{}', 'experiment')
    assert.throws(open, /实验回执/)
  } finally {
    sql.close()
  }
})
