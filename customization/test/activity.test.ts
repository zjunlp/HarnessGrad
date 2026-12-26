import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { ActivityTrace } from '../contract.ts'
import { currentActivity, observe, withActivity, type Progress } from '../src/activity.ts'
import { requestProgress } from '../src/actor-stream.ts'

test('concurrent answers stay attached to the right parent without inheriting the parent tool', async () => {
  const events: ActivityTrace[] = []
  const emit: Progress = (_, trace) => events.push({ ...currentActivity(), ...trace })
  const gate = Promise.withResolvers<void>()
  await withActivity({ stepId: 'review', candidate: 3 }, () =>
    observe(emit, { work: 'acceptance', tool: 'run_case' }, 'check', async () => {
      const first = observe(emit, { work: 'answer', caseNo: 1 }, 'answer', async () => {
        await gate.promise
        emit('reply')
        assert.equal(currentActivity()?.caseNo, 1)
      })
      await observe(
        emit,
        { work: 'answer', caseNo: 2 },
        'answer',
        async () => false,
        (value) => !value,
      )
      gate.resolve()
      await first
      assert.equal(currentActivity()?.tool, 'run_case')
    }),
  )
  const children = events.filter((item) => item.work === 'answer')
  assert.ok(children.every((item) => item.parentId === events[0].operationId && !item.tool))
  assert.ok(children.every((item) => item.stepId === 'review' && item.candidate === 3))
  assert.notEqual(children[0].operationId, children[1].operationId)
  assert.equal(children[0].operationId, children.at(-1)?.operationId)
  assert.deepEqual(
    children.map((item) => item.state),
    ['started', 'started', 'rejected', undefined, 'completed'],
  )
  assert.equal(currentActivity(), undefined)
})

test('request times and errors are attributable without logging credentials, prompt text or exceptions', async (t) => {
  const events: ActivityTrace[] = []
  const emit: Progress = (_, trace) => events.push(trace!)
  let now = 500
  t.mock.method(Date, 'now', () => now)
  const controller = new AbortController()
  const request = requestProgress(controller.signal, emit)
  await assert.rejects(
    observe(emit, { work: 'answer' }, 'answer', async () => {
      const a = request()
      now += 54
      a.end(true)
      const b = request()
      now += 32
      b.end()
      throw new Error('private fixture')
    }),
  )
  assert.deepEqual(
    events.map((e) => e.state),
    ['started', 'started', 'failed', 'started', 'completed', 'failed'],
  )
  assert.deepEqual(
    events.map((e) => e.durationMs),
    [undefined, 0, 54, 0, 32, 86],
  )
  assert.equal(events[1].operationId, events[2].operationId)
  assert.notEqual(events[1].operationId, events[3].operationId)
  controller.abort()
  request().end()
  assert.equal(events.length, 6)
  assert.doesNotMatch(JSON.stringify(events), /private fixture/)
})
