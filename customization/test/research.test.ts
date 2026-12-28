import assert from 'node:assert/strict'
import dns from 'node:dns'
import { EventEmitter } from 'node:events'
import https, { type RequestOptions } from 'node:https'
import { Readable } from 'node:stream'
import { test, type TestContext } from 'node:test'
import { researchSession, researchTools } from '../src/research.ts'
import { researchReceipts } from '../src/research-receipts.ts'
import { outcome } from '../src/tool-operations.ts'
import type { Source, ResearchEvidence } from '../contract.ts'

const doi = '10.1234/sample.9'
const url = 'https://doi.org/' + doi
const work = {
  DOI: doi,
  title: ['A <i>tide</i> gauge study'],
  published: { 'date-parts': [[2020, 1]] },
  abstract: '<jats:p>Measurements of &#x3b1; &amp; tides.</jats:p>',
  URL: 'http://127.0.0.1/private',
  link: [{ URL: 'http://localhost:80' }],
  private: 'never expose this field',
}
const page = { items: [work, work, { DOI: '10.1/../../internal', title: ['private'] }], 'total-results': 4 }

function policy(t: TestContext, value?: string) {
  const original = process.env.HG_CUSTOMIZATION_RESEARCH
  if (value === undefined) delete process.env.HG_CUSTOMIZATION_RESEARCH
  else process.env.HG_CUSTOMIZATION_RESEARCH = value
  t.after(() => {
    if (original === undefined) delete process.env.HG_CUSTOMIZATION_RESEARCH
    else process.env.HG_CUSTOMIZATION_RESEARCH = original
  })
}

// Mock transport boundaries only. The actual socket lookup, generated paths,
// JSON parser and run-local source checks all execute without network access.
function fixture(t: TestContext) {
  policy(t)
  const controller = new AbortController()
  const saved: unknown[] = []
  const activity: string[] = []
  const options = {
    signal: controller.signal,
    onSource: (source: unknown) => saved.push(source),
    onActivity: (message: string) => activity.push(message),
  }
  const requests: RequestOptions[] = []
  const connected: string[] = []
  const config = { addresses: ['93.184.216.34'], status: 200, record: work, type: 'application/json' }
  const lookups = t.mock.method(dns, 'lookup', (host: string, opts: object, done: Function) => {
    assert.equal(host, 'api.crossref.org')
    assert.deepEqual(opts, { family: 4, all: true })
    done(null, config.addresses.map(address => ({ address, family: 4 })))
  })
  t.mock.method(https, 'get', (req: RequestOptions, receive: Function) => {
    const events = new EventEmitter()
    requests.push(req)
    queueMicrotask(() => {
      if (req.signal?.aborted) return events.emit('error', req.signal.reason)
      req.lookup!(String(req.hostname), {}, (error, address) => {
        if (error) return events.emit('error', error)
        connected.push(String(address))
        const message = req.path?.startsWith('/works?') ? page : config.record
        receive(Object.assign(Readable.from([Buffer.from(JSON.stringify({ status: 'ok', message }))]), {
          headers: { 'content-type': config.type, location: 'http://localhost/private' },
          statusCode: config.status,
        }))
      })
    })
    return events
  })
  const [search, fetch] = researchTools(options)
  return { search, fetch, lookups, requests, connected, config, controller, activity, saved, options }
}

test('abstract receipts separate delegated fetches, cached reads and actual refreshes', async t => {
  const { requests } = fixture(t)
  const run = { id: 'research', sources: [] as Source[], evidence: [] as ResearchEvidence[] }
  function open(delegatedBy?: 'planner') {
    const session = researchSession({
      actor: 'planner', delegatedBy, runId: run.id, sources: run.sources, evidence: run.evidence,
      signal: t.signal, onSource() {}, onActivity() {},
    })
    t.after(() => session.close())
    return (name: string, args: Record<string, unknown>) => session.tools.find(t => t.name === name)!.execute(args)
  }
  const researcher = open('planner')
  await researcher('search_web', { query: 'tide gauge' })
  await researcher('fetch_source', { url })
  const author = open()
  await author('search_web', { query: 'tide gauge' })
  await author('fetch_source', { url })
  await author('fetch_source', { url, refresh: true })
  assert.equal(requests.length, 4)
  const receipts = await researchReceipts(run, t.signal)
  assert.deepEqual(receipts.map(r => [r.tool, r.actor, r.delegatedBy, r.cached]), [
    ['fetch_source', 'researcher', 'planner', undefined],
    ['fetch_source', 'planner', undefined, true],
    ['fetch_source', 'planner', undefined, undefined],
  ])
  assert.deepEqual(await researchReceipts(run, t.signal, receipts[1].sourceId), [receipts[1]])
  run.sources.length = 0
  assert.deepEqual(await researchReceipts(run, t.signal), [])
})

test('public technical expressions reach Crossref with their exact symbols', async t => {
  const f = fixture(t)
  const query = 'ＣＳＶ／ＪＳＯＮ, C++ std::map<K, V> x[i] % 2, σ ≤ 20%'
  await f.search.execute({ query })
  assert.equal(new URLSearchParams(f.requests[0].path!.split('?')[1]).get('query.bibliographic'), query)
})

test('only confirmed Crossref abstracts become sources and no search key is required', async t => {
  const f = fixture(t)
  const terms = 'tide gauge'
  assert.deepEqual(await f.search.execute({ query: terms }), {
    provider: 'Crossref', results: [{ url, title: 'A tide gauge study', year: 2020 }], nextOffset: 3,
  })
  assert.deepEqual(f.saved, [])
  const source = { title: 'A tide gauge study', url, excerpt: 'Measurements of α & tides.' }
  assert.deepEqual(await f.fetch.execute({ url }), source)
  assert.deepEqual(await f.fetch.execute({ url }), source)
  assert.deepEqual(f.saved, [source])
  assert.equal(f.requests.length, 2)
  assert.equal(f.lookups.mock.callCount(), 2)
  assert.deepEqual(f.connected, ['93.184.216.34', '93.184.216.34'])
  for (const req of f.requests) {
    assert.equal(req.hostname, 'api.crossref.org')
    assert.equal(req.agent, false)
    assert.equal(req.rejectUnauthorized, true)
    assert.equal(req.family, 4)
    assert.deepEqual(Object.keys(req.headers!), ['Accept', 'User-Agent'])
  }
  const params = new URLSearchParams(f.requests[0].path!.split('?')[1])
  assert.equal(params.get('query.bibliographic'), terms)
  assert.equal(params.get('filter'), 'has-abstract:true')
  assert.equal(f.requests[1].path, '/works/' + encodeURIComponent(doi))
  assert.ok(f.activity.length)
  assert.doesNotMatch(f.activity.join(' '), /tide gauge|never expose|private/)
})

test('a protected abstract has a safe terminal receipt and never replaces a verified source', async t => {
  const f = fixture(t)
  await f.search.execute({ query: 'tides' })
  await f.fetch.execute({ url })
  f.config.record = { ...work, abstract: 'Authorization: Bearer synthetic-example' }
  const rejected = await f.fetch.execute({ url, refresh: true })
  assert.equal(outcome(rejected)?.confirmed, true)
  assert.match(JSON.stringify(rejected), /疑似凭据/)
  assert.doesNotMatch(JSON.stringify([rejected, f.saved]), /synthetic-example/)
  assert.equal(f.saved.length, 1)
  assert.deepEqual(await f.fetch.execute({ url }), f.saved[0])
})

test('disablement, credential checks, and run-local DOI membership prevent unwanted requests', async t => {
  const f = fixture(t)
  process.env.HG_CUSTOMIZATION_RESEARCH = 'off'
  assert.deepEqual(researchTools(f.options), [])
  delete process.env.HG_CUSTOMIZATION_RESEARCH
  for (const query of ['  ', 'Authorization: Bearer secret-token-123456', 'api_key: sk_live_abc123def456', 'sk-fixture-1234567890', 'http://internal', 'a\nb'])
    assert.match(JSON.stringify(await f.search.execute({ query })), /error/)
  for (const target of [url, 'http://localhost', 'https://127.0.0.1', 'file:///x'])
    assert.match(JSON.stringify(await f.fetch.execute({ url: target })), /error/)
  assert.equal(f.requests.length, 0)
  await f.search.execute({ query: 'tides' })
  const other = researchTools(f.options)
  await other[1].execute({ url })
  await f.fetch.execute({ url: url + '?extra' })
  assert.equal(f.requests.length, 1)
})

test('non-public or mixed DNS answers never reach a socket, including after a public search', async t => {
  const f = fixture(t)
  await f.search.execute({ query: 'tides' })
  for (const address of ['127.0.0.1', '10.0.0.1', '172.16.0.2', '192.168.1.2', '100.100.100.200',
    '169.254.169.254', '168.63.129.16', '0.0.0.0', '::1', '::ffff:127.0.0.1', '2001:db8::2', 'bad']) {
    f.config.addresses = [address]
    assert.match(JSON.stringify(await f.fetch.execute({ url })), /error/)
  }
  f.config.addresses = ['93.184.216.34', '10.0.0.1']
  await f.fetch.execute({ url })
  assert.deepEqual(f.connected, ['93.184.216.34'])
  assert.deepEqual(f.saved, [])
})

test('redirects, wrong media types, unverified DOIs and absent abstracts are never evidence', async t => {
  const f = fixture(t)
  f.config.status = 302
  assert.match(JSON.stringify(await f.search.execute({ query: 'tides' })), /error/)
  assert.equal(f.requests.length, 1)
  f.config.status = 200
  f.config.type = 'text/html'
  assert.match(JSON.stringify(await f.search.execute({ query: 'tides' })), /error/)
  f.config.type = 'application/json; charset=utf-8'
  await f.search.execute({ query: 'tides' })
  for (const record of [{ ...work, DOI: '10.1234/other' }, { ...work, abstract: '' }]) {
    f.config.record = record
    assert.match(JSON.stringify(await f.fetch.execute({ url })), /error/)
  }
  assert.deepEqual(f.saved, [])
})

test('cancellation propagates without adding a source or starting another request', async t => {
  const f = fixture(t)
  await f.search.execute({ query: 'tides' })
  const reading = f.fetch.execute({ url })
  f.controller.abort()
  await assert.rejects(reading, { name: 'AbortError' })
  await assert.rejects(f.search.execute({ query: 'tides' }), { name: 'AbortError' })
  assert.deepEqual(f.saved, [])
  assert.equal(f.requests.length, 2)
})
