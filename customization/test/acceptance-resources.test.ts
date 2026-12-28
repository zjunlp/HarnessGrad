import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, readFile, rm, unlink } from 'node:fs/promises'
import https, { type RequestOptions } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { test, type TestContext } from 'node:test'
import type { Check, Comparison, Run } from '../contract.ts'
import type { AcceptanceProof, AcceptanceSpace } from '../src/acceptance-contract.ts'
import { conditionTitle } from '../src/acceptance-contract.ts'
import { probes } from '../src/field/probes.ts'
import { reviewedScoring } from '../src/evaluation/authoring.ts'
import { evaluateAnswers, prepareGrading } from '../src/evaluation/engine.ts'
import { diagnostics } from '../src/evaluation/diagnostics.ts'
import { digest, taskInput } from '../src/execution.ts'
import { CheckIssue } from '../src/trials.ts'
import { acceptanceResources, evaluationFile } from '../src/acceptance-resources.ts'
import type { EvaluationFile, EvaluationMethod } from '../src/acceptance-resources-contract.ts'
import { reviewerSession } from '../src/reviewer-session.ts'
import { Records } from '../src/records.ts'
import { researchReference } from '../src/research-review.ts'
import { researchInputs, researchWorkspace } from '../src/research-workspace.ts'
import { developmentFilesRevoked, resolveComparisonSource } from '../src/controls.ts'
import { bindTrialMaterials } from '../src/trial-materials.ts'
import { consoleSnapshot } from '../src/console-snapshot.ts'
import type { Runtime } from '../src/config.ts'

const native = { skip: !(process.env.HG_BWRAP_BIN || process.env.HG_CODEX_BIN) && 'Requires Bubblewrap' }
const model = { apiKey: 'fixture-credential', model: 'offline', baseUrl: 'https://example.org' }
const method = { title: 'Count records', body: 'Count one record per line.', basis: 'Tabular structure' }

type Reply = {
  id: string
  files: EvaluationFile[]
  outputFiles: string[]
  diagnosticOnly?: boolean
  outcomes?: { id: string; outcome: string }[]
  file: EvaluationFile
  method: EvaluationMethod & { tested?: number }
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
    goal: 'GA32018', goalAllowOutboundSearch: true,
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

async function temporaryDirectory(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'acceptance-research-'))
  const before = process.env.HG_CUSTOMIZATION_DIR
  process.env.HG_CUSTOMIZATION_DIR = directory
  t.after(async () => {
    if (before === undefined) delete process.env.HG_CUSTOMIZATION_DIR
    else process.env.HG_CUSTOMIZATION_DIR = before
    await rm(directory, { force: true, recursive: true })
  })
  return directory
}

test('the evaluator can ask new native queries only with a compatible route and authorized material', t => {
  const { run } = fixture(t)
  process.env.HG_CUSTOMIZATION_SEARCH_PROVIDER = 'native'
  delete process.env.HG_CUSTOMIZATION_RESEARCH
  delete process.env.HG_CUSTOMIZATION_SEARCH_API_KEY
  function capabilities(name = 'gpt-6-luna') {
    const session = acceptanceResources({
      run, space: run.acceptance!, log() {},
      request: { signal: t.signal, model: { ...model, model: name, wireApi: 'openai-responses' } },
    })
    t.after(() => session.close())
    return [session.request.hostedSearch, session.tools.some(tool => tool.name === 'download_source')]
  }
  assert.deepEqual(capabilities(), [true, true])
  assert.deepEqual(capabilities('unadapted-fixture'), [false, true])
  run.outboundPolicy = { remoteModel: true, toolNetwork: true, hostedSearch: false }
  assert.deepEqual(capabilities(), [false, true])
  run.outboundPolicy = { remoteModel: true, toolNetwork: false, hostedSearch: true }
  assert.deepEqual(capabilities(), [false, false])
  delete run.outboundPolicy
  run.sessionOutboundTainted = true
  assert.deepEqual(capabilities(), [false, false])
})

test('restricted review sessions delegate public research only to a clean runner', t => {
  const { run } = fixture(t)
  delete process.env.HG_CUSTOMIZATION_RESEARCH
  run.sessionOutboundTainted = true
  const records = new Records(':memory:')
  t.after(() => records.close())
  for (const rawSession of [undefined, async () => assert.fail('capability check only')]) {
    const host = { run, records, request: { model, signal: t.signal }, rawSession, log() {},
      session: async () => assert.fail('wrapped role must not handle public research') }
    const peer = reviewerSession(host, { kind: 'consultation', hostedSearch: true })
    const locked = acceptanceResources({ ...host, space: run.acceptance! })
    for (const current of [peer, locked]) {
      t.after(() => current.close())
      const names = current.tools.map(tool => tool.name)
      assert.equal(names.includes('run_public_research'), !!rawSession)
      assert.equal(current.request.hostedSearch, false)
      assert.equal(names.includes('search_plugins'), false)
      assert.equal(names.includes('download_source'), false)
      assert.ok(names.includes('analyze_python'))
    }
  }
})

test('consultation and locked review restore only their own research jobs and grants', native, async t => {
  const { run, open } = fixture(t)
  const consult = (run: Run) => {
    const peer = reviewerSession({ run, request: { model, signal: t.signal }, log() {} },
      { kind: 'consultation', hostedSearch: false }, new Set(['consultation-only']))
    t.after(() => peer.close())
    const call = async (name: string, args: Record<string, unknown>) =>
      await peer.tools.find(tool => tool.name === name)!.execute(args) as Reply
    return { ...peer, call }
  }
  const peer = consult(run)
  const first = await peer.call('analyze_python', { code: 'print("consultation")', background: true })
  const verify = async (session: Pick<typeof peer, 'call'>, id: string, expected: string) => {
    const { result } = await session.call('wait_research_job', { id })
    assert.ok(typeof result === 'object')
    assert.equal(result.stdout, expected + '\n')
  }
  await verify(peer, first.job.id, 'consultation')
  await peer.close()
  const review = open()
  assert.equal(review.request.reviewGrants.size, 0)
  assert.ok((await review.call('wait_research_job', { id: first.job.id })).error)
  const second = await review.call('analyze_python', { code: 'print("locked")', background: true })
  await verify(review, second.job.id, 'locked')
  await review.close()
  const saved = structuredClone(run)
  const resumedPeer = consult(saved)
  const resumedReview = open(saved)
  await verify(resumedPeer, first.job.id, 'consultation')
  await verify(resumedReview, second.job.id, 'locked')
  assert.ok((await resumedPeer.call('wait_research_job', { id: second.job.id })).error)
  assert.ok((await resumedReview.call('wait_research_job', { id: first.job.id })).error)
  assert.notEqual(saved.researchCache!.owner, saved.acceptance!.resources!.researchCache!.owner)
})

test('acceptance research honors live outbound restrictions and isolates reusable downloads', async (t) => {
  const { run, log, open } = fixture(t)
  const directory = await temporaryDirectory(t)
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
  // Credentials remain blocked on outbound search & download.
  assert.ok((await session.call('search_public_web', { query: model.apiKey })).error)
  assert.ok((await session.call('search_web', { query: model.apiKey })).error)
  assert.ok((await session.call('download_source', { url: url + '?id=fixture%2dcredential' })).error)
  // Live outbound restriction blocks requests before any network call.
  run.outboundPolicy = { remoteModel: true, toolNetwork: false, hostedSearch: false }
  assert.ok((await session.call('search_public_web', { query: 'ocean circulation' })).error)
  delete run.outboundPolicy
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
  assert.doesNotMatch(reference!, /redacted record|red-team-note|author-source/)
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

test('files and method versions remain private to one project and review workspace across a JSON resume', async (t) => {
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
    const result = await attempt({ fileIds, materials: ['trial', 'reference'] })
    assert.equal(result.stdout, '2\n')
    assert.equal(result.file.evidenceId, result.evidenceId)
    assert.equal((await session.call('read_evaluation_file', { id: result.file.id })).content, '2\n')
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
    const independent = (await constant([])).evidenceId
    assert.notEqual(independent, (await constant(fileIds)).evidenceId)
    await session.close()
    const saved = structuredClone(run)
    const resumed = open(saved)
    const inspect = () => resumed.call('check_evidence', { evidenceId: check.evidenceId })
    assert.equal((await inspect()).status, 'available')
    const withdrawn = structuredClone(saved)
    withdrawn.materialGroups = [{
      id: 'development-inputs', purpose: 'development', label: 'files',
      mandatory: false, allowOutboundSearch: false, allowDistribution: false, caseCount: 0, revokedAt: Date.now(),
    }]
    const restricted = open(withdrawn)
    assert.deepEqual((await restricted.call('list_evaluation_files')).files, [])
    assert.ok((await restricted.call('read_evaluation_file', { id: result.file.id })).error)
    assert.equal((await restricted.call('check_evidence', { evidenceId: check.evidenceId })).status, 'unavailable')
    assert.equal((await restricted.call('check_evidence', { evidenceId: independent })).status, 'available')
    resumed.state.evidence.find(e => e.id === result.evidenceId)!.excerpt = '3\n'
    assert.ok((await resumed.call('read_evaluation_file', { id: result.file.id })).error)
    assert.equal((await inspect()).status, 'unavailable')
  },
)

test('supplemental input permissions follow mixed analysis files into trials independently of matching daily bytes', native, async t => {
  await temporaryDirectory(t)
  const { run, open } = fixture(t)
  const group: NonNullable<Run['materialGroups']>[number] = {
    id: 'extra', purpose: 'development', label: 'Supplemental',
    mandatory: false, allowOutboundSearch: false, allowDistribution: false, caseCount: 1,
  }
  run.materialGroups = [group, { ...group, id: 'withdrawn', revokedAt: Date.now() }]
  run.developmentCases = ['extra', 'withdrawn'].map(groupId => ({
    groupId, id: groupId + '-case', case: {
      prompt: 'Inspect', fileTask: { inputs: { 'supplement.bin': 'AQID' }, encodings: { 'supplement.bin': 'base64' },
        outputs: { 'answer.txt': 'hidden' } },
    },
  }))
  const author = researchWorkspace({ runId: run.id, ...researchInputs(run) })
  const source = author.list().find(file => file.name === 'supplement.bin')!
  assert.equal(author.select([source.id])?.[0].content, 'AQID')
  const { call } = open()
  const files = (await call('list_evaluation_files')).files
  assert.deepEqual(files.map(f => f.name), ['sample.txt', 'sample.bin', 'supplement.bin'])
  const result = await call('analyze_python', {
    code: 'open("joined.bin","wb").write(workspace["sample.bin"]+workspace["supplement.bin"]+b"\\x00")',
    fileIds: [files[1].id, files[2].id], outputFiles: ['joined.bin'],
  })
  assert.ifError(result.error)
  const id = result.files[0].id
  const trial = bindTrialMaterials({ inputFileIds: [id] }, key => evaluationFile(run.acceptance!, key,
    file => !developmentFilesRevoked(run, file.developmentFiles)))
  assert.deepEqual(trial.raw.inputs, { 'joined.bin': 'AQIDAQIDAA==' })
  const row = { kind: 'development' as const, source: 'agent' as const, check: {
    label: 'example', purpose: 'inspect', prompt: 'Inspect', expected: 'yes', match: 'exact' as const,
    ...trial.metadata,
  } }
  assert.equal(resolveComparisonSource(run, row).usable, true)
  assert.equal(resolveComparisonSource(run, row).allowDistribution, false)
  group.revokedAt = Date.now()
  assert.equal(resolveComparisonSource(run, row).usable, false)
  assert.equal(author.select([source.id]), undefined)
  assert.ok((await call('read_evaluation_file', { id })).error)
  assert.equal((await call('check_evidence', { evidenceId: result.evidenceId })).status, 'unavailable')
  assert.deepEqual((await call('list_evaluation_files')).files.map(f => f.name), ['sample.txt', 'sample.bin'])
})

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

const reference = {
  ...method,
  kind: 'reference',
  script: `def solve(task):
    assert sorted(task) == ["inputs", "prompt"]
    assert sorted(task["inputs"]) == ["log.txt"]
    n = len(task["inputs"]["log.txt"].splitlines())
    return {"count.txt": str(n) + "\\n", "double.txt": str(n * 2)}`,
  tests: [
    { prompt: 'count', inputs: { 'log.txt': 'a' }, expected: { 'count.txt': '1\n', 'double.txt': '2' } },
    { prompt: 'count', inputs: { 'log.txt': 'a\nb' }, expected: { 'count.txt': '2\n', 'double.txt': '4' } },
  ],
}

test(
  'reference files are bound to one tested revision, prompt and input set before independent review',
  native,
  async (t) => {
    const { run, log, open } = fixture(t)
    delete run.fileTask
    run.comparisons = []
    const session = open()
    const save = (args: object) => session.call('save_evaluation_method', { ...reference, ...args })
    assert.ok((await save({ tests: [{ ...reference.tests[0], expected: {} }] })).error)
    assert.ok((await save({ script: 'def solve(task): return {"count.txt":"1","double.txt":"2"}' })).error)
    assert.ok((await save({ script: 'def solve(task): return {"../escape": "no"}' })).error)
    assert.equal(session.state.methods.length, 0)
    const { id, version } = (await save({})).method
    assert.equal((await save({ id, version, script: reference.script + '\n# revised' })).method.version, 2)
    assert.ok((await save({ id, version })).error)
    await session.close()

    const restored = JSON.parse(JSON.stringify(run)) as Run
    restored.deliveryReview = true
    restored.selectedAttempt = 1
    const { state, call } = open(restored)
    const space = restored.acceptance!
    const derive = async (content: string) => {
      const file = (await call('save_evaluation_file', { name: 'log.txt', content })).file
      const args = { id, version, prompt: 'count', fileIds: [file.id] }
      const { outputFiles, files } = await call('apply_evaluation_method', args)
      assert.deepEqual(
        files.map((f) => f.id),
        outputFiles,
      )
      assert.deepEqual(
        files.map((f) => evaluationFile(space, f.id)?.content),
        [content.split('\n').length + '\n', String(content.split('\n').length * 2)],
      )
      return { inputFiles: args.fileIds, outputFiles }
    }
    const first = await derive('one\ntwo\nthree')
    const second = await derive('one\ntwo\nthree\nfour')
    assert.equal(state.applications.length, 2)
    assert.equal(state.applications[0].version, 1)
    assert.equal(space.proofs.length, 0)
    let reviews = 0
    const [submit] = probes(
      restored,
      {
        grading: { signal: t.signal, model },
        async checkIndependent({ check }) {
          reviews++
          assert.deepEqual(check?.fileTask?.outputs, { 'count.txt': '4\n', 'double.txt': '8' })
          throw new CheckIssue('review rejected')
        },
        async execute() {
          assert.fail('an unreviewed reference cannot authorize execution')
        },
      },
      () => {},
      t.signal,
    )
    const args = {
      inputFileIds: second.inputFiles,
      outputFileIds: second.outputFiles,
      purpose: 'count rows',
      prompt: 'count',
      conditionIds: ['C2'],
    }
    for (const changes of [
      { prompt: 'other' },
      { inputFileIds: first.inputFiles },
      { inputFileIds: first.outputFiles },
      { expectedFileId: first.outputFiles[0] },
      { outputFileIds: [first.outputFiles[0], second.outputFiles[1]] },
      { outputFileIds: [second.outputFiles[0]] },
    ]) {
      const reply = (await submit.execute({ ...args, ...changes })) as { error?: string }
      assert.match(reply.error ?? '', /参考实现/)
    }
    assert.equal(reviews, 0)
    assert.match(JSON.stringify(await submit.execute(args)), /review rejected/)
    assert.equal(reviews, 1)
    assert.equal(restored.comparisons?.length, 0)
    assert.doesNotMatch(JSON.stringify(log), /def solve|double.txt|ace-file-|three/)
    assert.doesNotMatch(JSON.stringify(consoleSnapshot(restored, {} as Runtime)), /def solve|ace-file-|three/)
    state.files.find((f) => f.id === first.outputFiles[0])!.content = 'edited'
    assert.equal(evaluationFile(space, first.outputFiles[1]), undefined)
    state.methods[0].script += '\n# edited'
    assert.equal(evaluationFile(space, second.outputFiles[0]), undefined)
  },
)

const grader = {
  ...method,
  kind: 'grader',
  script: `def grade(task, answer, params):
    assert set(task) == {"inputs","prompt","criteria"}
    assert set(answer) == {"artifacts","output","extraArtifactCount"}
    ok = answer["output"] == task["prompt"]
    return {"echo":{"status":"pass" if ok else "fail","reason":"echo","evidence":"compared"}}`,
  tests: [
    { name: 'echo', prompt: 'hello', output: 'hello', expected: { echo: 'pass' } },
    { name: 'other', prompt: 'hello', output: 'changed', expected: { echo: 'fail' } },
  ],
}

test('an untested method records its source without claiming a successful self-test', async t => {
  const { open } = fixture(t)
  const { call, state } = open()
  for (const source of [grader, reference]) {
    const { tests, ...untried } = source
    const { method } = await call('save_evaluation_method', untried)
    assert.equal(method.tested, 0)
    const { id, version } = method
    assert.equal((await call('read_evaluation_method', { id, version })).method.script, source.script)
    assert.equal(state.applications.length, 0)
  }
})

test('one supplied grader control is executed and can falsify the script', native, async t => {
  const { open } = fixture(t)
  const { call } = open()
  const positive = grader.tests[0]
  const saved = await call('save_evaluation_method', { ...grader, tests: [positive] })
  assert.equal(saved.method.tested, 1)
  const mismatch = { ...positive, expected: { echo: 'fail' } }
  assert.ok((await call('save_evaluation_method', { ...grader, tests: [mismatch] })).error)
})

test(
  'a grader reference resolves to an exact, immutable script without inheriting self-tests',
  native,
  async (t) => {
    const { run, open } = fixture(t)
    delete run.fileTask
    run.deliveryReview = true
    run.selectedAttempt = 1
    run.comparisons = []
    const { call, state } = open()
    const save = (args: object) => call('save_evaluation_method', { ...grader, ...args })
    assert.ok((await save({ tests: [{ ...grader.tests[0], expected: {} }] })).error)
    assert.ok((await save({ script: grader.script.replace('if ok', 'if True') })).error)
    assert.equal(state.methods.length, 0)
    const { id, version } = (await save({})).method
    assert.equal((await save({ id, version, script: grader.script + '\n# updated' })).method.version, 2)
    let captured: Check | undefined
    let reviews = 0
    const [submit] = probes(
      run,
      {
        grading: { signal: t.signal, model },
        async checkIndependent({ check }) {
          reviews++
          captured = structuredClone(check)
          throw new CheckIssue('inspected')
        },
        async execute() {
          assert.fail('unexpected execution')
        },
      },
      () => {},
      t.signal,
    )
    const use = (ref: object) =>
      submit.execute({
        purpose: 'echo',
        prompt: 'case 2',
        conditionIds: ['C2'],
        scoring: {
          criteria: [{ id: 'echo', kind: 'python', script: 'match', requirement: 'C2' }],
          scripts: { match: ref },
        },
      }) as Promise<{ error?: string }>
    assert.equal((await use({ id, version })).error, 'inspected')
    assert.ok(captured)
    assert.equal(captured.scoring?.scripts?.match, grader.script)
    assert.deepEqual(captured.scoring?.scriptRefs?.match, { spaceId: run.acceptance!.id, id, version })
    assert.equal(captured.scoring?.tests, undefined)
    assert.equal(reviewedScoring({}, captured!).controls, undefined)
    assert.doesNotThrow(() => reviewedScoring({ controls: grader.tests.map(({ prompt, ...c }) => c) }, captured!))
    assert.match((await use({ id, version: 3 })).error ?? '', /grader/)
    assert.match((await use({ id, version, override: true })).error ?? '', /grader/)
    assert.match((await use({ id })).error ?? '', /grader/)
    const copy = await call('read_evaluation_method', { id, version })
    copy.method.tests![0].expected.echo = 'fail'
    assert.equal(state.methods[0].tests![0].expected.echo, 'pass')
    state.methods[0].script = 'tampered'
    assert.match((await use({ id, version })).error ?? '', /grader/)
    assert.equal(reviews, 1)
    assert.equal(captured.scoring?.scripts?.match, grader.script)
    assert.equal(state.diagnostics?.length ?? 0, 0)
    assert.equal(run.acceptance!.proofs.length, 0)
  },
)

async function sealed(t: TestContext, run: Run) {
  const title = conditionTitle(run.acceptance!.conditions[1])
  const row: Comparison = {
    kind: 'validation',
    source: 'agent',
    check: {
      label: 'echo',
      prompt: 'requested',
      expected: 'requested',
      match: 'exact',
      purpose: 'echo',
      scoring: { criteria: [{ id: 'literal', kind: 'text', requirement: title, expected: 'requested' }] },
    },
    review: { status: 'accept', reason: 'ok', covers: [title] },
    candidate: { output: 'incorrect', skillRead: null, durationMs: 1 },
    executionIds: { candidate: 'sealed' },
  }
  run.comparisons = [row]
  run.executionHistory = [
    {
      id: 'sealed',
      side: 'candidate',
      at: 1,
      endedAt: 2,
      status: 'completed',
      scope: 'validation',
      revision: 1,
      environment: 'fixture',
      components: 'test',
      input: taskInput(row.check),
      version: 'actor',
      task: 'echo',
      answerDigest: digest(row.candidate),
    },
  ]
  const ctx = { model, signal: t.signal, receipts: run.executionHistory }
  const { version } = await prepareGrading(row, ctx)
  ;[row.candidateVerdict] = await evaluateAnswers(row, ['candidate'], ctx)
  return { row, version }
}

test('supplemental controls check the locked evaluator and never overwrite a sealed failure', async (t) => {
  const { run, open } = fixture(t)
  const { row, version } = await sealed(t, run)
  const { call, state } = open()
  const before = structuredClone(row)
  const tests = [
    { name: 'good', output: 'requested', expected: { literal: 'pass' } },
    { name: 'bad', output: 'other', expected: { literal: 'fail' } },
  ]
  const check = (opts = {}) =>
    call('check_evaluation_controls', {
      comparison: 1,
      version,
      tests,
      positive: 1,
      negative: 2,
      criterion: 'literal',
      derivation: 'substitute one word',
      ...opts,
    })
  for (const opts of [
    { version: 'moved' },
    { criterion: 'other' },
    { tests: [] },
    { positive: 2 },
    { negative: 3 },
    { tests: [{ name: 'hidden', output: model.apiKey }] },
  ])
    assert.ok((await check(opts)).error)
  assert.equal(state.diagnostics?.length ?? 0, 0)
  assert.equal((await check()).status, 'validated')
  assert.equal((await check()).diagnosticOnly, true)
  assert.equal(state.diagnostics?.length, 1)
  assert.equal(state.diagnostics?.[0].checks[1].source, 'author')
  assert.deepEqual(state.diagnostics?.[0].checks[1].triggered, ['literal'])
  assert.equal((await check({ tests: [tests[0], { ...tests[1], output: 'requested' }] })).status, 'invalid')
  assert.deepEqual(structuredClone(row), before)
  assert.equal(row.candidateVerdict?.status, 'fail')
  assert.equal(run.acceptance!.proofs.length, 0)
  row.candidate!.output = 'tampered'
  assert.ok((await check()).error)
})

test('post-answer file edits use the locked reference and record only grader observations', async t => {
  const { run, open } = fixture(t)
  const { row } = await sealed(t, run)
  const space = run.acceptance!
  const files = { 'picks.json': '[]', 'exceptions.json': '[]', 'orders.csv': 'code\nA\n' }
  delete row.grading
  delete row.candidateVerdict
  delete row.check.scoring
  row.check.fileTask = { inputs: {}, outputs: files }
  run.executionHistory![0].input = taskInput(row.check)
  row.candidate = { output: '', artifacts: { ...files, 'orders.csv': 'code\nB\n' }, durationMs: 1, skillRead: null }
  run.executionHistory![0].answerDigest = digest(row.candidate)
  const ctx = { model, signal: t.signal, receipts: run.executionHistory }
  const { version } = await prepareGrading(row, ctx)
  ;[row.candidateVerdict] = await evaluateAnswers(row, ['candidate'], ctx)
  assert.equal(row.candidateVerdict.status, 'fail')
  const { call, state } = open()
  const prior = structuredClone(row)
  const path = 'picks.json'
  const remove = { path, remove: true }
  const empty = { path, replace: '' }
  const check = (args = {}) => call('check_evaluation_controls', {
    comparison: 1, version, changes: [remove], derivation: 'omit picks', ...args,
  })
  for (const invalid of [
    { tests: [] }, { positive: 1 }, { negative: 2 }, { changes: [] },
    { changes: [{ path: 'unknown.csv', remove: true }] }, { changes: [{ ...remove, replace: '' }] },
    { changes: [remove, remove] }, { derivation: 2 }, { criterion: '@file:' + path },
    { version: 'different' },
  ]) assert.ok((await check(invalid)).error, JSON.stringify(invalid))
  assert.equal(state.diagnostics, undefined)
  const observation = await check()
  assert.equal(observation.status, 'validated')
  assert.equal(observation.diagnosticOnly, true)
  assert.equal(Object.hasOwn(observation, 'tests'), false)
  assert.deepEqual(await check(), observation)
  const omitted = state.diagnostics![0]
  assert.equal(omitted.criterion, '@delivery')
  assert.equal(omitted.checks[1].actual['@delivery'], 'fail')
  assert.deepEqual(omitted.changes, [{ path, kind: 'missing' }])
  assert.equal(omitted.derivation, 'omit picks')
  assert.deepEqual(omitted.tests[0].artifacts, files)
  assert.deepEqual(omitted.tests[1].artifacts, { 'exceptions.json': '[]', 'orders.csv': 'code\nA\n' })
  assert.equal((await check({ changes: [empty], derivation: 'empty file' })).status, 'validated')
  assert.equal(state.diagnostics!.length, 2)
  const zero = state.diagnostics![1]
  assert.deepEqual(zero.changes, [{ path, kind: 'empty' }])
  assert.equal(zero.checks[1].actual['@delivery'], 'pass')
  assert.equal(zero.checks[1].actual['@file:picks.json'], 'fail')
  assert.equal((await call('check_evaluation_controls', {
    comparison: 1, version, changes: [{ path: 'orders.csv', replace: 'code\n"A"\n' }],
  })).status, 'validated')
  assert.deepEqual(row, prior)
  assert.equal(space.proofs.length, 0)
})

test('a grader without synthetic tests uses explicit criterion IDs when checking a real answer', native, async t => {
  const { run, open } = fixture(t)
  const { row, version: gradingVersion } = await sealed(t, run)
  const { call } = open()
  const { tests, ...untried } = grader
  const { id, version } = (await call('save_evaluation_method', untried)).method
  const args = { comparison: 1, gradingVersion, id, version }
  assert.ok((await call('apply_evaluation_method', args)).error)
  const result = await call('apply_evaluation_method', { ...args, criteria: ['echo'] })
  assert.deepEqual(result.outcomes, [{ id: 'echo', outcome: 'fail' }])
  assert.equal(result.diagnosticOnly, true)
  assert.equal(row.candidateVerdict?.status, 'fail')
})

test(
  'replaying a tested private grader reads only the locked candidate and cannot change its grade',
  native,
  async (t) => {
    const { run, open } = fixture(t)
    const { row, version: gradingVersion } = await sealed(t, run)
    const { call, state } = open()
    const script = grader.script.replace('== task["prompt"]', 'in [task["prompt"], "incorrect"]')
    const { id, version } = (await call('save_evaluation_method', { ...grader, script })).method
    const apply = (args = {}) =>
      call('apply_evaluation_method', { comparison: 1, gradingVersion, id, version, ...args })
    assert.ok((await apply({ gradingVersion: 'stale' })).error)
    assert.ok((await apply({ fileIds: [] })).error)
    const result = await apply()
    assert.deepEqual(result.outcomes, [{ id: 'echo', outcome: 'pass' }])
    assert.equal(result.diagnosticOnly, true)
    assert.equal(state.applications.at(-1)?.replay?.executionId, 'sealed')
    assert.equal(row.candidateVerdict?.status, 'fail')
    assert.equal(run.acceptance!.proofs.length, 0)
    assert.doesNotMatch(JSON.stringify(result), /incorrect|hidden|requested/)
    const repeat = structuredClone(row)
    row.repetitions = [repeat]
    assert.ok((await apply({ repeat: 1 })).error)
    repeat.executionIds = { candidate: 'repeat-1' }
    repeat.candidate!.output = 'second'
    run.executionHistory!.push({ ...run.executionHistory![0], id: 'repeat-1', answerDigest: digest(repeat.candidate) })
    ;[repeat.candidateVerdict] = await evaluateAnswers(repeat, ['candidate'], {
      signal: t.signal, model, receipts: run.executionHistory,
    })
    assert.deepEqual((await apply({repeat: 1})).outcomes, [{ id: 'echo', outcome: 'fail' }])
    assert.equal(state.applications.at(-1)?.replay?.executionId, 'repeat-1')
    assert.equal(state.applications.at(-1)?.replay?.repeat, 1)
    assert.ok((await apply({ repeat: 2 })).error)
    repeat.candidate!.output = 'tampered'
    assert.ok((await apply({ repeat: 1 })).error)
    run.executionHistory![0].status = 'interrupted'
    assert.ok((await apply()).error)
    assert.equal(state.applications.length, 2)
  },
)

test('restoring a supplemental rubric preserves untargeted findings and binds the original version', async t => {
  const { run, open } = fixture(t)
  const { row } = await sealed(t, run)
  const { state } = open()
  delete row.grading
  delete row.candidateVerdict
  delete row.check.scoring
  row.check.match = 'rubric'
  row.check.requirements = ['first', 'second']
  const calls: string[] = []
  const ctx = {
    model, signal: t.signal, receipts: run.executionHistory,
    grade: async ({ outputs }: { outputs: string[] }) => {
      const text = outputs[0]
      calls.push(text)
      if (text === 'interrupt') throw Error('offline interruption')
      const status = text === 'positive' ? 'pass' as const : 'fail' as const
      return [{
        status: 'fail' as const, reason: 'private result',
        findings: [
          { requirement: 'first', status, reason: 'private result' },
          { requirement: 'second', status: 'fail' as const, reason: 'private result' },
        ],
      }]
    },
  }
  const { version } = await prepareGrading(row, ctx)
  ;[row.candidateVerdict] = await evaluateAnswers(row, ['candidate'], ctx)
  const original = structuredClone(row.candidateVerdict)
  calls.length = 0
  const controls = (r: Run) => diagnostics({
    run: r, space: r.acceptance!, ctx, owned: () => true, unsafe: () => false, log: () => {},
  }).controls
  const request = {
    comparison: 1, version,
    tests: [
      { name: 'first', output: 'positive', expected: { Q1: 'pass' } },
      { name: 'second', output: 'interrupt', expected: { Q1: 'fail' } },
    ],
  }
  await assert.rejects(controls(run)(request), /offline interruption/)
  assert.deepEqual(calls.splice(0), ['positive', 'interrupt'])
  assert.equal(state.diagnostics, undefined)
  assert.ok(state.pendingControls)
  assert.doesNotMatch(JSON.stringify(state.pendingControls), /private|positive|interrupt|Q1|fail/)
  assert.doesNotMatch(JSON.stringify(consoleSnapshot(run, { actor: model, planner: model } as Runtime)), /pendingControls/)
  request.tests[1].output = 'negative'
  const changed = structuredClone(run)
  const replacement = changed.comparisons![0]
  replacement.check.expected += ' more'
  delete replacement.grading
  delete replacement.candidateVerdict
  const other = await prepareGrading(replacement, ctx)
  ;[replacement.candidateVerdict] = await evaluateAnswers(replacement, ['candidate'], ctx)
  calls.length = 0
  assert.notEqual(other.version, version)
  await controls(changed)({ ...request, version: other.version })
  assert.deepEqual(calls.splice(0), ['positive', 'negative'])
  const restored: Run = JSON.parse(JSON.stringify(run))
  const result = await controls(restored)(request)
  assert.deepEqual(calls, ['negative'])
  assert.equal(result.status, 'validated')
  assert.deepEqual(result.checks[0].retained, ['Q1', 'Q2'])
  assert.deepEqual(result.checks[0].triggered, ['Q2'])
  assert.equal(restored.acceptance!.resources!.pendingControls, undefined)
  assert.deepEqual(restored.comparisons![0].candidateVerdict, original)
})
