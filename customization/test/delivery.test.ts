import assert from 'node:assert/strict'
import { readFile, readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { strFromU8, unzipSync } from 'fflate'
import type { Skill } from '../contract.ts'
import { installations } from '../src/codex.ts'
import { deliver, deliverBundle, validateBundle } from '../src/delivery.ts'
import { verifyInstall } from '../src/verify-install.ts'

const info = {
  harnessBin: '/private/vendor/codex',
  decision: 'review',
  checked: 2,
  passed: 1,
  limitations: ['只检查了示例。'],
  checks: ['private-expected-answer'],
  output: 'private-output',
}
const origin = {
  id: 'example/inspect@1.0.0',
  version: '1.0.0',
  author: 'Example',
  license: 'MIT',
  source: 'examples/inspect',
  credentials: 'private-key',
}
function skill(name: string): Skill {
  return {
    name,
    markdown: '---\nname: "' + name + '"\ndescription: Inspect an example.\n---\n\nReview this example.\n',
    summary: 'private-summary',
  }
}
const base = skill('review')
const helpers = {
  'references/guide/示例.md': '参考数据。\n',
  'scripts/inspect.py': 'raise RuntimeError("never execute during installation")\n',
  LICENSE: 'Fixture license\n',
}
const extra = { ...skill('inspect'), files: helpers, origin, goal: 'private-goal', trial: 'private-trial' }

test('the selected bundle restores every file and publishes only portable metadata', async t => {
  let staged = ''
  const archive = await deliverBundle([base, extra], '1.2.3', t.signal, async input => {
    staged = input.project
    assert.equal(input.harnessBin, info.harnessBin)
    assert.equal(input.version, '1.2.3')
    assert.equal(input.name, base.name)
    assert.deepEqual(input.names, ['review', 'inspect'])
    assert.deepEqual(await readdir(staged), ['.agents'])
    const directory = join(staged, '.agents', 'skills')
    assert.deepEqual((await readdir(directory)).sort(), ['inspect', 'review'])
    assert.equal(await readFile(join(directory, 'review', 'SKILL.md'), 'utf8'), base.markdown)
    assert.equal(await readFile(join(directory, 'inspect', 'SKILL.md'), 'utf8'), extra.markdown)
    for (const [path, body] of Object.entries(helpers))
      assert.equal(await readFile(join(directory, 'inspect', path), 'utf8'), body)
  }, info)
  await assert.rejects(stat(staged), { code: 'ENOENT' })
  const files = unzipSync(archive)
  const manifest = JSON.parse(strFromU8(files['manifest.json']))
  assert.deepEqual(manifest, {
    harness:'codex',harnessVersion: '1.2.3',
    components: [
      { name: 'review', path: 'skills/review', files: ['SKILL.md'] },
      {
        name: 'inspect', path: 'skills/inspect', files: ['SKILL.md', ...Object.keys(helpers).sort()],
        origin: { id: origin.id, version: origin.version, author: 'Example', license: 'MIT', source: 'examples/inspect' },
      },
    ],
    decision: 'review', checked: 2, passed: 1, limitations: info.limitations,
  })
  const paths = ['README.md', 'manifest.json']
  for (const component of manifest.components) {
    for (const file of component.files) paths.push(component.path + '/' + file)
    assert.ok(strFromU8(files['README.md']).includes('.agents/skills/' + component.name + '/'))
  }
  assert.deepEqual(Object.keys(files).sort(), paths.sort())
  assert.match(strFromU8(files['README.md']), /卸载/)
  for (const content of Object.values(files)) assert.doesNotMatch(strFromU8(content), /private/)
})

test('legacy delivery retains its two-file archive and single-name probe', async t => {
  const archive = await deliver(base, 'fixture', t.signal, async ({ name, names }) => {
    assert.equal(name, 'review')
    assert.equal(names, undefined)
  })
  assert.deepEqual(Object.keys(unzipSync(archive)).sort(), ['README.md', 'skills/review/SKILL.md'])
})

test('local and credential-bearing origin references never enter a download', async t => {
  for (const source of ['/private/plugins', 'https://user:secret@example.invalid/x', 'https://example.invalid/x?token=y']) {
    const selected = { ...extra, origin: { ...origin, source } }
    await assert.rejects(deliverBundle([selected], '1.2.3', t.signal, async () => assert.fail(), info), /来源/)
  }
})

test('the selected native version discovers every component restored from the real ZIP', {
  skip: !process.env.HG_CODEX_BIN && 'set HG_CODEX_BIN to the native Codex executable',
}, async t => {
  const choices = installations()
  assert.ok(choices.length)
  const { bin, version } = choices[1] ?? choices[0]
  const archive = await deliverBundle([base, extra], version, t.signal, verifyInstall, { ...info, harnessBin: bin })
  assert.equal(JSON.parse(strFromU8(unzipSync(archive)['manifest.json'])).harnessVersion, version)
})

test('the bundle validator rejects ambiguous names, metadata and helper paths before staging', () => {
  assert.throws(() => validateBundle([]))
  assert.throws(() => validateBundle([base, base]))
  assert.throws(() => validateBundle([{ ...base, name: '../review' }]))
  assert.throws(() => validateBundle([{ ...base, name: 'different' }]))
  assert.throws(() => validateBundle([{ ...base, markdown: base.markdown.replace('description:', 'other:') }]))
  for (const path of [
    'SKILL.md', '../escape', '/references/file.md', 'references/../../escape.md',
    'references//x.md', 'references/./x.md', 'references/SKILL.md', 'references/.env.txt',
    'references/a\\b.txt', 'references/CON.txt', 'scripts/a.sh', 'scripts/.git/hook.py',
    'C:/scripts/a.py', '.codex/config.toml',
  ]) assert.throws(() => validateBundle([{ ...base, files: { [path]: 'example' } }]), /路径/, path)
  assert.throws(() => validateBundle([{ ...base, files: { 'references/a.txt': 'x\0y' } }]))
  assert.throws(() => validateBundle([{ ...base, files: { 'references/A.md': 'a', 'references/a.md': 'b' } }]))
  assert.throws(() => validateBundle([{ ...base, files: { 'scripts/a.py': 'a', 'scripts/a.py/b.py': 'b' } }]))
})

test('verification failure and cancellation discard the staging project', async t => {
  let staged = ''
  await assert.rejects(deliverBundle([base], '1.2.3', t.signal, async ({ project }) => {
    staged = project
    throw new Error('verification failed')
  }, info), /verification failed/)
  await assert.rejects(stat(staged), { code: 'ENOENT' })
  const controller = new AbortController()
  await assert.rejects(deliverBundle([base], '1.2.3', controller.signal, async ({ project }) => {
    staged = project
    controller.abort()
  }, info), { name: 'AbortError' })
  await assert.rejects(stat(staged), { code: 'ENOENT' })
})
