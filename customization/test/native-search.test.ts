import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  nativeRequest,
  nativeRoute,
  nativeSearchStatus,
  wireApi,
  type NativeProvider,
  type WireApi,
  type ModelBody,
} from '../src/native-search.ts'
import { nativeTranscript } from '../src/native-events.ts'

const chat = 'openai-completions'
const responses = 'openai-responses'
const tool = { type: 'web_search' }
const flash = { type: 'deepseek_web_search' }
const include = ['reasoning.encrypted_content']
const withSources = { include: [...include, 'web_search_call.action.sources'] }
const glmTool = (search_engine: string) => ({
  ...tool,
  web_search: { enable: true, search_result: true, search_engine },
})
const qwen = '/compatible-mode/v1'

test('all first-party route variants add only the respective search fields and retain Pi functions', () => {
  const cases: [string, string, WireApi, NativeProvider, object?, object?][] = [
    ['api.openai.com/v1', 'gpt-6-luna', responses, 'openai', tool, withSources],
    ['api.openai.com:443/v1/', 'gpt-5.4-mini-2026-07-08', responses, 'openai', tool, withSources],
    ['api.deepseek.com', 'deepseek-flash', responses, 'deepseek', flash],
    ['api.deepseek.com/v1', 'deepseek-v4-flash', chat, 'deepseek', flash],
    ['api.deepseek.com', 'deepseek-v4-pro', responses, 'deepseek', tool],
    ['project.cn-beijing.maas.aliyuncs.com' + qwen, 'qwen4-35b-a3b', responses, 'qwen', tool],
    ['dashscope-intl.aliyuncs.com' + qwen, 'qwen3.8-omni-flash', responses, 'qwen', tool],
    [
      'dashscope.aliyuncs.com' + qwen,
      'qwen3.7-flash',
      chat,
      'qwen',
      undefined,
      { enable_search: true, include_tool_usage: true },
    ],
    ['api.moonshot.cn/v1', 'kimi-k3.1-pro', responses, 'kimi', tool, withSources],
    ['api.moonshot.ai/v1', 'kimi-k3', responses, 'kimi', tool, withSources],
    ['open.bigmodel.cn/api/v1', 'glm-5.3-flash', responses, 'glm', tool],
    ['open.bigmodel.cn/api/paas/v4', 'glm-5.3', chat, 'glm', glmTool('search_std')],
    ['api.z.ai/api/paas/v4', 'glm-5.3', chat, 'glm', glmTool('search_pro_jina')],
    ['tokenhub.tencentmaas.com/v1', 'hy4', responses, 'hy', tool],
    ['tokenhub.tencentmaas.com/v1', 'hy3', chat, 'hy', undefined, { web_search_options: { enable: true } }],
    ['api.xiaomimimo.com/v1', 'mimo-v2.6-pro', chat, 'mimo', tool],
    ['api.ant-ling.com/v1', 'Ling-3.1-flash', chat, 'ling', undefined, { enable_search: true }],
  ]
  for (const [host, model, wire, provider, definition, fields] of cases) {
    const route = nativeRoute('https://' + host, model, wire)
    assert.equal(route.state, 'ready', host)
    assert.equal(route.provider, provider)
    const fn = { name: 'check_evidence', parameters: { type: 'object' } }
    const local = wire === chat ? { type: 'function', function: fn } : { type: 'function', ...fn }
    const original: ModelBody = { stream: true, model, tools: [local], include, tool_choice: 'auto' }
    const before = structuredClone(original)
    const requested = nativeRequest(route, original)
    assert.deepEqual(requested, { ...original, tools: definition ? [local, definition] : [local], ...fields })
    assert.deepEqual(nativeRequest(route, requested), requested)
    assert.deepEqual(original, before)
  }
  assert.equal(wireApi('responses'), responses)
  assert.equal(wireApi('chat-completions'), chat)
  assert.equal(wireApi('chat_completions'), chat)
})

test('known exclusions are distinguished from unadapted protocols, models and regions', () => {
  const cases: [string, string, WireApi, 'unadapted' | 'unsupported'][] = [
    ['api.openai.com/v1', 'gpt-6-luna', chat, 'unsupported'],
    ['api.openai.com/v1', 'gpt-5-search-api', chat, 'unadapted'],
    ['api.deepseek.com', 'deepseek-v4-pro', chat, 'unsupported'],
    ['api.deepseek.com', 'deepseek-v4.1-flash-1017', chat, 'unadapted'],
    ['dashscope.aliyuncs.com' + qwen, 'qwen-plus-2025-01-25', responses, 'unsupported'],
    ['dashscope.aliyuncs.com' + qwen, 'qwen-max', responses, 'unsupported'],
    ['dashscope-us.aliyuncs.com' + qwen, 'qwen3.7-flash', responses, 'unadapted'],
    ['dashscope-intl.aliyuncs.com' + qwen, 'qwen4-max', chat, 'unadapted'],
    ['trial.cn-beijing.maas.aliyuncs.com' + qwen, 'qwen4-max', responses, 'unadapted'],
    ['project.eu-central-1.maas.aliyuncs.com' + qwen, 'qwen4-max', responses, 'unadapted'],
    ['api.moonshot.cn/v1', 'kimi-k3', chat, 'unsupported'],
    ['open.bigmodel.cn/api/paas/v4', 'glm-5.3-flash', responses, 'unsupported'],
    ['api.z.ai/api/paas/v4', 'glm-5.3-flash', responses, 'unadapted'],
    ['tokenhub.tencentmaas.com/v1', 'hy4-flash', responses, 'unsupported'],
    ['api.xiaomimimo.com/v1', 'mimo-v2.6-pro', responses, 'unsupported'],
    ['api.ant-ling.com/v1', 'Ling-3.1-flash', responses, 'unadapted'],
  ]
  for (const [host, model, wire, state] of cases) {
    const route = nativeRoute('https://' + host, model, wire)
    assert.equal(route.state, state, host)
    assert.ok(route.reason)
    const body = { stream: true, model, tools: [] }
    assert.deepEqual(nativeRequest(route, body), body)
  }
})

test('status uses only the selected triple, never reflecting private config or enabling a relay', () => {
  const env = {
    HG_CUSTOMIZATION_BASE_URL: 'https://api.openai.com/v1',
    HG_CUSTOMIZATION_MODEL: 'gpt-6-luna',
    HG_CUSTOMIZATION_API_KEY: 'private-token',
    HG_CUSTOMIZATION_RESEARCH: 'off',
    HG_CUSTOMIZATION_PI_WIRE_API: 'responses',
  }
  assert.deepEqual(nativeSearchStatus(env), { state: 'ready', label: 'OpenAI' })
  for (const url of [
    'http://api.openai.com/v1',
    'https://api.openai.com.private.example/v1',
    'https://api.openai.com:8443/v1',
    'https://api.openai.com:bad/v1',
    'https://api.openai.com/v1?private',
    'https://api.openai.com/v1#private',
    'https://private@api.openai.com/v1',
    'https://api.openai.com/proxy/../v1',
    'https://api.openai.com/private/v1',
    'https://api.openai.com%2Fprivate/v1',
  ]) {
    const status = nativeSearchStatus({ ...env, HG_CUSTOMIZATION_BASE_URL: url })
    assert.equal(status.state, 'unadapted')
    assert.doesNotMatch(JSON.stringify(status), /private|https?:|api\.openai\.com/)
  }
  assert.equal(nativeSearchStatus({ ...env, HG_CUSTOMIZATION_PI_WIRE_API: 'private' }).state, 'unadapted')
  assert.equal(nativeSearchStatus({ ...env, HG_CUSTOMIZATION_PI_WIRE_API: undefined }).state, 'unsupported')
  assert.doesNotMatch(
    JSON.stringify(nativeSearchStatus({ ...env, HG_CUSTOMIZATION_MODEL: 'private' })),
    /private/,
  )
})

test('report only observed counts and terminal search status without provider metadata or intent guesses', () => {
  const href = 'https://public.example.org/private'
  const source = { url: href, title: 'private' }
  const items: [NativeProvider, object, number, number?][] = [
    ['glm', { web_search: [{ link: href }] }, 1],
    [
      'hy',
      { choices: [{ delta: { search_results: [source] } }], usage: { tool_usage: { web_search_call: 2 } } },
      1,
      2,
    ],
    [
      'mimo',
      {
        choices: [{ delta: { annotations: [{ type: 'url_citation', ...source }] } }],
        usage: { web_search_usage: { tool_usage: 3 } },
      },
      1,
      3,
    ],
    ['qwen', { tool_usage: { web_search: { num_requests: 2 } } }, 0, 2],
    ['ling', { choices: [{ delta: { annotations: [{ type: 'url_citation', url_citation: source }] } }] }, 1],
    [
      'kimi',
      { type: 'response.output_text.annotation.added', annotation: { type: 'url_citation', ...source } },
      1,
    ],
  ]
  for (const [provider, event, n, requests] of items) {
    const transcript = nativeTranscript(provider)
    transcript.feed(event)
    transcript.feed(event)
    const result = transcript.finish()
    assert.equal(result?.sourceCount, n)
    assert.equal(result?.requests, requests)
    assert.equal(result?.status, 'reported')
    assert.doesNotMatch(JSON.stringify(result), /https:|private/)
    assert.equal(transcript.finish(), undefined)
  }
  const q = nativeTranscript('qwen')
  q.feed({ usage: { x_tools: { web_search: { count: 5 } } } })
  assert.equal(q.finish(), undefined)
  const s = nativeTranscript('glm')
  s.feed({
    type: 'response.output_item.done',
    output_index: 0,
    item: { type: 'web_search_call', status: 'failed', error: 'private' },
  })
  assert.deepEqual(s.finish(), { label: 'GLM', status: 'failed', sourceCount: 0 })
})
