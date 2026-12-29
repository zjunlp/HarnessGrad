import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import https, { type RequestOptions } from 'node:https'
import { Readable } from 'node:stream'
import { test, type TestContext } from 'node:test'
import type { ResearchCache, ResearchEvidence, ResearchJob, Source } from '../contract.ts'
import { researchSession } from '../src/research.ts'

function fixture(t: TestContext) {
  const previous = process.env.HG_CUSTOMIZATION_RESEARCH
  delete process.env.HG_CUSTOMIZATION_RESEARCH
  t.after(() => {
    if (previous === undefined) delete process.env.HG_CUSTOMIZATION_RESEARCH
    else process.env.HG_CUSTOMIZATION_RESEARCH = previous
  })
  const activity: string[] = [],
    jobs: ResearchJob[] = [],
    sources: Source[] = [],
    evidence: ResearchEvidence[] = []
  const controller = new AbortController()
  const input = {
    signal: controller.signal,
    onActivity: (text: string) => activity.push(text),
    sources,
    onSource: (entry: Source) => sources.push(entry),
    evidence,
    onEvidence: (entry: ResearchEvidence) => evidence.push(entry),
    onJob: (job: ResearchJob) => jobs.push(job),
  }
  const session = researchSession(input)
  t.after(() => session.close())
  const requests: { abort: AbortSignal; respond: (data: object) => void }[] = []
  t.mock.method(https, 'get', (req: RequestOptions, receive: Function) => {
    const events = new EventEmitter()
    const abort = req.signal!
    const stop = () => queueMicrotask(() => events.emit('error', abort.reason))
    abort.addEventListener('abort', stop, { once: true })
    requests.push({
      abort,
      respond(data) {
        abort.removeEventListener('abort', stop)
        receive(
          Object.assign(Readable.from([JSON.stringify({ status: 'ok', message: data })]), {
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
          }),
        )
      },
    })
    return events
  })
  type Response = {
    job: ResearchJob
    jobs: ResearchJob[]
    result?: { results?: { url: string }[]; evidenceId?: string; stdout?: string; error?: string }
    error?: string
    evidence: ResearchEvidence[]
  }
  async function execute(name: string, args: Record<string, unknown> = {}) {
    return (await session.tools.find((tool) => tool.name === name)!.execute(args)) as Response
  }
  return { requests, input, execute, controller, jobs, activity, sources, evidence, session }
}

test('background DOI discovery, short polling, retrieval, and restored evidence remain session-local', async (t) => {
  const f = fixture(t)
  const work = { DOI: '10.1234/document', title: ['Ocean temperature'], abstract: 'A measured result.' }
  const query = await f.execute('search_web', { query: 'ocean temperature', background: true })
  assert.equal(query.job.status, 'running')
  const id = query.job.id
  assert.equal((await f.execute('wait_research_job', { id, waitMs: 1 })).job.status, 'running')
  assert.deepEqual((await f.execute('list_research_jobs')).jobs, [query.job])
  assert.equal(f.evidence.length, 0)
  f.requests[0].respond({ items: [work] })
  const result = await f.execute('wait_research_job', { id })
  assert.equal(result.job.status, 'done')
  const url = result.result!.results![0].url
  assert.equal(f.sources.length, 0)
  const reading = await f.execute('fetch_source', { url, waitMs: 0 })
  f.requests[1].respond(work)
  const fetched = await f.execute('wait_research_job', { id: reading.job.id })
  assert.equal(fetched.job.status, 'done')
  assert.deepEqual(
    f.jobs.map((j) => j.status),
    ['running', 'done', 'running', 'done'],
  )
  assert.equal(fetched.result?.evidenceId, f.evidence[0].id)
  assert.equal(f.evidence[0].kind, 'abstract')
  assert.equal(f.evidence[0].excerpt, work.abstract)
  await f.execute('fetch_source', { url })
  assert.equal(f.evidence.length, 1)
  assert.equal(f.requests.length, 2)
  assert.doesNotMatch(JSON.stringify([f.jobs, f.activity]), /ocean temperature|10\.1234/)
  await f.session.close()
  const resumed = researchSession(f.input)
  try {
    assert.deepEqual(await resumed.tools.find((t) => t.name === 'list_evidence')!.execute({}), {
      evidence: f.evidence,
    })
    assert.deepEqual(await resumed.tools.find((t) => t.name === 'list_research_jobs')!.execute({}), {
      jobs: [],
    })
  } finally {
    await resumed.close()
  }
})

test('cancel a single request, join the rest on close and never publish partial evidence', async (t) => {
  const f = fixture(t)
  const first = await f.execute('search_web', { query: 'salinity', waitMs: 0 })
  const second = await f.execute('search_web', { query: 'tides', background: true })
  assert.equal((await f.execute('cancel_research_job', { id: first.job.id })).job.status, 'cancelled')
  assert.equal(f.requests[0].abort.aborted, true)
  assert.equal(f.requests[1].abort.aborted, false)
  const wait = f.execute('wait_research_job', { id: second.job.id })
  await Promise.all([f.session.close(), assert.rejects(wait, { name: 'AbortError' })])
  assert.equal(f.requests[1].abort.aborted, true)
  assert.equal(f.jobs.at(-1)?.status, 'cancelled')
  assert.deepEqual(f.sources, [])
  assert.deepEqual(f.evidence, [])
  await assert.rejects(f.execute('search_web', { query: 'ocean' }), { name: 'AbortError' })
  assert.equal(f.requests.length, 2)
})

test('completed lookup jobs resume in their original workspace without repeating a request', async (t) => {
  const f = fixture(t)
  const cache: ResearchCache = { owner: 'case-1' }
  const input = { ...f.input, runId: cache.owner, cache }
  const first = researchSession(input)
  t.after(() => first.close())
  const lookup = first.tools.find((tool) => tool.name === 'search_web')!
  const { job } = (await lookup.execute({ query: 'tide stations', background: true })) as { job: ResearchJob }
  const paper = { DOI: '10.1000/sample', title: ['Water levels'], abstract: 'A result.' }
  f.requests[0].respond({ items: [paper] })
  const result = await first.tools.find((t) => t.name === 'wait_research_job')!.execute({ id: job.id })
  await first.close()
  const restored = JSON.parse(JSON.stringify(cache))
  assert.doesNotMatch(JSON.stringify(restored), /tide stations/)
  const resumed = researchSession({ ...input, cache: restored })
  t.after(() => resumed.close())
  const saved = await resumed.tools.find((t) => t.name === 'wait_research_job')!.execute({ id: job.id })
  assert.deepEqual(saved, JSON.parse(JSON.stringify(result)))
  assert.equal(f.requests.length, 1)
  const fetched = resumed.tools
    .find((t) => t.name === 'fetch_source')!
    .execute({ url: 'https://doi.org/' + paper.DOI })
  f.requests[1].respond(paper)
  assert.partialDeepStrictEqual(await fetched, { excerpt: paper.abstract })
  assert.throws(() => researchSession({ ...input, runId: 'case-2', cache: restored }), /工作区/)
})

test(
  'resuming analysis retains authorized warnings and failure details without promoting incomplete results',
  {
    skip: !process.env.HG_BWRAP_BIN && !process.env.HG_CODEX_BIN && 'set HG_BWRAP_BIN or HG_CODEX_BIN',
  },
  async (t) => {
    const f = fixture(t)
    const cache: ResearchCache = { owner: 'case-1' }
    const input = { ...f.input, runId: cache.owner, cache }
    const session = researchSession(input)
    t.after(() => session.close())
    const analyze = session.tools.find((tool) => tool.name === 'analyze_python')!
    const wait = session.tools.find((tool) => tool.name === 'wait_research_job')!
    const jobs = []
    for (const suffix of ['', '\nraise RuntimeError("private-fault")']) {
      const code = 'import sys\nprint("private-stderr",file=sys.stderr)\nprint(12)' + suffix
      const { job } = (await analyze.execute({ code, background: true })) as { job: ResearchJob }
      await wait.execute({ id: job.id })
      jobs.push(job)
    }
    await session.close()
    assert.doesNotMatch(JSON.stringify(cache), /raise RuntimeError/)
    const resumed = researchSession({ ...input, cache: structuredClone(cache) })
    t.after(() => resumed.close())
    const read = resumed.tools.find((tool) => tool.name === 'wait_research_job')!
    assert.partialDeepStrictEqual(await read.execute({ id: jobs[0].id }), {
      result: { ok: true, exitCode: 0, stdout: '12\n', stderr: 'private-stderr\n' },
    })
    const failed = await read.execute({ id: jobs[1].id })
    assert.partialDeepStrictEqual(failed, { job: { status: 'error' } })
    assert.partialDeepStrictEqual(failed, { result: { ok: false, exitCode: 1, stdout: '12\n' } })
    assert.match(JSON.stringify(failed), /RuntimeError: private-fault/)
  },
)

test('validation, failed jobs and run-wide cancellation do not start extra requests', async (t) => {
  const f = fixture(t)
  for (const waitMs of [Infinity, 2 ** 31, '5', -2, 0.4])
    assert.ok((await f.execute('search_web', { query: 'tide gauge', waitMs })).error)
  assert.ok((await f.execute('wait_research_job', { id: 'missing' })).error)
  const unsafe = await f.execute('search_web', { query: 'Authorization: Bearer secret-token', background: true })
  const failed = await f.execute('wait_research_job', { id: unsafe.job.id })
  assert.equal(failed.job.status, 'error')
  assert.ok(failed.result?.error)
  assert.equal(f.requests.length, 0)
  const job = await f.execute('search_web', { query: 'tidal currents', background: true })
  const wait = f.execute('wait_research_job', { id: job.job.id })
  f.controller.abort()
  await assert.rejects(wait, { name: 'AbortError' })
  assert.equal(f.requests[0].abort.aborted, true)
})

test(
  'Python results carry a code hash and cancelled processes supply no evidence',
  {
    skip: !process.env.HG_BWRAP_BIN && !process.env.HG_CODEX_BIN && 'set HG_BWRAP_BIN or HG_CODEX_BIN',
  },
  async (t) => {
    const f = fixture(t)
    const running = await f.execute('analyze_python', { code: 'import time; time.sleep(60)', waitMs: 10 })
    assert.equal(running.job.status, 'running')
    const completed = await f.execute('analyze_python', { code: 'print(8+5)', background: true })
    const result = await f.execute('wait_research_job', { id: completed.job.id })
    assert.equal(result.result?.stdout, '13\n')
    assert.equal(result.result.evidenceId, f.evidence[0].id)
    assert.match(f.evidence[0].sha256!, /^[0-9a-f]{64}$/)
    assert.equal(f.evidence[0].excerpt, result.result.stdout)
    assert.equal(f.evidence[0].code, 'print(8+5)')
    assert.equal((await f.execute('cancel_research_job', { id: running.job.id })).job.status, 'cancelled')
    assert.deepEqual((await f.execute('list_evidence')).evidence, f.evidence)
    assert.equal(f.evidence.length, 1)
  },
)

test('analysis checks selected materials on use and on live and restored reads', {
  skip: !process.env.HG_BWRAP_BIN && !process.env.HG_CODEX_BIN && 'set HG_CODEX_BIN or HG_BWRAP_BIN',
}, async t => {
  const f = fixture(t)
  const cache: ResearchCache = { owner: 'test' }
  let permitted = true
  const input = {
    ...f.input, cache, runId: cache.owner,
    readMaterials: () => permitted ? { reference: 'source', trial: '' } : {},
  }
  function open() {
    const session = researchSession({ ...input, cache: permitted ? cache : structuredClone(cache) })
    t.after(() => session.close())
    return async (name: string, args = {}) =>
      await session.tools.find(tool => tool.name === name)!.execute(args) as {
        job: ResearchJob; evidenceId: string; evidence: ResearchEvidence[]; status: string
        result: { stdout?: string; withheld?: boolean }; stdout?: string; error?: string
      }
  }
  const call = open()
  const code = 'print(repr(reference), repr(trial))'
  const publicResult = await call('analyze_python', { code })
  assert.equal(publicResult.stdout, 'None None\n')
  const { job } = await call('analyze_python', { code, materials: ['reference', 'trial'], background: true })
  assert.equal((await call('wait_research_job', { id: job.id })).result.stdout, "'source' ''\n")
  const selected = f.evidence.find(item => item.id !== publicResult.evidenceId)!
  assert.deepEqual(selected.materials, ['reference', 'trial'])
  const blank = await call('analyze_python', { code: 'print(" ")', materials: ['trial'], background: true })
  assert.equal((await call('wait_research_job', { id: blank.job.id })).result.stdout, ' \n')
  permitted = false
  for (const read of [call, open()]) {
    assert.ok((await read('analyze_python', { code, materials: ['trial'] })).error)
    assert.deepEqual((await read('list_evidence')).evidence.map(e => e.id), [publicResult.evidenceId])
    assert.equal((await read('check_evidence', { evidenceId: selected.id })).status, 'unavailable')
    for (const { id } of [job, blank.job])
      assert.equal((await read('wait_research_job', { id })).result.withheld, true)
    assert.equal((await read('analyze_python', { code })).stdout, 'None None\n')
  }
})
