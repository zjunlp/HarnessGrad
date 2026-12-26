import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { connect, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { Records } from '../src/records.ts'

function fixture(t: TestContext, useDefault = false) {
  const root = mkdtempSync(join(tmpdir(), 'hg-launch-'))
  const home = join(root, useDefault ? '.local/share/harnessgrad/customization-v2' : 'state')
  const distDir = join(root, 'console-dist-v2')
  const path = join(home, 'customization.sqlite')
  const descriptor = join(home, 'service.json')
  mkdirSync(home, { recursive: true, mode: 0o700 })
  mkdirSync(distDir, { recursive: true, mode: 0o700 })
  writeFileSync(join(distDir, 'index.html'), '<!doctype html><div id="console-root" data-console="v2"></div>')
  t.after(() => rmSync(root, { recursive: true, force: true }))

  // A successful startup claims these synthetic tickets and pauses them for
  // incompatible configuration. No model credentials reach the launcher.
  const records = new Records(path)
  const ids = ['z', 'a']
  for (const id of ids)
    records.enqueue(undefined, () => ({
      id,
      goal: id,
      title: id,
      stage: 'queued',
      mode: 'offline',
      actor: 'fixture',
      planner: 'fixture',
      harnessVersion: 'fixture',
      createdAt: 1,
      updatedAt: 1,
      resumable: true,
      activities: [],
      attempts: [],
    }))
  records.close()

  function launch(target: number | '--headless', python = '/usr/bin/python3') {
    const child = spawn(process.execPath, [join(import.meta.dirname, '../src/main.ts'), String(target)], {
      cwd: root,
      detached: true,
      env: {
        PATH: '/usr/bin:/bin',
        HOME: root,
        TMPDIR: root,
        HG_CUSTOMIZATION_DIR: useDefault ? undefined : home,
        HG_CUSTOMIZATION_PYTHON: python,
        HG_CONSOLE_DIST_DIR: distDir,
      },
    })
    let stdout = ''
    let stderr = ''
    const ready = Promise.withResolvers<void>()
    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      stdout += chunk
      if (/定制 Harness http|定制服务已就绪/.test(stdout)) ready.resolve()
    })
    child.stderr.setEncoding('utf8').on('data', (chunk) => {
      stderr += chunk
    })
    // The child and its Console inherit their own process group. A leaked
    // Console would keep stdout open even after the launcher received SIGKILL.
    let expired = false
    const timeout = setTimeout(() => {
      expired = true
      process.kill(-child.pid!, 'SIGKILL')
    }, 20_000)
    const closed = once(child, 'close').then(([code, signal]) => {
      clearTimeout(timeout)
      assert.ok(!expired, 'test launcher or Console failed to exit')
      return { stdout, stderr, code, signal }
    })
    async function started() {
      await Promise.race([ready.promise, closed.then((result) => assert.fail(result.stderr || result.stdout))])
      if (target !== '--headless')
        assert.ok(stdout.split('\n').includes(`定制 Harness http://127.0.0.1:${target}/domain.html`), stdout)
      const service = JSON.parse(readFileSync(descriptor, 'utf8'))
      assert.equal(service.pid, child.pid)
      return service.socket as string
    }
    return { child, closed, started }
  }
  function checkQueue(dispatched: boolean) {
    const db = new Records(path)
    try {
      assert.deepEqual(db.queuedIds(), dispatched ? [] : ids)
      for (const id of ids) {
        const run = db.get(id)!
        assert.equal(run.stage, dispatched ? 'paused' : 'queued')
        if (dispatched) assert.match(run.activities.at(-1)!.text, /恢复本次使用的模型/)
        else assert.deepEqual(run.activities, [])
      }
    } finally {
      db.close()
    }
  }
  return { descriptor, launch, checkQueue }
}

async function localPort() {
  let connections = 0
  const server = createServer((socket) => {
    connections++
    socket.destroy()
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  return { server, port: address.port, connections: () => connections }
}

test('an occupied Console port leaves pending tickets untouched and never probes the existing listener', async (t) => {
  const { launch, checkQueue, descriptor } = fixture(t)
  const occupied = await localPort()
  t.after(() => occupied.server.close())
  const failed = await launch(occupied.port).closed
  assert.equal(failed.code, 1)
  assert.match(failed.stderr, new RegExp(`Port ${occupied.port} is already in use.*--port`))
  assert.doesNotMatch(failed.stdout, /定制 Harness http/)
  assert.equal(existsSync(descriptor), false)
  assert.equal(occupied.connections(), 0)
  assert.equal(occupied.server.listening, true)
  checkQueue(false)
})

test('a missing interpreter preserves tickets, then a headless launch dispatches after binding its socket', async (t) => {
  const { launch, checkQueue, descriptor } = fixture(t)
  const failed = await launch(4460, '/missing/test/python').closed
  assert.equal(failed.code, 1)
  assert.match(failed.stderr, /Console 未就绪/)
  assert.equal(existsSync(descriptor), false)
  checkQueue(false)
  const cli = launch('--headless')
  await cli.started()
  cli.child.kill('SIGTERM')
  assert.equal((await cli.closed).code, 0)
  assert.equal(existsSync(descriptor), false)
  checkQueue(true)
})

test('Console serves customization and its registry without the Python workflow', async (t) => {
  const { launch, descriptor } = fixture(t, true)
  const { server, port } = await localPort()
  server.close()
  await once(server, 'close')
  const service = launch(port)
  try {
    await service.started()
    assert.ok(existsSync(descriptor))
    const get = (path: string) => fetch(`http://127.0.0.1:${port}${path}`)
    for (const path of ['/domain.html', '/plugins.html']) {
      const reply = await get(path)
      assert.equal(reply.status, 200, path)
      const html = await reply.text()
      assert.match(html, /id="console-root"/)
      assert.match(html, /data-console="v2"/)
    }
    for (const path of [
      '/api/customization/status',
      '/api/customization/settings',
      '/api/customization/library',
      '/api/settings',
    ]) {
      const reply = await get(path)
      assert.equal(reply.status, 200, path)
      const body = await reply.json()
      assert.ok(body && typeof body === 'object')
      if (path === '/api/settings') assert.equal('domain_models' in body, false)
    }
    for (const path of ['/api/domain', '/api/domain/base-harnesses', '/api/plugins', '/api/plugins/detail']) {
      const reply = await get(path)
      assert.equal(reply.status, 404, path)
      await reply.body?.cancel()
    }
  } finally {
    service.child.kill('SIGTERM')
    await service.closed
  }
})

test('killing the launcher releases its Console port for restart, then clean shutdown removes the endpoint', async (t) => {
  const { launch, checkQueue, descriptor } = fixture(t)
  const { server, port } = await localPort()
  server.close()
  await once(server, 'close')
  const first = launch(port)
  await first.started()
  first.child.kill('SIGKILL')
  assert.equal((await first.closed).signal, 'SIGKILL')
  checkQueue(true)
  const retry = launch(port)
  await retry.started()
  retry.child.kill('SIGTERM')
  assert.equal((await retry.closed).code, 0)
  assert.equal(existsSync(descriptor), false)
})

test('a stalled local upload cannot hold the service lock after shutdown', async (t) => {
  const { launch, descriptor } = fixture(t)
  const cli = launch('--headless')
  const socket = await cli.started()
  const client = connect(socket)
  t.after(() => client.destroy())
  client.write(
    'POST /api/customization/runs HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\n' +
      'Expect: 100-continue\r\nContent-Length: 2000\r\n\r\n',
  )
  const [reply] = await once(client, 'data')
  assert.match(reply.toString(), /100 Continue/)
  client.write('{')
  cli.child.kill('SIGTERM')
  assert.equal((await cli.closed).code, 0)
  assert.equal(existsSync(descriptor), false)
  assert.equal(existsSync(socket), false)
})
