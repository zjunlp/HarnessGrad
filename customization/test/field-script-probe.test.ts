import { candidateTrial } from './public-trial-fixture.ts'
import assert from 'node:assert/strict'
import { scriptPair } from '../src/field/script-pair.ts'
import type { ScriptBatch } from '../src/script-probe-contract.ts'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import type { ActivityTrace, Comparison, Run, Skill } from '../contract.ts'
import type { Context } from '../src/acceptance.ts'
import { currentActivity, withActivity } from '../src/activity.ts'
import { workspace } from '../src/acceptance-evidence.ts'
import { publicFiles } from '../src/file-task.ts'
import type { Runtime } from '../src/config.ts'
import { consoleSnapshot } from '../src/console-snapshot.ts'
import { probeScript, probeScriptTool } from '../src/dependency-probe.ts'
import { runWorkspace } from '../src/environments/index.ts'
import { digest } from '../src/execution.ts'
import { publicProbeFiles, publicProbes } from '../src/public-evidence.ts'
import { fieldSession } from '../src/field/session.ts'
import { publicText } from '../src/knowledge-filter.ts'

const native = { skip: process.env.HG_BWRAP_BIN || process.env.HG_CODEX_BIN ? false : 'Set HG_BWRAP_BIN for Bubblewrap' }
const model = { model: 'offline', apiKey: 'offline-only-fixture', baseUrl: 'https://offline.invalid' }
const path = 'scripts/main.py'
const tool = 'probe_script'
const target = { component: 'sample', path }
const entry: Skill = {
  name: 'sample', summary: 'test', kind: 'tool', entry: path,
  markdown: '---\nname: sample\ndescription: sample\n---\nRun scripts/main.py',
  files: { 'lib/other.py': 'print(1)', [path]: `
from pathlib import Path
import sys, time, socket
assert not Path('/tmp/generator').exists()
assert not Path('prior').exists()
Path('prior').write_text('done')
try:
    socket.socket()
    raise RuntimeError()
except PermissionError:
    pass
if "fail" in sys.argv:
    sys.exit(7)
if "slow" in sys.argv:
    print("partial", flush=True)
    time.sleep(5)
if "write" in sys.argv:
    Path("out.txt").write_text(Path("in.txt").read_text().upper())
print("private-response", sys.stdin.read())
` },
}
const generate = (rows: unknown) => 'print(' + JSON.stringify(JSON.stringify(rows)) + ')'
const proposal = { findings: [], limitations: ['No formal trials.'], disputes: [] }

type Call = (name: string, args?: Record<string, unknown>) => Promise<Record<string, any>>
type Review = (call: Call, exposed: boolean, session: Parameters<Context['session']>[0]) => Promise<void>
function fixture(t: TestContext, skills = [structuredClone(entry)], baseline?: Skill[]) {
  const root = mkdtempSync(join(tmpdir(), 'hg-field-script-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const run: Run = {
    id: 'example', title: 'Offline', goal: 'Check a script.', stage: 'validating', mode: 'offline',
    deliveryReview: true, skills, selectedAttempt: 1, comparisons: [],
    attempts: [{ skills: structuredClone(skills), reason: 'one', changes: [] }],
    planner: 'offline', actor: 'offline', harnessVersion: 'test', activities: [], createdAt: 1, updatedAt: 1,
    reference: 'reserved-fixture', executionHistory: [],
  }
  workspace(run).field = {}
  const logs: string[] = []
  const traces: ActivityTrace[] = []
  const unexpected = async () => assert.fail('unexpected dispatch')
  function review(script: Review, signal = t.signal, onLog?: (text: string) => void) {
    return fieldSession({
      run, baseline, request: { signal, model }, environmentRoot: root,
      log(text, trace) { logs.push(text); traces.push({ ...currentActivity(), ...trace }); onLog?.(text) },
      async session(input) {
        const exposed = input.tools.some(t => t.name === tool)
        await script(async (name, args = {}) => {
          input.onModelActivity?.('started')
          input.onModelActivity?.('completed')
          return await input.tools.find(t => t.name === name)!.execute(args) as Record<string, any>
        }, exposed, input)
      },
    }, { checkIndependent: unexpected, execute: unexpected })
  }
  return { review, run, logs, traces, root }
}

test('the same direct script input works in development and review, with separate targets and private replay', native, async t => {
  const { review, run } = fixture(t, [structuredClone(entry)], [structuredClone(entry)])
  const author = probeScriptTool({ signal: t.signal, skills: n => n === 2 ? [entry] : undefined })
  const args = { ...target, argv: ['write'], stdin: 'message', inputs: { 'in.txt': 'Mixed Case' }, outputs: ['out.txt'] }
  for (const key of ['read', 'replay', 'side', 'publicInput', 'code']) {
    assert.ok(!Object.hasOwn(author.parameters.properties as object, key))
    const result = await author.execute({ ...args, candidate: 2, [key]: 1 })
    assert.partialDeepStrictEqual(result, { ok: false })
  }
  const original = await author.execute({ ...args, candidate: 2 }) as Awaited<ReturnType<typeof probeScript>>
  assert.deepEqual(original.artifacts, { 'out.txt': 'MIXED CASE' })
  assert.ok(original.dependencies?.sha256)
  await review(async (call, exposed, session) => {
    assert.ok(exposed)
    const registered = session.tools.filter(t => t.name === author.name)
    assert.equal(registered.length, 1)
    assert.ok(session.tools.some(t => t.name === 'check_evaluation_controls'))
    const fields = registered[0].parameters.properties as Record<string, unknown>
    for (const key of ['candidate', 'example']) {
      assert.ok(!Object.hasOwn(fields, key))
      assert.ok((await call(author.name, { ...args, [key]: 2 })).error)
    }
    assert.equal(run.acceptance?.field?.scriptProbes, undefined)
    const submitted = await call(author.name, args)
    const first = await call(author.name, submitted.actions.read)
    assert.equal(first.variants[0].result.stdout, original.stdout)
    assert.deepEqual(first.variants[0].result.artifacts, original.artifacts)
    assert.equal(first.variants[0].result.componentSha256, original.componentSha256)
    assert.equal(first.variants[0].result.dependencySha256, original.dependencies?.sha256)
    const replay = await call(author.name, submitted.actions.replayOther)
    assert.equal(replay.comparison.items[0].requestedText, 'identical')
    assert.ok((await call(author.name, { ...submitted.actions.replayOther, inputs: {} })).error)
    assert.deepEqual(publicProbes(run, 1), [])
    assert.deepEqual(run.executionHistory, [])
    assert.partialDeepStrictEqual(await call('submit_assessment', proposal), { saved: true })
  })
})

test('locked scripts run on fresh generated fixtures and retain timings privately without issuing grades', native, async t => {
  const { review, run, logs } = fixture(t)
  const code = `import json
from pathlib import Path
assert not reference and not trial and not sources and "records" not in globals()
assert not Path('/work/.agents').exists()
Path('/tmp/generator').write_text('temporary')
print(json.dumps([
    dict(name='private-generated', argv=['write'], inputs={'in.txt':'private-data'}, outputs=['out.txt'], stdin='private-text'),
    dict(argv=['fail']),
    dict(argv=['slow'], timeout=0.3),
    {}
]))`
  await review(async (call, exposed) => {
    assert.ok(exposed)
    const before = await call('acceptance_state')
    assert.deepEqual(before.scriptProbes.entries, [target])
    const proofs = structuredClone(run.acceptance!.proofs)
    const result = await call(tool, { ...target, code, timeout: 4 })
    assert.partialDeepStrictEqual(result, {
      diagnosticOnly: true, index: 1, state: 'complete', total: 4, observed: 4, errors: 1, timeouts: 1,
      variants: [
        { ok: true, exitCode: 0, files: ['out.txt'], timing: { requestedMs: 4000, sandboxReady: true, timedOut: false } },
        { ok: false, exitCode: 7 }, { ok: false, timing: { requestedMs: 300, timedOut: true } }, { ok: true },
      ],
    })
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE-DATA|private-response|partial/)
    const after = await call('acceptance_state')
    assert.deepEqual(after.evidence, before.evidence)
    assert.deepEqual(run.acceptance!.proofs, proofs)
    assert.deepEqual(after.calculations, [])
    assert.equal(after.toolDiagnostics, undefined)
    assert.equal(after.scriptProbes.batches[0].observed, 4)
    assert.doesNotMatch(JSON.stringify(after.scriptProbes), /private-/)
    const saved = await call(tool, { read: 1, item: 1 })
    assert.equal(saved.code, code)
    assert.equal(saved.variants.length, 1)
    const first = saved.variants[0].result
    assert.equal(first.artifacts['out.txt'], 'PRIVATE-DATA')
    assert.equal(first.stdout, 'private-response private-text\n')
    assert.equal(first.dependencySha256.length, 64)
    assert.ok(first.timing.durationMs > 0)
    first.ok = false
    const again = await call(tool, { read: 1 })
    assert.equal(again.variants[0].result.ok, true)
    const timed = again.variants[2].result
    assert.equal(timed.timing.timedOut, true)
    if (timed.stdout) assert.equal(timed.stdout, 'partial\n')
    assert.equal(timed.command.program, 'python3')
    assert.deepEqual(timed.command.argv, ['slow'])
    assert.partialDeepStrictEqual(await call('submit_assessment', proposal), { saved: true })
  })
  assert.deepEqual(run.comparisons, [])
  assert.deepEqual(run.executionHistory, [])
  const field = run.acceptance!.field!
  assert.equal(field.report?.coverage.cases, 0)
  run.stage = 'ready'
  const projected = consoleSnapshot(run, { actor: model, planner: model } as Runtime)
  assert.doesNotMatch(JSON.stringify([projected.acceptance, logs]), /private-|generator|out\.txt|scriptProbes/i)
})

test('an interrupted batch keeps its measured prefix and binds it to the review and exact component', native, async t => {
  const { review, run } = fixture(t)
  const abort = new AbortController()
  await assert.rejects(review(async call => {
    await call(tool, { ...target, code: generate([{}, { argv: ['slow'] }]) })
  }, abort.signal, text => { if (text.includes('1/2')) setTimeout(() => abort.abort(), 50) }), { name: 'AbortError' })
  run.acceptance = JSON.parse(JSON.stringify(run.acceptance))
  await review(async call => {
    assert.partialDeepStrictEqual((await call('acceptance_state')).toolDiagnostics,
      [{ tool, stage: 'execute', reason: 'interrupted' }])
    const saved = await call(tool, { read: 1 })
    assert.partialDeepStrictEqual(saved, { state: 'interrupted', observed: 1, errors: 0, total: 2 })
    assert.equal(saved.variants[0].result.ok, true)
    assert.equal(saved.variants[1].result, null)
    const batch = run.acceptance!.field!.scriptProbes![0]
    batch.results[0].exitCode = 12
    assert.match((await call(tool, { read: 1 })).error, /已变化/)
    run.skills![0].files![path] = 'print(3)'
    assert.match((await call(tool, { ...target, code: generate([{}]) })).error, /已变化/)
    assert.partialDeepStrictEqual((await call('acceptance_state')).toolDiagnostics.slice(-2),
      [{ stage: 'read', reason: 'changed' }, { stage: 'access', reason: 'changed' }])
    run.skills![0].files![path] = entry.files![path]
    // Restoring the script changes the component shown in the last read.
    // The reviewer must see the restored version before signing off.
    assert.ok((await call('submit_assessment', proposal)).error)
    await call('acceptance_state')
    assert.partialDeepStrictEqual(await call('submit_assessment', proposal), { saved: true })
  })
})

test('only script-bearing locks expose diagnostics; reject invalid or protected inputs before running the batch', native, async t => {
  await fixture(t, []).review(async (call, exposed) => {
    assert.equal(exposed, false)
    assert.equal((await call('acceptance_state')).scriptProbes, undefined)
    await call('submit_assessment', proposal)
  })
  const { review, run } = fixture(t)
  await review(async call => {
    const args = { ...target, code: generate([{}]) }
    for (const override of [
      { path: 'lib/other.py' }, { candidate: 1 }, { read: 1 }, { timeout: 0 },
      { code: 'print(3)' }, { code: 'print(unknown)' }, { code: 'print(\'[{"stdin":"x","stdin":"y"}]\')' },
      ...[{ component: 'other' }, { path }, { example: 1 }, { timeout: -1 }, { inputs: { '../outside': 'x' } },
        { stdin: 'offline-only-fixture' }, { argv: ['offline-only-fixture'] }, { inputs: { data: 'offline-only-fixture' } },
        { inputs: { input: 'offline-only-fixture' } }, { outputs: ['/tmp/out'] }].map(v => ({ code: generate([{}, v]) })),
    ]) assert.ok((await call(tool, { ...args, ...override })).error, JSON.stringify(override))
    assert.equal(run.acceptance?.field?.scriptProbes, undefined)
    const kinds = run.acceptance!.field!.toolDiagnostics!.map(d => d.kind)
    assert.equal(kinds.filter(k => k === 'invalid_timeout').length, 2)
    assert.equal(kinds.filter(k => k === 'invalid_files').length, 2)
    await call('submit_assessment', proposal)
  })
})

test('diagnostics cannot open grades or stand in for a review of an actual submission', async t => {
  const { review, root, run } = fixture(t)
  const row: Comparison = {
    kind: 'development', candidateOnly: true, source: 'user',
    check: { label: 'public', purpose: 'check', prompt: 'input', expected: 'yes', match: 'exact' },
  }
  const id = 'submission'
  const ticket = candidateTrial(run, row, digest('test'))
  const { version } = ticket
  const result = await runWorkspace({
    root, projectId: run.id, attemptId: id, operationId: id, version, prompt: row.check.prompt,
  }, () => ({ output: 'yes', skillRead: null }))
  row.executionIds = { candidate: id }
  row.candidate = { ...result.answer, durationMs: 5 }
  row.candidateVerdict = { status: 'pass', reason: 'match' }
  run.executionHistory!.push({
    ...ticket, id, side: 'candidate', revision: 1,
    status: 'completed', task: row.check.label, at: 1, scope: row.kind,
    answerDigest: digest(row.candidate), receipt: result.receipt,
  })
  run.comparisons!.push(row)
  await review(async call => {
    await call('inspect_records', { cites: ['E1C'], sections: ['check'] })
    assert.deepEqual((await call('acceptance_state')).scriptProbes.entries, [target])
    assert.partialDeepStrictEqual(await call('submit_assessment', proposal), { saved: true })
  })
  assert.equal(run.acceptance?.field?.scriptProbes, undefined)
})

test('a starting script receives the exact generated bytes through replay even with a shared path', native, async t => {
  const prior = structuredClone(entry)
  prior.files![path] = prior.files![path].replace('.upper()', '.lower()')
  const { review, run } = fixture(t, [structuredClone(entry)], [prior])
  await review(async call => {
    const code = `import json, secrets
print(json.dumps([dict(name="random", stdin=secrets.token_hex(), argv=["write"], inputs={"in.txt":"Some Text"}, outputs=["out.txt"])]))`
    const state = await call('acceptance_state')
    assert.deepEqual(state.scriptProbes.originalEntries, [target])
    assert.equal(state.scriptProbes.side, 'candidate')
    const first = await call(tool, { ...target, code, timeout: 3 })
    const replay = { ...target, replay: first.index, side: 'original' }
    for (const override of [{ replay: 0 }, { replay: 2 }, { code }, { side: 'other' }, { timeout: 1 }, { path: 'unknown' }])
      assert.ok((await call(tool, { ...replay, ...override })).error)
    assert.deepEqual(first.actions, { read: { read: 1 }, replayOther: replay })
    const second = await call(tool, first.actions.replayOther)
    assert.deepEqual(second.actions, { read: { read: 2 } })
    assert.partialDeepStrictEqual(second.comparison, {
      from: 1, to: 2, fromSide: 'candidate', toSide: 'original',
      items: [{ item: 1, requestedText: 'different', first: { state: 'completed', extraFiles: 1 }, replay: { state: 'completed', extraFiles: 1 } }],
    })
    assert.doesNotMatch(JSON.stringify(second.comparison), /some text|\.txt|write/i)
    assert.deepEqual((await call(tool, second.actions.read)).comparison, second.comparison)
    assert.equal(second.replay, 1)
    assert.equal(second.side, 'original')
    assert.equal(second.index, 2)
    const [a,b] = await Promise.all([1,2].map(async read => (await call(tool, { read })).variants[0]))
    assert.deepEqual(a.request, b.request)
    assert.equal(a.result.stdout, b.result.stdout)
    assert.equal(a.result.artifacts['out.txt'], 'SOME TEXT')
    assert.equal(b.result.artifacts['out.txt'], 'some text')
    assert.notEqual(a.result.componentSha256, b.result.componentSha256)
    assert.equal(run.comparisons?.length, 0)
    run.acceptance!.field!.scriptProbes![0].variants[0].request.stdin = 'replaced'
    assert.ok((await call(tool, replay)).error)
    assert.equal((await call(tool, { read: 2 })).comparison, undefined)
    prior.files![path] += '\nprint("changed")'
    assert.ok((await call(tool, { read: 2 })).error)
    assert.ok((await call(tool, { ...target, code })).error)
    prior.files![path] = prior.files![path].split('\nprint("changed")')[0]
    assert.partialDeepStrictEqual(await call('submit_assessment', proposal), { saved: true })
  })
})

test('a removed script can be diagnosed without pretending it exists in the candidate', native, async t => {
  const { review } = fixture(t, [], [structuredClone(entry)])
  await review(async call => {
    const { scriptProbes } = await call('acceptance_state')
    assert.deepEqual(scriptProbes.entries, [])
    assert.deepEqual(scriptProbes.originalEntries, [target])
    const args = { ...target, code: generate([{}]) }
    assert.ok((await call(tool, args)).error)
    const first = await call(tool, { ...args, side: 'original' })
    assert.equal(first.observed, 1)
    assert.equal(first.side, 'original')
    assert.ok((await call(tool, { ...target, replay: 1 })).error)
    assert.partialDeepStrictEqual(await call('submit_assessment', proposal), { saved: true })
  })
})

function fileTrial(t: TestContext, root: string, run: Run) {
  return async (id: string, kind: Comparison['kind'], data: string) => {
    const row: Comparison = {
      kind, candidateOnly: true, source: 'user',
      check: { label: 'files', purpose: 'check', prompt: 'convert the file', expected: '', match: 'exact',
        fileTask: { inputs: { 'in.txt': data }, actorView: 'daily', deliverables: ['private-collector.txt'], outputs: {} } },
    }
    const ticket = candidateTrial(run, row, digest('test'))
    const { version } = ticket
    const saved = await runWorkspace({
      root, projectId: run.id, attemptId: id, operationId: id, version, prompt: row.check.prompt,
      files: publicFiles(row.check), signal: t.signal,
    }, () => ({ output: 'private-answer', artifacts: { 'private-collector.txt': 'private-content' }, skillRead: null }))
    row.executionIds = { candidate: id }
    row.candidate = { ...saved.answer, durationMs: 7 }
    row.candidateVerdict = { status: 'uncertain', reason: 'inventory' }
    run.executionHistory!.push({
      ...ticket, id, side: 'candidate', revision: 1,
      status: 'completed', task: row.check.label, at: 1, scope: row.kind,
      answerDigest: digest(row.candidate), receipt: saved.receipt,
    })
    run.comparisons!.push(row)
    return row
  }
}

test('public script diagnostics distinguish exit, missing files and truncation while keeping reviewer details private', native, async t => {
  const { root, run, review } = fixture(t)
  await fileTrial(t, root, run)('example1', 'development', 'Mixed Case')
  const env = process.env
  t.after(() => { process.env = env })
  const sample = { ...target, publicInput: 'E1C', outputs: ['out.txt', 'review-only.txt'] }
  await review(async call => {
    await call('inspect_records', { cites: ['E1C'], sections: ['check'] })
    const hidden = await call(tool, { ...target, code: generate([{ argv: ['fail', 'private-arg'] }]) })
    assert.equal(hidden.observed, 1)
    const failed = await call(tool, { ...sample, argv: ['fail', 'review-arg'] })
    assert.equal(failed.variants[0].exitCode, 7)
    const missing = await call(tool, { ...sample, argv: ['write', 'review-arg'] })
    assert.equal(missing.variants[0].exitCode, 0)
    assert.match(missing.variants[0].error, /review-only\.txt/)
    process.env = { ...env, HG_CUSTOMIZATION_ANALYSIS_OUTPUT_BYTES: '16' }
    const clipped = await call(tool, { ...sample, argv: ['write', 'review-arg'] })
    process.env = env
    assert.equal(clipped.variants[0].truncated, true)
    const saved = await call(tool, missing.actions.read)
    assert.equal(saved.variants[0].result.artifacts['out.txt'], 'MIXED CASE')
    assert.partialDeepStrictEqual(await call('submit_assessment', proposal), { saved: true })
  })
  run.acceptance = JSON.parse(JSON.stringify(run.acceptance))
  assert.deepEqual(publicProbes(run, 1), [])
  const batches = run.acceptance!.field!.scriptProbes!
  for (const batch of batches) assert.equal(publicProbeFiles(run, 1, batch.receipt), undefined)
})

test('a cited public file diagnostic uses verified visible bytes without an answer, hidden collection name or another author', native, async t => {
  const original = structuredClone(entry)
  original.files![path] = original.files![path].replace('.upper()', '.lower()')
  const { root, run, review, logs } = fixture(t, [structuredClone(entry)], [original])
  const trial = fileTrial(t, root, run)
  const row = await trial('example1', 'development', 'Mixed Case')
  await trial('example2', 'validation', 'private-input')
  const sample = { ...target, publicInput: 'E1C', argv: ['write'], outputs: ['out.txt'] }
  await review(async call => {
    await call('inspect_records', { cites: ['E1C'], sections: ['check'] })
    const first = await call('acceptance_state')
    assert.deepEqual(first.scriptProbes.publicInputs, [{ cite: 'E1C', example: 1, inputs: ['in.txt'], outputs: [] }])
    for (const extra of [{ code: generate([{}]) }, { replay: 1 }, { publicInput: 'E2C' },
      { publicInput: 'E1O' }, { argv: ['offline-only-fixture'] }, { outputs: ['../invalid'] }, { inputs: {} }])
      assert.ok((await call(tool, { ...sample, ...extra })).error, JSON.stringify(extra))
    const failures = (await call('acceptance_state')).toolDiagnostics
    // A private citation and an absent one produce the same diagnosis.
    assert.deepEqual(run.acceptance!.field!.toolDiagnostics!.slice(2, 4).map(d => d.kind),
      ['public_input', 'public_input'])
    assert.deepEqual(failures.filter((d: any) => d.reason === 'public_input')
      .map(({ hint: _, ...d }: any) => d), [
      { tool, stage: 'source', reason: 'public_input', index: 4, count: 4 },
    ])
    assert.doesNotMatch(JSON.stringify([failures, logs, run.acceptance?.field?.toolDiagnostics]),
      /private-|E[12][CO]|reserved-fixture|out\.txt|Mixed Case|\.\.\/invalid/)
    assert.equal(run.acceptance!.field!.scriptProbes, undefined)
    const firstResult = await call(tool, sample)
    assert.partialDeepStrictEqual(firstResult, {
      index: 1, diagnosticOnly: true, publicInput: 'E1C', state: 'complete', total: 1, errors: 0, timeouts: 0,
    })
    const paired = await call(tool, firstResult.actions.replayOther)
    assert.equal(paired.comparison.items[0].requestedText, 'different')
    assert.equal(paired.publicInput, 'E1C')
    assert.equal(paired.errors, 0)
    for (const read of [1, 2]) {
      const saved = await call(tool, { read })
      assert.equal(saved.code, undefined)
      assert.doesNotMatch(JSON.stringify(saved), /private-(?:answer|input|content|collector)/)
      assert.deepEqual(saved.variants[0].request.inputs, { 'in.txt': 'Mixed Case' })
      assert.equal(saved.variants[0].result.artifacts['out.txt'], read === 1 ? 'MIXED CASE' : 'mixed case')
    }
    assert.deepEqual((await call('acceptance_state')).evidence, first.evidence)
    row.check.fileTask!.inputs['in.txt'] = 'altered'
    assert.ok((await call(tool, { read: 2 })).error)
    assert.ok((await call(tool, { ...target, replay: 1 })).error)
    row.check.fileTask!.inputs['in.txt'] = 'Mixed Case'
    assert.partialDeepStrictEqual(await call('submit_assessment', proposal), { saved: true })
  })
  assert.equal(run.executionHistory!.length, 2)
  assert.doesNotMatch(JSON.stringify(logs), /private-(?:answer|input|content|collector)|Mixed Case/)
})

test('replay summaries require the same inputs and never turn missing files or timeouts into matches', () => {
  const sample = { name: 'input', request: { ...target, inputs: { f: '10' }, outputs: ['g'] } }
  const good = { ok: true, artifacts: { g: 'a' } }
  const timeout = { ok: false, timing: {
    sandboxReady: true, timedOut: true, durationMs: 1550, requestedMs: 1500, operatorMs: null, limitMs: 1500,
  } }
  const from: ScriptBatch = {
    ...target, index: 1, at: 1, side: 'candidate', version: 'v', receipt: 'source',
    variants: [sample, sample, sample, sample, sample], results: [good, timeout, good, good],
  }
  const to: ScriptBatch = {
    ...structuredClone(from), side: 'original', index: 2, replay: 1,
    results: [good, good, { ok: true }, { ...good, truncated: true }, good],
  }
  const result = scriptPair(to, from).comparison!
  assert.deepEqual(result.items.map(r => r.requestedText), ['identical', 'unknown', 'unknown', 'unknown', 'unknown'])
  assert.deepEqual(result.items.map(r => r.first.state), ['completed', 'timeout', 'completed', 'completed', 'unobserved'])
  assert.equal(result.items[1].first.limitMs, 1500)
  assert.deepEqual(scriptPair(to, from, 2).comparison!.items, [result.items[1]])
  assert.deepEqual(scriptPair({ ...to, replay: 5 }, from), {})
  to.variants[0].request.inputs!.f = '11'
  assert.deepEqual(scriptPair(to, from), {})
})

test('a failed call has one private host diagnosis, a coarse public phase and no grading effect', native, async t => {
  const { review, run, logs, traces } = fixture(t)
  const stamp = crypto.randomUUID()
  const runtime = { actor: model, planner: model } as Runtime
  const raw = /raw-argument|raw-error|client-name|reserved-fixture|offline-only-fixture|private-response|Traceback|SyntaxError|RuntimeError|scripts\/main|\.py|E9C/
  await assert.rejects(review(async (call, _, session) => {
    const before = await call('acceptance_state')
    const receipt = await call(tool, { ...target, code: generate([{ argv: ['fail'] }]) })
    assert.equal(receipt.errors, 1)
    assert.equal((await call('acceptance_state')).toolDiagnostics, undefined)
    withActivity({ tool, operationId: stamp, state: 'rejected', toolFailure: 'invalid_arguments' }, () =>
      session.onToolRejection!('raw-argument: raw-error'))
    const failures = [
      [{ ...target, component: 'client-name', code: 'pass' }, 'request', 'entry'],
      [{ ...target, replay: 999 }, 'source', 'replay'],
      [{ read: 999 }, 'read', 'invalid_read'],
      [{ ...target, publicInput: 'E9C' }, 'source', 'public_input'],
      [{ ...target, code: 'raise RuntimeError("raw-error")' }, 'generate', 'execution'],
      [{ ...target, code: 'pass' }, 'generate', 'empty'],
      [{ ...target, code: 'print("raw-error")' }, 'validate', 'json'],
      [{ ...target, code: generate([{ name: 'client-name' }, { name: 'client-name' }]) }, 'validate', 'variants'],
      [{ ...target, code: 'import json; print(json.dumps([{"stdin": " ".join(("Authorization: Bearer", "secret-token"))}]))' }, 'generate', 'unavailable'],
    ] as const
    for (const [args, stage, kind] of failures) {
      const response = await call(tool, args)
      assert.ok(response.error)
      assert.doesNotMatch(JSON.stringify(response), raw)
      assert.partialDeepStrictEqual(run.acceptance?.field?.toolDiagnostics?.at(-1), { tool, stage, kind })
    }
    const field = run.acceptance!.field!
    const records = field.toolDiagnostics!
    assert.equal(records.length, failures.length + 1)
    assert.partialDeepStrictEqual(records[0], { tool, operationId: stamp, stage: 'dispatch', kind: 'invalid_arguments' })
    for (const d of records) {
      assert.deepEqual(Object.keys(d).sort(), ['at', 'kind', 'operationId', 'stage', 'tool'])
      assert.equal(traces.filter(t => t.operationId === d.operationId && t.state === 'rejected').length, 1)
    }
    assert.equal(logs.filter(line => line.includes('（需处理）输入选择')).length, 2)
    assert.equal(logs.filter(line => line.includes('（需处理）生成输入')).length, 3)
    assert.equal(logs.filter(line => line.includes('（需处理）输入校验')).length, 2)
    assert.doesNotMatch(JSON.stringify([records, logs, traces]), raw)
    assert.equal(field.scriptProbes?.length, 1)
    const after = await call('acceptance_state')
    assert.deepEqual(after.evidence, before.evidence)
    assert.deepEqual(run.acceptance?.proofs, [])
    assert.equal(after.toolDiagnostics.length, records.length)
    assert.ok(after.toolDiagnostics.every((d: any) => d.count === 1))
    assert.equal(after.toolDiagnostics.at(-1).index, records.length)
    assert.ok(after.toolDiagnostics.every((d: any) => d.hint && !d.operationId))
    assert.doesNotMatch(JSON.stringify(after.toolDiagnostics), raw)
    after.toolDiagnostics[0].reason = 'raw-error'
    assert.doesNotMatch(JSON.stringify(records), raw)
    const view = consoleSnapshot(run, runtime)
    assert.doesNotMatch(JSON.stringify(view.acceptance), /toolDiagnostics|public_input|invalid_arguments/)
    const phrase = 'input timeout execution json replay entry'
    assert.equal(publicText(phrase), phrase)
  }), /验收尚未完成/)
  run.acceptance = JSON.parse(JSON.stringify(run.acceptance))
  const rows = run.acceptance!.field!.toolDiagnostics!
  Object.assign(rows.at(-1)!, { hint: 'raw-error', extra: 'client-name' })
  Object.assign(rows.at(-2)!, { kind: 'raw-error' })
  await review(async (call, _, session) => {
    const state = await call('acceptance_state')
    assert.doesNotMatch(JSON.stringify(state.toolDiagnostics), raw)
    assert.deepEqual((session.context as any).toolDiagnostics, state.toolDiagnostics)
    assert.equal(state.toolDiagnostics.length, rows.length - 1)
    await call(tool, { read: 999 })
    const repeated = (await call('acceptance_state')).toolDiagnostics
    assert.equal(repeated.length, state.toolDiagnostics.length)
    assert.partialDeepStrictEqual(repeated.at(-1), { reason: 'invalid_read', count: 2, index: rows.length })
    assert.equal(state.toolDiagnostics.at(-1).reason, 'unavailable')
    const retry = await call(tool, { ...target, replay: 1 })
    assert.equal(retry.index, 2)
    assert.equal(retry.errors, 1)
    assert.equal(rows.length, 11)
    assert.partialDeepStrictEqual(await call('submit_assessment', proposal), { saved: true })
  })
  run.stage = 'ready'
  assert.doesNotMatch(JSON.stringify(consoleSnapshot(run, runtime).acceptance), /toolDiagnostics|public_input|raw-error|client-name/)
  assert.equal(run.acceptance?.field?.report?.coverage.cases, 0)
})

test('failure phases stay local to concurrent tools and classify bounded generation without output', native, async t => {
  const { review, run, logs } = fixture(t)
  const env = process.env
  t.after(() => { process.env = env })
  await review(async call => {
    const results = await Promise.all([
      call(tool, { ...target, code: 'import time; time.sleep(0.05); raise ValueError("raw-error")' }),
      call('recompute_records', { cites: ['raw-cite'], code: 'pass' }),
      call('read_calculation', { index: 555 }),
      call(tool, { ...target, publicInput: 'raw-public' }),
    ])
    assert.ok(results.every(v => v.error))
    const records = run.acceptance!.field!.toolDiagnostics!
    assert.deepEqual(records.map(d => [d.tool, d.stage, d.kind].join('/')).sort(), [
      'probe_script/generate/execution',
      'probe_script/source/public_input', 'read_calculation/read/invalid_read', 'recompute_records/source/records',
    ])
    assert.equal(new Set(records.map(d => d.operationId)).size, results.length)
    for (const [config, code, kind] of [
      [{ HG_BWRAP_BIN: '/raw-host/missing' }, 'pass', 'sandbox'],
      [{ HG_CUSTOMIZATION_ANALYSIS_OUTPUT_BYTES: '16' }, 'print("raw-marker"*50)', 'output_limit'],
      [{ HG_CUSTOMIZATION_ANALYSIS_TIMEOUT_MS: '80' }, 'import time; time.sleep(1)', 'timeout'],
      [{}, 'import os; os.write(1, bytes([255]))', 'encoding'],
    ] as const) {
      process.env = { ...env, ...config }
      assert.ok((await call(tool, { ...target, code })).error)
      assert.partialDeepStrictEqual(records.at(-1), { tool, stage: 'generate', kind })
    }
    process.env = env
    assert.doesNotMatch(JSON.stringify([results, logs, records, (await call('acceptance_state')).toolDiagnostics]), /raw-|ValueError|os.write/)
    assert.equal(run.acceptance!.field!.scriptProbes, undefined)
    assert.equal(run.acceptance!.field!.calculations, undefined)
    assert.partialDeepStrictEqual(await call('submit_assessment', proposal), { saved: true })
  })
})

test('review can read a Node invocation and stderr without publishing private diagnostics', native, async t => {
  const path = 'scripts/check.cjs'
  const node: Skill = {
    name: 'check', summary: 'test',
    markdown: '---\nname: check\ndescription: check\n---\nRun scripts/check.cjs',
    files: { [path]: "console.error('private-unit-warning'); console.log(process.argv[2])" },
  }
  const { review, logs, run } = fixture(t, [node])
  await review(async (call, exposed) => {
    assert.equal(exposed, true)
    const input = { component: 'check', path }
    assert.deepEqual((await call('acceptance_state')).scriptProbes.entries, [input])
    const execution = await call(tool, { ...input, argv: ['private-value'] })
    assert.equal(execution.variants[0].ok, true)
    assert.doesNotMatch(JSON.stringify(execution), /private-/)
    const result = (await call(tool, execution.actions.read)).variants[0].result
    assert.partialDeepStrictEqual(result, {
      command: { cwd: '/work', program: 'node', entry: '.agents/skills/check/' + path, argv: ['private-value'] },
      exitCode: 0, stdout: 'private-value\n', stderr: 'private-unit-warning\n',
    })
    assert.partialDeepStrictEqual(await call('submit_assessment', proposal), { saved: true })
  })
  assert.doesNotMatch(JSON.stringify(logs), /private-value|private-unit-warning/)
  assert.deepEqual(publicProbes(run, 1), [])
})
