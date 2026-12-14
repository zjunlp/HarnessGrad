import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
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
import { Settings } from '../src/settings.ts'
import { configuration } from '../src/config.ts'
import { api } from '../src/api.ts'
import { Records } from '../src/records.ts'
import { Workflow, type Engines } from '../src/workflow.ts'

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
const url = '/api/preview/settings'

function service(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), 'hg-settings-'))
  const settings = new Settings(home, start)
  const previous = process.env
  process.env = { ...previous, HG_PREVIEW_DIR: home }
  settings.install()
  const records = new Records(join(home, 'preview.sqlite'))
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
  const status = (await app.inject({ url: '/api/preview/status' })).json()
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

test('testing an unsaved model sends only the requested probe and changes neither disk nor live settings', async (t) => {
  const { settings, post, flow } = service(t)
  const requests: unknown[] = []
  const server = createServer(async (req, res) => {
    const body = (await json(req)) as { model: string }
    requests.push([req.url, req.headers.authorization, body.model])
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    const frame = {
      choices: [{ index: 0, delta: { content: 'private upstream response' }, finish_reason: 'stop' }],
    }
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
  assert.deepEqual(requests, [['/v1/chat/completions', 'Bearer temporary-secret', 'new']])
  assert.equal(flow.runtime.planner.model, 'first')
  assert.equal(existsSync(settings.path), false)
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
