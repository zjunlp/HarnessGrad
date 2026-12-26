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
import { searchStatus } from '../src/search-config.ts'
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

test('relays can try a known search recipe without claiming the service supports it', () => {
  const cases: [string, WireApi, NativeProvider, string][] = [
    ['gpt-6.2-sol', responses, 'openai', 'sources'],
    ['deepseek-v4.1-flash-1017', chat, 'deepseek', 'deepseek'],
    ['deepseek-flash', responses, 'deepseek', 'deepseek'],
    ['qwen4-35b-a3b', chat, 'qwen', 'qwen'],
    ['kimi-k3', responses, 'kimi', 'sources'],
    ['glm-5.3-flash', chat, 'glm', 'glm-cn'],
    ['glm-5.3-flash', responses, 'glm', 'tool'],
    ['hy4', chat, 'hy', 'hy'],
    ['mimo-v2.6-pro', chat, 'mimo', 'tool'],
    ['ling-3.1-flash', chat, 'ling', 'ling'],
  ]
  for (const [model, wire, provider, variant] of cases) {
    const url = 'https://relay.example:8443/route/v1' + (wire === chat ? '/chat/completions' : '/responses')
    const route = nativeRoute(url, model, wire)
    assert.equal(route.state, 'unverified')
    assert.equal(route.provider, provider)
    assert.equal(route.variant, variant)
    const body = { stream: true, model, tools: [{ type: 'function' }] }
    const request = nativeRequest(route, body)
    assert.notDeepEqual(request, body)
    assert.deepEqual(request.tools?.[0], body.tools[0])
    assert.equal(request.tool_choice, undefined)
    assert.deepEqual(nativeRequest(route, request), request)
  }
  const env = {
    HG_CUSTOMIZATION_MODEL: 'gpt-6.2-sol',
    HG_CUSTOMIZATION_BASE_URL: ' https://relay.example.org/v1/ ',
    HG_CUSTOMIZATION_SEARCH_PROVIDER: 'native',
    HG_CUSTOMIZATION_PI_WIRE_API: 'responses',
  }
  assert.equal(searchStatus(env).state, 'incomplete')
  const key = { HG_CUSTOMIZATION_API_KEY: 'private-token' }
  assert.deepEqual(searchStatus({ ...env, ...key }), {
    provider: 'native',
    state: 'unverified',
    label: 'OpenAI',
  })
  assert.equal(searchStatus({ ...env, ...key, HG_CUSTOMIZATION_RESEARCH: 'off' }).state, 'off')
})

test('an endpoint alone cannot confer first-party status or change protocol', () => {
  const model = 'gpt-6.2-sol'
  assert.equal(nativeRoute('https://api.openai.com.private.example/v1', model, responses).state, 'unverified')
  assert.equal(nativeRoute('https://api.openai.com/v1/responses', model, responses).state, 'ready')
  assert.equal(nativeRoute('https://api.deepseek.com/v1', model, responses).state, 'unadapted')
  assert.equal(nativeRoute('https://api.openai.com/v1', 'glm-5.3', responses).state, 'unadapted')
  assert.equal(nativeRoute('https://relay.example/v1', 'unknown', responses).state, 'unadapted')
  assert.equal(nativeRoute('https://relay.example/v1/chat/completions', model, responses).state, 'unadapted')
  assert.equal(nativeRoute('https://relay.example/v1', model, chat).state, 'unsupported')
  assert.equal(nativeRoute('https://relay.example/v1', 'mimo-v2.6-pro', responses).state, 'unsupported')
})

test('status uses only the selected triple, never reflecting private config or accepting malformed URLs', () => {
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
    'https://relay.example/v1?private',
    'http://relay.example/v1',
    'https://api.deepseek.com./v1',
    'https://relay.internal/v1',
    'https://192.0.2.1/v1',
    'https://[::ffff:127.0.0.1]/v1',
    'http://2130706433/v1',
    'https://relay.example/../v1',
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
