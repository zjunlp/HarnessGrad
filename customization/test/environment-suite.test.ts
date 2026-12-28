import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import {
  EnvironmentEngine, EnvironmentIntegrityError, EnvironmentPending, assessCart,
  inspectSuite, pauseSuite, runCart, runEnvironment, runSuite, runWorkspace,
  workspaceManifest, type SuiteDriver, type SuiteRequest,
} from '../src/environments/index.ts'
import { EnvironmentStore, sha256 } from '../src/environments/store.ts'

function fixture(t: TestContext): SuiteRequest<string> {
  const root = mkdtempSync(join(tmpdir(), 'hg-suite-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return {
    root, projectId: 'project', suiteId: 'experiment', original: 'v1', candidate: 'v2',
    cases: ['cart', 'text', 'different', 'unknown'].map(id => ({ id, condition: id, evaluatorVersion: '1' })),
  }
}

function driver(): SuiteDriver<string> {
  return {
    async execute({ attempt, side, task }) {
      if (task.condition === 'cart') return runCart(attempt, ({ act }) => {
        if (side === 'candidate') act('a', { type: 'add', item: 'plum' })
        return 'done'
      })
      const prompt = task.condition === 'different' ? side : 'hello'
      return runWorkspace({ ...attempt, prompt }, () => ({
        output: 'ok', skillRead: null,
        usage: { input: 10, output: 4, reportedRequests: 1, requests: 2 },
      }))
    },
    assess({ evidence, side, task }) {
      const usage = { tokens: side === 'original' ? 2 : 4 }
      if (task.condition === 'cart') return { ...assessCart(evidence, 'plum'), usage }
      if (task.condition === 'unknown' && side === 'candidate')
        return { status: 'uncertain', reason: 'insufficient evidence' }
      return { status: 'pass', reason: 'checked', usage: { ...usage, inputTokens: 999 } }
    },
  }
}

test('a cross-environment plan isolates projects, freezes cases, counts each sample and skips unmatched pairs', async t => {
  const request = fixture(t)
  const record = await runSuite({ ...request, concurrency: 3 }, driver())
  assert.equal(record.status, 'completed')
  assert.deepEqual(record.pairs, { wins: 1, losses: 0, ties: 1, excluded: 2 })
  const { original, candidate } = record.counts
  assert.deepEqual([original.pass, original.fail, original.uncertain], [3, 1, 0])
  assert.deepEqual([candidate.pass, candidate.fail, candidate.uncertain], [3, 0, 1])
  assert.equal(original.usage.tokens, 8)
  assert.equal(candidate.usage.tokens, 12)
  assert.equal(candidate.usageCoverage.tokens, 3)
  assert.equal(candidate.usage.inputTokens, 30)
  assert.equal(candidate.usage.outputTokens, 12)
  assert.equal(candidate.usage.reportedRequests, 3)
  assert.equal(candidate.usage.requests, 6)
  assert.equal(candidate.usageCoverage.inputTokens, 3)
  assert.ok(record.jobs.every(job => job.receipt && job.startedAt && job.durationMs! >= 0))
  assert.deepEqual(inspectSuite(request.root, request.projectId, request.suiteId), record)
  assert.throws(() => inspectSuite(request.root, 'different-project', request.suiteId), /找不到/)
  const unexpected = (): never => assert.fail('unexpected redispatch')
  assert.deepEqual(await runSuite({ ...request, resume: true }, { execute: unexpected, assess: unexpected }), record)
  await assert.rejects(runSuite({ ...request, candidate: 'new' }, driver()), /冻结/)
  const revised = structuredClone(request)
  revised.cases[0].evaluatorVersion = '2'
  await assert.rejects(runSuite(revised, driver()), /冻结/)
  const digest = record.jobs[0].receipt!.evidenceDigest
  rmSync(join(request.root, sha256(request.projectId), 'objects', digest))
  assert.throws(() => inspectSuite(request.root, request.projectId, request.suiteId), EnvironmentIntegrityError)
})

test('pause stops new dispatch and explicit resume completes only the unstarted jobs', async t => {
  const request = fixture(t)
  const count = new Set<string>()
  const hooks = driver()
  const execute = hooks.execute
  hooks.execute = async context => {
    assert.ok(!count.has(context.attempt.operationId))
    count.add(context.attempt.operationId)
    const result = await execute(context)
    if (count.size === 1) {
      pauseSuite(request.root, request.projectId, request.suiteId)
      assert.equal(context.attempt.signal?.aborted, true)
    }
    return result
  }
  const paused = await runSuite(request, hooks)
  assert.equal(paused.status, 'paused')
  assert.equal(paused.counts.original.fail, 1)
  assert.equal(paused.counts.candidate.queued, 4)
  assert.equal(count.size, 1)
  assert.deepEqual(await runSuite(request, hooks), paused)
  const resumed = await runSuite({ ...request, resume: true }, hooks)
  assert.equal(resumed.status, 'completed')
  assert.equal(count.size, 8)
  const { previousAssessments, ...current } = resumed.jobs[0]
  assert.deepEqual(current, paused.jobs[0])
  assert.deepEqual(previousAssessments, [{ assessment: current.assessment, conditionDigest: current.conditionDigest }])
})

test('resuming a suite after a same-version callback change checks all receipts without repeating orders', async t => {
  const request = fixture(t)
  request.cases = request.cases.slice(0, 2)
  let attempts = 0
  const execute: SuiteDriver<string>['execute'] = async ({ attempt }) => {
    const result = await runCart(attempt, cart => {
      cart.act('1', { type: 'add', item: 'plum' })
      cart.act('2', { type: 'order' })
      cart.act('3', { type: 'cancel-order' })
      return cart.observe()
    })
    if (++attempts === 3) pauseSuite(request.root, request.projectId, request.suiteId)
    return result
  }
  // Identical function source, different captured grading rule.
  const grader = (strict: boolean): SuiteDriver<string>['assess'] => ({ evidence }) => strict
    ? assessCart(evidence, 'plum')
    : { status: (evidence.result as { ordered: boolean }).ordered ? 'fail' : 'pass', reason: 'final state only' }
  const paused = await runSuite(request, { execute, assess: grader(true) })
  assert.equal(paused.counts.original.fail, 2)
  assert.equal(paused.counts.candidate.fail, 1)
  const resumed = await runSuite({ ...request, resume: true }, { execute, assess: grader(false) })
  assert.equal(attempts, 4)
  assert.deepEqual(resumed.pairs, { wins: 0, losses: 0, ties: 2, excluded: 0 })
  assert.ok(resumed.jobs.every(job => job.assessment?.status === 'pass'))
  for (const [i, job] of resumed.jobs.slice(0, 3).entries()) {
    assert.deepEqual(job.receipt, paused.jobs[i].receipt)
    assert.deepEqual(job.previousAssessments?.[0].assessment, paused.jobs[i].assessment)
  }
})

test('only a frozen digest from the trusted evaluator loader permits reuse across resume', async t => {
  const request = fixture(t)
  request.cases = [request.cases[0]]
  let dispatches = 0
  const assessed: string[] = []
  const hooks: SuiteDriver<string> = {
    async execute({ attempt }) {
      const result = await runCart(attempt, () => 'done')
      if (++dispatches === 1) pauseSuite(request.root, request.projectId, request.suiteId)
      return result
    },
    evaluatorDigest: task => sha256('artifact bytes ' + task.evaluatorVersion),
    assess({ side }) {
      assessed.push(side)
      return { status: 'pass', reason: 'checked' }
    },
  }
  await assert.rejects(runSuite(request, { ...hooks, evaluatorDigest: () => 'v1' }), /SHA-256/)
  const paused = await runSuite(request, hooks)
  assert.deepEqual(paused.evaluatorDigests, [sha256('artifact bytes 1')])
  const resume = { ...request, resume: true }
  await assert.rejects(runSuite(resume, { ...hooks, evaluatorDigest: () => sha256('changed') }), /冻结/)
  await assert.rejects(runSuite(resume, { ...hooks, evaluatorDigest: undefined }), /冻结/)
  assert.equal(dispatches, 1)
  const completed = await runSuite(resume, hooks)
  assert.deepEqual(assessed, ['original', 'candidate'])
  assert.equal(completed.pairs.ties, 1)
  assert.deepEqual(completed.jobs[0], paused.jobs[0])
})

test('a late score from the previous worker cannot overtake a resumed evaluator', async t => {
  const request = fixture(t)
  request.cases = [request.cases[0]]
  const oldStarted = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let calls = 0
  const execute: SuiteDriver<string>['execute'] = ({ attempt }) => runCart(attempt, () => ++calls)
  const original = runSuite(request, {
    execute, async assess() {
      oldStarted.resolve()
      await release.promise
      return { status: 'fail', reason: 'stale worker' }
    },
  })
  await oldStarted.promise
  const resumed = await runSuite({ ...request, resume: true }, {
    execute, async assess({ side }) {
      if (side === 'original') {
        release.resolve()
        await original
      }
      return { status: 'pass', reason: 'current worker' }
    },
  })
  assert.equal(calls, 2)
  assert.equal(resumed.pairs.ties, 1)
  assert.equal(resumed.counts.original.pass, 1)
})

test('resume requires the saved operation and leaves the result uncertain if the evaluator fails', async t => {
  const request = fixture(t)
  request.cases = [request.cases[0]]
  let calls = 0
  const execute: SuiteDriver<string>['execute'] = async ({ attempt }) => {
    const result = await runCart(attempt, () => 'done')
    if (++calls === 1) pauseSuite(request.root, request.projectId, request.suiteId)
    return result
  }
  const paused = await runSuite(request, { execute, assess: () => ({ status: 'fail', reason: 'old' }) })
  const id = paused.jobs[0].operationId
  const resume = { ...request, resume: true }
  const store = new EnvironmentStore(request.root, request.projectId)
  try {
    const saved = store.db.prepare('DELETE FROM operations WHERE id=? RETURNING attempt,record').get(id)!
    await assert.rejects(runSuite(resume, { execute, assess: driver().assess }), EnvironmentIntegrityError)
    assert.equal(calls, 1)
    store.db.prepare('INSERT INTO operations(id,attempt,record) VALUES(?,?,?)').run(id, saved.attempt, saved.record)
  } finally {
    store.db.close()
  }
  const restored = await runSuite(resume, {
    execute, assess({ side }) {
      if (side === 'original') throw new Error('required observation unavailable')
      return { status: 'pass', reason: 'checked' }
    },
  })
  assert.equal(calls, 2)
  assert.equal(restored.counts.original.uncertain, 1)
  assert.deepEqual(restored.jobs[0].previousAssessments?.[0].assessment, paused.jobs[0].assessment)
  assert.deepEqual(restored.pairs, { wins: 0, losses: 0, ties: 0, excluded: 1 })
})

test('a permitted early ending is an outcome while a rule change or an interrupted run excludes the pair', async t => {
  const request = fixture(t)
  request.cases = ['early', 'rule', 'failed', 'cancelled', 'budget']
    .map(id => ({ id, condition: id, evaluatorVersion: '1' }))
  const result = await runSuite(request, {
    execute({ task, side, attempt }) {
      const manifest = task.id === 'rule' && side === 'candidate'
        ? { ...workspaceManifest, termination: 'other rule' } : workspaceManifest
      return runEnvironment({ ...attempt, initial: {}, manifest }, session => {
        if (side === 'candidate') {
          const reason = task.id === 'early' || task.id === 'rule' ? 'environment' : task.id
          if (reason === 'environment' || reason === 'failed' || reason === 'cancelled' || reason === 'budget')
            session.seal(reason, null)
        }
        return null
      })
    },
    assess: ({ side }) => ({ status: side === 'candidate' ? 'fail' : 'pass', reason: 'fixture' }),
  })
  assert.equal(result.counts.candidate.uncertain, 3)
  assert.deepEqual(result.pairs, { wins: 0, losses: 1, ties: 0, excluded: 4 })
})

test('a lost response after seal is collected once, while an opaque write stays pending across repeated resumes', async t => {
  const request = fixture(t)
  request.cases = [request.cases[1]]
  const hooks = driver()
  let calls = 0
  hooks.execute = async ({ attempt, side }) => {
    calls++
    if (side === 'candidate') return runEnvironment({ ...attempt, manifest: workspaceManifest, initial: 'opaque' },
      () => { throw new EnvironmentPending() })
    await runWorkspace({ ...attempt, prompt: 'hello' }, () => ({ output: 'ok', skillRead: null }))
    throw new EnvironmentPending()
  }
  const first = await runSuite(request, hooks)
  assert.equal(first.status, 'pending')
  const restored = await runSuite({ ...request, resume: true }, hooks)
  assert.equal(restored.status, 'pending')
  assert.equal(restored.counts.original.pass, 1)
  assert.equal(restored.counts.candidate.pending, 1)
  assert.equal(restored.pairs.excluded, 1)
  const engine = new EnvironmentEngine(request.root, request.projectId)
  try {
    const [original, candidate] = restored.jobs
    assert.equal(engine.lookup(original.operationId)?.collections, 1)
    const status = engine.lookup(candidate.operationId)!
    engine.confirmStopped(candidate.operationId, status.generation, 'cancelled')
    const final = await runSuite({ ...request, resume: true }, hooks)
    assert.equal(final.status, 'completed')
    assert.equal(final.counts.candidate.uncertain, 1)
    assert.equal(calls, 2)
  } finally {
    engine.dispose()
  }
})
