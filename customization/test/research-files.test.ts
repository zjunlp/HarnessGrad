import assert from 'node:assert/strict'
import dns from 'node:dns'
import { EventEmitter } from 'node:events'
import { mkdtemp, readdir, rm, symlink, unlink } from 'node:fs/promises'
import https, { type RequestOptions } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { text } from 'node:stream/consumers'
import { test, type TestContext } from 'node:test'
import type { Source } from '../contract.ts'
import { analysisTool } from '../src/analysis-tool.ts'
import { openResearchFile, researchTools } from '../src/research.ts'

const url = 'https://data.example.org/tide.csv'
const csv = 'station,level\n潮位,5\n另站,8\n'
const secret = 'private-search-fixture'

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'hg-research-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const env = {
    HG_PREVIEW_DIR: dir,
    HG_CUSTOMIZATION_RESEARCH: '',
    HG_PREVIEW_DOWNLOAD_BYTES: '',
    HG_CUSTOMIZATION_SEARCH_PROVIDER: 'brave',
    HG_CUSTOMIZATION_SEARCH_API_KEY: secret,
  }
  for (const [key, value] of Object.entries(env)) {
    const before = process.env[key]
    process.env[key] = value
    t.after(() => {
      if (before === undefined) delete process.env[key]
      else process.env[key] = before
    })
  }
  const requests: RequestOptions[] = []
  const connected: string[] = []
  const options = { location: '', body: csv, media: 'text/csv', status: 200 }
  const addresses = new Map<string, string>()
  t.mock.method(dns, 'lookup', (host: string, _opts: object, done: Function) => {
    done(null, [{ address: addresses.get(host) ?? '93.184.216.34', family: 4 }])
  })
  t.mock.method(https, 'get', (req: RequestOptions, receive: Function) => {
    const events = new EventEmitter()
    requests.push(req)
    queueMicrotask(() => {
      req.lookup!(String(req.hostname), {}, (error, address) => {
        if (error) return events.emit('error', error)
        connected.push(String(address))
        const redirect = req.path === '/redirect' && options.location
        const headers = { 'content-type': options.media, location: options.location }
        receive(
          Object.assign(Readable.from([Buffer.from(options.body)]), {
            headers,
            statusCode: redirect ? 302 : options.status,
          }),
        )
      })
    })
    return events
  })
  const sources: Source[] = []
  const input = {
    signal: t.signal,
    sources,
    runId: 'run-1',
    onActivity: () => {},
    onSource: (source: Source) => sources.push(source),
  }
  const tools = researchTools(input)
  const execute = (name: string, args = {}) => tools.find((tool) => tool.name === name)!.execute(args)
  return { dir, input, execute, requests, connected, addresses, options, sources }
}

test('Brave credentials reach only the search API and other hosts receive no secrets', async (t) => {
  const f = await fixture(t)
  f.options.media = 'application/json'
  f.options.body = JSON.stringify({
    web: {
      results: [
        { url, title: 'Tides', description: 'Available data' },
        { url: 'http://localhost/test', title: 'discard' },
        { url, title: secret },
      ],
    },
  })
  const response = await f.execute('search_public_web', { query: 'tide gauges' })
  assert.deepEqual(response, {
    provider: 'Brave',
    results: [{ title: 'Tides', url, snippet: 'Available data' }],
  })
  assert.equal(f.requests[0].hostname, 'api.search.brave.com')
  assert.equal((f.requests[0].headers as Record<string, string>)['X-Subscription-Token'], secret)
  assert.equal(f.sources.length, 0)
  f.options.status = 302
  f.options.location = url
  await f.execute('search_public_web', { query: 'public literature' })
  assert.equal(f.requests.length, 2)
  f.options.status = 200
  f.options.media = 'text/csv'
  f.options.body = csv
  await f.execute('download_source', { url: 'https://library.example.org/redirect' })
  assert.equal(f.requests.length, 4)
  for (const req of f.requests.slice(2)) assert.ok(!JSON.stringify(req.headers).includes(secret))
  assert.equal(f.sources[0].url, url)
  delete process.env.HG_CUSTOMIZATION_SEARCH_API_KEY
  assert.ok(!researchTools(f.input).some((tool) => tool.name === 'search_public_web'))
})

test('blocks local addresses, rebinding, signed URLs and redirect loops before downloading', async (t) => {
  const f = await fixture(t)
  for (const address of [
    'https://localhost',
    'https://2130706433',
    'https://[::ffff:127.0.0.1]',
    'https://user:pass@site.org',
    'https://admin.local/file',
    'file:///private',
    'http://public.org/file',
    url + '?api_key=x',
    url + '?X-Amz-Signature=abc',
    url + '?access_token=x',
    url + '?q=' + secret,
  ])
    assert.match(JSON.stringify(await f.execute('download_source', { url: address })), /error/)
  assert.equal(f.requests.length, 0)
  f.addresses.set('other.example.org', '169.254.169.254')
  f.options.location = 'https://other.example.org/secrets'
  const redirect = { url: 'https://data.example.org/redirect' }
  assert.match(JSON.stringify(await f.execute('download_source', redirect)), /error/)
  assert.equal(f.connected.length, 1)
  f.options.location = '/redirect'
  await f.execute('download_source', redirect)
  assert.equal(f.connected.length, 2)
  f.options.location = 'https://127.0.0.1/secret'
  await f.execute('download_source', redirect)
  assert.equal(f.connected.length, 3)
  assert.equal(f.sources.length, 0)
  assert.deepEqual(await readdir(f.dir), [])
})

test('restored records support exact download and paged UTF-8 text offline with no cross-run access', async (t) => {
  const f = await fixture(t)
  const source = (await f.execute('download_source', { url })) as Source
  assert.ok(source.id)
  assert.equal(source.bytes, Buffer.byteLength(csv))
  assert.equal(source.filename, 'tide.csv')
  assert.deepEqual(await f.execute('download_source', { url }), source)
  assert.equal(f.sources.length, 1)
  const restored = structuredClone(f.sources)
  process.env.HG_CUSTOMIZATION_RESEARCH = 'off'
  const tools = researchTools({ ...f.input, sources: restored })
  assert.deepEqual(
    tools.map((tool) => tool.name),
    ['list_sources', 'read_source'],
  )
  assert.ok(JSON.stringify(await tools[0].execute({})).includes(source.id))
  let body = ''
  let offset: number | undefined = 0
  do {
    const result = (await tools[1].execute({ id: source.id, offset, length: 5 })) as {
      text: string
      nextOffset?: number
    }
    body += result.text
    offset = result.nextOffset
  } while (offset !== undefined)
  assert.equal(body, csv)
  assert.equal(await text(await openResearchFile(f.input.runId, restored[0])), csv)
  assert.equal(f.requests.length, 1)
  await assert.rejects(openResearchFile('run-2', source))
  await assert.rejects(openResearchFile('../run-1', source))
  await assert.rejects(openResearchFile('run-1', { ...source, id: '..' }))
  await assert.rejects(openResearchFile('run-1', { ...source, bytes: 1 }))
  const original = join(f.dir, 'sources/run-1', source.id, 'original')
  await unlink(original)
  await symlink('text.txt', original)
  await assert.rejects(openResearchFile('run-1', source))
})

test('failed responses, executable types and over-budget downloads leave no registered or partial file', async (t) => {
  const f = await fixture(t)
  f.options.status = 404
  await f.execute('download_source', { url })
  f.options.status = 200
  f.options.media = 'application/x-executable'
  await f.execute('download_source', { url })
  process.env.HG_PREVIEW_DOWNLOAD_BYTES = '8'
  f.options.media = 'text/csv'
  await f.execute('download_source', { url })
  assert.equal(f.sources.length, 0)
  assert.deepEqual(await readdir(join(f.dir, 'sources/run-1')), [])
})

test(
  'offline Python reads raw CSV and extracted text through read-only file descriptors',
  {
    skip: !process.env.HG_BWRAP_BIN && !process.env.HG_CODEX_BIN && 'set HG_CODEX_BIN or HG_BWRAP_BIN',
  },
  async (t) => {
    const f = await fixture(t)
    const analysis = analysisTool(f.input)
    await f.execute('download_source', { url })
    const result = await analysis.execute({
      code: `import csv
from pathlib import Path
assert len(sources) == 1
s = sources[0]
assert s["filename"] == "tide.csv"
assert Path(s["text_path"]).read_bytes() == Path(s["path"]).read_bytes()
with open(s["text_path"]) as f:
    print(sum(int(row["level"]) for row in csv.DictReader(f)))
for path in (s["path"], s["text_path"]):
    try:
        Path(path).write_text("changed")
        raise RuntimeError("writable")
    except OSError:
        pass`,
    })
    assert.deepEqual(result, { ok: true, stdout: '13\n', stderr: '' })
    assert.equal(await text(await openResearchFile(f.input.runId, f.sources[0])), csv)
  },
)
