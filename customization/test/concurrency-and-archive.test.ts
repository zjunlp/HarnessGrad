import { demoSkill, makeRuntime, makeEngines, passingDeliveryReport, tempDir } from './workflow-fixture.ts'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import type { Comparison, Run } from '../contract.ts'
import { api } from '../src/api.ts'
import { deliverBundle } from '../src/delivery.ts'
import { runExperiment, type Engines } from '../src/experiment.ts'
import { Records, StaleEpochError, StorageUnavailableError } from '../src/records.ts'
import { dispatchTool } from '../src/session-tools.ts'
import { Workflow } from '../src/workflow.ts'
import { publicRef } from './public-trial-fixture.ts'

const backupScript = resolve(import.meta.dirname, '../src/backup.ts')

async function waitFor<T>(fn: () => T | Promise<T>, predicate: (value: T) => boolean, attempts = 80, delayMs = 15): Promise<T> {
  let latest!: T
  for (let i = 0; i < attempts; i++) {
    latest = await fn()
    if (predicate(latest)) return latest
    await new Promise((r) => setTimeout(r, delayMs))
  }
  return latest
}

type SseEvent = { id?: string; data: Record<string, unknown> }

function openSse(port: number, path: string, headers: Record<string, string> = {}) {
  const events: SseEvent[] = []
  const waiters: (() => void)[] = []
  let buffer = ''
  const req = httpRequest({ hostname: '127.0.0.1', port, path, method: 'GET', headers }, (res) => {
    res.setEncoding('utf8')
    res.on('data', (chunk: string) => {
      buffer += chunk
      while (true) {
        const sep = buffer.indexOf('\n\n')
        if (sep < 0) break
        const raw = buffer.slice(0, sep)
        buffer = buffer.slice(sep + 2)
        if (!raw.trim() || raw.startsWith(':')) continue
        let id: string | undefined
        const dataLines: string[] = []
        for (const line of raw.split('\n')) {
          if (line.startsWith('id:')) id = line.slice(3).trim()
          else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim())
        }
        if (dataLines.length) {
          events.push({ id, data: JSON.parse(dataLines.join('\n')) as Record<string, unknown> })
          while (waiters.length) waiters.shift()!()
        }
      }
    })
  })
  req.on('error', () => {})
  req.end()
  return {
    events,
    async waitCount(n: number, timeoutMs = 3000) {
      const deadline = Date.now() + timeoutMs
      while (events.length < n) {
        const remaining = deadline - Date.now()
        if (remaining <= 0) throw new Error(`Timed out waiting for ${n} SSE events (got ${events.length})`)
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, Math.min(remaining, 50))
          waiters.push(() => {
            clearTimeout(timer)
            resolve()
          })
        })
      }
      return events
    },
    close() {
      req.destroy()
    },
  }
}

test('transactional activity seq stays strictly monotonic across concurrent mutateRun and stale worker put', async (t) => {
  const dir = tempDir(t, 'hg-seq-')
  const records = new Records(join(dir, 'runs.sqlite'))
  t.after(() => records.close())
  const runtime = makeRuntime()

  const workerRun: Run = {
    id: 'seq-run',
    projectId: 'seq-proj',
    title: 'Seq',
    goal: 'Test activity seq',
    mode: 'offline',
    stage: 'planning',
    resumable: true,
    harness: 'codex',
    harnessVersion: '1.0.0',
    actor: runtime.actor.model,
    planner: runtime.planner.model,
    createdAt: 1,
    updatedAt: 2,
    activities: [{ at: 1, role: 'planner', text: 'step-0' }],
  }
  records.put(workerRun)
  const workerSnapshot = structuredClone(records.get(workerRun.id)!)

  // Interleaved concurrent control mutations append activities with strictly monotonic seq.
  await Promise.all([
    Promise.resolve().then(() =>
      records.mutateRun(workerRun.id, (live) => {
        live.publicationBlocked = { at: 5, reason: 'user hold', by: 'user' }
        live.activities.push({ at: 5, role: 'service', text: 'control-1' })
        return { result: undefined, persist: true }
      }),
    ),
    Promise.resolve().then(() =>
      records.mutateRun(workerRun.id, (live) => {
        live.activities.push({ at: 6, role: 'service', text: 'control-2' })
        return { result: undefined, persist: true }
      }),
    ),
    Promise.resolve().then(() =>
      records.mutateRun(workerRun.id, (live) => {
        live.activities.push({ at: 7, role: 'service', text: 'control-3' })
        return { result: undefined, persist: true }
      }),
    ),
  ])

  // Worker holding an older snapshot appends its own activity without seeing control-1..3,
  // writing with its executionEpoch so workerWrite merges live control fields cleanly.
  workerSnapshot.activities.push({ at: 8, role: 'planner', text: 'worker-4' })
  assert.doesNotThrow(() => records.put(workerSnapshot, undefined, workerSnapshot.executionEpoch))

  const merged = records.get(workerRun.id)!
  assert.equal(merged.publicationBlocked?.reason, 'user hold')
  assert.deepEqual(
    merged.activities.map((a) => a.seq),
    [0, 1, 2, 3, 4],
    'activity seq must be strictly monotonic without gaps or duplicates',
  )
  assert.deepEqual(
    merged.activities.map((a) => a.text),
    ['step-0', 'control-1', 'control-2', 'control-3', 'worker-4'],
  )
})

test('pause and cancel bump execution_epoch to fence stale executors via StaleEpochError', async (t) => {
  const dir = tempDir(t, 'hg-epoch-')
  const records = new Records(join(dir, 'runs.sqlite'))
  const runtime = makeRuntime()
  const started = new Map<string, PromiseWithResolvers<void>>()
  const engines = makeEngines({
    session: async ({ context, signal }) => {
      const goal = (context as { goal: string }).goal
      started.get(goal)?.resolve()
      await new Promise<void>((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
    },
  })
  const flow = new Workflow(runtime, records, engines)
  t.after(async () => {
    await flow.close()
    records.close()
  })

  started.set('pause-target', Promise.withResolvers())
  const toPause = flow.start({ goal: 'pause-target', policy: 'trial', trial: 't' })
  await started.get('pause-target')!.promise
  assert.equal(records.get(toPause.id)!.executionEpoch, 1)

  const paused = await flow.pause(toPause.id)
  assert.equal(paused.stage, 'paused')
  assert.equal(paused.executionEpoch, 2)
  assert.throws(() => records.put({ ...paused, error: 'stale-worker' }, undefined, 1), StaleEpochError)
  assert.throws(
    () =>
      records.mutateRun(
        toPause.id,
        (live) => {
          live.error = 'stale-mutate'
          return { result: undefined, persist: true }
        },
        { expectedEpoch: 1 },
      ),
    StaleEpochError,
  )
  assert.equal(records.get(toPause.id)!.error, undefined, 'fenced worker cannot overwrite newer paused state')

  started.set('cancel-target', Promise.withResolvers())
  const toCancel = flow.start({ goal: 'cancel-target', policy: 'trial', trial: 't' })
  await started.get('cancel-target')!.promise
  assert.equal(records.get(toCancel.id)!.executionEpoch, 1)

  const cancelled = await flow.cancel(toCancel.id)
  assert.equal(cancelled.stage, 'cancelled')
  assert.equal(cancelled.executionEpoch, 2)
  assert.throws(() => records.put({ ...cancelled, error: 'stale-worker' }, undefined, 1), StaleEpochError)
  assert.throws(
    () =>
      records.mutateRun(
        toCancel.id,
        (live) => {
          live.error = 'stale-mutate'
          return { result: undefined, persist: true }
        },
        { expectedEpoch: 1 },
      ),
    StaleEpochError,
  )
  assert.equal(records.get(toCancel.id)!.stage, 'cancelled')
  assert.equal(records.get(toCancel.id)!.error, undefined, 'fenced worker cannot overwrite newer cancelled state')
})

test('the API reports storage outages as temporarily unavailable', async (t) => {
  const dir = tempDir(t, 'hg-storage-')
  const records = new Records(join(dir, 'runs.sqlite'))
  const runtime = makeRuntime()
  const flow = new Workflow(runtime, records, makeEngines(), { deferDispatch: true })
  const app = api(flow)
  t.after(async () => {
    await app.close()
    await flow.close()
    records.close()
  })

  const origList = records.list.bind(records)
  const origGet = records.get.bind(records)
  records.list = () => {
    throw new StorageUnavailableError('simulated sqlite disk I/O error')
  }
  const listRes = await app.inject('/api/customization/runs')
  records.list = origList
  assert.equal(listRes.statusCode, 503)
  assert.equal(listRes.json().code, 'storage_unavailable')

  records.get = () => {
    throw new StorageUnavailableError('simulated sqlite readonly error')
  }
  const getRes = await app.inject('/api/customization/runs/any-id')
  records.get = origGet
  assert.equal(getRes.statusCode, 503)
  assert.equal(getRes.json().code, 'storage_unavailable')
})

test('a critical write failure aborts active work', async (t) => {
  const dir = tempDir(t, 'hg-storage-')
  const records = new Records(join(dir, 'runs.sqlite'))
  const runtime = makeRuntime()
  t.after(() => records.close())
  const activeRun: Run = {
    id: 'crit-write-run',
    projectId: 'crit-write-proj',
    title: 'Critical Write',
    goal: 'Abort cleanly on storage error',
    mode: 'offline',
    stage: 'planning',
    policy: 'specified',
    trial: 't1',
    expected: 't1 OK',
    exact: true,
    harness: 'codex',
    harnessVersion: '1.0.0',
    actor: runtime.actor.model,
    planner: runtime.planner.model,
    executionEpoch: 1,
    createdAt: 1,
    updatedAt: 1,
    activities: [],
  }
  records.put(activeRun)

  let abortedAfterFailure = false
  let proceededAfterFailure = false
  let putCount = 0
  const origPut = records.put.bind(records)
  records.put = ((run: Run, archive?: Uint8Array, expectedEpoch?: number) => {
    if (run.id === activeRun.id && ++putCount === 2) {
      throw new StorageUnavailableError('disk full on critical write')
    }
    return origPut(run, archive, expectedEpoch)
  }) as typeof records.put

  try {
    await assert.rejects(
      runExperiment(
        activeRun,
        undefined,
        runtime,
        makeEngines({
          session: async (session) => {
            try {
              await dispatchTool(session, { kind: 'tool', name: 'prepare_trial', args: {} })
            } catch {
              abortedAfterFailure = session.signal.aborted
              return
            }
            proceededAfterFailure = true
          },
        }),
        records,
        t.signal,
      ),
      StorageUnavailableError,
    )
  } finally {
    records.put = origPut
  }

  assert.equal(abortedAfterFailure, true, 'critical write failure must immediately abort active worker signal')
  assert.equal(proceededAfterFailure, false, 'execution must not proceed with stale state after critical write failure')
})

function singleWorker(t: TestContext) {
  const prevConcurrency = process.env.HG_CUSTOMIZATION_CONCURRENCY
  process.env.HG_CUSTOMIZATION_CONCURRENCY = '1'
  t.after(() => {
    if (prevConcurrency === undefined) delete process.env.HG_CUSTOMIZATION_CONCURRENCY
    else process.env.HG_CUSTOMIZATION_CONCURRENCY = prevConcurrency
  })
}

test('a failed worker releases its slot to the queued run', async (t) => {
  singleWorker(t)
  const dir = tempDir(t, 'hg-launch-nonstorage-')
  const records = new Records(join(dir, 'runs.sqlite'))
  const runtime = makeRuntime()
  const run2Settled = Promise.withResolvers<void>()
  let actorReads = 0
  const baseActors = makeEngines().actors
  const engines: Engines = {
    ...makeEngines({
      session: async (session) => {
        const call = async (name: string, args: Record<string, unknown> = {}) =>
          JSON.parse((await dispatchTool(session, { kind: 'tool', name, args })).output)
        await call('prepare_trial', {})
        await call('finish', { candidate: 0, reason: 'healthy run completed', recommendation: 'keep' })
        run2Settled.resolve()
      },
    }),
    get actors() {
      if (++actorReads === 1) {
        throw new TypeError('synthetic uncaught non-storage bug on run 1')
      }
      return baseActors
    },
  }
  const flow = new Workflow(runtime, records, engines)
  t.after(async () => {
    await flow.close()
    records.close()
  })

  // With capacity=1, flow.start(run1) claims run1 synchronously (runExperiment starts on microtask),
  // so flow.start(run2) synchronously queues run2 behind run1.
  const run1 = flow.start({ goal: 'crash-non-storage', policy: 'specified', trial: 't1', expected: 'OLD', exact: true })
  const run2 = flow.start({ goal: 'healthy-queued-2', policy: 'specified', trial: 't2', expected: 'OLD', exact: true })
  assert.equal(records.get(run2.id)?.stage, 'queued')

  await run2Settled.promise
  const finalRun2 = await waitFor(
    () => records.get(run2.id),
    (r) => r?.stage === 'unchanged' || r?.stage === 'ready',
  )
  assert.equal(finalRun2?.stage, 'unchanged', 'healthy queued run 2 must be woken and complete after run 1 non-storage crash')
  assert.ok(flow.unconfirmedStorageError(run1.id), 'run 1 uncaught crash recorded')
  assert.equal(flow.unconfirmedStorageError(run2.id), undefined)
})

test('a storage outage stops dispatching queued work', async (t) => {
  singleWorker(t)
  const dir = tempDir(t, 'hg-launch-storage-')
  const records = new Records(join(dir, 'runs.sqlite'))
  const runtime = makeRuntime()
  let run2Started = false
  const engines = makeEngines({
    session: async ({ context }) => {
      const goal = (context as { goal: string }).goal
      if (goal === 'healthy-queued-after-ioerr') {
        run2Started = true
        return
      }
      const sqliteErr = Object.assign(new Error('disk I/O error'), {
        code: 'SQLITE_IOERR',
        errcode: 10,
      })
      throw sqliteErr
    },
  })
  const flow = new Workflow(runtime, records, engines)
  t.after(async () => {
    await flow.close()
    records.close()
  })

  const runA = flow.start({
    goal: 'fail-storage-ioerr',
    policy: 'specified',
    trial: 't1',
    expected: 'OLD',
    exact: true,
  })
  const runB = flow.start({
    goal: 'healthy-queued-after-ioerr',
    policy: 'specified',
    trial: 't2',
    expected: 'OLD',
    exact: true,
  })
  assert.equal(records.get(runB.id)?.stage, 'queued')

  await waitFor(
    () => flow.unconfirmedStorageError(runA.id),
    (err) => err !== undefined,
  )
  await new Promise((r) => setTimeout(r, 120))
  assert.equal(run2Started, false, 'Workflow.launch must NOT wake queued runs after a genuine storage failure')
  assert.equal(records.get(runB.id)?.stage, 'queued', 'run B must remain queued when storage failure halts wake()')
})

test('operations survive a client disconnect and can be cancelled explicitly', async (t) => {
  const dir = tempDir(t, 'hg-ops-sse-')
  const records = new Records(join(dir, 'runs.sqlite'))
  const runtime = makeRuntime()

  let gradeGate: PromiseWithResolvers<void> | undefined
  let verifyGate: PromiseWithResolvers<void> | undefined
  const runStarted = Promise.withResolvers<void>()
  const engines = makeEngines({
    session: async ({ signal }) => {
      runStarted.resolve()
      await new Promise<void>((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
    },
    grade: async ({ outputs, check, signal }) => {
      if (gradeGate) {
        await new Promise<void>((resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true })
          gradeGate!.promise.then(resolve, reject)
        })
      }
      return outputs.map((o) => ({ status: o === check.expected ? 'pass' : 'fail', reason: 'checked' }))
    },
    actors: {
      codex: {
        answer: async ({ prompt, skills, signal }) => {
          if (verifyGate) {
            await new Promise<void>((resolve, reject) => {
              signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
              verifyGate!.promise.then(resolve, reject)
            })
          }
          return {
            output: skills?.length ? prompt + ' OK' : 'OLD',
            skillRead: Boolean(skills?.length),
          }
        },
        verify: Object.assign(async () => {}, { verifyRemoved: async () => {} }),
      },
    },
  })
  const flow = new Workflow(runtime, records, engines)
  const app = api(flow)
  t.after(async () => {
    gradeGate?.resolve()
    verifyGate?.resolve()
    await app.close()
    await flow.close()
    records.close()
  })

  const regradeCheck = { label: 'c1', purpose: 'p', prompt: 'hello', expected: 'hello OK', match: 'exact' as const }
  const regradeRow: Comparison = {
    kind: 'development',
    source: 'user',
    caseId: 'case-op-1',
    publicCase: publicRef(1),
    check: regradeCheck,
    original: { output: 'OLD', durationMs: 1, skillRead: false },
    candidate: { output: 'hello OK', durationMs: 1, skillRead: true },
  }
  const opRun: Run = {
    id: 'op-run',
    projectId: 'op-proj',
    title: 'Op Run',
    goal: 'Test operations and SSE',
    mode: 'offline',
    stage: 'unchanged',
    harness: 'codex',
    harnessVersion: '1.0.0',
    actor: runtime.actor.model,
    planner: runtime.planner.model,
    createdAt: 1,
    updatedAt: 2,
    activities: [],
    comparisons: [regradeRow],
    materialGroups: [
      {
        id: 'validation-cases',
        label: 'Validation',
        purpose: 'user_only',
        releaseTiming: 'explicit_user_share',
        mandatory: false,
        allowOutboundSearch: false,
        allowDistribution: false,
        caseCount: 1,
      },
    ],
  }
  records.enqueue(undefined, () => opRun, undefined, [
    {
      id: 'uv-op-1',
      groupId: 'validation-cases',
      index: 1,
      mandatory: false,
      case: { prompt: 'uv-check', expected: 'OLD', exact: true },
    },
  ])
  records.put(opRun)

  // Start a live run, a manual regrade, a scoped regrade, and a user-verification concurrently.
  const activeRun = flow.start({ goal: 'live-run-for-ops', policy: 'trial', trial: 't' })
  await runStarted.promise

  await app.listen({ port: 0, host: '127.0.0.1' })
  const address = app.server.address()
  assert.ok(address && typeof address !== 'string')

  gradeGate = Promise.withResolvers()
  verifyGate = Promise.withResolvers()

  const regradeOpId = randomUUID()
  const regradeInflight = app.inject({
    method: 'POST',
    url: `/api/customization/runs/${opRun.id}/regrade`,
    payload: {
      operationId: regradeOpId,
      comparison: 1,
      reason: 'list manual regrade op',
      scoring: { criteria: [{ id: 'm0', kind: 'model', requirement: 'check', expected: 'hello OK' }] },
    },
  })
  const uvInflight = app.inject({
    method: 'POST',
    url: `/api/customization/runs/${opRun.id}/user-verification`,
  })

  const disconnectOpId = randomUUID()
  const clientReq = httpRequest({
    hostname: '127.0.0.1',
    port: address.port,
    path: `/api/customization/runs/${opRun.id}/regrade-scoped`,
    method: 'POST',
    headers: { 'content-type': 'application/json' },
  })
  clientReq.on('error', () => {})
  clientReq.end(
    JSON.stringify({
      operationId: disconnectOpId,
      comparisons: [1],
      reason: 'disconnect resilience',
      scoring: { criteria: [{ id: 'm1', kind: 'model', requirement: 'check', expected: 'hello OK' }] },
    }),
  )

  const listed = await waitFor(
    async () =>
      (await app.inject('/api/customization/operations')).json().operations as {
        operationId: string
        kind: string
        runId: string
        status: string
      }[],
    (ops) =>
      ops.some((o) => o.operationId === activeRun.id && o.kind === 'run') &&
      ops.some((o) => o.operationId === regradeOpId && o.kind === 'regrade') &&
      ops.some((o) => o.operationId === disconnectOpId && o.kind === 'regrade-scoped') &&
      ops.some((o) => o.operationId === `user-verification:${opRun.id}` && o.kind === 'user-verification'),
  )
  assert.ok(listed.some((o) => o.operationId === activeRun.id && o.kind === 'run'))
  assert.ok(listed.some((o) => o.operationId === regradeOpId && o.kind === 'regrade'))
  assert.ok(listed.some((o) => o.operationId === disconnectOpId && o.kind === 'regrade-scoped'))
  assert.ok(listed.some((o) => o.operationId === `user-verification:${opRun.id}` && o.kind === 'user-verification'))

  // Destroy client socket and verify regrade-scoped keeps running and finishes cleanly.
  clientReq.destroy()
  await new Promise((r) => setTimeout(r, 30))
  const afterDisconnect = (await app.inject('/api/customization/operations')).json().operations as {
    operationId: string
    status: string
  }[]
  assert.ok(
    afterDisconnect.some((o) => o.operationId === disconnectOpId && o.status === 'running'),
    'client disconnect must not abort active server operation',
  )
  gradeGate.resolve()
  verifyGate.resolve()
  const [regradeRes, uvRes] = await Promise.all([regradeInflight, uvInflight])
  assert.equal(regradeRes.statusCode, 200)
  assert.equal(uvRes.statusCode, 200)

  const polled = await waitFor(
    () => app.inject(`/api/customization/runs/${opRun.id}/regrade-scoped/${disconnectOpId}`),
    (res) => res.statusCode === 200,
  )
  assert.equal(polled.statusCode, 200, 'server operation completes cleanly after client disconnect')
  await waitFor(
    async () => (await app.inject('/api/customization/operations')).json().operations as { operationId: string }[],
    (ops) => !ops.some((o) => o.operationId === disconnectOpId),
  )

  gradeGate = Promise.withResolvers()
  const cancelOpId = randomUUID()
  const inflight = app.inject({
    method: 'POST',
    url: `/api/customization/runs/${opRun.id}/regrade-scoped`,
    payload: {
      operationId: cancelOpId,
      comparisons: [1],
      reason: 'explicit cancel check',
      scoring: { criteria: [{ id: 'm2', kind: 'model', requirement: 'updated check', expected: 'hello OK' }] },
    },
  })
  await waitFor(
    async () => (await app.inject('/api/customization/operations')).json().operations as { operationId: string }[],
    (ops) => ops.some((o) => o.operationId === cancelOpId),
  )
  const cancelRes = await app.inject({ method: 'POST', url: `/api/customization/operations/${cancelOpId}/cancel` })
  assert.equal(cancelRes.statusCode, 200, cancelRes.body)
  assert.equal(cancelRes.json().operation.status, 'cancelling')
  await inflight
  gradeGate = undefined
  verifyGate = undefined

  const sse1 = openSse(address.port, `/api/customization/runs/${activeRun.id}/events?delta=1&keepAlive=1`)
  t.after(() => sse1.close())
  await sse1.waitCount(1)
  const firstFrame = sse1.events[0]!
  const firstViewSeq = (firstFrame.data.viewMeta as { sequence: number }).sequence
  assert.equal(firstFrame.id, String(firstViewSeq), 'initial SSE event id must match viewMeta.sequence')

  // Trigger an activity update and verify delta frame carries monotonically increasing id: <viewSeq>.
  records.mutateRun(activeRun.id, (live) => {
    live.activities.push({ at: Date.now(), role: 'service', text: 'sse-delta-tick' })
    return { result: undefined, persist: true }
  })
  await sse1.waitCount(2)
  const deltaFrame = sse1.events[1]!
  assert.equal(deltaFrame.data.kind, 'delta')
  const deltaViewSeq = (deltaFrame.data.viewMeta as { sequence: number }).sequence
  assert.equal(deltaFrame.id, String(deltaViewSeq))
  assert.ok(deltaViewSeq > firstViewSeq, 'SSE id must advance monotonically with viewSeq')

  // Close first SSE client and confirm the active run is NOT aborted.
  sse1.close()
  await new Promise((r) => setTimeout(r, 40))
  const opsAfterSseDrop = (await app.inject('/api/customization/operations')).json().operations as {
    operationId: string
    status: string
  }[]
  assert.ok(
    opsAfterSseDrop.some((o) => o.operationId === activeRun.id && o.status === 'running'),
    'SSE client disconnect must not abort active run',
  )

  // Reconnect with Last-Event-ID and verify fresh authoritative snapshot + auth_changed event on control mutation.
  const sse2 = openSse(address.port, `/api/customization/runs/${activeRun.id}/events?delta=1&keepAlive=1`, {
    'Last-Event-ID': String(deltaViewSeq),
  })
  t.after(() => sse2.close())
  await sse2.waitCount(1)
  const reconnectSnapshot = sse2.events[0]!
  assert.equal(reconnectSnapshot.data.id, activeRun.id)
  assert.equal(reconnectSnapshot.data.kind, undefined, 'reconnect with Last-Event-ID must start with fresh authoritative snapshot')
  assert.equal(reconnectSnapshot.id, String((reconnectSnapshot.data.viewMeta as { sequence: number }).sequence))

  flow.updateRunControls(activeRun.id, { action: 'block_publication', reason: 'sse auth bump' })
  await sse2.waitCount(2)
  assert.ok(
    sse2.events.some((e) => e.data.kind === 'auth_changed' && e.id === String((e.data.viewMeta as { sequence: number }).sequence)),
    'auth control change must emit auth_changed SSE frame with id: <viewSeq>',
  )
  sse2.close()

  // Explicitly cancel the active run through POST /api/customization/operations/:id/cancel.
  const cancelRunRes = await app.inject({ method: 'POST', url: `/api/customization/operations/${activeRun.id}/cancel` })
  assert.equal(cancelRunRes.statusCode, 200, cancelRunRes.body)
  assert.equal(cancelRunRes.json().operation.status, 'cancelling')
  assert.equal(records.get(activeRun.id)?.stage, 'cancelled')
})

test('backup rejects dangling references and restores verified records as read only', async (t) => {
  const bakRoot = tempDir(t, 'hg-bak-int-')
  const home = join(bakRoot, 'home')
  mkdirSync(home, { mode: 0o700 })
  const dbPath = join(home, 'customization.sqlite')
  const runtime = makeRuntime()

  const archive = await deliverBundle([demoSkill], '1.0.0', t.signal, async () => {}, { harness: 'codex' })
  const sha = createHash('sha256').update(archive).digest('hex')
  const baseRow: Comparison = {
    kind: 'development',
    source: 'user',
    caseId: 'case-bak-1',
    publicCase: publicRef(1),
    check: { label: 'c1', purpose: 'p', prompt: 'hello', expected: 'hello OK', match: 'exact' },
    original: { output: 'OLD', durationMs: 1, skillRead: false },
    candidate: { output: 'hello OK', durationMs: 1, skillRead: true },
  }
  const baseRun: Run = {
    id: 'bak-parent',
    projectId: 'bak-proj',
    title: 'Backup Parent',
    goal: 'Test backup integrity',
    mode: 'offline',
    stage: 'unchanged',
    harness: 'codex',
    harnessVersion: '1.0.0',
    actor: runtime.actor.model,
    planner: runtime.planner.model,
    createdAt: 1,
    updatedAt: 2,
    activities: [],
    comparisons: [],
  }
  const readyRun: Run = {
    ...baseRun,
    id: 'bak-ready',
    parentId: 'bak-parent',
    stage: 'ready',
    skill: demoSkill,
    skills: [demoSkill],
    delivery: {
      status: 'ready',
      archiveSha256: sha,
      install: 'pass',
      smoke: 'pass',
      remove: 'pass',
      report: passingDeliveryReport(sha),
    },
  }
  const queuedRun: Run = {
    ...baseRun,
    id: 'bak-queued',
    stage: 'queued',
    resumable: true,
  }
  const store = new Records(dbPath)
  store.put(baseRun)
  store.put(readyRun, archive)
  store.enqueue(undefined, () => queuedRun)
  store.close()

  const env = { ...process.env, HOME: bakRoot, HG_CUSTOMIZATION_DIR: home }

  {
    const sql = new DatabaseSync(dbPath)
    sql.exec('PRAGMA foreign_keys = OFF')
    sql.prepare("INSERT INTO selections(project, selected) VALUES('orphan-proj', 'nonexistent-run')").run()
    sql.close()
    const bad = spawnSync(process.execPath, [backupScript, 'create', join(bakRoot, 'bad-fk')], {
      env,
      encoding: 'utf8',
    })
    assert.notEqual(bad.status, 0, 'backup must reject SQLite foreign key violation')
    const sqlFix = new DatabaseSync(dbPath)
    sqlFix.prepare("DELETE FROM selections WHERE project='orphan-proj'").run()
    sqlFix.close()
  }

  {
    const sql = new DatabaseSync(dbPath)
    sql.prepare('DELETE FROM delivery_archives WHERE run_id=?').run('bak-ready')
    sql.close()
    const bad = spawnSync(process.execPath, [backupScript, 'create', join(bakRoot, 'bad-no-archive')], {
      env,
      encoding: 'utf8',
    })
    assert.notEqual(bad.status, 0, 'backup must reject ready run missing delivery_archives row')
    const fix = new Records(dbPath)
    fix.put(readyRun, archive)
    fix.close()
  }

  {
    const sql = new DatabaseSync(dbPath)
    sql.prepare("UPDATE runs SET data = json_set(data, '$.parentId', 'missing-parent') WHERE id=?").run('bak-ready')
    sql.close()
    const bad = spawnSync(process.execPath, [backupScript, 'create', join(bakRoot, 'bad-parent')], {
      env,
      encoding: 'utf8',
    })
    assert.notEqual(bad.status, 0, 'backup must reject dangling parentId')
    const sqlFix = new DatabaseSync(dbPath)
    sqlFix.prepare("UPDATE runs SET data = json_set(data, '$.parentId', 'bak-parent') WHERE id=?").run('bak-ready')
    sqlFix.close()
  }

  {
    const sql = new DatabaseSync(dbPath)
    const badComp: Comparison[] = [{ ...baseRow, executionIds: { candidate: 'missing-exec-id' } }]
    sql.prepare("UPDATE runs SET data = json_set(data, '$.comparisons', json(?)) WHERE id=?").run(JSON.stringify(badComp), 'bak-ready')
    sql.close()
    const bad = spawnSync(process.execPath, [backupScript, 'create', join(bakRoot, 'bad-exec')], {
      env,
      encoding: 'utf8',
    })
    assert.notEqual(bad.status, 0, 'backup must reject missing referenced execution')
    const sqlFix = new DatabaseSync(dbPath)
    sqlFix.prepare("UPDATE runs SET data = json_set(data, '$.comparisons', json('[]')) WHERE id=?").run('bak-ready')
    sqlFix.close()
  }

  {
    const sql = new DatabaseSync(dbPath)
    const danglingShare = [
      {
        id: 'share-missing-orig',
        sourceRunId: 'bak-parent',
        groupId: 'group-a',
        caseId: 'case-1',
        sharedAt: 10,
        sharedBy: 'user',
        includeResult: false,
        case: { prompt: 'p' },
        originalAvailable: true,
      },
    ]
    sql.prepare("UPDATE runs SET data = json_set(data, '$.sharedUserMaterials', json(?)) WHERE id=?").run(JSON.stringify(danglingShare), 'bak-ready')
    sql.close()
    const bad = spawnSync(process.execPath, [backupScript, 'create', join(bakRoot, 'bad-shared-orig')], {
      env,
      encoding: 'utf8',
    })
    assert.notEqual(bad.status, 0, 'backup must reject missing shared_user_originals record')
    const sqlFix = new DatabaseSync(dbPath)
    sqlFix.prepare("UPDATE runs SET data = json_remove(data, '$.sharedUserMaterials') WHERE id=?").run('bak-ready')
    sqlFix.close()
  }

  const goodSnap = join(bakRoot, 'good-snap')
  const restoredDir = join(bakRoot, 'restored')
  assert.equal(spawnSync(process.execPath, [backupScript, 'create', goodSnap], { env, encoding: 'utf8' }).status, 0)
  assert.equal(spawnSync(process.execPath, [backupScript, 'verify', goodSnap], { env, encoding: 'utf8' }).status, 0)
  assert.equal(
    spawnSync(process.execPath, [backupScript, 'restore', goodSnap, restoredDir, '--mode', 'snapshot'], {
      env,
      encoding: 'utf8',
    }).status,
    0,
  )

  const snapDb = new Records(join(restoredDir, 'customization.sqlite'))
  const snapFlow = new Workflow(runtime, snapDb, makeEngines())
  const snapApp = api(snapFlow)
  t.after(async () => {
    await snapApp.close()
    await snapFlow.close()
    snapDb.close()
  })

  const restoredQueued = snapDb.get('bak-queued')
  assert.equal(restoredQueued?.stage, 'queued', 'snapshot restore must preserve original stage untouched')
  assert.equal(restoredQueued?.restoreContinuity?.mode, 'snapshot')
  assert.equal(restoredQueued?.restoreContinuity?.archived, true)
  assert.equal(restoredQueued?.restoreContinuity?.unverifiedIndependence, true)
  assert.deepEqual(snapDb.queuedIds(), [], 'pending_runs must be emptied on snapshot restore')

  for (const req of [
    { method: 'POST' as const, url: '/api/customization/runs/bak-queued/resume', payload: {} },
    { method: 'POST' as const, url: '/api/customization/runs/bak-queued/pause', payload: {} },
    {
      method: 'POST' as const,
      url: '/api/customization/runs/bak-ready/controls',
      payload: { action: 'block_publication', reason: 'test' },
    },
    {
      method: 'POST' as const,
      url: '/api/customization/runs/bak-ready/opinions',
      payload: { author: 'user', basis: 'note' },
    },
  ]) {
    const res = await snapApp.inject(req)
    assert.ok(res.statusCode >= 400 && res.statusCode < 500, `${req.url} expected 4xx in snapshot mode, got ${res.statusCode}`)
  }

  // Read-only GET & report download still succeed on snapshot-restored runs.
  const reportRes = await snapApp.inject('/api/customization/runs/bak-ready/download?format=report')
  assert.equal(reportRes.statusCode, 200, reportRes.body)
  assert.equal(reportRes.json().restoreContinuity?.archived, true)
})
