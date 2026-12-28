import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { strFromU8, unzipSync } from 'fflate'
import { answerRuntimes } from '../src/answer-runtimes.ts'
import { deliverBundle } from '../src/delivery.ts'
import { expandedArchive, readExpansion } from '../src/delivery-export.ts'
import { deliveryReport } from '../src/delivery-report.ts'
import { inspectZip, verifyDeployment } from '../src/deploy.ts'
import { deliveryProfiles } from '../src/environments/runtime-archive.ts'
import { runtimeLock } from '../src/environments/runtime-component.ts'
import { installedRuntime, installRuntime } from '../src/environments/runtime-delivery.ts'
import { runtimeTree } from '../src/environments/runtime-files.ts'
import { fixedNativeDigest } from '../src/fixed-runtime.ts'
import { checkBytes } from '../src/registry-source.ts'
import { nativeFixture } from './native-fixture.ts'

const skills = [{ name: 'guide', summary: 'Guide', markdown: '---\nname: guide\ndescription: Guide\n---\nRead inventory.' }]
const verify = Object.assign(async () => {}, { verifyRemoved: async () => {} })
const info = { checked: 1, passed: 1, decision: 'review', limitations: [] }

function fixture(t: TestContext, runtime = 'python') {
  const root = mkdtempSync(join(tmpdir(), 'hg-tool-archive-'))
  const env = process.env
  const path = join(root, 'catalog.json')
  process.env = { ...env, HG_CUSTOMIZATION_ENVIRONMENTS: path, HG_CUSTOMIZATION_REDISTRIBUTION: '{}' }
  t.after(() => {
    process.env = env
    rmSync(root, { recursive: true, force: true })
  })
  const source = join(root, 'app')
  mkdirSync(join(source, 'bin'), { recursive: true })
  mkdirSync(join(source, 'empty'))
  writeFileSync(join(source, 'bin/empty'), '', { mode: 0o700 })
  writeFileSync(join(source, 'bin/report.py'), [
    'from pathlib import Path',
    'print((Path(__file__).parents[2] / "deps/stock").read_text())',
  ].join('\n'))
  const dep = join(root, 'sample.txt')
  writeFileSync(dep, 'quantity-example-42')
  const config = {
    source, sha256: runtimeTree(source).sha256, version: '1.0', runtime, entry: 'bin/report.py',
    dependencies: [{ name: 'stock', source: dep, sha256: runtimeTree(dep).sha256 }],
    probe: { args: ['internal-scoring-argument'], expected: 'quantity-example-42\n' },
  }
  const id = 'supply'
  const lock = runtimeLock(id, config)
  const component = { id, type: 'runtime' }
  const profile = { id: 'inventory', digest: '1'.repeat(64), components: [component], runtimes: [lock] }
  writeFileSync(path, JSON.stringify({ environments: [
    { id: profile.id, title: 'Stock', components: [{ ...component, config }] },
  ] }))
  const bin = join(root, 'synthetic-harness')
  writeFileSync(bin, '#!/bin/sh\nexec /usr/bin/python3 -EBS "$HG_TASK_TOOLS_ROOT/supply/payload/bin/report.py"\n', { mode: 0o700 })
  const grant = {
    'runtime:supply': { sha256: lock.sha256, notice: 'All synthetic runtime terms.' },
    opencode: { sha256: fixedNativeDigest('opencode', bin), notice: 'Synthetic harness terms.' },
  }
  async function deliver(taskEnvironments = [profile]) {
    const report = deliveryReport('opencode', '1', skills)
    const original = await deliverBundle(skills, '1', t.signal, verify, {
      ...info, harness: 'opencode', harnessBin: bin, report, taskEnvironments,
    })
    const build = (format: 'standalone' | 'environment') => expandedArchive(inspectZip(original), report, format, bin)
    return { report, original, build }
  }
  return { root, bin, grant, profile, dep, deliver, lock }
}

test('lightweight locks exclude private probes, unavailable grants block both expanded formats', async t => {
  const { root, grant, deliver, profile, lock } = fixture(t)
  const { report, original, build } = await deliver()
  const light = inspectZip(original)
  assert.deepEqual(light.profiles, [profile])
  assert.deepEqual(Object.keys(light.files).sort(), ['README.md', 'manifest.json', 'skills/guide/SKILL.md'])
  const manifest = strFromU8(light.files['manifest.json'])
  for (const secret of [root, 'internal-scoring-argument', 'quantity-example-42', 'probe']) assert.ok(!manifest.includes(secret))
  for (const format of ['environment', 'standalone'] as const) {
    const entry = report.formats.find(row => row.format === format)!
    assert.equal(entry.available, false)
    assert.match(entry.reason, /再分发许可/)
    assert.throws(() => build(format))
  }
  assert.throws(() => deliveryProfiles([{ ...profile, runtimes: [] }]))
  assert.throws(() => deliveryProfiles([{ ...profile, runtimes: [{ ...lock, version: '2.0' }] }]))
  assert.throws(() => deliveryProfiles([{ ...profile, runtimes: [{ ...lock, source: root }] }]))
  process.env.HG_CUSTOMIZATION_REDISTRIBUTION = JSON.stringify(grant)
  const mixed = await deliver([{ ...profile, components: [...profile.components, { id: 'portal', type: 'web' }] }])
  assert.equal(mixed.report.formats.find(row => row.format === 'standalone')!.available, false)
  assert.match(mixed.report.formats.find(row => row.format === 'environment')!.reason, /另需/)
  const zip = join(root, 'light.zip')
  writeFileSync(zip, original)
  delete process.env.HG_CUSTOMIZATION_ENVIRONMENTS
  const result = await verifyDeployment(zip)
  assert.equal(result.report.build.status, 'pass')
  assert.equal(result.report.install.status, 'fail') // No such local harness version.
})

test('both expanded ZIPs carry a runnable and reinstallable runtime and verify without the server registry', async t => {
  const { root, grant, deliver, bin, dep, lock } = fixture(t)
  process.env.HG_CUSTOMIZATION_REDISTRIBUTION = JSON.stringify(grant)
  const { report, build, original } = await deliver()
  const standalone = build('standalone')
  const environment = build('environment')
  const prefix = 'runtime/tools/supply/'
  const files = unzipSync(standalone.bytes)
  const [tool] = JSON.parse(strFromU8(files['environment.json'])).tools
  assert.equal(tool.sha256, lock.sha256)
  assert.equal(tool.path, prefix)
  assert.deepEqual(JSON.parse(strFromU8(files[prefix + 'manifest.json'])), lock)
  assert.equal(strFromU8(files[prefix + 'LICENSE.txt']), grant['runtime:supply'].notice)
  assert.deepEqual(JSON.parse(strFromU8(files[prefix + 'executables.json'])), ['payload/bin/empty'])
  assert.equal(strFromU8(files[prefix + 'deps/stock']), 'quantity-example-42')
  assert.ok(files[prefix + 'payload/empty/'])
  assert.ok(!Buffer.from(standalone.bytes).includes(root))
  assert.ok(!Buffer.from(standalone.bytes).includes('internal-scoring-argument'))
  const zip = join(root, 'archive.zip')
  const expanded = join(root, 'expanded')
  writeFileSync(zip, standalone.bytes)
  execFileSync('/usr/bin/unzip', ['-q', zip, '-d', expanded])
  const run = () => execFileSync('/bin/sh', [join(expanded, 'start.sh')], { encoding: 'utf8',
    env: { PATH: '/usr/bin:/bin' }, stdio: ['ignore', 'pipe', 'pipe'] })
  assert.equal(run(), 'quantity-example-42\n')
  const installed = join(root, 'installed')
  const receipt = installRuntime(join(expanded, prefix), installed, tool.bundleSha256)
  assert.deepEqual(runtimeLock(lock.id, installedRuntime(installed, receipt.lock)), lock)
  writeFileSync(join(expanded, prefix, 'deps/stock'), 'changed')
  assert.throws(run)
  writeFileSync(dep, 'changed')
  assert.throws(() => build('environment'), /登记的任务工具/)
  writeFileSync(dep, 'quantity-example-42')
  process.env.HG_CUSTOMIZATION_REDISTRIBUTION = JSON.stringify({ opencode: grant.opencode })
  assert.throws(() => build('standalone'), /再分发许可/)
  delete process.env.HG_CUSTOMIZATION_ENVIRONMENTS
  delete process.env.HG_CUSTOMIZATION_REDISTRIBUTION
  readExpansion(standalone.bytes, 'standalone', checkBytes).check(inspectZip(original), report.target, bin)
  readExpansion(environment.bytes, 'environment', checkBytes).check(inspectZip(original), report.target, bin)
  for (const marker of ['quantity-example-42', 'payload/bin/empty"', 'All synthetic runtime terms.']) {
    const bytes = Buffer.from(standalone.bytes)
    const offset = bytes.indexOf(marker)
    assert.ok(offset > 0)
    bytes[offset] ^= 1
    assert.throws(() => readExpansion(bytes, 'standalone', checkBytes).check(inspectZip(original), report.target, bin))
  }
})

test('a Node runtime needs independent approval of the interpreter', async t => {
  const { grant, deliver } = fixture(t, 'node')
  process.env.HG_CUSTOMIZATION_REDISTRIBUTION = JSON.stringify(grant)
  const { report } = await deliver()
  for (const option of report.formats.filter(row => row.format !== 'lightweight')) {
    assert.equal(option.available, false)
    assert.match(option.reason, /Node\.js/)
  }
})

test('offline deployment verifies packaged task files with a real local harness and rejects changed dependencies',
  nativeFixture('codex'), async t => {
    const { root, grant, profile } = fixture(t)
    process.env.HG_CUSTOMIZATION_REDISTRIBUTION = JSON.stringify(grant)
    const [[version, bin]] = answerRuntimes().binaries.codex
    const report = deliveryReport('codex', version, skills)
    const original = await deliverBundle(skills, version, t.signal, verify, {
      ...info, harnessBin: bin, report, taskEnvironments: [profile],
    })
    const archive = expandedArchive(inspectZip(original), report, 'environment')
    const zip = join(root, 'environment.zip')
    writeFileSync(zip, archive.bytes)
    delete process.env.HG_CUSTOMIZATION_ENVIRONMENTS
    delete process.env.HG_CUSTOMIZATION_REDISTRIBUTION
    const light = join(root, 'lightweight.zip')
    writeFileSync(light, original)
    const installed = await verifyDeployment(light)
    assert.equal(installed.ok, true, JSON.stringify(installed.report))
    assert.match(installed.report.build.detail, /任务环境仅附公开清单/)
    assert.equal(installed.report.task.status, 'not-applicable')
    const result = await verifyDeployment(zip, undefined, 'environment')
    assert.equal(result.ok, true, JSON.stringify(result.report))
    assert.match(result.report.build.detail, /已核对任务工具/)
    assert.equal(result.report.task.status, 'not-applicable')
    const bytes = readFileSync(zip)
    const offset = bytes.indexOf('quantity-example-42')
    assert.ok(offset > 0)
    bytes[offset] ^= 1
    writeFileSync(zip, bytes)
    const changed = await verifyDeployment(zip, undefined, 'environment')
    assert.equal(changed.ok, false)
    assert.equal(changed.report.build.status, 'fail')
    assert.equal(changed.report.install.status, 'uncertain')
  })
