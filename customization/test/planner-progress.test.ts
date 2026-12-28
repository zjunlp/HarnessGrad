import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import type { Run } from '../contract.ts'
import { example } from '../src/config.ts'
import { designTool } from '../src/designer.ts'
import { runExperiment, type Engines } from '../src/experiment.ts'
import { Records } from '../src/records.ts'
import { dispatchTool } from '../src/session-tools.ts'
import { plannerAccess } from '../src/planner-tools.ts'
import { isolatedKnowledge } from './knowledge-rules-fixture.ts'

function fixture(t: TestContext) {
  const records = new Records(':memory:')
  t.after(() => records.close())
  const model = { model: 'fixture', apiKey: 'private-key', baseUrl: 'https://private.invalid' }
  const status = {
    mode: 'offline' as const,
    actor: model.model,
    planner: model.model,
    example,
    available: true,
    harnesses: [],
  }
  const run: Run = {
    id: 'run',
    goal: 'task',
    title: 'title',
    stage: 'planning',
    mode: status.mode,
    harnessVersion: 'fixture',
    planner: model.model,
    actor: model.model,
    createdAt: 0,
    updatedAt: 0,
    activities: [],
  }
  const controller = new AbortController()
  const unexpected = async () => assert.fail('no model or harness calls')
  async function execute(session: Engines['session']) {
    const engines: Engines = {
      actors: { codex: { answer: unexpected, verify: unexpected } },
      createTask: unexpected,
      reviewTask: unexpected,
      grade: unexpected,
      designChecks: unexpected,
      designTool,
      session,
    }
    await runExperiment(
      run,
      undefined,
      { status, actor: model, planner: model },
      engines,
      records,
      controller.signal,
    )
    return records.get(run.id)!
  }
  return { execute, records, run, controller, latest: () => records.get(run.id)!.activities.at(-1) }
}

test('editing a listed method keeps the session valid and deletion resumes with a fresh directory', async t => {
  const { execute, records, run } = fixture(t)
  const store = isolatedKnowledge(t, records)
  records.put(run)
  const text = { title: 'Format', body: 'Keep ID width.', basis: 'File format' }
  const { id } = store.change(run, { kind: 'method', text }, 'agent')
  let turns = 0
  const saved = await execute(async session => {
    const active = plannerAccess(session, session.reviewGrants!, () => true)
    const skills = active.skills()
    if (++turns === 1) {
      assert.equal(skills[0].version, 1)
      await dispatchTool(active, { kind: 'tool', name: 'revise_knowledge', args: {
        id, version: 1, ...text, body: 'Keep ID width and case.',
      } })
      active.checkAccess()
      assert.equal(active.skills()[0].version, 2)
      await dispatchTool(active, { kind: 'tool', name: 'delete_knowledge', args: { id, version: 2 } })
      active.checkAccess()
      assert.fail('deleting the method must invalidate the old transcript')
    }
    assert.equal(turns, 2)
    assert.deepEqual(skills, [])
    await dispatchTool(active, { kind: 'tool', name: 'ask_user', args: { question: 'Which rule?' } })
  })
  assert.equal(saved.stage, 'waiting', saved.error ?? 'unexpected interruption')
  assert.equal(turns, 2)
  assert.deepEqual(saved.steps?.map(s => s.tool), ['revise_knowledge', 'delete_knowledge', 'ask_user'])
})

test('main session publishes each wait before the reply, including retries, without changing usage or tool steps', async (t) => {
  let now = 1000
  t.mock.method(Date, 'now', () => now)
  const { execute, latest } = fixture(t)
  const run = await execute(async (session) => {
    const report = session.onModelActivity!
    report('started')
    assert.deepEqual(latest()?.model, { phase: 'started' })
    now += 400
    report('started')
    now += 800
    report('completed')
    session.onUsage!({ input: 12, output: 3 })
    await dispatchTool(session, { kind: 'tool', name: 'list_plugins', args: {} })
    report('started')
    assert.deepEqual(latest()?.model, { phase: 'started' })
    now += 600
    report('completed')
    await dispatchTool(session, { kind: 'tool', name: 'ask_user', args: { question: 'Which rule?' } })
    report('started')
  })
  assert.equal(run.stage, 'waiting')
  assert.deepEqual(run.usage, { calls: 1, input: 12, output: 3 })
  assert.deepEqual(run.usageByWork, { planner: run.usage })
  assert.deepEqual(
    run.steps?.map((step) => step.tool),
    ['list_plugins', 'ask_user'],
  )
  const events = run.activities.filter((event) => event.model)
  assert.ok(events.every((event) => event.role === 'planner'))
  assert.deepEqual(
    events.map((event) => event.model),
    [
      { phase: 'started' },
      { phase: 'completed', durationMs: 1200 },
      { phase: 'started' },
      { phase: 'completed', durationMs: 600 },
    ],
  )
  assert.doesNotMatch(JSON.stringify(events), /private|Which rule/)
})

test('failure preserves only the phase and duration, and a pause cannot emit a late reply', async (t) => {
  const { execute } = fixture(t)
  const failed = await execute(async ({ onModelActivity }) => {
    onModelActivity!('started')
    onModelActivity!('failed')
    throw new Error('private provider error')
  })
  assert.equal(failed.stage, 'failed')
  assert.deepEqual(
    failed.activities.flatMap((event) => event.model?.phase ?? []),
    ['started', 'failed'],
  )
  assert.doesNotMatch(JSON.stringify(failed.activities), /private/)

  const paused = fixture(t)
  const result = await paused.execute(async ({ onModelActivity }) => {
    onModelActivity!('started')
    paused.controller.abort(new DOMException('Pause', 'PauseError'))
    onModelActivity!('completed')
  })
  assert.equal(result.stage, 'paused')
  assert.deepEqual(
    result.activities.flatMap((event) => event.model?.phase ?? []),
    ['started'],
  )
})
