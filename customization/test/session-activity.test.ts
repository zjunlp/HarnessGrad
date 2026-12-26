import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runSession, type SessionInput } from '../src/planner.ts'

test(
  'Pi reports only model phases, including replies without usage and failed requests',
  { skip: process.env.HG_CUSTOMIZATION_PI_BIN ? false : 'Set HG_CUSTOMIZATION_PI_BIN to the local Pi SDK executable' },
  async (t) => {
    const events: string[] = []
    const started = Promise.withResolvers<void>()
    let requests = 0
    t.mock.method(globalThis, 'fetch', async () => {
      // The start notification must arrive while the response is still pending.
      await started.promise
      if (++requests > 2) return new Response('private provider error', { status: 403 })
      const name = requests === 1 ? 'inspect_item' : 'finish'
      const call = {
        id: 'call_' + requests,
        index: 0,
        type: 'function',
        function: { name, arguments: '{"item":"private item"}' },
      }
      const delta = { role: 'assistant', reasoning_content: 'private thought', tool_calls: [call] }
      const chunk = { choices: [{ index: 0, delta, finish_reason: 'tool_calls' }] }
      return new Response('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n', {
        headers: { 'Content-Type': 'text/event-stream' },
      })
    })
    let done = false
    const input: SessionInput = {
      instructions: '检查记录再提交。',
      context: { goal: '核对内容' },
      model: {
        apiKey: 'synthetic-secret',
        baseUrl: 'https://example.invalid/v1',
        model: 'deepseek-flash',
        wireApi: 'openai-completions',
      },
      signal: AbortSignal.timeout(20_000),
      onModelActivity(phase) {
        events.push(phase)
        if (phase === 'started') started.resolve()
      },
      finish: 'finish',
      isDone: () => done,
      tools: ['inspect_item', 'finish'].map((name) => ({
        name,
        description: name,
        parameters: { type: 'object', properties: { item: { type: 'string' } } },
        async execute() {
          events.push(name)
          done = name === 'finish'
          return 'private result'
        },
      })),
    }
    await runSession(input)
    await runSession(input) // Already done. No new request or activity.
    assert.deepEqual(events, ['started', 'completed', 'inspect_item', 'started', 'completed', 'finish'])
    done = false
    events.length = 0
    await assert.rejects(runSession(input), /完整的模型回复/)
    assert.deepEqual(events, ['started', 'failed'])
    assert.equal(requests, 3)
  },
)
