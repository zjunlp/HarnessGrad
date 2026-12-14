import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { piInstallation } from '../src/pi-runtime.ts'
import { verifyPiInstall } from '../src/pi-verify.ts'

test('Pi removal checks respect cancellation and require the original manifest', async t => {
  const input = { project: '/unused', name: 'alpha', signal: t.signal }
  const reason = new Error('stop')
  await assert.rejects(
    verifyPiInstall.verifyRemoved({ ...input, signal: AbortSignal.abort(reason) }),
    error => error === reason,
  )
  for (const names of [[], ['other'], ['alpha', 'alpha']])
    await assert.rejects(verifyPiInstall.verifyRemoved({ ...input, names }), /清单/)
})

test('a fresh Pi must discover no Skills after removal, including unlisted project Skills', {
  skip: !process.env.HG_CONSOLE_HARNESS_INSTALL_ROOT && 'Set HG_CONSOLE_HARNESS_INSTALL_ROOT to the base-harnesses store',
}, async t => {
  const project = await mkdtemp(join(tmpdir(), 'hg-pi-remove-'))
  t.after(() => rm(project, { recursive: true, force: true }))
  const root = join(project, '.agents', 'skills')
  const { version, bin } = piInstallation()
  const names = ['alpha', 'beta']
  const input = { project, name: names[0], names, version, harnessBin: bin, signal: t.signal }
  async function install(name: string) {
    const dir = join(root, name)
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: Review a sample.\n---\n\nReview it.\n`)
  }

  for (const name of names) await install(name)
  await verifyPiInstall(input)
  await rm(join(root, 'alpha'), { recursive: true })
  await assert.rejects(verifyPiInstall.verifyRemoved(input), /卸载/)
  await rm(join(root, 'beta'), { recursive: true })
  await verifyPiInstall.verifyRemoved(input)
  assert.deepEqual(await readdir(root), [])
  await assert.rejects(verifyPiInstall.verifyRemoved({ ...input, version: 'not-installed' }), /未安装/)
  await assert.rejects(verifyPiInstall.verifyRemoved({ ...input, harnessBin: '/bin/sh' }), /未安装/)

  await install('unexpected')
  await assert.rejects(verifyPiInstall.verifyRemoved(input), /卸载/)
  await rm(join(root, 'unexpected'), { recursive: true })
  await writeFile(join(root, 'leftover.txt'), 'unregistered helper')
  await assert.rejects(verifyPiInstall.verifyRemoved(input), /卸载/)
})
