import assert from 'node:assert/strict'
import { once } from 'node:events'
import { linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { privateContent } from '../src/planner-data.ts'
import { contentCheck } from '../src/workbench-content.ts'
import { storageLimits } from '../src/workbench-storage.ts'
import { checkedDownload, clearPendingUpload, uploadFile } from '../src/workbench-transfer.ts'
import { collectWorkbench } from '../src/workbench-turn.ts'
import { nativeWorkbench } from '../src/native-workbench.ts'

function workspace(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'hg-transfer-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const files = join(dir, 'files')
  const inputs = join(files, 'initial')
  mkdirSync(inputs, { recursive: true, mode: 0o700 })
  return { dir, files, inputs }
}

test('streaming preserves real credential checks across chunks, Unicode, NUL padding and long whitespace', () => {
  for (const apiKey of ['k', '示例密钥', 'synthetic-value-long']) {
    for (const text of [
      'ok', 'token', 'think', 'task', 'think twice', 'token: 512', 'password: required', 'authorization: yes',
      'token=keyword', 'api_key = k.strip()', 'password = read_value()',
      apiKey, 'a' + apiKey, 'x 密钥 ：\n"' + apiKey, 'Bearer \t' + apiKey, 'Bearer:irrelevant',
      'sk-live-secret1234567890', 'api_key="sk_live_abc123def456"',
    ]) {
      const bytes = Buffer.from(text.replaceAll('', '\0'), 'utf8')
      for (const n of [1, 2, 3, 5, 10, bytes.length]) {
        const check = contentCheck('data.bin', apiKey)
        for (let i = 0; i < bytes.length; i += n) check.push(bytes.subarray(i, i + n))
        assert.equal(check.private(), privateContent(text, apiKey), text)
      }
    }
    const spaces = Buffer.alloc(64 * 1024, 32)
    for (const [start, end] of [['Authorization: Bearer', 'secret-token-123456'], ['Bearer', apiKey], ['密钥', ': ' + apiKey]]) {
      const check = contentCheck('data.bin', apiKey)
      for (const part of [Buffer.from(start), spaces, spaces, Buffer.from(end)]) check.push(part)
      assert.equal(check.private(), true)
    }
  }
})

test('streaming retains enough context for a different service key split over many chunks', t => {
  const before = process.env
  const value = 'synthetic-search-' + 'x'.repeat(100)
  process.env = { ...before, HG_CUSTOMIZATION_SEARCH_API_KEY: value }
  t.after(() => { process.env = before })
  const check = contentCheck('data.bin', 'planner')
  for (const character of 'item ' + value) check.push(Buffer.from(character))
  assert.equal(check.private(), true)
})

test('optional deployment settings reject malformed values and never silently switch off', () => {
  assert.deepEqual(storageLimits({}), { bytes: undefined, entries: undefined })
  assert.deepEqual(storageLimits({ HG_CUSTOMIZATION_WORKBENCH_BYTES: '5', HG_CUSTOMIZATION_WORKBENCH_ENTRIES: '6' }),
    { bytes: 5, entries: 6 })
  for (const bad of ['0', '-1', '0.3', 'NaN', '9007199254740992']) {
    assert.throws(() => storageLimits({ HG_CUSTOMIZATION_WORKBENCH_BYTES: bad }))
    assert.throws(() => storageLimits({ HG_CUSTOMIZATION_WORKBENCH_ENTRIES: bad }))
  }
})

test('incomplete transfers, private content and excess bytes leave existing files intact, even after a crash', async t => {
  const { inputs, files } = workspace(t)
  const signal = new AbortController().signal
  const payload = async function* (...parts: string[]) {
    for (const part of parts) yield Buffer.from(part)
  }
  const upload = (name: string, bytes: string[], declared?: number) =>
    uploadFile(inputs, name, payload(...bytes), 'k', { bytes: 12 }, signal, declared)
  await upload('ok', ['x'])
  await assert.rejects(upload('large', ['123456', '123456']), { statusCode: 413 })
  await assert.rejects(upload('partial', ['a'], 2), { statusCode: 400 })
  await assert.rejects(upload('private', ['Bea', 'rer ', 'k']), { statusCode: 400 })
  await assert.rejects(upload('ok', ['replacement']), { statusCode: 409 })
  assert.deepEqual(readdirSync(inputs), ['ok'])
  assert.deepEqual(readdirSync(files), ['initial'])
  const staged = join(files, '.upload')
  linkSync(join(inputs, 'ok'), staged)
  clearPendingUpload(files)
  assert.equal(readFileSync(join(inputs, 'ok'), 'utf8'), 'x')
  writeFileSync(join(inputs, 'unsafe'), 'Bearer k')
  await assert.rejects(checkedDownload(inputs, 'unsafe', 'k', signal), { statusCode: 404 })
})

test('snapshot framing validates declared lengths and counts newly created parent directories before commit', async t => {
  const { files } = workspace(t)
  async function run(entries: number, bytes: number, length: number, eof: boolean) {
    const staging = mkdtempSync(join(files, 'staging-'))
    const child = spawn(process.execPath, ['-e', `
      const header = Buffer.alloc(12)
      header.writeUInt32BE(5)
      header.writeBigUInt64BE(BigInt(process.argv[1]), 4)
      require('node:fs').writeFileSync(3, Buffer.concat([header, Buffer.from('a/b/xhi'), Buffer.alloc(process.argv[2] === 'yes' ? 12 : 0)]))
    `, String(length), eof ? 'yes' : 'no'], { env: {}, stdio: ['ignore', 'ignore', 'ignore', 'pipe'] })
    const closed = once(child, 'close')
    const ok = await collectWorkbench(child, staging, '', { bytes, entries })
    await closed
    if (ok === true) assert.equal(readFileSync(join(staging, 'a/b/x'), 'utf8'), 'hi')
    return ok instanceof Error ? ok.statusCode : ok
  }
  assert.equal(await run(3, 2, 2, true), true)
  assert.equal(await run(2, 2, 2, true), 413)
  assert.equal(await run(3, 1, 2, true), 413)
  assert.equal(await run(3, 2, 2, false), false)
  assert.notEqual(await run(3, 2, 2 ** 34, true), true)
})

test('an over-budget workbench can still serve and delete existing files without sending a model request', async t => {
  const { dir, inputs } = workspace(t)
  writeFileSync(join(inputs, 'report.txt'), 'recover')
  const ready = Promise.withResolvers<string>()
  const stop = new AbortController()
  t.mock.method(process, 'availableMemory', () => 1)
  const running = nativeWorkbench({
    dir, project: dir, harness: 'pi', harnessVersion: 'fixture', bin: '', launcher: '', skills: [], sha256: '',
    model: { model: 'fixture', baseUrl: 'http://127.0.0.1:1', apiKey: 'k', wireApi: 'openai-completions' },
    recheck() {},
  }, '/private/', stop.signal, ready.resolve)
  t.after(async () => { stop.abort(); await running })
  const url = await Promise.race([ready.promise, running.then(() => { throw new Error() })])
  const headers = { Origin: new URL(url).origin, 'Content-Type': 'application/json' }
  const post = (route: string, body: unknown) => fetch(url + 'api/' + route, { method: 'POST', headers, body: JSON.stringify(body) })
  const path = 'report.txt'
  const { revision } = await (await fetch(url + 'api/state')).json()
  assert.equal((await post('send', { prompt: 'offline', revision, operationId: crypto.randomUUID() })).status, 507)
  assert.equal(await (await fetch(url + 'api/download?path=report.txt')).text(), 'recover')
  assert.equal((await post('delete', { path, revision: 'stale' })).status, 409)
  assert.equal((await post('delete', { path, revision })).status, 200)
  assert.equal((await post('delete', { path, revision })).status, 409)
  assert.deepEqual(readdirSync(inputs), [])
})

test('binary HTTP uploads and downloads stream past the old single-file cap without using the JSON parser', async t => {
  const { dir } = workspace(t)
  const ready = Promise.withResolvers<string>()
  const stop = new AbortController()
  const running = nativeWorkbench({
    dir, project: dir, harness: 'pi', harnessVersion: 'fixture', bin: '', launcher: '', skills: [], sha256: '',
    model: { model: 'fixture', baseUrl: 'http://127.0.0.1:1', apiKey: 'k', wireApi: 'openai-completions' },
    recheck() {},
  }, '/private/', stop.signal, ready.resolve)
  t.after(async () => { stop.abort(); await running })
  const url = await Promise.race([ready.promise, running.then(() => { throw new Error() })])
  const headers = { Origin: new URL(url).origin, 'Content-Type': 'application/octet-stream' }
  const data = Buffer.alloc(64 * 1024, 0x7f)
  const body = () => new ReadableStream({
    start(controller) {
      for (let i = 0; i < 257; i++) controller.enqueue(data)
      controller.close()
    },
  })
  const upload = () => fetch(url + 'api/upload?name=large.bin', { method: 'POST', headers, body: body(), duplex: 'half' } as RequestInit)
  const res = await upload()
  assert.equal(res.status, 200)
  async function verify(query = '') {
    const saved = await fetch(url + 'api/download?path=large.bin' + query)
    assert.equal(saved.status, 200)
    assert.equal(saved.headers.get('content-length'), String(data.length * 257))
    let size = 0
    for await (const part of saved.body!) {
      assert.ok(part.every(value => value === 0x7f))
      size += part.length
    }
    assert.equal(size, data.length * 257)
  }
  await verify()
  assert.equal((await upload()).status, 409)
  const { revision } = await (await fetch(url + 'api/state')).json()
  assert.equal((await fetch(url + 'api/upload?name=large.bin&replace=' + revision,
    { method: 'POST', headers, body: 'replacement' })).status, 200)
  const { files } = await (await fetch(url + 'api/history')).json()
  const history = '&side=before&event=' + files[0].event
  // Cancelling a streamed response after the headers must release both the
  // SQLite snapshot and the exclusive transfer slot used by ZIPs and files.
  const partial = await fetch(url + 'api/download?path=large.bin' + history)
  assert.equal(partial.status, 200)
  await partial.body!.cancel()
  const timeout = AbortSignal.timeout(5_000)
  while ((await fetch(url + 'api/history', { signal: timeout })).status === 409)
    await delay(10, undefined, { signal: timeout })
  await verify(history)
})
