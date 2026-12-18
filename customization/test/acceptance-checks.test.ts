import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import type { Run, Skill, TaskReport } from '../contract.ts'
import { acceptanceChecks } from '../src/acceptance-checks.ts'
import {
  acceptanceCoverage,
  assessConditions,
  proofIndex,
  recordResults,
} from '../src/acceptance-evidence.ts'
import type { AcceptanceProof, AcceptanceSpace } from '../src/acceptance-contract.ts'
import { researchEvidence } from '../src/research-evidence.ts'

const native = {
  skip: process.env.HG_CODEX_BIN || process.env.HG_BWRAP_BIN ? false : 'Requires Bubblewrap',
}
const conditionIds = ['c1']
const target = { component: 'chart', path: 'scripts/report.py', conditionIds }
const probe = { ...target, stdin: '3\n', argv: ['2'], expected: '6\n' }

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
    return async (name: string, args: Record<string, unknown> = {}) =>
      (await tools.find((tool) => tool.name === name)!.execute(args)) as Reply
  }
  return { call: open(space), open, space, run, logs }
}

test('reads only the selected version and its answer, never certifying an observation as a pass', async (t) => {
  const { call, space, run, logs } = fixture(t)
  const list = await call('inspect_component')
  assert.deepEqual(list.citations, run.attempts![1].citations)
  assert.equal(space.proofs.length, 0)
  assert.equal((await call('inspect_component', target)).text, run.attempts![1].skills[0].files![target.path])
  assert.equal((await call('inspect_citation', { conditionIds })).text, 'private-reference')
  const observed = await call('inspect_execution', { comparison: 1, conditionIds })
  assert.equal(observed.output, 'done')
  assert.deepEqual(observed.executions, run.comparisons![0].candidate!.executions)
  assert.equal(observed.proof.comparison, 1)
  assert.match(space.proofs.at(-1)!.detail!, /contentOmitted/)
  assert.doesNotMatch(
    JSON.stringify([observed, space.proofs.at(-1)]),
    /AQIDBA|BAUGBw|cHJpdmF0ZQ|private-|old-output/,
  )
  assert.equal(space.proofs.length, 3)
  assert.equal(new Set(space.proofs.map((p) => p.id)).size, 3)
  assert.ok(space.proofs.every((p) => p.status === 'uncertain' && p.conditionIds[0] === 'c1'))
  assert.doesNotMatch(logs.join(''), /Never auto-execute|private-|chart|done/)
  const baseline = fixture(t, '', 0)
  assert.equal((await baseline.call('inspect_component', { component: 'other' })).text, 'Old')
  assert.equal((await baseline.call('inspect_execution', { comparison: 1 })).output, 'old-output')
})

function publicExecution(t: TestContext) {
  const ctx = fixture(t)
  const row = ctx.run.comparisons![0]
  row.kind = 'development'
  const facts = {
    httpStatus: 409, effect: 'rejected' as const, reason: 'http_rejected', path: '/orders',
    recovery: ['observe', 'status'],
  }
  const report: TaskReport = {
    id: 'shop', digest: 'private-environment', components: [
      {
        id: 'store', type: 'web', status: 'fail', reason: 'unconfirmed', details: { data: 'private-page' },
        calls: [{
          tool: 'click', sequence: 2, durationMs: 8, ok: true, digest: 'private-call',
          facts: Object.assign({ ...facts }, { body: 'private-response' }),
        }],
      },
      {
        id: 'basket', type: 'web', status: 'pass', reason: 'checked',
        calls: [{ tool: 'observe', sequence: 1, ok: true, digest: 'private-call' }],
      },
    ],
  }
  row.candidate!.environment = report
  row.check.fileTask!.environment = report.id
  row.candidate!.service = {
    calls: [{ method: 'POST', path: '/submit', status: 200 }],
    browser: {
      driver: 'private-driver', chromium: 'private-executable',
      actions: [{ action: 'click', button: 1, label: 'Submit', call: 1, pageDigest: 'private-digest' }],
    },
  }
  return { ...ctx, row, report, facts }
}

test('the selected public execution can be read by sequence without loading the answer or disclosing provider data', async t => {
  const { call, open, row, facts, space, logs } = publicExecution(t)
  const args = { comparison: 1, conditionIds }
  const full = await call('inspect_execution', args)
  const click = { tool: 'click', sequence: 2, durationMs: 8, ok: true, facts }
  assert.partialDeepStrictEqual(full.environment, { components: [{ calls: [click] }] })
  assert.deepEqual(full.service, {
    calls: [{ method: 'POST', path: '/submit', status: 200 }],
    browser: { actions: [{ action: 'click', button: 1, label: 'Submit', call: 1 }] },
  })
  row.candidate!.output = 'private-key'
  assert.match((await call('inspect_execution', args)).error!, /拦截.*view=operations/)
  const blocked = await call('verify_python', { ...args, code: 'print(len(output))', expected: '11\n' })
  assert.match(blocked.error!, /未送入/)
  assert.equal(space.proofs.length, 1)
  const timeline = await call('inspect_execution', { ...args, view: 'operations' })
  const operation = { ...click, tool: 'store.click' }
  assert.equal(timeline.order, 'complete')
  assert.deepEqual(timeline.operations, [{ sequence: 1, tool: 'basket.observe', ok: true }, operation])
  const single = await call('inspect_execution', { ...args, operation: 2 })
  assert.deepEqual(single.operation, operation)
  assert.equal(single.proof.status, 'uncertain')
  assert.equal(single.proof.comparison, 1)
  assert.deepEqual(single.proof.conditionIds, conditionIds)
  assert.deepEqual(JSON.parse(space.proofs.at(-1)!.detail!), { comparison: 1, order: 'complete', operation })
  const resume = open(structuredClone(space))
  assert.deepEqual(await resume('inspect_execution', { ...args, view: 'operations', operation: 2 }), single)
  assert.doesNotMatch(JSON.stringify([timeline, single]), /prompt|output|inputs|artifacts|commands|service/)
  assert.doesNotMatch(JSON.stringify([full, timeline, single, space.proofs, logs]), /private-|old-output/)
})

test('operation lookup respects legacy order gaps, repeat boundaries, profile identity and sealed answers', async t => {
  const { call, space, report, row } = publicExecution(t)
  const args = { comparison: 1, conditionIds, operation: 1 }
  for (const operation of [0, -1, 1.1, '1', null, 3])
    assert.ok((await call('inspect_execution', { ...args, operation })).error)
  for (const view of ['full', 'other', 1])
    assert.ok((await call('inspect_execution', { ...args, view })).error)
  row.repetitions = [structuredClone(row)]
  const repeated = await call('inspect_execution', { ...args, repeat: 1 })
  assert.deepEqual(repeated.operation, { sequence: 1, tool: 'basket.observe', ok: true })
  assert.equal(repeated.proof, undefined)
  row.repetitions[0].kind = 'validation'
  assert.ok((await call('inspect_execution', { ...args, repeat: 1 })).error)
  row.check.fileTask!.environment = 'different-profile'
  assert.ok((await call('inspect_execution', args)).error)
  row.check.fileTask!.environment = report.id
  row.kind = 'validation'
  row.repetitions[0].kind = 'development'
  for (const repeat of [undefined, 1]) {
    assert.ok((await call('inspect_execution', { ...args, repeat })).error)
    assert.ok((await call('inspect_execution', { comparison: 1, view: 'operations', repeat })).error)
  }
  row.kind = 'development'
  row.sealed = true
  assert.match((await call('inspect_execution', args)).error!, /inspect_sealed/)
  assert.match((await call('inspect_execution', { comparison: 1, repeat: 1 })).error!, /inspect_sealed/)
  const blocked = await call('verify_python', { comparison: 1, conditionIds, code: 'print(1)', expected: '1\n' })
  assert.match(blocked.error!, /inspect_sealed/)
  delete row.sealed
  report.components[0].calls[0].sequence = 1
  assert.match((await call('inspect_execution', args)).error!, /view=operations/)
  delete report.components[0].calls[0].sequence
  assert.match((await call('inspect_execution', { ...args, operation: 2 })).error!, /view=operations/)
  assert.equal(space.proofs.length, 0)
  assert.equal((await call('inspect_execution', args)).order, 'unavailable')
  const legacy = await call('inspect_execution', { comparison: 1, view: 'operations' })
  assert.equal(legacy.order, 'unavailable')
  assert.equal(legacy.operations!.length, 2)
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
  const observed = await call('inspect_execution', { comparison: 1, conditionIds })
  const saved: AcceptanceSpace = JSON.parse(JSON.stringify(space))
  const resume = open(saved)
  assert.deepEqual(await resume('inspect_component', { ...target, conditionIds: ['c2', 'c1'] }), original)
  assert.deepEqual(await resume('inspect_execution', { comparison: 1, conditionIds }), observed)
  assert.deepEqual(saved, space)
  assert.equal(logs.length, 2)
  assert.notEqual((await resume('inspect_component', target)).proof.id, original.proof.id)
  run.comparisons![0].candidate!.output = 'different'
  const changed = await resume('inspect_execution', { comparison: 1, conditionIds })
  assert.notEqual(changed.proof.id, observed.proof.id)
  assert.equal(saved.proofs.length, 4)
  assert.equal(logs.length, 4)
})

async function citation(t: TestContext, heading = '标题。', text = '第一句。第二句。') {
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
  const research = researchEvidence({ onEvidence: (item) => run.evidence!.push(item) }, run.id)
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

test('retained citations alone cannot establish a download or read', async (t) => {
  const { call, source, document, passage, space } = await citation(t)
  delete document.receipt
  delete passage.receipt
  assert.deepEqual((await call('inspect_research')).sources, [])
  assert.ok((await call('inspect_research', { sourceId: source.id, conditionIds })).error)
  assert.equal(space.proofs.length, 0)
  assert.equal((await call('inspect_citation', { evidenceId: document.id })).status, 'available')
})

test('rejects fabricated references, paths, unknown conditions, missing answers and extra fields', async (t) => {
  const { call, space } = fixture(t)
  assert.ok((await call('inspect_citation', { evidenceId: 'missing' })).error)
  assert.ok((await call('inspect_component', { component: 'other' })).error)
  assert.ok((await call('inspect_component', { ...target, path: 'constructor' })).error)
  assert.ok((await call('inspect_execution', { comparison: 2 })).error)
  for (const args of [
    { path: '../scripts/report.py' },
    { path: 'references/base.txt' },
    { argv: [3] },
    { conditionIds: ['missing'] },
    { conditionIds: [] },
    { expected: '' },
    { success: true },
  ]) {
    assert.ok((await call('probe_script', { ...probe, ...args })).error)
  }
  assert.equal(space.proofs.length, 0)
})

test('sandbox launch failure is recorded as an error and never reports host paths', async (t) => {
  environment(t, 'HG_BWRAP_BIN', '/missing/protected/bwrap')
  const { call, space, logs } = fixture(t)
  const result = await call('probe_script', probe)
  assert.equal(result.proof.status, 'error')
  assert.notEqual((await call('probe_script', probe)).proof.id, result.proof.id)
  assert.doesNotMatch(JSON.stringify([result, space, logs]), /protected/)
})

test('a protected component cannot be transformed into public output through a script probe', async t => {
  const { call, space } = fixture(t, 'print(len("private-key"))')
  assert.match((await call('probe_script', probe)).error!, /未运行/)
  assert.equal(space.proofs.length, 0)
})

test(
  'independent Python operates on copies and strict stdout includes terminal newline',
  native,
  async (t) => {
    const { call, space, run } = fixture(t)
    const original = structuredClone(run)
    const code = `assert prompt == 'Measure' and output == 'done'
assert components['chart']['references/base.txt'] == '5'
assert artifacts['out.txt'] == '4' and inputs['units.txt'] == 'm'
assert inputs['input.bin'] == bytes([1,2,3,4])
assert artifacts['out.bin'] == bytes([4,5,6,7])
assert 'private-' not in reference and 'old-output' not in reference
assert case['executions'][0]['entry'] == 'scripts/report.py'
artifacts.clear()
components['chart'].clear()
print(len(inputs['input.bin']))`
    const args = { code, conditionIds, comparison: 1, expected: '4\n' }
    const result = await call('verify_python', args)
    assert.equal(result.proof.status, 'pass', JSON.stringify(result))
    assert.equal(result.proof.comparison, 1)
    assert.equal((await call('verify_python', { ...args, expected: '4' })).proof.status, 'fail')
    const error = await call('verify_python', { ...args, code: code + '\nraise ValueError()' })
    assert.equal(error.proof.status, 'error')
    assert.match(space.proofs[0].detail!, /artifacts.clear/)
    assert.deepEqual(run, original)
  },
)

test('the Python verifier receives the same public operation facts and no private environment or browser internals', native, async t => {
  const { call, row } = publicExecution(t)
  const args = {
    comparison: 1, conditionIds,
    code: `assert 'private-' not in reference
assert case['service']['browser']['actions'][0]['call'] == 1
report = case.get('environment')
print(report['components'][0]['calls'][0]['facts']['effect'] if report else 'omitted')`,
  }
  assert.equal((await call('verify_python', { ...args, expected: 'rejected\n' })).proof.status, 'pass')
  row.kind = 'validation'
  assert.equal((await call('verify_python', { ...args, expected: 'omitted\n' })).proof.status, 'pass')
})

test('a Python diagnostic cannot overrule a measured answer', native, async (t) => {
  const { call, space, run } = fixture(t)
  const row = run.comparisons![0]
  delete row.check.fileTask
  row.review = { status: 'accept', reason: 'reviewed', covers: [], novelCoverage: [] }
  row.candidateVerdict = { status: 'pass', reason: 'task passed' }
  space.conditions[0].kind = 'behavior'
  recordResults(run, space)
  const assess = (proof: AcceptanceProof, status = 'passed') =>
    assessConditions(
      run,
      space,
      [{ id: 'c1', status, proofIds: [proof.id], reason: 'length check' }],
      'complete',
    )
  const args = { conditionIds, code: 'print(len(output))', expected: '4\n' }

  const view = await call('inspect_execution', { conditionIds, comparison: 1 })
  assert.ok(assess(view.proof).error)
  const files = await call('verify_python', { ...args, code: 'print(len(components))', expected: '1\n' })
  assert.equal(files.proof.status, 'pass')
  assert.ok(assess(files.proof).error)
  const unlinked = await call('verify_python', { ...args, comparison: 1 })
  assert.equal(unlinked.proof.status, 'pass')
  assert.ok(assess(unlinked.proof).error)
  assert.deepEqual(space.proofs[0].conditionIds, [])
  assert.deepEqual(proofIndex(run, space).at(-1)?.independentFor, [])
  assert.deepEqual(acceptanceCoverage(run, space)[0].independent, [])

  const reviewed = structuredClone(row)
  reviewed.check.prompt = 'Separate input'
  reviewed.review!.covers = ['user（Check）']
  run.comparisons!.push(reviewed)
  recordResults(run, space)
  const parent = space.proofs.at(-1)!
  const good = await call('verify_python', { ...args, comparison: 2 })
  assert.equal(good.proof.status, 'pass')
  assert.equal(assess(good.proof).error, undefined)
  assert.deepEqual(space.conditions[0].proofIds, [good.proof.id, parent.id])
  assert.deepEqual(proofIndex(run, space).at(-1)?.independentFor, ['c1'])
  assert.deepEqual(acceptanceCoverage(run, space)[0].independent, [2])

  for (const source of ['history', 'agent'] as const) {
    reviewed.source = source
    reviewed.kind = source === 'agent' ? 'development' : 'validation'
    assert.ok(assess(good.proof).error)
    assert.deepEqual(acceptanceCoverage(run, space)[0].independent, [])
  }
  reviewed.kind = 'validation'
  reviewed.source = 'user'
  assert.equal(assess(good.proof).error, undefined)
  const bad = await call('verify_python', {
    ...args,
    comparison: 2,
    code: 'print(output.isupper())',
    expected: 'True\n',
  })
  assert.equal(bad.proof.status, 'fail')
  assert.deepEqual(assessConditions(run, space, [], 'complete').pending, ['c1'])
  assert.ok(assess(good.proof).error)
  assert.ok(assess(bad.proof, 'failed').error)
  assert.equal(assess(bad.proof, 'unverified').error, undefined)
  assert.deepEqual(proofIndex(run, space).at(-1)?.failedFor, [])
  assert.deepEqual(proofIndex(run, space).at(-1)?.unresolvedFor, ['c1'])
  assert.equal(space.proofs[0].status, 'pass')
  assert.equal(acceptanceCoverage(run, space)[0].status, 'unverified')
})

test('portable probes preserve sibling imports and data without treating data as code', native, async (t) => {
  const { run, space, open } = fixture(t)
  Object.assign(run.attempts![1].skills[0].files!, {
    'lib/worker.py': 'import sys\nfrom rules import scale\nprint(scale(int(input()),int(sys.argv[1])))\n',
    'lib/rules.py': 'def scale(x,n): return x*n\n',
    'scripts/requirements.txt': '# metadata\n',
    'scripts/data/units.csv': 'scale,2\n',
    'scripts/read.py': `from pathlib import Path
name, factor = (Path(__file__).parent / "data/units.csv").read_text().split(",")
print(int(input()) * int(factor))`,
  })
  const call = open(space)
  for (const path of ['lib/worker.py', 'scripts/read.py']) {
    const result = await call('probe_script', { ...probe, path })
    assert.equal(result.proof.status, 'pass', JSON.stringify(result))
  }
  for (const path of ['scripts/requirements.txt', 'scripts/data/units.csv'])
    assert.ok((await call('probe_script', { ...probe, path })).error)
})

test(
  'offline script sees only disposable component files and provided inputs, never the independent key',
  native,
  async (t) => {
    environment(t, 'HG_PRIVATE_SENTINEL', 'protected')
    const { call, logs, space } = fixture(
      t,
      `import os, socket, sys
from helper import scale
from pathlib import Path
assert 'HG_PRIVATE_SENTINEL' not in os.environ and not Path('/proc').exists()
try: socket.socket()
except PermissionError: pass
else: raise AssertionError('socket')
assert Path(__file__).name == 'report.py'
path = Path('.agents/skills/chart/references/base.txt')
assert path.read_text() == '5'
path.write_text('changed')
frame = sys._getframe()
while frame and 'job' not in frame.f_globals:
    frame = frame.f_back
assert frame
assert set(frame.f_globals['job']) == {'components', 'component', 'path', 'argv', 'stdin'}
assert sys.stdin.fileno() == 0
print(scale(int(os.read(0, 100)),int(sys.argv[1])))`,
    )
    const pass = await call('probe_script', probe)
    assert.equal(pass.proof.status, 'pass', JSON.stringify(pass))
    const mismatch = await call('probe_script', { ...probe, expected: 'private-value' })
    assert.equal(mismatch.proof.status, 'fail')
    assert.equal(mismatch.stdout, '6\n')
    assert.equal(space.proofs.length, 2)
    assert.doesNotMatch(logs.join(''), /private-|chart|3|report.py/)
  },
)

test('truncated output cannot pass even when the prefix matches', native, async (t) => {
  environment(t, 'HG_CUSTOMIZATION_ANALYSIS_OUTPUT_BYTES', '2')
  const { call } = fixture(t, 'print("6\\nmore")')
  assert.equal((await call('probe_script', probe)).proof.status, 'error')
})

test('an incomplete UTF-8 suffix after a matching result is an error', native, async (t) => {
  const { call } = fixture(t, 'import sys\nsys.stdout.buffer.write(b"6\\n\\xe4")')
  const result = await call('probe_script', probe)
  assert.equal(result.proof.status, 'error')
  assert.match(result.error!, /UTF-8/)
})

test('pausing during a probe leaves no partial proof or completion activity', native, async (t) => {
  const controller = new AbortController()
  const { call, logs, space } = fixture(t, 'import time; time.sleep(10)', 2, controller.signal)
  const pending = call('probe_script', probe)
  controller.abort(new Error('paused'))
  await assert.rejects(pending, /paused/)
  assert.deepEqual(space.proofs, [])
  assert.deepEqual(logs, [])
})

test('compares only successfully inspected originals from this run and never accepts an observation as a pass', async (t) => {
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
  assert.ok((await call('inspect_component', args)).error)
  run.steps.push(visit)
  assert.ok((await open(space)('inspect_component', args)).error)
  assert.ok((await call('inspect_component', { ...args, path: '__proto__' })).error)
  assert.ok((await call('inspect_component', { ...args, component: 'other' })).error)
  const report = await call('inspect_component', args)
  assert.equal(report.text, 'Old guide')
  assert.deepEqual(report.delivery, {
    component: 'chart',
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
