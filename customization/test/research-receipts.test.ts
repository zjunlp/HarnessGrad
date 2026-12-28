import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm, unlink, writeFile } from 'node:fs/promises'
import https, { type RequestOptions } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Readable } from 'node:stream'
import { test, type TestContext } from 'node:test'
import type { ResearchEvidence, Run, Source } from '../contract.ts'
import { api } from '../src/api.ts'
import { Workflow } from '../src/workflow.ts'
import { describeTaskInputs, researchInputs, researchWorkspace } from '../src/research-workspace.ts'
import { makeEngines, makeRuntime } from './workflow-fixture.ts'
import type { Engines } from '../src/experiment.ts'
import { Records } from '../src/records.ts'
import { researchReceipts } from '../src/research-receipts.ts'
import { researchEvidence } from '../src/research-evidence.ts'
import { researchFindings } from '../src/research-findings.ts'
import { researchSession } from '../src/research.ts'
import { CheckIssue, trials } from '../src/trials.ts'
import { createTask as deriveTask, reviewTask as inspectTask } from '../src/task-review.ts'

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

test('a lost attachment cannot replace a valid empty file or block other authorized originals', async t => {
  const { dir, run, call } = await fixture(t)
  const { id } = await call('download_source', { url })
  const { evidenceId } = await call('read_source', { id, offset })
  const path = join(dir, 'customization.sqlite')
  const missing = 'sample 1\n'.repeat(2000)
  const kept = 'sample 2\n'.repeat(2000)
  const initial = new Records(path)
  initial.put({
    ...run, mode: 'offline', stage: 'unchanged', actor: 'fixture', planner: 'fixture', harnessVersion: 'fixture',
    title: 'test', goal: 'test', createdAt: 0, updatedAt: 0, activities: [],
    fileTask: { inputs: { 'a/b.txt': missing, 'kept.txt': kept, 'empty.txt': '' }, outputs: {} },
  })
  const workspace = (saved: Run) => researchWorkspace({ runId: saved.id, ...researchInputs(saved) })
  const entries = workspace(initial.get(run.id)!).list()
  const ref = (name: string) => entries.find(file => file.name === name)!.id
  initial.close()
  const db = new DatabaseSync(path)
  assert.equal(db.prepare('DELETE FROM run_files WHERE bytes=?').run(Buffer.from(JSON.stringify(missing))).changes, 1)
  db.close()

  const records = new Records(path)
  const flow = new Workflow(makeRuntime(), records, makeEngines())
  const app = api(flow)
  t.after(async () => { await app.close(); await flow.close(); records.close() })
  const saved = records.get(run.id)!
  const files = workspace(saved)
  const description = describeTaskInputs(run.id, saved.fileTask!, { groupId: 'development-inputs' })
  assert.partialDeepStrictEqual(description.inputs['a/b.txt'], { unavailable: true })
  assert.equal(description.inputs['kept.txt'], kept)
  assert.equal(description.inputs['empty.txt'], '')
  assert.equal(files.select([ref('a/b.txt')]), undefined)
  assert.deepEqual(files.select([ref('kept.txt'), ref('empty.txt')])?.map(file => file.content), [kept, ''])
  const endpoint = '/api/customization/runs/' + run.id
  const readRun = async () => {
    const response = await app.inject(endpoint)
    assert.equal(response.statusCode, 200)
    return response.json<Run>()
  }
  const view = await readRun()
  assert.deepEqual(view.unavailableFiles, ['/fileTask/inputs/a~1b.txt'])
  assert.deepEqual(view.fileTask?.inputs, { 'kept.txt': kept, 'empty.txt': '' })
  assert.equal((await app.inject(endpoint + '/sources/' + id)).body, body)
  assert.deepEqual((await app.inject(endpoint + '/passages/' + evidenceId)).json(), { text: body.slice(heading.length) })

  saved.materialGroups = [{ id: 'development-inputs', label: 'fixture', purpose: 'development',
    mandatory: false, allowOutboundSearch: false, allowDistribution: false, caseCount: 1, revokedAt: 10 }]
  records.put(saved)
  const restricted = await readRun()
  assert.equal(restricted.fileTask, undefined)
  assert.equal(restricted.unavailableFiles, undefined)
  assert.equal(workspace(records.get(run.id)!).select([ref('kept.txt')]), undefined)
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

test('task authoring and review receive the passage without host receipt metadata while direct submissions bypass reviewTask', async (t) => {
  const { run, call } = await fixture(t)
  const { id } = await call('download_source', { url })
  const { evidenceId } = await call('read_source', { id, offset })
  const baseState: Run = {
    ...run,
    mode: 'offline',
    stage: 'planning',
    planner: 'fixture',
    actor: 'fixture',
    harnessVersion: 'fixture',
    title: '潮位',
    goal: '报告观测值',
    trial: '本次观测潮位为多少米？',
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

  // Direct user submission with prompt + expected does not force reviewTask.
  const directState: Run = { ...baseState, expected: '五米' }
  const directTasks = trials(
    directState,
    undefined,
    records,
    { reviewTask: async () => assert.fail('direct submission should not force reviewTask') } as unknown as Engines,
    request,
    () => {},
  )
  const direct = await directTasks.trial([evidenceId])
  assert.equal(direct.source, 'user')
  assert.deepEqual(direct.check.trialMaterials, { evidenceIds: [evidenceId] })
  assert.equal(direct.check.expected, '五米')

  // Delegated development authoring receives the passage via research without host receipt metadata.
  const authoredState: Run = structuredClone(baseState)
  const designChecks: Engines['designChecks'] = async ({ research }) => {
    assert.ok(research && research.includes(evidenceId))
    assert.ok(research.includes('采样'.repeat(200)))
    assert.doesNotMatch(research, /receipt|runId|run-1/)
    return {
      development: {
        label: '潮位',
        purpose: '核对观测值',
        prompt: authoredState.trial!,
        expected: '五米',
        match: 'exact',
      },
      criteria: ['核对潮位'],
    }
  }
  const createTask: Engines['createTask'] = async ({ reference, research }) => {
    assert.ok(research?.includes(evidenceId))
    assert.ok(reference && reference.includes(evidenceId))
    assert.ok(reference.includes('采样'.repeat(200)))
    assert.doesNotMatch(reference, /receipt|runId|run-1/)
    return {
      label: '独立潮位',
      purpose: '独立核对观测值',
      prompt: '独立观测潮位为多少米？',
      expected: '五米',
      match: 'exact',
    }
  }
  const reviewTask: Engines['reviewTask'] = async ({ reference, reviewLibrary }) => {
    assert.ok(reviewLibrary?.size)
    const reader = reviewLibrary.reader((source, text) => ({ source, text }))
    assert.match(JSON.stringify(await reader.execute({ evidenceId, offset: 0, length: Buffer.byteLength(heading) })), /观测记录/)
    assert.ok(reference && reference.includes(evidenceId))
    assert.ok(reference.includes('采样'.repeat(200)))
    assert.doesNotMatch(reference, /receipt|runId|run-1/)
    return { status: 'accept', reason: 'fixture' }
  }
  const tasks = trials(
    authoredState,
    undefined,
    records,
    { designChecks, createTask, reviewTask } as Engines,
    request,
    () => {},
  )
  const developed = await tasks.trial([evidenceId])
  assert.equal(developed.check.expected, '五米')
  const reviewed = await tasks.checkIndependent({
    reviewDraft: true, purpose: '独立核对潮位',
    prior: [developed.check],
    draft: { evidenceIds: [evidenceId] },
    requirements: ['报告观测值'],
  })
  assert.equal(reviewed.review?.status, 'accept')
  assert.deepEqual(reviewed.review?.sourceEvidenceIds, [evidenceId])
  assert.equal((await researchReceipts(authoredState, t.signal)).length, 2)
})

test('reading and correcting a source never silently selects it for public or independent reviews', async t => {
  const sources = [
    { url: 'https://doi.org/10.1234/a', title: 'Bulletin', excerpt: 'Rate 5%.' },
    { url: 'https://doi.org/10.1234/b', title: 'Correction', excerpt: 'Rate 9%.' },
  ]
  const log = researchEvidence({})
  for (const source of sources) log.record('fetch_source', {}, source, sources)
  const [old, correction] = log.records
  const state: Run = {
    id: 'review-scope', mode: 'offline', stage: 'planning', policy: 'independent',
    actor: 'fixture', planner: 'fixture', harnessVersion: 'fixture', activities: [],
    createdAt: 0, updatedAt: 0, goal: '计算费用', title: '费用', trial: '第一组费用',
    sources, evidence: log.records, findings: [],
  }
  const review = researchFindings({ signal: t.signal, sources, evidence: state.evidence!,
    onFinding: item => state.findings!.push(item) })
  const record = review.tools.find(t => t.name === 'record_finding')!
  const claim = 'historical-author-conclusion'
  const finding = { claim, relation: 'supports', evidenceId: old.id, rationale: 'author-only-reason' }
  await record.execute(finding)
  await record.execute({ ...finding, claim: 'revised-author-conclusion', evidenceId: correction.id,
    supersedes: state.findings![0].id })
  assert.equal(await review.checkCitation(old.id, claim), undefined)
  const trialResearch: (string | undefined)[] = []
  const designChecks: Engines['designChecks'] = async input => {
    trialResearch.push(input.research)
    return {
      development: { label: '费用', purpose: '核对', prompt: '第一组费用', expected: '9', match: 'exact' },
      criteria: ['核对费用'],
    }
  }
  const references: (string | undefined)[] = []
  let seq = 0
  const createTaskForReview: Engines['createTask'] = async () => ({
    label: '费用验收', purpose: '核对', prompt: '第二组费用 ' + (++seq), expected: '18', match: 'exact',
  })
  const reviewTask: Engines['reviewTask'] = async input => {
    references.push(input.reference)
    return { status: 'accept', reason: 'synthetic' }
  }
  const records = new Records(':memory:')
  t.after(() => records.close())
  const request = { model: { model: 'fixture', baseUrl: 'https://fixture.invalid', apiKey: 'fixture' }, signal: t.signal }
  const tasks = trials(
    state,
    undefined,
    records,
    { designChecks, createTask: createTaskForReview, reviewTask } as Engines,
    request,
    () => {},
  )
  await tasks.trial()
  const cited = await tasks.trial([correction.id])
  assert.deepEqual(cited.check.trialMaterials, { evidenceIds: [correction.id] })
  await tasks.trial([])
  await tasks.trial([old.id, correction.id])
  assert.equal(trialResearch[0], undefined)
  assert.match(trialResearch[1]!, /Rate 9%/)
  assert.doesNotMatch(trialResearch[1]!, /Rate 5%/)
  assert.equal(trialResearch[2], undefined)
  assert.match(trialResearch[3]!, /"corrected":true/)
  assert.match(trialResearch[3]!, /revised-author-conclusion/)
  assert.match(trialResearch[3]!, /author-only-reason/)
  await assert.rejects(tasks.trial([correction.id, 'unknown']), /资料不可用/)
  assert.equal(trialResearch.length, 4)

  const checkCase = (evidenceIds?: string[]) =>
    tasks.checkIndependent({
      reviewDraft: true, purpose: '核对费用',
      prior: [],
      draft: evidenceIds === undefined ? {} : { evidenceIds },
      requirements: ['计算费用'],
    })
  const omitted = await checkCase()
  const selected = await checkCase([correction.id])
  const none = await checkCase([])
  const historical = await checkCase([old.id, correction.id])
  assert.deepEqual([omitted, selected, none, historical].map(r => r.review?.sourceEvidenceIds),
    [undefined, [correction.id], [], [old.id, correction.id]])
  assert.equal(references[0], undefined)
  assert.match(references[1]!, /Rate 9%/)
  assert.doesNotMatch(references[1]!, /Rate 5%/)
  assert.equal(references[2], undefined)
  assert.match(references[3]!, /"corrected":true/)
  assert.match(references[3]!, /revised-author-conclusion/)
  assert.match(references[3]!, /author-only-reason/)
  await assert.rejects(checkCase([correction.id, 'unknown']), /资料不可用/)
  assert.equal(references.length, 4)

  const context = { provenance: { source: 'fee schedule' }, conditions: ['billing date'], doubts: ['tax included?'] }
  const criterionEvidence = [{ criterion: 'Q1', evidenceIds: [correction.id] }]
  const inspected: string[] = []
  const independent = trials(state, undefined, records, {
    createTask: input => deriveTask(input, async ({ context: request, tool, aids }) => {
      inspected.push(tool.name)
      assert.partialDeepStrictEqual(request, { ...context, purpose: '费用复核' })
      assert.match(JSON.stringify(request), /revised-author-conclusion/)
      assert.match(JSON.stringify(request), /author-only-reason/)
      assert.equal(aids, undefined)
      return { check: { label: 'fee', purpose: '费用复核', expected: '18', match: 'rubric' }, criterionEvidence }
    }),
    reviewTask: input => inspectTask(input, async ({ context: request, tool }) => {
      inspected.push(tool.name)
      assert.partialDeepStrictEqual(request, { ...context, trialMaterials: { criterionEvidence } })
      return { issues: [] }
    }),
  } as Engines, request, () => {})
  const derived = await independent.checkIndependent({
    purpose: '费用复核', input: { prompt: '费用是多少？' }, context, prior: [], requirements: [],
    draft: { evidenceIds: [correction.id] }, reviewDraft: true,
  })
  assert.deepEqual(inspected, ['submit_task', 'submit_task_review'])
  assert.deepEqual(derived.check.trialMaterials, { evidenceIds: [correction.id], criterionEvidence })

  const observed: boolean[] = []
  const createTask: Engines['createTask'] = async input => {
    observed.push(!!input.reference?.includes('Rate 9%'))
    throw new CheckIssue('Synthetic retry')
  }
  const failed = trials(state, undefined, records, { createTask } as Engines, request, () => {})
  for (const ids of [[correction.id], undefined, [correction.id], []]) {
    await assert.rejects(failed.probe('same purpose', [], { prompt: 'input ' + observed.length }, ids), /Synthetic retry/)
  }
  assert.deepEqual(observed, [true, false, true, false])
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
