import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { Skill } from '../contract.ts'
import { prepareSkillDependencies } from '../src/dependency-runtime.ts'
import { restoreWheels } from '../src/deploy-project.ts'
import { wheelHosts } from '../src/wheel-source.ts'
import { mockSource, offlineWheels } from './wheel-fixture.ts'

test('CLI download consent is independent of the service and cannot override an offline source', async t => {
  const root = mkdtempSync(join(tmpdir(), 'hg-wheel-sources-'))
  offlineWheels(t, root)
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const { received, files } = mockSource(t)
  const skill: Skill = {
    name: 'summary', summary: 'compute', markdown: 'Compute a summary.',
    runtime: { packages: ['accumulator==1'] },
  }
  delete process.env.HG_CUSTOMIZATION_ONLINE_PACKAGES
  assert.deepEqual(wheelHosts(), [])
  await assert.rejects(prepareSkillDependencies([skill], { authorize() {} }))
  assert.equal(received.length, 0)

  process.env.HG_CUSTOMIZATION_ONLINE_PACKAGES = '1'
  const locked = await prepareSkillDependencies([skill], { authorize() {} })
  assert.deepEqual(new Set(received.map(url => new URL(url).host)), new Set(wheelHosts()))
  const downloads = received.filter(url => url.endsWith('.whl'))
  assert.equal(downloads.length, new Set(downloads).size)
  assert.equal(locked[0].wheels?.source, 'pypi')
  received.length = 0
  process.env.HG_CUSTOMIZATION_DIR = join(root, 'cli')
  await assert.rejects(restoreWheels(locked, false), /--allow-package-download/)
  assert.equal(received.length, 0)

  const local = join(root, 'offline')
  mkdirSync(local)
  process.env.HG_CUSTOMIZATION_WHEELHOUSE = local
  assert.deepEqual(wheelHosts(), [])
  await assert.rejects(restoreWheels(locked, true))
  assert.equal(received.length, 0)
  for (const [name, bytes] of files) writeFileSync(join(local, name + '-1-py3-none-any.whl'), bytes)
  const localLock = await prepareSkillDependencies([skill])
  assert.equal(localLock[0].wheels?.source, 'wheelhouse')

  delete process.env.HG_CUSTOMIZATION_WHEELHOUSE
  delete process.env.HG_CUSTOMIZATION_ONLINE_PACKAGES
  process.env.HG_CUSTOMIZATION_DIR = join(root, 'clean')
  await assert.rejects(restoreWheels(localLock, true))
  assert.equal(received.length, 0)
  const restored = await restoreWheels(locked, true)
  assert.ok(received.includes('https://pypi.org/simple/accumulator/'))
  assert.deepEqual(restored[0].wheels, locked[0].wheels)
})
