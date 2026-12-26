import assert from 'node:assert/strict'
import { test } from 'node:test'
import { piChatCompat, thinkingLevels, withThinking, type ThinkingLevel } from '../src/thinking.ts'

const chat = 'openai-completions'
const responses = 'openai-responses'

test('Pi preserves reasoning history only for the appropriate model family', () => {
  assert.equal(piChatCompat('deepseek-v4-flash').requiresReasoningContentOnAssistantMessages, true)
  assert.equal(piChatCompat('GLM-5.4').thinkingFormat, 'zai')
  assert.equal(piChatCompat('qwen3.7-flash').thinkingFormat, 'qwen')
  for (const id of ['gpt-5.4', 'relay-model']) {
    assert.equal(piChatCompat(id).thinkingFormat, 'openai')
    assert.equal(piChatCompat(id).requiresReasoningContentOnAssistantMessages, undefined)
  }
})

test('expose only supported, distinct settings for this model and protocol', () => {
  assert.deepEqual(thinkingLevels('gpt-6.2-sol', responses), ['default', 'low', 'medium', 'high', 'xhigh', 'max'])
  assert.deepEqual(thinkingLevels(' GLM-5.3-Flash ', chat), ['default', 'low', 'high', 'max'])
  assert.deepEqual(thinkingLevels('glm-5.3-flash', responses), ['default', 'high', 'max'])
  assert.deepEqual(thinkingLevels('unknown', chat), ['default'])
  assert.deepEqual(thinkingLevels('gpt-5.4', ''), ['default'])
  assert.throws(() => withThinking({}, { model: 'gpt-6.2-sol', thinkingLevel: 'off' }, responses, 'probe'), /思考强度/)
  assert.throws(() => withThinking({}, { model: 'glm-5.3-flash', thinkingLevel: 'low' }, responses, 'codex'), /思考强度/)
})

test('default removes Pi controls, preserves tool history and leaves Codex defaults alone', () => {
  const selection = { model: 'gpt-5.4' }
  const messages = [{ role: 'assistant', reasoning_content: 'tool history' }]
  const input = { messages, enable_thinking: true, thinking: { type: 'enabled' }, reasoning_effort: 'high' }
  assert.deepEqual(withThinking(input, selection, chat, 'pi'), { messages })
  assert.deepEqual(withThinking(input, selection, chat, 'opencode'), { messages })
  const request = { reasoning: { effort: 'low', summary: 'auto' }, input: ['task'] }
  assert.deepEqual(withThinking(request, selection, responses, 'pi'), { input: ['task'] })
  assert.deepEqual(withThinking(request, selection, responses, 'codex'), request)
  const explicit = { ...selection, thinkingLevel: 'medium' as const }
  assert.deepEqual(withThinking(request, explicit, responses, 'codex').reasoning, { effort: 'medium', summary: 'auto' })
  assert.equal(request.reasoning.effort, 'low')
})

test('translate model switches and effort without sending conflicting controls', () => {
  const enabled = { type: 'enabled' }
  const cases: [string, ThinkingLevel, object][] = [
    ['gpt-5', 'minimal', { reasoning_effort: 'minimal' }],
    ['GPT-5.4', 'off', { reasoning_effort: 'none' }],
    ['gpt-6.2-sol', 'xhigh', { reasoning_effort: 'xhigh' }],
    ['deepseek-v4.1-flash-1017', 'low', { thinking: enabled, reasoning_effort: 'low' }],
    ['deepseek-flash', 'off', { thinking: { type: 'disabled' } }],
    ['glm-5.3-flash', 'max', { thinking: { ...enabled, clear_thinking: false }, reasoning_effort: 'max' }],
    ['qwen4-35b-a3b', 'xhigh', { reasoning_effort: 'xhigh' }],
    ['qwen3.7-flash', 'on', { enable_thinking: true }],
    ['qwen3.7-flash', 'off', { enable_thinking: false }],
    ['hy4', 'off', { reasoning_effort: 'no_think' }],
    ['kimi-k3', 'high', { thinking: enabled, reasoning_effort: 'high' }],
    ['mimo-v2.6-flash', 'on', { thinking: enabled }],
    ['Ling-3.1-flash', 'off', { thinking: { type: 'disabled' } }],
  ]
  for (const [model, thinkingLevel, expected] of cases) {
    const selection = { model, thinkingLevel }
    assert.deepEqual(withThinking({}, selection, chat, 'probe'), expected, model)
    assert.deepEqual(withThinking({ thinking: enabled, reasoning_effort: 'medium' }, selection, chat, 'pi'), expected, model)
  }
  for (const model of ['gpt-5.4', 'qwen4-max', 'deepseek-flash']) {
    assert.deepEqual(withThinking({}, { model, thinkingLevel: 'off' }, responses, 'probe'), { reasoning: { effort: 'none' } })
  }
})
