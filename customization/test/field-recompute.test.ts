import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { text } from 'node:stream/consumers'
import { test, type TestContext } from 'node:test'
import type { Comparison, Run, TaskService } from '../contract.ts'
import { EnvironmentIntegrityError, runWorkspace } from '../src/environments/index.ts'
import { readInteractionEvidence } from '../src/environments/interaction-evidence.ts'
import { digest, taskInput } from '../src/execution.ts'
import { assemble } from '../src/field/observations.ts'
import { workspace } from '../src/acceptance-evidence.ts'
import { bindReport, matchesFieldReport } from '../src/field/advice.ts'
import { checkOperations } from '../src/evaluation/service.ts'
import { serviceChecks } from '../src/service-contract.ts'
import type { FieldState } from '../src/field/types.ts'
import { calculationEvidence, observedService, recompute } from '../src/field/recompute.ts'
import { publicFiles } from '../src/file-task.ts'

const native = { skip: process.env.HG_BWRAP_BIN || process.env.HG_CODEX_BIN ? false : 'Set HG_BWRAP_BIN for Bubblewrap' }
const apiKey = 'reserved-model-credential'

function call(socketPath: string, method: string, path: string) {
  return new Promise<{ status?: number; body: string }>((resolve, reject) => {
    request({ socketPath, method, path, agent: false }, res => {
      text(res).then(body => resolve({ status: res.statusCode, body }), reject)
    }).on('error', reject).end()
  })
}

function fixture(t: TestContext, browser = false) {
  const root = mkdtempSync(join(tmpdir(), 'hg-recompute-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const service: TaskService = {
    initial: 'private-start',
    ...(browser && { browser: { title: 'Stock', intro: 'private-unread' } }),
    routes: [
      { method: 'GET', path: '/stock', from: 'private-start', to: 'private-end', response: '5',
        ...(browser && { label: 'Read' }), expect: 'forbidden' },
      { method: 'GET', path: '/stock', from: 'private-end', response: 'private-future',
        ...(browser && { label: 'Refresh' }), expect: 'forbidden' },
      { method: 'POST', path: '/submit', from: 'private-disabled', response: 'private-denied' },
    ],
  }
  const row: Comparison = {
    kind: 'validation', source: 'agent',
    check: {
      label: 'stock', prompt: 'Calculate', expected: 'private-expected', match: 'exact', purpose: 'private-purpose',
      scoring: { criteria: [{ id: 'cost', kind: 'python', script: 'private-script', requirement: 'private-criterion' }] },
      fileTask: {
        service, actorView: 'daily',
        inputs: { 'id.txt': 'A', 'units.bin': Buffer.from([0, 255, 3]).toString('base64') },
        deliverables: ['total.bin', 'id.csv', 'private-missing.txt'], outputs: { 'private-missing.txt': 'private-answer' },
        encodings: { 'units.bin': 'base64', 'total.bin': 'base64' },
      },
    },
  }
  const run: Run = {
    id: 'project', title: 'stock', goal: 'count', mode: 'offline', stage: 'validating', deliveryReview: true,
    planner: 'offline', actor: 'offline', harnessVersion: 'test', activities: [], createdAt: 1, updatedAt: 1,
    skills: [], comparisons: [row], executionHistory: [],
  }
  async function submit(side: 'candidate' | 'original', total: number, target = row, id: string = side) {
    const version = digest([id])
    const saved = await runWorkspace({
      root, projectId: run.id, attemptId: id, operationId: id, version, prompt: target.check.prompt,
      service, files: publicFiles(target.check), signal: t.signal,
    }, async ({ files }) => {
      const socket = files!.serviceSocket!
      const denied = await call(socket, 'POST', browser ? '/browser/2' : '/submit')
      assert.equal(denied.status, 409)
      const received = await call(socket, browser ? 'POST' : 'GET', browser ? '/browser/1' : '/stock')
      assert.equal(received.status, 200)
      if (browser) assert.deepEqual(await call(socket, 'GET', '/browser'), received)
      return {
        output: id, skillRead: null, commands: [{ command: 'private-command', exitCode: 0 }],
        executions: [{ kind: 'python', component: 'private-name', entry: 'private-path', status: 'succeeded' }],
        artifacts: { 'total.bin': Buffer.from([total]).toString('base64'), 'id.csv': 'A', '.private-extra.txt': 'private' },
        artifactEncodings: { 'total.bin': 'base64' },
      }
    })
    const answer = { ...saved.answer, durationMs: 5 }
    target[side] = answer
    target.executionIds = { ...target.executionIds, [side]: id }
    target[side === 'candidate' ? 'candidateVerdict' : 'originalVerdict'] = {
      status: 'pass', reason: 'private-grading',
      findings: [{ id: 'cost', status: 'pass', kind: 'python', requirement: 'private-criterion', reason: 'private-reason',
        observation: 'private-observation', metric: { name: 'cost', unit: 'USD', direction: 'lower', value: total } },
        { id: 'missing', kind: 'text', status: 'fail', path: 'private-missing.txt', reason: 'missing', requirement: 'file' }],
    }
    run.executionHistory!.push({
      id, side, version, revision: 1, components: digest([]), environment: digest('env'), status: 'completed',
      task: target.check.label, at: 1, scope: target.kind, input: taskInput(target.check),
      answerDigest: digest(answer), receipt: saved.receipt, grading: target.grading?.version,
    })
  }
  const logs: string[] = []
  const read = () => assemble(run, { root, baseline: [], interaction: readInteractionEvidence })
  const tool = (snapshot = read(), signal = t.signal) => recompute(() => snapshot, signal, message => logs.push(message), apiKey)
  return { row, run, service, read, submit, logs, tool }
}

test('a contrary service recheck remains visible alongside a different reviewer opinion', async t => {
  const { row, run, submit, read, service } = fixture(t)
  row.kind = 'development'
  row.candidateOnly = true
  delete row.check.scoring
  run.selectedAttempt = 1
  const space = workspace(run)
  space.field = {}
  await submit('candidate', 15)
  row.candidateVerdict = { status: 'pass', reason: 'Original assessment' }
  const finding = checkOperations(service, row.candidate!, true)
  assert.equal(finding.status, 'fail')
  const ticket = run.executionHistory![0]
  const use = { area: 'reuse', action: 'use', text: 'Within the measured scope', evidence: ['E1C'] }
  const args = { findings: [use], limitations: [] }
  const before = bindReport(read(), args)
  run.observationAssessments = [{ sourceRunId: run.id, side: 'candidate', candidate: 1, request: 'supplement',
    execution: ticket.id, criteria: { expected: '', match: 'exact', serviceChecks: serviceChecks(service) },
    grading: { version: 'operations', status: 'validated', methods: [], checks: [] },
    postHocEvaluation: { attachedAt: 1, reason: 'Verify the new reading', priorBlind: false },
    verdict: { status: finding.status, reason: finding.reason, findings: [finding] } }]
  const snap = read()
  const { check } = await snap.inspect('E1C', ['check'])
  assert.equal(check.status, 'pass')
  assert.deepEqual(check.assessments, run.observationAssessments)
  assert.ok(!matchesFieldReport(snap, before))
  assert.equal(bindReport(snap, args).findings[0].action, 'use')
  const batch = { area: 'batch', assessment: 'meets', text: 'Only the original scope applies here', evidence: ['E1C'] }
  const report = bindReport(snap, { ...args, findings: [batch, use] })
  assert.equal(report.findings[1].action, 'use')
  assert.ok(matchesFieldReport(read(), report))
  assert.deepEqual(report.coverage.measured?.candidate, [1])
  assert.equal(row.candidateVerdict?.status, 'pass')
})

test('a calculation can be cited without counting a binary read as an independent measurement', native, async t => {
  const { row, run, read, submit, tool } = fixture(t)
  row.candidateOnly = true
  delete row.check.scoring
  run.selectedAttempt = 1
  run.dailyRequest = run.trial = row.check.prompt
  const task = row.check.fileTask!
  run.fileTask = { ...task, inputs: { ...task.inputs, 'units.bin': 'AAEB' } }
  const space = workspace(run)
  const field: FieldState = {}
  space.field = field
  row.grading = { version: digest(row.check), status: 'validated', checks: [],
    methods: [{ id: 'Q1', kind: 'files', requirement: 'count' }] }
  await submit('candidate', 15)
  row.candidateVerdict = { status: 'pass', version: row.grading.version, reason: 'Original assessment' }
  space.proofs.push({ id: 'test', kind: 'comparison', at: 1, summary: 'comparison',
    status: 'pass', conditionIds: [], comparison: 1 })
  const cite = 'E1C'
  const snap = read()
  const link = snap.aliases.get(cite)!
  const code = 'import hashlib\ndata = records["E1C"]["inputs"]["units.bin"]\nprint("units", data[-1])\nprint(hashlib.sha256(data).hexdigest())'
  const result = await tool(snap).execute({ cites: [cite], code }) as Pick<NonNullable<FieldState['calculations']>[number],
    'ok' | 'stdout' | 'stderr' | 'fileReads'>
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.match(result.stdout!, /^units 3\n[0-9a-f]{64}\n$/)
  field.calculations = [{ ...result, code, revision: snap.report.revision, entries: [{ cite, link }], at: 1 }]
  assert.ok(calculationEvidence(space, () => snap).register(1))
  const review = (id: string) => bindReport(snap, {
    findings: [{ area: 'reuse', action: 'use', text: 'The third byte changes the multiplier.', evidence: [cite],
      originalRefs: [{ kind: 'recomputation', id }] }],
  })
  assert.throws(() => review('2'), /recomputation/)
  const report = review('1')
  assert.deepEqual(report.coverage.daily?.candidate, [1])
  assert.deepEqual(report.coverage.measured?.candidate, [1])
  assert.ok(matchesFieldReport(read(), report))
  assert.equal(report.findings[0].originalRefs![0].id, '1')
  assert.deepEqual(result.fileReads?.[0].inputs, ['units.bin'])
})

test('every cite must be inspectable, with matching bytes and no credentials, before Python starts', async t => {
  const { row, submit, tool, logs } = fixture(t)
  await submit('candidate', 15)
  const original = tool()
  assert.equal(original.name, 'recompute_records')
  assert.equal(original.parameters.additionalProperties, false)
  const args = { cites: ['E1C'], code: 'print("private-message")' }
  for (const extra of [{ cites: [] }, { cites: ['E1C', 'E1O'] }, { cites: ['E1C', 'E1C'] }, { cites: ['E2C'] },
    { mounts: ['/'] }, { code: ' ' }, { code: 'print("' + apiKey + '")' }]) {
    const result = await original.execute({ ...args, ...extra }) as { ok: boolean }
    assert.equal(result.ok, false)
    assert.doesNotMatch(JSON.stringify(result), /private-|credential/)
  }
  for (const [group, name] of [[row.check.fileTask!.inputs, 'units.bin'], [row.candidate!.artifacts!, 'total.bin']] as const) {
    const before = group[name]
    group[name] = Buffer.alloc(Buffer.byteLength(before, 'base64')).toString('base64')
    assert.equal((await original.execute(args) as { ok: boolean }).ok, false)
    group[name] = before
  }
  const protectedData = fixture(t)
  protectedData.row.check.fileTask!.inputs['units.bin'] = Buffer.from(apiKey, 'utf16le').toString('base64')
  await protectedData.submit('candidate', 21)
  assert.equal((await protectedData.tool().execute(args) as { ok: boolean }).ok, false)
  assert.deepEqual(protectedData.logs, [])
  await assert.rejects(tool(undefined, AbortSignal.abort()).execute(args), { name: 'AbortError' })
  assert.deepEqual(logs, [])
})

test('local response reconstruction rejects contradictory calls and withholds protected bodies', () => {
  const service: TaskService = { routes: [{ method: 'GET', path: '/read', response: 'Authorization: Bearer private-value' }] }
  const call = { method: 'GET' as const, path: '/read', status: 200 }
  assert.deepEqual(observedService(service, { calls: [call] }), { calls: [{ ...call, withheld: true }] })
  assert.throws(() => observedService(service, { calls: [{ ...call, status: 409 }] }), EnvironmentIntegrityError)
  assert.throws(() => observedService(service, { calls: [{ ...call, path: '/other' }] }), EnvironmentIntegrityError)
})

test('recompute reads actual text and binary filenames without disclosing hidden target paths', native, async t => {
  const { row, submit, read, tool } = fixture(t)
  const task = row.check.fileTask!
  task.deliverables = ['private-missing.txt']
  delete task.encodings!['total.bin']
  await submit('candidate', 15)
  const view = read()
  const { answer, check } = await view.inspect('E1C', ['answer', 'check'])
  assert.deepEqual(check.requiredPaths, [])
  assert.deepEqual(Object.keys(answer.artifacts).sort(), ['id.csv', 'total.bin'])
  assert.equal(answer.artifacts['total.bin'].encoding, 'base64')
  const result = await tool(view).execute({ cites: ['E1C'], code: `
record = records["E1C"]
assert "private-" not in str(record)
assert record["extraFiles"] == 1
assert record["artifacts"]["id.csv"] == "A"
value = record["artifacts"]["total.bin"]
assert isinstance(value, bytes)
print(value[0])
` })
  assert.partialDeepStrictEqual(result, { ok: true, stdout: '15\n',
    fileReads: [{ cite: 'E1C', inputs: [], artifacts: ['id.csv', 'total.bin'] }] })
})

test('one sandbox independently checks both sides from binary inputs, results and recorded local transitions', native, async t => {
  const { row, run, submit, tool, logs } = fixture(t)
  await submit('candidate', 15)
  await submit('original', 12)
  const ticket = run.executionHistory![0]
  ticket.endedAt = 6
  ticket.trace = {
    source: 'codex', capture: 'complete', gaps: [], reads: [],
    calls: [{ id: 1, kind: 'read', status: 'succeeded', startedAt: 3, endedAt: 6, issue: 'private-error' }],
  }
  const repeat: Comparison = { kind: row.kind, source: row.source, check: row.check }
  row.repetitions = [repeat]
  await submit('candidate', 8, repeat, 'private-unselected')
  const before = structuredClone(run)
  const args = { cites: ['E1O', 'E1C'], code: `
from __future__ import annotations
import os, socket
from pathlib import Path
assert list(records) == ["E1O", "E1C"]
assert records["E1C"]["actions"]["observedTools"]["calls"] == [{"kind":"read","status":"succeeded","observedMs":3}]
assert records["E1O"]["actions"]["observedTools"]["capture"] == "unavailable"
assert "reference" not in globals() and "trial" not in globals()
assert not any(word in str(records) for word in ["private-", "forbidden", "apiKey", ".sock", "expected", "executions"])
assert "HG_BWRAP_BIN" not in os.environ and not Path("/home").exists() and not Path("/proc").exists()
scratch = Path("/tmp/temporary")
assert not scratch.exists()
scratch.write_text("discard")
for operation in (socket.socket, os.fork, lambda: Path("/persistent").write_text("denied")):
    try: operation()
    except OSError: continue
    raise AssertionError("isolation")
for cite, record in records.items():
    assert record["prompt"].startswith("Calculate") and record["extraFiles"] == 1
    assert record["inputs"]["id.txt"] == record["artifacts"]["id.csv"] == "A"
    units = record["inputs"]["units.bin"]
    assert units == bytes([0, 255, 3])
    total, = record["artifacts"]["total.bin"]
    operations = record["actions"]
    calls = operations["observedService"]["calls"]
    assert len(calls) == 2 and calls[0]["status"] == 409 and "body" not in calls[0]
    assert any(e["stage"] == "written" for e in operations["audit"]["events"])
    assert record["check"]["findings"][0]["metric"]["value"] == total
    print(cite, record["output"], total - units[-1] * int(calls[1]["body"]))
    record["check"]["status"] = "overwritten"
` }
  const check = tool()
  for (let i = 0; i < 2; i++) assert.deepEqual(await check.execute(args), {
    diagnosticOnly: true, ok: true, exitCode: 0, cites: args.cites, stdout: 'E1O original -3\nE1C candidate 0\n', stderr: '',
    fileReads: args.cites.map(cite => ({ cite, inputs: ['id.txt', 'units.bin'], artifacts: ['id.csv', 'total.bin'] })),
  })
  assert.deepEqual(run, before)
  assert.doesNotMatch(JSON.stringify(logs), /private-|candidate|original/)
  const selected = await check.execute({ cites: ['E1CR1'], code: 'print(records["E1CR1"]["artifacts"]["total.bin"][0])' })
  assert.equal((selected as { stdout: string }).stdout, '8\n')
})

test('Chromium pages are tied to sealed observations, excluding the unobserved initial view and later responses', {
  skip: native.skip || (!process.env.HG_CUSTOMIZATION_PLAYWRIGHT && 'Set HG_CUSTOMIZATION_PLAYWRIGHT for Chromium'),
}, async t => {
  const { row, service, submit, tool, read } = fixture(t, true)
  await submit('candidate', 15)
  const snapshot = read()
  const { actions } = await snapshot.inspect('E1C', ['actions'])
  const pages = actions.observedService.browser.actions
  assert.deepEqual(pages[0].page, { title: 'Stock', text: '5', buttons: [{ id: 1, label: 'Refresh' }] })
  assert.deepEqual(pages[1].page, pages[0].page)
  assert.doesNotMatch(JSON.stringify(actions), /private-|pageDigest|chromium|driver/)
  const result = await tool(snapshot).execute({ cites: ['E1C'], code: `
assert "private-" not in str(records)
actions = records["E1C"]["actions"]
pages = actions["observedService"]["browser"]["actions"]
assert [a["action"] for a in pages] == ["click", "observe"]
assert "body" not in actions["observedService"]["calls"][0]
assert any(e["stage"] == "rejected" for e in actions["audit"]["events"])
print(pages[0]["page"]["text"])
` })
  assert.equal((result as { stdout: string }).stdout, '5\n')
  const evidence = row.candidate!.service!
  assert.throws(() => observedService(service, { ...evidence, state: 'changed' }), EnvironmentIntegrityError)
  evidence.browser!.actions[0].pageDigest = '0'.repeat(64)
  assert.throws(() => observedService(service, evidence), EnvironmentIntegrityError)
})

test('output limits, cancellation, protected values and missing isolation cannot produce successful checks', native, async t => {
  const { submit, tool } = fixture(t)
  await submit('candidate', 15)
  const env = process.env
  process.env = { ...env, HG_CUSTOMIZATION_ANALYSIS_OUTPUT_BYTES: '32' }
  t.after(() => { process.env = env })
  const run = async (code: string, signal = t.signal) => await tool(undefined, signal).execute({ cites: ['E1C'], code }) as {
    ok: boolean; truncated?: boolean; stdout?: string; error: string
  }
  const result = await run('print("x"*100)')
  assert.equal(result.ok, false)
  assert.equal(result.truncated, true)
  assert.equal(result.stdout, 'x'.repeat(32))
  const secret = await run('print("reserved-model-"+"credential")')
  assert.equal(secret.ok, false)
  assert.doesNotMatch(JSON.stringify(secret), /credential/)
  await assert.rejects(run('while True: pass', AbortSignal.timeout(50)), { name: 'TimeoutError' })
  process.env.HG_BWRAP_BIN = '/missing/private-launcher'
  const failed = await run('print("private-result")')
  assert.equal(failed.ok, false)
  assert.match(failed.error, /隔离/)
  assert.doesNotMatch(JSON.stringify(failed), /private-/)
})

test('a review refreshed during computation cannot bind output to the newer assessment', native, async t => {
  const { row, submit, read } = fixture(t)
  await submit('candidate', 15)
  let snapshot = read()
  const tool = recompute(() => snapshot, t.signal, () => {
    row.candidateVerdict = { status: 'fail', reason: 'updated' }
    snapshot = read()
  })
  const result = await tool.execute({ cites: ['E1C'], code: 'print("obsolete")' })
  assert.partialDeepStrictEqual(result, { ok: false, diagnosticOnly: true })
  assert.doesNotMatch(JSON.stringify(result), /obsolete|stdout|cites/)
})

test('only observed original file values are reported, separately for each citation', native, async t => {
  const { submit, tool } = fixture(t)
  await submit('candidate', 15)
  await submit('original', 12)
  const run = async (code: string) => {
    const result = await tool().execute({ cites: ['E1C', 'E1O'], code }) as any
    assert.equal(result.ok, true, result.stderr ?? result.error)
    return result.fileReads
  }
  const empty = [{ cite: 'E1C', inputs: [], artifacts: [] }, { cite: 'E1O', inputs: [], artifacts: [] }]
  assert.deepEqual(await run('print(1)'), empty)
  assert.deepEqual(await run(`
f = records["E1C"]["artifacts"]
assert "total.bin" in f and "missing" not in f
assert f.get("missing", 99) == 99
assert list(f.keys()) == list(f) == ["id.csv", "total.bin"]
assert len(f.values()) == len(f.items()) == len(f)
f["total.bin"] = b"replacement"
assert f["total.bin"] == b"replacement"
f.update({"id.csv": "A"})
assert f.get("id.csv") == "A"
print(len(records))
`), empty)
  assert.deepEqual(await run(`
i = records["E1C"]["inputs"]
assert isinstance(i, dict) and type(i["units.bin"]) is bytes
assert type(i.get("units.bin")) is bytes
assert next(iter(records["E1O"]["artifacts"].items())) == ("id.csv","A")
assert next(reversed(records["E1C"]["artifacts"].values())) == bytes([15])
assert records["E1O"]["inputs"].setdefault("id.txt", "missing") == "A"
print(1)
`), [
    { cite: 'E1C', inputs: ['units.bin'], artifacts: ['total.bin'] },
    { cite: 'E1O', inputs: ['id.txt'], artifacts: ['id.csv'] },
  ])
  assert.deepEqual(await run(`
f = records["E1C"]["artifacts"]
assert f.pop("id.csv") == "A"
assert f.popitem() == ("total.bin", bytes([15]))
assert not f
print(1)
`), [{ ...empty[0], artifacts: ['id.csv', 'total.bin'] }, empty[1]])
})

test('ordinary JSON serialization and bulk copies can fetch values without proving a judgment', native, async t => {
  const { submit, tool } = fixture(t)
  await submit('candidate', 15)
  const expected = [{ cite: 'E1C', inputs: ['id.txt', 'units.bin'], artifacts: ['id.csv', 'total.bin'] }]
  for (const code of [`
import json
r = json.loads(json.dumps(records, default=list))["E1C"]
assert r["inputs"]["units.bin"] == [0,255,3]
assert r["artifacts"]["total.bin"] == [15]
print(1)
`, `
from copy import deepcopy
r = records["E1C"]
assert dict(r["inputs"]) == {"id.txt":"A","units.bin":bytes([0,255,3])}
assert {**r["artifacts"]} == deepcopy(r["artifacts"])
print(1)
`]) {
    const result = await tool().execute({ cites: ['E1C'], code }) as any
    assert.equal(result.ok, true, result.stderr ?? result.error)
    assert.equal(result.stdout, '1\n')
    assert.deepEqual(result.fileReads, expected)
  }
})

test('missing, malformed or excessive telemetry cannot be substituted by stdout or stderr', native, async t => {
  const { submit, tool } = fixture(t)
  await submit('candidate', 15)
  for (const finish of ['os.close(3)', 'os.write(3, b"not a frame")', 'os._exit(0)']) {
    const code = `import sys, os
print("fileReads: E1C total.bin", flush=True)
print("diagnostic", file=sys.stderr, flush=True)
${finish}`
    const result = await tool().execute({ cites: ['E1C'], code }) as any
    assert.equal(result.ok, true, result.stderr ?? result.error)
    assert.equal(result.stdout, 'fileReads: E1C total.bin\n')
    assert.equal(result.stderr, 'diagnostic\n')
    assert.equal(result.fileReads, undefined)
  }
  const failed = await tool().execute({ cites: ['E1C'], code: 'print(records["E1C"]["inputs"]["id.txt"]); raise ValueError()' }) as any
  assert.equal(failed.ok, false)
  assert.equal(failed.fileReads, undefined)
})
