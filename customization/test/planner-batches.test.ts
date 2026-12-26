import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import type { Run } from '../contract.ts'
import { argumentDigest, batchOwner, stepState, type Route } from '../src/planner-batches.ts'
import { resumeProjection } from '../src/planner-checkpoint.ts'
import { withPlannerResults } from '../src/planner-tools.ts'
import { Records } from '../src/records.ts'
import { dispatchTool, type SessionInput } from '../src/session-tools.ts'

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

async function call(input: SessionInput, name: string, args: Record<string, unknown>, experiment?: Route) {
  return JSON.parse((await dispatchTool(input, { kind: 'tool', name, args, experiment })).output)
}

test('batch and direct refusals share a prerequisite and an undispatched step is terminal', async t => {
  let dispatched = 0
  const session = withPlannerResults({
    signal: t.signal, instructions: 'offline', context: {}, finish: 'finish', isDone: () => false,
    model: { model: 'offline', baseUrl: 'https://example.invalid', apiKey: 'fixture-token' },
    tools: ['finish', 'prepare_trial', 'propose_candidate'].map(name => ({
      name, description: name, parameters: { type: 'object' },
      async execute() { dispatched++; return { error: 'missing field' } },
    })),
  })
  const submit = async (n: number) => {
    const steps = [{ tool: 'prepare_trial', argumentDigest: argumentDigest({ n }) }]
    const { batchId } = await call(session, 'run_experiment', {}, { action: 'begin', steps })
    const result = await call(session, 'prepare_trial', { n }, { action: 'step', batchId, step: 1 })
    const receipt = await call(session, 'inspect_experiment', { batchId })
    assert.equal(receipt.state, 'failed')
    return { result, step: receipt.steps[0] }
  }
  assert.equal((await submit(1)).result.value.error, 'missing field')
  assert.equal((await call(session, 'prepare_trial', { n: 1 })).previous, 'rejected')
  await call(session, 'prepare_trial', { n: 2 })
  const { result, step } = await submit(2)
  assert.equal(result.value.previous, 'rejected')
  assert.equal(step.dispatched, false)
  assert.equal(step.startedAt, undefined)
  assert.equal(dispatched, 2)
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
