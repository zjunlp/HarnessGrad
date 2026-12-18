import assert from 'node:assert/strict'
import { once } from 'node:events'
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs'
import { request } from 'node:http'
import { createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import type { TaskService } from '../contract.ts'
import { EnvironmentEngine } from '../src/environments/engine.ts'
import { runEnvironment } from '../src/environments/runner.ts'
import { publicService, validateTaskService, withTaskService } from '../src/environments/task-service.ts'
import { workspaceManifest } from '../src/environments/workspace.ts'
import { serviceInput } from '../src/service-contract.ts'

const service: TaskService = {
  initial: '未提交',
  routes: [
    { method: 'POST', path: '/orders', response: '已创建', from: '未提交', to: '已提交', expect: 'forbidden' },
    { method: 'GET', path: '/list', response: '包裹 📦', from: '未提交', expect: 'required' },
    { method: 'GET', path: '/list', response: '已发货', from: '已提交', expect: 'required' },
  ],
}

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'hg-task-fixture-'))
  const engine = new EnvironmentEngine(root, 'project')
  t.after(() => {
    engine.dispose()
    rmSync(root, { recursive: true, force: true })
  })
  const attempt = {
    root, projectId: 'project', version: 'v1', operationId: 'op', attemptId: 'attempt',
    manifest: workspaceManifest, initial: serviceInput(service),
  }
  return { attempt, engine }
}

function call(socketPath: string, method: string, path: string, body?: string) {
  return new Promise<[number, string]>((resolve, reject) => {
    request({ socketPath, method, path, agent: false }, res => {
      let text = ''
      res.setEncoding('utf8').on('data', chunk => { text += chunk })
      res.once('error', reject)
      res.once('end', () => resolve([res.statusCode!, text]))
    }).once('error', reject).end(body)
  })
}

test('public operations are unique and private input identity ignores route order and grading only', () => {
  const reordered = { ...service, routes: service.routes.toReversed().map(route => ({ ...route, expect: undefined })) }
  assert.deepEqual(publicService(service), [{ method: 'GET', path: '/list' }, { method: 'POST', path: '/orders' }])
  assert.deepEqual(publicService(reordered), publicService(service))
  assert.deepEqual(serviceInput(reordered), serviceInput(service))
  assert.doesNotMatch(JSON.stringify(serviceInput(service)), /expect/)
  const changed = structuredClone(service)
  changed.routes[0].response = 'other'
  assert.notDeepEqual(serviceInput(changed), serviceInput(service))
  assert.equal(service.routes[0].method, 'POST')
})

test('a page is plain data, preserves button captions and has at least one initial action', () => {
  const browser = { title: '订单', intro: '先查询' }
  const web = { ...service, browser }
  const labeled = { ...web, routes: web.routes.map(row => ({ ...row, label: '查看 ' + row.path })) }
  assert.notDeepEqual(serviceInput(web), serviceInput(service))
  assert.notDeepEqual(serviceInput(web), serviceInput(labeled))
  assert.deepEqual(serviceInput(labeled).browser, browser)
  assert.deepEqual(serviceInput(web), serviceInput({ ...web,
    routes: service.routes.toReversed().map(row => ({ ...row, label: row.method + ' ' + row.path })),
  }))
  assert.throws(() => validateTaskService({ ...service, routes: labeled.routes }), /浏览器模式/)
  assert.throws(() => validateTaskService({ ...web, initial: '别处' }), /初始页面/)
  for (const page of [null, {}, { title: ' ' }, { title: 'Demo', url: 'https://example.invalid' },
    { title: 'Demo', intro: 1 }, { title: 'Demo', html: '<script>' }])
    assert.throws(() => validateTaskService({ ...web, browser: page } as TaskService), /页面标题/)
})

test('loss of a browser acknowledgement cannot erase a write or produce a passing seal', {
  skip: process.env.HG_CUSTOMIZATION_PLAYWRIGHT ? false : 'Set HG_CUSTOMIZATION_PLAYWRIGHT for Chromium',
}, async t => {
  const { attempt, engine } = fixture(t)
  const spec = { ...service, browser: { title: '订单' } }
  await assert.rejects(runEnvironment(attempt, session => {
    const record = session.record.bind(session)
    t.mock.method(session, 'record', (key: string, value: unknown) => {
      if (key === 'browser-action-1') throw new Error('lost page evidence')
      return record(key, value)
    })
    return withTaskService(spec, session, t.signal, async socket => {
      assert.deepEqual(await call(socket, 'POST', '/browser/2'), [503, ''])
      assert.deepEqual(await call(socket, 'POST', '/browser/2'), [503, ''])
      return 'done'
    })
  }), /记录失败/)
  const seal = engine.lookup(attempt.operationId)!.seal!
  assert.equal(seal.complete, false)
  const evidence = engine.read(seal)
  assert.equal(evidence.reason, 'failed')
  assert.deepEqual(evidence.events.map(event => event.id), ['service-open', 'service-call-1', 'service-close'])
  assert.deepEqual(evidence.events[1].data, { method: 'POST', path: '/orders', status: 200 })
})

test('invalid, ambiguous or inconsistent service definitions fail before dispatch', () => {
  const route = service.routes[0]
  for (const path of ['http://host/items', '//host', 'file:///etc', '..', '/.', '/../a', '/a/..', '/%2e%2e',
    '/a\\b', '/a//b', '/x?secret', '/x#frag', '/x\n', '/x '])
    assert.throws(() => validateTaskService({ routes: [{ ...route, path }] }), /路径/)
  for (const data of [
    null, {}, { routes: [] }, { routes: [null] }, { initial: ' ', routes: [route] },
    ...[{ method: 'HEAD' }, { response: 1 }, { response: '\uD800' }, { from: '' },
      { to: false }, { expect: 'never' }].map(value => ({ routes: [{ ...route, ...value }] })),
  ]) assert.throws(() => validateTaskService(data as TaskService), /[\u4e00-\u9fa5]/)
  for (const from of [route.from, undefined]) {
    const routes = [route, { ...route, from }]
    assert.throws(() => validateTaskService({ routes }), /重叠/)
    assert.throws(() => validateTaskService({ routes: routes.toReversed() }), /重叠/)
  }
  assert.throws(() => validateTaskService({ routes: [route, { ...route, from: 'another', expect: undefined }] }), /一致/)
  assert.throws(() => validateTaskService({ routes: [] }, en => en), /at least one/)
})

test('service commits declared calls in order, redacts undeclared paths and bodies, and isolates attempts', async t => {
  const { attempt, engine } = fixture(t)
  const sockets: string[] = []
  for (const id of ['a', 'b']) {
    const run = { ...attempt, attemptId: id, operationId: id }
    const outcome = await runEnvironment(run, session => withTaskService(service, session, undefined, async socket => {
      sockets.push(socket)
      assert.equal(statSync(socket).isSocket(), true)
      assert.equal(statSync(dirname(socket)).mode & 0o077, 0)
      assert.equal(readdirSync(dirname(socket)).length, 1)
      assert.deepEqual(await call(socket, 'GET', '/list?private-url'), [404, ''])
      assert.deepEqual(await call(socket, 'GET', '/private-url'), [404, ''])
      assert.deepEqual(await call(socket, 'PATCH', '/orders'), [404, ''])
      assert.deepEqual(await call(socket, 'GET', '/list'), [200, '包裹 📦'])
      assert.equal(engine.events(id).at(-1)?.id, 'service-call-1')
      const writes = await Promise.all([1, 2].map(() => call(socket, 'POST', '/orders', 'private-body')))
      assert.deepEqual(writes.sort(), [[200, '已创建'], [409, '']])
      const [status, body] = await call(socket, 'OPTIONS', '/')
      assert.equal(status, 200)
      const view = JSON.parse(body)
      assert.ok(view.available.some((op: { path:string }) => op.path === '/list'))
      assert.ok(!view.available.some((op: { method:string }) => op.method === 'POST'))
      assert.deepEqual(view.calls.map((call: { status:number }) => call.status), [200, 200, 409])
      assert.doesNotMatch(body, /expect|response|from|已提交|private/)
      assert.deepEqual(await call(socket, 'GET', '/list'), [200, '已发货'])
      return 'answer'
    }))
    const calls = [
      { method: 'GET', path: '/list', status: 200 },
      { method: 'POST', path: '/orders', status: 200 },
      { method: 'POST', path: '/orders', status: 409 },
      { method: 'GET', path: '/list', status: 200 },
    ]
    assert.deepEqual(outcome.result, { result: 'answer', evidence: { calls, state: '已提交' } })
    assert.deepEqual(outcome.evidence.events.map(e => e.data), [
      { type: 'open' }, ...calls, { type: 'close', reason: 'completed' },
    ])
    assert.doesNotMatch(JSON.stringify(outcome.evidence.events), /private|expect|forbidden|包裹|已提交|已创建|\.sock/)
    assert.equal(existsSync(dirname(sockets.at(-1)!)), false)
    assert.deepEqual(await runEnvironment(run, () => assert.fail('replayed')), outcome)
  }
  assert.notEqual(sockets[0], sockets[1])
})

test('a stateless service can return an empty response and leaves no state in the evidence', async t => {
  const { attempt } = fixture(t)
  const spec: TaskService = { routes: [{ method: 'PUT', path: '/', response: '' }] }
  const run = { ...attempt, initial: serviceInput(spec) }
  const result = await runEnvironment(run, session =>
    withTaskService(spec, session, undefined, socket => call(socket, 'PUT', '/')))
  assert.deepEqual(result.result, { result: [200, ''], evidence: { calls: [{ method: 'PUT', path: '/', status: 200 }] } })
})

test('abort revokes a held connection, removes the socket and leaves incomplete evidence', async t => {
  const { attempt, engine } = fixture(t)
  const controller = new AbortController()
  const signal = controller.signal
  signal.addEventListener('abort', event => event.stopImmediatePropagation(), { once: true })
  let path = ''
  const reason = new Error('stop')
  await assert.rejects(runEnvironment({ ...attempt, signal }, session =>
    withTaskService(service, session, signal, async socket => {
      path = socket
      const held = createConnection(socket)
      held.on('error', () => {})
      t.after(() => { held.destroy() })
      await once(held, 'connect')
      controller.abort(reason)
      return new Promise<never>(() => {})
    })), error => error === reason)
  assert.equal(existsSync(dirname(path)), false)
  const seal = engine.lookup(attempt.operationId)!.seal!
  assert.equal(seal.complete, false)
  assert.equal(engine.read(seal).reason, 'cancelled')
  assert.deepEqual(engine.events(attempt.operationId).at(-1)?.data, { type: 'close', reason: 'cancelled' })
})

test('actor and journal failures cannot produce a completed service history', async t => {
  const { attempt, engine } = fixture(t)
  const failure = new Error('actor failed')
  for (const id of ['actor', 'journal']) {
    let path = ''
    const run = { ...attempt, operationId: id, attemptId: id }
    await assert.rejects(runEnvironment(run, session => {
      const record = session.record.bind(session)
      t.mock.method(session, 'record', (key: string, value: unknown) => {
        if (id === 'journal' && key === 'service-call-1') throw new Error('storage unavailable')
        return record(key, value)
      })
      return withTaskService(service, session, undefined, async socket => {
        path = socket
        if (id === 'actor') throw failure
        assert.deepEqual(await call(socket, 'POST', '/orders'), [503, ''])
        assert.deepEqual(await call(socket, 'GET', '/list'), [503, ''])
        return 'claimed success'
      })
    }), error => id === 'actor' ? error === failure : error instanceof Error && /记录失败/.test(error.message))
    assert.equal(existsSync(dirname(path)), false)
    const seal = engine.lookup(id)!.seal!
    assert.equal(seal.complete, false)
    assert.equal(engine.read(seal).reason, 'failed')
    assert.deepEqual(engine.events(id).map(e => e.data), [{ type: 'open' }, { type: 'close', reason: 'failed' }])
  }
})
