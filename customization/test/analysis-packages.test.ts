import assert from 'node:assert/strict'
import { linkSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { unzipSync } from 'fflate'
import { analysisTool } from '../src/analysis-tool.ts'
import { prepareAnalysisPackages } from '../src/dependency-runtime.ts'
import type { PackageDiagnostic } from '../src/wheel-source.ts'
import { offlineWheels, wheel } from './wheel-fixture.ts'

function profile(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'hg-analysis-profile-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const packages = join(root, 'installed')
  offlineWheels(t, root)
  process.env.HG_CUSTOMIZATION_ANALYSIS_PACKAGES = packages
  process.env.HG_CUSTOMIZATION_ANALYSIS_PYTHON = '/usr/bin/python3'
  const install = (bytes: Uint8Array) => {
    for (const [name, data] of Object.entries(unzipSync(bytes))) {
      const path = join(packages, name)
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, data)
    }
  }
  install(wheel('meter', '2', 'import units\nvalue = units.n', 'units>=3'))
  linkSync(join(packages, 'meter-2.dist-info', 'METADATA'), join(root, 'cached-metadata'))
  return { root, packages, install }
}

test('explicit requirements reuse a complete profile offline and record the mounted versions', async t => {
  const { root, packages, install } = profile(t)
  const prepare = (request: string) => prepareAnalysisPackages([request], '/usr/bin/python3', join(root, 'scratch'), {
    signal: t.signal, authorize() { assert.fail('unexpected package lookup') },
  })
  await assert.rejects(prepare('meter>=1,<3')) // Missing required transitive package.
  install(wheel('units', '3', 'n=3'))
  const before = readdirSync(packages)
  const ready = await prepare('meter>=1,<3')
  assert.equal(ready.directory, packages)
  assert.deepEqual(ready.lock.components[0].packages.map(p => [p.name, p.version]), [['meter', '2'], ['units', '3']])
  assert.equal(JSON.stringify(ready.lock).includes(root), false)
  await assert.rejects(prepare('meter>=3'))
  assert.deepEqual(readdirSync(packages), before)
})

test('analysis exposes exactly one environment and never activates profile startup hooks', {
  skip: process.env.HG_BWRAP_BIN || process.env.HG_CODEX_BIN ? false : 'Set HG_BWRAP_BIN or HG_CODEX_BIN for Bubblewrap',
}, async t => {
  const { packages, root, install } = profile(t)
  install(wheel('units', '3', 'n=3'))
  writeFileSync(join(packages, 'activate.pth'), 'import sys; sys.exit(20)\n')
  writeFileSync(join(root, 'meter-4-py3-none-any.whl'), wheel('meter', '4', 'value=4'))
  const analyze = (request: string) => analysisTool({
    signal: t.signal, packages: [request], onActivity() {}, checkOutbound: () => ({ allowed: false, reason: 'offline' }),
  }).execute({ code: `import meter, importlib.util
from pathlib import Path
with (Path.home() / '.meter-cache').open('x') as cache:
    cache.write('local')
print(meter.value, importlib.util.find_spec('units') is not None)` })
  assert.partialDeepStrictEqual(await analyze('meter==2'), { ok: true, stdout: '3 True\n' })
  const prepared = await analyze('meter==4') as { packageDiagnostics: PackageDiagnostic[] }
  assert.partialDeepStrictEqual(prepared, { ok: true, stdout: '4 False\n' })
  const installed = prepared.packageDiagnostics.at(-1)!
  assert.equal(installed.source, 'wheelhouse')
  assert.equal(installed.exitCode, 0)
  assert.match(installed.stderr!, /meter/)
  assert.doesNotMatch(JSON.stringify(prepared), /hg-analysis-profile-/)
  const failure = await analyze('meter==5') as { packageDiagnostics: PackageDiagnostic[] }
  assert.partialDeepStrictEqual(failure, { ok: false })
  const unavailable = failure.packageDiagnostics.at(-1)!
  assert.notEqual(unavailable.exitCode, 0)
  assert.ok(unavailable.argv.includes('meter==5'))
  assert.match(unavailable.stderr!, /meter/)
  assert.doesNotMatch(JSON.stringify(failure), /hg-analysis-profile-/)
})
