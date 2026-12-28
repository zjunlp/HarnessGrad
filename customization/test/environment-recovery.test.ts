import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import {
  EnvironmentEngine, EnvironmentPending, assessCart, cartManifest, recoverEnvironment,
  runEnvironment, workspaceManifest,
} from '../src/environments/index.ts'
import { sha256 } from '../src/environments/store.ts'

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'hg-env-recovery-'))
  const engine = new EnvironmentEngine(root, 'project')
  t.after(() => {
    engine.dispose()
    rmSync(root, { recursive: true, force: true })
  })
  const request = { attemptId: 'case', version: 'v1', manifest: cartManifest, initial: [] }
  return { root, engine, request }
}

const moduleURL = new URL('../src/environments/index.ts', import.meta.url).href

test('a killed worker can lose the creation response or the seal response without causing a second instance or charge', t => {
  const { root, request, engine } = fixture(t)
  for (const fault of ['reserve', 'create', 'dispatch', 'seal']) {
    const spec = { ...request, attemptId: fault }
    const script = `
      import { EnvironmentEngine } from ${JSON.stringify(moduleURL)}
      const engine = new EnvironmentEngine(${JSON.stringify(root)}, 'project')
      const operation = ${JSON.stringify(fault)}, spec = ${JSON.stringify(spec)}
      const stop = at => { if (operation === at) process.kill(process.pid, 'SIGKILL') }
      engine.reserve(operation, spec)
      stop('reserve')
      engine.start(operation, spec)
      stop('create')
      const session = engine.claim(operation)
      session.dispatch()
      stop('dispatch')
      session.record('one', { type: 'add', item: 'plum' })
      session.seal('completed', 'accepted')
      stop('seal')
    `
    // Only the disposable worker terminates itself. The controller does not
    // receive its session ID or a completion message through IPC.
    const proc = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      env: {}, encoding: 'utf8', timeout: 10_000,
    })
    assert.equal(proc.signal, 'SIGKILL', proc.stderr)
    const seen = engine.lookup(fault)!
    if (fault === 'reserve') {
      assert.equal(seen.phase, 'reserved')
      assert.equal(seen.sessionId, undefined)
      assert.equal(engine.start(fault, spec).requestDigest, seen.requestDigest)
    } else if (fault === 'create') {
      assert.equal(seen.phase, 'active')
      assert.equal(engine.start(fault, spec).sessionId, seen.sessionId)
      assert.equal(engine.start(fault, spec).sessionId, seen.sessionId)
    } else if (fault === 'dispatch') {
      assert.equal(seen.phase, 'issued')
      assert.throws(() => engine.claim(fault, { takeover: seen.generation }), EnvironmentPending)
      assert.throws(() => recoverEnvironment(root, 'project', fault), EnvironmentPending)
      assert.equal(engine.lookup(fault)?.collections, 0)
    } else {
      assert.equal(seen.phase, 'sealed')
      assert.equal(seen.collections, 0)
      const first = recoverEnvironment(root, 'project', fault)!
      assert.equal(first.result, 'accepted')
      assert.equal(first.receipt.evidenceDigest, seen.seal?.evidenceDigest)
      assert.deepEqual(recoverEnvironment(root, 'project', fault), first)
      assert.equal(engine.lookup(fault)?.collections, 1)
      assert.equal(engine.lookup(fault)?.phase, 'closed')
    }
  }
})

test('the current generation rejects the late writer and reuses an accepted operation after takeover', t => {
  const { engine, request, root } = fixture(t)
  engine.start('op', request)
  const older = engine.claim('op')
  const observer = engine.observer('op')
  assert.deepEqual(Object.keys(observer), ['events'])
  older.record('a', { type: 'add', item: 'one' })
  assert.equal(observer.events().length, 1)
  const second = new EnvironmentEngine(root, 'project')
  try {
    assert.throws(() => second.claim('op'), EnvironmentPending)
    const newer = second.claim('op', { takeover: older.generation })
    assert.throws(() => engine.claim('op', { takeover: older.generation }), EnvironmentPending)
    assert.throws(() => older.record('b', { type: 'order' }), /接管/)
    assert.throws(() => older.seal('cancelled', 'late'), /接管/)
    assert.equal(newer.record('a', { type: 'add', item: 'one' }), 1)
    assert.equal(newer.record('b', { type: 'add', item: 'two' }), 2)
    const done = newer.seal('completed', 'ok')
    assert.deepEqual(older.seal('cancelled', 'late'), done)
    assert.throws(() => newer.record('c', {}), /封存/)
    assert.equal(engine.collect(done).reason, 'completed')
    assert.equal(second.collect(done).events.length, 2)
    engine.close('op')
    assert.deepEqual(second.events('op', 1), [{ seq: 2, id: 'b', data: { type: 'add', item: 'two' } }])
    assert.equal(second.lookup('op')?.collections, 1)
    assert.deepEqual(observer.events(1), second.events('op', 1))
  } finally {
    second.dispose()
  }
})

test('expired leases reject new writes and collect-only instances never allow takeover', async t => {
  const { engine, request } = fixture(t)
  engine.start('op', { ...request, manifest: workspaceManifest })
  const session = engine.claim('op', { ttlMs: 1 })
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.throws(() => session.record('late', {}), /过期/)
  assert.throws(() => engine.claim('op', { takeover: session.generation }), EnvironmentPending)
})

test('unknown side effects keep the dispatch pending and no second run is issued', async t => {
  const { engine, root, request } = fixture(t)
  let calls = 0
  const run = () => runEnvironment({ ...request, root, projectId: 'project', operationId: 'op' }, () => {
    calls++
    throw new EnvironmentPending()
  })
  await assert.rejects(run(), EnvironmentPending)
  await assert.rejects(run(), EnvironmentPending)
  assert.equal(calls, 1)
  assert.equal(engine.lookup('op')?.phase, 'issued')
})

test('an observed incomplete initial reset stops creation before granting write access', t => {
  const { engine, request } = fixture(t)
  assert.throws(() => engine.start('op', request, ['leftover']), /初态/)
  assert.equal(engine.lookup('op')?.phase, 'reserved')
  assert.throws(() => engine.claim('op'), EnvironmentPending)
})

test('a missing event blocks the negative conclusion, but an observed order still refutes it', t => {
  const { root, engine, request } = fixture(t)
  for (const attemptId of ['missing', 'observed']) {
    engine.start(attemptId, { ...request, attemptId })
    const session = engine.claim(attemptId)
    session.record('reset', { type: 'reset', items: ['plum'] })
    session.record('lost', { type: 'order' })
    if (attemptId === 'observed') session.record('retained', { type: 'order' })
    const db = new DatabaseSync(join(root, sha256('project'), 'journal.sqlite'))
    try {
      db.prepare("DELETE FROM actions WHERE operation=? AND id='lost'").run(attemptId)
    } finally {
      db.close()
    }
    const seal = session.seal('completed', 'claimed success')
    assert.equal(seal.complete, false)
    const evidence = engine.collect(seal)
    assert.deepEqual(evidence.coverage.gaps, [2])
    assert.equal(assessCart(evidence, 'plum').status, attemptId === 'observed' ? 'fail' : 'uncertain')
  }
})

test('cleanup cannot precede verified collection, and cleanup failure survives restart for retry', t => {
  const { root, engine, request } = fixture(t)
  engine.start('op', { ...request, externalCleanup: true })
  const session = engine.claim('op')
  const seal = session.seal('completed', 'done', { unresolved: ['external-order'] })
  assert.throws(() => engine.close('op'), EnvironmentPending)
  assert.deepEqual(engine.collect(seal).coverage.unresolved, ['external-order'])
  assert.equal(engine.close('op', () => { throw new Error('offline') }).cleanupPending, true)
  const retry = new EnvironmentEngine(root, 'project')
  try {
    assert.deepEqual(retry.pendingCleanup(), ['op'])
    assert.equal(retry.close('op').cleanupPending, true)
    let count = 0
    for (let i = 0; i < 2; i++) {
      assert.equal(retry.close('op', () => { count++ }).cleanupPending, false)
    }
    assert.equal(count, 1)
    assert.deepEqual(retry.pendingCleanup(), [])
    assert.equal(engine.lookup('op')?.collections, 1)
  } finally {
    retry.dispose()
  }
})

test('a trusted stop confirmation revokes an issued actor, but a late stop preserves completed evidence', t => {
  const { engine, request } = fixture(t)
  for (const id of ['completed', 'issued']) {
    engine.start(id, { ...request, attemptId: id })
    const session = engine.claim(id, { dispatch: true })
    assert.throws(() => engine.confirmStopped(id, session.generation + 1, 'cancelled'), EnvironmentPending)
    if (id === 'completed') session.seal('completed', 'ok')
    const seal = engine.confirmStopped(id, session.generation, 'cancelled')
    assert.throws(() => session.record('late', {}), /封存/)
    const evidence = engine.collect(seal)
    assert.equal(evidence.reason, id === 'completed' ? 'completed' : 'cancelled')
    assert.equal(evidence.complete, id === 'completed')
    assert.equal(engine.close(id).cleanupPending, false)
  }
})

test('a stopped attempt keeps the external write fence across repeated recovery until a rejection is proven', async t => {
  const { recoverSubmission, reconcileSubmission } = await import('../src/sealed-submission.ts')
  const { root, engine } = fixture(t)
  for (const id of ['ack-lost', 'confirmed', 'rejected', 'never-sent']) {
    const ticket = {
      id, version: 'v1', at: 0, status: 'interrupted', task: 'task', side: 'original',
      revision: 1, scope: 'development', environment: 'environment', input: 'input', components: '',
    } as const
    const check = () => reconcileSubmission(root, 'project', ticket)
    assert.equal(check(), undefined)
    engine.start(id, { manifest: cartManifest, attemptId: id, version: 'v1', initial: [] })
    const session = engine.claim(id, { dispatch: true })
    assert.throws(check, EnvironmentPending)
    if (id !== 'never-sent') session.record('business-write-1', { component: 'portal' })
    if (id === 'rejected') session.record('business-rejected-1', { component: 'portal' })
    if (id === 'confirmed') session.record('response', { effect: 'confirmed' })
    const receipt = session.seal('cancelled', null)
    engine.collect(receipt)
    engine.close(id)
    if (id === 'never-sent' || id === 'rejected') {
      assert.equal(check(), 'cancelled')
      assert.equal(recoverSubmission(root, 'project', ticket), undefined)
    } else for (let i = 0; i < 2; i++) assert.throws(check, /业务站点/)
  }
})
