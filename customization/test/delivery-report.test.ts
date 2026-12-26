import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { strFromU8, unzipSync } from 'fflate'
import type { Skill } from '../contract.ts'
import { answerAdapters } from '../src/answer-adapters.ts'
import { answerRuntimes } from '../src/answer-runtimes.ts'
import { deliverBundle } from '../src/delivery.ts'
import { expandedArchive, readExpansion } from '../src/delivery-export.ts'
import { parseProbes, probeEntries } from '../src/delivery-probe.ts'
import { check, deliveryReport, deliveryVerified, requireBindings, summarizeEntries } from '../src/delivery-report.ts'
import { verifyDeployment } from '../src/deploy.ts'
import { checkBytes } from '../src/registry-source.ts'
import { mcpScript } from '../src/designer-mcp.ts'
import { fixedNativeDigest } from '../src/fixed-runtime.ts'
import { nativeFixture } from './native-fixture.ts'

function directory(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'hg-delivery-report-'))
  t.after(() => rmSync(root, { force: true, recursive: true }))
  return root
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

test('a task pass does not certify tool output and cannot mask an observed failed invocation', async t => {
  for (const status of ['succeeded', 'failed'] as const) {
    const report = deliveryReport('codex', '1', [helper])
    const result = deliverBundle([helper], '1', t.signal, verify, {
      ...info, report,
      smoke: async () => ({ status: 'pass', reason: 'Model worked around the tool.' }),
      executions: () => [{ kind: 'python', component: helper.name, entry, status }],
    })
    if (status === 'failed') await assert.rejects(result, /工具检查失败/)
    else await result
    assert.equal(report.install.status, 'pass')
    assert.equal(report.task.status, 'pass')
    assert.equal(report.remove.status, 'pass')
    assert.equal(report.tools.status, status === 'failed' ? 'fail' : 'uncertain')
    assert.equal(report.entries[0].required, true)
    assert.equal(report.entries[0].replay?.[status], 1)
    if (status === 'failed') assert.equal(report.formats.some(row => row.available), false)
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
  report.task = check('uncertain', 'No public cases')
  assert.equal(deliveryVerified(report), false)
  for (const skill of [helper, mcp]) {
    const declared = passedPackage([skill])
    summarizeEntries(declared)
    assert.equal(declared.entries[0].required, true)
    assert.equal(deliveryVerified(declared), false)
  }
})

test('every directly observed script failure blocks delivery, even if unlisted or independently tested', () => {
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
  assert.equal(report.tools.status, 'fail')
  assert.equal(deliveryVerified(report), false)
})

test('an explicit probe can still select a Skill script without exposing imports of a declared tool', () => {
  const vector = { ...script, entry: 'scripts/shared.py' }
  const report = deliveryReport('codex', '1', [companion], [vector])
  assert.deepEqual(parseProbes([vector], report), [vector])
  assert.equal(report.entries.find(row => row.entry === vector.entry)?.required, true)
  const exported = { ...companion, kind: 'tool' as const, entry }
  const restricted = deliveryReport('codex', '1', [exported], [vector])
  assert.throws(() => parseProbes([vector], restricted))
})

test('an unresolved or inconclusive registered check cannot disappear behind a passing replay', () => {
  const binding = { candidate: 1, component: base.name, entry, argv: [], sha256: 'a'.repeat(64) }
  for (const resolved of [[], [binding]]) {
    const report = passedPackage([companion])
    requireBindings(report, [binding], resolved)
    summarizeEntries(report, [{ kind: 'python', component: base.name, entry, status: 'succeeded' }])
    assert.equal(report.entries[0].required, true)
    assert.equal(deliveryVerified(report), false)
  }
  const removed = passedPackage([base])
  requireBindings(removed, [binding], [])
  summarizeEntries(removed)
  assert.equal(removed.tools.status, 'uncertain')
  assert.equal(deliveryVerified(removed), false)
})

test('verification can cover every declared entry even in a large package', () => {
  const skills = Array.from({ length: 40 }, (_, i) => ({ ...helper, name: 'helper-' + i }))
  const report = deliveryReport('codex', '1', skills)
  const probes = skills.map(({ name }) => ({ ...script, component: name }))
  assert.deepEqual(parseProbes(probes, report), probes)
})

test('unregistered entry points, shell syntax, missing expected output and duplicated probes are rejected', () => {
  const report = deliveryReport('codex', '1', [helper, mcp])
  assert.deepEqual(parseProbes([script, call], report), [script, call])
  for (const probes of [
    [script, script], [{ ...script, entry: '../main.py' }], [{ ...script, argv: ['a;cat'] }],
    [{ ...script, evaluators: { 'other.csv': { kind: 'csv' } } }],
    [{ ...call, command: 'custom' }], [{ ...call, expectedText: undefined }], [{ ...script, outputs: {} }],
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
  const build = () => expandedArchive(bytes, [base], report, 'standalone', bin)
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
  readExpansion(archive.bytes, 'standalone', checkBytes).check([base], report.target, bin)
  assert.throws(() => readExpansion(archive.bytes, 'environment', checkBytes).check([base], report.target, bin))
  process.env.HG_CUSTOMIZATION_REDISTRIBUTION = grant
  writeFileSync(bin, 'changed')
  assert.throws(build, /分发许可/)
})

test('portable MCP failures identify resource pressure without echoing diagnostics or accepting a failed check', async t => {
  const project = directory(t)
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
    const skills = harness === 'codex' ? [helper, mcp, node] : [helper, mcp]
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
    assert.equal(report.task.status, 'uncertain')
    assert.doesNotMatch(JSON.stringify(report), /public-data|probe-data|\.zip|\/tmp\//i)
    if (harness !== 'codex') return
    writeFileSync(probes, JSON.stringify([{ ...call, expectedText: 'wrong' }]))
    const failed = await verifyDeployment(file, probes)
    assert.equal(failed.ok, false)
    assert.equal(failed.report.install.status, 'pass')
    assert.equal(failed.report.tools.status, 'fail')
    assert.equal(failed.report.entries[0].tool.status, 'uncertain')
    assert.equal(failed.report.remove.status, 'pass')
  })

test('full environment verification binds the outer ZIP, rejects edited content and never inherits task results',
  nativeFixture('codex'), async t => {
    const root = directory(t)
    const [[version, bin]] = answerRuntimes().binaries.codex
    const report = deliveryReport('codex', version, [base])
    const bytes = await deliverBundle([base], version, t.signal, verify, { ...info, harnessBin: bin, report })
    const archive = expandedArchive(bytes, [base], report, 'environment')
    const path = join(root, 'environment.zip')
    writeFileSync(path, archive.bytes)
    const checked = await verifyDeployment(path, undefined, 'environment')
    assert.equal(checked.ok, true, JSON.stringify(checked))
    assert.equal(checked.report.archiveSha256, archive.sha256)
    assert.equal(checked.report.format, 'environment')
    assert.equal(checked.report.terminal.status, 'pass')
    assert.equal(checked.report.task.status, 'uncertain')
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
