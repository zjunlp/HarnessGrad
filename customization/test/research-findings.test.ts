import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm, unlink, writeFile } from 'node:fs/promises'
import https, { type RequestOptions } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { test, type TestContext } from 'node:test'
import type { ResearchEvidence, ResearchFinding, Source } from '../contract.ts'
import { researchSession } from '../src/research.ts'

const claim = '本次观测潮位为 5 米'
const rationale = '观测表的数值列使用米为单位。'
const url = 'https://data.example.org/tide.txt'
const work = { DOI: '10.1234/tide', title: ['Measurements'] }
const doi = 'https://doi.org/' + work.DOI
const secret = 'secret-research-fixture'

type Result = {
  sources?: Source[]
  id: string
  evidenceId: string
  stdout?: string
  finding: ResearchFinding
  status: string
  error?: string
  notice: string
  text?: string
  changed?: boolean
  originals: Source[]
  claims: { conflict: boolean; gaps: string[]; needsReview: boolean; invalid: string[]; supports: string[] }[]
  history: (ResearchFinding & { replacedBy?: string })[]
  notes: { id: string; relation: string; replacedBy?: string }[]
}

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'hg-findings-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  for (const [key, value] of Object.entries({
    HG_CUSTOMIZATION_RESEARCH: '',
    HG_CUSTOMIZATION_DIR: dir,
    HG_CUSTOMIZATION_SEARCH_API_KEY: secret,
    HG_CUSTOMIZATION_DOWNLOAD_BYTES: '',
  })) {
    const prev = process.env[key]
    process.env[key] = value
    t.after(() => {
      if (prev === undefined) delete process.env[key]
      else process.env[key] = prev
    })
  }
  const remote = { text: '记录。\n潮位为 5 米。测量时间为上午。', calls: 0 }
  t.mock.method(https, 'get', (req: RequestOptions, receive: Function) => {
    remote.calls++
    const search = req.path?.startsWith('/works?')
    const isPaper = req.hostname === 'api.crossref.org'
    const message = search ? { items: [work] } : { ...work, abstract: remote.text }
    const body = isPaper ? JSON.stringify({ status: 'ok', message }) : remote.text
    const type = isPaper ? 'application/json' : 'text/plain'
    queueMicrotask(() =>
      receive(
        Object.assign(Readable.from([Buffer.from(body)]), {
          statusCode: 200,
          headers: { 'content-type': type },
        }),
      ),
    )
    return new EventEmitter()
  })
  const state = {
    findings: [] as ResearchFinding[],
    sources: [] as Source[],
    evidence: [] as ResearchEvidence[],
  }
  function open(saved = state) {
    const session = researchSession({
      ...saved,
      runId: 'run-1',
      signal: t.signal,
      onActivity() {},
      onSource: (s) => saved.sources.push(s),
      onEvidence: (e) => saved.evidence.push(e),
      onFinding: (f) => saved.findings.push(f),
    })
    t.after(() => session.close())
    const call = async (name: string, args: object = {}) =>
      (await session.tools.find((tool) => tool.name === name)!.execute({ ...args })) as Result
    const record = (relation: string, args: object = {}) =>
      call('record_finding', { claim, relation, rationale, ...args })
    const check = (evidenceId: string) => call('check_evidence', { evidenceId })
    return { ...session, call, record, check }
  }
  return { dir, remote, state, open, ...open() }
}

test('an already open workspace sees saved originals, evidence and corrections from another session', async t => {
  const planner = await fixture(t)
  const writer = planner.open()
  const { id } = await writer.call('download_source', { url })
  const { evidenceId } = await writer.call('read_source', { id })
  assert.deepEqual((await planner.call('list_sources')).sources?.map(source => source.id), [id])
  assert.equal((await planner.call('read_source', { id })).evidenceId, evidenceId)
  assert.equal((await planner.check(evidenceId)).text, planner.remote.text)
  const gap = await writer.record('gap')
  assert.equal(await planner.checkCitation(evidenceId, claim), undefined)
  const corrected = await writer.record('supports', { evidenceId, supersedes: gap.finding.id })
  assert.equal((await planner.call('review_findings')).history[0].replacedBy, corrected.finding.id)
  assert.equal(await planner.checkCitation(evidenceId, claim), undefined)
  assert.equal(planner.state.findings.length, 2)
  assert.equal(planner.remote.calls, 1)
})

test('revised abstracts keep both readings, opposition and correction history across a resume', async (t) => {
  const f = await fixture(t)
  await f.call('search_web', { query: 'tide gauges' })
  const first = await f.call('fetch_source', { url: doi })
  const support = await f.record('supports', { evidenceId: first.evidenceId })
  assert.match(support.notice, /不能证明/)
  assert.equal(await f.checkCitation(first.evidenceId, claim), undefined)
  f.remote.text = '修正后潮位为 9 米。'
  const second = await f.call('fetch_source', { url: doi, refresh: true })
  assert.equal(f.state.sources.length, 2)
  assert.notEqual(first.evidenceId, second.evidenceId)
  assert.equal((await f.check(first.evidenceId)).changed, true)
  assert.equal((await f.check(second.evidenceId)).changed, false)
  const opposition = await f.record('contradicts', { evidenceId: second.evidenceId, rationale: '同一观测有更正。' })
  assert.deepEqual((await f.check(first.evidenceId)).notes, [{ id: opposition.finding.id, relation: 'contradicts' }])
  const review = await f.call('review_findings')
  assert.equal(review.claims[0].conflict, true)
  assert.equal(await f.checkCitation(first.evidenceId, claim), undefined)
  assert.equal(f.remote.calls, 3)
  await f.close()
  process.env.HG_CUSTOMIZATION_RESEARCH = 'off'
  const saved = structuredClone(f.state)
  const resumed = f.open(saved)
  const updated = await resumed.record('supports', {
    claim: '修正后潮位为 9 米',
    evidenceId: second.evidenceId,
    supersedes: support.finding.id,
    rationale: '以更正后的数值为准。',
  })
  const old = await resumed.call('review_findings', { claim })
  assert.equal(old.history[0].replacedBy, updated.finding.id)
  assert.equal(old.claims[0].conflict, false)
  assert.equal(old.claims[0].needsReview, true)
  assert.equal(saved.findings[0].claim, claim)
  assert.equal(await resumed.checkCitation(second.evidenceId, updated.finding.claim), undefined)
  assert.equal(f.remote.calls, 3)
})

test('byte ranges replay locally, and changing the saved original invalidates even an intact text passage', async (t) => {
  const f = await fixture(t)
  const doc = await f.call('download_source', { url })
  const offset = Buffer.byteLength('记录。\n')
  const read = await f.call('read_source', { id: doc.id, offset })
  const support = await f.record('supports', { evidenceId: read.evidenceId })
  const local = await f.check(read.evidenceId)
  assert.equal(local.text, '潮位为 5 米。测量时间为上午。')
  assert.equal(local.originals[0].id, doc.id)
  assert.equal(local.originals[0].sha256, f.state.sources[0].sha256)
  f.remote.text = f.remote.text.replace('5', '9')
  const fresh = await f.call('download_source', { url, refresh: true })
  assert.equal((await f.call('download_source', { url })).id, fresh.id)
  assert.equal((await f.check(doc.evidenceId)).changed, true)
  assert.equal(f.state.sources.length, 2)
  const original = join(f.dir, 'sources', 'run-1', doc.id, 'original')
  await unlink(original)
  await writeFile(original, f.remote.text)
  assert.equal((await f.check(doc.evidenceId)).status, 'unavailable')
  assert.equal((await f.check(read.evidenceId)).status, 'unavailable')
  assert.equal((await f.check(fresh.evidenceId)).status, 'available')
  assert.match((await f.checkCitation(read.evidenceId, claim))!, /list_evidence/)
  assert.ok((await f.record('supports', { evidenceId: read.evidenceId })).error)
  const review = await f.call('review_findings', { claim })
  assert.deepEqual(review.claims[0].invalid, [support.finding.id])
  assert.deepEqual(review.claims[0].supports, [])
  assert.ok(!JSON.stringify(review).includes(f.dir))
  assert.equal(f.remote.calls, 2)
})

test('forged source links, passage ranges, altered code and missing mounted inputs cannot pass citation checks', async (t) => {
  const f = await fixture(t)
  const doc = await f.call('download_source', { url })
  const read = await f.call('read_source', { id: doc.id })
  const code = 'print(5)'
  const entry: ResearchEvidence = {
    kind: 'analysis',
    id: 'analysis',
    at: Date.now(),
    title: 'analysis',
    excerpt: '5',
    code,
    sha256: createHash('sha256').update(code).digest('hex'),
    sourceIds: [doc.id],
  }
  f.state.evidence.push(entry)
  const changed = structuredClone(f.state)
  changed.evidence[0].url = 'https://other.example.org/'
  changed.evidence[1].length!++
  const resumed = f.open(changed)
  assert.equal((await resumed.check(doc.evidenceId)).status, 'unavailable')
  assert.equal((await resumed.check(read.evidenceId)).status, 'unavailable')
  assert.equal((await resumed.check(entry.id)).status, 'available')
  changed.evidence[2].code = 'print(8)'
  assert.equal((await resumed.check(entry.id)).status, 'unavailable')
  changed.evidence[2].code = code
  changed.evidence[2].sourceIds = ['other-run']
  assert.equal((await resumed.check(entry.id)).status, 'unavailable')
  delete changed.evidence[2].code
  assert.equal((await resumed.check(entry.id)).status, 'incomplete')
  assert.ok(await resumed.checkCitation(entry.id, claim))
  assert.equal(f.remote.calls, 1)
})

test('gaps, concurrent corrections and sensitive submissions cannot manufacture a usable citation', async (t) => {
  const f = await fixture(t)
  const { evidenceId } = await f.call('download_source', { url })
  assert.equal((await f.call('review_findings', { claim })).claims[0].needsReview, true)
  for (const args of [
    { relation: 'supports' },
    { relation: 'unsupported', evidenceId },
    { relation: 'gap', evidenceId },
    { relation: 'contradicts', evidenceId: 'nonexistent' },
    { relation: 'supports', evidenceId, rationale: secret },
    { relation: 'supports', evidenceId, verified: true },
    { relation: 'gap', supersedes: 'other-run' },
    { relation: 'gap', claim: ' ' },
  ]) {
    const result = await f.call('record_finding', { claim, rationale, ...args })
    assert.ok(result.error)
    assert.ok(!JSON.stringify(result).includes(secret))
  }
  assert.equal(f.state.findings.length, 0)
  const gap = await f.record('gap')
  assert.equal(await f.checkCitation(evidenceId, claim), undefined)
  const revise = () => f.record('supports', { evidenceId, supersedes: gap.finding.id })
  const both = await Promise.all([revise(), revise()])
  assert.equal(both.filter((r) => r.error).length, 1)
  assert.equal(f.state.findings.length, 2)
  assert.equal(await f.checkCitation(evidenceId, claim), undefined)
  await f.record('supports', { claim: '更正后的结论', evidenceId, supersedes: f.state.findings[1].id })
  assert.equal(await f.checkCitation(evidenceId, claim), undefined)
  assert.ok(await f.checkCitation(evidenceId, ' '))
  await f.close()
  await assert.rejects(f.record('gap'), { name: 'AbortError' })
  assert.equal(f.state.findings.length, 3)
})

test(
  'a calculation can select a refreshed download after an older snapshot disappeared',
  { skip: !process.env.HG_BWRAP_BIN && !process.env.HG_CODEX_BIN && 'Set HG_BWRAP_BIN or HG_CODEX_BIN' },
  async (t) => {
    const f = await fixture(t)
    const old = await f.call('download_source', { url })
    f.remote.text = '9'
    const fresh = await f.call('download_source', { url, refresh: true })
    await unlink(join(f.dir, 'sources', 'run-1', old.id, 'original'))
    const code = "print(sum(int(open(s['text_path']).read()) for s in sources))"
    for (const sourceIds of [[fresh.id, fresh.id], ['missing'], 'invalid']) {
      assert.ok((await f.call('analyze_python', { sourceIds, code })).error)
    }
    const result = await f.call('analyze_python', { sourceIds: [fresh.id], code })
    const calculation = f.state.evidence.find((e) => e.id === result.evidenceId)!
    assert.equal(calculation.excerpt, result.stdout)
    assert.deepEqual(calculation.sourceIds, [fresh.id])
    assert.equal((await f.check(result.evidenceId)).status, 'available')
    await unlink(join(f.dir, 'sources', 'run-1', fresh.id, 'text.txt'))
    assert.equal((await f.check(result.evidenceId)).status, 'unavailable')
    assert.equal(f.remote.calls, 2)
  },
)
