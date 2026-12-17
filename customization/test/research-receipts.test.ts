import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm, unlink, writeFile } from 'node:fs/promises'
import https, { type RequestOptions } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { test, type TestContext } from 'node:test'
import type { ResearchEvidence, Run, Source } from '../contract.ts'
import { api } from '../src/api.ts'
import type { Workflow } from '../src/workflow.ts'
import type { Engines } from '../src/experiment.ts'
import { Records } from '../src/records.ts'
import { researchReceipts } from '../src/research-receipts.ts'
import { researchSession } from '../src/research.ts'
import { trials } from '../src/trials.ts'

const url = 'https://data.example.org/tide.txt'
const heading = '观测记录。\n'
const body = heading + '潮位为五米。' + '采样'.repeat(200)
const offset = Buffer.byteLength(heading)

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'hg-receipts-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  for (const [key, value] of Object.entries({
    HG_CUSTOMIZATION_DIR: dir,
    HG_CUSTOMIZATION_RESEARCH: '',
    HG_CUSTOMIZATION_DOWNLOAD_BYTES: '',
  })) {
    const previous = process.env[key]
    process.env[key] = value
    t.after(() => {
      if (previous === undefined) delete process.env[key]
      else process.env[key] = previous
    })
  }
  const requests: string[] = []
  t.mock.method(https, 'get', (req: RequestOptions, receive: Function) => {
    requests.push(req.path!)
    const statusCode = req.path === '/redirect' ? 302 : req.path === '/missing' ? 404 : 200
    const headers = { 'content-type': 'text/plain', location: url }
    queueMicrotask(() => receive(Object.assign(Readable.from([Buffer.from(body)]), { statusCode, headers })))
    return new EventEmitter()
  })
  const run = { id: 'run-1', sources: [] as Source[], evidence: [] as ResearchEvidence[] }
  function open(saved = run, idPrefix?: string) {
    const session = researchSession({
      actor: 'planner',
      runId: saved.id,
      idPrefix,
      signal: t.signal,
      sources: saved.sources,
      evidence: saved.evidence,
      onActivity() {},
      onSource: (s) => saved.sources.push(s),
      onEvidence: (e) => saved.evidence.push(e),
    })
    t.after(() => session.close())
    return async (name: string, args: object) =>
      (await session.tools.find((tool) => tool.name === name)!.execute({ ...args })) as {
        id: string
        evidenceId: string
        evidence: ResearchEvidence | ResearchEvidence[]
        status: string
        job: { id: string }
        result: { id: string; evidenceId: string }
        error?: string
      }
  }
  return { dir, requests, run, open, call: open() }
}

test('receipts link a completed download and the actual UTF-8 range to the saved final URL', async (t) => {
  const { run, requests, call } = await fixture(t)
  const { job } = await call('download_source', {
    url: 'https://data.example.org/redirect',
    background: true,
  })
  const { result } = await call('wait_research_job', { id: job.id })
  const { id } = result
  await call('download_source', { url })
  const read = await call('read_source', { id, offset, length: 7 })
  await call('read_source', { id, offset, length: 6 })
  assert.ok((await call('read_source', { id, offset: offset + 1 })).error)
  await call('read_source', { id, offset: Buffer.byteLength(body) })
  assert.ok((await call('download_source', { url: 'https://data.example.org/missing' })).error)
  const restored = structuredClone(run)
  const common = {
    actor: 'planner',
    phase: 'agent',
    status: 'succeeded',
    sourceId: id,
    url,
    title: 'tide.txt',
  }
  assert.deepEqual(await researchReceipts(restored, t.signal), [
    {
      ...common,
      tool: 'download_source',
      at: restored.sources[0].accessedAt,
      evidenceId: result.evidenceId,
      excerpt: heading.trim(),
    },
    {
      ...common,
      tool: 'read_source',
      at: restored.evidence[1].at,
      evidenceId: read.evidenceId,
      offset,
      length: 6,
      excerpt: '潮位',
    },
  ])
  const refreshed = await call('download_source', { url, refresh: true })
  assert.notEqual(refreshed.id, id)
  const next = offset + Buffer.byteLength('潮位为五米。')
  await call('read_source', { id: refreshed.id, offset: next })
  const receipts = await researchReceipts(run, t.signal, refreshed.id)
  assert.equal(receipts.length, 2)
  assert.equal(receipts[1].excerpt.length, 240)
  assert.equal(receipts[1].length, Buffer.byteLength('采样'.repeat(200)))
  assert.deepEqual(await researchReceipts(run, t.signal, 'missing'), [])
  assert.deepEqual(requests, ['/redirect', '/tide.txt', '/missing', '/tide.txt'])
  await assert.rejects(researchReceipts(run, AbortSignal.abort()), { name: 'AbortError' })
})

test('Console reads only the exact public passage and rejects changed or private material', async (t) => {
  const { dir, run, call, requests } = await fixture(t)
  const { id, evidenceId: file } = await call('download_source', { url })
  const { evidenceId } = await call('read_source', { id, offset })
  const records = { get: (key: string) => (key === run.id ? run : undefined) }
  const app = api({ records } as unknown as Workflow)
  t.after(() => app.close())
  const read = (key: string, runId = run.id) =>
    app.inject({
      method: 'GET',
      url: '/api/customization/runs/' + runId + '/passages/' + key,
    })
  const saved = await read(evidenceId)
  assert.equal(saved.statusCode, 200)
  assert.deepEqual(saved.json(), { text: body.slice(heading.length) })
  assert.equal(saved.headers['cache-control'], 'no-store')
  assert.equal((await read(file)).statusCode, 404)
  assert.equal((await read('ace-private')).statusCode, 404)
  assert.equal((await read(evidenceId, 'run-2')).statusCode, 404)
  const path = join(dir, 'sources', run.id, id, 'text.txt')
  await unlink(path)
  await writeFile(path, 'changed')
  assert.equal((await read(evidenceId)).statusCode, 404)
  assert.deepEqual(requests, ['/tide.txt'])
})

test('model-facing tools omit receipts before and after resume while host checks still work', async (t) => {
  const { run, call, open } = await fixture(t)
  const { id } = await call('download_source', { url })
  await call('read_source', { id, offset })
  const restored = structuredClone(run)
  const expected = run.evidence.map(({ receipt, ...entry }) => {
    assert.equal(receipt?.runId, run.id)
    return entry
  })
  for (const execute of [call, open(restored)]) {
    assert.deepEqual(await execute('list_evidence', {}), { evidence: expected })
    for (const entry of expected) {
      assert.deepEqual(await execute('list_evidence', { id: entry.id }), { evidence: [entry] })
      const checked = await execute('check_evidence', { evidenceId: entry.id })
      assert.equal(checked.status, 'available')
      assert.deepEqual(checked.evidence, entry)
      assert.ok(!JSON.stringify(checked).includes(run.id))
    }
  }
  for (const saved of [run, restored]) {
    assert.equal((await researchReceipts(saved, t.signal)).length, 2)
    assert.ok(saved.evidence.every((e) => e.receipt?.runId === saved.id))
  }
})

test('development task review receives the passage without host receipt metadata', async (t) => {
  const { run, call } = await fixture(t)
  const { id } = await call('download_source', { url })
  const { evidenceId } = await call('read_source', { id, offset })
  const state: Run = {
    ...run,
    mode: 'offline',
    stage: 'planning',
    planner: 'fixture',
    actor: 'fixture',
    harnessVersion: 'fixture',
    title: '潮位',
    goal: '报告观测值',
    trial: '本次观测潮位为多少米？',
    expected: '五米',
    createdAt: 0,
    updatedAt: 0,
    activities: [],
  }
  const records = new Records(':memory:')
  t.after(() => records.close())
  const request = {
    signal: t.signal,
    model: { model: 'fixture', baseUrl: 'https://fixture.invalid', apiKey: 'fixture' },
  }
  const reviewTask: Engines['reviewTask'] = async ({ reference }) => {
    assert.ok(reference && reference.includes(evidenceId))
    assert.ok(reference.includes('采样'.repeat(200)))
    assert.doesNotMatch(reference, /receipt|runId|run-1/)
    return { status: 'accept', reason: 'fixture' }
  }
  const tasks = trials(state, undefined, records, { reviewTask } as Engines, request, () => {})
  const reviewed = await tasks.trial([evidenceId])
  assert.equal(reviewed.review?.status, 'accept')
  assert.deepEqual(reviewed.review?.sourceEvidenceIds, [evidenceId])
  assert.equal((await researchReceipts(state, t.signal)).length, 2)
})

test('legacy citations and cache hits cannot stand in for a new download or read', async (t) => {
  const { run, call, open, requests } = await fixture(t)
  const { id } = await call('download_source', { url })
  await call('read_source', { id, offset })
  const legacy = structuredClone(run)
  for (const item of legacy.evidence) delete item.receipt
  const restored = structuredClone(legacy)
  const resume = open(restored)
  await resume('download_source', { url })
  assert.deepEqual(await researchReceipts(restored, t.signal), [])
  const read = await resume('read_source', { id, offset })
  assert.deepEqual(restored.evidence.slice(0, 2), legacy.evidence)
  assert.deepEqual(restored.sources, legacy.sources)
  const receipts = await researchReceipts(restored, t.signal)
  assert.equal(receipts.length, 1)
  assert.equal(receipts[0].tool, 'read_source')
  assert.equal(receipts[0].evidenceId, read.evidenceId)
  assert.deepEqual(requests, ['/tide.txt'])
})

test('the private review workspace, another run and altered action metadata are excluded', async (t) => {
  const { run, call, open } = await fixture(t)
  const review = { ...structuredClone(run), id: 'acceptance-run-1-review' }
  const reviewer = open(review, 'ace-')
  const downloaded = await reviewer('download_source', { url })
  await reviewer('read_source', { id: downloaded.id })
  assert.equal(review.evidence.length, 2)
  assert.ok(review.evidence.every((e) => !e.receipt))
  assert.deepEqual(await researchReceipts(review, t.signal), [])

  const { id } = await call('download_source', { url })
  await call('read_source', { id, offset })
  for (const receipt of [
    { runId: 'run-2' },
    { actor: 'reviewer' },
    { phase: 'evaluation' },
    { status: 'failed' },
  ]) {
    const forged = structuredClone(run)
    for (const e of forged.evidence) Object.assign(e.receipt!, receipt)
    assert.deepEqual(await researchReceipts(forged, t.signal), [])
  }
  const forged = structuredClone(run)
  forged.evidence[0].at++
  // Even a valid shorter range with the very same excerpt was never read.
  forged.evidence[1].length = Buffer.byteLength('潮位为五米。')
  assert.deepEqual(await researchReceipts(forged, t.signal), [])
  for (const e of review.evidence) e.receipt = { ...run.evidence[0].receipt!, runId: review.id }
  assert.deepEqual(await researchReceipts(review, t.signal), [])
  const replaced = structuredClone(run)
  replaced.sources[0].url = url + '?token=hidden'
  for (const e of replaced.evidence) e.url = replaced.sources[0].url
  assert.deepEqual(await researchReceipts(replaced, t.signal), [])
})

test('replacing either the saved original or the extracted text invalidates receipts', async (t) => {
  const { dir, run, call } = await fixture(t)
  for (const part of ['original', 'text.txt']) {
    const { id } = await call('download_source', { url, refresh: true })
    await call('read_source', { id, offset })
    assert.equal((await researchReceipts(run, t.signal, id)).length, 2)
    const path = join(dir, 'sources', run.id, id, part)
    await unlink(path)
    await writeFile(path, body.replace('五', '八'))
    assert.deepEqual(await researchReceipts(run, t.signal, id), [])
  }
})
