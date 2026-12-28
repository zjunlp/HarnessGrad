import { bindTrial, publicRef } from './public-trial-fixture.ts'
import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import type { Answer, Comparison, Run } from '../contract.ts'
import { sha256 } from '../src/environments/store.ts'
import { digest, taskInput } from '../src/execution.ts'
import type { Execution } from '../src/project-contract.ts'
import { diagnoseTrial } from '../src/trial-diagnostics.ts'

const native = {
  skip: process.env.HG_CODEX_BIN || process.env.HG_BWRAP_BIN ? false : 'Set HG_CODEX_BIN or HG_BWRAP_BIN for Bubblewrap',
}
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
const execution = 'public'

function environment(t: TestContext, overrides: Record<string, string>) {
  const original = process.env
  process.env = { ...original, ...overrides }
  t.after(() => { process.env = original })
}

function fixture(signal = AbortSignal.timeout(10_000)) {
  const script = Buffer.from('document.querySelector("#double").onclick = () => { document.value *= 2 }')
  const pin = sha256('site')
  const original: Answer = {
    output: 'done', skillRead: null, durationMs: 1,
    artifacts: { 'schedule.png': png }, artifactEncodings: { 'schedule.png': 'base64' },
    environment: {
      id: 'site', digest: pin, components: [{
        id: 'code', type: 'repository', status: 'pass', reason: 'ok', calls: [],
        details: { changes: [
          { path: 'app.js', kind: 'modify', mode: '100644', base64: script.toString('base64'), sha256: sha256(script) },
          { path: 'old.js', kind: 'delete' },
        ] },
      }],
    },
  }
  const row: Comparison = {
    kind: 'development', publicCase: publicRef(), source: 'user', executionIds: { original: execution }, original,
    originalVerdict: { status: 'fail', reason: 'private-grading' },
    check: {
      label: 'test', prompt: 'test', expected: 'private-reference', match: 'exact', purpose: 'test',
      fileTask: {
        environment: 'site', inputs: { 'input.txt': 'private-input' }, outputs: {},
        deliverables: ['schedule.png'], encodings: { 'schedule.png': 'base64' },
      },
    },
  }
  const ticket: Execution = {
    id: execution, scope: 'development', task: row.check.label, side: 'original', at: 1, revision: 1,
    input: taskInput(row.check), environment: 'e', components: 'c', version: 'v', taskEnvironment: pin,
    status: 'completed', answerDigest: digest(original),
  }
  const run: Run = {
    id: 'run', title: 'test', goal: 'goal', createdAt: 1, updatedAt: 2, planner: 'offline',
    actor: 'offline', harnessVersion: 'fixture', stage: 'planning', mode: 'offline', activities: [],
    fileTask: row.check.fileTask, taskEnvironments: { site: pin }, comparisons: [row],
    executionHistory: [ticket, { ...ticket, id: 'holdout', task: 'private-case', scope: 'validation' }],
  }
  bindTrial(run, row, ticket)
  return { run, ticket, original, tool: diagnoseTrial(run, [row], [], signal) }
}

test('only a confirmed public receipt is eligible, with no host fallback or caller-supplied mounts', async t => {
  const scratch = await mkdtemp(join(tmpdir(), 'diagnostic-snapshot-'))
  t.after(() => rm(scratch, { recursive: true, force: true }))
  environment(t, { HG_BWRAP_BIN: '/missing/private-launcher', TMPDIR: scratch })
  const { tool, original, ticket } = fixture()
  assert.equal(tool.name, 'diagnose_trial')
  assert.equal(tool.parameters.additionalProperties, false)
  const args = { execution, code: 'print("private-message")' }
  for (const extra of [{ execution: 'holdout' }, { runtime: 'shell' }, { code: ' ' }, { mounts: ['/'] }]) {
    const result = await tool.execute({ ...args, ...extra }) as { ok: boolean; error: string }
    assert.equal(result.ok, false)
    assert.doesNotMatch(JSON.stringify(result), /private-|隔离|iVBOR/)
  }
  for (const runtime of ['python', 'node']) {
    const result = await tool.execute({ ...args, runtime }) as { ok: boolean; error: string }
    assert.equal(result.ok, false)
    assert.match(result.error, /隔离/)
    assert.doesNotMatch(JSON.stringify(result), /private-|iVBOR/)
  }
  original.output = 'modified'
  const altered = await tool.execute(args) as { ok: boolean; error: string }
  assert.equal(altered.ok, false)
  assert.doesNotMatch(JSON.stringify(altered), /private-|隔离|iVBOR/)
  ticket.answerDigest = digest(original)
  ticket.status = 'failed'
  const failed = await tool.execute(args) as { ok: boolean }
  assert.equal(failed.ok, false)
  assert.doesNotMatch(JSON.stringify(failed), /private-|隔离|iVBOR/)
  await assert.rejects(fixture(AbortSignal.abort()).tool.execute(args), { name: 'AbortError' })
  assert.deepEqual(await readdir(scratch), [])
})

test('Python reads submitted PNG bytes in a fresh offline sandbox, with no grading data or writable snapshot', native, async t => {
  environment(t, { HG_DIAGNOSTIC_CANARY: 'private-env' })
  const { tool, run } = fixture()
  const saved = structuredClone(run)
  const code = `import os, socket, struct, zlib
from pathlib import Path
assert "HG_DIAGNOSTIC_CANARY" not in os.environ and not Path("/home").exists()
assert reference == trial == "" and not sources
assert sorted(os.listdir()) == ["artifacts", "repo"]
assert os.listdir("artifacts") == ["schedule.png"] and os.listdir("repo") == ["app.js"]
scratch = Path("/tmp/ephemeral")
assert not scratch.exists()
scratch.write_text("one turn")
image = Path("artifacts/schedule.png")
for action in (lambda: image.write_text("overwrite"), socket.socket, os.fork):
    try: action()
    except OSError: continue
    raise AssertionError("isolation")
data = image.read_bytes()
assert data[:8] == bytes.fromhex("89504e470d0a1a0a")
print(*struct.unpack(">II", data[16:24]), *zlib.decompress(data[41:52]))`
  for (let turn = 0; turn < 2; turn++) {
    assert.deepEqual(await tool.execute({ execution, code }), {
      execution, runtime: 'python', diagnosticOnly: true, files: ['artifacts/schedule.png', 'repo/app.js'],
      ok: true, stdout: '1 1 1 0 255\n', stderr: '', exitCode: 0,
    })
  }
  assert.deepEqual(run, saved)
})

test('Node exercises the submitted app.js against a mock DOM without replacing the original verdict', native, async t => {
  environment(t, { HG_DIAGNOSTIC_CANARY: 'private-env' })
  const { tool, run } = fixture()
  const saved = structuredClone(run)
  const result = await tool.execute({ execution, runtime: 'node', code: `
    const assert = require('node:assert/strict')
    const fs = require('node:fs')
    assert.equal(process.env.HG_DIAGNOSTIC_CANARY, undefined)
    assert.equal(process.permission.has('net'), false)
    assert.throws(() => require('node:child_process').spawnSync(process.execPath, ['--version']))
    assert.throws(() => fs.writeFileSync('repo/app.js', 'other'))
    assert.throws(() => fs.readFileSync('/etc/passwd'))
    const button = {}
    global.document = { value: 7, querySelector: name => name === '#double' && button }
    require('./repo/app.js')
    button.onclick()
    console.log(JSON.stringify({ status: 'pass', value: document.value }))
  ` })
  assert.deepEqual(result, {
    execution, runtime: 'node', diagnosticOnly: true, files: ['artifacts/schedule.png', 'repo/app.js'],
    ok: true, stdout: '{"status":"pass","value":14}\n', stderr: '', exitCode: 0,
  })
  assert.deepEqual(run, saved)
})

test('Node shares output screening, byte limits, deadline and cancellation with isolated Python', native, async t => {
  const scratch = await mkdtemp(join(tmpdir(), 'diagnostic-snapshot-'))
  t.after(() => rm(scratch, { recursive: true, force: true }))
  environment(t, { HG_CUSTOMIZATION_ANALYSIS_OUTPUT_BYTES: '32', HG_CUSTOMIZATION_TEST_API_KEY: 'private-canary-123', TMPDIR: scratch })
  const { tool } = fixture()
  const invoke = async (code: string) => await tool.execute({ execution, runtime: 'node', code }) as {
    ok: boolean; stdout?: string; truncated?: boolean; detailsWithheld?: boolean; error: string
  }
  const example = await invoke('console.log("<think>example</think>")')
  assert.equal(example.stdout?.trim(), '<think>example</think>')
  const blocked = await invoke('console.log("private-" + "canary-123")')
  assert.equal(blocked.ok, false)
  assert.equal(blocked.detailsWithheld, true)
  assert.equal(blocked.stdout, undefined)
  assert.doesNotMatch(JSON.stringify(blocked), /private-/)
  const over = await invoke('console.log("a".repeat(64))')
  assert.equal(over.ok, false)
  assert.equal(over.truncated, true)
  assert.equal(over.stdout, 'a'.repeat(32))
  const controller = new AbortController()
  const code = 'while(true) {}'
  const pending = fixture(controller.signal).tool.execute({ execution, runtime: 'node', code })
  controller.abort()
  await assert.rejects(pending, { name: 'AbortError' })
  process.env.HG_CUSTOMIZATION_ANALYSIS_TIMEOUT_MS = '150'
  assert.match((await invoke(code)).error, /超时/)
  delete process.env.HG_CUSTOMIZATION_ANALYSIS_TIMEOUT_MS
  process.env.HG_CUSTOMIZATION_ANALYSIS_MEMORY_MIB = '1'
  const limited = await invoke('console.log("private-message")')
  assert.equal(limited.ok, false)
  assert.match(limited.error, /隔离/)
  assert.doesNotMatch(JSON.stringify(limited), /private-|\/usr\//)
  assert.deepEqual(await readdir(scratch), [])
})

test('opt-in replay mounts the public input and observed response only, without live service or scoring keys', native, async () => {
  const { tool, run, ticket, original } = fixture()
  const row = run.comparisons![0]
  row.check.fileTask!.service = { routes: [
    { method: 'GET', path: '/quote', response: 'first', to: 'next', expect: 'forbidden' },
    { method: 'GET', path: '/quote', from: 'next', response: 'unvisited', expect: 'forbidden' },
  ] }
  // A fallback and a state-specific route cannot coexist.
  row.check.fileTask!.service.initial = 'before'
  row.check.fileTask!.service.routes[0].from = 'before'
  original.service = { calls: [{ method: 'GET', path: '/quote', status: 200 }], state: 'next' }
  ticket.input = taskInput(row.check)
  ticket.answerDigest = digest(original)
  bindTrial(run, row, ticket)
  const code = `
import json
trial=json.load(open("trial.json"))
assert open("inputs/input.txt").read()=="private-input"
assert trial["localResponses"][0]["body"]=="first"
assert not any(key in str(trial) for key in ("unvisited", "forbidden", "private-reference", "private-grading"))
print("matched")`
  const result = await tool.execute({ execution, includeContext: true, code }) as { stdout: string }
  assert.equal(result.stdout, 'matched\n')
  row.check.fileTask!.inputs['input.txt'] = 'later'
  const stale = await tool.execute({ execution, includeContext: true, code }) as { ok: boolean }
  assert.equal(stale.ok, false)
})
