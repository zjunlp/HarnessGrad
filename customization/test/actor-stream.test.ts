import assert from 'node:assert/strict'
import { test } from 'node:test'
import { usageMeter } from '../src/actor-stream.ts'

function data(body: unknown) {
  return Buffer.from('data: ' + JSON.stringify(body) + '\r\n\r\n')
}

test('only explicit terminal Responses counters survive fragmented SSE and repeated events', () => {
  const meter = usageMeter('codex')
  const observe = meter.begin()
  const response = {
    id: 'private-id',
    usage: { input_tokens: 35, output_tokens: 7, output_tokens_details: { private: 'private-content' } },
  }
  observe(data({ type: 'response.created', response }))
  observe(data({ type: 'response.output_text.delta', delta: 'private-text', response }))
  assert.equal(meter.summary(), undefined)
  const frame = data({ type: 'response.completed', response, text: '测试密钥' })
  for (const byte of frame) observe(Uint8Array.of(byte))
  observe(frame)
  assert.deepEqual(meter.summary(), { input: 35, output: 7, requests: 1, reportedRequests: 1 })
})

for (const harness of ['pi', 'opencode'] as const) {
  test(harness + ' counts reported requests without estimating missing or invalid usage', () => {
    const meter = usageMeter(harness)
    const first = meter.begin()
    const second = meter.begin()
    const third = meter.begin()
    second(data({ choices: [{ delta: { content: 'private', usage: { prompt_tokens: 5, completion_tokens: 2 } } }] }))
    for (const usage of [
      null, { total_tokens: 8 }, { prompt_tokens: 4 }, { prompt_tokens: '1', completion_tokens: 7 },
      { prompt_tokens: -1, completion_tokens: 1 }, { prompt_tokens: 1.5, completion_tokens: 1 },
    ]) second(data({ usage }))
    assert.equal(meter.summary(), undefined)
    third(data({ usage: { prompt_tokens: 2, completion_tokens: 0 } }))
    first(Buffer.from('data: {"usage":{"prompt_tokens":7,\ndata: "completion_tokens":4}}\n\ndata: [DONE]\n\n'))
    assert.deepEqual(meter.summary(), { input: 9, output: 4, requests: 3, reportedRequests: 2 })
  })
}
