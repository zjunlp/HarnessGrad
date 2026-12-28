import assert from 'node:assert/strict'
import { realpathSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { test, type TestContext } from 'node:test'
import { pathToFileURL } from 'node:url'
import type { Model } from '../src/config.ts'
import { plannerLimits, resolvePlannerProfile } from '../src/planner-model.ts'
import { modelEndpoint, openRelay, type RelayAttempt } from '../src/planner-relay.ts'

const chat = 'openai-completions'
const responses = 'openai-responses'
const sample = { model: 'glm-5.3-flash', apiKey: 'fixture-secret-key', baseUrl: 'https://private.invalid/v1' }
const pi = process.env.HG_CUSTOMIZATION_PI_BIN
const installed = { skip: !pi && 'Set HG_CUSTOMIZATION_PI_BIN to the local Pi SDK executable' }
const localRequest = globalThis.fetch

async function setup(t: TestContext, model: Model = sample, observeRequest?: () => void) {
  const attempts: RelayAttempt[] = []
  const controller = new AbortController()
  const relay = await openRelay(model, modelEndpoint(model.baseUrl), controller.signal, {
    ...(observeRequest ? { kind: 'session' as const, isDone: () => false, observeRequest } : { kind: 'decision' as const }),
    onAttempt: attempt => attempts.push(attempt),
  })
  t.after(() => relay.close())
  const send = (params = {}) => localRequest(relay.model.baseUrl + '/chat/completions', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + relay.model.apiKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: model.model, stream: true, messages: [{ role: 'user', content: 'private fixture' }],
      tools: [{ type: 'function', function: { name: 'submit' } }], ...params,
    }),
  })
  return { attempts, send, controller, relay }
}

test('profile matching binds the exact Pi model to its API root and wire', installed, async () => {
  const sdk = pathToFileURL(resolve(dirname(realpathSync(pi!)), '../index.js')).href
  const official = { ...sample, model: 'gpt-6.2-sol', baseUrl: 'https://api.openai.com/v1/responses' }
  const gpt = await resolvePlannerProfile(official, responses, sdk)
  assert.deepEqual(gpt.source, { contextWindow: 'pi', maxTokens: 'pi', input: 'pi', protocol: 'pi' })
  assert.equal(gpt.contextWindow, 272000)
  assert.equal(gpt.maxTokens, 128000)
  assert.ok(gpt.input.includes('image'))
  assert.equal(gpt.thinkingLevelMap?.max, 'max')
  assert.equal(gpt.compat.supportsOpenAIGrammarTools, false)
  assert.doesNotMatch(JSON.stringify(gpt), /https:|fixture-secret-key|authorization/i)
  const glm = await resolvePlannerProfile({ ...sample, baseUrl: 'https://api.z.ai/api/coding/paas/v4/' }, chat, sdk)
  assert.equal(glm.maxTokens, 131072)
  assert.equal(glm.compat.thinkingFormat, 'zai')
  assert.equal(glm.compat.supportsOpenAIGrammarTools, false)
  const flash = await resolvePlannerProfile({ ...sample, baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-flash' }, chat, sdk)
  assert.equal(flash.maxTokens, 384000)
  for (const [baseUrl, wire] of [
    ['https://api.openai.com/v1', chat],
    ['https://api.openai.com:4430/v1', responses],
    ['https://api.openai.com/other/v1', responses],
    ['https://relay.invalid/v1', responses],
  ] as const) {
    const relay = await resolvePlannerProfile({ ...official, baseUrl }, wire, sdk)
    assert.equal(relay.source.contextWindow, 'fallback')
    assert.deepEqual(relay.input, ['text'])
    assert.equal(relay.cost.output, 0)
    assert.equal(relay.compat.requiresReasoningContentOnAssistantMessages, undefined)
  }
})

test('a local placeholder matching the disabled effort cannot hide credentials in session data', async t => {
  const requests: Record<string, unknown>[] = []
  t.mock.method(globalThis, 'fetch', async (_url: URL, init: RequestInit) => {
    requests.push(JSON.parse(String(init.body)))
    return new Response('data: [DONE]\n\n')
  })
  for (const wireApi of [chat, responses] as const) {
    const model = { ...sample, model: 'gpt-5.2', apiKey: 'none', thinkingLevel: 'off', wireApi } as const
    const relay = await openRelay(model, modelEndpoint(model.baseUrl, wireApi), t.signal,
      { kind: 'session', isDone: () => false })
    t.after(() => relay.close())
    const inline = wireApi === responses
    const path = inline ? '/responses' : '/chat/completions'
    const send = (item: object, description = 'inspect a result', summary = 'auto') => {
      const fn = { name: 'inspect', description }
      const tool = inline ? { type: 'function', ...fn } : { type: 'function', function: fn }
      return localRequest(relay.model.baseUrl + path, {
        method: 'POST', headers: { authorization: 'Bearer ' + relay.model.apiKey },
        body: JSON.stringify({
          model: model.model, stream: true, tools: [tool], [inline ? 'input' : 'messages']: [item],
          ...(inline && { reasoning: { summary } }),
        }),
      })
    }
    const user = { role: 'user', content: 'read the result' }
    const response = await send(user)
    assert.equal(response.status, 200, relay.failureDetail())
    await response.text()
    assert.partialDeepStrictEqual(requests.at(-1), inline ? { reasoning: { effort: 'none' } } : { reasoning_effort: 'none' })
    const call = { name: 'inspect', arguments: '{"value":"none"}' }
    const result = (content: string) => inline ? { type: 'function_call_output', output: content } : { role: 'tool', content }
    const prose = await send(result('Use Bearer tokens for API auth.'))
    assert.equal(prose.status, 200, relay.failureDetail())
    await prose.text()
    for (const item of [
      { ...user, content: 'none' },
      inline ? { type: 'function_call', ...call } : { role: 'assistant', tool_calls: [{ type: 'function', function: call }] },
      result('none'),
      result('{"warning":"Authorization: Bearer\\u0020synthetic-value"}'),
      inline ? { type: 'reasoning', summary: [{ text: 'none' }] } : { role: 'assistant', reasoning_content: 'none' },
    ]) {
      assert.equal((await send(item)).status, 400)
      assert.match(relay.failureDetail(), /凭据/)
    }
    assert.equal((await send(user, 'none')).status, 400)
    assert.match(relay.failureDetail(), /凭据/)
    if (inline) {
      assert.equal((await send(user, 'inspect', 'none')).status, 400)
      assert.match(relay.failureDetail(), /凭据/)
    }
  }
  assert.equal(requests.length, 4)
})

test('a retry checks the same session data against newly configured credentials', async t => {
  const env = process.env
  t.after(() => { process.env = env })
  const { send, relay } = await setup(t, { ...sample, model: 'gpt-5.2', apiKey: 'none', thinkingLevel: 'off' }, () => {})
  const upstream = t.mock.method(globalThis, 'fetch', async () => {
    process.env = { ...env, HG_CUSTOMIZATION_SEARCH_API_KEY: 'synthetic-rotation' }
    throw new TypeError('connection failed', { cause: { code: 'EAI_AGAIN' } })
  })
  const response = await send({ messages: [{ role: 'tool', content: 'synthetic-rotation' }] })
  assert.equal(response.status, 502)
  assert.match(relay.failureDetail(), /凭据/)
  assert.equal(upstream.mock.callCount(), 1)
})

test('credential checks cover restored and rejected wire calls, including encoded arguments', async t => {
  const upstream = t.mock.method(globalThis, 'fetch', async () => new Response('unexpected'))
  const env = process.env
  t.after(() => { process.env = env })
  for (const wireApi of [chat, responses] as const) {
    const model = { ...sample, wireApi }
    const relay = await openRelay(model, modelEndpoint(model.baseUrl, wireApi), t.signal,
      { kind: 'session', isDone: () => false })
    t.after(() => relay.close())
    process.env = { ...env, HG_CUSTOMIZATION_SEARCH_API_KEY: 'rotated-search-fixture' }
    for (const args of [
      '{"value":"rotated-search-fixture"}',
      '{"text":"fixture-secret-\\u006bey"}',
      '{"value":"Authorization: Bearer\\u0020synthetic-value"}',
    ]) {
      const call = { name: 'inspect', arguments: args }
      const params = wireApi === responses
        ? { input: [{ type: 'function_call', ...call }], tools: [{ type: 'function', name: 'inspect' }] }
        : { messages: [{ role: 'assistant', tool_calls: [{ type: 'function', function: call }] }],
            tools: [{ type: 'function', function: { name: 'inspect' } }] }
      const path = wireApi === responses ? '/responses' : '/chat/completions'
      const res = await localRequest(relay.model.baseUrl + path, {
        method: 'POST', headers: { authorization: 'Bearer ' + relay.model.apiKey },
        body: JSON.stringify({ model: model.model, stream: true, ...params }),
      })
      assert.equal(res.status, 400)
      assert.match(relay.failureDetail(), /凭据/)
      assert.doesNotMatch(relay.failureDetail(), /fixture|synthetic/)
    }
  }
  assert.equal(upstream.mock.callCount(), 0)
})

test('limits are explicit, independent and must agree with the context window', async () => {
  const limits = plannerLimits({ HG_CUSTOMIZATION_PI_CONTEXT_WINDOW: '65536', HG_CUSTOMIZATION_PI_MAX_TOKENS: '4096' })
  const profile = await resolvePlannerProfile({ ...sample, ...limits }, chat)
  assert.deepEqual(profile.source, { input: 'fallback', protocol: 'fallback', contextWindow: 'override', maxTokens: 'override' })
  assert.equal(profile.contextWindow, 65536)
  assert.equal(profile.maxTokens, 4096)
  assert.deepEqual(plannerLimits({}), {})
  for (const n of ['0', '-1', 'NaN', '1.5', '1e6', '9007199254740992', 'fixture-secret-key']) {
    assert.throws(() => plannerLimits({ HG_CUSTOMIZATION_PI_CONTEXT_WINDOW: n }), /正整数/)
  }
  await assert.rejects(resolvePlannerProfile({ ...sample, contextWindow: 100, maxTokens: 101 }, chat), /不可超过/)
})

test('a private session cannot add provider tools, search parameters, continuation or server history', async t => {
  const upstream = t.mock.method(globalThis, 'fetch', async () => new Response('unexpected'))
  for (const params of [
    { enable_search: true }, { web_search_options: { enable: true } }, { search_options: {} },
    { include_tool_usage: true }, { tool_choice: { type: 'web_search' } },
    { include: ['web_search_call.action.sources'] }, { tools: [{ type: 'deepseek_web_search' }] },
    { tools: [{ type: 'custom', custom: { name: 'codemode' } }] },
    { tools: [{ type: 'function', function: { name: 'codemode', format: { type: 'grammar' } } }] },
    { tools: [{ type: 'function', function: { name: 'codemode', parameters: { type: 'object' } } }] },
    { tools: [{ type: 'function', name: 'submit' }] },
    { chat_template_args: { enable_thinking: true } }, { thinking_budget: 32 },
    { previous_response_id: 'previous' }, { conversation: 'untrusted' },
    { messages: [{ role: 'assistant', server_tool_calls: [] }] },
  ]) {
    const { send } = await setup(t)
    assert.equal((await send(params)).status, 400)
  }
  assert.equal(upstream.mock.callCount(), 0)
})

test('unsupported settings and tool formats fail locally with separate safe diagnostics', async t => {
  const upstream = t.mock.method(globalThis, 'fetch', async () => new Response('unexpected'))
  const { send, relay } = await setup(t, sample, () => {})
  assert.equal((await send({ tools: [{ type: 'custom', custom: { name: 'private-name' } }] })).status, 400)
  assert.match(relay.failureDetail(), /工具声明.*function/)
  assert.doesNotMatch(relay.failureDetail(), /private-name/)
  assert.equal((await send({ unknown_private_option: true })).status, 400)
  assert.match(relay.failureDetail(), /不支持的模型参数/)
  assert.doesNotMatch(relay.failureDetail(), /unknown_private_option/)
  assert.equal(upstream.mock.callCount(), 0)
})

test('retry once before connecting, preserve the exact body, and publish only transport facts', async t => {
  const { attempts, send } = await setup(t)
  const payloads: string[] = []
  t.mock.method(globalThis, 'fetch', async (_url: URL, init: RequestInit) => {
    payloads.push(String(init.body))
    if (payloads.length === 1) throw new TypeError('private failure', { cause: { code: 'EAI_AGAIN' } })
    return new Response('data: [DONE]\n\n')
  })
  const result = await send({ max_tokens: 384000 })
  assert.equal(await result.text(), 'data: [DONE]\n\n')
  assert.equal(payloads.length, 2)
  assert.equal(payloads[0], payloads[1])
  assert.equal(JSON.parse(payloads[0]).max_tokens, undefined)
  assert.partialDeepStrictEqual(attempts[0], { attempt: 1, failure: 'connect', willRetry: true, receivedStream: false })
  assert.partialDeepStrictEqual(attempts[1], { attempt: 2, status: 200, willRetry: false, receivedStream: true })
  assert.equal(attempts[1].requestBytes, Buffer.byteLength(payloads[1]))
  assert.doesNotMatch(JSON.stringify(attempts), /private|fixture|invalid/)
})

test('a session checks permission again after a connection failure before repeating the request', async t => {
  let allowed = true
  let sent = 0
  const { send, attempts } = await setup(t, sample, () => {
    if (!allowed) throw new Error('withdrawn')
  })
  t.mock.method(globalThis, 'fetch', async () => {
    sent++
    allowed = false
    throw new TypeError('connection failed', { cause: { code: 'EAI_AGAIN' } })
  })
  const response = await send()
  assert.equal(response.status, 502)
  assert.equal(await response.text(), '')
  assert.equal(sent, 1)
  assert.equal(attempts.length, 1)
  assert.equal(attempts[0].willRetry, true)
})

test('provider errors retain status and numeric retry hints without repeating the request', async t => {
  const { send, attempts, relay } = await setup(t)
  t.mock.method(globalThis, 'fetch', async () => new Response('private failure', {
    status: 429, headers: { 'Retry-After': '30', 'X-Test': 'private value' },
  }))
  const result = await send()
  assert.equal(result.status, 429)
  assert.equal(result.headers.get('X-Test'), null)
  assert.equal(await result.text(), '')
  assert.equal(attempts.length, 1)
  assert.partialDeepStrictEqual(attempts[0], { failure: 'http', retryAfterMs: 30000, willRetry: false })
  assert.match(relay.failureDetail(), /HTTP 429.*30 秒/)
  assert.doesNotMatch(JSON.stringify(attempts) + relay.failureDetail(), /private|fixture/)
})

test('a reset or failed body may have incurred charges, so the relay never replays either', async t => {
  const first = await setup(t)
  const second = await setup(t)
  let calls = 0
  t.mock.method(globalThis, 'fetch', async () => {
    if (++calls === 1) throw new TypeError('private failure', { cause: { code: 'ECONNRESET' } })
    return new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: first\n\n'))
        setTimeout(() => controller.error(new Error('private failure')), 10)
      },
    }))
  })
  assert.equal((await first.send()).status, 502)
  assert.partialDeepStrictEqual(first.attempts[0], { failure: 'network', willRetry: false })
  await assert.rejects(second.send().then(response => response.text()))
  assert.partialDeepStrictEqual(second.attempts[0], { failure: 'stream', receivedStream: true, willRetry: false })
  assert.equal(calls, 2)
})

test('installed Pi preflight captures real budgets and thinking locally; search does not affect ordinary payloads', installed, async t => {
  const { buildPlannerProbe } = await import('../src/planner.ts')
  const outbound = t.mock.method(globalThis, 'fetch', async () => new Response('unexpected'))
  const env = process.env
  t.after(() => { process.env = env })
  const prompt = 'Use the local test function.'
  for (const id of ['glm-5.3-flash', 'qwen4-max']) {
    const model = { ...sample, model: id, wireApi: chat, thinkingLevel: 'high' } as const
    process.env = { ...env, HG_CUSTOMIZATION_SEARCH_PROVIDER: 'disabled' }
    const plain = await buildPlannerProbe(model, prompt, t.signal)
    process.env.HG_CUSTOMIZATION_SEARCH_PROVIDER = 'native'
    const selected = await buildPlannerProbe(model, prompt, t.signal)
    assert.deepEqual(plain, selected)
    assert.equal(selected.max_tokens, undefined)
    assert.equal(selected.max_completion_tokens, undefined)
    assert.equal(selected.reasoning_effort, 'high')
    assert.partialDeepStrictEqual(selected.tools, [{ type: 'function', function: { name: 'local_test_function' } }])
    assert.equal(selected.tools?.length, 1)
    assert.doesNotMatch(JSON.stringify(selected), /private\.invalid|fixture-secret-key|hg-probe-|web_search/)
  }
  const limited = await buildPlannerProbe({ ...sample, wireApi: chat, maxTokens: 1024 }, prompt, t.signal)
  assert.equal(limited.max_tokens, 1024)
  const gpt = await buildPlannerProbe({
    ...sample, baseUrl: 'https://api.openai.com/v1', model: 'gpt-6.2-sol', wireApi: responses, thinkingLevel: 'max',
  }, prompt, t.signal)
  assert.equal(gpt.max_output_tokens, 128000)
  assert.partialDeepStrictEqual(gpt.reasoning, { effort: 'max' })
  assert.partialDeepStrictEqual(gpt.tools, [{ type: 'function', name: 'local_test_function' }])
  assert.equal(gpt.tools?.length, 1)
  assert.equal(gpt.store, false)
  assert.equal(outbound.mock.callCount(), 0)
})

test('catalog Chat options retain an explicit thinking budget and respect provider defaults', installed, async t => {
  const { buildPlannerProbe } = await import('../src/planner.ts')
  const outbound = t.mock.method(globalThis, 'fetch', async () => new Response('unexpected'))
  const budget = await buildPlannerProbe({
    ...sample, wireApi: chat, model: 'qwen3.6-flash', thinkingLevel: 'xhigh',
    baseUrl: 'https://token-plan.maas.qwencloudapi.com/compatible-mode/v1',
  }, 'test', t.signal)
  assert.equal(budget.enable_thinking, true)
  assert.equal(budget.thinking_budget, 16384)
  const disabled = await buildPlannerProbe({
    ...sample, wireApi: chat, model: 'glm-5.2', thinkingLevel: 'off',
    baseUrl: 'https://token-plan.maas.qwencloudapi.com/compatible-mode/v1',
  }, 'test', t.signal)
  assert.equal(disabled.enable_thinking, false)
  await assert.rejects(buildPlannerProbe({
    ...sample, wireApi: chat, model: 'kimi-k3', thinkingLevel: 'low',
    baseUrl: 'https://opencode.ai/inference/go/openai/v1',
  }, 'test', t.signal), /思考强度/)
  const template = await buildPlannerProbe({
    ...sample, wireApi: chat, model: 'zai-org/GLM-5.2', baseUrl: 'https://inference.baseten.co/v1',
  }, 'test', t.signal)
  assert.equal(template.chat_template_args, undefined)
  assert.equal(template.reasoning_effort, undefined)
  assert.equal(outbound.mock.callCount(), 0)
})

test('an explicit limit caps the SDK value and the host refuses provider storage', async t => {
  const { send } = await setup(t, { ...sample, maxTokens: 512 })
  let request
  t.mock.method(globalThis, 'fetch', async (_url: URL, init: RequestInit) => {
    request = JSON.parse(String(init.body))
    return new Response('data: [DONE]\n\n')
  })
  const response = await send({ max_tokens: 2048, store: true })
  await response.text()
  assert.partialDeepStrictEqual(request, { max_tokens: 512, store: false })
})

test('an aborted retry delay never starts another request', async t => {
  const { send, controller, attempts } = await setup(t)
  const failed = Promise.withResolvers<void>()
  const upstream = t.mock.method(globalThis, 'fetch', async () => {
    setImmediate(failed.resolve)
    throw new TypeError('private', { cause: { code: 'ECONNREFUSED' } })
  })
  const request = send()
  await failed.promise
  controller.abort()
  assert.equal((await request).status, 502)
  assert.equal(upstream.mock.callCount(), 1)
  assert.partialDeepStrictEqual(attempts[0], { failure: 'connect', willRetry: true })
})

test('a persistent pre-connect failure makes at most two attempts', async t => {
  const { send, attempts } = await setup(t)
  t.mock.method(globalThis, 'fetch', async () => {
    throw new TypeError('private', { cause: { code: 'UND_ERR_CONNECT_TIMEOUT' } })
  })
  assert.equal((await send()).status, 502)
  assert.deepEqual(attempts.map(event => event.willRetry), [true, false])
})
