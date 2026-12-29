import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { strFromU8, unzipSync } from 'fflate'
import type { Skill } from '../contract.ts'
import { componentDigest } from '../src/components.ts'
import type { ActorInput } from '../src/actor.ts'
import { answerAdapters } from '../src/answer-adapters.ts'
import { answerRuntimes } from '../src/answer-runtimes.ts'
import { deliverBundle, type Reinstall } from '../src/delivery.ts'
import { prepareSkillDependencies } from '../src/dependency-runtime.ts'
import { runChatActor } from '../src/chat-actor.ts'
import { ActorUnavailable, startupFailure } from '../src/trial-failure.ts'
import type { ExecutionTrace } from '../src/diagnosis-contract.ts'
import { expandedArchive, readExpansion } from '../src/delivery-export.ts'
import { collectDeliveryDetails } from '../src/delivery-component.ts'
import type { DeliveryDiagnostics } from '../src/delivery-contract.ts'
import { parseProbes, probeEntries } from '../src/delivery-probe.ts'
import { check, deliveryReport, needsTerminal, deliveryVerified, packageRestriction, requireBindings, summarizeEntries } from '../src/delivery-report.ts'
import { canSelectForProject } from '../src/controls.ts'
import { inspectZip, verifyDeployment } from '../src/deploy.ts'
import { checkBytes } from '../src/registry-source.ts'
import { portableMcpConfig } from '../src/mcp.ts'
import { mcpScript } from '../src/designer-mcp.ts'
import { fixedNativeDigest } from '../src/fixed-runtime.ts'
import { nativeFixture } from './native-fixture.ts'
import { offlineWheels, wheel } from './wheel-fixture.ts'

function directory(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'hg-delivery-report-'))
  t.after(() => rmSync(root, { force: true, recursive: true }))
  return root
}

function useScratch(t: TestContext, dir: string) {
  const previous = process.env.TMPDIR
  process.env.TMPDIR = dir
  t.after(() => {
    if (previous === undefined) delete process.env.TMPDIR
    else process.env.TMPDIR = previous
  })
  return realpathSync(dir)
}

const base: Skill = { name: 'guide', summary: 'Guide', markdown: '---\nname: guide\ndescription: Guide\n---\nRead me.' }
const entry = 'scripts/main.py'
const helper: Skill = {
  ...base, kind: 'tool', entry, markdown: base.markdown + ' Run ' + entry,
  files: { [entry]: 'from pathlib import Path\nPath("out.txt").write_text(Path("in.txt").read_text().upper())' },
}
const mcp: Skill = {
  name: 'convert', summary: 'MCP', kind: 'mcp', entry,
  markdown: '---\nname: convert\ndescription: Convert\n---\nCall the tool.',
  files: { [entry]: mcpScript('convert', 'Convert to uppercase.', 'def handle(text):\n    return text.upper()') },
}
const info = {}
const verify = Object.assign(async () => {}, { verifyRemoved: async () => {} })
const script = { component: helper.name, entry, inputs: { 'in.txt': 'public-data' }, outputs: { 'out.txt': 'PUBLIC-DATA' } }
const call = { component: mcp.name, tool: 'run', arguments: { input: 'probe-data' }, expectedText: 'PROBE-DATA' }

test('installation receipts distinguish instruction file checks from context probes', async t => {
  const instruction: Skill = {
    name: 'brief', summary: 'Instructions', kind: 'instruction',
    markdown: '---\nname: brief\ndescription: Project rules.\n---\nUse concise answers.\n',
  }
  for (const harness of ['codex', 'pi', 'opencode', 'deepseek-harness'] as const) {
    const probesContext = harness === 'opencode' || harness === 'deepseek-harness'
    const { checksInstructionContext } = answerAdapters[harness].verify as Reinstall
    assert.equal(Boolean(checksInstructionContext), probesContext)
    const report = deliveryReport(harness, '1', [instruction])
    const adapter = Object.assign(async () => {}, { verifyRemoved: verify.verifyRemoved, checksInstructionContext })
    await deliverBundle([instruction], '1', t.signal, adapter, { report, harness })
    for (const check of [report.install, report.remove]) {
      assert.equal(check.status, 'pass')
      assert.match(check.detail, probesContext ? /本机模拟请求/ : /未核对模型请求上下文/)
    }
  }
})

test('a local verification reports a missing runtime before any invocation', async t => {
  const archive = join(directory(t), 'offline.zip')
  writeFileSync(archive, await deliverBundle([helper], 'missing-runtime', t.signal, verify))
  const result = await verifyDeployment(archive)
  assert.equal(result.report.install.status, 'fail')
  assert.equal(result.report.entries[0].tool.status, 'uncertain')
  assert.equal(result.report.task.status, 'not-applicable')
  assert.equal(result.ok, false)
})

test('a task pass cannot certify tool output and an isolated command error is not an installation failure', async t => {
  for (const status of ['succeeded', 'failed'] as const) {
    const report = deliveryReport('codex', '1', [helper])
    const result = deliverBundle([helper], '1', t.signal, verify, {
      ...info, report,
      smoke: async () => ({ status: 'pass', reason: 'Model worked around the tool.' }),
      executions: () => [{ kind: 'python', component: helper.name, entry, status }],
    })
    await result
    assert.equal(report.install.status, 'pass')
    assert.equal(report.task.status, 'pass')
    assert.equal(report.remove.status, 'pass')
    assert.equal(report.tools.status, 'uncertain')
    assert.equal(report.entries[0].required, true)
    assert.equal(report.entries[0].invocation?.status, status === 'succeeded' ? 'pass' : 'fail')
    assert.equal(report.entries[0].replay?.[status], 1)
    assert.equal(report.entries[0].replay?.unrecovered, status === 'failed' ? 1 : undefined)
    assert.equal(report.formats.find(row => row.format === 'lightweight')?.available, true)
    assert.equal(report.formats.find(item => item.format === 'environment')?.available, false)
    assert.match(report.archiveSha256!, /^[a-f0-9]{64}$/)
  }
  await assert.rejects(deliverBundle([helper], '1', t.signal, verify,
    { ...info, expectedDependencies: ['stale'] }), /执行回执/)
})

const companion: Skill = {
  ...base, markdown: base.markdown + ' Run python3 .agents/skills/guide/scripts/main.py. See .agents/skills/other/scripts/shared.py.',
  files: { ...helper.files, 'scripts/shared.py': 'def utility(): return 1', 'lib/data.mjs': 'export const n = 1' },
}

function passedPackage(skills: Skill[]) {
  const report = deliveryReport('codex', 'fixture', skills)
  for (const key of ['build', 'install', 'terminal', 'permissions', 'task', 'remove'] as const)
    report[key] = check('pass', 'fixture')
  for (const row of report.entries) row.permissions = report.permissions
  return report
}

test('a Skill helper is optional and bundled files do not create checks for tools the component never exposes', () => {
  const report = passedPackage([companion])
  assert.deepEqual(report.entries.map(item => item.entry), [entry])
  assert.deepEqual(report.attachments?.map(item => item.entry), ['lib/data.mjs', 'scripts/shared.py'])
  summarizeEntries(report, [
    { kind: 'python', component: 'other', entry, status: 'failed' },
    { kind: 'python', component: base.name, entry, status: 'unknown' },
    { kind: 'python', component: base.name, entry, status: 'succeeded' },
  ])
  assert.deepEqual(report.entries[0].replay, { succeeded: 1, failed: 0, unknown: 1 })
  assert.equal(report.tools.status, 'uncertain')
  assert.equal(deliveryVerified(report), true)
  report.task = check('not-applicable', 'Not commissioned')
  assert.equal(deliveryVerified(report), true)
  for (const skill of [helper, mcp]) {
    const declared = passedPackage([skill])
    summarizeEntries(declared)
    assert.equal(declared.entries[0].required, true)
    assert.equal(deliveryVerified(declared), false)
  }
})

test('each declared entry needs its own installed call, separately from output and business claims', () => {
  const report = passedPackage([helper, mcp])
  const archiveSha256 = 'd'.repeat(64)
  report.archiveSha256 = archiveSha256
  const delivery = { status: 'unverified' as const, archiveSha256, report, install: 'pass' as const, remove: 'pass' as const }
  const run = { stage: 'ready' as const, skills: [helper, mcp], selectedAttempt: 1, delivery }
  const service = { component: mcp.name, kind: 'mcp' as const, entry: 'run', status: 'succeeded' as const }
  const script = { component: helper.name, kind: 'python' as const, entry, status: 'succeeded' as const }
  summarizeEntries(report, [service, { ...script, entry: 'scripts/not-the-tool.py' }, { ...script, kind: 'node' },
    { ...script, component: 'elsewhere' }, { ...script, status: 'unknown' }])
  assert.equal(report.entries[0].invocation?.status, 'uncertain')
  assert.equal(report.entries[1].invocation?.status, 'pass')
  assert.equal(packageRestriction(delivery), undefined)
  assert.equal(deliveryVerified(report), false)
  assert.equal(canSelectForProject(run).allowed, true)
  assert.ok(packageRestriction(delivery, 'share'))
  report.entries[0].invocation = check('fail', 'Failed after installation')
  assert.equal(canSelectForProject(run).allowed, false)
  report.entries[0].invocation = check('uncertain', 'Missing call')
  report.entries[0].replay = { succeeded: 0, failed: 1, unknown: 0, unrecovered: 1 }
  assert.equal(canSelectForProject(run).allowed, false)
  delete report.entries[0].replay
  report.entries[0].tool = check('fail', 'Wrong output')
  assert.equal(canSelectForProject(run).allowed, false)
  report.entries[0].tool = check('uncertain', 'Unmeasured')
  report.task = check('fail', 'task failed despite working tools')
  summarizeEntries(report, [service, script])
  assert.equal(report.tools.status, 'uncertain')
  assert.ok(report.entries.every(e => e.invocation?.status === 'pass' && e.tool.status === 'uncertain'))
  assert.equal(deliveryVerified(report), true)
  assert.equal(canSelectForProject(run).allowed, true)
  assert.equal(canSelectForProject({ ...run, skills: [...run.skills,
    { ...base, name: 'dictionary', kind: 'reference', entry: 'references/words.md' },
    { ...base, name: 'template', kind: 'template', entry: 'assets/form.txt' }] }).allowed, true)
  assert.ok(packageRestriction(delivery, 'share'))
  const binding = { candidate: 1, component: helper.name, entry, argv: [], sha256: 'a'.repeat(64) }
  assert.equal(canSelectForProject({ ...run, deliveryProbes: [binding] }).allowed, false)
  assert.equal(canSelectForProject({ ...run, deliveryProbes: [{ ...binding, candidate: 2 }] }).allowed, true)
  report.entries.pop()
  assert.equal(canSelectForProject(run).allowed, false)
})

test('the portable package distinguishes required scripts, explicit static usage and missing declarations', async t => {
  const skills = ['reader', 'notes', 'other'].map(name => ({
    name, summary: name, markdown: `---\nname: ${name}\ndescription: Local helper\n---\nRead the data.`,
    files: { 'lib/format.mjs': 'console.log("ready")' },
  }))
  const requiredEntries = { reader: ['lib/format.mjs'], notes: [] }
  const archive = await deliverBundle(skills, 'fixture', t.signal, verify, { requiredEntries })
  const restored = inspectZip(archive)
  const report = deliveryReport('codex', 'fixture', restored.skills, [], restored.requiredEntries)
  assert.deepEqual(report.usageUnknown, ['other'])
  assert.deepEqual(report.entries.filter(row => row.required).map(row => row.component), ['reader'])
  assert.deepEqual(restored.skills.map(componentDigest), skills.map(componentDigest))
  await assert.rejects(deliverBundle(skills, 'fixture', t.signal, verify,
    { requiredEntries: { reader: ['scripts/missing.py'] } }), /requiredEntries/)
})

test('selection checks the actual candidate declarations even when a report omits a required Skill entry', () => {
  const requiredEntries = { [companion.name]: [entry] }
  const report = passedPackage([companion])
  const archiveSha256 = 'd'.repeat(64)
  report.archiveSha256 = archiveSha256
  const delivery = { status: 'unverified' as const, archiveSha256, report, install: 'pass' as const, remove: 'pass' as const }
  const run = { stage: 'ready' as const, skills: [companion], selectedAttempt: 1, delivery }
  assert.deepEqual(report.usageUnknown, [companion.name])
  assert.equal(canSelectForProject(run).allowed, true)
  assert.ok(packageRestriction(delivery, 'share'))
  const prepared = { ...run, attempts: [{ skills: [companion], changes: [], reason: 'Use the command', requiredEntries }] }
  assert.equal(canSelectForProject(prepared).allowed, false)
  report.entries[0].required = true
  delete report.usageUnknown
  assert.equal(canSelectForProject(prepared).allowed, true)
  assert.equal(canSelectForProject({ ...prepared, skills: [{ ...companion, files: {} }] }).allowed, false)
  assert.equal(deliveryVerified(report), false)
  report.entries[0].invocation = check('fail', 'Command failed')
  assert.equal(canSelectForProject(prepared).allowed, false)
})

test('an optional script failure remains visible without invalidating a successful check of a different entry', () => {
  const report = passedPackage([companion])
  const tested = report.entries[0]
  tested.probeSha256 = 'a'.repeat(64)
  tested.tool = check('pass', 'The individual check passed.')
  summarizeEntries(report, [
    { kind: 'python', component: base.name, entry, status: 'failed' },
    { kind: 'node', component: base.name, entry: 'lib/data.mjs', status: 'failed' },
  ])
  assert.deepEqual(report.attachments?.map(item => item.entry), ['scripts/shared.py'])
  assert.equal(report.entries[1].entry, 'lib/data.mjs')
  assert.equal(report.entries[1].replay?.failed, 1)
  assert.equal(tested.replay?.failed, 1)
  assert.equal(tested.tool.status, 'pass')
  assert.equal(report.tools.status, 'uncertain')
  assert.equal(deliveryVerified(report), true)
})

test('an unsuccessful business call stays visible independently of a verified installation', () => {
  const report = passedPackage([helper])
  const tested = report.entries[0]
  tested.probeSha256 = 'a'.repeat(64)
  tested.tool = check('pass', 'output matches')
  const invocation = { kind: 'python' as const, component: helper.name, entry, trial: 1 }
  const failure = { ...invocation, status: 'failed' as const }
  const success = { ...invocation, status: 'succeeded' as const }
  summarizeEntries(report, [failure, { ...success, trial: 2 }])
  assert.equal(tested.replay?.unrecovered, 1)
  assert.equal(report.tools.status, 'uncertain')
  assert.equal(deliveryVerified(report), true)
  summarizeEntries(report, [success, failure])
  assert.equal(tested.replay?.unrecovered, 1)
  assert.equal(deliveryVerified(report), true)
  summarizeEntries(report, [failure, success])
  assert.deepEqual(tested.replay, { succeeded: 1, failed: 1, unknown: 0 })
  assert.equal(deliveryVerified(report), true)
  tested.permissions = check('fail', 'boundary was violated')
  summarizeEntries(report, [failure, success])
  assert.equal(deliveryVerified(report), false)
})

test('an explicit probe can still select a Skill script without exposing imports of a declared tool', () => {
  const vector = { ...script, entry: 'scripts/shared.py' }
  const report = deliveryReport('codex', '1', [companion], [vector])
  assert.deepEqual(parseProbes([vector], report), [vector])
  assert.equal(report.entries.find(row => row.entry === vector.entry)?.required, false)
  const exported = { ...companion, kind: 'tool' as const, entry }
  const restricted = deliveryReport('codex', '1', [exported], [vector])
  assert.throws(() => parseProbes([vector], restricted))
})

test('registration preserves each entry’s required or optional status during replay', () => {
  const binding = { candidate: 1, component: base.name, entry, argv: [], sha256: 'a'.repeat(64) }
  for (const resolved of [[], [binding]]) for (const skill of [helper, companion]) {
    const report = passedPackage([skill])
    requireBindings(report, [binding], resolved)
    summarizeEntries(report, [{ kind: 'python', component: base.name, entry, status: 'succeeded' }])
    assert.equal(report.entries[0].required, skill === helper)
    assert.equal(report.entries[0].registered, true)
    assert.equal(report.entries[0].invocation?.status, 'pass')
    assert.equal(deliveryVerified(report), skill === companion)
  }
  const removed = passedPackage([base])
  requireBindings(removed, [binding], [])
  summarizeEntries(removed)
  assert.equal(removed.tools.status, 'uncertain')
  assert.equal(deliveryVerified(removed), true)
})

test('verification can cover every declared entry even in a large package', () => {
  const skills = Array.from({ length: 40 }, (_, i) => ({ ...helper, name: 'helper-' + i }))
  const report = deliveryReport('codex', '1', skills)
  const probes = skills.map(({ name }) => ({ ...script, component: name }))
  assert.deepEqual(parseProbes(probes, report), probes)
})

test('scripts with an empty output map and MCP calls without expected text only check invocation', () => {
  const report = deliveryReport('codex', '1', [helper, mcp])
  assert.deepEqual(parseProbes([script, call], report), [script, call])
  const invoke = { ...script, inputs: {}, outputs: {} }
  const mcpCall = { ...call, expectedText: undefined }
  assert.deepEqual(parseProbes([invoke, mcpCall], report), [invoke, mcpCall])
  for (const probes of [
    [script, script], [{ ...script, entry: '../main.py' }], [{ ...script, argv: ['a;cat'] }],
    [{ ...script, evaluators: { 'other.csv': { kind: 'csv' } } }],
    [{ ...call, command: 'custom' }], [{ ...call, expectedText: 1 }], [{ ...script, outputs: undefined }],
    [{ ...invoke, corrects: '0'.repeat(64) }],
  ]) assert.throws(() => parseProbes(probes, report))
})

test('standalone includes only approved native bytes, rechecks authorization and detects corrupt files', async t => {
  const root = directory(t)
  const env = process.env
  const bin = join(root, 'fixture')
  writeFileSync(bin, '#!/bin/sh\nprintf "%s" "isolated-cli"\n', { mode: 0o755 })
  const sha256 = fixedNativeDigest('opencode', bin)
  const grant = JSON.stringify({ opencode: { sha256, notice: 'Fixture terms.' } })
  process.env = { ...env, HG_CUSTOMIZATION_REDISTRIBUTION: grant }
  t.after(() => { process.env = env })
  const report = deliveryReport('opencode', '1', [base])
  const bytes = await deliverBundle([base], '1', t.signal, verify, {
    ...info, harness: 'opencode', harnessBin: bin, report,
  })
  const build = () => expandedArchive(inspectZip(bytes), report, 'standalone', bin)
  const archive = build()
  assert.equal(archive.sha256, createHash('sha256').update(archive.bytes).digest('hex'))
  assert.equal(build().sha256, archive.sha256)
  const files = unzipSync(archive.bytes)
  assert.deepEqual(files['lightweight.zip'], bytes)
  assert.equal(strFromU8(files['licenses/opencode.txt']), 'Fixture terms.')
  assert.equal(JSON.parse(strFromU8(files['environment.json'])).verification, 'integrity-only')
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), content, { mode: 0o755 })
  }
  const run = () => execFileSync('/bin/sh', [join(root, 'start.sh')], {
    cwd: root, encoding: 'utf8', env: { PATH: '/usr/bin:/bin' }, stdio: ['ignore', 'pipe', 'pipe'],
  })
  assert.equal(run(), 'isolated-cli')
  writeFileSync(join(root, 'project/.agents/skills/guide/SKILL.md'), 'changed')
  assert.throws(run)
  delete process.env.HG_CUSTOMIZATION_REDISTRIBUTION
  assert.throws(build, /分发授权/)
  readExpansion(archive.bytes, 'standalone', checkBytes).check(inspectZip(bytes), report.target, bin)
  assert.throws(() => readExpansion(archive.bytes, 'environment', checkBytes).check(inspectZip(bytes), report.target, bin))
  process.env.HG_CUSTOMIZATION_REDISTRIBUTION = grant
  writeFileSync(bin, 'changed')
  assert.throws(build, /分发许可/)
})

test('the outer Codex MCP probe supplies library links before running the portable launcher', async t => {
  const project = directory(t)
  // A probe only needs a file. Its path can exceed the Unix socket limit.
  const long = join(directory(t), '临时'.repeat(20))
  mkdirSync(long)
  const scratch = useScratch(t, long)
  mkdirSync(join(project, '.codex'))
  writeFileSync(join(project, '.codex/config.toml'), portableMcpConfig([mcp]))
  const launcher = join(project, 'launcher')
  writeFileSync(launcher, '#!/bin/sh\nprintf "%s\\n" "$@" > probe-args\nexit 1\n', { mode: 0o700 })
  await assert.rejects(answerAdapters.codex.verify({
    project, name: mcp.name, skills: [mcp], launcher, harnessBin: '/fixture/codex', signal: t.signal,
  }), /MCP/)
  const argv = readFileSync(join(project, 'probe-args'), 'utf8').split('\n')
  assert.ok(argv.some(path => path.startsWith(scratch + '/')))
  assert.deepEqual(readdirSync(scratch), [])
  const outer = argv.slice(0, argv.indexOf('--')).join(' ')
  for (const dir of ['lib', 'lib64']) assert.ok(outer.includes('--symlink usr/' + dir + ' /' + dir))
})

test('a spawned MCP trial exiting before the first request remains diagnosable without exposing private stderr', async t => {
  const launcher = join(directory(t), 'launcher')
  const scratch = useScratch(t, directory(t))
  writeFileSync(launcher, '#!/bin/sh\nif [ "$1" = --help ]; then echo --disable-userns; exit; fi\necho "startup interrupted" >&2\nexit 1\n',
    { mode: 0o700 })
  assert.ok(startupFailure('Codex', [mcp], false) instanceof ActorUnavailable)
  assert.ok(startupFailure('Codex', [], true) instanceof ActorUnavailable)
  assert.ok(!(startupFailure('Codex', [mcp], true) instanceof ActorUnavailable))
  for (const id of ['pi', 'opencode', 'deepseek-harness'] as const) {
    for (const captureDiagnostics of [true, false]) {
      const traces: ExecutionTrace[] = []
      await assert.rejects(runChatActor({
        prompt: 'Convert', skills: [mcp], signal: t.signal, launcher, captureDiagnostics,
        model: { model: 'fixture', apiKey: 'fixture-key', baseUrl: 'http://127.0.0.1:1/v1' },
        onActivity() {}, onTrace: trace => traces.push(trace),
      }, {
        id, installation: () => ({ bin: '/fixture/cli' }), tools: new Set(), bridge: Buffer.alloc(0),
        sandbox: () => [], observed: () => false,
        configure: root => {
          assert.equal(dirname(root), scratch)
          return { argv: [], settings: [] }
        },
        mcpTool: () => undefined, decoder: () => ({ accept() {}, result: () => undefined }),
      }), (error: unknown) => error instanceof Error && !(error instanceof ActorUnavailable) && /原因未确认/.test(error.message))
      assert.equal(traces.length, 1)
      assert.deepEqual(readdirSync(scratch), [])
      assert.equal(traces[0].stderr, captureDiagnostics ? 'startup interrupted\n' : undefined)
    }
  }
})

test('the terminal probe, actual script command and declared output are checked independently', async t => {
  let status: 'succeeded' | 'failed' | 'unknown' = 'succeeded'
  t.mock.method(answerAdapters.codex, 'answer', async ({ model, files, onTrace }: ActorInput) => {
    for (let i = 0; i < 2; i++)
      await (await fetch(model.baseUrl, { headers: { authorization: 'Bearer ' + model.apiKey } })).text()
    if (files?.inputs['probe.txt'])
      return { artifacts: { 'proof.txt': files.inputs['probe.txt'], 'bounds.txt': 'input,host,network' } }
    onTrace?.({ source: 'codex', capture: 'complete', gaps: [], reads: [],
      calls: [{ id: 1, component: helper.name, entry, kind: 'python', status, output: 'private-probe-warning' }] })
    return { output: '', skillRead: null, executions: [{ component: helper.name, entry, kind: 'python', status }],
      artifacts: script.outputs }
  })
  const input = { project: directory(t), name: helper.name, skills: [helper], signal: t.signal }
  for (const [probe, called, output] of [
    [undefined, 'uncertain', 'uncertain'], [script, 'pass', 'pass'],
    [{ ...script, outputs: { 'out.txt': 'wrong' } }, 'pass', 'fail'], [script, 'fail', 'fail'],
    [script, 'uncertain', 'uncertain'], [{ ...script, outputs: {} }, 'uncertain', 'not-applicable'],
  ] as const) {
    const report = deliveryReport('codex', 'fixture', [helper])
    status = called === 'fail' ? 'failed' : called === 'uncertain' ? 'unknown' : 'succeeded'
    const details: DeliveryDiagnostics = {}
    await probeEntries(input, report, probe ? [probe] : [], undefined, collectDeliveryDetails(details).onProbe)
    if (probe) assert.equal(details.probes?.[0].trace?.calls[0].output, 'private-probe-warning')
    assert.doesNotMatch(JSON.stringify(report), /private-probe-warning/)
    const row = report.entries[0]
    assert.equal(row.permissions.status, 'pass')
    assert.equal(row.invocation?.status, called)
    assert.equal(row.tool.status, output)
    assert.equal(report.task.status, 'not-applicable')
    if (probe && called === 'uncertain') {
      report.build = report.install = report.remove = check('pass', 'fixture')
      row.registered = true
      const archiveSha256 = report.archiveSha256 = 'a'.repeat(64)
      const delivery = { status: 'unverified' as const, archiveSha256, report, install: 'pass' as const, remove: 'pass' as const }
      assert.equal(packageRestriction(delivery, 'select') === undefined, output === 'not-applicable')
      assert.equal(deliveryVerified(report), false)
    }
  }
})

test('portable MCP failures identify resource pressure without echoing diagnostics or accepting a failed check', async t => {
  const project = directory(t)
  mkdirSync(join(project, '.codex'))
  writeFileSync(join(project, '.codex/config.toml'), portableMcpConfig([mcp]))
  const launcher = join(project, 'mock-launcher')
  const input = { project, name: mcp.name, skills: [mcp], launcher, signal: t.signal }
  const busy = 'bwrap: Creating new namespace failed: Resource temporarily unavailable'
  t.mock.method(answerAdapters.codex, 'answer', async () => { throw new Error('Skip unrelated terminal fixture') })
  async function run(body: string) {
    writeFileSync(launcher, '#!/bin/sh\n' + body + '\n', { mode: 0o700 })
    const report = deliveryReport('codex', 'fixture', [mcp])
    await probeEntries(input, report, [call])
    assert.doesNotMatch(JSON.stringify(report), /private-|probe-data|runpy|\.agents|\/tmp\/|bwrap:/i)
    return report.entries[0]
  }
  for (const [script, hint] of [
    ['echo "' + busy + '" >&2; exit 1', /资源暂不可用.*2048/],
    ['echo "bwrap: private-message $PWD" >&2; exit 1', /无法启动隔离环境/],
    ['echo "$@ private-source" >&2; exit 1', /隔离命令异常退出/],
    ['echo "private-marker"', /返回值未通过/],
  ] as const) {
    const entry = await run(script)
    assert.equal(entry.permissions.status, 'fail')
    assert.match(entry.permissions.detail, hint)
    assert.equal(entry.tool.status, 'uncertain')
  }

  // A service could imitate a trusted launcher's error on stderr.
  const entry = await run([
    'if test -f .agents/skills/convert/canary; then exec /bin/cat .agents/skills/convert/canary; fi',
    '/bin/cat >/dev/null', 'echo "' + busy + '" >&2', 'exit 1',
  ].join('\n'))
  assert.equal(entry.permissions.status, 'pass')
  assert.equal(entry.tool.status, 'fail')
  assert.match(entry.tool.detail, /隔离命令异常退出/)
  assert.doesNotMatch(entry.tool.detail, /资源暂不可用|2048/)
  const mismatch = await run([
    'if test -f .agents/skills/convert/canary; then exec /bin/cat .agents/skills/convert/canary; fi',
    '/bin/cat >/dev/null',
    "echo '{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"protocolVersion\":\"2025-06-18\"}}'",
    "echo '{\"jsonrpc\":\"2.0\",\"id\":2,\"result\":{\"tools\":[{\"name\":\"run\"}]}}'",
    "echo '{\"jsonrpc\":\"2.0\",\"id\":3,\"result\":{\"content\":[{\"type\":\"text\",\"text\":\"wrong\"}]}}'",
  ].join('\n'))
  assert.equal(mismatch.invocation?.status, 'pass')
  assert.equal(mismatch.tool.status, 'fail')
})

for (const harness of ['codex', 'pi', 'opencode', 'deepseek-harness'] as const)
  test(harness + ' checks installed script artifacts and portable MCP output with a loopback fixture',
  nativeFixture(harness), async t => {
    const root = directory(t)
    const [version] = answerRuntimes().binaries[harness].keys()
    const node: Skill = {
      ...base, name: 'native-node', markdown: base.markdown.replace('guide', 'native-node') + ' Run scripts/main.mjs',
      files: { 'scripts/main.mjs': 'import fs from "node:fs"; fs.writeFileSync("out.csv", "label\\r\\n" + fs.readFileSync("in.txt", "utf8").toUpperCase() + "\\r\\n")' },
    }
    // A probe must use the files installed in the clean target project. A
    // successful service-side package mount would not prove portability.
    offlineWheels(t, root)
    writeFileSync(join(root, 'formatter-1-py3-none-any.whl'), wheel('formatter', '1', 'def convert(text): return text.upper()\n'))
    const scriptTool: Skill = {
      ...helper, runtime: { packages: ['formatter==1'] },
      files: { [entry]: [
        'from pathlib import Path', 'import os, sys, formatter',
        'assert sys.argv[0] == ".agents/skills/guide/scripts/main.py"',
        'root = Path.cwd()', 'os.chdir("/")',
        'assert Path(__file__).with_name("rate.txt").read_text() == "5"', 'os.chdir(root)',
        'assert Path(formatter.__file__).is_relative_to(Path.cwd())',
        'Path("out.txt").write_text(formatter.convert(Path("in.txt").read_text()))',
      ].join('\n'), 'scripts/rate.txt': '5' },
    }
    const skills = await prepareSkillDependencies(harness === 'codex' ? [scriptTool, mcp, node] : [scriptTool, mcp])
    const bytes = await deliverBundle(skills, version, t.signal, verify, { ...info, harness })
    const file = join(root, 'light.zip')
    const probes = join(root, 'probes.json')
    writeFileSync(file, bytes)
    const nodeProbe = { ...script, component: node.name, entry: 'scripts/main.mjs', outputs: { 'out.csv': 'label\nPUBLIC-DATA\n' } }
    writeFileSync(probes, JSON.stringify(harness === 'codex' ? [script, call, nodeProbe] : [script, call]))
    const { ok, report } = await verifyDeployment(file, probes)
    assert.equal(ok, true, JSON.stringify(report))
    assert.equal(report.archiveSha256, createHash('sha256').update(bytes).digest('hex'))
    for (const step of ['install', 'terminal', 'permissions', 'tools', 'remove'] as const)
      assert.equal(report[step].status, 'pass')
    assert.ok(report.entries.every(e => e.probeSha256?.length === 64))
    assert.ok(report.entries.every(e => e.invocation?.status === 'pass'))
    assert.equal(report.task.status, 'not-applicable')
    assert.doesNotMatch(JSON.stringify(report), /public-data|probe-data|\.zip|\/tmp\//i)
    if (harness !== 'codex') return
    const incomplete = await verifyDeployment(file)
    assert.equal(incomplete.ok, false)
    assert.equal(incomplete.report.install.status, 'pass')
    assert.equal(incomplete.report.entries[0].invocation?.status, 'uncertain')
    writeFileSync(probes, JSON.stringify([{ ...call, expectedText: 'wrong' }]))
    const failed = await verifyDeployment(file, probes)
    assert.equal(failed.ok, false)
    assert.equal(failed.report.install.status, 'pass')
    assert.equal(failed.report.tools.status, 'fail')
    assert.equal(failed.report.entries.find(row => row.kind === 'mcp')?.invocation?.status, 'pass')
    assert.equal(failed.report.entries[0].tool.status, 'uncertain')
    assert.equal(failed.report.remove.status, 'pass')
  })

test('full environment verification binds the outer ZIP, rejects edited content and never inherits task results',
  nativeFixture('codex'), async t => {
    const root = directory(t)
    const [[version, bin]] = answerRuntimes().binaries.codex
    const report = deliveryReport('codex', version, [base])
    const bytes = await deliverBundle([base], version, t.signal, verify, { ...info, harnessBin: bin, report })
    const archive = expandedArchive(inspectZip(bytes), report, 'environment')
    const path = join(root, 'environment.zip')
    writeFileSync(path, archive.bytes)
    const checked = await verifyDeployment(path, undefined, 'environment')
    assert.equal(checked.ok, true, JSON.stringify(checked))
    assert.equal(checked.report.archiveSha256, archive.sha256)
    assert.equal(checked.report.format, 'environment')
    assert.equal(checked.report.terminal.status, 'not-applicable')
    assert.equal(checked.report.permissions.status, 'not-applicable')
    assert.equal(checked.report.task.status, 'not-applicable')
    const changed = Buffer.from(archive.bytes)
    const offset = changed.indexOf('Read me.')
    assert.ok(offset > 0)
    changed[offset] ^= 1
    writeFileSync(path, changed)
    const refused = await verifyDeployment(path, undefined, 'environment')
    assert.equal(refused.ok, false)
    assert.equal(refused.report.build.status, 'fail')
    assert.equal(refused.report.install.status, 'uncertain')
  })

test('static packages skip terminal checks, including unrelated shell activity, while hidden scripts and dependencies require them', async t => {
  const report = deliveryReport('codex', '1', [base])
  const call = { component: 'other', kind: 'python' as const, status: 'succeeded' as const, entry }
  await deliverBundle([base], '1', t.signal, verify, { report, nativeProbes: true, executions: () => [call] })
  assert.equal(report.terminal.status, 'not-applicable')
  assert.equal(report.permissions.status, 'not-applicable')
  assert.equal(deliveryVerified(report), true)
  const observed = deliveryReport('codex', '1', [base])
  await deliverBundle([base], '1', t.signal, verify, {
    report: observed, executions: () => [{ ...call, component: base.name }],
  })
  assert.equal(observed.terminal.status, 'uncertain')
  assert.equal(deliveryVerified(observed), false)
  assert.equal(needsTerminal([mcp]), false)
  assert.equal(needsTerminal([mcp, helper]), true)
  const delivery = { status: 'ready' as const, archiveSha256: report.archiveSha256, report, install: 'pass' as const, remove: 'pass' as const }
  assert.equal(canSelectForProject({ stage: 'ready', skills: [base], delivery }).allowed, true)
  for (const skill of [
    { ...base, files: { [entry]: 'print(1)' } },
    { ...base, files: { 'lib/a.mjs': 'export const a = 1' } },
    { ...base, dependencies: { commands: ['git'], python: [] } },
    { ...base, runtime: { python: '>=3.10' } },
  ] as Skill[]) {
    const pending = deliveryReport('codex', '1', [skill])
    assert.deepEqual(pending.entries, [])
    assert.equal(pending.terminal.status, 'uncertain')
    assert.equal(deliveryVerified(pending), false)
    assert.equal(canSelectForProject({ stage: 'ready', skills: [skill], delivery }).allowed, false)
  }
})

test('an MCP-only verification checks isolation and the requested call without requiring terminal access or claiming a text match',
  nativeFixture('codex'), async t => {
    const root = directory(t)
    const [version] = answerRuntimes().binaries.codex.keys()
    const archive = join(root, 'mcp.zip')
    const probes = join(root, 'call.json')
    writeFileSync(archive, await deliverBundle([mcp], version, t.signal, verify))
    writeFileSync(probes, JSON.stringify([{ ...call, expectedText: undefined }]))
    const { ok, report } = JSON.parse(execFileSync(process.execPath, [
      join(import.meta.dirname, '../src/deploy.ts'), 'verify', archive, '--probes', probes, '--json',
    ], { encoding: 'utf8' }))
    assert.ok(ok, JSON.stringify(report))
    assert.equal(report.terminal.status, 'not-applicable')
    assert.equal(report.permissions.status, 'pass')
    assert.equal(report.entries[0].invocation?.status, 'pass')
    assert.equal(report.entries[0].tool.status, 'not-applicable')
    assert.equal(report.task.status, 'not-applicable')
  })
