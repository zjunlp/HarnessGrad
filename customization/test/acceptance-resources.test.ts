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
import { caseTools } from '../src/acceptance-cases.ts'
import { attachScoring } from '../src/case-revisions.ts'
import { reviewedScoring } from '../src/evaluation/authoring.ts'
import { evaluateAnswers, prepareGrading } from '../src/evaluation/engine.ts'
import { diagnostics } from '../src/evaluation/diagnostics.ts'
import { digest } from '../src/execution.ts'
import { CheckIssue } from '../src/trials.ts'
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
  outputFiles: string[]
  diagnosticOnly?: boolean
  outcomes?: { id: string; outcome: string }[]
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
    assert.ok((await save({ tests: [reference.tests[0], reference.tests[0]] })).error)
    assert.ok((await save({ script: 'def solve(task): return {"count.txt":"1","double.txt":"2"}' })).error)
    assert.ok((await save({ script: 'def solve(task): return {"../escape": "no"}' })).error)
    assert.equal(session.state.methods.length, 0)
    const { id, version } = (await save({})).method
    assert.equal((await save({ id, version, script: reference.script + '\n# revised' })).method.version, 2)
    assert.ok((await save({ id, version })).error)
    await session.close()

    const restored = JSON.parse(JSON.stringify(run)) as Run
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
    const [submit] = caseTools(
      restored,
      space,
      {
        async checkIndependent({ check }) {
          reviews++
          assert.deepEqual(check?.fileTask?.outputs, { 'count.txt': '4\n', 'double.txt': '8' })
          throw new CheckIssue('review rejected')
        },
        async execute() {
          assert.fail('an unreviewed reference cannot authorize execution')
        },
      },
      t.signal,
      () => {},
      model.apiKey,
    )
    const args = { ...second, purpose: 'count rows', prompt: 'count', conditionIds: ['C2'] }
    for (const changes of [
      { prompt: 'other' },
      { inputFiles: first.inputFiles },
      { inputFiles: first.outputFiles },
      { expectedFile: first.outputFiles[0] },
      { outputFiles: [first.outputFiles[0], second.outputFiles[1]] },
      { outputFiles: [second.outputFiles[0]] },
    ])
      await assert.rejects(submit.execute({ ...args, ...changes }), /参考实现/)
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

test(
  'a grader reference resolves to an exact, immutable script without inheriting self-tests',
  native,
  async (t) => {
    const { run, open } = fixture(t)
    const { call, state } = open()
    const save = (args: object) => call('save_evaluation_method', { ...grader, ...args })
    assert.ok((await save({ tests: [grader.tests[0]] })).error)
    assert.ok((await save({ script: grader.script.replace('if ok', 'if True') })).error)
    assert.equal(state.methods.length, 0)
    const { id, version } = (await save({})).method
    assert.equal((await save({ id, version, script: grader.script + '\n# updated' })).method.version, 2)
    const check: Check = {
      label: 'echo',
      prompt: 'case 2',
      expected: 'echo',
      match: 'rubric',
      purpose: 'echo',
    }
    const use = (ref: object) =>
      attachScoring(
        check,
        {
          criteria: [{ id: 'echo', kind: 'python', script: 'match', requirement: 'C2' }],
          scripts: { match: ref },
        },
        run.acceptance!,
      )
    assert.equal(use({ id, version }), undefined)
    assert.equal(check.scoring?.scripts?.match, grader.script)
    assert.equal(check.scoring?.tests, undefined)
    assert.throws(() => reviewedScoring({}, check), /缺少预期/)
    assert.doesNotThrow(() => reviewedScoring({ controls: grader.tests.map(({ prompt, ...c }) => c) }, check))
    assert.ok(use({ id, version: 3 })?.error)
    assert.ok(use({ id, version, override: true })?.error)
    assert.ok(use({ id })?.error)
    const copy = await call('read_evaluation_method', { id, version })
    copy.method.tests![0].expected.echo = 'fail'
    assert.equal(state.methods[0].tests![0].expected.echo, 'pass')
    state.methods[0].script = 'tampered'
    assert.ok(use({ id, version })?.error)
    assert.equal(check.scoring?.scripts?.match, grader.script)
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
      input: 'test',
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
  run.acceptance!.risks = [
    {
      id: 'H1',
      scope: 'isolated',
      purpose: 'required',
      hypothesis: 'wrong literal',
      conditionId: 'C2',
    },
  ]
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
      riskId: 'H1',
      positive: 1,
      negative: 2,
      criterion: 'literal',
      derivation: 'substitute one word',
      ...opts,
    })
  for (const opts of [
    { version: 'moved' },
    { riskId: 'other' },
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
  run.acceptance!.status = 'preparing'
  assert.ok((await check()).error)
  run.acceptance!.status = 'running'
  row.reassessment = { outcome: 'unresolved', reason: 'appeal' }
  assert.ok((await check()).error)
  delete row.reassessment
  row.candidate!.output = 'tampered'
  assert.ok((await check()).error)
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

test('preparation privately recomputes user materials without exposing files or inferring actor performance', native, async t => {
  const { run, open } = fixture(t)
  run.acceptance!.status = 'preparing'
  run.validation = { prompt: 'count', fileTask: {
    inputs: { 'log.txt': 'hidden-one\nhidden-two\nhidden-three' },
    outputs: { 'count.txt': '3\n', 'double.txt': '6' },
  } }
  const session = open()
  const { id, version } = (await session.call('save_evaluation_method', reference)).method
  const options = { id, version, reservedIndex: 1 }
  const preflight = () => session.call('apply_evaluation_method', options)
  assert.deepEqual(await preflight(), { reference: 'pass' })
  assert.deepEqual(await preflight(), { reference: 'pass', reused: true })
  assert.equal(run.acceptance!.proofs.length, 0)
  assert.equal(session.state.applications.length, 1)
  assert.doesNotMatch(JSON.stringify(session.state.files), /hidden-three|count.txt|double.txt/)
  run.validation.fileTask!.inputs['log.txt'] = 'changed'
  await assert.rejects(preflight(), /预留材料/)
})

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
