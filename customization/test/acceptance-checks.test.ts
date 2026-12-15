import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import type { Run, Skill } from '../contract.ts'
import { acceptanceChecks } from '../src/acceptance-checks.ts'
import type { AcceptanceProof, AcceptanceSpace } from '../src/acceptance-contract.ts'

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
  context: { text: string }
  output?: string
  stdout?: string
  citations: unknown[]
  executions: unknown[]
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
  const tools = acceptanceChecks({
    run,
    space,
    baseline: [old],
    request: { signal, model: { model: 'fixture', baseUrl: '', apiKey: 'private-key' } },
    log: (text) => logs.push(text),
  })
  const call = async (name: string, args: Record<string, unknown> = {}) =>
    (await tools.find((tool) => tool.name === name)!.execute(args)) as Reply
  return { call, space, run, logs }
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

test('reads actual cited text, distinguishes adjacent context and refuses mutated source files', async (t) => {
  const { call, space, run } = fixture(t)
  const dir = await mkdtemp(join(tmpdir(), 'hg-review-source-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  environment(t, 'HG_PREVIEW_DIR', dir)
  const sourceDir = join(dir, 'sources', run.id, 'deadbeef')
  await mkdir(sourceDir, { recursive: true })
  const heading = '标题。'
  const text = '第一句。第二句。'
  const body = heading + text
  const sha256 = createHash('sha256').update(body).digest('hex')
  for (const name of ['original', 'text.txt']) await writeFile(join(sourceDir, name), body)
  const source = { url: 'https://example.org/doc', title: 'Test', sha256 }
  run.sources!.push({
    ...source,
    id: 'deadbeef',
    bytes: Buffer.byteLength(body),
    textSha256: sha256,
    excerpt: heading,
  })
  run.evidence!.push({
    ...source,
    id: 'evidence',
    sourceId: 'deadbeef',
    at: 1,
    kind: 'passage',
    offset: Buffer.byteLength(heading),
    length: Buffer.byteLength(text),
    excerpt: '第一句。',
  })
  const args = { evidenceId: 'evidence', offset: 0, conditionIds }
  const result = await call('inspect_citation', args)
  assert.deepEqual(result.citations, run.attempts![1].citations)
  assert.equal(result.text, text)
  assert.equal(result.context.text, body)
  assert.equal(result.proof.status, 'uncertain')
  await writeFile(join(sourceDir, 'original'), body.replace('第', '三'))
  assert.ok((await call('inspect_citation', args)).error)
  assert.equal(space.proofs.length, 1)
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
  assert.doesNotMatch(JSON.stringify([result, space, logs]), /protected/)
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
  environment(t, 'HG_PREVIEW_ANALYSIS_OUTPUT_BYTES', '2')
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
