import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import https from 'node:https'
import { EventEmitter, once } from 'node:events'
import { Readable } from 'node:stream'
import { json } from 'node:stream/consumers'
import { test, type TestContext } from 'node:test'
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Tryouts } from '../src/tryout.ts'
import { Workbenches } from '../src/workbench.ts'
import { Settings } from '../src/settings.ts'
import { configuration } from '../src/config.ts'
import { NativeProbeState } from '../src/native-probe-state.ts'
import { api } from '../src/api.ts'
import { Records } from '../src/records.ts'
import { Workflow, type Engines } from '../src/workflow.ts'
import { nativeFixture } from './native-fixture.ts'
import { reply } from './responses-fixture.ts'

const start = {
  HG_CUSTOMIZATION_MODEL: 'first',
  HG_CUSTOMIZATION_BASE_URL: 'https://example.org/v1/',
  HG_CUSTOMIZATION_API_KEY: 'from-launch-planner',
  HG_CUSTOMIZATION_ACTOR_MODEL: 'answer',
  HG_CUSTOMIZATION_ACTOR_BASE_URL: 'https://actor.example.org',
  HG_CUSTOMIZATION_ACTOR_API_KEY: 'from-launch-actor',
  HG_CUSTOMIZATION_SEARCH_PROVIDER: 'tavily',
  HG_CUSTOMIZATION_SEARCH_API_KEY: 'from-launch-search',
  HG_CUSTOMIZATION_WEB_PROXY: 'http://127.0.0.1:1080',
  HG_CUSTOMIZATION_RESEARCH: 'off',
}
const planner = { model: 'new', baseUrl: 'https://example.org/v1', wireApi: 'openai-responses' }
const url = '/api/customization/settings'

function service(t: TestContext, env: NodeJS.ProcessEnv = start) {
  const home = mkdtempSync(join(tmpdir(), 'hg-settings-'))
  const settings = new Settings(home, env)
  const previous = process.env
  process.env = { ...previous, HG_CUSTOMIZATION_DIR: home }
  settings.install()
  const records = new Records(join(home, 'customization.sqlite'))
  const flow = new Workflow(configuration(), records, {} as Engines)
  const app = api(flow, settings)
  t.after(async () => {
    await flow.close()
    await app.close()
    records.close()
    process.env = previous
    rmSync(home, { recursive: true, force: true })
  })
  function post(patch: Record<string, unknown>, target?: string) {
    return app.inject({
      method: 'POST',
      url: url + (target ? '/test' : ''),
      payload: { revision: settings.revision, ...patch, target },
    })
  }
  return { app, settings, home, post, flow }
}

test('an invalid launch protocol requires a real selection in Console', (t) => {
  const { home } = service(t)
  const invalid = new Settings(home, { ...start, HG_CUSTOMIZATION_PI_WIRE_API: 'invalid' })
  assert.equal(invalid.view().planner.wireApi, '')
  assert.throws(() => invalid.preview({ planner: { ...planner, wireApi: '' } }), /请求协议/)
})

const levels = {
  ...start,
  HG_CUSTOMIZATION_MODEL: 'gpt-6.2-sol',
  HG_CUSTOMIZATION_PI_WIRE_API: 'openai-responses',
  HG_CUSTOMIZATION_THINKING_LEVEL: ' medium ',
  HG_CUSTOMIZATION_ACTOR_MODEL: 'gpt-6.2-sol',
  HG_CUSTOMIZATION_ACTOR_THINKING_LEVEL: 'high',
}
const plannerWithLevels = { ...planner, model: levels.HG_CUSTOMIZATION_MODEL }
const actorWithLevels = {
  model: levels.HG_CUSTOMIZATION_ACTOR_MODEL,
  baseUrl: start.HG_CUSTOMIZATION_ACTOR_BASE_URL,
}

test('thinking levels survive save and restart, can use vendor defaults or reset to each launch value', async (t) => {
  const { app, settings, home, post, flow } = service(t, levels)
  const route = flow.runtime.modelRoute
  assert.equal(settings.view().planner.thinkingLevel, 'medium')
  assert.equal(settings.view().actor.thinkingLevel, 'high')
  const saved = await post({
    planner: { ...plannerWithLevels, thinkingLevel: 'xhigh' },
    actor: { ...actorWithLevels, thinkingLevel: 'default' },
  })
  assert.equal(saved.statusCode, 200, saved.body)
  assert.equal(saved.json().planner.thinkingLevel, 'xhigh')
  assert.equal(saved.json().actor.thinkingLevel, 'default')
  assert.equal(flow.runtime.planner.thinkingLevel, 'xhigh')
  assert.equal(flow.runtime.actor.thinkingLevel, 'default')
  assert.equal(flow.runtime.modelRoute, route)
  const status = (await app.inject({ url: '/api/customization/status' })).json()
  assert.equal(status.plannerThinkingLevel, 'xhigh')
  assert.equal(status.actorThinkingLevel, 'default')
  assert.equal(process.env.HG_CUSTOMIZATION_THINKING_LEVEL, 'xhigh')
  assert.equal(process.env.HG_CUSTOMIZATION_ACTOR_THINKING_LEVEL, 'default')
  assert.deepEqual(new Settings(home, levels).current, settings.current)
  assert.doesNotMatch(readFileSync(settings.path, 'utf8'), /from-launch|apiKey/)
  assert.equal((await post({ planner: null })).statusCode, 200)
  assert.equal(flow.runtime.planner.thinkingLevel, 'medium')
  assert.equal(flow.runtime.actor.thinkingLevel, 'default')
  assert.equal((await post({ actor: null })).statusCode, 200)
  assert.equal(flow.runtime.actor.thinkingLevel, 'high')
})

test('actor protocols persist by harness and invalid launch or draft values never reach a provider', async (t) => {
  const env = { ...levels, HG_CUSTOMIZATION_ACTOR_DEEPSEEK_HARNESS_WIRE_API: 'sk-private-invalid' }
  const { settings, post, home, flow } = service(t, env)
  const request = t.mock.method(https, 'request', () => assert.fail('invalid setting reached the network'))
  assert.deepEqual(settings.view().actor.invalidWireApis, ['deepseek-harness'])
  assert.equal(flow.runtime.status.available, false)
  assert.match(flow.runtime.status.problem!, /DeepSeek Harness.*答题协议/)
  assert.doesNotMatch(JSON.stringify(settings.view()) + flow.runtime.status.problem, /sk-private-invalid/)
  assert.equal((await post({}, 'deepseek-harness')).statusCode, 400)
  for (const wireApis of [null, [], { codex: 'openai-completions' }, { pi: 'openai-responses' },
    { opencode: 'openai-responses' }, { 'deepseek-harness': null }, { unknown: 'openai-responses' }]) {
    assert.equal((await post({ actor: { ...actorWithLevels, wireApis } })).statusCode, 400)
  }
  assert.equal(request.mock.callCount(), 0)
  const wireApis = { 'deepseek-harness': 'openai-responses' }
  const saved = await post({ actor: { ...actorWithLevels, wireApis } })
  assert.equal(saved.statusCode, 200, saved.body)
  assert.deepEqual(saved.json().actor.wireApis, wireApis)
  assert.equal(saved.json().actor.invalidWireApis, undefined)
  assert.equal((await post({ actor: actorWithLevels })).statusCode, 200)
  assert.deepEqual(new Settings(home, env).view().actor.wireApis, wireApis)
  assert.doesNotMatch(readFileSync(settings.path, 'utf8'), /sk-private-invalid|from-launch/)
  assert.equal((await post({ actor: null })).statusCode, 200)
  assert.deepEqual(settings.view().actor.invalidWireApis, ['deepseek-harness'])
})

test('unspecified thinking levels leave both models on the vendor default', t => {
  const { flow } = service(t)
  assert.equal(flow.runtime.status.plannerThinkingLevel, 'default')
  assert.equal(flow.runtime.status.actorThinkingLevel, 'default')
})

test('grading follows the planner until independently configured, with its own key and route', async t => {
  const { flow, home, post, settings } = service(t, levels)
  const sharedRoute = flow.runtime.modelRoute
  assert.equal(settings.view().grader.shared, true)
  assert.equal(settings.view().grader.model, levels.HG_CUSTOMIZATION_MODEL)
  const grader = { ...plannerWithLevels, thinkingLevel: 'low' }
  // Even an identical URL does not supply the planner's key to an independent grader.
  assert.equal((await post({ grader })).statusCode, 400)
  const apiKey = 'only-for-independent-grading'
  const saved = await post({ grader: { ...grader, apiKey } })
  assert.equal(saved.statusCode, 200, saved.body)
  assert.equal(saved.json().grader.shared, false)
  assert.doesNotMatch(saved.body, /only-for-independent|from-launch|apiKey/)
  const independent = flow.runtime.modelRoute
  assert.notEqual(independent, sharedRoute)
  assert.equal(flow.runtime.status.graderThinkingLevel, 'low')
  assert.equal(new Settings(home, levels).current.HG_CUSTOMIZATION_GRADER_API_KEY, apiKey)
  assert.equal((await post({ planner: { ...planner, model: apiKey } })).statusCode, 400)
  assert.equal((await post({ grader: { ...grader, baseUrl: 'https://other.example.org' } })).statusCode, 400)
  assert.equal((await post({ grader: { ...grader, apiKey: 'rotated-grader-key' } })).statusCode, 200)
  assert.equal(flow.runtime.modelRoute, independent)
  assert.equal(flow.runtime.planner.apiKey, levels.HG_CUSTOMIZATION_API_KEY)
  assert.equal((await post({ grader: { shared: true, apiKey } })).statusCode, 400)
  assert.equal((await post({ grader: { shared: true } })).statusCode, 200)
  assert.equal(flow.runtime.modelRoute, sharedRoute)
  assert.equal(process.env.HG_CUSTOMIZATION_GRADER_API_KEY, undefined)
  assert.doesNotMatch(readFileSync(settings.path, 'utf8'), /apiKey|rotated-grader-key/)
})

test('sharing explicitly overrides a dedicated launch grader until reset, including after restart', async t => {
  const env = { ...levels, HG_CUSTOMIZATION_GRADER_MODEL: 'judge', HG_CUSTOMIZATION_GRADER_API_KEY: 'launch-grader',
    HG_CUSTOMIZATION_GRADER_BASE_URL: 'https://judge.example.org', HG_CUSTOMIZATION_GRADER_WIRE_API: 'responses' }
  const { flow, home, post } = service(t, env)
  assert.equal(flow.runtime.status.grader, 'judge')
  assert.equal((await post({ grader: { shared: true } })).statusCode, 200)
  const changed = await post({ planner })
  assert.equal(changed.json().grader.model, planner.model)
  assert.equal(new Settings(home, env).view().grader.shared, true)
  const reset = await post({ grader: null })
  assert.equal(reset.json().grader.shared, false)
  assert.equal(reset.json().grader.wireApi, 'openai-responses')
  assert.doesNotMatch(reset.body, /launch-grader/)
  assert.equal(flow.runtime.grader?.apiKey, env.HG_CUSTOMIZATION_GRADER_API_KEY)
})

function assertInvalidLevel(result: { statusCode: number; body: string }) {
  assert.equal(result.statusCode, 400)
  assert.match(result.body, /思考强度/)
  assert.doesNotMatch(result.body, /sk-private|from-launch/)
}

test('invalid launch levels can be repaired without exposing their values or sending a probe', async (t) => {
  const { app, settings, flow, post } = service(t, {
    ...levels,
    HG_CUSTOMIZATION_THINKING_LEVEL: 'sk-private-planner',
    HG_CUSTOMIZATION_ACTOR_THINKING_LEVEL: 'sk-private-actor',
  })
  const request = t.mock.method(https, 'request', () => assert.fail('invalid setting reached the network'))
  const status = await app.inject({ url: '/api/customization/status' })
  const current = await app.inject({ url })
  assert.equal(status.json().available, false)
  assert.match(status.json().problem, /定制模型支持的思考强度.*答题模型支持的思考强度/)
  assert.equal(current.json().planner.invalidThinkingLevel, true)
  assert.equal(current.json().actor.invalidThinkingLevel, true)
  assert.doesNotMatch(status.body + current.body, /sk-private|from-launch/)
  for (const target of ['planner', 'codex', 'pi', 'opencode']) {
    assertInvalidLevel(await post({}, target))
  }
  assert.equal(request.mock.callCount(), 0)
  const saved = await post({ planner: plannerWithLevels, actor: actorWithLevels })
  assert.equal(saved.statusCode, 200, saved.body)
  assert.equal(settings.view().planner.thinkingLevel, 'default')
  assert.equal(settings.view().actor.thinkingLevel, 'default')
  assert.doesNotMatch(saved.body, /invalidThinkingLevel|sk-private/)
  assert.doesNotMatch(flow.runtime.status.problem ?? '', /思考强度/)
})

test('unsupported model thinking levels and malformed patches never install a partial change', async (t) => {
  const { settings, post } = service(t, levels)
  const revision = settings.revision
  for (const thinkingLevel of ['sk-private', '', 1, ['low'], null, 'on']) {
    for (const row of [
      { planner: { ...plannerWithLevels, thinkingLevel } },
      { actor: { ...actorWithLevels, thinkingLevel } },
    ]) {
      assertInvalidLevel(await post(row))
    }
  }
  assert.equal(settings.revision, revision)
  assert.equal(existsSync(settings.path), false)
})

test('the actor may save a Chat-only level but Responses probes reject it before connecting', async (t) => {
  const { post, flow, settings } = service(t, levels)
  const request = t.mock.method(https, 'request', () => assert.fail('incompatible probe reached the network'))
  const selection = { model: 'glm-5.4', thinkingLevel: 'low' }
  const incompatible = await post({ planner: { ...plannerWithLevels, ...selection } })
  assert.equal(incompatible.statusCode, 400)
  assert.match(incompatible.body, /思考强度/)
  const saved = await post({
    planner: { ...plannerWithLevels, ...selection, wireApi: 'openai-completions' },
    actor: { ...actorWithLevels, ...selection },
  })
  assert.equal(saved.statusCode, 200, saved.body)
  assert.equal(settings.view().actor.thinkingLevel, 'low')
  assert.doesNotMatch(flow.runtime.status.problem ?? '', /思考强度/)
  const incompatibleProbe = await post({}, 'codex')
  assert.equal(incompatibleProbe.statusCode, 400)
  assert.match(incompatibleProbe.body, /思考强度/)
  assert.equal(request.mock.callCount(), 0)
})

test('Console changes take effect, survive restart and reset independently without copying launch keys', async (t) => {
  const { app, settings, home, post, flow } = service(t)
  const response = await app.inject({ url })
  assert.equal(response.statusCode, 200)
  assert.equal(response.headers['cache-control'], 'no-store')
  assert.doesNotMatch(response.body, /from-launch|apiKey/)
  const initial = response.json()
  assert.equal(initial.actor.hasKey, true)
  assert.equal(initial.network.enabled, false)
  assert.equal(initial.search.provider, 'tavily')
  assert.equal(initial.network.proxy, 'http://127.0.0.1:1080')
  assert.equal(initial.services.find((s: { id: string }) => s.id === 'zhipu').engines.length, 4)
  assert.equal(existsSync(settings.path), false)
  const result = await post({ planner, network: { enabled: true, proxy: '' } })
  assert.equal(result.statusCode, 200, result.body)
  assert.notEqual(initial.revision, result.json().revision)
  assert.equal(flow.runtime.planner.apiKey, start.HG_CUSTOMIZATION_API_KEY)
  assert.equal(flow.runtime.planner.wireApi, 'openai-responses')
  assert.equal(process.env.HG_CUSTOMIZATION_WEB_PROXY, '')
  const status = (await app.inject({ url: '/api/customization/status' })).json()
  assert.equal(status.search.state, 'ready')
  assert.equal(status.planner, 'new')
  assert.equal(statSync(settings.path).mode & 0o777, 0o600)
  assert.doesNotMatch(readFileSync(settings.path, 'utf8'), /from-launch|apiKey/)
  assert.equal((await post({ revision: initial.revision, network: null })).statusCode, 412)
  const actor = { model: 'other', baseUrl: 'https://new.example.org', apiKey: 'sk-private-explicit' }
  const saved = await post({
    actor,
    search: { provider: 'zhipu', engine: 'search_pro', apiKey: 'sk-private-search' },
  })
  assert.equal(saved.statusCode, 200)
  assert.doesNotMatch(saved.body, /sk-private|from-launch|apiKey/)
  const restarted = new Settings(home, start)
  assert.deepEqual(restarted.current, settings.current)
  assert.equal(restarted.current.HG_CUSTOMIZATION_ACTOR_API_KEY, actor.apiKey)
  assert.equal(
    new Settings(home, { ...start, HG_CUSTOMIZATION_BASE_URL: 'https://other.example.org' }).view().planner
      .hasKey,
    false,
  )
  assert.equal((await post({ actor: null, network: null, search: null })).statusCode, 200)
  assert.equal(settings.view().planner.overridden, true)
  assert.equal(settings.view().network.enabled, false)
  assert.equal(flow.runtime.actor.apiKey, start.HG_CUSTOMIZATION_ACTOR_API_KEY)
  assert.doesNotMatch(readFileSync(settings.path, 'utf8'), /sk-private|from-launch|apiKey/)
})

test('invalid edits, changed credential destinations, incomplete bodies and a busy workflow preserve the whole configuration', async (t) => {
  const { settings, post, flow } = service(t)
  const revision = settings.revision
  for (const payload of [
    { planner: { ...planner, baseUrl: 'https://different.example.org' } },
    { planner: { ...planner, baseUrl: 'https://10.0.0.1/v1', apiKey: 'example-key' } },
    { actor: { model: 'other', baseUrl: 'https://node.internal', apiKey: 'example-key' } },
    { planner: { ...planner, model: 'sk-not-a-model' } },
    { planner: { ...planner, baseUrl: 'https://user:key@example.org' } },
    { planner: { ...planner, baseUrl: 'https://example.org/chat/completions', apiKey: 'abc' } },
    { actor: { model: 'other', baseUrl: 'https://new.example.org' } },
    { search: { provider: 'zhipu' } },
    { search: { provider: 'searxng', url: 'https://example.org/?apiKey=hidden' } },
    { search: { provider: 'tavily', apiKey: 'bad key' } },
    { search: { provider: 'unknown' } },
    { network: { proxy: 'http://user:secret@localhost', enabled: true } },
    { network: { proxy: '', enabled: 1 } },
    { bogus: 'secret' },
  ]) {
    const res = await post({ planner, ...payload })
    assert.equal(res.statusCode, 400, res.body)
    assert.doesNotMatch(res.body, /sk-not|secret|hidden|bad key|from-launch/)
  }
  assert.equal((await post({}, 'search')).statusCode, 400)
  assert.equal((await post({}, 'unknown')).statusCode, 400)
  t.mock.getter(flow, 'busy', () => true)
  assert.equal((await post({ planner })).statusCode, 409)
  assert.equal(settings.revision, revision)
  assert.equal(existsSync(settings.path), false)
  assert.equal(process.env.HG_CUSTOMIZATION_MODEL, 'first')
})

test('a harness probe runs the selected CLI on synthetic data and never treats a claim as a file read',
  nativeFixture('codex'), async t => {
    const calls: unknown[] = []
    let mode: 'read' | 'claim' | 'reject' = 'read'
    const server = createServer(async (req, res) => {
      const body = await json(req) as {
        model: string; reasoning?: { effort?: string }; input: { type: string; output?: string }[]
      }
      calls.push([req.url, req.headers.authorization, body.model, body.reasoning?.effort])
      if (mode === 'reject') return res.writeHead(401).end('private-provider-response')
      const output = body.input.find(item => item.type === 'function_call_output')?.output
      reply(res, body.model, calls.length, mode === 'claim' ? '已读测试文件 private-claim' :
        calls.length > 1 ? '文件内容 ' + output?.trim().split('\n').at(-1) :
          { name: 'exec_command', args: { cmd: 'cat probe.txt' } })
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    t.after(() => { server.close(); server.closeAllConnections() })
    const address = server.address()
    assert.ok(address && typeof address === 'object')
    const { settings, flow, post } = service(t, { ...start, HG_CUSTOMIZATION_ACTOR_BASE_URL: 'http://127.0.0.1:1' })
    const version = flow.runtime.status.harnesses.find(h => h.id === 'codex')?.versions[0]
    assert.ok(version)
    const actor = {
      model: 'gpt-6.2-sol', thinkingLevel: 'high',
      baseUrl: 'http://127.0.0.1:' + address.port + '/v1', apiKey: 'temporary-secret',
    }
    const draft = { actor, harness: 'codex', harnessVersion: version }
    for (const fields of [{ harness: 'unknown' }, { harnessVersion: '' }, { harnessVersion: 'missing' },
      { prompt: 'private task' }, { actor: { ...actor, thinkingLevel: 'unknown' } }]) {
      assert.equal((await post({ ...draft, ...fields }, 'harness')).statusCode, 400)
    }
    assert.equal((await post(draft)).statusCode, 400)
    assert.deepEqual(calls, [])
    const success = await post(draft, 'harness')
    assert.equal(success.statusCode, 200, success.body)
    assert.match(success.json().message, /完成试答/)
    const expected = ['/v1/responses', 'Bearer temporary-secret', actor.model, 'high']
    assert.deepEqual(calls, [expected, expected])
    mode = 'claim'
    const claim = await post(draft, 'harness')
    assert.equal(claim.statusCode, 400, claim.body)
    assert.match(claim.json().message, /已返回答复.*未能确认/)
    mode = 'reject'
    const denied = await post(draft, 'harness')
    assert.equal(denied.statusCode, 400, denied.body)
    assert.match(denied.json().message, /认证失败/)
    assert.doesNotMatch(success.body + claim.body + denied.body, /secret|private-|from-launch/)
    assert.equal(existsSync(settings.path), false)
    assert.equal(flow.runtime.actor.model, start.HG_CUSTOMIZATION_ACTOR_MODEL)
  })

test('testing an unsaved model sends only the requested probe and changes neither disk nor live settings', async (t) => {
  const { settings, post, flow } = service(t)
  const requests: unknown[] = []
  const server = createServer(async (req, res) => {
    const body = (await json(req)) as { model: string; reasoning_effort?: string }
    requests.push([req.url, req.headers.authorization, body.model, body.reasoning_effort])
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    const fn = { name: 'local_test_function', arguments: '{}' }
    const frame = req.url?.endsWith('/responses') ? {
      type: 'response.completed', response: { output: [{ type: 'function_call', call_id: 'private', ...fn }] },
    } : { choices: [{ index: 0, finish_reason: 'tool_calls',
      delta: { tool_calls: [{ index: 0, type: 'function', id: 'private', function: fn }] } }] }
    res.end('data: ' + JSON.stringify(frame) + '\n\ndata: [DONE]\n\n')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.close()
  })
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const draft = {
    ...planner,
    wireApi: 'openai-completions',
    baseUrl: 'http://127.0.0.1:' + address.port + '/v1',
  }
  assert.equal((await post({ planner: draft }, 'planner')).statusCode, 400)
  const probe = await post({ planner: { ...draft, apiKey: 'temporary-secret' } }, 'planner')
  assert.equal(probe.statusCode, 200, probe.body)
  assert.doesNotMatch(probe.body, /secret|upstream|from-launch/)
  const grade = await post({ grader: { ...draft, model: 'judge', apiKey: 'grading-secret' } }, 'grader')
  assert.equal(grade.statusCode, 200, grade.body)
  assert.match(grade.body, /未验证实际评分/)
  const shared = await post({ planner: { ...draft, apiKey: 'shared-secret' }, grader: { shared: true } }, 'grader')
  assert.equal(shared.statusCode, 200, shared.body)
  const actor = {
    ...actorWithLevels,
    baseUrl: draft.baseUrl,
    apiKey: 'actor-secret',
    thinkingLevel: 'low',
  }
  for (const target of ['pi', 'opencode', 'deepseek-harness']) {
    const actorProbe = await post({ actor }, target)
    assert.equal(actorProbe.statusCode, 200, actorProbe.body)
  }
  const wireApis = { 'deepseek-harness': 'openai-responses' }
  const responses = await post({ actor: { ...actor, wireApis } }, 'deepseek-harness')
  assert.equal(responses.statusCode, 200, responses.body)
  assert.match(responses.body, /Responses/)
  assert.deepEqual(requests, [
    ['/v1/chat/completions', 'Bearer temporary-secret', 'new', undefined],
    ['/v1/chat/completions', 'Bearer grading-secret', 'judge', undefined],
    ['/v1/chat/completions', 'Bearer shared-secret', 'new', undefined],
    ['/v1/chat/completions', 'Bearer actor-secret', actor.model, 'low'],
    ['/v1/chat/completions', 'Bearer actor-secret', actor.model, 'low'],
    ['/v1/chat/completions', 'Bearer actor-secret', actor.model, 'low'],
    ['/v1/responses', 'Bearer actor-secret', actor.model, undefined],
  ])
  assert.equal(flow.runtime.planner.model, 'first')
  assert.equal(flow.runtime.actor.thinkingLevel, 'default')
  assert.equal(existsSync(settings.path), false)
})

test('native search tests follow the effective draft through save and refresh without changing routing', async (t) => {
  const { app, settings, post } = service(t)
  const draft = {
    planner: { ...planner, model: 'deepseek-v4-flash' },
    network: { enabled: true, proxy: '' },
    search: { provider: 'native' },
  }
  const requests: string[] = []
  const efforts: (string | undefined)[] = []
  let output: object[] = [{ type: 'web_search_call', status: 'completed', id: 'private-id' }]
  t.mock.method(https, 'request', (endpoint: URL, _options: unknown, receive: Function) =>
    Object.assign(new EventEmitter(), {
      end(body: string) {
        requests.push(endpoint.href)
        efforts.push(JSON.parse(body).reasoning?.effort)
        const frame = { type: 'response.completed', response: { status: 'completed', output } }
        receive(
          Object.assign(Readable.from(['data: ' + JSON.stringify(frame) + '\n\n']), {
            statusCode: 200,
            headers: { 'content-type': 'text/event-stream' },
          }),
        )
      },
    }),
  )
  async function refresh() {
    const current = await app.inject({ url })
    const status = await app.inject({ url: '/api/customization/status' })
    assert.doesNotMatch(current.body + status.body, /private-|from-launch|apiKey/)
    assert.deepEqual(current.json().search.status, status.json().search)
    return status.json().search
  }
  const tested = await post(draft, 'search')
  assert.equal(tested.statusCode, 200, tested.body)
  assert.doesNotMatch(tested.body, /private-|from-launch|apiKey|https:/)
  const result = tested.json().search
  assert.equal(result.state, 'unverified')
  assert.equal(result.tested, 'passed')
  assert.equal(existsSync(settings.path), false)
  assert.equal((await refresh()).state, 'off')
  const saved = await post(draft)
  assert.equal(saved.statusCode, 200, saved.body)
  assert.deepEqual(saved.json().search.status, result)
  assert.deepEqual(await refresh(), result)
  assert.doesNotMatch(readFileSync(settings.path, 'utf8'), /tested|private-|from-launch|apiKey/)

  // Each change still selects an available native route, but it has not been tested.
  for (const change of [
    { model: 'deepseek-flash' },
    { wireApi: 'openai-completions' },
    { baseUrl: 'https://other.example.org/v1', apiKey: start.HG_CUSTOMIZATION_API_KEY },
    { apiKey: 'private-rotation' },
  ]) {
    const changed = await post({ planner: { ...draft.planner, ...change } })
    assert.equal(changed.statusCode, 200, changed.body)
    const status = changed.json().search.status
    assert.equal((await post({ planner: null })).statusCode, 200)
    const reset = await post(draft)
    assert.equal(reset.statusCode, 200, reset.body)
    assert.equal(status?.state, 'unverified')
    assert.equal(status.tested, undefined)
  }
  const invalid = await post({ planner }, 'search')
  assert.equal(invalid.statusCode, 400)
  assert.equal(invalid.json().search, undefined)
  assert.deepEqual(await refresh(), result)

  output = [{ type: 'function_call', name: 'local_test_function', call_id: 'private', arguments: '{}' }]
  assert.equal((await post({}, 'planner')).statusCode, 200)
  output = [{ type: 'message', content: [{ type: 'output_text', text: 'private-response' }] }]
  assert.deepEqual(await refresh(), result)
  const failed = await post({}, 'search')
  assert.equal(failed.statusCode, 400)
  assert.doesNotMatch(failed.body, /private-|from-launch|apiKey|https:/)
  assert.deepEqual(failed.json().search, { ...result, tested: 'failed' })
  assert.deepEqual(await refresh(), failed.json().search)
  assert.deepEqual(requests, Array(3).fill('https://example.org/v1/responses'))

  // A test of a different draft replaces the one in memory, without persisting that draft.
  const official = {
    ...planner,
    model: 'gpt-6.2-sol',
    baseUrl: 'https://api.openai.com/v1',
    apiKey: 'private-key',
    thinkingLevel: 'medium',
  }
  output = [{ type: 'web_search_call', status: 'completed' }]
  const latest = await post({ planner: official }, 'search')
  assert.equal(latest.statusCode, 200, latest.body)
  assert.equal(latest.json().search.state, 'ready')
  assert.equal(latest.json().search.tested, 'passed')
  assert.doesNotMatch(latest.body + readFileSync(settings.path, 'utf8'), /private-|from-launch|apiKey/)
  assert.equal((await refresh()).tested, undefined)
  assert.equal(requests.length, 4)
  assert.deepEqual(efforts, [undefined, undefined, undefined, 'medium'])
  assert.equal((await post({ planner: official })).json().search.status.tested, 'passed')
  const changed = await post({ planner: { ...official, thinkingLevel: 'high' } })
  assert.equal(changed.statusCode, 200, changed.body)
  assert.equal((await refresh()).tested, undefined)
})

test('an older probe completing out of order cannot replace a newer failure', () => {
  const model = { ...planner, model: 'gpt-5.4', wireApi: 'openai-responses', apiKey: 'fixture' } as const
  const route = { provider: 'native', state: 'unverified', label: 'OpenAI' } as const
  const tests = new NativeProbeState()
  tests.select(model)
  const earlier = tests.begin(route, model)
  const later = tests.begin(route, model)
  later('failed')
  assert.equal(earlier('passed'), undefined)
  assert.equal(tests.apply(route).tested, 'failed')
  const other = new NativeProbeState()
  other.select(model)
  assert.equal(other.apply(route).tested, undefined)
})

test('secrets are scoped to search destinations and operator files must be private regular files', (t) => {
  const { home, settings } = service(t)
  const search = { provider: 'searxng', url: 'http://127.0.0.1:8888/search' }
  settings.commit(settings.preview({ search: { ...search, apiKey: 'instance-secret' } }).data)
  assert.equal(settings.preview({ search }).env.HG_CUSTOMIZATION_SEARCH_API_KEY, 'instance-secret')
  assert.equal(
    settings.preview({ search: { ...search, url: 'https://other.example.org/search' } }).env
      .HG_CUSTOMIZATION_SEARCH_API_KEY,
    '',
  )
  chmodSync(settings.path, 0o644)
  assert.throws(() => new Settings(home, start), /0600/)
  rmSync(settings.path)
  const other = join(home, 'other')
  writeFileSync(other, '{}', { mode: 0o600 })
  symlinkSync(other, settings.path)
  assert.throws(() => new Settings(home, start), /0600/)
})

for (const kind of ['workbench', 'simulation'] as const)
  test('an active ' + kind + ' pins only the answer model, including credentials', async (t) => {
    const { settings, post, flow } = service(t, levels)
    const active = kind === 'workbench'
      ? t.mock.getter(Workbenches.prototype, 'busy', () => true)
      : t.mock.getter(Tryouts.prototype, 'busy', () => true)
    assert.equal((await post({ planner: { ...plannerWithLevels, thinkingLevel: 'low' } })).statusCode, 200)
    const revision = settings.revision
    const actor = { ...actorWithLevels, thinkingLevel: 'high' }
    for (const change of [{ model: 'gpt-5.4' }, { apiKey: 'replacement-secret' },
      { baseUrl: 'https://next.example.org', apiKey: 'new-example-key' }, { thinkingLevel: 'low' }]) {
      const response = await post({ actor: { ...actor, ...change } })
      assert.equal(response.statusCode, 409, response.body)
      assert.match(response.json().message, kind === 'workbench' ? /工作台/ : /试用/)
      assert.equal(settings.revision, revision)
      assert.equal(flow.runtime.actor.apiKey, start.HG_CUSTOMIZATION_ACTOR_API_KEY)
    }
    active.mock.restore()
    assert.equal((await post({ actor: { ...actor, apiKey: 'replacement-secret' } })).statusCode, 200)
    assert.equal(flow.runtime.actor.apiKey, 'replacement-secret')
  })
