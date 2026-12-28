import assert from 'node:assert/strict'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { answerAdapters } from '../src/answer-adapters.ts'
import type { ChatInput } from '../src/chat-actor.ts'
import { installedProject } from '../src/deploy-files.ts'
import { nativeWorkbench } from '../src/native-workbench.ts'
import { sendReceipts } from '../src/workbench-operations.ts'
import { workbenchTurn } from '../src/workbench-turn.ts'

function project(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'hg-native-sends-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, 'files/initial'), { recursive: true, mode: 0o700 })
  writeFileSync(join(dir, 'files/initial/order'), 'day-1')
  const calls: { text: string; input: string; history: number }[] = []
  const gate = Promise.withResolvers<void>()
  t.mock.method(answerAdapters.pi, 'answer', async (input: ChatInput) => {
    assert.deepEqual(input[installedProject], { project: dir, launcher: '/work/installed/run' })
    const { inputs, staging, history } = input[workbenchTurn]!
    const text = readFileSync(join(inputs, 'order'), 'utf8')
    calls.push({ text, input: input.prompt, history: history.length })
    assert.ok(!('operationId' in input) && !('revision' in input))
    cpSync(inputs, staging, { recursive: true })
    if (input.prompt === 'write') writeFileSync(join(staging, 'reply'), text)
    if (input.prompt === 'pause') await gate.promise
    if (input.prompt === 'interrupt') await new Promise((_, reject) => {
      input.signal.addEventListener('abort', () => reject(input.signal.reason), { once: true })
    })
    if (input.prompt === 'fail') throw new Error('private-provider-detail')
    return { output: 'ok' }
  })
  async function open() {
    const ready = Promise.withResolvers<string>()
    const stop = new AbortController()
    const running = nativeWorkbench({
      dir, project: dir, harness: 'pi', harnessVersion: 'fixture', bin: '', launcher: '', skills: [], sha256: '',
      model: { model: 'fixture', baseUrl: 'http://127.0.0.1:1', apiKey: 'unused', wireApi: 'openai-completions' },
      projectLauncher: '/work/installed/run', recheck() {},
    }, '/private/', stop.signal, ready.resolve)
    const close = async () => { gate.resolve(); stop.abort(); await running }
    t.after(close)
    const url = await Promise.race([ready.promise, running.then(() => { throw new Error() })])
    const headers = { Origin: new URL(url).origin, 'Content-Type': 'application/json' }
    const get = async (path: string) => (await fetch(url + 'api/' + path, { signal: t.signal })).json()
    async function post(body: object, status = 200, path = 'send') {
      const res = await fetch(url + 'api/' + path, {
        method: 'POST', headers, body: JSON.stringify(body), signal: t.signal,
      })
      assert.equal(res.status, status)
      return res.json()
    }
    const state = () => get('state')
    async function done() {
      for (;;) {
        const status = await state()
        if (!status.active) return status
        await setImmediate(undefined, { signal: t.signal })
      }
    }
    async function replace(revision: string) {
      const res = await fetch(url + 'api/upload?name=order&replace=' + revision, {
        method: 'POST', headers: { ...headers, 'Content-Type': 'application/octet-stream' }, body: 'day-2',
      })
      assert.equal(res.status, 200)
      return res.json()
    }
    const resolve = (operationId: string) => post({ operationId }, 200, 'resolve-send')
    return { post, state, done, replace, resolve, get, close }
  }
  return { open, calls, gate }
}

test('a stale draft cannot use a replacement before the next poll', async t => {
  const { open, calls } = project(t)
  const api = await open()
  const { revision } = await api.state()
  const request = { operationId: crypto.randomUUID(), revision, prompt: 'read' }
  assert.match((await api.post({ ...request, attachments: [{ name: 'daily.txt' }] }, 400)).message, /上传/)
  await api.post({ ...request, service: { routes: [] } }, 400)
  assert.match((await api.post({ prompt: 'read', revision }, 400)).message, /operationId/)
  assert.match((await api.post({ prompt: 'read', operationId: request.operationId }, 400)).message, /revision/)
  await api.post({ ...request, operationId: 'unsafe' }, 400)
  const change = await api.replace(revision)
  assert.equal(change.before, revision)
  assert.equal(change.revision, (await api.state()).revision)
  assert.match((await api.post(request, 409)).message, /项目文件/)
  assert.equal((await api.state()).threads.length, 0)
  assert.deepEqual(calls, [])
  await api.post({ ...request, operationId: crypto.randomUUID(), revision: change.revision })
  const next = await api.done()
  assert.equal(next.revision, change.revision, 'read-only turns leave the input revision alone')
  assert.deepEqual(calls, [{ input: 'read', text: 'day-2', history: 0 }])
  const history = await api.get('history')
  await api.post({ revision: history.revision }, 200, 'clear-history')
  assert.equal((await api.state()).revision, next.revision)
  await api.post({ revision: history.revision }, 409, 'clear-history')
})

test('the same operation returns the original receipt while active, after file changes and across launches', async t => {
  const { open, calls, gate } = project(t)
  const api = await open()
  const { revision } = await api.state()
  const first = { prompt: 'pause', operationId: crypto.randomUUID(), revision }
  const [receipt, replay] = await Promise.all([api.post(first), api.post(first)])
  assert.deepEqual(replay, receipt)
  assert.equal(calls.length, 1)
  assert.deepEqual(await api.resolve(first.operationId), { accepted: true, ...receipt })
  for (const patch of [{ prompt: 'private-other' }, { threadId: receipt.threadId }, { revision: crypto.randomUUID() }]) {
    const refused = await api.post({ ...first, ...patch }, 409)
    assert.doesNotMatch(JSON.stringify(refused), /private-other|pause/)
  }
  gate.resolve()
  await api.done()
  const follow = { prompt: 'write', operationId: crypto.randomUUID(), revision, threadId: receipt.threadId }
  const reply = await api.post(follow)
  const done = await api.done()
  assert.notEqual(done.revision, revision)
  assert.equal(done.thread.turns.length, 2)
  assert.deepEqual(await api.post(follow), reply)
  assert.deepEqual(await api.post(first), receipt)
  await api.post({ ...follow, operationId: crypto.randomUUID() }, 409)
  assert.equal(calls.length, 2)
  assert.equal(calls[1].history, 1)
  assert.ok(!JSON.stringify(done).includes(follow.operationId))
  await api.close()
  const restored = await open()
  assert.deepEqual(await restored.post(first), receipt)
  assert.deepEqual(await restored.post(follow), reply)
  assert.deepEqual(await restored.resolve(follow.operationId), { accepted: true, ...reply })
  assert.equal(calls.length, 2)
  const again = await restored.post({ ...follow, revision: (await restored.state()).revision, operationId: crypto.randomUUID() })
  assert.notEqual(again.turnId, reply.turnId, 'the user may intentionally ask again')
  assert.equal((await restored.done()).thread.turns.length, 3)
  assert.equal(calls.length, 3)
})

test('an absent receipt retires a delayed request and a stopped or failed turn never restarts on replay', async t => {
  const { open, calls } = project(t)
  const api = await open()
  const { revision } = await api.state()
  const lost = { prompt: 'read', operationId: crypto.randomUUID(), revision }
  assert.deepEqual(await api.resolve(lost.operationId), { accepted: false })
  assert.deepEqual(await api.resolve(lost.operationId), { accepted: false })
  await api.post(lost, 409)
  assert.equal(calls.length, 0)
  const fail = { ...lost, prompt: 'fail', operationId: crypto.randomUUID() }
  const failed = await api.post(fail)
  assert.equal((await api.done()).thread.turns[0].state, 'failed')
  assert.deepEqual(await api.post(fail), failed)
  const stop = { ...lost, prompt: 'interrupt', operationId: crypto.randomUUID(), threadId: failed.threadId }
  const started = await api.post(stop)
  await api.close()
  const restored = await open()
  assert.deepEqual(await restored.post(stop), started)
  assert.deepEqual(await restored.resolve(stop.operationId), { accepted: true, ...started })
  await restored.post(lost, 409)
  const state = await restored.state()
  assert.equal(state.thread.turns[1].state, 'interrupted')
  assert.doesNotMatch(JSON.stringify(state), /private-provider-detail/)
  assert.equal(calls.length, 2)
})

test('a failed receipt insert cannot commit its turn or retire an unknown request inside a file transaction', () => {
  const db = new DatabaseSync(':memory:')
  try {
    db.exec('CREATE TABLE turns(id TEXT PRIMARY KEY,thread TEXT,prompt TEXT)')
    const receipts = sendReceipts(db)
    const request = { prompt: 'read', operationId: crypto.randomUUID(), revision: crypto.randomUUID() }
    db.exec('BEGIN IMMEDIATE')
    assert.throws(() => receipts.resolve(request.operationId), /文件正在保存/)
    db.exec('ROLLBACK')
    assert.equal(receipts.previous(request), undefined)
    const start = () => db.prepare('INSERT INTO turns VALUES(?,?,?)').run('one', 'thread', request.prompt)
    receipts.record(request, 'one', start)
    assert.throws(() => receipts.record(request, 'two', () => db.prepare("INSERT INTO turns VALUES('two','thread','read')").run()))
    assert.equal(db.prepare("SELECT 1 FROM turns WHERE id='two'").get(), undefined)
    assert.equal(db.isTransaction, false)
    assert.deepEqual(receipts.resolve(request.operationId), { accepted: true, threadId: 'thread', turnId: 'one' })
  } finally { db.close() }
})
