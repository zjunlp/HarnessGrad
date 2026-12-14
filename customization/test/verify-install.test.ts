import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { verifyInstall } from '../src/verify-install.ts'

test('a cancelled check never starts Codex', async () => {
  const signal = AbortSignal.abort()
  await assert.rejects(verifyInstall({ project: '/unused', name: 'sample', signal }), { name: 'AbortError' })
  await assert.rejects(verifyInstall.verifyRemoved({ project: '/unused', name: 'sample', signal }), { name: 'AbortError' })
})

test('a fresh offline Codex must enable the exported skill at the exact path', {
  skip: !process.env.HG_CODEX_BIN && 'set HG_CODEX_BIN to the native Codex executable',
}, async t => {
  const project = await mkdtemp(join(tmpdir(), 'hg-install-'))
  t.after(() => rm(project, { recursive: true, force: true }))
  const name = 'review-example'
  const directory = join(project, '.agents', 'skills', name)
  const file = join(directory, 'SKILL.md')
  await mkdir(directory, { recursive: true })
  const markdown = `---\nname: ${name}\ndescription: Review an example.\n---\n\nReview this example.\n`
  await writeFile(file, markdown)
  const controller = new AbortController()
  const pending = verifyInstall({ project, name, signal: controller.signal })
  controller.abort()
  await assert.rejects(pending, { name: 'AbortError' })

  const check = () => verifyInstall({ project, name, signal: t.signal })
  await check()
  assert.deepEqual(await readdir(project), ['.agents'])

  await writeFile(file, markdown.replace(name, 'other-skill'))
  await assert.rejects(check(), /SKILL\.md/)
  await writeFile(file, markdown)
  await rename(directory, join(directory, '..', 'other-directory'))
  await assert.rejects(check(), /SKILL\.md/)
})

test('the selected Codex must report exactly the expected component set and version', {
  skip: !process.env.HG_CODEX_BIN && 'set HG_CODEX_BIN to the native Codex executable',
}, async t => {
  const project = await mkdtemp(join(tmpdir(), 'hg-install-'))
  t.after(() => rm(project, { recursive: true, force: true }))
  const names = ['first-skill', 'second-skill']
  const name = names[0]
  const input = { project, name, signal: t.signal, harnessBin: process.env.HG_CODEX_BIN }
  const write = async (id: string, body = 'description: Inspect this example.') => {
    const directory = join(project, '.agents', 'skills', id)
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'SKILL.md'), `---\nname: ${id}\n${body}\n---\n\nInspect this example.\n`)
  }
  await write(name)
  await assert.rejects(verifyInstall({ ...input, names }), /SKILL\.md/)
  await write(names[1])
  await verifyInstall({ ...input, names })
  await assert.rejects(verifyInstall.verifyRemoved({ ...input, names }), /卸载/)
  await assert.rejects(verifyInstall(input), /SKILL\.md/)
  await assert.rejects(verifyInstall({ ...input, names, version: 'wrong-version' }), /Codex/)
  await assert.rejects(verifyInstall({ ...input, names, harnessBin: '/missing/codex' }), /Codex/)
  await write('broken-skill', 'other: no description')
  await assert.rejects(verifyInstall({ ...input, names }), /SKILL\.md/)
  const root = join(project, '.agents/skills')
  for (const id of [...names, 'broken-skill']) await rm(join(root, id), { recursive: true })
  await writeFile(join(root, 'unlisted-helper.py'), '')
  await assert.rejects(verifyInstall.verifyRemoved({ ...input, names }), /卸载/)
  await rm(join(root, 'unlisted-helper.py'))
  await verifyInstall.verifyRemoved({ ...input, names })
})
