import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { PlannerMetrics } from '../contract.ts'
import { plannerUsage, usageCallbacks, type UsageTotals } from '../src/planner-usage.ts'
import { requestDecision, type DecisionInput, type DecisionUsage } from '../src/planner.ts'

test('usage summaries distinguish an unreported cache counter from a reported zero', () => {
  const totals: UsageTotals = {}
  const { onMetrics, onUsage } = usageCallbacks(totals, 'grading')
  onMetrics({ requests: 1 })
  onUsage({ input: 20, output: 10 })
  assert.equal(totals.plannerMetrics?.cacheRead, undefined)
  onMetrics({ cacheRead: 0 })
  assert.equal(totals.plannerMetrics?.cacheRead, 0)
  assert.equal(totals.plannerMetrics?.cacheWrite, undefined)
})

test('Chat usage counts one complete report per turn and never guesses missing fields', () => {
  const meter = plannerUsage('openai-completions')
  for (const value of [undefined, null, '7', -1, 1.5, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    meter.feed({ usage: { prompt_tokens: value, completion_tokens: 2 } })
    meter.feed({ usage: { prompt_tokens: 7, completion_tokens: value } })
    assert.equal(meter.finish(), undefined)
  }
  meter.feed({ usage: { prompt_tokens: 0, completion_tokens: 0 } })
  assert.deepEqual(meter.finish(), { usage: { input: 0, output: 0 } })
  meter.feed({ usage: { prompt_tokens: 10, completion_tokens: 2, prompt_cache_hit_tokens: 5 } })
  const usage = {
    prompt_tokens: 12, completion_tokens: 4, prompt_tokens_details: { cached_tokens: 5, cache_write_tokens: 2 },
    completion_tokens_details: { reasoning_tokens: 3 }, private: 'never returned',
  }
  meter.feed({ usage })
  meter.feed({ usage })
  assert.deepEqual(meter.finish(), { usage: { input: 12, output: 4 }, cacheRead: 5, cacheWrite: 2 })
  assert.equal(meter.finish(), undefined)
  for (const key of ['prompt_cache_hit_tokens', 'cached_tokens']) {
    meter.feed({ choices: [{ usage: { prompt_tokens: 12, completion_tokens: 4, [key]: 8 } }] })
    assert.deepEqual(meter.finish(), { usage: { input: 12, output: 4 }, cacheRead: 8 })
  }
  meter.feed({ usage: { ...usage, prompt_tokens: 3 } })
  assert.deepEqual(meter.finish(), { usage: { input: 3, output: 4 } })
})

test('Responses usage accepts terminal reports on success, truncation or failure', () => {
  const meter = plannerUsage('openai-responses')
  const response = { usage: { input_tokens: 8, output_tokens: 2, input_tokens_details: { cached_tokens: 0 } } }
  meter.feed({ type: 'response.created', response })
  assert.equal(meter.finish(), undefined)
  for (const type of ['response.completed', 'response.incomplete', 'response.failed']) {
    meter.feed({ type, response })
    assert.deepEqual(meter.finish(), { usage: { input: 8, output: 2 }, cacheRead: 0 })
  }
})

test('a real Pi decision reports explicit zero and billed failures, but marks omitted counters missing',
  { skip: !process.env.HG_CUSTOMIZATION_PI_BIN && 'Set HG_CUSTOMIZATION_PI_BIN to the local Pi SDK executable' }, async t => {
    const updates: Partial<PlannerMetrics>[] = []
    const measured: DecisionUsage[] = []
    const input: DecisionInput = {
      model: { model: 'example', wireApi: 'openai-completions', apiKey: 'fixture-token', baseUrl: 'https://example.invalid/v1' },
      instructions: 'Submit the result.', context: {}, signal: t.signal,
      tool: { name: 'submit_result', description: 'Submit', parameters: { type: 'object', properties: {} } },
      onUsage: entry => measured.push(entry),
      onMetrics: entry => updates.push(entry),
    }
    const tool = { index: 0, type: 'function', id: 'call_1', function: { name: 'submit_result', arguments: '{}' } }
    const choice = { index: 0, delta: { role: 'assistant', tool_calls: [tool] }, finish_reason: 'tool_calls' }
    const replies = [
      { choices: [choice], usage: { prompt_tokens: 8 } },
      { choices: [{ ...choice, usage: { prompt_tokens: 0, completion_tokens: 0 } }] },
      {
        type: 'response.failed',
        response: {
          id: 'resp_1', output: [], status: 'failed', error: { code: 'server_error', message: 'private provider error' },
          usage: { input_tokens: 15, output_tokens: 1, input_tokens_details: { cached_tokens: 5, cache_write_tokens: 2 } },
        },
      },
    ]
    t.mock.method(globalThis, 'fetch', async () => new Response('data: ' + JSON.stringify(replies.shift()) + '\n\ndata: [DONE]\n\n', {
      headers: { 'Content-Type': 'text/event-stream' },
    }))
    await requestDecision(input)
    assert.deepEqual(measured, [])
    assert.equal(updates.filter(entry => entry.missingUsage).length, 1)
    await requestDecision(input)
    await assert.rejects(requestDecision({ ...input, model: { ...input.model, wireApi: 'openai-responses' } }), /模型回复/)
    assert.deepEqual(measured, [{ input: 0, output: 0 }, { input: 15, output: 1 }])
    assert.deepEqual(updates.filter(entry => entry.cacheRead), [{ cacheRead: 5, cacheWrite: 2 }])
    assert.doesNotMatch(JSON.stringify(updates), /private|fixture|example/)
  })
