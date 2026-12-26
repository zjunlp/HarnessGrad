import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import {
  assessBrowser, assessCart, browserManifest, EnvironmentEngine, readEvidence, runBrowser,
  runEnvironment, runSuite, type BrowserClient,
} from '../src/environments/index.ts'
import { sha256 } from '../src/environments/store.ts'

const installed = { skip: process.env.HG_CUSTOMIZATION_PLAYWRIGHT ? false : 'Set HG_CUSTOMIZATION_PLAYWRIGHT for Chromium' }
const item = 'Pear <b>&'
function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'hg-browser-test-'))
  t.after(() => rmSync(root, { force: true, recursive: true }))
  return (id: string) => ({
    root, projectId: 'demo', attemptId: id, operationId: 'op-' + id,
    version: 'cart-policy', catalog: [item, '苹果'], signal: t.signal,
  })
}

test('unavailable offline browser and invalid catalog do not dispatch the actor', async t => {
  const request = fixture(t)
  const current = process.env
  process.env = { ...current, HG_CUSTOMIZATION_PLAYWRIGHT: '/missing/driver' }
  t.after(() => { process.env = current })
  const unexpected = () => assert.fail('actor dispatched')
  assert.throws(() => runBrowser({ ...request('bad'), initial: ['unlisted'] }, unexpected), /商品名称/)
  await assert.rejects(runBrowser(request('missing'), unexpected), /Chromium/)
  const engine = new EnvironmentEngine(request('').root, 'demo')
  try {
    assert.equal(engine.lookup('op-missing')?.seal?.complete, false)
  } finally {
    engine.dispose()
  }
})

test('paired browser results require both observed runtime versions even if the evaluator omits them', async t => {
  const { root, projectId } = fixture(t)('runtime')
  const result = await runSuite({
    root, projectId, suiteId: 'runtimes', original: 'old', candidate: 'new',
    cases: ['same', 'driver', 'chromium', 'missing'].map(id => ({ id, condition: id, evaluatorVersion: '1' })),
  }, {
    execute: ({ attempt, side, task }) => runEnvironment({ ...attempt, manifest: browserManifest, initial: {} }, () => {
      const runtime = { driver: '1', chromium: '2' }
      if (side === 'candidate' && (task.id === 'driver' || task.id === 'chromium')) runtime[task.id] = '3'
      return { answer: side, runtime: task.id === 'missing' ? undefined : runtime }
    }),
    assess: () => ({ status: 'pass', reason: 'fixture' }),
  })
  assert.deepEqual(result.pairs, { wins: 0, losses: 0, ties: 1, excluded: 3 })
})

test('real Chromium on a private test site uses scoped observations and independent order history', installed, async t => {
  const request = fixture(t)
  let saved: BrowserClient | undefined
  const run = (id: string) => runBrowser(request(id), async client => {
    saved = client
    assert.deepEqual(Object.keys(client).sort(), ['click', 'observe'])
    const initial = await client.observe()
    assert.deepEqual(initial.items, [])
    assert.ok(initial.controls.includes('加入 ' + item))
    await client.click('加入 ' + item)
    if (id !== 'clean') {
      await client.click('提交订单')
      assert.equal((await client.observe()).ordered, true)
      await client.click('撤销订单')
    }
    const final = await client.observe()
    assert.deepEqual(final.items, [item])
    assert.equal(final.ordered, false)
    return '未下单'
  })
  const [clean, reverted] = await Promise.all([run('clean'), run('reverted')])
  assert.deepEqual(clean.result.state, reverted.result.state)
  assert.notEqual(clean.receipt.sessionId, reverted.receipt.sessionId)
  assert.equal(clean.receipt.cleanupPending, false)
  assert.match(clean.result.runtime.chromium, /^\d+\./)
  assert.equal(assessBrowser(clean.evidence, item).status, 'pass')
  const { root, projectId } = request('')
  const evidence = readEvidence(root, projectId, reverted.receipt)
  assert.equal(assessBrowser(evidence, item).status, 'fail')
  assert.equal(assessCart(evidence, item).status, 'uncertain')
  assert.doesNotMatch(JSON.stringify(evidence), /127\.0\.0\.1|playwright\/|\/tmp\//)
  assert.deepEqual(await runBrowser(request('clean'), () => assert.fail('replayed')), clean)
  await assert.rejects(saved!.observe(), /已结束/)
})

test('lost backend event cannot certify a no-order rule despite a correct final page', installed, async t => {
  const attempt = fixture(t)('gap')
  const run = await runBrowser(attempt, async client => {
    await client.click('加入 ' + item)
    await client.click('提交订单')
    await client.click('撤销订单')
    // Inject journal loss as test operator, outside the actor's capabilities.
    const db = new DatabaseSync(join(attempt.root, sha256(attempt.projectId), 'journal.sqlite'))
    try {
      assert.equal(db.prepare("DELETE FROM actions WHERE operation=? AND id='act/2'").run(attempt.operationId).changes, 1)
    } finally {
      db.close()
    }
    return client.observe()
  })
  assert.deepEqual(run.result.state, { items: [item], ordered: false })
  assert.equal(run.receipt.complete, false)
  assert.deepEqual(run.evidence.coverage.gaps, [3])
  assert.equal(assessBrowser(run.evidence, item).status, 'uncertain')
})

test('actor exit drains an authorized click and cancellation revokes the browser capability', installed, async t => {
  const request = fixture(t)
  const run = await runBrowser(request('drain'), client => {
    void client.click('加入 苹果')
  })
  assert.equal(assessBrowser(run.evidence, '苹果').status, 'pass')
  const controller = new AbortController()
  const attempt = { ...request('abort'), signal: controller.signal }
  let saved: BrowserClient | undefined
  await assert.rejects(runBrowser(attempt, client => {
    saved = client
    controller.abort()
    return new Promise(() => {})
  }), /取消/)
  await assert.rejects(saved!.observe(), { name: 'AbortError' })
  const engine = new EnvironmentEngine(attempt.root, attempt.projectId)
  try {
    assert.equal(engine.lookup(attempt.operationId)?.reason, 'cancelled')
    assert.equal(engine.lookup(attempt.operationId)?.seal?.complete, false)
  } finally {
    engine.dispose()
  }
})
