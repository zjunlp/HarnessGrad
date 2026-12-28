import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { tryoutInput, type Tryout } from '../src/tryout-input.ts'
import { nativeFixture } from './native-fixture.ts'
import { tryoutApp } from './tryout-live.ts'
import { chatReply } from './workbench-live.ts'

const scenario: Tryout & Required<Pick<Tryout, 'service'>> = {
  action: 'start', archiveSha256: 'a'.repeat(64), prompt: '读取最新库存，写入结果。',
  inputs: { 'tag.txt': Buffer.from('编号: ').toString('base64') }, outputs: ['result.csv'],
  service: { initial: 'ready', routes: [
    { method: 'GET', path: '/counter', from: 'ready', response: '42', to: 'done' },
  ] },
}

test('a simulation keeps binary inputs intact and rejects hidden files, configuration and scoring data', () => {
  const parse = (changes: Partial<Tryout>) => tryoutInput({ ...scenario, ...changes }, ['synthetic-secret', 'synthetic-planner'])
  const data = Buffer.of(0, 255, 1, 2, 3)
  const result = parse({ inputs: { ...scenario.inputs, 'stamp.bin': data.toString('base64') } })
  assert.equal(result.files!.inputs['tag.txt'], '编号: ')
  assert.equal(result.files!.inputs['stamp.bin'], data.toString('base64'))
  assert.deepEqual({ ...result.files!.encodings }, { 'stamp.bin': 'base64', 'result.csv': 'base64' })
  assert.match(result.prompt, /result.csv/)
  for (const path of ['../private', '.env', 'a/AGENTS.md', 'package.json', 'node_modules/x', 'opencode.jsonc',
    'a/.pi/mcp.json', 'folder/auth.json', 'NUL\0', '/tmp/x', '../config.toml', 'dir//file', 'a\\b']) {
    assert.throws(() => parse({ inputs: { [path]: '' } }))
    assert.throws(() => parse({ outputs: [path] }))
  }
  assert.throws(() => parse({ outputs: ['tag.txt'] }))
  assert.throws(() => parse({ outputs: ['X', 'x'] }))
  assert.throws(() => parse({ service: { routes: [{ ...scenario.service.routes[0], expect: 'required' }] } }))
  assert.throws(() => parse({ inputs: { 'bad.txt': 'not-base64' } }))
  assert.throws(() => parse({ prompt: 'synthetic-secret' }))
  assert.throws(() => parse({ prompt: 'synthetic-planner' }))
  assert.throws(() => parse({ inputs: { 'key.txt': Buffer.from('synthetic-secret').toString('base64') } }))
})

test('the private simulation API resets state, never dispatches stale requests and recovers without replay',
  { ...nativeFixture('pi'), timeout: 90_000 }, async t => {
    const inFlight = Promise.withResolvers<void>()
    const stopping = Promise.withResolvers<void>()
    const command = 'cat tag.txt > result.csv && /bin/node /run/task-client.mjs GET /counter >> result.csv'
    const bench = await tryoutApp(t, (res, index) => {
      if ([1, 3, 5].includes(index)) chatReply(res, index, { name: 'bash', args: { command } })
      else if (index === 4) inFlight.resolve()
      else if (index === 7) res.writeHead(403).end('private model failure')
      else if (index === 8) stopping.resolve()
      else chatReply(res, index)
    })
    const { digest, path, id, records } = bench
    const original = records.get(id)
    const get = (suffix = '') => bench.app.inject({ url: path + suffix })
    const post = (payload: object, revision?: string) => bench.app.inject({
      method: 'POST', url: path + (revision ? '?modelRevision=' + revision : ''), payload,
    })
    const attempt = { ...scenario, archiveSha256: digest }
    const cancel = (id: string) => post({ action: 'cancel', archiveSha256: digest, id })
    async function start() {
      const reply = await post(attempt, initial.modelRevision)
      assert.equal(reply.statusCode, 200, reply.body)
      return reply.json().id as string
    }
    async function done() {
      for (;;) {
        const reply = await get()
        assert.equal(reply.statusCode, 200, reply.body)
        if (!reply.json().active) return reply.json()
        await delay(100, undefined, { signal: t.signal })
      }
    }
    const initial = await done()
    assert.deepEqual(initial.attempts, [])
    assert.equal(initial.state, 'ready')
    assert.equal(initial.modelEndpoint, 'loopback')
    assert.match(initial.modelRevision, /^[a-f0-9]{64}$/)
    assert.doesNotMatch(JSON.stringify(initial), /127\.0\.0\.1|private-loopback-test-key/)
    // Settings were edited in a different tab while the user was preparing
    // files. The stale POST must not dispatch or create a local attempt.
    const actor = bench.runtime.actor
    bench.runtime.actor = { ...actor, baseUrl: 'https://other.example.invalid/v1' }
    const changed = await done()
    assert.equal(changed.modelEndpoint, 'remote')
    assert.doesNotMatch(JSON.stringify(changed), /other\.example|private-loopback-test-key/)
    assert.notEqual(initial.modelRevision, changed.modelRevision)
    bench.runtime.actor = actor
    const stale = await post(attempt, changed.modelRevision)
    assert.equal(stale.statusCode, 409)
    assert.equal(stale.json().code, 'model_changed')
    assert.equal(existsSync(join(bench.home, 'tryouts')), false)
    for (const change of [
      { attachments: [{ name: 'lost.txt', content: 'unused' }] }, { files: { 'lost.txt': 'unused' } },
      { environment: 'production' }, { plan: { id: 'catalog' } }, { serviceSocket: '/private.sock' },
      { service: { origin: 'https://example.invalid', routes: [] } },
      { service: { routes: [{ method: 'GET', path: 'https://example.invalid', response: 'ok' }] } },
      { service: { routes: [{ ...scenario.service.routes[0], expect: 'forbidden' }] } },
      { inputs: { 'AGENTS.md': '' } }, { outputs: ['.env'] }, { prompt: '\0' },
    ]) assert.equal((await post({ ...attempt, ...change })).statusCode, 400)
    assert.equal((await post(scenario)).statusCode, 409)
    assert.equal(bench.requests.length, 0)
    assert.equal(existsSync(join(bench.home, 'tryouts')), false)
    const first = await start()
    const saved = await done()
    assert.equal(saved.selected.state, 'completed', saved.selected.message)
    assert.equal(saved.selected.finalState, 'done')
    assert.deepEqual(saved.selected.audit, { coverage: 'complete', requests: [
      { request: 1, tool: 'direct', method: 'GET', path: '/counter', status: 200, outcome: 'written', fromState: 1, toState: 2 },
    ] })
    assert.deepEqual(saved.selected.operations, [{ method: 'GET', path: '/counter', status: 200 }])
    const fetchFile = (attemptId: string) => get('/download?attempt=' + attemptId + '&path=result.csv')
    const file = await fetchFile(first)
    assert.equal(file.statusCode, 200)
    assert.equal(file.body, '编号: 42')
    assert.equal(file.headers['content-type'], 'application/octet-stream')
    assert.match(String(file.headers['content-disposition']), /^attachment;/)
    assert.equal((await get('/download?attempt=' + first + '&path=tag.txt')).statusCode, 404)
    assert.equal((await get('?attempt=unknown')).statusCode, 404)
    const second = await start()
    await inFlight.promise
    const pending = (await get()).json()
    assert.equal(pending.active, second)
    assert.equal(pending.selected.audit, undefined)
    assert.equal((await post(attempt)).statusCode, 409)
    assert.equal((await cancel(first)).statusCode, 409)
    assert.equal((await cancel(second)).statusCode, 200)
    const interrupted = (await done()).selected
    assert.equal(interrupted.state, 'interrupted')
    assert.deepEqual(interrupted.audit, { ...saved.selected.audit, coverage: 'partial' })
    assert.equal((await fetchFile(second)).statusCode, 404)
    await start()
    assert.deepEqual((await done()).selected.operations, saved.selected.operations)
    await start()
    const failed = await done()
    assert.equal(failed.selected.state, 'failed')
    assert.deepEqual(failed.selected.audit, { coverage: 'partial', requests: [] })
    assert.doesNotMatch(JSON.stringify(failed), /private model failure/)
    await start()
    await stopping.promise
    await bench.restart()
    const restored = await done()
    assert.equal(restored.selected.state, 'interrupted')
    assert.equal(restored.attempts.length, 5)
    assert.deepEqual((await get('?attempt=' + first)).json().selected, saved.selected)
    assert.equal((await fetchFile(first)).body, '编号: 42')
    assert.equal(bench.requests.length, 8)
    for (const req of bench.requests)
      assert.doesNotMatch(req.payload, /old-attachment|old-service|GET \/old|private-loopback-test-key/)
    assert.deepEqual(records.get(id), original)
    assert.equal(existsSync(join(bench.home, 'workbenches')), false)
  })

test('a standalone task collects only selected files and does not teach the output layout',
  { ...nativeFixture('pi'), timeout: 60_000 }, async t => {
    const bench = await tryoutApp(t, (res, n) => {
      if (n === 1) chatReply(res, n, { name: 'bash', args: {
        command: 'test ! -e /run/task.sock && cat tag.txt > hidden-instructions.txt',
      } })
      else chatReply(res, n)
    })
    const { digest, path, id, records } = bench
    const original = records.get(id)
    const { service: _service, ...payload } = scenario
    const submitted = await bench.app.inject({
      method: 'POST', url: path,
      payload: { ...payload, archiveSha256: digest, shareOutputPaths: false, outputs: ['hidden-instructions.txt'] },
    })
    assert.equal(submitted.statusCode, 200, submitted.body)
    const state = async () => (await bench.app.inject({ url: path })).json()
    while ((await state()).active) await delay(100, undefined, { signal: t.signal })
    const { selected } = await state()
    assert.equal(selected.state, 'completed', selected.message)
    assert.equal(selected.pathsShown, false)
    assert.equal(selected.standalone, true)
    assert.equal(selected.audit, undefined)
    assert.deepEqual(selected.files, [{ path: 'hidden-instructions.txt', size: Buffer.byteLength('编号: ') }])
    assert.match(bench.requests[0].payload, /tag\.txt/)
    assert.doesNotMatch(bench.requests[0].payload, /hidden-instructions|task-client|\/counter/)
    await bench.restart()
    assert.deepEqual((await state()).selected, selected)
    assert.deepEqual(records.get(id), original)
  })

test('tryouts without output hints collect actual submissions, explicit paths stay fixed', () => {
  const { service: _service, outputs: _outputs, ...payload } = scenario
  const open = tryoutInput({ ...payload, inputs: {} }, [])
  assert.equal(open.prompt, scenario.prompt)
  assert.equal(open.files.outputMode, 'open')
  assert.deepEqual(open.files.outputs, [])
  assert.deepEqual(open, tryoutInput({ ...payload, inputs: {}, outputs: [] }, []))
  const hidden = tryoutInput({ ...scenario, shareOutputPaths: false }, [])
  assert.equal(hidden.prompt, scenario.prompt)
  assert.deepEqual(hidden.files?.outputs, ['result.csv'])
  assert.equal(hidden.files.outputMode, 'fixed')
  assert.deepEqual(hidden.service, scenario.service)
})

test('the same task runs with and without the delivery in two isolated sessions only on explicit request',
  { ...nativeFixture('pi'), timeout: 90_000 }, async t => {
    const blocked = Promise.withResolvers<void>()
    const bench = await tryoutApp(t, (res, n) => {
      if (n === 5) return blocked.resolve()
      if (n === 1 || n === 3) {
        const command = 'test ! -f result.csv && cat tag.txt > result.csv && ' +
          '/bin/node /run/task-client.mjs GET /counter >> result.csv && ' +
          'echo ' + (n === 1 ? 'first' : 'second') + ' >> result.csv'
        return chatReply(res, n, { name: 'bash', args: { command } })
      }
      chatReply(res, n)
    })
    const { path, digest } = bench
    const get = async (suffix = '') => (await bench.app.inject({ url: path + suffix })).json()
    const start = (revision?: string) => bench.app.inject({
      method: 'POST', url: path + (revision ? '?modelRevision=' + revision : ''),
      payload: { ...scenario, archiveSha256: digest, compare: true },
    })
    assert.equal((await start()).statusCode, 409)
    assert.equal((await get()).attempts.length, 0)
    const current = (await get()).modelRevision
    const result = await start(current)
    assert.equal(result.statusCode, 200, result.body)
    const first = result.json().id
    while ((await get()).active) await delay(100, undefined, { signal: t.signal })
    const { attempts, selected, peer } = await get()
    assert.equal(attempts.length, 2)
    assert.equal(selected.id, first)
    assert.notEqual(first, peer.id)
    assert.equal(selected.model, bench.runtime.actor.model)
    assert.equal(peer.harnessVersion, selected.harnessVersion)
    assert.deepEqual(selected.pair, { side: 'delivered', other: peer.id })
    assert.deepEqual(peer.pair, { side: 'bare', other: first })
    for (const side of [selected, peer]) {
      assert.equal(side.state, 'completed', side.message)
      assert.equal(side.finalState, 'done')
      assert.ok(side.elapsedMs > 0)
      assert.equal(side.audit.requests[0].fromState, 1)
      const file = await bench.app.inject({ url: path + '/download?attempt=' + side.id + '&path=result.csv' })
      assert.equal(file.statusCode, 200)
      assert.match(file.body, side.id === first ? /42.*first/s : /42.*second/s)
    }
    assert.equal((await start(current)).statusCode, 409)
    assert.equal(bench.requests.length, 4)
    assert.match(bench.requests[0].payload, /binary-receipt|X712/)
    assert.doesNotMatch(bench.requests[2].payload, /binary-receipt|X712|first\\n/)
    await bench.restart()
    const other = await get('?attempt=' + peer.id)
    assert.deepEqual(other.selected, peer)
    assert.deepEqual(other.peer, selected)
    assert.equal((await start(current)).statusCode, 409)
    const cancelled = (await start((await get()).modelRevision)).json().id
    await blocked.promise
    const pending = await get()
    assert.equal(pending.active, cancelled)
    assert.equal(pending.selected.executing, true)
    assert.equal(pending.peer.executing, undefined)
    const stop = await bench.app.inject({ method: 'POST', url: path,
      payload: { action: 'cancel', archiveSha256: digest, id: cancelled } })
    assert.equal(stop.statusCode, 200, stop.body)
    const stopped = await get()
    assert.equal(stopped.selected.state, 'interrupted')
    assert.equal(stopped.peer.state, 'interrupted')
    assert.equal(stopped.peer.notStarted, true)
    assert.equal(stopped.peer.audit, undefined)
    assert.equal(stopped.selected.notStarted, undefined)
    assert.equal(bench.requests.length, 5)
    assert.equal((await get('?attempt=' + first)).peer.id, peer.id)
  })
