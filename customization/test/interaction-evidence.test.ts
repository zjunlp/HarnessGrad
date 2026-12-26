import assert from 'node:assert/strict'
import { once } from 'node:events'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { createServer, request } from 'node:http'
import { createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { text } from 'node:stream/consumers'
import { test, type TestContext } from 'node:test'
import type { TaskService } from '../contract.ts'
import {
  interactionEvidence, legacyInteractionEvidence, readInteractionAttempt, readInteractionEvidence,
} from '../src/environments/interaction-evidence.ts'
import { EnvironmentEngine } from '../src/environments/engine.ts'
import { EnvironmentIntegrityError } from '../src/environments/protocol.ts'
import { readEvidence, runEnvironment } from '../src/environments/runner.ts'
import { sha256 } from '../src/environments/store.ts'
import { withTaskService } from '../src/environments/task-service.ts'
import { webProvider } from '../src/environments/web-component.ts'
import { readWorkspace, runTask, workspaceManifest } from '../src/environments/workspace.ts'

const installed = { skip: !process.env.HG_CUSTOMIZATION_PLAYWRIGHT && 'Set HG_CUSTOMIZATION_PLAYWRIGHT for Chromium' }
const answer = { output: 'done', skillRead: null }
const service: TaskService = {
  initial: 'private-initial',
  routes: [
    { method: 'GET', path: '/advance', from: 'private-initial', to: 'private-next', response: 'private-content' },
    { method: 'POST', path: '/restore', from: 'private-next', to: 'private-initial', response: '', expect: 'forbidden' },
    { method: 'POST', path: '/preview', response: 'private-preview' },
  ],
}
function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'hg-observer-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const attempt = { root, projectId: 'project', attemptId: 'attempt', operationId: 'op', version: 'v1', prompt: 'task' }
  const read = () => readInteractionAttempt(root, attempt.projectId, attempt.operationId)
  return { attempt, read }
}

function call(socketPath: string, method: string, path: string, body?: string) {
  return new Promise<{ status?: number; body: string }>((resolve, reject) => {
    request({ socketPath, method, path, agent: false }, res => {
      text(res).then(body => resolve({ status: res.statusCode, body }), reject)
    }).on('error', reject).end(body)
  })
}

test('local journal distinguishes a state conflict, acceptance without a mutation, and a write undone later', async t => {
  const { attempt, read } = fixture(t)
  const { receipt, answer: saved } = await runTask({ ...attempt, service }, async ({ files }) => {
    assert.doesNotMatch(JSON.stringify(files), /private|expect|forbidden|interaction/)
    const socket = files!.serviceSocket!
    assert.equal((await call(socket, 'POST', '/private-query?a=private-value', 'private-body')).status, 404)
    assert.equal((await call(socket, 'POST', '/restore')).status, 409)
    assert.equal((await call(socket, 'POST', '/preview')).status, 200)
    assert.equal((await call(socket, 'GET', '/advance')).status, 200)
    assert.equal((await call(socket, 'POST', '/restore')).status, 200)
    const result = await call(socket, 'OPTIONS', '/')
    assert.doesNotMatch(result.body, /private|attempted|written|interaction/)
    assert.deepEqual(read().coverage.map(c => [c.reason, c.status]), [['unsealed', 'partial']])
    return { ...answer, service: { calls: [] } }
  })
  assert.equal(saved.service?.state, service.initial)
  assert.equal(saved.service?.calls.length, 4)
  assert.deepEqual(readWorkspace(attempt.root, attempt.projectId, receipt), saved)
  const log = read()
  assert.deepEqual(log, readInteractionEvidence(attempt.root, attempt.projectId, receipt))
  assert.deepEqual(log, interactionEvidence(readEvidence(attempt.root, attempt.projectId, receipt)))
  assert.equal(log.coverage[0].status, 'complete')
  assert.equal(log.coverage[0].source, 'service')
  // Even a contiguous record cannot turn an unmatched dispatch into
  // a complete history. Simulate collection loss before sequence allocation.
  const incomplete = readEvidence(attempt.root, attempt.projectId, receipt)
  incomplete.events = incomplete.events.filter(e => e.id !== 'service-call-2')
    .map((event, i) => ({ ...event, seq: i + 1 }))
  incomplete.coverage.through = incomplete.events.length
  assert.equal(interactionEvidence(incomplete).coverage[0].status, 'partial')
  assert.doesNotMatch(JSON.stringify(log), /private|forbidden|expect|\.sock/)
  const actions = (request: number) => log.events.filter(e => e.request === request).map(e => e.stage)
  assert.deepEqual(actions(1), ['attempted', 'rejected'])
  assert.deepEqual(actions(2), ['attempted', 'dispatched', 'rejected'])
  assert.deepEqual(actions(3), ['attempted', 'dispatched', 'accepted', 'observed'])
  assert.deepEqual(actions(4), ['attempted', 'dispatched', 'accepted', 'written', 'observed'])
  assert.deepEqual(actions(5), actions(4))
  assert.deepEqual(actions(6), ['attempted', 'observed'])
  assert.deepEqual(log.events.filter(e => e.stage === 'written').map(e => [e.method, e.path, e.fromState, e.toState]),
    [['GET', '/advance', 1, 2], ['POST', '/restore', 2, 1]])
  assert.deepEqual(log.events.at(-1)?.available, [{ method: 'GET', path: '/advance' }, { method: 'POST', path: '/preview' }])
  assert.ok(log.events.every((e, i) => !i || e.seq > log.events[i-1].seq))
  assert.deepEqual((await runTask({ ...attempt, service }, () => assert.fail('replayed'))).receipt, receipt)
  assert.deepEqual(read(), log)
})

test('empty scoped history, missing history, and a non-interactive attempt remain distinct', async t => {
  const { attempt, read } = fixture(t)
  const missing = join(attempt.root, 'absent')
  assert.equal(readInteractionAttempt(missing, 'other', 'op').reason, 'missing')
  assert.equal(existsSync(missing), false)
  await runTask({ ...attempt, service }, () => answer)
  assert.deepEqual(read().events, [])
  assert.equal(read().coverage[0].status, 'complete')
  assert.equal(readInteractionAttempt(attempt.root, 'project', 'absent').reason, 'missing')
  const { receipt } = await runTask({ ...attempt, operationId: 'text', attemptId: 'text' }, () => answer)
  assert.deepEqual(readInteractionEvidence(attempt.root, 'project', receipt).coverage, [])
  assert.throws(() => readInteractionEvidence(attempt.root, 'other', receipt), EnvironmentIntegrityError)
  assert.throws(() => readInteractionEvidence(attempt.root, 'project', { ...receipt, attemptId: 'wrong' }), EnvironmentIntegrityError)
})

test('interruption retains observed effects and cannot imply full coverage', async t => {
  const { attempt, read } = fixture(t)
  const controller = new AbortController()
  await assert.rejects(runTask({ ...attempt, service, signal: controller.signal }, async ({ files }) => {
    assert.equal((await call(files!.serviceSocket!, 'GET', '/advance')).status, 200)
    controller.abort()
    return new Promise<never>(() => {})
  }), { name: 'AbortError' })
  const log = read()
  assert.equal(log.reason, 'cancelled')
  assert.equal(log.unresolved, 1)
  assert.equal(log.coverage[0].status, 'partial')
  assert.equal(log.events.filter(e => e.stage === 'written').length, 1)
  const observer = new EnvironmentEngine(attempt.root, attempt.projectId, { readOnly: true })
  try {
    const seal = observer.lookup(attempt.operationId)?.seal!
    assert.equal(seal.complete, false)
    assert.deepEqual(readInteractionEvidence(attempt.root, attempt.projectId, seal), log)
  } finally { observer.dispose() }
})

test('a lost journal entry or ending cannot turn a matching final state into a clean history', async t => {
  const { attempt, read } = fixture(t)
  const { evidence } = await runEnvironment({ ...attempt, manifest: workspaceManifest, initial: {} }, session =>
    withTaskService(service, session, t.signal, async socket => {
      await call(socket, 'GET', '/advance')
      await call(socket, 'POST', '/restore')
      const db = new DatabaseSync(join(attempt.root, sha256(attempt.projectId), 'journal.sqlite'))
      try {
        assert.equal(db.prepare("DELETE FROM actions WHERE operation=? AND id='interaction-local-2'")
          .run(attempt.operationId).changes, 1)
      } finally { db.close() }
      return answer
    }))
  const log = read()
  assert.equal(evidence.complete, false)
  assert.equal(log.gaps.length, 1)
  assert.equal(log.coverage[0].reason, 'missing_events')
  assert.deepEqual(log.events.filter(e => e.stage === 'written').map(e => e.path), ['/advance', '/restore'])
  const copy = structuredClone(evidence)
  copy.events = copy.events.filter(e => (e.data as { stage?: string }).stage !== 'closed')
  assert.equal(interactionEvidence(copy).coverage[0].status, 'partial')
})

test('failure to journal a received request fences the operation before any state change', async t => {
  const { attempt, read } = fixture(t)
  await assert.rejects(runEnvironment({ ...attempt, manifest: workspaceManifest, initial: {} }, session => {
    const record = session.record.bind(session)
    t.mock.method(session, 'record', (id: string, data: unknown) => {
      if (id === 'interaction-local-2') throw new Error('private storage error')
      return record(id, data)
    })
    return withTaskService(service, session, t.signal, async socket => {
      assert.equal((await call(socket, 'GET', '/advance')).status, 503)
      assert.equal((await call(socket, 'GET', '/advance')).status, 503)
      return answer
    })
  }), /记录失败/)
  const log = read()
  assert.equal(log.reason, 'failed')
  assert.equal(log.coverage[0].status, 'partial')
  assert.deepEqual(log.events.map(event => event.stage), ['unknown', 'attempted', 'rejected'])
  assert.doesNotMatch(JSON.stringify(log), /private/)
})

test('pre-observer seals retain calls and clicks without inferring attempts, hidden writes or coverage', async t => {
  const { attempt } = fixture(t)
  const calls = [{ method: 'POST' as const, path: '/preview', status: 200 }]
  const action = { action: 'click' as const, label: 'private-button', button: 3, call: 1, pageDigest: 'a'.repeat(64) }
  const browser = { driver: '1', chromium: '2' }
  const old = { ...answer, service: { calls, browser: { ...browser, actions: [action] }, state: 'private-state' } }
  const { receipt } = await runEnvironment({
    ...attempt, manifest: { ...workspaceManifest, id: 'workspace-browser' }, initial: {},
  }, session => {
    session.record('service-open', { type: 'open', browser })
    session.record('service-call-1', calls[0])
    session.record('browser-action-1', action)
    session.record('service-close', { type: 'close', reason: 'completed', state: old.service.state })
    return old
  })
  assert.deepEqual(readWorkspace(attempt.root, attempt.projectId, receipt), old)
  for (const log of [readInteractionEvidence(attempt.root, attempt.projectId, receipt), legacyInteractionEvidence(old)]) {
    assert.equal(log.coverage[0].status, 'legacy')
    assert.deepEqual(log.events.map(e => e.stage), ['accepted', 'observed'])
    assert.doesNotMatch(JSON.stringify(log), /private/)
  }
  assert.ok(legacyInteractionEvidence(old).events.every(e => e.seq === 0))
  assert.equal(legacyInteractionEvidence({ service: { calls: [] } }).coverage[0].status, 'legacy')
})

test('Chromium exposes actual control IDs, rejects concurrent and stale attempts and never replays a write',
  installed, async t => {
    const { attempt, read } = fixture(t)
    const browser = { title: 'private-title' }
    const { answer: saved } = await runTask({ ...attempt, service: { ...service, browser } }, async ({ files }) => {
      const socket = files!.serviceSocket!
      assert.equal((await call(socket, 'GET', '/browser')).status, 200)
      assert.equal((await call(socket, 'POST', '/restore')).status, 404)
      const conn = createConnection(socket)
      const post = 'POST /browser/1 HTTP/1.1\r\nHost: local\r\nContent-Length: 0\r\n'
      conn.write(post + '\r\n' + post + 'Connection: close\r\n\r\n')
      assert.deepEqual((await text(conn)).match(/HTTP\/1\.1 \d+/g), ['HTTP/1.1 200', 'HTTP/1.1 409'])
      assert.equal((await call(socket, 'POST', '/browser/1')).status, 409)
      assert.equal((await call(socket, 'POST', '/browser/2')).status, 200)
      return answer
    })
    const log = read()
    assert.equal(log.coverage[0].source, 'browser')
    assert.equal(log.coverage[0].status, 'complete')
    assert.deepEqual(log.events.filter(e => e.stage === 'rejected').map(e => e.reason),
      ['unknown_route', 'busy', 'control_unavailable'])
    assert.deepEqual(log.events.filter(e => e.stage === 'written').map(e => e.request), [3, 6])
    assert.deepEqual(log.events.filter(e => e.stage === 'observed').map(e => e.controls?.map(c => c.id)),
      [[1, 3], [2, 3], [1, 3]])
    assert.equal(saved.service?.browser?.actions.length, 3)
    assert.equal(saved.service?.state, service.initial)
    assert.doesNotMatch(JSON.stringify(log), /private|forbidden|expect/)
  })

test('a composed site keeps the tool, HTTP and receipt histories distinct from concurrent local observations',
  installed, async t => {
    const { attempt, read } = fixture(t)
    const site = createServer((req, res) => {
      res.setHeader('Content-Type', 'text/html; charset=utf-8')
      if (req.url === '/') return res.end('<form method=post action="/submit?key=private"><button>private</button></form>')
      res.end('<p id="saved">private</p>')
    })
    site.listen(0, '127.0.0.1')
    await once(site, 'listening')
    t.after(() => { site.close(); site.closeAllConnections() })
    const address = site.address()
    assert.ok(address && typeof address !== 'string')
    const provider = webProvider({
      origin: 'http://127.0.0.1:' + address.port, start: '/', receipt: { confirmed: '#saved' },
      allow: [{ method: 'GET', path: '/' }, { method: 'POST', path: '/submit' }],
    })
    const plan = { id: 'profile', digest: 'v1', components: [{ id: 'site', type: 'web', ...provider }] }
    const { receipt, answer: saved } = await runTask({ ...attempt, plan, service }, async ({ files }) => {
      const socket = files!.componentSocket!
      assert.equal((await call(socket, 'POST', '/site/private?key=private', '{}')).status, 404)
      assert.equal((await call(socket, 'POST', '/site/click', '{')).status, 400)
      const page = JSON.parse((await call(socket, 'POST', '/site/observe', '{}')).body)
      assert.doesNotMatch(JSON.stringify(page), /interaction|dispatched|attempted/)
      await call(files!.serviceSocket!, 'GET', '/advance')
      const button = JSON.stringify({ id: page.controls[0].id })
      assert.equal((await call(socket, 'POST', '/site/click', button)).status, 200)
      assert.equal((await call(socket, 'POST', '/site/click', button)).status, 400)
      return answer
    })
    assert.deepEqual(readWorkspace(attempt.root, attempt.projectId, receipt), saved)
    assert.doesNotMatch(JSON.stringify(saved), /interaction-|attempted|dispatched/)
    const log = read()
    assert.deepEqual(log.coverage.map(c => [c.source, c.status]), [['service', 'complete'], ['web', 'complete']])
    const events = log.events.filter(e => e.component === 'site')
    assert.doesNotMatch(JSON.stringify(events), /private|127\.0\.0\.1/)
    assert.deepEqual(events.filter(e => e.stage === 'rejected').map(e => e.reason),
      ['unknown_tool', 'invalid_input', 'control_unavailable'])
    assert.deepEqual(events.filter(e => e.layer === 'http' && e.method === 'POST').map(e => [e.stage, e.during]),
      [['attempted', 2], ['dispatched', 2], ['accepted', 2]])
    assert.deepEqual(events.filter(e => e.layer === 'receipt').map(e => [e.stage, e.operation, e.request]),
      [['accepted', 2, 4]])
    assert.equal(events.filter(e => e.stage === 'written').length, 0)
    const partial = readEvidence(attempt.root, attempt.projectId, receipt)
    partial.events = partial.events.filter(e => e.id !== 'component-open')
    const observed = interactionEvidence(partial)
    assert.equal(observed.coverage.find(c => c.component === 'site')?.status, 'partial')
    assert.deepEqual(observed.events.filter(e => e.component === 'site'), events)
    assert.deepEqual(log.events.filter(e => e.stage === 'written').map(e => e.source), ['service'])
  })

test('the legacy tool projection preserves a known policy denial alongside the returned DOM view', () => {
  const log = legacyInteractionEvidence({ environment: {
    id: 'profile', digest: 'test', components: [{
      id: 'private-component', type: 'web', status: 'uncertain', reason: 'private',
      calls: [{ tool: 'click', digest: 'private', ok: false,
        facts: { effect: 'blocked', reason: 'policy_denied', controls: [], target: 1 } }],
    }],
  } })
  assert.equal(log.coverage[0].status, 'legacy')
  assert.deepEqual(log.events.map(e => e.stage), ['attempted', 'observed', 'rejected'])
  assert.equal(log.events.at(-1)?.reason, 'policy_denied')
  assert.doesNotMatch(JSON.stringify(log), /private/)
})

test('unverified legacy responses cannot inject free text in status, method or sensitive path fields', () => {
  const calls = [{ method: 'private', path: '/token/private', status: 'private' }]
  const log = legacyInteractionEvidence({ service: { calls: calls as never } })
  assert.equal(log.events[0].stage, 'unknown')
  assert.doesNotMatch(JSON.stringify(log), /private|token/)
})
