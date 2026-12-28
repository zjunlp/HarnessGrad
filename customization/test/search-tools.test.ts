import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import http from 'node:http'
import https, { type RequestOptions } from 'node:https'
import { Readable } from 'node:stream'
import { test, type TestContext } from 'node:test'
import { searchSelection, searchStatus } from '../src/search-config.ts'
import { researchSession, researchTools } from '../src/research.ts'
import { modelJSON } from '../src/planner-data.ts'
import type { ResearchCache } from '../contract.ts'

const token = 'credential-for-transport-fixture'
const key = { HG_CUSTOMIZATION_SEARCH_API_KEY: token }
const publicSite = 'https://example.org/forecast'
function setup(t: TestContext, fields: NodeJS.ProcessEnv) {
  const env = { ...process.env }
  for (const name of Object.keys(env))
    if (name.startsWith('HG_CUSTOMIZATION_SEARCH_') || name.startsWith('HG_CUSTOMIZATION_RESEARCH'))
      delete process.env[name]
  Object.assign(process.env, fields)
  t.after(() => {
    process.env = env
  })
  const activity: string[] = []
  const tools = () =>
    researchTools({
      signal: new AbortController().signal,
      onSource: () => assert.fail('hits are not evidence'),
      onActivity: (s) => activity.push(s),
    })
  return { tools, activity, search: () => tools().find((t) => t.name === 'search_public_web')! }
}

test('service selection reports only known labels and does not invent a fallback', () => {
  assert.equal(searchStatus({}).state, 'disabled')
  for (const [provider, engine] of Object.entries({
    zhipu: 'search_std',
    kimi: 'basic',
    baidu: 'standard',
    minimax: 'cn',
  })) {
    const e = { ...key, HG_CUSTOMIZATION_SEARCH_PROVIDER: provider }
    const choice = searchSelection(e)
    assert.equal(choice.status.engine, engine)
    assert.ok(!JSON.stringify(choice.status).includes(token))
    for (const invalid of ['__proto__', 'constructor', token]) {
      const bad = searchSelection({ ...e, HG_CUSTOMIZATION_SEARCH_ENGINE: invalid })
      assert.equal(bad.status.state, 'incomplete')
      assert.ok(!bad.config && !JSON.stringify(bad).includes(token))
    }
  }
  const z = searchSelection({
    ...key,
    HG_CUSTOMIZATION_SEARCH_PROVIDER: 'ZHIPU',
    HG_CUSTOMIZATION_SEARCH_ENGINE: 'search_pro_quark',
  })
  assert.match(z.status.label, /Search-Pro-Quark/)
  assert.equal(z.config?.engine, 'search_pro_quark')
  const url = { HG_CUSTOMIZATION_SEARCH_URL: 'http://127.0.0.1:8888' }
  assert.equal(searchStatus(url).provider, 'searxng')
  assert.equal(searchStatus({ ...url, HG_CUSTOMIZATION_SEARCH_PROVIDER: 'disabled' }).state, 'disabled')
  for (const id of [
    'tavily',
    'brave',
    'brave-context',
    'deepseek',
    'kimi',
    'minimax',
    'doubao-global',
    'doubao-custom',
    'stepfun',
    'tencent',
    'zhipu',
    'baidu',
  ]) {
    const e = { ...url, HG_CUSTOMIZATION_SEARCH_PROVIDER: id }
    assert.equal(searchStatus(e).state, 'incomplete')
    assert.equal(searchSelection({ ...e, ...key }).config?.url, '')
    assert.equal(searchStatus({ ...e, ...key, HG_CUSTOMIZATION_RESEARCH: 'off' }).state, 'off')
  }
  assert.equal(searchStatus({ HG_CUSTOMIZATION_SEARCH_PROVIDER: 'constructor' }).state, 'unadapted')
  assert.equal(
    searchStatus({ HG_CUSTOMIZATION_SEARCH_PROVIDER: 'brave', HG_CUSTOMIZATION_SEARCH_API_KEY: 'bad key' })
      .state,
    'incomplete',
  )
})

test('workspace endpoint cannot send keys to arbitrary origins, paths or malformed search servers', () => {
  const env = {
    ...key,
    HG_CUSTOMIZATION_SEARCH_PROVIDER: 'aliyun',
    HG_CUSTOMIZATION_SEARCH_URL: 'demo.opensearch.aliyuncs.com',
  }
  const { config } = searchSelection(env)
  assert.equal(config?.url, 'https://demo.opensearch.aliyuncs.com')
  assert.equal(config?.workspace, 'default')
  for (const url of [
    'http://demo.opensearch.aliyuncs.com',
    'unrelated.example.org',
    'demo.opensearch.aliyuncs.com:8000',
    'https://demo.opensearch.aliyuncs.com@other.example.org',
    'demo.opensearch.aliyuncs.com/../',
    'demo.opensearch.aliyuncs.com/?q=' + token,
  ]) {
    const choice = searchSelection({ ...env, HG_CUSTOMIZATION_SEARCH_URL: url })
    assert.equal(choice.status.state, 'incomplete')
    assert.ok(!JSON.stringify(choice).includes(token))
  }
  for (const workspace of ['.', '..', '%2e', 'a\\b', 'a/b', 'a\nb'])
    assert.equal(searchStatus({ ...env, HG_CUSTOMIZATION_SEARCH_WORKSPACE: workspace }).state, 'incomplete')
  for (const url of [
    'file:///tmp',
    'https://user@a.com',
    'http://host/#q',
    'https://bad endpoint',
    'https://host:99999',
  ])
    assert.equal(searchStatus({ HG_CUSTOMIZATION_SEARCH_URL: url }).state, 'incomplete')
})

test('native, disabled and invalid selections omit standalone search, independently of literature', (t) => {
  const f = setup(t, { ...key, HG_CUSTOMIZATION_SEARCH_URL: 'https://local.example.org' })
  for (const provider of ['native', 'disabled', 'fake']) {
    process.env.HG_CUSTOMIZATION_SEARCH_PROVIDER = provider
    assert.equal(f.search(), undefined)
    assert.ok(f.tools().some((t) => t.name === 'search_web'))
  }
  process.env.HG_CUSTOMIZATION_SEARCH_PROVIDER = 'brave'
  process.env.HG_CUSTOMIZATION_RESEARCH = 'off'
  assert.equal(f.tools().length, 0)
})

test('SearXNG accepts the configured private endpoint, protects queries and refuses redirects', async (t) => {
  const calls: URL[] = []
  let mode = 'json'
  const server = http.createServer((req, res) => {
    const url = new URL(req.url!, 'http://localhost')
    calls.push(url)
    if (mode === 'redirect') return res.writeHead(302, { Location: '/forward' }).end()
    if (mode === 'hang') return
    res.writeHead(200, { 'Content-Type': 'application/json; charset=UTF-8' })
    res.end(
      JSON.stringify({
        results: [
          { url: publicSite + '#one', content: 'first', engine: 'docs', score: 3 },
          { url: publicSite + '#two', content: 'duplicate' },
          { url: 'http://127.0.0.1/doc', content: 'private' },
          { url: 'https://example.org/another', content: token },
        ],
      }),
    )
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const f = setup(t, {
    ...key,
    HG_CUSTOMIZATION_SEARCH_URL: 'http://127.0.0.1:' + address.port + '/custom/?lang=en',
  })
  const search = f.search()
  assert.ok(!JSON.stringify([search, searchStatus()]).includes('127.0.0.1'))
  assert.match(JSON.stringify(await search.execute({ query: 'Authorization: Bearer private-fixture' })), /error/)
  const query = 'tide gauge calibration'
  assert.deepEqual(await search.execute({ query, offset: 2 }), {
    provider: 'SearXNG',
    omitted: 1,
    notice: '部分结果含疑似凭据或无效字符，已省略。可继续核查其他来源。',
    results: [{ url: publicSite, title: publicSite, snippet: 'first', engine: 'docs', score: 3 }],
  })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].pathname, '/custom/search')
  assert.equal(calls[0].searchParams.get('pageno'), '3')
  assert.equal(calls[0].searchParams.get('q'), query)
  assert.equal(calls[0].searchParams.get('lang'), 'en')
  mode = 'redirect'
  assert.match(JSON.stringify(await search.execute({ query })), /error/)
  assert.equal(calls.length, 2)
  mode = 'hang'
  const controller = new AbortController()
  const next = once(server, 'request')
  const flight = search.execute({ query }, controller.signal)
  await next
  controller.abort()
  await assert.rejects(flight, { name: 'AbortError' })
  assert.ok(!JSON.stringify(f.activity).includes(token))
})

test('safe actionable failures survive foreground, background and session restore across research tools', async (t) => {
  setup(t, { ...key, HG_CUSTOMIZATION_SEARCH_PROVIDER: 'brave' })
  const cache: ResearchCache = { owner: 'test' }
  const options = {
    runId: cache.owner, cache, signal: t.signal,
    onActivity() {}, onSource: () => assert.fail('failed reads cannot create evidence'),
  }
  let status = 401
  let retry = token
  let requests = 0
  t.mock.method(https, 'get', (_req: RequestOptions, receive: Function) => {
    requests++
    const event = new EventEmitter()
    queueMicrotask(() => {
      if (!status) {
        event.emit('error', Object.assign(new Error(token), { code: 'ETIMEDOUT' }))
        return
      }
      receive(Object.assign(Readable.from([Buffer.from(token)]), {
        statusCode: status,
        headers: { 'content-type': 'application/json', 'retry-after': retry, location: token },
      }))
    })
    return event
  })
  let session = researchSession(options)
  t.after(() => session.close())
  const call = async (name: string, args: Record<string, unknown>) => {
    const value = modelJSON(await session.tools.find((tool) => tool.name === name)!.execute(args))
    assert.ok(!value.includes(token))
    return JSON.parse(value)
  }
  const query = { query: 'weather radar' }
  const unauthorized = await call('search_public_web', query)
  assert.partialDeepStrictEqual(unauthorized, { provider: 'Brave', httpStatus: 401, reason: 'authentication' })
  assert.ok(!('retryAt' in unauthorized))
  assert.match(unauthorized.next, /配置/)
  status = 429
  retry = '120'
  const before = Date.now()
  const { job } = await call('search_public_web', { ...query, background: true })
  const failure = await call('wait_research_job', { id: job.id })
  assert.equal(failure.job.status, 'error')
  assert.partialDeepStrictEqual(failure.result, { httpStatus: 429, reason: 'rate_limit', retryAfterSeconds: 120 })
  assert.ok(failure.result.retryAt >= before + 120000 && failure.result.retryAt <= Date.now() + 120000)
  assert.match(failure.result.next, /再试/)
  status = 503
  retry = new Date(Date.now() + 60000).toUTCString()
  const offline = await call('search_web', query)
  assert.partialDeepStrictEqual(offline, {
    provider: 'Crossref', httpStatus: 503, reason: 'upstream', retryAt: Date.parse(retry),
  })
  status = 403
  retry = ''
  const blocked = await call('download_source', { url: publicSite })
  assert.partialDeepStrictEqual(blocked, { httpStatus: 403, reason: 'forbidden', access: { stage: 'http' } })
  status = 200
  const malformed = await call('search_public_web', query)
  assert.partialDeepStrictEqual(malformed, { httpStatus: 200, reason: 'invalid_response' })
  status = 0
  const timeout = await call('search_public_web', query)
  assert.equal(timeout.reason, 'timeout')
  assert.ok(!('httpStatus' in timeout))
  await session.close()
  assert.ok(!JSON.stringify(cache).includes(token))
  session = researchSession({ ...options, cache: structuredClone(cache) })
  assert.deepEqual(await call('wait_research_job', { id: job.id }), failure)
  assert.equal(requests, 6)
})

test('download polling reports only the public host, route and live stage without mutating earlier observations', async (t) => {
  setup(t, {})
  const session = researchSession({
    signal: t.signal, runId: 'test', onActivity() {}, onSource: () => assert.fail(),
  })
  t.after(() => session.close())
  t.mock.method(https, 'get', (req: RequestOptions) => {
    const event = new EventEmitter()
    req.signal!.addEventListener('abort', () => event.emit('error', req.signal!.reason))
    return event
  })
  const call = async (name: string, args: Record<string, unknown>) =>
    JSON.parse(modelJSON(await session.tools.find((tool) => tool.name === name)!.execute(args)))
  const { job } = await call('download_source', { url: publicSite, waitMs: 0 })
  assert.partialDeepStrictEqual(job, { progress: { stage: 'connect', host: 'example.org', route: 'direct' } })
  assert.doesNotMatch(JSON.stringify(job), /forecast/)
  assert.deepEqual((await call('list_research_jobs', {})).jobs, [job])
  const done = await call('cancel_research_job', { id: job.id })
  assert.equal(done.job.status, 'cancelled')
  assert.ok(!('progress' in done.job))
})

test('POST search sends only public terms and the search credential, hides sensitive response metadata', async (t) => {
  const f = setup(t, { ...key, HG_CUSTOMIZATION_SEARCH_PROVIDER: 'tavily' })
  const calls: { opts: RequestOptions; body: string }[] = []
  let status = 200
  t.mock.method(https, 'request', (opts: RequestOptions, done: Function) =>
    Object.assign(new EventEmitter(), {
      end(body: string) {
        calls.push({ opts, body })
        const data = JSON.stringify({
          secret: token,
          results: [
            {
              url: publicSite,
              content: 'Public <b>summary</b>',
              score: 0.76,
              unused: token,
              favicon: 'https://site.example.org/icon?token=notpublic',
            },
            { url: 'https://site.example.org/other', content: token },
          ],
        })
        done(
          Object.assign(Readable.from([Buffer.from(data)]), {
            statusCode: status,
            headers: { 'content-type': 'application/json' },
          }),
        )
      },
    }),
  )
  const search = f.search()
  const query = '潮位测量'
  assert.ok(!Object.hasOwn(search.parameters.properties as object, 'offset'))
  await search.execute({ query, offset: 1 })
  const result = await search.execute({ query })
  assert.deepEqual(result, {
    provider: 'Tavily Search',
    omitted: 1,
    notice: '部分结果含疑似凭据或无效字符，已省略。可继续核查其他来源。',
    results: [{ url: publicSite, title: publicSite, snippet: 'Public summary', score: 0.76 }],
  })
  assert.equal(calls.length, 1)
  const { opts, body } = calls[0]
  assert.equal(opts.method, 'POST')
  assert.equal(opts.hostname, 'api.tavily.com')
  assert.equal(opts.path, '/search')
  assert.equal(JSON.parse(body).query, query)
  assert.ok(!body.includes(token))
  const headers = opts.headers as Record<string, string>
  assert.equal(headers.Authorization, 'Bearer ' + token)
  assert.equal(headers['Content-Length'], String(Buffer.byteLength(body)))
  status = 401
  const err = await search.execute({ query })
  assert.match(JSON.stringify(err), /error/)
  assert.ok(!JSON.stringify([err, f.activity, searchStatus()]).includes(token))
})
