import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import type { Run } from '../contract.ts'
import { example, type Runtime } from '../src/config.ts'
import { designTool } from '../src/designer.ts'
import { Records, terminal } from '../src/records.ts'
import { Workflow, type Engines } from '../src/workflow.ts'

function directory(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'hg-pending-'))
  const home = join(root, 'home')
  mkdirSync(home, { mode: 0o700 })
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return { root, home, path: join(home, 'customization.sqlite') }
}

function job(id: string): Run {
  return {
    id,
    projectId: id,
    goal: id,
    title: id,
    stage: 'queued',
    mode: 'offline',
    harness: 'codex',
    harnessVersion: 'fixture',
    actor: 'fixture',
    planner: 'fixture',
    createdAt: 10,
    updatedAt: 10,
    elapsedMs: 0,
    resumable: true,
    phase: 'agent',
    activities: [],
    attempts: [],
    comparisons: [],
  }
}

test('queue order follows entry and explicit resume, independent of timestamps, metadata edits and idempotent starts', (t) => {
  const { path } = directory(t)
  const before = new Records(path)
  const operation = { id: 'operation-a', digest: 'same-input' }
  try {
    before.enqueue(operation, () => job('a'))
    before.enqueue(undefined, () => job('b'))
    before.enqueue(undefined, () => job('c'))
    before.enqueue(undefined, () => job('cancelled'))
    before.put({ ...job('cancelled'), stage: 'cancelled', resumable: false })
    before.put({ ...job('a'), stage: 'paused', updatedAt: 13 })
    before.put({ ...job('b'), title: 'renamed', updatedAt: 15 })
    assert.equal(before.claimResume(job('a'), 'paused', 12), false)
    assert.deepEqual(before.queuedIds(), ['b', 'c'])
    assert.equal(before.claimResume(job('a'), 'paused', 13), true)
    assert.equal(before.claimResume(job('a'), 'paused', 13), false)
    assert.deepEqual(before.queuedIds(), ['b', 'c', 'a'])
  } finally {
    before.close()
  }
  const after = new Records(path)
  t.after(() => after.close())
  const retry = after.enqueue(operation, () => assert.fail('do not issue a duplicate run'))
  assert.equal(retry?.created, false)
  assert.equal(retry?.run.id, 'a')
  assert.equal(
    after.enqueue({ ...operation, digest: 'conflict' }, () => job('duplicate')),
    undefined,
  )
  assert.equal(after.get('cancelled')?.stage, 'cancelled')
  assert.deepEqual(after.queuedIds(), ['b', 'c', 'a'])
  assert.equal(after.get('b')?.resumedAt, undefined)
  assert.equal(after.get('b')?.elapsedMs, 0)
  const events: string[] = []
  after.watch('b', (run) => events.push(run.stage))
  const first = after.claimNext()!
  assert.equal(first.title, 'renamed')
  assert.equal(first.stage, 'planning')
  assert.ok(first.resumedAt && first.resumedAt === first.updatedAt)
  assert.deepEqual(after.get(first.id), first)
  assert.deepEqual(events, ['planning'])
  assert.equal(after.claimNext()?.id, 'c')
  assert.equal(after.claimNext()?.id, 'a')
  assert.equal(after.claimNext(), undefined)
  assert.deepEqual(after.queuedIds(), [])
})

test('failed enqueue and failed claim roll back the job, its queue position and its request association together', (t) => {
  const { path } = directory(t)
  const records = new Records(path)
  const faults = new DatabaseSync(path)
  t.after(() => {
    faults.close()
    records.close()
  })
  const operation = { id: 'local-operation', digest: 'payload' }
  faults.exec(
    "CREATE TRIGGER reject_queue BEFORE INSERT ON pending_runs BEGIN SELECT RAISE(ABORT, 'no queue'); END",
  )
  assert.throws(() => records.enqueue(operation, () => job('pending')), /no queue/)
  assert.equal(records.get('pending'), undefined)
  assert.equal(records.operationRunId(operation.id), undefined)
  assert.deepEqual(records.queuedIds(), [])
  faults.exec('DROP TRIGGER reject_queue')
  records.enqueue(operation, () => job('pending'))
  records.enqueue(undefined, () => job('second'))
  faults.exec(
    "CREATE TRIGGER reject_claim BEFORE DELETE ON pending_runs BEGIN SELECT RAISE(ABORT, 'no claim'); END",
  )
  assert.throws(() => records.claimNext(), /no claim/)
  assert.equal(records.get('pending')?.stage, 'queued')
  assert.equal(records.get('pending')?.resumedAt, undefined)
  assert.deepEqual(records.queuedIds(), ['pending', 'second'])
  faults.exec('DROP TRIGGER reject_claim')
  assert.equal(records.claimNext()?.id, 'pending')
  assert.deepEqual(records.queuedIds(), ['second'])
})

test('migration does not dispatch ambiguous legacy queued snapshots or disturb selected ZIPs', (t) => {
  const { path } = directory(t)
  const old = new DatabaseSync(path)
  try {
    old.exec(`
      CREATE TABLE runs(id TEXT PRIMARY KEY, data TEXT NOT NULL, archive BLOB) STRICT;
      CREATE TABLE selections(project TEXT PRIMARY KEY, selected TEXT NOT NULL REFERENCES runs(id)) STRICT;
      CREATE TABLE start_requests(operation_id TEXT PRIMARY KEY, digest TEXT NOT NULL, run_id TEXT NOT NULL UNIQUE REFERENCES runs(id)) STRICT;
      CREATE INDEX project_runs ON runs(coalesce(data->>'projectId',id));
      PRAGMA user_version=2;
    `)
    old.prepare('INSERT INTO runs VALUES(?,?,NULL)').run('uncertain', JSON.stringify(job('uncertain')))
    old.prepare('INSERT INTO runs VALUES(?,?,NULL)').run(
      'running',
      JSON.stringify({
        ...job('running'),
        stage: 'comparing',
        resumedAt: 4,
        updatedAt: 10,
        elapsedMs: 17,
      }),
    )
    old.prepare('INSERT INTO runs VALUES(?,?,?)').run(
      'ready',
      JSON.stringify({
        ...job('ready'),
        stage: 'ready',
        restored: true,
        resumable: false,
      }),
      Buffer.from('fixed-archive'),
    )
    old.exec(
      "INSERT INTO selections VALUES('ready','ready'); INSERT INTO start_requests VALUES('old','key','uncertain')",
    )
  } finally {
    old.close()
  }
  const db = new Records(path)
  t.after(() => db.close())
  assert.equal(db.get('running')?.stage, 'paused')
  assert.equal(db.get('running')?.elapsedMs, 23)
  const legacy = db.get('uncertain')!
  assert.equal(legacy.stage, 'paused')
  assert.equal(legacy.elapsedMs, 0)
  assert.equal(db.claimNext(), undefined)
  assert.equal(db.operationRunId('old'), 'uncertain')
  assert.equal(db.archive('ready')?.toString(), 'fixed-archive')
  assert.equal(db.get('ready')?.active, true)
  assert.equal(db.claimResume({ ...legacy, stage: 'queued' }, legacy.stage, legacy.updatedAt), true)
  assert.equal(db.claimNext()?.id, legacy.id)
})

test('after abrupt process exit, an offline restore preserves pending tickets but never dispatches an already claimed run', (t) => {
  const { root, home, path } = directory(t)
  const child = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      [
        'import { Records } from ' + JSON.stringify(new URL('../src/records.ts', import.meta.url).href),
        'const records = new Records(' + JSON.stringify(path) + ')',
        'for (const run of ' +
          JSON.stringify(['claimed', 'z', 'a'].map(job)) +
          ') records.enqueue(undefined, () => run)',
        'if (records.claimNext().id === "claimed") process.exit(17)',
      ].join('\n'),
    ],
    { encoding: 'utf8', env: { HOME: root } },
  )
  assert.equal(child.status, 17, child.stderr)
  const backup = join(root, 'backup')
  const destination = join(root, 'new-home')
  for (const args of [
    ['create', backup],
    ['verify', backup],
    ['restore', backup, destination],
  ]) {
    const result = spawnSync(process.execPath, [join(import.meta.dirname, '../src/backup.ts'), ...args], {
      encoding: 'utf8',
      env: { HOME: root, HG_CUSTOMIZATION_DIR: home },
    })
    assert.equal(result.status, 0, result.stderr)
  }
  const recovered = new Records(join(destination, 'customization.sqlite'))
  t.after(() => recovered.close())
  assert.equal(recovered.get('claimed')?.stage, 'paused')
  assert.equal(recovered.get('claimed')?.resumable, true)
  assert.equal(recovered.get('claimed')?.resumedAt, undefined)
  assert.match(recovered.get('claimed')!.activities.at(-1)!.text, /不会自动|没有自动/)
  assert.deepEqual(recovered.queuedIds(), ['z', 'a'])
  assert.equal(recovered.claimNext()?.id, 'z')
  assert.equal(recovered.claimNext()?.id, 'a')
  assert.equal(recovered.claimNext(), undefined)
})

test('startup runs compatible pending work in FIFO order, skips incompatible dependencies and leaves claimed work paused', async (t) => {
  const { path } = directory(t)
  const seed = new Records(path)
  try {
    for (const run of [
      job('interrupted'),
      { ...job('old-model'), actor: 'different' },
      { ...job('orphan'), parentId: 'missing' },
      { ...job('no-baseline'), baselineId: 'missing' },
      job('first'),
      job('second'),
    ])
      seed.enqueue(undefined, () => ({ ...run, actorThinkingLevel: 'default', plannerThinkingLevel: 'default' }))
    seed.claimNext()
  } finally {
    seed.close()
  }

  const model = { model: 'fixture', apiKey: 'fixture-key', baseUrl: 'https://example.invalid' }
  const runtime: Runtime = {
    actor: model,
    planner: model,
    status: {
      actor: model.model,
      planner: model.model,
      available: true,
      example,
      mode: 'offline',
      harnesses: [{ id: 'codex', versions: ['fixture'] }],
    },
  }
  const calls: string[] = []
  const unexpected = async () => assert.fail('no external calls in recovery')
  const engines: Engines = {
    actors: { codex: { answer: unexpected, verify: unexpected } },
    grade: unexpected,
    createTask: unexpected,
    reviewTask: unexpected,
    designChecks: unexpected,
    designTool,
    session: async ({ context, tools }) => {
      calls.push((context as Run).goal)
      await tools.find((tool) => tool.name === 'ask_user')!.execute({ question: '缺少处理规则。' })
    },
  }
  const db = new Records(path)
  const old = process.env.HG_CUSTOMIZATION_CONCURRENCY
  process.env.HG_CUSTOMIZATION_CONCURRENCY = '1'
  let flow: Workflow
  try {
    flow = new Workflow(runtime, db, engines)
  } finally {
    if (old === undefined) delete process.env.HG_CUSTOMIZATION_CONCURRENCY
    else process.env.HG_CUSTOMIZATION_CONCURRENCY = old
  }
  t.after(async () => {
    await flow.close()
    db.close()
  })
  for (const id of ['interrupted', 'old-model', 'orphan', 'no-baseline']) {
    assert.equal(db.get(id)?.stage, 'paused')
    assert.equal(db.get(id)?.resumedAt, undefined)
  }
  assert.equal(db.get('first')?.stage, 'planning')
  assert.deepEqual(db.queuedIds(), ['second'])
  await new Promise<void>((resolve) => {
    const off = db.watch('second', (current) => {
      if (terminal(current.stage)) {
        off()
        resolve()
      }
    })
  })
  assert.deepEqual(calls, ['first', 'second'])
  assert.equal(db.get('second')?.stage, 'waiting')
  assert.deepEqual(db.queuedIds(), [])
})

test('queue recovery keeps unknown legacy and changed thinking levels separate from explicit defaults', async (t) => {
  const { path } = directory(t)
  const records = new Records(path)
  const levels = { plannerThinkingLevel: 'default', actorThinkingLevel: 'default' } as const
  for (const run of [
    job('legacy'),
    { ...job('other-actor'), ...levels, actorThinkingLevel: 'high' as const },
    { ...job('other-planner'), ...levels, plannerThinkingLevel: 'low' as const },
  ])
    records.enqueue(undefined, () => run)
  const model = {
    model: 'fixture',
    baseUrl: 'https://example.invalid',
    apiKey: 'fixture-key',
    thinkingLevel: 'default',
  } as const
  const runtime: Runtime = {
    actor: model,
    planner: model,
    status: {
      ...levels,
      actor: model.model,
      planner: model.model,
      example,
      mode: 'offline',
      available: true,
      harnesses: [{ id: 'codex', versions: ['fixture'] }],
    },
  }
  const unexpected = async () => assert.fail('incompatible work must not start')
  const flow = new Workflow(runtime, records, {
    actors: { codex: { answer: unexpected, verify: unexpected } },
    grade: unexpected,
    createTask: unexpected,
    reviewTask: unexpected,
    designChecks: unexpected,
    session: unexpected,
    designTool,
  })
  t.after(async () => {
    await flow.close()
    records.close()
  })
  assert.equal(flow.busy, false)
  assert.equal(records.get('legacy')!.plannerThinkingLevel, undefined)
  for (const [id, message] of [
    ['legacy', /旧记录.*思考强度/],
    ['other-planner', /定制模型.*思考强度.*low/],
    ['other-actor', /答题模型.*思考强度.*high/],
  ] as const) {
    const row = records.get(id)!
    assert.equal(row.stage, 'paused')
    assert.match(row.activities.at(-1)!.text, message)
    assert.throws(() => flow.resume(id), message)
  }
})
