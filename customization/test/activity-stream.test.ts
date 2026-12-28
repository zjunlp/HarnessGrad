import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import type { Activity, Run } from '../contract.ts'
import { api } from '../src/api.ts'
import { example, type Runtime } from '../src/config.ts'
import { Records } from '../src/records.ts'
import { Workflow, type Engines } from '../src/workflow.ts'

const activity = (text: string): Activity => ({ at: 12, role: 'planner', text, model: { phase: 'started' } })

function fixture(changes: Partial<Run> = {}): Run {
  return {
    id: 'fixture', projectId: 'project', harness: 'codex', harnessVersion: 'version',
    mode: 'offline', title: 'Fixture', goal: 'Run example', planner: 'fixture', actor: 'fixture',
    createdAt: 10, updatedAt: 20, stage: 'paused', resumable: true, activities: [],
    ...changes,
  }
}

test('activity history survives restart and backup alongside selected evidence and its ZIP', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'harnessgrad-run-activity-'))
  const home = join(dir, 'home')
  mkdirSync(home, { mode: 0o700 })
  const path = join(home, 'customization.sqlite')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const activities = [activity('首次\n访问'), activity('重复'), activity('重复'), activity('最后一次')]
  const parent = fixture({ id: 'parent', stage: 'cancelled', resumable: false, updatedAt: 5 })
  const run = fixture({ stage: 'ready', resumable: false, activities, parentId: 'parent', reuseSkill: true })
  const zip = Buffer.from([1, 2, 3])
  const initial = new Records(path)
  initial.put(parent)
  initial.put(run, zip)
  initial.close()
  const db = new DatabaseSync(path)
  db.prepare('INSERT INTO selections(project, selected) VALUES(?,?)').run(run.projectId!, run.id)
  db.close()

  const records = new Records(path)
  try {
    assert.deepEqual(records.get(run.id), { ...run, executionEpoch: 0, active: true })
    assert.deepEqual(records.archive(run.id), zip)
    assert.equal(records.list()[0]?.active, true)

    const db = new DatabaseSync(path)
    try {
      assert.equal(db.prepare("SELECT data->>'activities' AS repeated FROM runs").get()?.repeated, null)
      assert.deepEqual(db.prepare('SELECT position FROM run_activities ORDER BY position').all().map(row => row.position), [0, 1, 2, 3])
    } finally {
      db.close()
    }
  } finally {
    records.close()
  }

  const backup = join(dir, 'backup')
  const restored = join(dir, 'restored')
  const script = fileURLToPath(new URL('../src/backup.ts', import.meta.url))
  for (const args of [['create', backup], ['restore', backup, restored]]) {
    const result = spawnSync(process.execPath, [script, ...args], {
      env: { HOME: dir, HG_CUSTOMIZATION_DIR: home }, encoding: 'utf8',
    })
    assert.equal(result.status, 0, result.stderr)
  }
  const copy = new Records(join(restored, 'customization.sqlite'))
  try {
    const restoredRun = copy.get(run.id)!
    assert.equal(restoredRun.id, run.id)
    assert.equal(restoredRun.active, true)
    assert.equal(restoredRun.restoreContinuity?.mode, 'snapshot')
    assert.equal(restoredRun.restoreContinuity?.archived, true)
    assert.deepEqual(restoredRun.activities, run.activities)
    assert.deepEqual(copy.archive(run.id), zip)
  } finally {
    copy.close()
  }
})

test('activity appends and run snapshots commit together, with no rewrites of earlier activity', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'harnessgrad-run-activity-'))
  const path = join(dir, 'customization.sqlite')
  const records = new Records(path)
  const db = new DatabaseSync(path)
  t.after(() => {
    db.close()
    records.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const run = fixture({ activities: [activity('first')] })
  records.enqueue(undefined, () => run)
  db.exec(`
    CREATE TRIGGER reject_rewrite BEFORE UPDATE ON run_activities BEGIN SELECT RAISE(ABORT, 'rewritten'); END;
    CREATE TRIGGER reject_delete BEFORE DELETE ON run_activities BEGIN SELECT RAISE(ABORT, 'deleted'); END;
    CREATE TRIGGER reject_append BEFORE INSERT ON run_activities WHEN NEW.position=1
      BEGIN SELECT RAISE(ABORT, 'append failed'); END;
  `)
  const next = { ...run, stage: 'queued' as const, updatedAt: 30, activities: [...run.activities, activity('second')] }
  assert.throws(() => records.claimResume(next, 'paused', 20), /append failed/)
  assert.throws(() => records.put(next), /append failed/)
  assert.deepEqual(records.get(run.id)?.activities, run.activities)
  assert.equal(records.get(run.id)?.stage, 'paused')
  assert.deepEqual(records.queuedIds(), [])

  db.exec('DROP TRIGGER reject_append')
  assert.equal(records.claimResume(next, 'paused', 20), true)
  assert.deepEqual(records.queuedIds(), [run.id])
  assert.deepEqual(records.claimNext()?.activities, next.activities)
  records.put({ ...run, stage: 'paused', activities: next.activities })
  assert.deepEqual(records.get(run.id)?.activities, next.activities)
  assert.equal(db.prepare('SELECT count(*) AS count FROM run_activities').get()?.count, 2)
})

test('Console event streams append filtered deltas, reconnect from current state and close on completion', { timeout: 5_000 }, async (t) => {
  const records = new Records(':memory:')
  const model = { model: 'fixture', baseUrl: 'https://example.invalid', apiKey: 'unused' }
  const runtime: Runtime = {
    actor: model, planner: model,
    status: { example, mode: 'offline', planner: 'fixture', actor: 'fixture', available: true, harnesses: [] },
  }
  const app = api(new Workflow(runtime, records, {} as Engines, { deferDispatch: true }))
  const opened: AbortController[] = []
  t.after(async () => {
    for (const stream of opened) stream.abort()
    await app.close()
    records.close()
  })
  const server = await app.listen({ host: '127.0.0.1', port: 0 })
  const url = server + '/api/customization/runs/fixture/events'
  async function stream(query: string) {
    const controller = new AbortController()
    opened.push(controller)
    const response = await fetch(url + query, { signal: controller.signal })
    assert.match(response.headers.get('content-type')!, /^text\/event-stream/)
    const reader = response.body!.getReader()
    const decoder = new TextDecoder()
    let buffered = ''
    return {
      stop: () => controller.abort(),
      async read() {
        let separator = buffered.indexOf('\n\n')
        while (separator < 0) {
          const chunk = await reader.read()
          if (chunk.done) return
          buffered += decoder.decode(chunk.value, { stream: true })
          separator = buffered.indexOf('\n\n')
        }
        const rawFrame = buffered.slice(0, separator)
        buffered = buffered.slice(separator + 2)
        const lines = rawFrame.split('\n')
        const idLine = lines.find(line => line.startsWith('id: '))
        assert.ok(idLine && /^id: \d+$/.test(idLine), 'expected numeric SSE id line: ' + rawFrame)
        const data = lines.filter(line => line.startsWith('data: ')).map(line => line.slice(6)).join('\n')
        return JSON.parse(data)
      },
    }
  }

  const first = activity('initial')
  const run = fixture({
    stage: 'planning', active: false, activities: [first], trial: 'A large unchanged field', error: 'earlier issue',
    usage: { calls: 0, input: 0, output: 0 },
  })
  records.put(run)
  const client = await stream('?delta=1')
  const legacy = await stream('')
  assert.deepEqual((await client.read()).activities, [first])
  assert.deepEqual((await legacy.read()).activities, [first])

  const second = activity('new activity')
  run.activities.push(second)
  run.updatedAt = 21
  run.usage!.calls++
  delete run.error
  run.probeDraft = {
    purpose: 'PRIVATE',
    check: { label: 'secret', prompt: 'PRIVATE', expected: 'PRIVATE', purpose: '', match: 'exact' },
  }
  records.put(run)
  const delta = await client.read()
  assert.ok(delta.viewMeta?.source && typeof delta.viewMeta.sequence === 'number')
  const { viewMeta: firstDeltaMeta, ...deltaBody } = delta
  assert.deepEqual(deltaBody, {
    kind: 'delta', id: run.id, sequence: 1, from: 1, activities: [second],
    changes: { updatedAt: 21, usage: { calls: 1, input: 0, output: 0 }, viewMeta: firstDeltaMeta }, unset: ['error'],
  })
  const legacyUpdate = await legacy.read()
  assert.deepEqual(legacyUpdate.activities, [first, second])
  assert.equal(legacyUpdate.trial, run.trial)
  assert.equal(legacyUpdate.probeDraft, undefined)
  client.stop()
  legacy.stop()

  const third = activity('while disconnected')
  run.activities.push(third)
  records.put(run)
  const resumed = await stream('?delta=1')
  const latest = await resumed.read()
  assert.deepEqual(latest.activities, [first, second, third])
  assert.equal(latest.error, undefined)
  assert.equal(latest.probeDraft, undefined)

  run.stage = 'unchanged'
  records.put(run)
  const finalDelta = await resumed.read()
  assert.ok(finalDelta.viewMeta?.source === firstDeltaMeta.source)
  assert.ok(finalDelta.viewMeta.sequence > firstDeltaMeta.sequence)
  const { viewMeta: finalDeltaMeta, ...finalDeltaBody } = finalDelta
  assert.partialDeepStrictEqual(finalDeltaBody, {
    kind: 'delta', id: run.id, sequence: 1, from: 3, activities: [],
    changes: { stage: 'unchanged', viewMeta: finalDeltaMeta }, unset: [],
  })
  assert.equal(finalDelta.changes.operationPermissions.reportDownload.allowed, true)
  assert.equal(await resumed.read(), undefined)
  const finished = await stream('?delta=1')
  assert.equal((await finished.read()).stage, 'unchanged')
  assert.equal(await finished.read(), undefined)
})

test('large trial files survive restart, reuse checks and a fresh subscription without duplicating the payload', async t => {
  const { readFileFrame } = await import('../src/file-values.ts')
  const dir = mkdtempSync(join(tmpdir(), 'hg-run-files-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'runs.sqlite')
  const body = Buffer.from('测试数据\n'.repeat(4200)).toString('base64')
  const prompt = 'check the attachments'
  const fileTask = {
    inputs: { 'in.bin': body, 'literal.txt': '\u001ehg-file:0', 'empty.txt': '' },
    outputs: { 'out.bin': body },
    encodings: { 'in.bin': 'base64' as const, 'out.bin': 'base64' as const },
  }
  const answer = { output: '', artifacts: fileTask.outputs, durationMs: 0, skillRead: null }
  const run = fixture({ stage: 'unchanged', trial: prompt, fileTask, original: answer, candidate: answer })
  const initial = new Records(path)
  initial.put(run)
  initial.close()
  const records = new Records(path)
  const db = new DatabaseSync(path)
  const flow = new Workflow({ status: { mode: 'offline', available: true, example } } as Runtime, records, {} as Engines)
  const app = api(flow)
  t.after(async () => { await app.close(); await flow.close(); records.close(); db.close() })
  assert.deepEqual(records.get(run.id)?.fileTask, fileTask)
  assert.deepEqual(records.get(run.id)?.candidate?.artifacts, fileTask.outputs)
  assert.equal(records.usedForDevelopment('project', prompt, fileTask), true)
  assert.equal(records.usedForDevelopment('project', prompt, { ...fileTask, inputs: {} }), false)
  assert.equal(db.prepare('SELECT count(*) AS n FROM run_files').get()?.n, 1)
  const url = '/api/customization/runs/' + run.id
  const actual = (await app.inject(url)).json()
  const stream = await app.inject(url + '/events?files=1')
  const frame = stream.body.split('\n').find(line => line.startsWith('data: '))!.slice(6)
  assert.equal(frame.split(body).length - 1, 1)
  const restored = readFileFrame(frame)
  assert.deepEqual(restored, actual)
  assert.deepEqual(restored.fileTask, fileTask)
  db.exec("UPDATE run_files SET bytes=x'01'")
  const damaged = records.get(run.id)!
  assert.throws(() => damaged.fileTask!.inputs['in.bin'], /缺失|校验/)
  const degraded = (await app.inject(url)).json<Run>()
  assert.deepEqual(degraded.fileTask?.inputs, { 'literal.txt': '\u001ehg-file:0', 'empty.txt': '' })
  assert.deepEqual(degraded.fileTask?.deliverables, ['out.bin'])
  assert.deepEqual(new Set(degraded.unavailableFiles), new Set([
    '/fileTask/inputs/in.bin', '/fileTask/outputs/out.bin', '/original/artifacts/out.bin', '/candidate/artifacts/out.bin',
  ]))
  const reconnect = await app.inject(url + '/events?delta=1&files=1')
  const event = reconnect.body.split('\n').find(line => line.startsWith('data: '))!.slice(6)
  assert.deepEqual(readFileFrame(event), degraded)
  assert.equal(records.usedForDevelopment('project', 'independent task'), false)
  assert.equal(records.usedForDevelopment('project', prompt, fileTask), true)
  assert.equal(records.usedForDevelopment('project', prompt, {
    ...fileTask, inputs: { ...fileTask.inputs, 'in.bin': '测试数据\n'.repeat(4200) }, encodings: {},
  }), true)
  assert.equal(records.usedForDevelopment('project', prompt, {
    ...fileTask, inputs: { ...fileTask.inputs, 'in.bin': 'YQ==' },
  }), false)
  // An unrelated change must not discard bad references or fill them with
  // empty files. Restoring just the original bytes recovers all their uses.
  assert.throws(() => records.put({ ...damaged, id: 'copy' }), /缺失|校验/)
  assert.equal(records.get('copy'), undefined)
  damaged.title = 'Changed'
  records.put(damaged)
  assert.throws(() => records.get(run.id)!.candidate!.artifacts!['out.bin'], /缺失|校验/)
  db.prepare('UPDATE run_files SET bytes=?').run(Buffer.from(JSON.stringify(body)))
  assert.deepEqual(records.get(run.id)?.fileTask, fileTask)
  const repaired = (await app.inject(url)).json<Run>()
  assert.equal(repaired.unavailableFiles, undefined)
  assert.equal(repaired.title, 'Changed')
  assert.deepEqual(repaired.candidate?.artifacts, fileTask.outputs)
})
