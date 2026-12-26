import { bindTrial, publicRef } from './public-trial-fixture.ts'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { promisify } from 'node:util'
import { strFromU8, unzipSync } from 'fflate'
import type { Comparison, Run, Skill } from '../contract.ts'
import { answerRuntimes } from '../src/answer-runtimes.ts'
import { example, type Runtime } from '../src/config.ts'
import { consoleSnapshot } from '../src/console-snapshot.ts'
import { bindDeliveryProbeTool, deliveryInstallProbes, deliveryProbes } from '../src/delivery-bindings.ts'
import { deliveryReport, summarizeEntries } from '../src/delivery-report.ts'
import { deliverBundle } from '../src/delivery.ts'
import { designTool } from '../src/designer.ts'
import { prepareGrading } from '../src/evaluation/engine.ts'
import { runExperiment, type Engines } from '../src/experiment.ts'
import { Records } from '../src/records.ts'
import { dispatchTool } from '../src/session-tools.ts'
import { verifyInstall } from '../src/verify-install.ts'
import { nativeFixture } from './native-fixture.ts'
import { digest, taskInput } from '../src/execution.ts'
import { api } from '../src/api.ts'
import { Workflow } from '../src/workflow.ts'

const model = { model: 'fixture', baseUrl: 'https://example.invalid', apiKey: 'offline-fixture-key' }
const runtime: Runtime = {
  actor: model, planner: model,
  status: { actor: model.model, planner: model.model, mode: 'offline', available: true,
    example, harnesses: [{ id: 'codex', versions: ['fixture'] }] },
}
const path = 'scripts/uppercase.py'
const code = `from pathlib import Path
import sys
flag, src, dest = sys.argv[1:]
assert flag == '--upper' and not Path(dest).exists()
Path(dest).write_text(Path(src).read_text().upper())`
const skill: Skill = {
  name: 'convert', summary: 'convert', kind: 'tool', entry: path,
  markdown: '---\nname: convert\ndescription: Convert\n---\nRun scripts/uppercase.py --upper INPUT OUTPUT.',
  files: { [path]: code },
}
const task = {
  inputs: { 'sample.txt': 'public-example' },
  outputs: { 'result.txt': 'PUBLIC-EXAMPLE' },
  reply: 'forbidden' as const,
}
const args = { candidate: 1, example: 1, component: skill.name, path, argv: ['--upper', 'sample.txt', 'result.txt'] }
const context = (t: TestContext) => ({ model, signal: t.signal })

function initial(): Run {
  return {
    id: 'delivery', stage: 'queued', mode: 'offline', policy: 'specified', harness: 'codex',
    harnessVersion: 'fixture', title: 'convert', goal: 'Uppercase input', trial: 'Convert file',
    fileTask: structuredClone(task), createdAt: 1, updatedAt: 1, activities: [], planner: model.model, actor: model.model,
  }
}

async function fixture(t: TestContext, check: Partial<Comparison['check']> = {}) {
  const run = initial()
  const row: Comparison = {
    kind: 'development', publicCase: publicRef(), source: 'user',
    check: { prompt: run.trial!, label: 'trial', match: 'exact', expected: 'hidden-answer',
      purpose: 'convert', fileTask: run.fileTask, ...check },
  }
  const grading = await prepareGrading(row, context(t))
  assert.equal(grading.status, 'validated', grading.reason)
  run.selectedAttempt = 1
  run.skills = [structuredClone(skill)]
  run.attempts = [{ reason: 'test', changes: [], skills: run.skills }]
  run.comparisons = [row]
  const tool = bindDeliveryProbeTool(run, run.comparisons, context(t))
  const probes = (saved = run) => deliveryProbes(saved, deliveryReport('codex', saved.harnessVersion, saved.skills!), context(t))
  return { run, row, tool, probes }
}

test('only registered scripts and complete, approved public references can be bound', async t => {
  const { run, row, tool } = await fixture(t)
  run.comparisons!.push(
    { ...row, kind: 'validation' }, { ...row, kind: 'regression' }, { ...row, kind: 'ablation' },
    { ...row, source: 'agent' }, { ...row, source: 'history' },
    { ...row, review: { status: 'revise', reason: 'wrong' } },
    { ...row, reassessment: { outcome: 'invalid', reason: 'retired' } },
    { ...row, grading: undefined },
  )
  for (const patch of [
    { candidate: 0 }, { candidate: 2 }, { path: '../script' }, { component: 'other' },
    { argv: [model.apiKey] }, { argv: ['PUBLIC-EXAMPLE'] }, { argv: ['arg;echo'] }, { argv: ['--upper=private'] },
    { outputs: task.outputs }, { inputs: task.inputs }, { expected: 'hidden-answer' }, { script: code },
    { timeout: 1 }, { timing: { timedOut: false } },
    ...Array.from({ length: run.comparisons!.length - 1 }, (_, i) => ({ example: i + 2 })),
  ]) {
    const reply = await tool.execute({ ...args, ...patch })
    assert.equal((reply as { ok: boolean }).ok, false, JSON.stringify(patch))
    assert.doesNotMatch(JSON.stringify(reply), /hidden-answer|public-example|fixture-key/i)
  }
  assert.equal(run.deliveryProbes, undefined)
  for (const outputs of [{}, task.outputs]) {
    const partial = await fixture(t, { fileTask: { ...task, deliverables: ['result.txt', 'other.txt'], outputs } })
    assert.equal((await partial.tool.execute(args) as { ok: boolean }).ok, false)
  }
  const binary = await fixture(t, { fileTask: {
    ...task, inputs: { 'sample.txt': Buffer.from(model.apiKey).toString('base64') }, encodings: { 'sample.txt': 'base64' },
  } })
  assert.equal((await binary.tool.execute(args) as { ok: boolean }).ok, false)
  const judged = await fixture(t, { scoring: {
    criteria: [{ id: 'j', kind: 'model', requirement: 'check', expected: 'hidden', path: 'result.txt' }],
  } })
  assert.equal((await judged.tool.execute(args) as { ok: boolean }).ok, false)
})

test('a binding survives public reordering but never a changed version, case, argument or private substitution', async t => {
  const { run, row, tool, probes } = await fixture(t)
  row.source = 'agent'
  row.review = { status: 'accept', reason: 'independent check' }
  const result = await tool.execute(args)
  assert.equal((result as { ok: boolean }).ok, true)
  assert.doesNotMatch(JSON.stringify([result, run.deliveryProbes]), /hidden-answer|public-example/i)
  assert.equal('deliveryProbes' in consoleSnapshot(run, runtime), false)
  const saved = JSON.parse(JSON.stringify(run)) as Run
  saved.comparisons!.unshift({ ...row, kind: 'validation' })
  const [probe] = probes(saved)
  assert.deepEqual(probe.files, { inputs: task.inputs, outputs: ['result.txt'] })
  assert.doesNotMatch(JSON.stringify(probe), /hidden-answer|PUBLIC-EXAMPLE/)
  const answer = { output: 'done', skillRead: null, artifacts: task.outputs }
  assert.equal(await probe.verifyArtifacts(answer), 'pass')
  assert.equal(await probe.verifyArtifacts({ ...answer, artifacts: { 'result.txt': 'wrong' } }), 'fail')
  assert.equal(await probe.verifyArtifacts({ ...answer, artifacts: {} }), 'fail')
  assert.equal(await probe.verifyArtifacts({ ...answer, extraArtifactCount: 1 }), 'fail')
  for (const change of [
    (r: Run) => { r.id = 'next' },
    (r: Run) => { r.selectedAttempt = 2 },
    (r: Run) => { r.skills![0].files![path] += '\n# changed' },
    (r: Run) => { r.deliveryProbes![0].argv.pop() },
    (r: Run) => { r.comparisons![1].kind = 'validation' },
    (r: Run) => { r.comparisons![1].grading!.version = 'wrong' },
    (r: Run) => { r.comparisons![1].check.fileTask!.outputs['result.txt'] = 'wrong' },
    (r: Run) => { r.comparisons![1].check.fileTask!.inputs['sample.txt'] = 'new' },
  ]) {
    const changed = structuredClone(saved)
    change(changed)
    assert.deepEqual(probes(changed), [])
  }
})

test('file-only checks reuse deterministic scoring and ignore the simulated assistant reply', async t => {
  const { tool, probes } = await fixture(t, {
    fileTask: { inputs: task.inputs, outputs: {}, deliverables: ['result.txt'], reply: 'required' },
    scoring: { criteria: [
      { id: 'reply', requirement: 'body', kind: 'model', expected: 'hidden' },
      { id: 'file', requirement: 'artifact', kind: 'json', path: 'result.txt', expected: '{"score":2}', absoluteTolerance: 0.1 },
    ] },
  })
  await tool.execute(args)
  const [probe] = probes()
  const verify = (value: string) => probe.verifyArtifacts({ output: 'done', skillRead: null, artifacts: { 'result.txt': value } })
  assert.equal(await verify('{ "score" : 2.01 }'), 'pass')
  assert.equal(await verify('{ "score" : 21 }'), 'fail')
})

test('a validated Python file criterion runs privately and inconclusive output stays unverified',
  { skip: !process.env.HG_BWRAP_BIN && !process.env.HG_CODEX_BIN && 'Requires Bubblewrap' }, async t => {
    const { tool, probes } = await fixture(t, {
      fileTask: { inputs: task.inputs, outputs: {}, deliverables: ['result.txt'], reply: 'required' },
      scoring: {
        criteria: [
          { id: 'q', kind: 'python', script: 'oracle', path: 'result.txt', requirement: 'upper' },
          { id: 'r', kind: 'python', script: 'reply', requirement: 'body' },
        ],
        scripts: {
          reply: `def grade(task, answer, params):
    status = "pass" if answer["output"] == "OK" else "fail"
    return {"r":{"status":status,"reason":"body","evidence":"checked"}}`,
          oracle: `def grade(task, answer, params):
    actual = answer["artifacts"]["result.txt"]
    wanted = task["inputs"]["sample.txt"].upper()
    status = "uncertain" if actual == "?" else "pass" if actual == wanted else "fail"
    return {"q":{"status":status, "reason":"private-grading", "evidence":wanted}}`,
        },
        tests: [
          { name: 'positive', output: 'OK', artifacts: task.outputs, expected: { q: 'pass', r: 'pass' } },
          { name: 'negative', output: 'no', artifacts: { 'result.txt': 'wrong' }, expected: { q: 'fail', r: 'fail' } },
        ],
      },
    })
    await tool.execute(args)
    const [probe] = probes()
    assert.doesNotMatch(JSON.stringify(probe), /private-grading|PUBLIC-EXAMPLE|oracle/)
    for (const [value, status] of [['PUBLIC-EXAMPLE', 'pass'], ['wrong', 'fail'], ['?', 'uncertain']]) {
      const answer = { output: 'done', skillRead: null, artifacts: { 'result.txt': value } }
      assert.equal(await probe.verifyArtifacts(answer), status)
    }
  })

test('a successful smoke invocation does not overwrite an inconclusive artifact check', () => {
  const report = deliveryReport('codex', 'fixture', [skill])
  report.entries[0].probeSha256 = '0'.repeat(64)
  report.entries[0].tool = { status: 'uncertain', detail: 'Grader returned uncertain' }
  summarizeEntries(report, [{ component: skill.name, entry: path, kind: 'python', status: 'succeeded' }])
  assert.equal(report.tools.status, 'uncertain')
  assert.equal(report.entries[0].tool.detail, 'Grader returned uncertain')
})

test('missing entry probes remain unverified independently of old and new recommendations', async t => {
  for (const _label of ['recommend', 'adopt', 'keep', 'no_selection']) {
    const report = deliveryReport('codex', 'fixture', [skill])
    const bytes = await deliverBundle([skill], 'fixture', t.signal, async () => {}, { report })
    assert.ok(bytes.length)
    assert.equal(report.tools.status, 'uncertain')
    assert.ok(report.formats.some(option => option.format === 'lightweight' && option.available))
  }
})

async function experiment(t: TestContext, env: Runtime, script: string, register = true, partial = false) {
  const run = initial()
  if (env.binaries) run.harnessVersion = [...env.binaries.codex.keys()][0]
  const records = new Records(':memory:')
  t.after(() => records.close())
  const unexpected = (): never => assert.fail('Unexpected model call')
  const engines: Engines = {
    designTool, designChecks: unexpected, createTask: unexpected, reviewTask: unexpected, grade: unexpected,
    async session(session) {
      async function call(name: string, args: Record<string, unknown>) {
        const result = await dispatchTool(session, { kind: 'tool', name, args })
        const value = JSON.parse(result.output)
        assert.ok(!value?.error, value?.error)
        return value
      }
      await call('prepare_trial', { baseline: false })
      const result = await call('propose_candidate', {
        reason: 'Convert input', author: [{
          name: skill.name, summary: skill.summary, description: 'Convert to uppercase',
          body: 'Run scripts/uppercase.py --upper INPUT OUTPUT.' + (partial ? ' Also scripts/other.py.' : ''),
          files: { [path]: script, ...(partial && { 'scripts/other.py': 'print(123)' }) },
        }],
      })
      assert.equal(result.candidate, 1)
      assert.equal(result.deliveryChecks.tool, 'bind_delivery_probe')
      const published = result.deliveryChecks.entries.find((entry: { path: string }) => entry.path === path)
      assert.deepEqual(published, { candidate: 1, component: skill.name, path, kind: 'python', required: false, registered: false })
      if (register) assert.equal((await call('bind_delivery_probe', args)).ok, true)
      const listed = await call('list_candidates', { candidate: 1 })
      assert.deepEqual(listed.deliveryChecks.entries.find((entry: { path: string }) => entry.path === path),
        { ...published, required: register, registered: register })
      assert.doesNotMatch(JSON.stringify(listed.deliveryChecks), /public-example|sample.txt|result.txt|fixture-key/i)
      await call('finish', { candidate: 1, reason: 'Public task succeeded', recommendation: 'adopt' })
    },
    actors: { codex: {
      verify: env.binaries ? verifyInstall : async () => {},
      answer: async input => {
        assert.doesNotMatch(JSON.stringify(input), /PUBLIC-EXAMPLE|hidden-answer/)
        return { output: '', skillRead: true, artifacts: task.outputs }
      },
    } },
  }
  await runExperiment(run, undefined, env, engines, records, t.signal)
  const stored = records.get(run.id)!
  assert.ok(stored.delivery?.assessment, stored.error ?? JSON.stringify(stored.steps))
  if (stored.delivery.status === 'ready') {
    assert.equal(stored.delivery.assessment.decision, stored.decision)
    assert.equal(stored.delivery.assessment.conclusion, stored.conclusion)
  } else {
    assert.equal(stored.delivery.assessment.decision, 'adopt')
    assert.equal(stored.decision, 'no_selection')
    assert.equal(stored.downloadUrl, undefined)
  }
  assert.equal(stored.delivery.counterevidence, undefined)
  assert.equal(stored.delivery?.smoke, 'pass', stored.error)
  assert.equal(stored.deliveryProbes?.length ?? 0, register ? 1 : 0)
  const bytes = records.archive(run.id)
  if (bytes) {
    const zip = unzipSync(bytes)
    assert.doesNotMatch(Object.values(zip).map(data => strFromU8(data)).join('\n'), /public-example|sample.txt|result.txt|fixture-key/i)
    assert.equal(JSON.parse(strFromU8(zip['manifest.json'])).decision, undefined)
  }
  assert.doesNotMatch(JSON.stringify(stored.delivery?.report), /public-example|sample.txt|result.txt|fixture-key/i)
  return { run: stored, bytes }
}

test('an accepted binding or a task pass alone cannot certify script output',
  { skip: !process.env.HG_BWRAP_BIN && !process.env.HG_CODEX_BIN && 'Requires Bubblewrap' }, async t => {
    for (const register of [true, false]) {
      const { run, bytes } = await experiment(t, runtime, code, register)
      assert.ok(bytes)
      assert.equal(run.delivery?.status, 'unverified')
      assert.equal(run.decision, 'no_selection')
      assert.equal(run.downloadUrl, undefined)
      assert.equal(run.delivery?.report?.tools.status, 'uncertain')
      assert.equal(run.delivery?.report?.unresolvedBindings, register ? 1 : undefined)
    }
  })

test('automatic delivery uses a real offline CLI and blocks a wrong artifact even when the task passed',
  nativeFixture('codex'), async t => {
    const native = { ...runtime, ...answerRuntimes() }
    const { run: partial } = await experiment(t, native, code, true, true)
    assert.equal(partial.delivery?.status, 'ready', partial.error)
    assert.equal(partial.delivery?.report?.tools.status, 'uncertain')
    assert.deepEqual(partial.delivery?.report?.entries.map(e => e.tool.status), ['uncertain', 'pass'])
    assert.deepEqual(partial.delivery?.report?.entries.map(e => e.required), [false, true])
    const { run: optional } = await experiment(t, native, code, false)
    assert.equal(optional.delivery?.status, 'ready', optional.error)
    assert.equal(optional.delivery?.report?.tools.status, 'uncertain')
    assert.deepEqual(optional.delivery?.report?.entries[0].replay, { succeeded: 0, failed: 0, unknown: 0 })
    for (const correct of [true, false]) {
      const { run, bytes } = await experiment(t, native, correct ? code : code.replace('.upper()', ''))
      const report = run.delivery!.report!
      assert.equal(report.entries[0].probeSha256, run.deliveryProbes![0].sha256)
      assert.equal(report.tools.status, correct ? 'pass' : 'fail', JSON.stringify(report))
      assert.equal(report.remove.status, 'pass')
      assert.equal(run.stage, correct ? 'ready' : 'failed', run.error)
      assert.equal(run.delivery?.status, correct ? 'ready' : 'failed')
      assert.equal(run.assessment?.fulfillment, partial.assessment?.fulfillment)
      assert.equal(run.decision, correct ? partial.decision : 'no_selection')
      assert.equal(!!bytes, correct)
    }
  })

test('interactive trials explain why a standalone script probe cannot replay them', async t => {
  const { row, tool } = await fixture(t)
  row.check.fileTask!.service = { routes: [{ method: 'GET', path: '/info', response: 'public' }] }
  assert.match((await tool.execute(args) as { error: string }).error, /纯文件案例/)
  delete row.check.fileTask!.service
  row.check.fileTask!.environment = 'external'
  assert.match((await tool.execute(args) as { error: string }).error, /完整任务的重装复测/)
})

function liveTool(t: TestContext, run: Run) {
  const native = { ...runtime, ...answerRuntimes() }
  run.harnessVersion = [...native.binaries.codex.keys()][0]
  return bindDeliveryProbeTool(run, run.comparisons!, { ...context(t), runtime: native })
}

test('an isolated check reads only the selected public GET response and rechecks provenance on reinstall',
  nativeFixture('codex'), async t => {
    const { run, row, probes } = await fixture(t, {
      fileTask: { ...task, service: { routes: [
        { method: 'GET', path: '/source', response: 'public-example' },
        { method: 'GET', path: '/unvisited', response: 'other' },
        { method: 'POST', path: '/update', response: 'changed' },
      ] } },
    })
    const tool = liveTool(t, run)
    row.original = { skillRead: null, output: '', durationMs: 1, service: { calls: [
      { method: 'GET', path: '/source', status: 200 }, { method: 'POST', path: '/update', status: 200 },
    ] } }
    row.executionIds = { original: 'public-1' }
    const [execution] = run.executionHistory = [{
      id: 'public-1', scope: 'development', side: 'original', status: 'completed', revision: 1, at: 1,
      task: 'test', components: '', version: 'version', environment: 'env',
      input: taskInput(row.check), answerDigest: digest(row.original),
    }]
    bindTrial(run, row, execution)
    const base = { ...args, argv: ['--upper', 'read.txt', 'result.txt'] }
    for (const [name, path] of [
      ['read.txt', '/unvisited'], ['read.txt', '/update'], ['sample.txt', '/source'],
      ['../read.txt', '/source'], ['result.txt', '/source'],
    ]) {
      const res = await tool.execute({ ...base, getFiles: { [name]: path } })
      assert.equal((res as { ok: boolean }).ok, false, JSON.stringify(res))
    }
    const request = { ...base, executionId: execution.id, getFiles: { 'read.txt': '/source' } }
    const missing = await tool.execute({ ...request, executionId: 'not-public' }) as { ok: boolean }
    assert.equal(missing.ok, false)
    const res = await tool.execute(request) as { bound: boolean; executionId: string }
    assert.equal(res.bound, true, JSON.stringify(res))
    assert.equal(res.executionId, execution.id)
    assert.doesNotMatch(JSON.stringify([run.deliveryProbes, res]), /public-example/i)
    const [probe] = probes()
    assert.deepEqual(probe.files, { inputs: { ...task.inputs, 'read.txt': 'public-example' }, outputs: ['result.txt'] })
    assert.equal(await probe.verifyArtifacts({ output: 'done', skillRead: null, artifacts: task.outputs }), 'pass')
    run.comparisons!.push({ ...row, kind: 'validation' })
    assert.deepEqual(probes(), [])
    run.comparisons!.pop()
    execution.answerDigest = 'other'
    assert.deepEqual(probes(), [])
    row.original.service!.calls.push({ method: 'GET', path: '/source', status: 200 })
    execution.answerDigest = digest(row.original)
    assert.deepEqual(probes(), [])
  })

test('synthetic component tests run outside the business environment and bind only successful trials',
  nativeFixture('codex'), async t => {
    const { run } = await fixture(t)
    const tool = liveTool(t, run)
    const vector = { inputs: task.inputs, outputs: task.outputs }
    const request = { ...args, example: undefined, fixture: vector }
    for (const patch of [
      { fixture: { ...vector, command: '/bin/sh' } }, { fixture: { ...vector, inputs: { 'sample.txt': model.apiKey } } },
      { mode: 'bind' }, { timeout: 1 }, { fixture: { ...vector, inputs: { 'sample.txt': 'incorrect' } } },
    ]) {
      const res = await tool.execute({ ...request, ...patch })
      assert.equal((res as { ok: boolean }).ok, false, JSON.stringify(res))
    }
    const tried = await tool.execute({ ...request, mode: 'test' }) as { ok: boolean; bound: boolean }
    assert.ok(tried.ok && !tried.bound, JSON.stringify(tried))
    assert.equal(run.deliveryProbes?.length, undefined)
    const res = await tool.execute(request) as { bound: boolean }
    assert.equal(res.bound, true, JSON.stringify(res))
    const report = deliveryReport('codex', run.harnessVersion, run.skills!)
    assert.deepEqual(deliveryProbes(run, report, context(t)), [])
    const [probe] = deliveryInstallProbes(run, report, context(t))
    assert.equal(probe.source, 'agent')
    assert.equal(probe.sha256, run.deliveryProbes![0].sha256)
    run.skills![0].files![path] += '\n# altered'
    assert.deepEqual(deliveryInstallProbes(run, report, context(t)), [])
  })

test('supplemental component results append per ZIP without changing the original report or accepting forged status',
  nativeFixture('codex'), async t => {
    const native = { ...runtime, ...answerRuntimes() }
    const { run, bytes } = await experiment(t, native, code, false)
    assert.ok(bytes && run.delivery?.archiveSha256)
    const records = new Records(':memory:')
    const unexpected = (): never => assert.fail('Unexpected model call')
    const flow = new Workflow(native, records, {
      grade: unexpected, designChecks: unexpected, designTool: unexpected, session: unexpected,
      actors: { codex: { answer: unexpected, verify: unexpected } }, createTask: unexpected, reviewTask: unexpected,
    })
    const app = api(flow)
    const home = await mkdtemp(join(tmpdir(), 'hg-deploy-'))
    t.after(async () => {
      await flow.close()
      await app.close()
      records.close()
      await rm(home, { recursive: true, force: true })
    })
    const socket = join(home, 'run.sock')
    await app.listen({ path: socket })
    await writeFile(join(home, 'service.json'), JSON.stringify({ socket, pid: process.pid }), { mode: 0o600 })
    records.put(run, bytes)
    const saved = records.get(run.id)!
    const route = '/api/customization/runs/' + run.id
    const post = (payload: object) => app.inject({ method: 'POST', url: route + '/delivery-checks', payload })
    const probe = { component: skill.name, entry: path, argv: args.argv, inputs: task.inputs, outputs: task.outputs }
    const archiveSha256 = run.delivery.archiveSha256
    assert.equal((await post({ archiveSha256: '0'.repeat(64), probes: [probe] })).statusCode, 409)
    assert.equal((await post({ archiveSha256, probes: [{ ...probe, status: 'pass' }] })).statusCode, 400)
    const controller = new AbortController()
    const submission = { archiveSha256, probes: [probe] }
    const checking = flow.verifyComponents(saved, submission, controller.signal)
    assert.equal(flow.busy, true)
    await assert.rejects(flow.verifyComponents(saved, submission, controller.signal), { statusCode: 409 })
    controller.abort()
    await assert.rejects(checking, { statusCode: 408 })
    assert.equal(flow.busy, false)
    assert.deepEqual(records.deliverySupplements(run.id, archiveSha256), [])
    const vectors = join(home, 'vectors.json')
    await writeFile(vectors, JSON.stringify([probe]))
    const { stdout } = await promisify(execFile)(process.execPath, [
      join(import.meta.dirname, '../src/deploy.ts'), 'verify-run', run.id, '--sha256', archiveSha256,
      '--probes', vectors, '--json',
    ], { env: { HG_CUSTOMIZATION_DIR: home } })
    const failed = await post({ archiveSha256, probes: [{ ...probe, outputs: { 'result.txt': 'incorrect' } }] })
    assert.equal(failed.statusCode, 200, failed.body)
    assert.equal(JSON.parse(stdout).status, 'pass', stdout)
    assert.equal(failed.json().status, 'fail', failed.body)
    for (const body of [stdout, failed.body]) {
      const supplement = JSON.parse(body)
      assert.equal(supplement.archiveSha256, archiveSha256)
      assert.equal(supplement.report.entries[0].source, 'operator')
      assert.equal(supplement.report.task.status, 'not-applicable')
      assert.doesNotMatch(body, /public-example|incorrect|fixture-key/i)
    }
    const supplements = records.deliverySupplements(run.id, archiveSha256)
    assert.deepEqual(supplements.map(r => r.status), ['pass', 'fail'])
    assert.deepEqual(records.deliverySupplements(run.id, '0'.repeat(64)), [])
    assert.deepEqual(records.get(run.id), saved)
    assert.deepEqual(Buffer.from(records.archive(run.id)!), Buffer.from(bytes))
    assert.deepEqual((await app.inject(route)).json().delivery.supplements, supplements)
    const report = (await app.inject(route + '/download?format=report')).json()
    assert.partialDeepStrictEqual(report, { ...run.delivery.report, supplements })
    assert.equal(report.archiveSha256, archiveSha256)
    assert.equal(report.decision, (await app.inject(route)).json().decision)
  })
