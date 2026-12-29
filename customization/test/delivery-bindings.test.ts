import { publicRef } from './public-trial-fixture.ts'
import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { inspectZip, verifyDeployment } from '../src/deploy.ts'

import { strFromU8, unzipSync } from 'fflate'
import type { Comparison, Run, Skill } from '../contract.ts'
import { answerRuntimes } from '../src/answer-runtimes.ts'
import { example, type Runtime } from '../src/config.ts'
import { consoleSnapshot } from '../src/console-snapshot.ts'
import { canSelectForProject, resolveComparisonSource } from '../src/controls.ts'
import { bindDeliveryProbeTool, deliveryInstallProbes, deliveryProbes } from '../src/delivery-bindings.ts'
import { deliveryReport, packageRestriction, summarizeEntries } from '../src/delivery-report.ts'

import { deliverBundle } from '../src/delivery.ts'
import { designTool } from '../src/designer.ts'
import { evaluateAnswers, prepareGrading } from '../src/evaluation/engine.ts'
import { runExperiment, type Engines } from '../src/experiment.ts'
import { Records, terminal } from '../src/records.ts'
import { dispatchTool } from '../src/session-tools.ts'
import { verifyInstall } from '../src/verify-install.ts'
import { nativeFixture } from './native-fixture.ts'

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

test('a revoked trial or incomplete environment cannot be executed as an installation probe', async t => {
  const { run, row } = await fixture(t)
  run.attempts![0].skills[0].origin = { id: 'sample/convert', version: '1', licensePending: true }
  const tool = bindDeliveryProbeTool(run, [row], {
    ...context(t), records: { componentLicense: () => ({ uses: [], basis: 'no trial', at: 1 }) },
  })
  assert.match(JSON.stringify(await tool.execute(args)), /隔离试用/)
  run.attempts![0].preparationError = 'missing runtime'
  assert.match(JSON.stringify(await tool.execute(args)), /missing runtime/)
  assert.equal(run.deliveryProbes, undefined)
})

test('only registered scripts and complete, approved public references can be bound', async t => {
  const { run, row, tool } = await fixture(t)
  run.comparisons!.push(
    { ...row, kind: 'validation' }, { ...row, kind: 'regression' }, { ...row, kind: 'ablation' },
    { ...row, source: 'agent' }, { ...row, source: 'history' },
    { ...row, review: { status: 'revise', reason: 'wrong' } },
    { ...row, grading: undefined },
  )
  for (const patch of [
    { candidate: 0 }, { candidate: 2 }, { path: '../script' }, { component: 'other' },
    { argv: [model.apiKey] }, { argv: ['--input=../other'] }, { argv: ['arg;echo'] }, { argv: ['/private'] },
    { argv: ['--output=nested/unknown'] }, { argv: ['..'] },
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

test('script probes bind structured public arguments absent from the source and recheck the original grant', async t => {
  const { run, tool, probes } = await fixture(t)
  const argv = ['--limit=12.5', '--locale', 'New York', 'sample.txt', 'result.txt']
  assert.equal((await tool.execute({ ...args, argv }) as { ok: boolean }).ok, true)
  assert.deepEqual(probes()[0].argv, argv)
  run.materialGroups = [{ id: 'development-inputs', label: 'input', purpose: 'development', caseCount: 1,
    mandatory: false, allowOutboundSearch: false, allowDistribution: false, revokedAt: 1 }]
  assert.deepEqual(probes(), [])
  assert.equal((await tool.execute(args) as { ok: boolean }).ok, false)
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
      { id: 'reply', requirement: 'body', kind: 'text', expected: 'hidden' },
      { id: 'file', requirement: 'artifact', kind: 'json', path: 'result.txt', expected: '{"score":2}', absoluteTolerance: 0.1 },
    ] },
  })
  await tool.execute(args)
  const [probe] = probes()
  const verify = (value: string) => probe.verifyArtifacts({ output: 'done', skillRead: null, artifacts: { 'result.txt': value } })
  assert.equal(await verify('{ "score" : 2.01 }'), 'pass')
  assert.equal(await verify('{ "score" : 21 }'), 'fail')
})

test('installation preserves open collection and still checks every named target', async t => {
  for (const custom of [true, false]) {
    for (const mode of ['daily', 'open', 'fixed'] as const) {
      const { tool, probes } = await fixture(t, {
        fileTask: { ...task, ...(mode === 'daily' ? { actorView: mode } : { outputMode: mode }) },
        ...(custom && { scoring: { criteria: [
          { id: 'file', requirement: 'artifact', kind: 'text', path: 'result.txt', expected: 'PUBLIC-EXAMPLE' },
        ] } }),
      })
      assert.equal((await tool.execute(args) as { bound: boolean }).bound, true)
      const [probe] = probes()
      assert.equal(probe.files.outputMode, mode === 'fixed' ? 'fixed' : 'open')
      assert.equal(probe.files.actorView, undefined)
      const verify = (artifacts?: Record<string, string>) => probe.verifyArtifacts({ output: 'done', skillRead: null, artifacts })
      assert.equal(await verify({ ...task.outputs, 'index.txt': 'extra' }), mode === 'fixed' ? 'fail' : 'pass')
      assert.equal(await verify({ 'other.txt': 'PUBLIC-EXAMPLE' }), mode === 'fixed' ? 'fail' : 'uncertain')
      assert.equal(await verify({ 'result.txt': 'wrong' }), 'fail')
      assert.equal(await verify(), 'uncertain')
    }
  }
})

test('a retained unmeasured public example keeps its own source grant without becoming a scored row', async t => {
  const { run, row } = await fixture(t)
  const group = { id: 'development-inputs', label: 'shared', purpose: 'development' as const, caseCount: 1,
    mandatory: false, allowOutboundSearch: false, allowDistribution: true }
  const origin: Run = { ...run, id: 'source', projectId: 'project', materialGroups: [group] }
  run.projectId = origin.projectId
  run.materialGroups = [{ ...group, sourceRunId: origin.id }]
  row.materialGroupId = group.id
  row.sourceRunId = origin.id
  const records = { get: (id: string) => id === run.id ? run : id === origin.id ? origin : undefined }
  const tool = bindDeliveryProbeTool(run, [row], { ...context(t), records })
  assert.equal((await tool.execute(args) as { bound: boolean }).bound, true)
  run.unmeasuredProbes = [row]
  const report = deliveryReport('codex', run.harnessVersion, run.skills!, run.deliveryProbes)
  const trialAccess = (sample: Comparison) => resolveComparisonSource(run, sample, records).usable
  const restore = () => deliveryProbes(run, report, { ...context(t), trialAccess })
  assert.deepEqual(restore(), []) // An ambiguous binding is never resolved by position.
  run.comparisons = []
  assert.deepEqual(deliveryInstallProbes(run, report, context(t)), [])
  const [probe] = restore()
  assert.equal(probe.authorized(), true)
  assert.equal(await probe.verifyArtifacts({ output: 'done', skillRead: null, artifacts: task.outputs }), 'pass')
  run.unmeasuredProbes = []
  run.comparisons = [{ ...row, error: 'Candidate execution failed.' }]
  assert.equal(restore().length, 1)
  origin.materialGroups![0].revokedAt = 1
  assert.equal(probe.authorized(), false)
  assert.deepEqual(restore(), [])
  assert.equal(run.comparisons[0].candidateVerdict, undefined)
})

test('a task requiring model grading needs a separate fixture even when its file rule is deterministic', async t => {
  const { run, tool } = await fixture(t, {
    fileTask: { ...task, reply: 'required' },
    scoring: { criteria: [{ id: 'reply', requirement: 'body', kind: 'model', expected: 'hidden' }] },
  })
  const result = await tool.execute(args) as { ok: boolean; error: string }
  assert.equal(result.ok, false)
  assert.match(result.error, /fixture/)
  assert.equal(run.deliveryProbes, undefined)
})

test('a reply judged together with the file requires an independent fixture', async t => {
  const { run, tool } = await fixture(t, {
    fileTask: { ...task, reply: 'required' },
    scoring: { criteria: [
      { id: 'reply', kind: 'model', requirement: 'body', expected: 'hidden', contextFiles: ['result.txt'] },
    ] },
  })
  const reply = await tool.execute(args) as { ok: boolean; error: string }
  assert.equal(reply.ok, false)
  assert.match(reply.error, /fixture/)
  assert.equal(run.deliveryProbes, undefined)
})

function pythonGrading(joint: boolean): Partial<Comparison['check']> {
  return {
    fileTask: { inputs: task.inputs, outputs: {}, deliverables: ['result.txt'], reply: 'required' },
    scoring: {
      criteria: [{ id: 'q', kind: 'python', script: 'oracle', path: 'result.txt', requirement: 'upper' }],
      scripts: {
        oracle: `def grade(task, answer, params):
    actual = answer["artifacts"]["result.txt"]
    wanted = task["inputs"]["sample.txt"].upper()
    correct = actual == wanted${joint ? ' and answer["output"] == actual' : ''}
    status = "uncertain" if actual == "?" else "pass" if correct else "fail"
    return {"q":{"status":status, "reason":"private-grading", "evidence":wanted}}`,
      },
      tests: [
        { name: 'positive', output: 'PUBLIC-EXAMPLE', artifacts: task.outputs, expected: { q: 'pass' } },
        { name: 'negative', output: 'no', artifacts: { 'result.txt': 'wrong' }, expected: { q: 'fail' } },
        { name: 'reply', output: 'no', artifacts: task.outputs, expected: { q: joint ? 'fail' : 'pass' } },
      ],
    },
  }
}

test('validated Python grading remains available for full answers but cannot authorize a file-only probe',
  { skip: !process.env.HG_BWRAP_BIN && !process.env.HG_CODEX_BIN && 'Requires Bubblewrap' }, async t => {
    for (const joint of [false, true]) {
      const { run, row, tool, probes } = await fixture(t, pythonGrading(joint))
      for (const [value, status] of [['PUBLIC-EXAMPLE', 'pass'], ['wrong', 'fail'], ['?', 'uncertain']]) {
        const candidate = { output: 'PUBLIC-EXAMPLE', durationMs: 0, skillRead: null, artifacts: { 'result.txt': value } }
        const [result] = await evaluateAnswers({ ...row, candidate }, ['candidate'], context(t))
        assert.equal(result.status, status)
      }
      for (const mode of [undefined, 'test', 'bind', 'test_and_bind']) {
        const reply = await tool.execute({ ...args, mode }) as { ok: boolean; error: string; dispatched: boolean }
        assert.equal(reply.ok, false)
        assert.equal(reply.dispatched, false)
        assert.match(reply.error, /Python.*fixture.*获准.*业务实测/)
        assert.doesNotMatch(JSON.stringify(reply), /private-grading|PUBLIC-EXAMPLE|oracle/)
      }
      assert.equal(run.deliveryProbes, undefined)
      assert.deepEqual(probes(), [])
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
      // Establish a measured recommendation before checking whether an
      // installation failure leaves its business evidence intact.
      await call('prepare_trial', { baseline: true })
      const result = await call('propose_candidate', {
        reason: 'Convert input', author: [{
          name: skill.name, summary: skill.summary, description: 'Convert to uppercase',
          body: 'Run scripts/uppercase.py --upper INPUT OUTPUT.' + (partial ? ' Also scripts/other.py.' : ''),
          files: { [path]: script, ...(partial && { 'scripts/other.py': 'raise ValueError("operator example")' }) },
        }],
      })
      assert.equal(result.candidate, 1)
      assert.equal(result.deliveryChecks.tool, 'bind_delivery_probe')
      const published = result.deliveryChecks.entries.find((entry: { path: string }) => entry.path === path)
      assert.deepEqual(published, { candidate: 1, component: skill.name, path, kind: 'python', required: false, registered: false })
      if (register) assert.equal((await call('bind_delivery_probe', args)).ok, true)
      const listed = await call('list_candidates', { candidate: 1 })
      assert.deepEqual(listed.deliveryChecks.entries.find((entry: { path: string }) => entry.path === path),
        { ...published, registered: register })
      assert.doesNotMatch(JSON.stringify(listed.deliveryChecks), /public-example|sample.txt|result.txt|fixture-key/i)
      await call('finish', { candidate: 1, reason: 'Public task succeeded', recommendation: 'adopt' })
    },
    actors: { codex: {
      verify: env.binaries ? verifyInstall : async () => {},
      answer: async input => {
        assert.doesNotMatch(JSON.stringify(input), /PUBLIC-EXAMPLE|hidden-answer/)
        const candidate = !!input.skills?.length
        return { output: '', skillRead: candidate, artifacts: candidate ? task.outputs : { 'result.txt': 'public-example' } }
      },
    } },
  }
  await runExperiment(run, undefined, env, engines, records, t.signal)
  const stored = records.get(run.id)!
  assert.ok(stored.delivery?.assessment, stored.error ?? JSON.stringify(stored.steps))
  if (stored.delivery.status === 'failed') assert.equal(stored.downloadUrl, undefined)
  assert.equal(stored.delivery.counterevidence, undefined)
  assert.equal(stored.delivery?.smoke, undefined)
  assert.equal(stored.delivery?.report?.task.status, 'not-applicable')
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
      assert.equal(run.downloadUrl, undefined)
      assert.equal(run.delivery?.report?.tools.status, 'uncertain')
      assert.equal(run.delivery?.report?.unresolvedBindings, register ? 1 : undefined)
    }
  })

test('automatic delivery reports optional output failures independently from required checks',
  nativeFixture('codex'), async t => {
    const native = { ...runtime, ...answerRuntimes() }
    const { run: partial } = await experiment(t, native, code, true, true)
    assert.equal(partial.delivery?.status, 'ready', partial.error)
    assert.equal(partial.delivery?.report?.tools.status, 'uncertain')
    assert.deepEqual(partial.delivery?.report?.entries.map(e => e.tool.status), ['uncertain', 'pass'])
    assert.deepEqual(partial.delivery?.report?.entries.map(e => e.required), [false, false])
    const { run: optional } = await experiment(t, native, code, false)
    assert.equal(optional.delivery?.status, 'ready', optional.error)
    assert.equal(optional.delivery?.report?.tools.status, 'uncertain')
    assert.equal(optional.delivery?.report?.entries[0].replay, undefined)
    for (const correct of [true, false]) {
      const { run, bytes } = await experiment(t, native, correct ? code : code.replace('.upper()', ''))
      const report = run.delivery!.report!
      assert.equal(report.entries[0].probeSha256, run.deliveryProbes![0].sha256)
      assert.equal(report.tools.status, correct ? 'pass' : 'fail', JSON.stringify(report))
      assert.equal(report.remove.status, 'pass')
      assert.equal(run.stage, 'ready', run.error)
      assert.equal(run.delivery?.status, 'ready')
      assert.equal(canSelectForProject(run).allowed, true)
      assert.equal(run.assessment?.fulfillment, partial.assessment?.fulfillment)
      assert.ok(bytes)
    }
  })

test('public file checks keep only existing files from mixed tasks', async t => {
  const { tool, probes } = await fixture(t, {
    fileTask: { ...task, service: { routes: [{ method: 'GET', path: '/info', response: 'public' }] } },
  })
  assert.equal((await tool.execute({ ...args, getFiles: {} }) as { ok: boolean }).ok, false)
  assert.equal((await tool.execute(args) as { ok: boolean }).ok, true)
  assert.deepEqual(probes()[0].files.inputs, task.inputs)
  assert.equal(probes()[0].files.service, undefined)
})

function liveTool(t: TestContext, run: Run) {
  const native = { ...runtime, ...answerRuntimes() }
  run.harnessVersion = [...native.binaries.codex.keys()][0]
  return bindDeliveryProbeTool(run, run.comparisons!, { ...context(t), runtime: native })
}

test('synthetic component tests run outside the business environment and bind only successful trials',
  nativeFixture('codex'), async t => {
    const { run } = await fixture(t, pythonGrading(true))
    run.skills![0].files![path] = code.replace("flag == '--upper'", 'len(flag.split()) == 2')
    const tool = liveTool(t, run)
    const vector = { inputs: task.inputs, outputs: task.outputs }
    const request = { ...args, example: undefined, fixture: vector, argv: ['May 2026', 'sample.txt', 'result.txt'] }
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

test('a Skill usage declaration survives selection, retention, delivery and independent verification',
  { ...nativeFixture('codex'), timeout: 90_000 }, async t => {
    const native = { ...runtime, ...answerRuntimes() }
    const [version] = native.binaries.codex.keys()
    native.status = { ...native.status, harnesses: [{ id: 'codex', versions: [version] }] }
    const records = new Records(':memory:')
    let sessions = 0
    const unexpected = (): never => assert.fail('Unexpected model call')
    const flow = new Workflow(native, records, {
      grade: unexpected, designChecks: unexpected, designTool, createTask: unexpected, reviewTask: unexpected,
      actors: { codex: { answer: unexpected, verify: verifyInstall } },
      async session(session) {
        async function call(name: string, args: Record<string, unknown>) {
          const result = await dispatchTool(session, { kind: 'tool', name, args })
          const value = JSON.parse(result.output)
          assert.ok(!value?.error, value?.error)
          return value
        }
        if (++sessions === 1) {
          const { candidate, deliveryChecks } = await call('propose_candidate', {
            reason: 'Provide a stdout command', test: false,
            requiredEntries: { [skill.name]: [path] },
            author: [{
              name: skill.name, summary: 'Status', description: 'Print a status code',
              body: 'Run python3 .agents/skills/convert/scripts/uppercase.py.', files: { [path]: 'print("OK")' },
            }],
          })
          assert.deepEqual(deliveryChecks.entries[0].missingPlan, ['invocation', 'output'])
          await call('finish', { candidate, reason: 'No installed sample yet.' })
          return
        }
        assert.equal(sessions, 2)
        const { candidate, deliveryChecks } = await call('propose_candidate', {
          baseCandidate: 0, retain: [skill.name], reason: 'Keep installed command', test: false,
        })
        assert.deepEqual(deliveryChecks.entries[0].missingPlan, ['invocation', 'output'])
        const result = await call('bind_delivery_probe', {
          candidate, component: skill.name, path, fixture: { inputs: {}, outputs: {} },
        })
        assert.equal(result.bound, true)
        assert.deepEqual(result.deliveryChecks.entries[0].missingPlan, ['output'])
        await call('finish', { candidate, reason: 'Verify invocation only. No independent output available.' })
      },
    })
    const app = api(flow)
    t.after(async () => { await flow.close(); await app.close(); records.close() })
    const route = '/api/customization/runs'
    const read = async (id: string) => (await app.inject(route + '/' + id)).json()
    const start = async (payload: object) => {
      const response = await app.inject({ method: 'POST', url: route, payload })
      assert.equal(response.statusCode, 202, response.body)
      const id: string = response.json().id
      if (!terminal(records.get(id)!.stage)) await new Promise<void>(resolve => {
        const off = records.watch(id, run => {
          if (terminal(run.stage)) { off(); resolve() }
        })
      })
      const result = await read(id)
      assert.equal(result.stage, 'ready', result.error ?? JSON.stringify(result.steps))
      return result
    }
    const prior = await start({ goal: 'Provide a status command', harness: 'codex', harnessVersion: version })
    assert.equal(prior.delivery.status, 'unverified')
    assert.equal(prior.operationPermissions.selfDownload.allowed, true)
    assert.equal(prior.operationPermissions.selectForProject.allowed, true)
    assert.equal(prior.selectionReview.technical.entries[0].invocation, 'uncertain')
    const download = (id: string) => app.inject(route + '/' + id + '/download')
    assert.deepEqual((await download(prior.id)).rawPayload, records.archive(prior.id))
    const child = await start({
      parentId: prior.id, baselineId: prior.id, goal: 'Retain and verify the installed command',
    })
    assert.notEqual(child.id, prior.id)
    assert.equal(child.parentId, prior.id)
    assert.equal(child.delivery.status, 'ready')
    assert.equal(child.delivery.report.entries[0].invocation.status, 'pass')
    assert.equal(child.delivery.report.entries[0].tool.status, 'not-applicable')
    const zip = records.archive(child.id)!
    assert.deepEqual(inspectZip(zip).requiredEntries, { [skill.name]: [path] })
    const root = mkdtempSync(join(tmpdir(), 'verify-usage-'))
    t.after(() => rmSync(root, { recursive: true, force: true }))
    const archive = join(root, 'project.zip')
    writeFileSync(archive, zip)
    const local = await verifyDeployment(archive)
    assert.equal(local.report.entries[0].required, true)
    assert.equal(local.report.entries[0].invocation?.status, 'uncertain')
    assert.equal(local.ok, false)
    assert.equal(child.operationPermissions.selectForProject.allowed, true)
    assert.ok(packageRestriction(child.delivery, 'share'))
    const activate = await app.inject({ method: 'POST', url: route + '/' + child.id + '/activate', payload: {
      expectedSelection: null, expectedArchiveSha256: child.delivery.archiveSha256, expectedReview: child.selectionReview.fingerprint,
    } })
    assert.equal(activate.statusCode, 200, activate.body)
    const unchanged = await read(prior.id)
    assert.deepEqual(unchanged.delivery, prior.delivery)
    assert.equal(unchanged.operationPermissions.selectForProject.allowed, true)
    assert.equal(unchanged.selectionReview.technical.entries[0].invocation, 'uncertain')
  })

test('a failed required tool can be edited and reinstalled without treating the failed bundle as a baseline',
  { ...nativeFixture('codex'), timeout: 90_000 }, async t => {
    const native = { ...runtime, ...answerRuntimes() }
    const [version] = native.binaries.codex.keys()
    native.status = { ...native.status, harnesses: [{ id: 'codex', versions: [version] }] }
    const records = new Records(':memory:')
    const unexpected = (): never => assert.fail('Unexpected model call')
    let sessions = 0
    const broken = code.replace('.upper()', '.lower()')
    const flow = new Workflow(native, records, {
      designTool, designChecks: unexpected, createTask: unexpected, reviewTask: unexpected, grade: unexpected,
      actors: { codex: { verify: verifyInstall, async answer() {
        return { output: '', skillRead: null, artifacts: task.outputs }
      } } },
      async session(session) {
        const call = async (name: string, args: Record<string, unknown>) => {
          const result = await dispatchTool(session, { kind: 'tool', name, args })
          const value = JSON.parse(result.output)
          assert.ok(!value?.error, value?.error)
          return value
        }
        const fresh = ++sessions === 1
        if (!fresh) {
          assert.partialDeepStrictEqual(session.context, {
            goal: 'Uppercase files', trial: 'Convert file',
            failedDelivery: { attempt: 1, report: { entries: [{ component: skill.name, required: true, tool: { status: 'fail' } }] } },
          })
          const list = await call('list_candidates', {})
          assert.deepEqual(list.baseline, [])
          assert.equal(list.editingCandidate, 1)
          assert.equal((await call('read_candidate', { candidate: 1, name: skill.name, path })).content, broken)
        }
        await call('prepare_trial', {})
        const { candidate } = await call('propose_candidate', fresh ? {
          reason: 'Provide a converter', author: [
            { name: skill.name, kind: 'tool', summary: 'Uppercase', description: 'Uppercase files', entry: path,
              body: 'Run scripts/uppercase.py --upper INPUT OUTPUT.', files: { [path]: broken } },
            { name: 'guide', summary: 'Usage', description: 'Use the converter', body: 'Follow the requested file format.' },
          ],
        } : {
          reason: 'Fix the installed command', retain: ['guide'],
          author: [{ name: skill.name, summary: 'Uppercase the file', changes: [{ path, before: '.lower()', after: '.upper()' }] }],
        })
        assert.equal((await call('bind_delivery_probe', { ...args, candidate })).bound, true)
        await call('finish', { candidate, reason: 'Check the installed converter.' })
      },
    })
    const app = api(flow)
    t.after(async () => { await flow.close(); await app.close(); records.close() })
    async function start(payload: object) {
      const response = await app.inject({ method: 'POST', url: '/api/customization/runs', payload })
      assert.equal(response.statusCode, 202, response.body)
      return complete(response.json().id)
    }
    async function complete(id: string) {
      if (!terminal(records.get(id)!.stage)) await new Promise<void>(resolve => {
        const off = records.watch(id, run => { if (terminal(run.stage)) { off(); resolve() } })
      })
      return records.get(id)!
    }
    const failed = await start({ goal: 'Uppercase files', trial: 'Convert file', fileTask: task, policy: 'specified',
      materialGroups: [{ id: 'other', purpose: 'development', mandatory: false, cases: [{ prompt: 'Optional' }] }] })
    assert.equal(failed.delivery?.report?.entries[0]?.tool.status, 'fail', failed.error)
    assert.equal(failed.stage, 'failed')
    assert.equal(records.archive(failed.id), undefined)
    assert.throws(() => flow.start({ parentId: failed.id, baselineId: failed.id }), /对照/)
    assert.throws(() => flow.start({ parentId: failed.id, reuseDraft: true, reuseSkill: true }), /固定组件/)
    const fixed = await start({ parentId: failed.id, reuseDraft: true })
    assert.equal(fixed.stage, 'ready', fixed.error)
    assert.equal(fixed.baselineId, undefined)
    assert.equal(fixed.developmentCases?.[0].case.prompt, 'Optional')
    assert.equal(fixed.selectedAttempt, 2)
    assert.equal(fixed.attempts?.[0]?.comparisons, undefined)
    assert.equal(fixed.skills?.find(s => s.name === skill.name)?.files?.[path], code)
    assert.equal(fixed.delivery?.report?.entries[0].tool.status, 'pass')
    assert.ok(records.archive(fixed.id))
    assert.equal(fixed.reusedComponentSources?.[0]?.sourceRunId, failed.id)
    assert.equal(fixed.reusedComponentSources?.[0]?.archiveSha256, undefined)
    assert.equal(canSelectForProject(fixed, records).allowed, true)
    assert.deepEqual(records.get(failed.id)?.delivery, failed.delivery)
    assert.equal(records.get(failed.id)?.resumable, true)
    const retry = await complete(flow.resume(failed.id).id)
    assert.equal(retry.stage, 'failed')
    assert.equal(retry.delivery?.report?.entries[0].tool.status, 'fail')
    assert.equal(retry.delivery?.archiveSha256, failed.delivery?.archiveSha256)
    assert.equal(sessions, 2)
  })
