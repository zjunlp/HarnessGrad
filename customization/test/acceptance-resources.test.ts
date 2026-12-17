import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, readFile, rm, unlink } from 'node:fs/promises'
import https, { type RequestOptions } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { test, type TestContext } from 'node:test'
import type { Run } from '../contract.ts'
import type { AcceptanceProof, AcceptanceSpace } from '../src/acceptance-contract.ts'
import { acceptanceResources, evaluationFile } from '../src/acceptance-resources.ts'
import type { EvaluationFile, EvaluationMethod } from '../src/acceptance-resources-contract.ts'
import { researchReference } from '../src/research-review.ts'
import { consoleSnapshot } from '../src/console-snapshot.ts'
import type { Runtime } from '../src/config.ts'

const native = { skip: !(process.env.HG_BWRAP_BIN || process.env.HG_CODEX_BIN) && 'Requires Bubblewrap' }
const model = { apiKey: 'fixture-credential', model: 'offline', baseUrl: 'https://example.org' }
const method = { title: 'Count records', body: 'Count one record per line.', basis: 'Tabular structure' }

type Reply = {
  id: string
  files: EvaluationFile[]
  file: EvaluationFile
  method: EvaluationMethod
  result: string | Reply
  status: string
  evidenceId: string
  error?: string
  stdout?: string
  content?: string
  job: { id: string }
  proof?: AcceptanceProof
}

function fixture(t: TestContext) {
  for (const [key, value] of Object.entries({
    HG_CUSTOMIZATION_RESEARCH: 'off',
    HG_CUSTOMIZATION_SEARCH_PROVIDER: 'brave',
    HG_CUSTOMIZATION_SEARCH_API_KEY: 'fake-search-credential',
    HG_CUSTOMIZATION_WEB_PROXY: '',
  })) {
    const previous = process.env[key]
    process.env[key] = value
    t.after(() => {
      if (previous === undefined) delete process.env[key]
      else process.env[key] = previous
    })
  }
  const run: Run = {
    id: 'run',
    projectId: 'project',
    title: 'fixture',
    goal: 'GA32018',
    reference: 'reference',
    trial: 'trial',
    stage: 'validating',
    planner: 'fixture',
    actor: 'fixture',
    mode: 'offline',
    activities: [],
    harnessVersion: '1',
    createdAt: 0,
    updatedAt: 0,
    validation: { prompt: 'Case ID 4096', expected: 'hidden-answer' },
    sources: [
      { id: 'author-source', title: 'private author', url: 'https://example.org', excerpt: 'private notes' },
    ],
    evidence: [{ id: 'author-evidence', kind: 'analysis', at: 0, title: 'draft', excerpt: 'draft' }],
    fileTask: {
      inputs: { 'sample.txt': 'Line one\nLine two\n', 'sample.bin': 'AQID' },
      encodings: { 'sample.bin': 'base64' },
      outputs: { 'key.txt': 'hidden-file' },
    },
    acceptance: {
      id: 'audit',
      candidate: 1,
      startedAt: 0,
      updatedAt: 0,
      status: 'running',
      notes: ['red-team-note'],
      conditions: [
        {
          id: 'C1',
          kind: 'source',
          requirement: 'Field data',
          description: 'Check origin',
          method: 'Inspect',
          status: 'missing',
        },
        {
          id: 'C2',
          kind: 'behavior',
          requirement: 'Output data',
          description: 'Measure',
          method: 'Trial',
          status: 'missing',
        },
      ],
      proofs: [],
      cases: [
        { id: 'draft', purpose: 'missing input', conditionIds: [], draft: { input: { prompt: 'QF76543' } } },
      ],
    },
  }
  const log: string[] = []
  function open(saved = run, space: AcceptanceSpace = saved.acceptance!) {
    const session = acceptanceResources({
      run: saved,
      space,
      request: { signal: t.signal, model },
      log: (line) => log.push(line),
    })
    t.after(() => session.close())
    const call = async (name: string, args: Record<string, unknown> = {}) =>
      (await session.tools.find((t) => t.name === name)!.execute(args)) as Reply
    return { ...session, call, state: space.resources! }
  }
  return { run, log, open }
}

test('acceptance research checks live private material before any request and isolates reusable downloads', async (t) => {
  const { run, log, open } = fixture(t)
  const directory = await mkdtemp(join(tmpdir(), 'acceptance-research-'))
  const before = process.env.HG_CUSTOMIZATION_DIR
  process.env.HG_CUSTOMIZATION_DIR = directory
  t.after(async () => {
    if (before === undefined) delete process.env.HG_CUSTOMIZATION_DIR
    else process.env.HG_CUSTOMIZATION_DIR = before
    await rm(directory, { force: true, recursive: true })
  })
  process.env.HG_CUSTOMIZATION_RESEARCH = ''
  const calls: RequestOptions[] = []
  const url = 'https://papers.example.org/reading.txt'
  t.mock.method(https, 'get', (request: RequestOptions, respond: Function) => {
    calls.push(request)
    const search = request.hostname === 'api.search.brave.com'
    const body = search
      ? JSON.stringify({ web: { results: [{ url, title: 'Field report' }] } })
      : 'public observation'
    queueMicrotask(() =>
      respond(
        Object.assign(Readable.from([Buffer.from(body)]), {
          statusCode: 200,
          headers: { 'content-type': search ? 'application/json' : 'text/plain' },
        }),
      ),
    )
    return new EventEmitter()
  })
  const session = open()
  await session.call('save_evaluation_file', { name: 'notes.txt', content: 'redacted record' })
  for (const query of [
    'redacted record',
    'red-team-note',
    'QF76543',
    'GA32018',
    'hidden-answer',
    'hidden-file',
    model.apiKey,
  ]) {
    assert.ok((await session.call('search_public_web', { query })).error)
    assert.ok((await session.call('search_web', { query })).error)
  }
  assert.ok((await session.call('download_source', { url: url + '?id=QF%37%36%35%34%33' })).error)
  assert.ok((await session.call('download_source', { url: url + '?id=fixture%2dcredential' })).error)
  assert.ok((await session.call('read_source', { id: 'author-source' })).error)
  assert.equal(
    (await session.call('check_evidence', { evidenceId: 'author-evidence' })).status,
    'unavailable',
  )
  assert.equal(calls.length, 0)
  assert.match(
    JSON.stringify(await session.call('search_public_web', { query: 'ocean circulation' })),
    /Field report/,
  )
  const doc = await session.call('download_source', { url })
  assert.match(doc.id, /^ace-/)
  assert.match(doc.evidenceId, /^ace-/)
  assert.equal((await session.call('download_source', { url })).id, doc.id)
  const receipt = await session.call('read_source', { id: doc.id })
  const selected = [receipt.evidenceId]
  assert.equal(await researchReference(run, t.signal, true), undefined)
  assert.equal(await researchReference(run, t.signal, false), undefined)
  await assert.rejects(researchReference(run, t.signal, false, selected))
  const another = structuredClone(run)
  another.acceptance!.id = 'elsewhere'
  await assert.rejects(researchReference(another, t.signal, true, selected))
  const reference = await researchReference(run, t.signal, true, selected)
  assert.match(reference!, /public observation/)
  assert.doesNotMatch(reference!, /hidden-answer|redacted record|red-team-note|author-source/)
  run.researchCache = { owner: run.id, results: [{
    job: { id: 'done', tool: 'analyze_python', status: 'done', startedAt: 0 },
    result: { stdout: 'fixture-stdout-marker' },
  }] }
  const snapshot = consoleSnapshot(run, {} as Runtime)
  assert.doesNotMatch(JSON.stringify(snapshot), /public observation|fixture-stdout-marker|researchCache|ace-/)
  const inspect = (conditionIds: string[]) =>
    session.call('check_evidence', { evidenceId: receipt.evidenceId, conditionIds })
  for (const ids of [[], ['other'], ['C1', 'C1']]) assert.ok((await inspect(ids)).error)
  assert.equal(run.acceptance!.proofs.length, 0)
  const { proof } = await inspect(['C1', 'C2'])
  assert.equal(proof?.kind, 'check_evidence')
  assert.equal(proof?.status, 'uncertain')
  assert.deepEqual(proof?.conditionIds, ['C1', 'C2'])
  assert.equal(proof?.id, run.acceptance!.proofs[0].id)
  assert.match(proof!.summary, /核对下载原件/)
  assert.doesNotMatch(proof!.summary, /reading|observation/)
  assert.match(run.acceptance!.proofs[0].detail!, /public observation/)
  assert.doesNotMatch(run.acceptance!.proofs[0].detail!, /sha256/i)
  assert.deepEqual((await inspect(['C1', 'C2'])).proof, proof)
  assert.equal(run.acceptance!.proofs.length, 1)
  await session.call('record_finding', {
    claim: 'Observation exists',
    relation: 'supports',
    rationale: 'See text',
    evidenceId: receipt.evidenceId,
  })
  assert.match(session.state.findings[0].id, /^ace-/)
  assert.equal(run.sources?.length, 1)
  assert.equal(run.evidence?.length, 1)
  assert.equal(run.findings, undefined)
  const original = join(directory, 'sources', 'acceptance-run-audit', doc.id, 'original')
  assert.equal(await readFile(original, 'utf8'), 'public observation')
  assert.doesNotMatch(JSON.stringify(log), /reading|observation|redacted|hidden|QF76543/)
  await session.close()
  process.env.HG_CUSTOMIZATION_RESEARCH = 'off'
  const resumed = open(JSON.parse(JSON.stringify(run)))
  assert.ok(!resumed.tools.some((t) => t.name.startsWith('search_')))
  const check = () => resumed.call('check_evidence', { evidenceId: receipt.evidenceId, conditionIds: ['C1', 'C2'] })
  const review = await check()
  assert.equal(review.status, 'available')
  assert.deepEqual(review.proof, proof)
  assert.equal(log.filter((line) => line.includes('独立来源的核对范围')).length, 1)
  await unlink(original)
  const missing = await check()
  assert.equal(missing.status, 'unavailable')
  assert.equal(missing.proof, undefined)
  assert.equal(calls.length, 2)
})

test('files and method versions remain private to one project and round across a JSON resume', async (t) => {
  const { run, open, log } = fixture(t)
  const session = open()
  assert.doesNotMatch(JSON.stringify(session.context), /Line one|AQID|hidden|red-team|QF76543/)
  for (const name of ['../escape', '/tmp/check', 'nested/.hidden', 'constructor', '..\\host']) {
    assert.ok((await session.call('save_evaluation_file', { name, content: 'sample' })).error)
  }
  const initial = await session.call('save_evaluation_file', { name: 'notes.md', content: 'first pass' })
  const latest = await session.call('save_evaluation_file', { name: 'notes.md', content: 'corrected' })
  const empty = await session.call('save_evaluation_file', { name: 'empty.csv', content: '' })
  assert.equal(evaluationFile(run.acceptance!, empty.file.id)?.content, '')
  assert.notEqual(initial.file.id, latest.file.id)
  assert.equal(evaluationFile(run.acceptance!, initial.file.id)?.content, 'first pass')
  assert.ok((await session.call('save_evaluation_method', { ...method, script: model.apiKey })).error)
  const { id, version } = (await session.call('save_evaluation_method', method)).method
  const revise = () =>
    session.call('save_evaluation_method', { ...method, id, version, body: 'Exclude blank lines' })
  assert.equal((await revise()).method.version, 2)
  assert.ok((await revise()).error)
  assert.equal((await session.call('apply_evaluation_method', { id, version })).result, 'referenced')
  assert.equal(session.state.applications.length, 1)
  assert.equal(session.state.evidence.length, 0)
  await session.close()
  await assert.rejects(revise(), { name: 'AbortError' })
  const saved = JSON.parse(JSON.stringify(run)) as Run
  const resumed = open(saved)
  assert.equal((await resumed.call('read_evaluation_method', { id, version })).method.body, method.body)
  assert.equal((await resumed.call('read_evaluation_file', { id: latest.file.id })).content, 'corrected')
  assert.throws(() => open({ ...saved, projectId: 'other' }), /验收工作区/)
  assert.throws(() => open(saved, { ...saved.acceptance!, id: 'other' }), /验收工作区/)
  const fresh = open(saved, { ...saved.acceptance!, id: 'other', resources: undefined })
  assert.ok((await fresh.call('read_evaluation_method', { id, version })).error)
  assert.ok((await fresh.call('read_evaluation_file', { id: latest.file.id })).error)
  assert.doesNotMatch(JSON.stringify(log), /blank|corrected|first pass|Count records/)
})

test(
  'a private method receives only selected files and binds the exact saved stdout to its evidence',
  native,
  async (t) => {
    const { run, open } = fixture(t)
    const session = open()
    const files = (await session.call('list_evaluation_files')).files
    assert.deepEqual(
      files.map((f) => f.name),
      ['sample.txt', 'sample.bin'],
    )
    const fileIds = files.map((f) => f.id)
    const script = [
      'assert sorted(workspace)==["sample.bin", "sample.txt"]',
      'assert sources==[] and trial=="trial" and reference=="reference"',
      'assert workspace["sample.bin"] == bytes([1,2,3])',
      'print(len(workspace["sample.txt"].splitlines()))',
    ].join('\n')
    const { id, version } = (await session.call('save_evaluation_method', { ...method, script })).method
    const attempt = (options: object) =>
      session.call('apply_evaluation_method', { id, version, saveAs: 'result.txt', ...options })
    assert.ok((await attempt({ fileIds: ['unknown'] })).error)
    assert.ok((await attempt({ fileIds: [fileIds[0], fileIds[0]] })).error)
    assert.ok((await attempt({ sourceIds: ['author-source'] })).error)
    assert.equal(session.state.evidence.length, 0)
    const result = await attempt({ fileIds })
    assert.equal(result.stdout, '2\n')
    assert.equal(result.file.evidenceId, result.evidenceId)
    assert.equal(evaluationFile(run.acceptance!, result.file.id)?.content, '2\n')
    assert.equal(session.state.evidence[0].excerpt, '2\n')
    const unsupported = await session.call('check_evidence', {
      evidenceId: result.evidenceId,
      conditionIds: ['C1'],
    })
    assert.ok(unsupported.error)
    assert.equal(run.acceptance!.proofs.length, 0)
    assert.deepEqual(session.state.evidence[0].fileIds, fileIds)
    assert.equal(session.state.applications.at(-1)?.evidenceId, result.evidenceId)
    const check = await session.call('analyze_python', {
      code: 'print(workspace["result.txt"].strip())',
      fileIds: [result.file.id],
    })
    assert.equal(check.stdout, '2\n')
    const constant = (ids: string[]) => session.call('analyze_python', { code: 'print(1)', fileIds: ids })
    assert.notEqual((await constant([])).evidenceId, (await constant(fileIds)).evidenceId)
    await session.close()
    const saved = structuredClone(run)
    const resumed = open(saved)
    const inspect = () => resumed.call('check_evidence', { evidenceId: check.evidenceId })
    assert.equal((await inspect()).status, 'available')
    resumed.state.files.find((f) => f.id === result.file.id)!.content = '3\n'
    assert.equal(evaluationFile(saved.acceptance!, result.file.id), undefined)
    assert.equal((await inspect()).status, 'unavailable')
  },
)

test('invalid UTF-8, failed or cancelled analyses never publish a usable output', native, async (t) => {
  const { open } = fixture(t)
  const session = open()
  const compute = (code: string, background = false) =>
    session.call('analyze_python', { code, saveAs: 'out.txt', background })
  for (const code of [
    'import sys\nsys.stdout.buffer.write(bytes([65,226]))',
    'print(1)\nraise Exception()',
    'pass',
  ]) {
    assert.ok((await compute(code)).error)
  }
  const pending = await compute('import time\ntime.sleep(60)', true)
  assert.match(pending.job.id, /^ace-/)
  await session.close()
  assert.equal(session.state.jobs.at(-1)?.status, 'cancelled')
  assert.equal(session.state.evidence.length, 0)
  assert.equal(session.state.files.length, 2)
})

test(
  'background output retains a UTF-8 BOM and final whitespace and must match its receipt',
  native,
  async (t) => {
    const { open, run } = fixture(t)
    const session = open()
    const { job } = await session.call('analyze_python', {
      code: 'print(chr(65279) + " data ")',
      background: true,
      saveAs: 'report.txt',
    })
    const { result } = await session.call('wait_research_job', { id: job.id })
    assert.ok(typeof result === 'object')
    assert.equal(evaluationFile(run.acceptance!, result.file.id)?.content, '\ufeff data \n')
    session.state.evidence[0].excerpt = 'data'
    assert.equal(evaluationFile(run.acceptance!, result.file.id), undefined)
  },
)
