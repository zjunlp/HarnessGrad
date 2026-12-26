import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { ExperimentScheduler, experimentCapacity, experimentScheduler, runCases } from '../src/experiment-scheduler.ts'

test('workflow instances on one store share limits, including mutually exclusive registered services', async t => {
  const store = {}
  assert.equal(experimentScheduler(store), experimentScheduler(store))
  assert.notEqual(experimentScheduler(store), experimentScheduler({}))
  assert.throws(() => experimentCapacity({ HG_CUSTOMIZATION_REVIEW_CONCURRENCY: '0' }), /正整数/)
  const scheduler = new ExperimentScheduler(experimentCapacity({
    HG_CUSTOMIZATION_EXPERIMENT_CONCURRENCY: '2',
    HG_CUSTOMIZATION_REVIEW_CONCURRENCY: '1',
  }))
  assert.deepEqual(scheduler.capacity, { actors: 2, browsers: 2, shared: 1, reviews: 1 })
  const started: number[] = []
  const gate = Promise.withResolvers<void>()
  const profile = (environment: string) => ({ fileTask: { inputs: {}, outputs: {}, environment } })
  const first = scheduler.answer(profile('one'), t.signal, async () => {
    started.push(1)
    await gate.promise
  })
  const second = scheduler.answer(profile('two'), t.signal, async () => { started.push(2) })
  await scheduler.answer({}, t.signal, async () => { started.push(3) })
  assert.deepEqual(started, [1, 3])
  gate.resolve()
  await Promise.all([first, second])
  assert.deepEqual(started, [1, 3, 2])
})

test('a cancelled queued experiment never dispatches and its slot can be reused after an error', async t => {
  const scheduler = new ExperimentScheduler({ actors: 1, browsers: 1, reviews: 1 })
  const abort = new AbortController()
  const gate = Promise.withResolvers<void>()
  const first = scheduler.answer({}, t.signal, async () => {
    await gate.promise
    throw new Error('first')
  })
  const second = scheduler.answer({}, abort.signal, async () => assert.fail('cancelled'))
  abort.abort()
  await assert.rejects(second, { name: 'AbortError' })
  await scheduler.review(t.signal, async () => gate.resolve())
  await assert.rejects(first, /first/)
  assert.equal(await scheduler.answer({}, t.signal, async () => 42), 42)
})

test('a failed row stops future work but cannot return before another in-flight execution finishes', async t => {
  const gate = Promise.withResolvers<void>()
  const started: string[] = []
  const work = runCases(['a', 'b', 'c'], t.signal, async (label, i) => {
    started.push(label)
    if (i === 0) throw new Error('failed')
    await gate.promise
    started.push(label + '-persisted')
  }, 2)
  const verify = assert.rejects(work, /failed/).then(() => started.push('done'))
  await setImmediate()
  assert.deepEqual(started, ['a', 'b'])
  gate.resolve()
  await verify
  assert.deepEqual(started, ['a', 'b', 'b-persisted', 'done'])
})

test('browser tasks share a separate limit but queued pages cannot hold an actor slot', async t => {
  const scheduler = new ExperimentScheduler({ actors: 2, browsers: 1, reviews: 1 })
  const browser = { fileTask: { inputs: {}, outputs: {}, service: { browser: { title: 'private' }, routes: [] } } }
  const gate = Promise.withResolvers<void>()
  const started: number[] = []
  const first = scheduler.answer(browser, t.signal, async () => {
    started.push(1)
    await gate.promise
  })
  const second = scheduler.answer(browser, t.signal, async () => { started.push(2) })
  await scheduler.answer({}, t.signal, async () => { started.push(3) })
  assert.deepEqual(started, [1, 3])
  gate.resolve()
  await Promise.all([first, second])
  assert.deepEqual(started, [1, 3, 2])
})
