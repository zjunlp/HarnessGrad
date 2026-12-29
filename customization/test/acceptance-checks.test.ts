import { sealReviewAnswers } from './review-receipt-fixture.ts'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import type { Run, Skill } from '../contract.ts'
import { acceptanceChecks } from '../src/acceptance-checks.ts'
import { evaluateAnswers, prepareGrading, type GradingContext } from '../src/evaluation/engine.ts'
import { scoringInputs } from '../src/evaluation/model-files.ts'
import {
  acceptanceCoverage,
  assessConditions,
  proofIndex,
  recordResults,
} from '../src/acceptance-evidence.ts'
import type { AcceptanceProof, AcceptanceSpace } from '../src/acceptance-contract.ts'
import { fieldSession } from '../src/field/session.ts'
import { publicRecomputeTool } from '../src/field/recompute.ts'
import { modelJSON } from '../src/planner-data.ts'
import type { Records } from '../src/records.ts'
import { researchEvidence } from '../src/research-evidence.ts'

const native = {
  skip: process.env.HG_CODEX_BIN || process.env.HG_BWRAP_BIN ? false : 'Requires Bubblewrap',
}
const conditionIds = ['c1']
const target = { component: 'chart', path: 'scripts/report.py', conditionIds }

function environment(t: TestContext, key: string, value: string) {
  const original = process.env[key]
  process.env[key] = value
  t.after(() => {
    if (original === undefined) delete process.env[key]
    else process.env[key] = original
  })
}

type Reply = {
  error?: string
  proof: AcceptanceProof
  text?: string
  delivery?: { text: string | null; entryChanges?: unknown }
  context: { text: string; nextOffset?: number; totalBytes: number }
  evidence: { excerpt?: string; excerptTruncated?: boolean; length?: number }
  nextOffset?: number
  sources: unknown[]
  records: { tool: string; evidenceId: string; offset?: number; length?: number }[]
  actor: string
  phase: string
  status: string
  output?: string
  stdout?: string
  citations: unknown[]
  executions: unknown[]
  order?: string
  operations?: unknown[]
  operation?: unknown
  service?: unknown
  environment?: unknown
}

function fixture(
  t: TestContext,
  script = 'raise Exception("Never auto-execute")',
  candidate = 2,
  signal = t.signal,
) {
  const skill: Skill = {
    name: 'chart',
    markdown: '---\nname: chart\ndescription: Create a chart\n---\nUse the helper.',
    summary: 'Chart',
    files: {
      'scripts/report.py': script,
      'scripts/helper.py': 'def scale(x,n): return x*n',
      'references/base.txt': '5',
    },
  }
  const old: Skill = { name: 'other', summary: 'Other', markdown: 'Old' }
  const run: Run = {
    id: 'example',
    title: 'example',
    createdAt: 0,
    updatedAt: 0,
    stage: 'validating',
    mode: 'offline',
    policy: 'independent',
    deliveryReview: true,
    planner: 'fixture',
    actor: 'fixture',
    harnessVersion: '1',
    activities: [],
    goal: 'private-goal',
    reference: 'private-reference',
    selectedAttempt: candidate || undefined,
    attempts: [
      { reason: 'previous', changes: [], skills: [old] },
      {
        reason: 'new',
        changes: [],
        skills: [skill],
        citations: [{ component: 'chart', evidenceId: 'evidence', claim: 'Observation' }],
      },
    ],
    sources: [],
    evidence: [],
    comparisons: [
      {
        kind: 'validation',
        source: 'user',
        check: {
          label: 'test',
          purpose: 'test',
          prompt: 'Measure',
          expected: 'private-answer',
          match: 'exact',
          fileTask: {
            inputs: { 'input.bin': 'AQIDBA==', 'units.txt': 'm' },
            outputs: { 'out.txt': 'private-expected-file', 'out.bin': 'cHJpdmF0ZQ==' },
            encodings: { 'input.bin': 'base64', 'out.bin': 'base64' },
          },
        },
        original: { output: 'old-output', durationMs: 1, skillRead: null },
        candidate: {
          output: 'done',
          durationMs: 2,
          artifacts: { 'out.txt': '4', 'out.bin': 'BAUGBw==' },
          skillRead: true,
          executions: [{ component: 'chart', entry: target.path, kind: 'python', status: 'succeeded' }],
        },
      },
    ],
  }
  const space: AcceptanceSpace = {
    id: 'review',
    startedAt: 0,
    updatedAt: 0,
    candidate,
    status: 'running',
    conditions: [{ id: 'c1', requirement: 'user', description: 'Check', status: 'missing', method: 'files' }],
    notes: [],
    proofs: [],
    cases: [],
  }
  const logs: string[] = []
  function open(saved: AcceptanceSpace, readOriginal?: (id: string) => Skill | undefined) {
    const tools = acceptanceChecks({
      run,
      space: saved,
      readOriginal,
      baseline: [old],
      request: { signal, model: { model: 'fixture', baseUrl: '', apiKey: 'private-key' } },
      log: (text) => logs.push(text),
    })
    assert.deepEqual(
      tools.map((tool) => tool.name),
      ['inspect_component', 'inspect_citation', 'inspect_research'],
    )
    return async (name: string, args: Record<string, unknown> = {}) =>
      (await tools.find((tool) => tool.name === name)!.execute(args)) as Reply
  }
  return { call: open(space), open, space, run, logs, baseline: [old] }
}

test('review evidence attributes file reads only to the graded submission', async t => {
  const { run } = fixture(t)
  const row = run.comparisons![0]
  row.check.scoring = { criteria: [{
    id: 'number', kind: 'model', path: 'out.txt', requirement: 'value', expected: 'private-rubric',
  }] }
  row.candidate!.artifacts!['private-name'] = 'private-body'
  const ctx: GradingContext = {
    signal: t.signal, model: { model: 'fixture', apiKey: 'offline-only', baseUrl: '' },
    grade: async () => [{ status: 'pass', reason: 'checked' }],
  }
  const record = await prepareGrading(row, ctx)
  ;[row.candidateVerdict] = await evaluateAnswers(row, ['candidate'], ctx)
  const observed = JSON.parse(modelJSON(scoringInputs(row, 'candidate')))
  const reads = ['prompt', 'inputs', 'inventory', 'reply', 'artifact:out.txt']
  assert.deepEqual(observed, {
    deliveryPaths: ['out.txt', 'out.bin'], outputMode: 'fixed',
    methods: record.methods.map(m => ({ id: m.id, reads: m.reads,
      ...(m.id === 'number' && { modelReads: reads, modelInput: 'supplied' }) })),
  })
  assert.doesNotMatch(JSON.stringify(observed), /private-|AQIDBA|BAUGBw|old-output/)
  row.candidate!.artifacts!['out.txt'] = 'changed'
  const changed = JSON.parse(modelJSON(scoringInputs(row, 'candidate')))
  assert.doesNotMatch(JSON.stringify(changed), /modelReads/)
})

test('reads only the selected version and its answer, never certifying an observation as a pass', async (t) => {
  const { call, space, run, logs, baseline } = fixture(t)
  run.acceptance = space
  const list = await call('inspect_component')
  assert.deepEqual(list.citations, run.attempts![1].citations)
  assert.equal(space.proofs.length, 0)
  assert.equal((await call('inspect_component', target)).text, run.attempts![1].skills[0].files![target.path])
  assert.equal((await call('inspect_citation', { conditionIds })).text, 'private-reference')
  let observed!: Reply
  await assert.rejects(
    fieldSession(
      {
        run,
        baseline,
        environmentRoot: await sealReviewAnswers(t, run, baseline),
        request: { signal: t.signal, model: { model: 'fixture', baseUrl: '', apiKey: 'private-key' } },
        log: (text) => logs.push(text),
        async session(s) {
          const tool = s.tools.find((item) => item.name === 'inspect_records')!
          observed = (await tool.execute({ comparison: 1, conditionIds })) as Reply
        },
      },
      { execute: async () => assert.fail('unexpected execution') },
    ),
    /尚未完成/,
  )
  assert.equal(observed.output, 'done')
  assert.deepEqual(observed.executions, run.comparisons![0].candidate!.executions)
  assert.equal(observed.proof.kind, 'inspect_records')
  assert.equal(observed.proof.status, 'uncertain')
  assert.doesNotMatch(
    JSON.stringify([observed, space.proofs.at(-1)]),
    /AQIDBA|BAUGBw|cHJpdmF0ZQ|private-|old-output/,
  )
  assert.equal(space.proofs.length, 3)
  assert.equal(new Set(space.proofs.map((p) => p.id)).size, 3)
  assert.ok(space.proofs.every((p) => p.status === 'uncertain' && p.conditionIds[0] === 'c1'))
  assert.doesNotMatch(logs.join(''), /Never auto-execute|private-|chart|done/)
  const base = fixture(t, '', 0)
  base.run.acceptance = base.space
  assert.equal((await base.call('inspect_component', { component: 'other' })).text, 'Old')
  let baselineObserved!: Reply
  await assert.rejects(
    fieldSession(
      {
        run: base.run,
        baseline: base.baseline,
        environmentRoot: await sealReviewAnswers(t, base.run, base.baseline),
        request: { signal: t.signal, model: { model: 'fixture', baseUrl: '', apiKey: 'private-key' } },
        log: () => {},
        async session(s) {
          const tool = s.tools.find((item) => item.name === 'inspect_records')!
          baselineObserved = (await tool.execute({ comparison: 1 })) as Reply
        },
      },
      { execute: async () => assert.fail('unexpected execution') },
    ),
    /尚未完成/,
  )
  assert.equal(baselineObserved.output, 'old-output')
})

test('audits the locked catalog version without exposing source paths or treating derivatives as direct reuse', async (t) => {
  const { run, space, open } = fixture(t)
  const [selected] = run.attempts![1].skills
  const source = { id: 'editor/chart@1.2.0', version: '1.2.0' }
  selected.origin = { ...source, source: '/private/location' }
  run.attempts![1].skills.push(
    { ...selected, origin: undefined, name: 'fork', derivedFrom: selected.origin },
    { ...selected, origin: undefined, name: 'new' },
  )
  const read = open(space)
  const list = await read('inspect_component', { conditionIds })
  const entries = JSON.parse(space.proofs[0].detail!).components
  assert.deepEqual(
    entries.map((c: { provenance: unknown }) => c.provenance),
    [
      { selection: 'catalog', catalog: source },
      { selection: 'derived', derivedFrom: source },
      { selection: 'project' },
    ],
  )
  assert.equal(list.proof.status, 'uncertain')
  assert.deepEqual(list.proof.conditionIds, conditionIds)
  await read('inspect_component', target)
  assert.deepEqual(JSON.parse(space.proofs[1].detail!).provenance, entries[0].provenance)
  assert.doesNotMatch(JSON.stringify([space.proofs, list]), /private\/location/)
})

test('catalog evidence only reports completed author reads and keeps the selected version separate', async (t) => {
  const { run, call, space } = fixture(t)
  const args = { catalog: true, conditionIds }
  const step = {
    tool: 'inspect_skill',
    summary: 'private-notes',
    detail: 'private-reason',
    startedAt: 1,
    endedAt: 2,
    outcome: 'done' as const,
    catalogRead: { id: 'old@1', path: 'SKILL.md' },
  }
  run.steps = [
    { ...step, tool: 'search_skills' },
    { ...step, outcome: 'error' },
    { ...step, endedAt: undefined },
    { ...step, catalogRead: undefined },
  ]
  assert.deepEqual(await call('inspect_research', args), { records: [] })
  assert.equal(space.proofs.length, 0)
  run.steps.push(step, { ...step, tool: 'read_skill_file', catalogRead: { id: 'old@1', path: 'guide.md' } })
  assert.ok((await call('inspect_research', { ...args, sourceId: 'web' })).error)
  const report = await call('inspect_research', args)
  assert.deepEqual(report.records, [
    { tool: 'inspect_skill', at: 2, catalogId: 'old@1', path: 'SKILL.md' },
    { tool: 'read_skill_file', at: 2, catalogId: 'old@1', path: 'guide.md' },
  ])
  assert.equal(report.proof.status, 'uncertain')
  assert.equal(report.proof.authorActivity, true)
  assert.doesNotMatch(JSON.stringify(report), /private-|Never auto-execute/)
  assert.deepEqual(await call('inspect_research', args), report)
  assert.equal(space.proofs.length, 1)
})

test('identical observations reuse their proof across resume, independent of condition order', async (t) => {
  const { call, open, space, logs, run } = fixture(t)
  space.conditions.push({ ...space.conditions[0], id: 'c2' })
  const both = { conditionIds: ['c1', 'c2'] }
  const original = await call('inspect_component', { ...target, ...both })
  const cited = await call('inspect_citation', { conditionIds })
  const saved: AcceptanceSpace = JSON.parse(JSON.stringify(space))
  const resume = open(saved)
  assert.deepEqual(await resume('inspect_component', { ...target, conditionIds: ['c2', 'c1'] }), original)
  assert.deepEqual(await resume('inspect_citation', { conditionIds }), cited)
  assert.deepEqual(saved, space)
  assert.equal(logs.length, 2)
  assert.notEqual((await resume('inspect_component', target)).proof.id, original.proof.id)
  run.reference = 'updated-reference'
  const changed = await resume('inspect_citation', { conditionIds })
  assert.notEqual(changed.proof.id, cited.proof.id)
  assert.equal(saved.proofs.length, 4)
  assert.equal(logs.length, 4)
})

async function citation(t: TestContext, heading = '标题。', text = '第一句。第二句。', delegatedBy?: 'planner' | 'reviewer') {
  const session = fixture(t)
  const { run } = session
  const dir = await mkdtemp(join(tmpdir(), 'hg-review-source-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  environment(t, 'HG_CUSTOMIZATION_DIR', dir)
  const sourceDir = join(dir, 'sources', run.id, 'deadbeef')
  await mkdir(sourceDir, { recursive: true })
  const body = heading + text
  const sha256 = createHash('sha256').update(body).digest('hex')
  for (const name of ['original', 'text.txt']) await writeFile(join(sourceDir, name), body)
  const source = {
    url: 'https://example.org/doc',
    title: 'Test',
    sha256,
    id: 'deadbeef',
    accessedAt: 1,
    bytes: Buffer.byteLength(body),
    textSha256: sha256,
    excerpt: heading,
  }
  const research = researchEvidence({ delegatedBy, onEvidence: (item) => run.evidence!.push(item) }, run.id)
  research.record('download_source', {}, source, [])
  run.sources!.push(source)
  const offset = Buffer.byteLength(heading)
  research.record('read_source', { id: source.id, offset }, { id: source.id, offset, text }, run.sources!)
  const [document, passage] = run.evidence!
  run.attempts![1].citations![0].evidenceId = passage.id
  return { ...session, sourceDir, source, document, passage, text, body, offset }
}

test('reads actual cited text, distinguishes adjacent context and refuses mutated source files', async (t) => {
  const { call, space, run, sourceDir, passage, text, body } = await citation(t)
  const args = { evidenceId: passage.id, offset: 0, conditionIds }
  const result = await call('inspect_citation', args)
  assert.deepEqual(result.citations, run.attempts![1].citations)
  assert.equal(result.text, text)
  assert.equal(result.context.text, body)
  assert.equal(result.proof.status, 'uncertain')
  await writeFile(join(sourceDir, 'original'), body.replace('第', '三'))
  assert.ok((await call('inspect_citation', args)).error)
  assert.equal(space.proofs.length, 1)
})

test('document and passage previews stay small with precise UTF-8 reads on demand', async (t) => {
  const heading = '甲'.repeat(2000) + '。'
  const text = '乙'.repeat(3000) + '。end'
  const { call, source, document, passage, offset, body, space } = await citation(t, heading, text)
  const doc = { evidenceId: document.id, conditionIds }
  const index = await call('inspect_citation', doc)
  assert.ok(index.evidence.excerptTruncated)
  assert.equal(index.context, undefined)
  assert.equal(index.text, undefined)
  assert.ok(Buffer.byteLength(index.evidence.excerpt!) <= 1024)
  const short = await call('inspect_citation', { ...doc, evidenceId: passage.id })
  assert.equal(short.evidence.length, Buffer.byteLength(text))
  assert.equal(short.nextOffset, offset + Buffer.byteLength(short.text!))
  assert.ok(short.text!.length && Buffer.byteLength(short.text!) <= 1024)
  assert.ok(text.startsWith(short.text!))
  assert.ok(space.proofs.every((p) => !p.detail!.includes(source.sha256) && p.detail!.length < 2000))
  assert.equal(passage.excerpt, text.slice(0, -3))
  const page = await call('inspect_citation', { ...doc, offset: short.nextOffset, length: 7 })
  assert.equal(page.context.text, '乙乙')
  assert.equal(page.context.nextOffset, short.nextOffset! + 6)
  assert.equal(page.context.totalBytes, Buffer.byteLength(body))
  assert.notEqual(page.proof.id, index.proof.id)
  const end = await call('inspect_citation', { ...doc, offset: Buffer.byteLength(body) - 3 })
  assert.equal(end.context.text, 'end')
  assert.equal(end.context.nextOffset, undefined)
  for (const extra of [{ length: 0 }, { length: 1.5 }, { offset: 1 }, { offset: -1 }])
    assert.ok((await call('inspect_citation', { ...doc, ...extra })).error)
  assert.equal(space.proofs.length, 4)
})

test('research inspection lists sources but records only verified author actions for a selected file', async (t) => {
  const { call, source, document, passage, space, sourceDir, body, offset, text, logs } = await citation(t)
  space.conditions[0].kind = 'research'
  const index = await call('inspect_research')
  assert.deepEqual(index.sources, [
    { sourceId: source.id, title: source.title, url: source.url, downloaded: true, reads: 1 },
  ])
  for (const sourceId of ['unknown', '', 1, 'ace-' + source.id])
    assert.ok((await call('inspect_research', { sourceId })).error)
  assert.equal(space.proofs.length, 0)
  const args = { sourceId: source.id, conditionIds }
  const result = await call('inspect_research', args)
  assert.equal(result.actor, 'planner')
  assert.equal(result.proof.authorActivity, true)
  assert.equal(result.phase, 'agent')
  assert.equal(result.status, 'succeeded')
  assert.deepEqual(
    result.records.map((r) => r.tool),
    ['download_source', 'read_source'],
  )
  assert.deepEqual(
    result.records.map((r) => r.evidenceId),
    [document.id, passage.id],
  )
  assert.equal(result.records[1].offset, offset)
  assert.equal(result.records[1].length, Buffer.byteLength(text))
  assert.equal(result.proof.kind, 'inspect_research')
  assert.equal(result.proof.status, 'uncertain')
  assert.deepEqual(result.proof.conditionIds, conditionIds)
  assert.deepEqual(await call('inspect_research', args), result)
  assert.equal(logs.length, 1)
  assert.doesNotMatch(logs.join(''), /Test|example.org/)
  assert.ok(!space.proofs[0].detail!.includes(source.sha256))
  await writeFile(join(sourceDir, 'text.txt'), body.replace('第', '三'))
  assert.ok((await call('inspect_research', args)).error)
  assert.deepEqual((await call('inspect_research')).sources, [])
  assert.equal(space.proofs.length, 1)
})

test('research evidence identifies the delegate and gives credit only to its commissioner', async t => {
  for (const delegatedBy of ['planner', 'reviewer'] as const) {
    const { call, source, space } = await citation(t, undefined, undefined, delegatedBy)
    space.conditions[0].kind = 'research'
    const result = await call('inspect_research', { sourceId: source.id, conditionIds })
    assert.equal(result.actor, 'researcher')
    assert.equal(result.proof.authorActivity, delegatedBy === 'planner' ? true : undefined)
    assert.partialDeepStrictEqual(result.records, [{ delegatedBy, tool: 'download_source' }, { delegatedBy, tool: 'read_source' }])
  }
})

test('retained citations alone cannot establish a download or read', async (t) => {
  const { call, source, document, passage, space } = await citation(t)
  delete document.receipt
  delete passage.receipt
  assert.deepEqual((await call('inspect_research')).sources, [])
  assert.ok((await call('inspect_research', { sourceId: source.id, conditionIds })).error)
  assert.equal(space.proofs.length, 0)
  assert.equal((await call('inspect_citation', { evidenceId: document.id })).status, 'available')
})

test('rejects fabricated references, paths, unknown conditions and extra fields', async (t) => {
  const { call, space } = fixture(t)
  assert.ok((await call('inspect_citation', { evidenceId: 'missing' })).error)
  assert.ok((await call('inspect_component', { component: 'other' })).error)
  assert.ok((await call('inspect_component', { ...target, path: 'constructor' })).error)
  for (const args of [
    { path: '../scripts/report.py' },
    { conditionIds: ['missing'] },
    { conditionIds: [] },
    { extra: true },
  ]) {
    assert.ok((await call('inspect_component', { ...target, ...args })).error)
  }
  assert.equal(space.proofs.length, 0)
})

test('an inspect_records observation cannot overrule a measured answer or fabricate independent coverage', async (t) => {
  const { space, run, baseline } = fixture(t)
  run.acceptance = space
  const row = run.comparisons![0]
  delete row.check.fileTask
  row.review = { status: 'accept', reason: 'reviewed', covers: [], novelCoverage: [] }
  row.candidateVerdict = { status: 'pass', reason: 'task passed' }
  space.conditions[0].kind = 'behavior'
  recordResults(run, space)
  let view!: Reply
  await assert.rejects(
    fieldSession(
      {
        run,
        baseline,
        environmentRoot: await sealReviewAnswers(t, run, baseline),
        request: { signal: t.signal, model: { model: 'fixture', baseUrl: '', apiKey: 'private-key' } },
        log: () => {},
        async session(s) {
          const inspect = s.tools.find((item) => item.name === 'inspect_records')!
          assert.ok(((await inspect.execute({ comparison: 2 })) as Reply).error)
          view = (await inspect.execute({ comparison: 1, conditionIds })) as Reply
        },
      },
      { execute: async () => assert.fail('unexpected execution') },
    ),
    /尚未完成/,
  )
  const assess = (proofId: string, status = 'passed') =>
    assessConditions(
      run,
      space,
      [{ id: 'c1', status, proofIds: [proofId], reason: 'length check' }],
      'complete',
    )
  assert.equal(view.proof.kind, 'inspect_records')
  assert.ok(assess(view.proof.id).error)
  assert.deepEqual(space.proofs[0].conditionIds, [])
  assert.deepEqual(proofIndex(run, space).at(-1)?.independentFor, [])
  assert.deepEqual(acceptanceCoverage(run, space)[0].independent, [])
})

test('an incomplete UTF-8 suffix in recompute_records is rejected as an error', native, async (t) => {
  const { run } = fixture(t)
  run.comparisons![0].kind = 'development'
  run.comparisons![0].source = 'user'
  run.comparisons![0].candidate!.artifactEncodings = { 'out.bin': 'base64' }
  const environmentRoot = await sealReviewAnswers(t, run)
  const tool = publicRecomputeTool(run, { environmentRoot, get: () => run } as unknown as Records, t.signal)
  const result = (await tool.execute({
    cites: ['E1C'],
    code: 'import sys\nsys.stdout.buffer.write(b"6\\n\\xe4")',
  })) as { ok: boolean; error?: string }
  assert.equal(result.ok, false)
  assert.match(result.error ?? '', /UTF-8/)
})

test('compares originals independently of author reads and never accepts an observation as a pass', async (t) => {
  const { run, space, open } = fixture(t)
  const skill = run.attempts![1].skills[0]
  const original: Skill = {
    ...skill,
    origin: { id: 'catalog@1', version: '1', source: '/private-host-path' },
    markdown: 'Old guide',
    files: { 'old-file': 'gone', 'references/base.txt': '5' },
  }
  const args = { catalogId: 'catalog@1', component: 'chart', conditionIds }
  const visit = {
    tool: 'inspect_skill',
    summary: 'Read',
    startedAt: 1,
    endedAt: 2,
    outcome: 'done' as const,
    catalogRead: { id: args.catalogId, path: 'SKILL.md' },
  }
  run.steps = [{ ...visit, outcome: 'error' }]
  const call = open(space, () => original)
  const independent = await call('inspect_component', args)
  assert.equal(independent.text, original.markdown)
  assert.equal(independent.proof.authorActivity, undefined)
  assert.ok((await call('inspect_component', { ...args, catalogId: 'different' })).error)
  run.steps.push(visit)
  assert.ok((await open(space)('inspect_component', args)).error)
  assert.ok((await call('inspect_component', { ...args, path: '__proto__' })).error)
  assert.ok((await call('inspect_component', { ...args, component: 'other' })).error)
  const report = await call('inspect_component', args)
  assert.equal(report.text, 'Old guide')
  assert.deepEqual(report.delivery, {
    component: 'chart',
    file: { bytes: Buffer.byteLength(skill.markdown), sha256: createHash('sha256').update(skill.markdown).digest('hex') },
    text: skill.markdown,
    changed: ['SKILL.md'],
    removed: ['old-file'],
    added: ['scripts/report.py', 'scripts/helper.py'],
  })
  assert.equal(report.proof.status, 'uncertain')
  assert.equal(report.proof.authorActivity, true)
  assert.doesNotMatch(JSON.stringify(space.proofs), /private-host-path/)
  const removed = await call('inspect_component', { ...args, path: 'old-file' })
  assert.equal(removed.text, 'gone')
  assert.equal(removed.delivery?.text, null)
  skill.derivedFrom = original.origin
  original.name = 'charts'
  original.markdown = skill.markdown
    .replace('name: chart', 'name: charts')
    .replace('Use the helper.', 'Use the tool.')
  const changes = async () => (await call('inspect_component', args)).delivery?.entryChanges
  const requiredRename = { from: 'charts', to: 'chart' }
  assert.deepEqual(await changes(), { requiredRename, otherHeaderChanged: false, bodyChanged: true })
  original.markdown = original.markdown
    .replace('Use the tool.', 'Use the helper.')
    .replace('Create a chart', 'Make a chart')
  assert.deepEqual(await changes(), { requiredRename, otherHeaderChanged: true, bodyChanged: false })
  original.markdown = original.markdown.replace('Make a chart', 'Create a chart')
  assert.deepEqual(await changes(), { requiredRename, otherHeaderChanged: false, bodyChanged: false })
  const bad = open(space, () => ({ ...original, markdown: 'private-key' }))
  assert.ok((await bad('inspect_component', args)).error)
})
