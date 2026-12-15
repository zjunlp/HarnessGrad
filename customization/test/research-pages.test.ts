import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import https, { type RequestOptions } from 'node:https'
import { Readable } from 'node:stream'
import { test, type TestContext } from 'node:test'
import { researchSession } from '../src/research.ts'

const query = 'tide gauges'
const page = (title: string) => ({
  status: 'ok',
  message: { items: [{ title: [title], DOI: '10.1000/readings' }], 'total-results': 2 },
})

function fixture(t: TestContext) {
  const previous = process.env
  process.env = {
    ...previous,
    HG_CUSTOMIZATION_RESEARCH: '',
    HG_CUSTOMIZATION_SEARCH_PROVIDER: 'brave',
    HG_CUSTOMIZATION_SEARCH_API_KEY: 'search-fixture-value',
  }
  t.after(() => {
    process.env = previous
  })
  const requests: { signal: AbortSignal; respond: (body: object) => void }[] = []
  t.mock.method(https, 'get', (opts: RequestOptions, receive: Function) => {
    const request = new EventEmitter()
    const signal = opts.signal!
    const abort = () => queueMicrotask(() => request.emit('error', signal.reason))
    signal.addEventListener('abort', abort, { once: true })
    requests.push({
      signal,
      respond(body) {
        signal.removeEventListener('abort', abort)
        receive(
          Object.assign(Readable.from([JSON.stringify(body)]), {
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
          }),
        )
      },
    })
    return request
  })
  const privateInput: string[] = []
  function open() {
    const session = researchSession({
      signal: t.signal,
      privateInput,
      onActivity() {},
      onSource: () => assert.fail('search alone does not create a source'),
    })
    t.after(session.close)
    return async (name: string, args: Record<string, unknown>) =>
      (await session.tools.find((tool) => tool.name === name)!.execute(args)) as {
        results: { url: string; title: string }[]
        error?: string
        job: { id: string; status: string }
      }
  }
  return { requests, privateInput, open }
}

test('identical searches share one request but each job keeps its own cancellation and result', async (t) => {
  const { open, requests } = fixture(t)
  const call = open()
  const first = await call('search_web', { query, background: true })
  const second = await call('search_web', { query, waitMs: 0 })
  const foreground = call('search_web', { query })
  assert.equal(requests.length, 1)
  assert.notEqual(first.job.id, second.job.id)
  assert.equal((await call('cancel_research_job', { id: first.job.id })).job.status, 'cancelled')
  assert.equal(requests[0].signal.aborted, false)
  requests[0].respond(page('Ocean'))
  const result = await foreground
  assert.equal((await call('wait_research_job', { id: second.job.id })).job.status, 'done')
  for (let i = 0; i < 5; i++) assert.deepEqual(await call('search_web', { query }), result)
  assert.equal(requests.length, 1)
  const final = await call('search_web', { query, offset: 1, background: true })
  await call('cancel_research_job', { id: final.job.id })
  assert.equal(requests[1].signal.aborted, true)
  const retry = call('search_web', { query, offset: 1 })
  requests[2].respond(page('Next'))
  assert.equal((await retry).results[0].title, 'Next')
})

test('newest explicit refresh wins, a failed refresh keeps the old page, and each session starts fresh', async (t) => {
  const { open, requests } = fixture(t)
  const call = open()
  const first = call('search_web', { query })
  const refresh = call('search_web', { query, refresh: true })
  requests[1].respond(page('Current'))
  const current = await refresh
  requests[0].respond(page('Old'))
  assert.equal((await first).results[0].title, 'Old')
  assert.deepEqual(await call('search_web', { query }), current)
  const failed = call('search_web', { query, refresh: true })
  requests[2].respond({ status: 'ok', message: {} })
  assert.ok((await failed).error)
  assert.deepEqual(await call('search_web', { query }), current)
  const fresh = open()('search_web', { query })
  requests[3].respond(page('Another session'))
  assert.equal((await fresh).results[0].title, 'Another session')
  assert.equal(requests.length, 4)
})

test('search caches stay provider-local and recheck private terms and links on every use', async (t) => {
  const { open, requests, privateInput } = fixture(t)
  const call = open()
  const literature = call('search_web', { query })
  const web = call('search_public_web', { query })
  const url = 'https://example.org/report/AB12345'
  requests[0].respond(page('Ocean'))
  requests[1].respond({ web: { results: [{ title: 'Ocean', url }] } })
  assert.equal((await literature).results[0].url, 'https://doi.org/10.1000/readings')
  assert.equal((await web).results[0].url, url)
  privateInput.push('account AB12345')
  assert.deepEqual((await call('search_public_web', { query })).results, [])
  privateInput.push(query)
  for (const name of ['search_web', 'search_public_web']) {
    assert.ok((await call(name, { query })).error)
    assert.ok((await call(name, { query: 'other', refresh: 'true' })).error)
  }
  assert.equal(requests.length, 2)
})

test('search tools distinguish local privacy, format and paging errors before making any request', async (t) => {
  const { open, requests, privateInput } = fixture(t)
  const call = open()
  const topic = '订单号格式设计'
  process.env.HG_CUSTOMIZATION_RESEARCH_PUBLIC_TERMS = topic
  for (const name of ['search_web', 'search_public_web']) {
    for (const [args, reason] of [
      [{ query: '工单号格式' }, /移除字段名/],
      [{ query: '订单号 AB12345' }, /阻止外发/],
      [{ query: 'https://example.org/' }, /网址/],
      [{ query: topic, offset: -1 }, /offset/],
    ] as const) {
      const result = await call(name, args)
      assert.match(result.error!, reason)
      assert.ok(!JSON.stringify(result).includes(args.query))
    }
  }
  assert.equal(requests.length, 0)
  const paper = call('search_web', { query: topic })
  const web = call('search_public_web', { query: topic })
  requests[0].respond(page('Format guide'))
  requests[1].respond({ web: { results: [] } })
  const url = (await paper).results[0].url
  assert.deepEqual((await web).results, [])
  privateInput.push(topic, '10.1000/readings')
  assert.match((await call('fetch_source', { url })).error!, /阻止外发/)
  for (const name of ['search_web', 'search_public_web'])
    assert.match((await call(name, { query: topic })).error!, /阻止外发/)
  assert.equal(requests.length, 2)
})
