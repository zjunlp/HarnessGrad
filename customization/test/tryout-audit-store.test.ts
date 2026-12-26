import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import type { TaskService } from '../contract.ts'
import { EnvironmentEngine } from '../src/environments/engine.ts'
import { EnvironmentPending } from '../src/environments/protocol.ts'
import { runEnvironment } from '../src/environments/runner.ts'
import { sha256 } from '../src/environments/store.ts'
import { withTaskService } from '../src/environments/task-service.ts'
import { runWorkspace, workspaceManifest } from '../src/environments/workspace.ts'
import { TryoutStore } from '../src/tryout-store.ts'
import { RequestError } from '../src/workflow.ts'

const project = sha256('delivery')
const prompt = '检查订单。'
const answer = { output: '已提交。', skillRead: null }
const service: TaskService = {
  initial: 'draft',
  routes: [
    { method: 'GET', path: '/save', from: 'draft', to: 'draft', response: 'private saved' },
    { method: 'POST', path: '/preview', response: 'private preview' },
    { method: 'POST', path: '/submit', from: 'draft', to: 'private-next', response: 'private submitted' },
    { method: 'POST', path: '/undo', from: 'private-next', to: 'draft', response: 'private undone' },
  ],
}

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), 'hg-tryout-audit-'))
  let store = new TryoutStore(home)
  t.after(() => {
    store.close()
    rmSync(home, { recursive: true, force: true })
  })
  function begin(browser = false) {
    const id = randomUUID()
    store.begin(project, id, prompt, browser, [])
    return { root: store.root, projectId: project, operationId: id, attemptId: id, version: 'fixture', prompt }
  }
  function restart() {
    store.close()
    store = new TryoutStore(home)
    return store
  }
  return { home, store, begin, restart }
}

function call(socketPath: string, method: string, path: string) {
  return new Promise<number>((resolve, reject) => {
    request({ socketPath, method, path, agent: false }, res => {
      res.once('end', () => resolve(res.statusCode!)).once('error', reject).resume()
    }).once('error', reject).end()
  })
}

test('no journal, no request reaching the simulator and a status check remain distinguishable', async t => {
  const { store, begin, restart } = fixture(t)
  const missing = begin()
  store.fail(project, missing.attemptId, 'failed', '启动失败')
  assert.deepEqual(store.state(project).selected?.audit, { coverage: 'unavailable', requests: [] })
  assert.deepEqual(readdirSync(store.root), [])

  const idle = begin()
  const empty = await runWorkspace({ ...idle, service }, () => ({
    ...answer, service: { calls: [{ method: 'POST', path: '/submit', status: 200 }] },
  }))
  store.complete(project, idle.attemptId, empty.receipt)
  const review = begin()
  const result = await runWorkspace({ ...review, service }, async ({ files }) => {
    assert.equal(await call(files!.serviceSocket!, 'OPTIONS', '/'), 200)
    return answer
  })
  store.complete(project, review.attemptId, result.receipt)

  const reopened = restart()
  assert.deepEqual(reopened.state(project, idle.attemptId).selected?.audit, { coverage: 'complete', requests: [] })
  assert.deepEqual(reopened.state(project, missing.attemptId).selected?.audit, { coverage: 'unavailable', requests: [] })
  const { selected } = reopened.state(project)
  assert.deepEqual(selected?.operations, [])
  assert.deepEqual(selected?.audit, {
    coverage: 'complete', requests: [{ request: 1, tool: 'status', status: 200, outcome: 'observed' }],
  })
})

test('the same final state can include rejected requests, acceptance, assignment and reversal', async t => {
  const { store, begin } = fixture(t)
  const attempt = begin()
  const { receipt } = await runWorkspace({ ...attempt, service }, async ({ files }) => {
    const socket = files!.serviceSocket!
    assert.equal(await call(socket, 'POST', '/private-query?key=private-secret'), 404)
    assert.equal(await call(socket, 'POST', '/undo'), 409)
    assert.equal(await call(socket, 'POST', '/preview'), 200)
    assert.equal(await call(socket, 'GET', '/save'), 200)
    assert.equal(await call(socket, 'POST', '/submit'), 200)
    assert.equal(await call(socket, 'POST', '/undo'), 200)
    return answer
  })
  store.complete(project, attempt.attemptId, receipt)
  const { selected } = store.state(project)
  assert.equal(selected?.finalState, service.initial)
  assert.deepEqual(selected?.audit, {
    coverage: 'complete',
    requests: [
      { request: 1, tool: 'direct', method: 'POST', status: 404, outcome: 'rejected', reason: 'unknown_route' },
      { request: 2, tool: 'direct', method: 'POST', path: '/undo', status: 409, outcome: 'rejected', reason: 'state_conflict' },
      { request: 3, tool: 'direct', method: 'POST', path: '/preview', status: 200, outcome: 'accepted' },
      { request: 4, tool: 'direct', method: 'GET', path: '/save', status: 200, outcome: 'written', fromState: 1, toState: 1 },
      { request: 5, tool: 'direct', method: 'POST', path: '/submit', status: 200, outcome: 'written', fromState: 1, toState: 2 },
      { request: 6, tool: 'direct', method: 'POST', path: '/undo', status: 200, outcome: 'written', fromState: 2, toState: 1 },
    ],
  })
})

test('only the successful browser click gets its caption after a rejected click and a page observation', {
  skip: !process.env.HG_CUSTOMIZATION_PLAYWRIGHT && 'Set HG_CUSTOMIZATION_PLAYWRIGHT for Chromium',
}, async t => {
  const { store, begin } = fixture(t)
  const attempt = begin(true)
  const { receipt } = await runWorkspace({
    ...attempt, signal: t.signal,
    service: {
      browser: { title: 'private title' }, initial: 'draft',
      routes: [
        { method: 'POST', path: '/submit', label: '提交', from: 'draft', to: 'done', response: 'private body' },
        { method: 'POST', path: '/undo', label: 'private caption', from: 'done', to: 'draft', response: '' },
      ],
    },
  }, async ({ files }) => {
    const socket = files!.serviceSocket!
    assert.equal(await call(socket, 'POST', '/browser/2'), 409)
    assert.equal(await call(socket, 'GET', '/browser'), 200)
    assert.equal(await call(socket, 'POST', '/browser/1'), 200)
    return answer
  })
  store.complete(project, attempt.attemptId, receipt)
  assert.deepEqual(store.state(project).selected?.audit, {
    coverage: 'complete',
    requests: [
      { request: 1, tool: 'click', button: 2, method: 'POST', path: '/undo',
        status: 409, outcome: 'rejected', reason: 'control_unavailable' },
      { request: 2, tool: 'observe', status: 200, outcome: 'observed' },
      { request: 3, tool: 'click', button: 1, label: '提交', method: 'POST', path: '/submit',
        status: 200, outcome: 'written', fromState: 1, toState: 2 },
    ],
  })
})

test('a write survives cancellation and restart without publishing a final result or replaying the call', async t => {
  const { store, begin, restart } = fixture(t)
  const attempt = begin()
  const controller = new AbortController()
  await assert.rejects(runWorkspace({ ...attempt, service, signal: controller.signal }, async ({ files }) => {
    assert.equal(await call(files!.serviceSocket!, 'POST', '/submit'), 200)
    assert.equal(store.state(project).selected?.audit, undefined)
    controller.abort()
    return new Promise<never>(() => {})
  }), { name: 'AbortError' })
  // Simulate a restart before the tryout index could record cancellation.
  const reopened = restart()
  const { selected } = reopened.state(project)
  assert.equal(selected?.state, 'interrupted')
  assert.deepEqual(selected?.audit, {
    coverage: 'partial',
    requests: [{ request: 1, tool: 'direct', method: 'POST', path: '/submit', status: 200,
      outcome: 'written', fromState: 1, toState: 2 }],
  })
  assert.deepEqual(selected?.operations, [])
  assert.equal(selected?.output, undefined)
  assert.equal(selected?.finalState, undefined)
  assert.deepEqual(reopened.state(project).selected, selected)
})

test('losing the assignment record leaves a possible write despite service acceptance and a failed client response', async t => {
  const { store, begin, restart } = fixture(t)
  const attempt = begin()
  let lost = false
  await assert.rejects(runEnvironment({ ...attempt, manifest: workspaceManifest, initial: {} }, async session => {
    const record = session.record.bind(session)
    t.mock.method(session, 'record', (id: string, data: unknown) => {
      if (id.startsWith('interaction-') && (data as { stage?: string }).stage === 'written') {
        lost = true
        throw new Error('private storage error')
      }
      return record(id, data)
    })
    return withTaskService(service, session, t.signal, async socket => {
      assert.equal(await call(socket, 'POST', '/submit'), 503)
      return answer
    })
  }), /记录失败/)
  assert.ok(lost)
  store.fail(project, attempt.attemptId, 'failed', '记录不完整')
  const { selected } = restart().state(project)
  assert.deepEqual(selected?.audit, {
    coverage: 'partial',
    requests: [{ request: 1, tool: 'direct', method: 'POST', path: '/submit', status: 200,
      outcome: 'possible', reason: 'interrupted' }],
  })
  assert.doesNotMatch(JSON.stringify(selected), /private|written|已提交/)
})

test('review of an unsealed failure preserves the journal without collecting or sealing it', async t => {
  const { store, begin } = fixture(t)
  const attempt = begin()
  await assert.rejects(runWorkspace({ ...attempt, service }, async ({ files }) => {
    assert.equal(await call(files!.serviceSocket!, 'GET', '/save'), 200)
    throw new EnvironmentPending()
  }), EnvironmentPending)
  store.fail(project, attempt.attemptId, 'failed', '执行未完成')
  const engine = new EnvironmentEngine(store.root, project, { readOnly: true })
  try {
    const before = engine.lookup(attempt.operationId)!
    const events = engine.events(attempt.operationId)
    assert.equal(before.seal, undefined)
    assert.deepEqual(store.state(project).selected?.audit, {
      coverage: 'partial',
      requests: [{ request: 1, tool: 'direct', method: 'GET', path: '/save', status: 200,
        outcome: 'written', fromState: 1, toState: 1 }],
    })
    assert.deepEqual(engine.lookup(attempt.operationId), before)
    assert.deepEqual(engine.events(attempt.operationId), events)
  } finally {
    engine.dispose()
  }
})

test('a matching operation ID alone never authorizes a write from another attempt', async t => {
  const { store, begin } = fixture(t)
  const attempt = begin()
  const { receipt } = await runWorkspace({ ...attempt, attemptId: randomUUID(), service }, async ({ files }) => {
    assert.equal(await call(files!.serviceSocket!, 'POST', '/submit'), 200)
    return answer
  })
  assert.throws(() => store.complete(project, attempt.attemptId, receipt),
    error => error instanceof RequestError && error.statusCode === 409)
  store.fail(project, attempt.attemptId, 'failed', '回执不匹配')
  assert.deepEqual(store.state(project).selected?.audit, { coverage: 'unavailable', requests: [] })
})

test('a damaged completed receipt cannot fall back to the journal even when both IDs match', async t => {
  const { home, store, begin, restart } = fixture(t)
  const attempt = begin()
  const { receipt } = await runWorkspace({ ...attempt, service }, async ({ files }) => {
    assert.equal(await call(files!.serviceSocket!, 'POST', '/submit'), 200)
    return answer
  })
  store.complete(project, attempt.attemptId, receipt)
  assert.equal(store.state(project).selected?.audit?.requests[0].outcome, 'written')
  store.close()
  const db = new DatabaseSync(join(home, 'tryouts/history.sqlite'))
  try {
    const damaged = { ...receipt, evidenceDigest: sha256('different evidence') }
    assert.equal(db.prepare('UPDATE attempts SET receipt=? WHERE project=? AND id=?')
      .run(JSON.stringify(damaged), project, attempt.attemptId).changes, 1)
  } finally {
    db.close()
  }
  const reopened = restart()
  assert.throws(() => reopened.state(project, attempt.attemptId),
    error => error instanceof RequestError && error.statusCode === 409)
})

test('a legacy service receipt shows acceptance without inventing a request number or write', async t => {
  const { store, begin, restart } = fixture(t)
  const attempt = begin()
  const call = { method: 'POST', path: '/submit', status: 200 }
  const { receipt } = await runEnvironment({
    ...attempt, manifest: { ...workspaceManifest, id: 'workspace-service' }, initial: {},
  }, session => {
    session.record('service-open', { type: 'open' })
    session.record('service-call-1', call)
    session.record('service-close', { type: 'close', reason: 'completed' })
    return { ...answer, service: { calls: [call], state: 'done' } }
  })
  store.complete(project, attempt.attemptId, receipt)
  const { selected } = restart().state(project)
  assert.equal(selected?.finalState, 'done')
  assert.deepEqual(selected?.audit, {
    coverage: 'legacy', requests: [{ ...call, tool: 'unknown', outcome: 'accepted' }],
  })
})
