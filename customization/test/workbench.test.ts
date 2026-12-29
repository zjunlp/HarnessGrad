import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs, {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { unzipSync, zipSync } from 'fflate'
import type { Run, Skill } from '../contract.ts'
import type { ActorInput } from '../src/actor.ts'
import { answerAdapters } from '../src/answer-adapters.ts'
import { bubblewrap, installations } from '../src/codex.ts'
import { example, type Runtime } from '../src/config.ts'
import { deliverBundle, exportSkill } from '../src/delivery.ts'
import { deliveryReport } from '../src/delivery-report.ts'
import { inspectZip } from '../src/deploy.ts'
import { actorRoute, deploymentComparison } from '../src/deployment-comparison.ts'
import { answerModel } from '../src/execution.ts'
import { installedProject, receiptPath } from '../src/deploy-files.ts'
import { fixedFileDigest, nativeFiles } from '../src/fixed-runtime.ts'
import { installedCodexMcp, mcpPaths, readInstalledMcp } from '../src/mcp.ts'
import { Tryouts } from '../src/tryout.ts'
import { Workbenches, worktree } from '../src/workbench.ts'
import { workbenchMcp, workbenchPackage } from './workbench-live.ts'

const assets = ['dist-server/index.js', 'dist/index.html'].map(name => join(import.meta.dirname, '../workbench', name))
const built = assets.every(path => existsSync(path))
const skill: Skill = {
  name: 'guide', summary: 'Guide',
  markdown: '---\nname: guide\ndescription: Review the example.\n---\nRead the local guide.\n',
}
const installed = '.agents/skills/guide/SKILL.md'
const otherDigest = '0'.repeat(64)

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), 'hg-workbench-'))
  const benches = new Workbenches(home)
  t.after(async () => {
    await benches.close()
    rmSync(home, { recursive: true, force: true })
  })
  return { home, benches }
}

test('workbench keeps projects and private sessions only for the same run and ZIP', t => {
  const { home } = fixture(t)
  const bundle = inspectZip(exportSkill(skill, 'codex'))
  const first = worktree(home, 'first', bundle)
  for (const dir of [first.project, first.codexHome]) assert.equal(statSync(dir).mode & 0o077, 0)
  assert.equal(readFileSync(join(first.project, installed), 'utf8'), skill.markdown)
  writeFileSync(join(first.project, 'notes.txt'), 'local edits')
  writeFileSync(join(first.codexHome, 'history.jsonl'), 'private history')
  const reopened = worktree(home, 'first', bundle)
  assert.deepEqual(reopened, first)
  assert.equal(readFileSync(join(reopened.project, 'notes.txt'), 'utf8'), 'local edits')
  assert.equal(readFileSync(join(reopened.codexHome, 'history.jsonl'), 'utf8'), 'private history')

  const updated = inspectZip(exportSkill({ ...skill, markdown: skill.markdown + 'Revision.\n' }, 'codex'))
  const other = worktree(home, 'other', bundle)
  const revision = worktree(home, 'first', updated)
  for (const { project, codexHome } of [other, revision]) {
    assert.equal(existsSync(join(project, 'notes.txt')), false)
    assert.deepEqual(readdirSync(codexHome), [])
  }
  assert.equal(readFileSync(join(other.project, installed), 'utf8'), skill.markdown)
  assert.equal(readFileSync(join(revision.project, installed), 'utf8'), updated.skills[0].markdown)
  assert.equal(readdirSync(join(home, 'workbenches')).length, 3)
})

test('reopening refuses edits, injected configuration and redirected session directories without repairing them', t => {
  const { home } = fixture(t)
  const bundle = inspectZip(exportSkill(skill, 'codex'))
  for (const path of [installed, receiptPath(bundle.sha256), '.agents/skills/extra', '.codex/config.toml',
    'AGENTS.md', 'AGENTS.override.md']) {
    const open = () => worktree(home, path, bundle)
    const file = join(open().project, path)
    writeFileSync(file, 'modified')
    assert.throws(open, path)
    assert.equal(readFileSync(file, 'utf8'), 'modified')
  }
  const { codexHome } = worktree(home, 'linked', bundle)
  const outside = join(home, 'outside')
  mkdirSync(outside, { mode: 0o700 })
  rmSync(codexHome, { recursive: true })
  symlinkSync(outside, codexHome)
  assert.throws(() => worktree(home, 'linked', bundle), { code: 'changed' })
  assert.deepEqual(readdirSync(outside), [])
})

test('each adapter requires the installed MCP file, including the portable command and arguments', t => {
  const { home } = fixture(t)
  for (const harness of ['codex', 'pi', 'opencode', 'deepseek-harness'] as const) {
    const bundle = inspectZip(exportSkill(workbenchMcp, harness))
    const { project } = worktree(home, harness, bundle)
    const read = () => readInstalledMcp(project, bundle.skills, harness)
    const { path, config } = read()
    assert.equal(config, bundle.native[mcpPaths(harness).project])
    if (harness === 'codex') {
      const managed = installedCodexMcp(project, bundle.skills)
      assert.equal(managed.replace('default_tools_approval_mode = "approve"\n', ''), config)
    }
    chmodSync(path, 0o600)
    writeFileSync(path, config.replace('bwrap', 'other'))
    assert.throws(read)
    rmSync(path)
    assert.throws(read)
    if (harness === 'codex') assert.throws(() => installedCodexMcp(project, bundle.skills))
  }
})

test('native installations have a separate file store and reject added project configuration', t => {
  const { home } = fixture(t)
  for (const harness of ['pi', 'opencode', 'deepseek-harness'] as const) {
    const bundle = inspectZip(exportSkill(skill, harness))
    const open = () => worktree(home, 'project', bundle)
    const { dir, project } = open()
    assert.deepEqual(readdirSync(dir).sort(), ['files', 'project'])
    assert.deepEqual(readdirSync(project), ['.agents'])
    assert.equal(readFileSync(join(project, installed), 'utf8'), skill.markdown)
    writeFileSync(join(project, 'opencode.json'), '{}')
    assert.throws(open, { code: 'changed' })
  }
})

test('reopening rejects changed execute bits and preserves the modified installation', t => {
  const { home } = fixture(t)
  const script = '#!/usr/bin/python3\nprint("guide")\n'
  const files = {
    'scripts/guide.py': script, 'scripts/nested/copy.py': script,
    'lib/helper.py': script, 'scripts/input.csv': 'a,b\n', 'scripts/report.mjs': 'console.log(1)\n',
  }
  for (const harness of ['codex', 'pi', 'opencode', 'deepseek-harness'] as const) {
    const bundle = inspectZip(exportSkill({ ...skill, files }, harness))
    const open = () => worktree(home, 'project', bundle)
    const { project } = open()
    const installedPath = (path: string) => join(project, dirname(installed), path)
    for (const path of ['scripts/guide.py', 'scripts/nested/copy.py'])
      assert.equal(statSync(installedPath(path)).mode & 0o777, 0o500)
    for (const path of ['SKILL.md', 'lib/helper.py', 'scripts/input.csv', 'scripts/report.mjs'])
      assert.equal(statSync(installedPath(path)).mode & 0o111, 0)
    const original = installedPath('scripts/guide.py')
    chmodSync(original, 0o600)
    assert.throws(open, { code: 'changed' })
    assert.equal(statSync(original).mode & 0o777, 0o600)
    const data = installedPath('scripts/input.csv')
    chmodSync(original, 0o500)
    assert.equal(open().project, project)
    chmodSync(data, 0o700)
    assert.throws(open, { code: 'changed' })
    assert.equal(readFileSync(data, 'utf8'), files['scripts/input.csv'])
    assert.equal(statSync(data).mode & 0o777, 0o700)
    chmodSync(data, 0o600)
    chmodSync(original, 0o700)
    writeFileSync(original, 'edited')
    assert.throws(open)
    assert.equal(readFileSync(original, 'utf8'), 'edited')
  }
})

async function delivery(t: TestContext, bin: string, version: string, launcher: string) {
  const report = deliveryReport('codex', version, [skill])
  const bytes = Buffer.from(await deliverBundle([skill], version, t.signal, async () => {}, {
    harnessBin: bin, report,
  }))
  const fixture = receipt(report, bin)
  fixture.runtime.launchers!.codex.set(version, { bin, path: launcher, sha256: fixedFileDigest(launcher) })
  return { bytes, ...fixture }
}

function receipt(report: ReturnType<typeof deliveryReport>, bin: string) {
  const { version, harness } = report.target
  const model = { model: 'fixture', thinkingLevel: 'default' as const, apiKey: 'fixture-only', baseUrl: 'http://127.0.0.1:1/v1' }
  const runtime: Runtime = {
    actor: model, planner: model,
    status: { mode: 'offline', actor: model.model, planner: model.model, available: true, example, harnesses: [] },
    binaries: { codex: new Map(), pi: new Map(), opencode: new Map(), 'deepseek-harness': new Map() },
    launchers: { codex: new Map(), pi: new Map(), opencode: new Map(), 'deepseek-harness': new Map() },
  }
  runtime.binaries![harness].set(version, bin)
  const digest = report.archiveSha256!
  const run: Run = {
    id: 'delivery', title: 'Guide', goal: 'Review', stage: 'ready', mode: 'offline', createdAt: 1, updatedAt: 2,
    harness, harnessVersion: version, planner: model.model, actor: model.model, activities: [],
    delivery: { archiveSha256: digest, report },
  }
  return { run, runtime, digest, report }
}

test('workbench and daily tryout install the archive and use their own locked Python packages', { timeout: 30_000 }, async t => {
  const { home } = fixture(t)
  const bin = join(home, 'vendor/bin/codex')
  for (const [, path] of nativeFiles('codex', bin)) {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, '#!/bin/sh\nexit 1\n', { mode: 0o700 })
  }
  const { packages, command, component } = await workbenchPackage(t)
  const version = '1.2.3'
  const report = deliveryReport('codex', version, [component])
  const bytes = Buffer.from(await deliverBundle([component], version, t.signal, async () => {}, {
    harnessBin: bin, report,
  }))
  component.files!['scripts/total.py'] = 'print("changed before launch")\n'
  const { run, runtime, digest } = receipt(report, bin)
  const path = join(home, 'vendor/codex-resources/bwrap')
  runtime.launchers!.codex.set(version, { bin, path, sha256: fixedFileDigest(path) })
  const open = () => worktree(home, run.id, inspectZip(bytes))
  const bench = open()
  const note = join(bench.project, 'note.txt')
  writeFileSync(note, 'workbench only')
  const execute = (project: string, launcher?: string) => {
    assert(launcher && launcher.startsWith('/work/'))
    assert(existsSync(join(project, receiptPath(digest))))
    execFileSync(join(project, launcher.slice('/work/'.length)), ['python3', command],
      { cwd: project, env: { PATH: '/usr/bin:/bin' } })
    return readFileSync(join(project, 'total.txt'), 'utf8')
  }
  const tryouts = new Tryouts(home)
  t.after(() => tryouts.close())
  const daily = { run, runtime, digest, projectId: digest, archive: () => bytes }
  const attachment = Buffer.from([0, 255, 1])
  const calls: ActorInput[] = []
  t.mock.method(answerAdapters.codex, 'answer', async (input: ActorInput) => {
    calls.push(input)
    const active = input[installedProject]
    let output = 'bare'
    if (active) {
      assert.notEqual(active.project, bench.project)
      assert(!existsSync(join(active.project, 'note.txt')))
      rmSync(packages, { recursive: true })
      output = execute(active.project, active.launcher)
    }
    return { output, artifacts: { 'result.bin': attachment.toString('base64') },
      artifactEncodings: { 'result.bin': 'base64' } }
  })
  const task = { action: 'start' as const, compare: true, archiveSha256: digest, prompt: '请核对到货数量。',
    inputs: { 'order.txt': Buffer.from('订单').toString('base64'), 'empty.txt': '', 'data.bin': attachment.toString('base64') },
    outputs: ['result.bin'], shareOutputPaths: false }
  const { id } = tryouts.start(daily, task, tryouts.state(daily).modelRevision)
  while (tryouts.busy) await setImmediate(undefined, { signal: t.signal })
  const result = tryouts.state(daily, id)
  assert.equal(result.selected?.state, 'completed', result.selected?.message)
  assert.equal(result.selected?.output, '21')
  assert('peer' in result && result.peer?.output === 'bare')
  assert.deepEqual(tryouts.download(digest, id, 'result.bin'), attachment)
  assert.equal(calls.length, 2)
  assert(!existsSync(calls[0][installedProject]!.project))
  assert.equal(calls[1][installedProject], undefined)
  assert.equal(calls[1].skills, undefined)
  for (const call of calls) {
    assert.equal(call.prompt, task.prompt)
    assert.equal(call.files?.actorView, 'daily')
    assert.deepEqual(call.files?.inputs, { 'order.txt': '订单', 'empty.txt': '', 'data.bin': task.inputs['data.bin'] })
    assert.equal(call.files?.encodings?.['data.bin'], 'base64')
  }
  const restored = open()
  assert.equal(restored.project, bench.project)
  assert.equal(readFileSync(note, 'utf8'), 'workbench only')
  assert.equal(execute(restored.project, restored.projectLauncher), '21')
  // A fresh tryout cannot borrow the existing workbench installation.
  const missing = tryouts.start(daily, { ...task, compare: false })
  while (tryouts.busy) await setImmediate(undefined, { signal: t.signal })
  const failed = tryouts.state(daily, missing.id).selected
  assert.equal(failed?.state, 'failed')
  assert.match(failed?.message ?? '', /依赖/)
  assert.equal(calls.length, 2)
  const module = join(bench.project, '.agents/.hgpy-' + digest, 'packages', component.name, 'toy_dist.py')
  chmodSync(module, 0o600)
  writeFileSync(module, 'def answer(n): return 6\n')
  assert.throws(open, { code: 'changed' })
  assert.equal(readFileSync(note, 'utf8'), 'workbench only')
})

test('status names missing Bubblewrap flags before reading an archive or opening a native workbench', async t => {
  const { home, benches } = fixture(t)
  const bin = join(home, 'never-launched')
  const path = join(home, 'bwrap')
  const version = '1.2.3'
  const report = deliveryReport('pi', version, [skill])
  report.archiveSha256 = report.target.harnessSha256 = otherDigest
  const { run, runtime, digest } = receipt(report, bin)
  const archive = t.mock.fn(() => undefined)
  function probe(flags: string) {
    writeFileSync(path, '#!/bin/sh\n[ "$1" = "--help" ] || exit 1\necho "' + flags + '"\n', { mode: 0o700 })
    runtime.launchers!.pi.set(version, { bin, path, sha256: fixedFileDigest(path) })
  }
  async function missing(code: string, flags: string[]) {
    const status = benches.status(run, runtime)
    assert.equal(status.state, 'unavailable')
    assert.equal(status.code, code)
    for (const flag of flags) assert.ok(status.message?.includes(flag))
    await assert.rejects(benches.open(run, runtime, digest, archive), { code })
  }
  probe('--unshare-user --size-limit')
  await missing('no_size', ['--size'])
  probe('--size BYTES')
  assert.equal(benches.status(run, runtime).state, 'stopped')
  report.entries = deliveryReport('pi', version, [
    { ...skill, kind: 'mcp', entry: 'scripts/mcp.py', files: { 'scripts/mcp.py': '' } },
  ]).entries
  await missing('no_disable_userns', ['--disable-userns'])
  probe('--unshare-user')
  await missing('no_bwrap_features', ['--size', '--disable-userns'])
  probe('--size BYTES --disable-userns')
  assert.equal(benches.status(run, runtime).state, 'stopped')
  writeFileSync(path, '#!/bin/sh\nexit 1\n')
  await missing('no_harness', [])
  assert.equal(archive.mock.callCount(), 0)
  assert.equal(benches.busy, false)
})

test('workbench rejects unsupported runs, stale receipts, missing ZIPs and changed files before launch', async t => {
  const { home, benches } = fixture(t)
  const bin = join(home, 'vendor/bin/codex')
  for (const [, path] of nativeFiles('codex', bin)) {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, '#!/bin/sh\nexit 1\n', { mode: 0o700 })
  }
  const { run, runtime, bytes, digest, report } = await delivery(t, bin, '1.2.3', join(home, 'vendor/codex-resources/bwrap'))
  const unexpected = t.mock.fn(() => bytes)
  for (const step of ['build', 'install', 'terminal', 'permissions'] as const) {
    const failed = { ...report, [step]: { status: 'fail' as const, detail: 'failed' } }
    const blocked = { ...run, delivery: { archiveSha256: digest, report: failed } }
    assert.equal(benches.status(blocked, runtime, unexpected).code, 'failed_checks')
    await assert.rejects(benches.open(blocked, runtime, digest, unexpected), { code: 'failed_checks' })
  }
  for (const change of [{ harness: 'pi' }, { stage: 'packaging' }] as const) {
    await assert.rejects(benches.open({ ...run, ...change }, runtime, digest, unexpected), { code: 'unsupported' })
  }
  const stale = { ...run, delivery: { archiveSha256: digest, report: { ...report, archiveSha256: otherDigest } } }
  await assert.rejects(benches.open(stale, runtime, digest, unexpected), { code: 'changed' })
  await assert.rejects(benches.open(run, runtime, otherDigest, unexpected), { code: 'changed' })
  await assert.rejects(benches.open({ ...run, harnessVersion: '1.2.4' }, runtime, digest, unexpected), { code: 'no_codex' })
  if (!built) await assert.rejects(benches.open(run, runtime, digest, unexpected), { code: 'not_built' })
  assert.equal(unexpected.mock.callCount(), 0)

  // Exercise installation checks in a source-only checkout too. Only the two
  // build probes are stubbed. All ZIP, executable and project bytes are real files.
  if (!built) {
    const exists = fs.existsSync
    const probe = t.mock.method(fs, 'existsSync', (path: fs.PathLike) =>
      (typeof path === 'string' && assets.includes(path)) || exists(path))
    syncBuiltinESMExports()
    t.after(() => {
      probe.mock.restore()
      syncBuiltinESMExports()
    })
  }
  const open = (archive: Buffer | undefined) => benches.open(run, runtime, digest, () => archive)
  const fileTask = { inputs: {}, outputs: {}, service: { browser: { title: 'private' }, routes: [] } }
  const check = { fileTask, label: 'private', prompt: 'private', expected: 'private', match: 'exact' as const, purpose: 'test' }
  const status = (changes: Partial<Run>) => benches.status({ ...run, ...changes }, runtime, () => bytes)
  const stopped = { state: 'stopped', model: runtime.actor.model }
  assert.deepEqual(status({ fileTask }), { ...stopped, taskEnvironment: 'external' })
  assert.deepEqual(status({ comparisons: [{ kind: 'development', source: 'agent', check }] }),
    { ...stopped, taskEnvironment: 'external' })
  assert.deepEqual(status({ comparisons: [
    { kind: 'validation', source: 'agent', check },
  ] }), stopped)
  const wrongWire: Runtime = { ...runtime, actor: { ...runtime.actor, wireApi: 'openai-completions' } }
  await assert.rejects(benches.open(run, wrongWire, digest, unexpected), { code: 'wrong_model' })
  assert.equal(unexpected.mock.callCount(), 0)
  await assert.rejects(open(undefined), { code: 'changed' })
  await assert.rejects(open(Buffer.from('invalid zip')), { code: 'changed' })
  // A valid archive for the same skill and version still requires the exact published bytes.
  const repacked = Buffer.from(zipSync({ ...unzipSync(bytes), 'README.md': Buffer.from('revised instructions') }))
  assert.equal(inspectZip(repacked).harnessVersion, run.harnessVersion)
  await assert.rejects(open(repacked), { code: 'changed' })
  const files = unzipSync(bytes)
  const manifest = JSON.parse(Buffer.from(files['manifest.json']).toString())
  manifest.dependencyLock = { sha256: otherDigest }
  const mismatch = Buffer.from(zipSync({ ...files, 'manifest.json': Buffer.from(JSON.stringify(manifest)) }))
  const archiveSha256 = inspectZip(mismatch).sha256
  const locked = { ...run, delivery: { archiveSha256, report: {
    ...report, archiveSha256, target: { ...report.target, dependencySha256: otherDigest },
  } } }
  assert.equal(benches.status(locked, runtime, () => mismatch).code, 'no_dependencies')
  await assert.rejects(benches.open(locked, runtime, archiveSha256, () => mismatch), { code: 'no_dependencies' })
  const moving = structuredClone(run)
  const starting = benches.open(moving, runtime, digest, () => bytes)
  moving.delivery!.archiveSha256 = otherDigest
  await assert.rejects(starting, { code: 'changed' })
  assert.equal(existsSync(join(home, 'workbenches')), false)
  const { project } = worktree(home, run.id, inspectZip(bytes))
  writeFileSync(join(project, installed), 'manual edit')
  assert.equal(status({}).code, 'changed')
  await assert.rejects(open(bytes), { code: 'changed' })
  assert.equal(readFileSync(join(project, installed), 'utf8'), 'manual edit')
  report.target.harnessSha256 = otherDigest
  await assert.rejects(open(bytes), { code: 'no_codex' })
  assert.equal(benches.busy, false)
})

test('concurrent opens share one isolated Codex server and stopping invalidates the private URL', {
  skip: !built ? 'Build customization/workbench first' : !process.env.HG_CODEX_BIN && 'Set HG_CODEX_BIN to native Codex',
  timeout: 60_000,
}, async t => {
  const { home, benches } = fixture(t)
  const [codex] = installations(bubblewrap, process.env.HG_CODEX_BIN)
  assert.ok(codex, 'Configured Codex failed the isolated runtime probe')
  const { run, runtime, digest, bytes } = await delivery(t, codex.bin, codex.version, bubblewrap(codex.bin))
  const request = globalThis.fetch
  const modelCalls = t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected model request') })
  const archive = t.mock.fn(() => bytes)
  const open = () => benches.open(run, runtime, digest, archive)
  const starting = open()
  assert.equal(benches.busy, true)
  assert.equal(benches.status(run, runtime).state, 'starting')
  const [first, other] = await Promise.all([starting, open()])
  assert.equal(archive.mock.callCount(), 1)
  assert.ok(first.url === other.url)
  assert.deepEqual(benches.status(run, runtime), { state: 'running', model: runtime.actor.model,
    active: { sha256: digest, harnessVersion: codex.version, disk: 'verified' } })
  const reply = await request(new URL('api/bootstrap', first.url), { signal: t.signal, headers: { Connection: 'close' } })
  assert.equal(reply.status, 200)
  const bootstrap = await reply.json()
  assert.equal(bootstrap.ready, true)
  assert.deepEqual(bootstrap.meta.delivery, {
    components: [skill.name], harnessVersion: codex.version, sha256: digest, model: runtime.actor.model,
  })
  assert.equal(JSON.stringify(bootstrap).includes(runtime.actor.apiKey), false)
  const { project } = worktree(home, run.id, inspectZip(bytes))
  assert.equal(bootstrap.meta.workspace, project)
  writeFileSync(join(project, 'notes.txt'), 'keep')
  await assert.rejects(benches.stop(run.id, otherDigest), { code: 'changed' })
  assert.equal(benches.status(run, runtime).state, 'running')
  await benches.stop(run.id, digest)
  assert.equal(benches.busy, false)
  assert.equal(benches.status(run, runtime).state, 'stopped')
  await assert.rejects(request(first.url, { signal: t.signal }), error =>
    error instanceof Error && (error.cause as NodeJS.ErrnoException)?.code === 'ECONNREFUSED')
  const reopened = await open()
  assert.ok(new URL(reopened.url).pathname !== new URL(first.url).pathname)
  assert.equal(archive.mock.callCount(), 2)
  assert.equal(readFileSync(join(project, 'notes.txt'), 'utf8'), 'keep')
  await benches.close()
  await assert.rejects(open(), { code: 'unavailable' })
  assert.equal(modelCalls.mock.callCount(), 0)
})

test('reopening keeps the tested wire across default changes while the adapter supports it', () => {
  const harness = 'deepseek-harness'
  const { run, runtime } = receipt(deliveryReport(harness, '1', [skill]), '/fixture')
  run.actorRoute = actorRoute(runtime)
  run.actorThinkingLevel = 'default'
  run.actorWireApi = 'openai-responses'
  runtime.status.harnesses = [{ id: harness, versions: ['1'], wireApis: ['openai-completions', 'openai-responses'] }]
  for (const reverse of [false, true]) {
    if (reverse) runtime.status.harnesses[0].wireApis!.reverse()
    const result = deploymentComparison(run, runtime)
    assert.equal(result.status, 'same')
    assert.equal(result.current.wire, answerModel(run, runtime).wireApi)
    assert.equal(result.current.wire, run.actorWireApi)
  }
  runtime.status.harnesses[0].wireApis = ['openai-completions']
  const unavailable = deploymentComparison(run, runtime)
  assert.equal(unavailable.status, 'changed')
  assert.equal(unavailable.current.wire, undefined)
  assert.equal(unavailable.wireUnavailable, true)
  assert.throws(() => answerModel(run, runtime), /协议/)
  runtime.binaries![harness] = new Map([['2', '/other']])
  const differentVersion = deploymentComparison(run, runtime)
  assert.equal(differentVersion.harness, 'changed')
  assert.equal(differentVersion.current.harnessVersion, undefined)
})

test('deployment distinguishes a changed answer provider from an unrecorded historical configuration', () => {
  const { run, runtime } = receipt(deliveryReport('codex', '1.2.3', [skill]), '/fixture')
  assert.equal(deploymentComparison(run, runtime).status, 'unknown')
  run.actorRoute = actorRoute(runtime)
  run.actorThinkingLevel = 'default'
  run.actorWireApi = 'openai-responses'
  const same = deploymentComparison(run, runtime)
  assert.equal(same.status, 'same')
  assert.doesNotMatch(JSON.stringify(same), /127\.0\.0\.1|fixture-only|[a-f0-9]{64}/)
  for (const change of [{ model: 'new' }, { thinkingLevel: 'high' as const }, { baseUrl: 'http://127.0.0.1:2' },
    { wireApi: 'openai-completions' as const }]) {
    const current = deploymentComparison(run, { ...runtime, actor: { ...runtime.actor, ...change } })
    assert.equal(current.status, 'changed')
    assert.equal(current.endpoint, change.baseUrl ? 'changed' : 'same')
  }
})
