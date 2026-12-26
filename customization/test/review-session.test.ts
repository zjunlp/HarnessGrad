import assert from 'node:assert/strict'
import { test } from 'node:test'
import { requestDecision, SubmissionIssue, type DecisionInput, type SessionInput } from '../src/planner.ts'
import { reviewLibrary } from '../src/research-review.ts'
import type { ReviewAttempt } from '../src/task-draft.ts'
import { ReviewIssue, submitReview } from '../src/review-session.ts'

const model = { apiKey: 'offline-test-key', model: 'fixture', baseUrl: 'https://fixture.invalid' }
const original = {
  origins: ['source-a', 'unknown'], controls: ['private-control'], extra: 'remove',
}
function check(fields: Record<string, unknown>) {
  if (Array.isArray(fields.origins) && fields.origins[1] === 'source-b') return fields
  throw new ReviewIssue('请选择有效来源。', {
    code: 'source', path: 'origins.1', relatedPath: 'origins.0', allowed: ['source-a', 'source-b'],
  })
}
function fixture(signal: AbortSignal) {
  const request: DecisionInput = {
    signal, instructions: '核对来源', context: { sources: ['source-a', 'source-b'] }, model,
    tool: {
      name: 'submit_task_review', description: '核对',
      parameters: {
        type: 'object', additionalProperties: false, required: ['origins', 'controls'],
        properties: {
          origins: { type: 'array', items: { type: 'string' } },
          controls: { type: 'array', items: { type: 'string' } },
          extra: { type: 'string' },
        },
      },
    },
  }
  let state: ReviewAttempt | undefined
  return {
    request,
    get state() { return state },
    run(execute: (input: SessionInput) => Promise<void>, fallback?: typeof check) {
      return submitReview(request, check, {
        ask: requestDecision, addReference: () => assert.fail(), library: reviewLibrary(signal, execute),
        repair: {
          saved: state,
          save(value) { state = value && JSON.parse(JSON.stringify(value)) },
        },
        fallback,
      })
    },
  }
}

test('a private submission can repair one row and drop an optional field after recovery', async t => {
  const f = fixture(t.signal)
  await assert.rejects(f.run(async ({ tools, isDone, hostedSearch }) => {
    assert.equal(hostedSearch, false)
    const result = await tools.at(-1)!.execute(original)
    assert.deepEqual(result, {
      revision: 1, code: 'source', path: 'origins.1', relatedPath: 'origins.0',
      allowed: ['source-a', 'source-b'], error: '请选择有效来源。',
    })
    assert.equal(isDone(), false)
    throw new Error('offline interruption')
  }), /offline interruption/)
  assert.deepEqual(f.state?.fields, original)
  const result = await f.run(async ({ context, tools, isDone }) => {
    assert.partialDeepStrictEqual(context, { pendingReview: { revision: 1, fields: original } })
    const submit = tools.at(-1)!.execute
    assert.partialDeepStrictEqual(await submit({ baseRevision: 2, unset: ['extra'] }), { code: 'revision', revision: 1 })
    assert.partialDeepStrictEqual(await submit({ baseRevision: 1, unset: ['controls'] }), { code: 'unset', revision: 1 })
    assert.partialDeepStrictEqual(await submit({ baseRevision: 1, replaceAt: { origins: 5 }, origins: ['b'] }),
      { code: 'index', revision: 1 })
    assert.equal(isDone(), false)
    await submit({ baseRevision: 1, replaceAt: { origins: 1 }, origins: ['source-b'], unset: ['extra'] })
    assert.equal(isDone(), true)
  })
  assert.deepEqual(result, { origins: ['source-a', 'source-b'], controls: original.controls })
  assert.equal(f.state, undefined)
})

test('a repeated business error stops on identical material, survives restart and expires when context changes', async t => {
  const f = fixture(t.signal)
  await assert.rejects(f.run(async ({ tools, isDone }) => {
    const submit = tools.at(-1)!.execute
    await submit(original)
    await submit({ baseRevision: 1, origins: ['source-a', 'still-wrong'] })
    assert.equal(isDone(), false)
    await submit({ baseRevision: 2, origins: original.origins })
    assert.equal(isDone(), true)
  }), /重复提交/)
  assert.equal(f.state?.stopped, true)
  await assert.rejects(f.run(async () => assert.fail('no paid retry')), /重复提交/)
  f.request.context = { sources: ['new-source'] }
  await f.run(async ({ tools, context }) => {
    assert.doesNotMatch(JSON.stringify(context), /private-control|pendingReview/)
    await tools.at(-1)!.execute({ origins: ['source-a', 'source-b'], controls: [] })
  })
})

test('repeated optional evidence can fall back only after the core is revalidated', async t => {
  const f = fixture(t.signal)
  const twoCalls = async ({ tools, isDone }: SessionInput) => {
    await tools.at(-1)!.execute(original)
    assert.equal(isDone(), false)
    await tools.at(-1)!.execute({ baseRevision: 1 })
    assert.equal(isDone(), true)
  }
  const result = await f.run(twoCalls, ({ controls }) => ({ controls, pending: true }))
  assert.deepEqual(result, { controls: original.controls, pending: true })
  assert.equal(f.state, undefined)
  await assert.rejects(f.run(twoCalls, () => { throw new SubmissionIssue('invalid core') }), /重复提交/)
})
