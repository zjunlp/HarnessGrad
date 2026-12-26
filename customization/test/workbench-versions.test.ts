import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { unzipSync } from 'fflate'
import { answerAdapters } from '../src/answer-adapters.ts'
import type { ChatInput } from '../src/chat-actor.ts'
import { nativeWorkbench } from '../src/native-workbench.ts'
import { uploadFile } from '../src/workbench-transfer.ts'
import { workbenchTurn } from '../src/workbench-turn.ts'
import { fileVersions } from '../src/workbench-versions.ts'

function workspace(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'hg-versions-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const inputs = join(dir, 'files', 'initial')
  mkdirSync(inputs, { recursive: true, mode: 0o700 })
  return { dir, inputs }
}

test('same-name daily work never aliases a historical download to a later project file', async t => {
  const { dir, inputs } = workspace(t)
  writeFileSync(join(inputs, 'orders'), 'day-1')
  const held = Promise.withResolvers<void>()
  t.mock.method(answerAdapters.pi, 'answer', async (input: ChatInput) => {
    const { inputs, staging } = input[workbenchTurn]!
    cpSync(inputs, staging, { recursive: true })
    if (input.prompt !== 'read') writeFileSync(join(staging, 'result'), readFileSync(join(inputs, 'orders')))
    if (input.prompt === 'fail') throw new Error('fixture')
    if (input.prompt === 'pause') {
      held.resolve()
      await delay(10_000, undefined, { signal: input.signal })
    }
    return { output: 'ready' }
  })
  async function open() {
    const ready = Promise.withResolvers<string>()
    const stop = new AbortController()
    const running = nativeWorkbench({
      dir, project: dir, harness: 'pi', harnessVersion: 'fixture', bin: '', launcher: '', skills: [], sha256: '',
      model: { model: 'fixture', baseUrl: 'http://127.0.0.1:1', apiKey: 'k', wireApi: 'openai-completions' },
      recheck() {},
    }, '/private/', stop.signal, ready.resolve)
    const close = async () => { stop.abort(); await running }
    t.after(close)
    const url = await Promise.race([ready.promise, running.then(() => { throw new Error() })])
    const get = (route: string) => fetch(url + 'api/' + route)
    const json = async (route: string) => (await get(route)).json()
    const post = (route: string, body: unknown) => fetch(url + 'api/' + route, {
      method: 'POST', headers: { Origin: new URL(url).origin, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    })
    const upload = (value: string, revision?: string) => fetch(url + 'api/upload?name=orders' + (revision ? '&replace=' + revision : ''), {
      method: 'POST', headers: { Origin: new URL(url).origin, 'Content-Type': 'application/octet-stream' }, body: value,
    })
    async function turn(prompt: string) {
      const { revision } = await json('state')
      const started = await post('send', { prompt, revision, operationId: crypto.randomUUID() })
      assert.equal(started.status, 200)
      if (prompt === 'pause') {
        await held.promise
        assert.equal((await get('history')).status, 409)
        const { turnId } = await started.json()
        assert.equal((await get('turn-archive?turn=' + turnId)).status, 409)
        assert.equal((await post('interrupt', { turnId })).status, 200)
      }
      for (;;) {
        const state = await json('state')
        if (!state.active) return state.thread.turns[0]
        await delay(10, undefined, { signal: t.signal })
      }
    }
    return { url, get, json, post, turn, upload, close }
  }
  const api = await open()
  const first = await api.turn('write')
  const archive = (id: string) => 'turn-archive?turn=' + id
  const firstURL = api.url + 'api/' + archive(first.id)
  assert.equal((await fetch(firstURL, { headers: { Origin: 'https://example.invalid' } })).status, 403)
  const selections = async (app: typeof api) => {
    const { files } = await app.json('history?turn=' + first.id)
    return { turn: first.id, files: [files.find((f: { path: string }) => f.path === 'result').choice] }
  }
  const initialSelection = await selections(api)
  const staged = await (await api.post('select-files', initialSelection)).json()
  assert.deepEqual(first.versions, { added: 1, modified: 0, deleted: 0, unchanged: 1 })
  const { revision } = await api.json('state')
  assert.equal((await api.upload('day-2')).status, 409)
  assert.equal((await api.upload('day-2', 'stale')).status, 409)
  assert.equal((await api.upload('Bearer k', revision)).status, 400)
  assert.equal((await api.upload('day-2', revision)).status, 200)
  assert.equal((await api.upload('day-3', revision)).status, 409)
  assert.equal((await api.get('download?path=orders&revision=' + revision)).status, 409)
  const read = await api.turn('read')
  assert.deepEqual(read.versions, { added: 0, modified: 0, deleted: 0, unchanged: 2 })
  const pause = await api.turn('pause')
  assert.equal(pause.state, 'interrupted')
  const fail = await api.turn('fail')
  assert.equal(fail.state, 'failed')
  assert.equal((await api.get('history?turn=' + fail.id)).status, 404)
  for (const turn of [read, pause, fail]) assert.equal((await api.get(archive(turn.id))).status, 404)
  assert.equal(await (await api.get('download?path=result')).text(), 'day-1')
  const changed = await api.turn('write')
  assert.deepEqual(changed.versions, { added: 0, modified: 1, deleted: 0, unchanged: 1 })
  assert.deepEqual((await api.turn('write')).versions, read.versions)
  await api.close()

  const reopened = await open()
  const selected = (ticket: string) => 'selected-archive?ticket=' + ticket
  assert.equal((await reopened.get(selected(staged.ticket))).status, 410)
  assert.equal((await reopened.post('select-files', initialSelection)).status, 404)
  const selection = await selections(reopened)
  for (const body of [{}, { ...selection, files: [] }, { ...selection, side: 'before' },
    { ...selection, files: [...selection.files, ...selection.files] }, { ...selection, files: ['../orders'] }])
    assert.equal((await reopened.post('select-files', body)).status, 400)
  assert.equal((await reopened.post('select-files', { ...selection, turn: changed.id })).status, 404)
  assert.equal((await fetch(reopened.url + 'api/select-files', { method: 'POST',
    headers: { Origin: 'https://example.invalid', 'Content-Type': 'application/json' },
    body: JSON.stringify(selection) })).status, 403)
  const reserve = async () => {
    const response = await reopened.post('select-files', selection)
    assert.equal(response.status, 200)
    return selected((await response.json()).ticket)
  }
  const once = await reserve()
  assert.equal((await reopened.get(once + '&turn=' + changed.id)).status, 410)
  assert.equal((await fetch(reopened.url + 'api/' + once, { method: 'HEAD' })).status, 404)
  const subset = await reopened.get(once)
  assert.equal(subset.status, 200)
  assert.match(subset.headers.get('content-disposition')!, /selected-/)
  assert.equal(Buffer.from(unzipSync(new Uint8Array(await subset.arrayBuffer())).result).toString(), 'day-1')
  assert.equal((await reopened.get(once)).status, 410)
  const pending = await reserve()
  const history = await reopened.json('history')
  assert.deepEqual(history.files.map((file: { kind: string }) => file.kind), ['turn', 'replace', 'turn'])
  const [result, backup] = history.files
  assert.equal(result.before.sha256, createHash('sha256').update('day-1').digest('hex'))
  assert.equal(result.after.sha256, createHash('sha256').update('day-2').digest('hex'))
  assert.equal((await reopened.json('history?turn=' + first.id)).files.length, 2)
  for (const [id, expected] of [[first.id, 'day-1'], [changed.id, 'day-2']]) {
    const response = await reopened.get(archive(id))
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('content-type'), 'application/zip')
    assert.equal(response.headers.get('content-disposition'), 'attachment; filename="changes-' + id.slice(0, 8) + '.zip"')
    const bytes = new Uint8Array(await response.arrayBuffer())
    assert.equal(bytes.length, Number(response.headers.get('content-length')))
    const files = unzipSync(bytes)
    assert.deepEqual(Object.keys(files), ['result'])
    assert.equal(Buffer.from(files.result).toString(), expected)
  }
  assert.equal((await reopened.get(archive(backup.event))).status, 404)
  for (const query of ['turn-archive', archive(first.id) + '&turn=' + changed.id, archive(first.id) + '&path=orders'])
    assert.equal((await reopened.get(query)).status, 400)
  const historical = 'download?path=result&side=after&event=' + first.id
  assert.equal(await (await reopened.get(historical)).text(), 'day-1')
  assert.equal(await (await reopened.get('download?path=orders&side=before&event=' + backup.event)).text(), 'day-1')
  assert.equal(await (await reopened.get('download?path=result&side=before&event=' + changed.id)).text(), 'day-1')
  for (const query of ['side=before&event=' + first.id, 'event=' + first.id, 'side=after', 'event=missing&side=after'])
    assert.equal((await reopened.get('download?path=result&' + query)).status, 404)
  assert.equal((await reopened.post('clear-history', { revision })).status, 409)
  assert.equal((await reopened.post('clear-history', { revision: history.revision })).status, 200)
  assert.equal((await reopened.get(pending)).status, 410)
  assert.equal((await reopened.post('select-files', selection)).status, 404)
  assert.equal((await reopened.get(historical)).status, 404)
  const cleared = await reopened.get(archive(first.id))
  assert.equal(cleared.status, 404)
  assert.equal(cleared.headers.has('content-disposition'), false)
  assert.match(await cleared.text(), /未打包/)
  assert.equal(await (await reopened.get('download?path=result')).text(), 'day-2')
  const state = await reopened.json('state')
  assert.equal(state.thread.turns[0].output, 'ready')
  assert.equal(state.thread.turns[0].versions, undefined)
  await reopened.close()
  const db = new DatabaseSync(join(dir, 'history.sqlite'))
  try {
    for (const table of ['file_chunks', 'file_versions', 'file_events'])
      assert.equal(db.prepare('SELECT 1 FROM ' + table).get(), undefined)
  } finally { db.close() }
})

test('version publication and turn commit roll back together, deduplicate and reject corrupted or newly private bytes', async t => {
  const { dir, inputs } = workspace(t)
  const next = join(dir, 'next')
  mkdirSync(next, { mode: 0o700 })
  const large = Buffer.alloc(300_000, 123)
  large.write('fixture-key')
  writeFileSync(join(inputs, 'old'), large)
  writeFileSync(join(next, 'new'), large)
  for (let i = 0; i < 50; ++i) writeFileSync(join(next, 'empty-' + i), '')
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const v = fileVersions(db, 'other-key')
  const fail = () => { throw new Error('commit failed') }
  await assert.rejects(v.complete('bad', inputs, next, t.signal, fail))
  const controller = new AbortController()
  const stopped = v.complete('aborted', inputs, next, controller.signal, fail)
  controller.abort()
  await assert.rejects(stopped, { name: 'AbortError' })
  assert.equal(db.prepare('SELECT 1 FROM file_chunks').get(), undefined)
  assert.deepEqual(v.list(undefined, 0).files, [])
  for (const event of ['one', 'two']) await v.complete(event, inputs, next, t.signal, () => {})
  assert.equal(v.summary('one')?.deleted, 1)
  assert.equal(v.list('one', 0).more, true)
  assert.equal(v.list('one', 1).files.length, 2)
  assert.equal(db.prepare('SELECT sum(length(data)) AS n FROM file_chunks').get()?.n, large.length)
  const old = await v.download('one', 'old', 'before', t.signal)
  try { assert.deepEqual(Buffer.concat([...old.chunks()]), large) } finally { old.close() }
  const empty = await v.download('one', 'empty-1', 'after', t.signal)
  try { assert.equal(empty.size, 0) } finally { empty.close() }
  const rotated = fileVersions(db, 'fixture-key')
  await assert.rejects(rotated.download('two', 'new', 'after', t.signal), { statusCode: 404 })
  db.exec('UPDATE file_chunks SET data=zeroblob(length(data)) WHERE part=0')
  await assert.rejects(v.download('one', 'old', 'before', t.signal), { statusCode: 404 })
})

test('explicit replacement within a full quota requires a successful backup and a complete upload', async t => {
  const { inputs } = workspace(t)
  const path = join(inputs, 'input')
  writeFileSync(path, 'old')
  const payload = async function* () { yield Buffer.from('new') }
  const upload = (backup?: () => Promise<void>, size = 3) =>
    uploadFile(inputs, 'input', payload(), '', { entries: 1, bytes: 3 }, t.signal, size, backup)
  await assert.rejects(upload(), { statusCode: 409 })
  await assert.rejects(upload(async () => { throw Error('full') }), /full/)
  await assert.rejects(upload(async () => {}, 4), { statusCode: 413 })
  assert.equal(readFileSync(path, 'utf8'), 'old')
  await upload(async () => { assert.equal(readFileSync(path, 'utf8'), 'old') })
  assert.equal(readFileSync(path, 'utf8'), 'new')
})
