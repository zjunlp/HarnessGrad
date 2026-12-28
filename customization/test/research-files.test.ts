import assert from 'node:assert/strict'
import dns from 'node:dns'
import { EventEmitter } from 'node:events'
import fs, { mkdtemp, readdir, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import https, { type RequestOptions } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getDefaultHighWaterMark, Readable } from 'node:stream'
import { text } from 'node:stream/consumers'
import { test, type TestContext } from 'node:test'
import type { ResearchCache, ResearchEvidence, Source } from '../contract.ts'
import { analysisTool } from '../src/analysis-tool.ts'
import { researchFindings } from '../src/research-findings.ts'
import { researchReference, reviewLibrary } from '../src/research-review.ts'
import { reviewTask } from '../src/task-review.ts'
import { openResearchFile, researchTools, researchSession } from '../src/research.ts'
import { bindTrialMaterials } from '../src/trial-materials.ts'
import { dispatchTool, type SessionInput } from '../src/session-tools.ts'

const url = 'https://data.example.org/tide.csv'
const csv = 'station,level\n潮位,5\n另站,8\n'
const secret = 'private-search-fixture'

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'hg-research-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const env = {
    HG_CUSTOMIZATION_DIR: dir,
    HG_CUSTOMIZATION_RESEARCH: '',
    HG_CUSTOMIZATION_DOWNLOAD_BYTES: '',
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
  const options = { location: '', body: csv, media: 'text/csv', status: 200, lost: false }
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
        if (options.lost) return events.emit('error', new Error('lost reply'))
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

async function dispatched(t: TestContext) {
  const f = await fixture(t)
  const evidence: ResearchEvidence[] = []
  const cache: ResearchCache = { owner: f.input.runId }
  const research = researchSession({ ...f.input, evidence, cache })
  t.after(() => research.close())
  const session: SessionInput = {
    model: { model: 'fixture', apiKey: 'synthetic-key', baseUrl: 'https://model.invalid' },
    signal: t.signal, instructions: 'offline', context: {}, finish: 'finish', tools: research.tools, isDone: () => false,
  }
  let sequence = 0
  const call = async (name: string, args: Record<string, unknown>) => {
    const reply = await dispatchTool(session, { kind: 'tool', id: String(++sequence), name, args })
    return JSON.parse(reply.output)
  }
  return { ...f, evidence, cache, call }
}

test('a blocked download identifies the cause, publishes no bytes and permits a clean replacement', async t => {
  const f = await dispatched(t)
  const header = 'Authorization: Bearer synthetic-example'
  for (const wait of [{}, { waitMs: 10000 }, { background: true }]) {
    f.options.body = header
    const rejected = await f.call('download_source', { url, ...wait })
    const receipt = rejected.job && !rejected.result ? await f.call('wait_research_job', { id: rejected.job.id }) : rejected
    const failure = receipt.result ?? receipt
    assert.equal(failure.access.stage, 'sensitive')
    assert.equal(failure.access.httpStatus, 200)
    assert.match(failure.error, /疑似凭据/)
    assert.doesNotMatch(JSON.stringify([receipt, f.cache]), /synthetic-example|存储空间/)
    assert.deepEqual(await readdir(join(f.dir, 'sources/run-1')), [])
    assert.deepEqual(f.sources, [])
    assert.deepEqual(f.evidence, [])
  }
  f.options.media = 'text/csv; charset=sk-0123456789abcdef'
  f.options.body = 'Use Bearer tokens for API auth.'
  const badMetadata = await f.call('download_source', { url })
  assert.equal(badMetadata.access.stage, 'sensitive')
  assert.doesNotMatch(JSON.stringify(badMetadata), /0123456789abcdef/)
  f.options.media = 'text/csv'
  const item = await f.call('download_source', { url })
  assert.ok(item.evidenceId)
  assert.equal(item.excerpt, f.options.body)
  assert.equal(f.requests.length, 5)
})

test('pre-publication storage failures are distinct from withheld data and recover after repair', async t => {
  const f = await dispatched(t)
  const blocked = join(f.dir, 'sources')
  await writeFile(blocked, 'storage unavailable')
  const rejected = await f.call('download_source', { url })
  assert.equal(rejected.access.stage, 'storage')
  assert.match(rejected.error, /存储空间/)
  assert.deepEqual(f.sources, [])
  await unlink(blocked)
  assert.ok((await f.call('download_source', { url })).evidenceId)
})

test('unconfirmed cleanup does not authorize another dispatch to the same target', async t => {
  const f = await dispatched(t)
  f.options.body = 'Authorization: Bearer synthetic-example'
  const original = rm
  const mocked = t.mock.method(fs, 'rm', async (path: string, options: Parameters<typeof rm>[1]) => {
    if (path.startsWith(join(f.dir, 'sources')) && options?.recursive) throw new Error('cleanup failed')
    await original(path, options)
  })
  syncBuiltinESMExports()
  try {
    const failure = await f.call('download_source', { url })
    assert.match(failure.error, /未确认.*清理/)
    assert.doesNotMatch(JSON.stringify(failure), /synthetic-example/)
  } finally {
    mocked.mock.restore()
    syncBuiltinESMExports()
  }
  f.options.body = csv
  assert.equal((await f.call('download_source', { url })).dispatched, false)
  assert.ok((await f.call('download_source', { url: 'https://other.example.org/tide.csv' })).id)
  assert.equal(f.requests.length, 2)
  assert.equal(f.sources.length, 1)
})

test('a blocked passage keeps the original, prior evidence and access to other passages', async t => {
  const f = await dispatched(t)
  const clean = 'Bearer authentication.\n'
  const offset = getDefaultHighWaterMark(false)
  f.options.body = clean.padEnd(offset) + 'Authorization: Bearer synthetic-example'
  const { id } = await f.call('download_source', { url })
  const first = await f.call('read_source', { id, length: clean.length })
  assert.equal(first.text, clean)
  const failure = await f.call('read_source', { id, offset })
  assert.match(failure.error, /疑似凭据/)
  assert.doesNotMatch(JSON.stringify([failure, f.evidence, f.sources]), /synthetic-example/)
  const again = await f.call('read_source', { id, length: clean.length })
  assert.equal(again.text, clean)
  assert.equal(again.evidenceId, first.evidenceId)
  assert.equal(f.evidence.length, 2)
  assert.equal(await text(await openResearchFile(f.input.runId, f.sources[0])), f.options.body)
  assert.equal(f.requests.length, 1)
})

test('an HTTP refusal allows the same search after correction, omitting only unsafe hits', async t => {
  const f = await dispatched(t)
  const query = { query: 'Bearer authentication' }
  f.options.status = 503
  const failure = await f.call('search_public_web', query)
  assert.equal(failure.httpStatus, 503)
  f.options.status = 200
  f.options.media = 'application/json'
  f.options.body = JSON.stringify({ web: { results: [
    { url, title: 'Use Bearer tokens for API auth' },
    { url: 'https://example.org/a', title: 'Authorization: Bearer synthetic-example' },
    { url: 'https://example.org/b?token=synthetic-example', title: 'unsafe URL' },
  ] } })
  const result = await f.call('search_public_web', query)
  assert.equal(result.results.length, 1)
  assert.equal(result.results[0].title, 'Use Bearer tokens for API auth')
  assert.equal(result.omitted, 2)
  assert.match(result.notice, /疑似凭据/)
  assert.doesNotMatch(JSON.stringify(result), /synthetic-example/)
  assert.equal(f.requests.length, 2)
})

test('a lost reply protects the same search or download but leaves a different one available', async t => {
  const f = await dispatched(t)
  f.options.lost = true
  const search = { query: 'tides' }
  assert.ok((await f.call('search_public_web', search)).error)
  assert.ok((await f.call('download_source', { url })).error)
  f.options.lost = false
  for (const value of [
    await f.call('search_public_web', { query: ' tides ', refresh: true, waitMs: 10 }),
    await f.call('download_source', { url: url + '#again', extract: false, background: true }),
  ]) assert.equal(value.dispatched, false)
  assert.equal(f.requests.length, 2)
  f.options.media = 'application/json'
  f.options.body = JSON.stringify({ web: { results: [{ title: 'Tides', url }] } })
  assert.equal((await f.call('search_public_web', { query: 'heights' })).results[0].url, url)
  assert.ok((await f.call('download_source', { url: 'https://other.example.org/data.json' })).id)
  assert.equal(f.requests.length, 4)
})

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
  const query = 'tide gauges x[i] % 2, σ ≤ 20%'
  const response = await f.execute('search_public_web', { query })
  assert.equal(new URLSearchParams(f.requests[0].path!.split('?')[1]).get('q'), query)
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

test('reading failures identify the exact argument or UTF-8 range without redownloading', async (t) => {
  const f = await fixture(t)
  const { id } = (await f.execute('download_source', { url })) as Source
  const start = Buffer.byteLength('station,level\n')
  const totalBytes = Buffer.byteLength(csv)
  const read = (args: object) => f.execute('read_source', { id, ...args })
  assert.partialDeepStrictEqual(await read({ offset: start + 1 }), { reason: 'boundary', totalBytes })
  assert.partialDeepStrictEqual(await read({ offset: start, length: 1 }), { reason: 'length', totalBytes })
  assert.partialDeepStrictEqual(await read({ offset: totalBytes + 1, find: 'a' }), { reason: 'offset', totalBytes })
  assert.match(JSON.stringify(await read({ id: 'missing' })), /list_sources/)
  assert.match(JSON.stringify(await read({ find: '' })), /find/)
  assert.match(JSON.stringify(await read({ charset: 'utf-8' })), /charset/)
  assert.partialDeepStrictEqual(await read({ find: '潮位', length: 6 }), { text: '潮位', offset: start })
  assert.equal(f.requests.length, 1)
})

test('failed responses, executable types and over-budget downloads leave no registered or partial file', async (t) => {
  const f = await fixture(t)
  f.options.status = 404
  await f.execute('download_source', { url })
  f.options.status = 200
  f.options.media = 'application/x-executable'
  await f.execute('download_source', { url })
  process.env.HG_CUSTOMIZATION_DOWNLOAD_BYTES = '8'
  f.options.media = 'text/csv'
  await f.execute('download_source', { url })
  assert.equal(f.sources.length, 0)
  assert.deepEqual(await readdir(join(f.dir, 'sources/run-1')), [])
})

test(
  'data downloads are independent of text extraction and can be read by an offline scientific tool',
  {
    skip: !process.env.HG_BWRAP_BIN && !process.env.HG_CODEX_BIN && 'set HG_BWRAP_BIN or HG_CODEX_BIN',
  },
  async (t) => {
    const f = await fixture(t)
    const evidence: ResearchEvidence[] = []
    const session = researchSession({ ...f.input, evidence, onEvidence: (entry) => evidence.push(entry) })
    t.after(() => session.close())
    const call = async (name: string, args: object) =>
      (await session.tools.find((t) => t.name === name)!.execute({ ...args })) as Record<string, unknown>
    f.options.body = 'CDF\x01' + '\0'.repeat(28)
    for (const media of ['application/x-netcdf', 'application/octet-stream']) {
      f.options.media = media
      const raw = await call('download_source', { url: url.replace('csv', 'nc'), refresh: true })
      assert.equal(raw.filename, 'tide.nc')
      assert.equal(raw.path, '/sources/' + raw.id + '/original')
      assert.equal(raw.text_path, undefined)
      assert.equal(raw.extraction, 'unsupported')
      assert.equal(raw.textSha256, undefined)
      assert.equal((await call('check_evidence', { evidenceId: raw.evidenceId })).status, 'available')
      const readIssue = await call('read_source', { id: raw.id })
      assert.equal(readIssue.path, raw.path)
      assert.match(String(readIssue.error), /analyze_python/)
      assert.doesNotMatch(String(readIssue.error), /extract=true/)
    }
    const read = await call('analyze_python', {
      sourceIds: [f.sources[0].id],
      code: `
from pathlib import Path
import struct
s = sources[0]
assert 'text_path' not in s
content = Path(s['path']).read_bytes()
assert content[:4] == b'CDF\\x01'
print(struct.unpack('>I', content[4:8])[0])
`,
    })
    assert.equal(read.stdout, '0\n')
    assert.equal((await call('check_evidence', { evidenceId: read.evidenceId })).status, 'available')
    f.options.body = '\x7fELF' + '\0'.repeat(32)
    assert.ok((await call('download_source', { url: url.replace('csv', 'bin') })).error)
    assert.equal(f.sources.length, 2)
  },
)

test('a failed or deferred projection retains the original, can be retried offline and preserves the receipt', async (t) => {
  const f = await fixture(t)
  f.options.media = 'text/plain; charset=unsupported-fixture'
  const evidence: ResearchEvidence[] = []
  const session = researchSession({ ...f.input, evidence, onEvidence: (entry) => evidence.push(entry) })
  t.after(() => session.close())
  const tool = session.tools.find((t) => t.name === 'download_source')!
  await tool.execute({ url })
  await tool.execute({ url, refresh: true, extract: false })
  assert.deepEqual(
    f.sources.map((s) => s.extraction),
    ['failed', 'skipped'],
  )
  process.env.HG_CUSTOMIZATION_RESEARCH = 'off'
  const read = researchTools(f.input).find((t) => t.name === 'read_source')!
  const { inspect } = researchFindings({ ...f.input, evidence })
  for (const [i, source] of f.sources.entries()) {
    assert.equal(await text(await openResearchFile(f.input.runId, source)), csv)
    assert.equal((await inspect(evidence[i].id)).status, 'available')
    assert.partialDeepStrictEqual(await read.execute({ id: source.id, extract: true }), {
      extraction: 'failed',
    })
    assert.partialDeepStrictEqual(await read.execute({ id: source.id, extract: true, charset: 'utf-8' }), {
      text: csv,
    })
    assert.equal(source.extraction, 'ready')
    assert.equal((await inspect(evidence[i].id)).status, 'available')
  }
  assert.equal(f.requests.length, 2)
})

test('the agent can distinguish HTTP, quota, DNS and format failures and recover per-site routes', async (t) => {
  const f = await fixture(t)
  const cache: ResearchCache = { owner: f.input.runId }
  const download = researchTools({ ...f.input, cache }).find((t) => t.name === 'download_source')!
  const access = async () => {
    const value = (await download.execute({ url, refresh: true })) as { access: { stage: string } }
    return value.access.stage
  }
  f.options.status = 404
  assert.equal(await access(), 'http')
  assert.equal(cache.routes?.[0].httpStatus, 404)
  f.options.status = 200
  f.options.media = 'application/x-executable'
  assert.equal(await access(), 'format')
  f.options.media = 'text/csv'
  process.env.HG_CUSTOMIZATION_DOWNLOAD_BYTES = '1'
  assert.equal(await access(), 'quota')
  f.addresses.set('data.example.org', '127.0.0.1')
  assert.equal(await access(), 'dns')
  const resumed = researchTools({ ...f.input, cache: structuredClone(cache) }).find(
    (t) => t.name === 'list_sources',
  )!
  assert.partialDeepStrictEqual(await resumed.execute({}), {
    routes: [{ host: 'data.example.org', route: 'direct', stage: 'dns' }],
  })
  assert.doesNotMatch(JSON.stringify(cache), /tide.csv|127\.0\.0\.1/)
})

test('a reviewer can inspect surrounding lines and cite them only from the selected document', async (t) => {
  const f = await fixture(t)
  const evidence: ResearchEvidence[] = []
  const session = researchSession({ ...f.input, evidence, onEvidence: (entry) => evidence.push(entry) })
  t.after(() => session.close())
  const call = async (name: string, args: object) =>
    (await session.tools.find((t) => t.name === name)!.execute({ ...args })) as {
      id: string
      evidenceId: string
    }
  const first = await call('download_source', { url })
  const second = await call('download_source', { url, refresh: true })
  const cited = await call('read_source', { id: first.id, length: 13 })
  const other = await call('read_source', { id: second.id })
  const library = reviewLibrary(t.signal, async ({ tools, finish, isDone }) => {
    assert.equal(finish, 'submit_task_review')
    assert.deepEqual(
      tools.map((t) => t.name),
      ['read_review_context', finish],
    )
    const read = tools[0]
    assert.match(JSON.stringify(await read.execute({ evidenceId: other.evidenceId })), /error/)
    const page = (await read.execute({ evidenceId: cited.evidenceId, find: '另站' })) as {
      source: string
      text: string
    }
    assert.match(page.text, /\[1\] 另站,8/)
    assert.ok(page.source.startsWith('research/'))
    await tools[1].execute({
      issues: [{
        dimension: 'answer',
        basis: { source: page.source, lines: [1] },
        excerpt: { source: 'expected', lines: [1] },
        conflict: '另站为八米。',
      }],
    })
    assert.ok(isDone())
  })
  const run = { id: f.input.runId, sources: f.sources, evidence }
  const reference = await researchReference(run, t.signal, true, [cited.evidenceId], library)
  assert.doesNotMatch(reference!, /另站/)
  const result = await reviewTask({
    reference,
    reviewLibrary: library,
    goal: '报告观测值',
    signal: t.signal,
    userProvided: false,
    model: { model: 'offline', apiKey: 'fixture', baseUrl: 'https://fixture.invalid' },
    check: { label: '测站', purpose: '检验潮位', prompt: '另站多高？', expected: '五米', match: 'rubric' },
  })
  assert.equal(result.issues?.[0]?.basis, '另站,8')
  assert.equal(f.requests.length, 2)
})

test('locate a UTF-8 phrase spanning buffers and review the entire recorded range with no unrelated analysis', async (t) => {
  const f = await fixture(t)
  f.options.media = 'text/plain'
  const prefix = 'x'.repeat(65534)
  const passage = '潮位站。校正后的读数是八米。'
  f.options.body = prefix + passage
  const evidence: ResearchEvidence[] = []
  const session = researchSession({ ...f.input, evidence, onEvidence: (entry) => evidence.push(entry) })
  t.after(() => session.close())
  await session.tools.find((t) => t.name === 'download_source')!.execute({ url })
  const id = f.sources[0].id
  const tool = session.tools.find((t) => t.name === 'read_source')!
  const read = (await tool.execute({ id, find: '潮位站。' })) as {
    evidenceId: string
    text: string
    offset: number
  }
  assert.equal(read.offset, prefix.length)
  assert.equal(read.text, passage)
  const run = { id: f.input.runId, sources: f.sources, evidence }
  const original = await researchReference(run, t.signal, true, [read.evidenceId])
  assert.ok(original && original.includes('校正后的读数是八米。'))
  assert.ok(!original.includes('xxxx'))
  assert.equal(await researchReference(run, t.signal, false, []), undefined)
  await assert.rejects(researchReference(run, t.signal, false, [evidence[0].id]))
  await assert.rejects(researchReference(run, t.signal, false, ['ace-private']))
  const path = join(f.dir, 'sources/run-1', id!, 'text.txt')
  await unlink(path)
  await writeFile(path, prefix + passage.replace('八', '九'))
  await assert.rejects(researchReference(run, t.signal, true, [read.evidenceId]))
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

test('both search providers, public URLs and redirect targets reject credentials before DNS and recheck checkOutbound on redirect hops', async (t) => {
  const f = await fixture(t)
  let outboundAllowed = true
  const session = researchSession({
    ...f.input,
    checkOutbound: () =>
      outboundAllowed ? { allowed: true } : { allowed: false, reason: '已中止重定向外发' },
  })
  t.after(() => session.close())
  const call = (name: string, args: Record<string, unknown>) =>
    session.tools.find((tool) => tool.name === name)!.execute(args)
  const keys = {
    HG_CUSTOMIZATION_API_KEY: 'planner-fixture-key',
    HG_CUSTOMIZATION_ACTOR_API_KEY: 'actor-fixture-key',
  }
  for (const [key, value] of Object.entries(keys)) {
    const original = process.env[key]
    process.env[key] = value
    t.after(() => {
      if (original === undefined) delete process.env[key]
      else process.env[key] = original
    })
  }
  const terms = [
    'ＡＰＩ＿ＫＥＹ：sk_live_abc123def456',
    'Authorization: Bearer secret-token-123456',
    secret,
    'planner-fixture-key',
    'actor-fixture-key',
    'password=actor-fixture-key',
    'sk-fixture-12345678',
    'token=sk_live_abc123def456',
  ]
  for (const query of terms) {
    for (const name of ['search_public_web', 'search_web'])
      assert.match(JSON.stringify(await call(name, { query })), /error/, query)
    const address = 'https://data.example.org/' + encodeURIComponent(encodeURIComponent(query))
    assert.match(JSON.stringify(await call('download_source', { url: address })), /error/, query)
  }
  assert.equal(f.requests.length, 0)
  f.options.location = 'https://catalog.example.org/' + encodeURIComponent('planner-fixture-key')
  await call('download_source', { url: 'https://data.example.org/redirect' })
  assert.equal(f.requests.length, 1)
  assert.equal(f.sources.length, 0)
  await call('download_source', { url })
  assert.equal(f.sources[0].url, url)
  assert.equal(f.requests.length, 2)
  outboundAllowed = false
  const blocked = (await call('download_source', { url: 'https://data.example.org/next' })) as {
    error?: string
    blocked?: boolean
  }
  assert.equal(blocked.blocked, true)
  assert.equal(f.requests.length, 2)
})

test('background downloads and read passages have integrity hashes and byte-range evidence', async (t) => {
  const f = await fixture(t)
  const evidence: ResearchEvidence[] = []
  const session = researchSession({ ...f.input, evidence, onEvidence: (entry) => evidence.push(entry) })
  t.after(() => session.close())
  const call = (name: string, args: Record<string, unknown>) =>
    session.tools.find((tool) => tool.name === name)!.execute(args)
  const download = (await call('download_source', { url, background: true })) as { job: { id: string } }
  const done = (await call('wait_research_job', { id: download.job.id })) as {
    result: { id: string; evidenceId: string }
  }
  const { id } = done.result
  const source = f.sources[0]
  assert.equal(source.id, id)
  assert.match(source.sha256!, /^[a-f0-9]{64}$/)
  assert.equal(source.sha256, source.textSha256)
  assert.equal(evidence[0].kind, 'document')
  assert.equal(done.result.evidenceId, evidence[0].id)
  const offset = Buffer.byteLength('station,level\n')
  const read = (await call('read_source', { id, offset, length: 6 })) as { text: string; evidenceId: string }
  assert.equal(read.text, '潮位')
  assert.equal(read.evidenceId, evidence[1].id)
  assert.deepEqual(source.passages, [{ offset, length: 6, excerpt: '潮位' }])
  assert.equal(evidence[1].sha256, source.textSha256)
  const folder = join(f.dir, 'sources/run-1', id)
  for (const part of ['original', 'text.txt']) {
    const path = join(folder, part)
    await unlink(path)
    await writeFile(path, csv.replace('5', '9'))
  }
  await assert.rejects(openResearchFile(f.input.runId, source))
  assert.match(JSON.stringify(await call('read_source', { id, offset })), /error/)
  assert.equal(evidence.length, 2)
})

test('selected downloads and named analysis files survive restore as exact trial input and separate reference', {
  skip: !process.env.HG_BWRAP_BIN && !process.env.HG_CODEX_BIN && 'set HG_BWRAP_BIN or HG_CODEX_BIN',
}, async t => {
  const f = await fixture(t)
  let attached = true
  const evidence: ResearchEvidence[] = []
  const start = (log: ResearchEvidence[]) => researchSession({
    ...f.input, evidence: log,
    readAttachments: () => attached ? [{ task: { inputs: { 'original.csv': csv } }, source: { groupId: 'development-inputs' } }] : [],
    canUseInputs: () => attached,
  })
  const session = start(evidence)
  const tool = (name: string, args = {}) => session.tools.find(t => t.name === name)!.execute(args)
  const source = await tool('download_source', { url }) as Source
  const { files: metadata } = await tool('list_research_files') as { files: { id: string; name: string }[] }
  const original = metadata.find(file => file.name === 'original.csv')!
  assert.equal(session.files([source.id])?.[0].content, csv)
  const result = await tool('analyze_python', {
    fileIds: [original.id], sourceIds: [source.id], saveAs: 'notes.txt',
    outputFiles: ['input.dat', 'expected.csv', 'empty'],
    code: `
from pathlib import Path
assert Path(sources[0]['path']).read_bytes() == workspace['original.csv'].encode()
Path('input.dat').write_bytes(bytes([0, 255, 42]) * 40000)
Path('expected.csv').write_bytes(workspace['original.csv'].encode())
Path('scratch').write_text('unselected')
Path('empty').touch()
print('x' * 12000)
`,
  }) as { error?: string; files: { id: string; evidenceId: string }[] }
  assert.ifError(result.error)
  assert.equal(result.files.length, 4)
  await session.close()
  const restored = start(structuredClone(evidence))
  t.after(() => restored.close())
  const [notes, input, output, empty] = result.files.map(file => file.id)
  const check = () => restored.tools.find(t => t.name === 'check_evidence')!.execute({
    evidenceId: result.files[0].evidenceId,
  })
  assert.partialDeepStrictEqual(await check(), { status: 'available' })
  const select = () => bindTrialMaterials({
    inputFileIds: [input, empty], outputFileIds: [output], expectedFileId: notes,
  }, id => restored.files([id])?.[0])
  const { raw, metadata: selected } = select()
  const binary = 'AP8q'.repeat(40000)
  assert.deepEqual(selected.encodings, { 'input.dat': 'base64' })
  assert.deepEqual(raw.inputs, { 'input.dat': binary, empty: '' })
  assert.deepEqual(raw.outputs, { 'expected.csv': csv })
  assert.equal(raw.expected, 'x'.repeat(12000) + '\n')
  assert.equal(JSON.stringify(evidence).includes(binary), false)
  const listed = await restored.tools.find(t => t.name === 'list_research_files')!.execute({}) as typeof result
  assert.deepEqual(listed.files.filter(f => f.evidenceId === result.files[0].evidenceId).map(f => f.id),
    [notes, input, output, empty])
  await unlink(join(f.dir, 'sources', f.input.runId, input, 'original'))
  assert.throws(select)
  assert.equal(restored.files([input]), undefined)
  assert.partialDeepStrictEqual(await check(), { status: 'unavailable' })
  assert.equal(restored.files([output])?.[0].content, csv)
  attached = false
  assert.equal(restored.files([original.id]), undefined)
  assert.equal(restored.files([output]), undefined)
  assert.equal(restored.files([source.id])?.[0].content, csv)
})

test('offline Python can recover from execution, stdout and named output failures without saving partial bytes', {
  skip: !process.env.HG_BWRAP_BIN && !process.env.HG_CODEX_BIN && 'set HG_BWRAP_BIN or HG_CODEX_BIN',
}, async t => {
  const f = await dispatched(t)
  const header = '"Authorization: " + "Bearer synthetic-example"'
  const analyze = (code: string, outputFiles: string[] = []) => f.call('analyze_python', { code, outputFiles })
  for (let i = 0; i < 2; i++) {
    assert.match((await analyze('print(1/0)')).stderr, /ZeroDivisionError/)
    const stdout = await analyze('print(' + header + ')')
    const named = await analyze('open("ok","w").write("clean")\nopen("bad","w").write(' + header + ')', ['ok', 'bad'])
    for (const result of [stdout, named]) {
      assert.equal(result.detailsWithheld, true)
      assert.match(result.error, /疑似凭据/)
      assert.doesNotMatch(JSON.stringify(result), /synthetic-example|存储空间/)
    }
  }
  assert.equal(f.evidence.length, 0)
  assert.deepEqual(await f.call('list_research_files', {}), { files: [] })
  const clean = await analyze('open("guide","w").write("Use Bearer tokens for API auth.")\nprint(1+1)', ['guide'])
  assert.equal(clean.stdout, '2\n')
  assert.equal(clean.files.length, 1)
  assert.equal(f.evidence.length, 1)
  assert.equal(f.requests.length, 0)
})

test('an offline analysis selects a local wheel for one invocation only and rejects partial outputs', {
  skip: !process.env.HG_BWRAP_BIN && !process.env.HG_CODEX_BIN && 'set HG_BWRAP_BIN or HG_CODEX_BIN',
}, async t => {
  const { wheel } = await import('./wheel-fixture.ts')
  const f = await fixture(t)
  const prev = process.env
  process.env = { ...prev, HG_CUSTOMIZATION_WHEELHOUSE: f.dir }
  delete process.env.HG_CUSTOMIZATION_WHEEL_INDEX
  delete process.env.HG_CUSTOMIZATION_SKILL_PACKAGES
  t.after(() => { process.env = prev })
  await writeFile(join(f.dir, 'calcpack-1-py3-none-any.whl'), wheel('calcpack', '1', 'value = 104'))
  const evidence: ResearchEvidence[] = []
  const session = researchSession({ ...f.input, evidence, checkOutbound: () => ({ allowed: false, reason: 'offline' }) })
  t.after(() => session.close())
  const analyze = (args: object) => session.tools.find(t => t.name === 'analyze_python')!.execute({ ...args })
  const code = 'import calcpack\nprint(calcpack.value)'
  assert.partialDeepStrictEqual(await analyze({ code, packages: ['calcpack==1'] }), { ok: true, stdout: '104\n' })
  assert.equal(evidence[0].packages?.components[0].packages[0].version, '1')
  assert.partialDeepStrictEqual(await analyze({ code }), { ok: false })
  process.env.HG_CUSTOMIZATION_ANALYSIS_SCRATCH_MIB = '1'
  for (const [code, reason] of [
    ['open("ok","w").write("draft")', 'missing'],
    ['import os; open("ok","w").close(); os.symlink("ok","next")', 'unreadable'],
    ['open("ok","w").close(); open("next","w").truncate(2**21)', 'output_limit'],
    ['import sys; sys.exit(0)', 'truncated'],
    ['open("ok","w").close(); open("next","w").close(); raise RuntimeError()', null],
  ] as const) {
    assert.partialDeepStrictEqual(await analyze({ code, outputFiles: ['ok', 'next'] }),
      { ok: false, ...(reason && { reason }) })
  }
  assert.equal(f.requests.length, 0)
  assert.equal(evidence.length, 1)
  assert.deepEqual((await session.tools.find(t => t.name === 'list_research_files')!.execute({})), { files: [] })
})
