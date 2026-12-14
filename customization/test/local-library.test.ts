import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test, type TestContext } from 'node:test'
import { strToU8, zipSync } from 'fflate'
import { catalog, localCatalog, readSkill, searchSkills } from '../src/catalog.ts'

const id = 'sample/brief@1.0.0'
const notice = readFileSync(resolve(import.meta.dirname, '../../LICENSE'), 'utf8').replace('Genius_XBQ', 'Team')
const markdown = '---\nname: brief\ndescription: Prepare a brief.\nlicense: MIT\n---\n\nRead references/notes.md.\n'
const sha = (data: string) => createHash('sha256').update(data).digest('hex')

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'hg-local-catalog-'))
  const original = process.env
  const approval = join(dir, 'approved.json')
  process.env = { ...original, HG_PLUGIN_LIBRARY: join(dir, 'library'), HG_PREVIEW_LOCAL_CATALOG: approval }
  delete process.env.HG_PREVIEW_CATALOG_DIR
  t.after(() => {
    process.env = original
    rmSync(dir, { recursive: true, force: true })
  })
  const version = join(dir, 'library/sample/brief/1.0.0')
  const shared = join(dir, 'library/.licenses')
  mkdirSync(version, { recursive: true })
  mkdirSync(shared)
  const archive = join(version, 'package.zip')
  const metadata = join(version, 'metadata.json')
  function publish(body = markdown, extra: Record<string, string> = {}, license = notice) {
    const files: Record<string, string> = { 'SKILL.md': body, 'references/notes.md': 'Use supplied facts.', ...extra }
    const payload = Object.fromEntries(Object.entries(files).map(([name, value]) => [name, strToU8(value)]))
    writeFileSync(archive, zipSync(payload, { level: 0 }))
    files['LICENSE.md'] = license
    writeFileSync(join(shared, sha(license)), license)
    const hashes = Object.fromEntries(Object.keys(files).sort().map(key => [key, [sha(files[key]), false]]))
    const digest = sha(JSON.stringify({ external_knowledge: false, files: hashes, network: false }))
    writeFileSync(approval, JSON.stringify([{
      id, author: 'Team', description: '写简报', tags: ['brief', '简报'], sha256: digest,
    }]))
    const receipt = {
      schema: 2, ref: id, sha256: digest, external_knowledge: false, network: false,
      licenses: { 'LICENSE.md': sha(license) },
      components: [{ kind: 'skill', format: 'agent-skills', name: 'brief', path: '.' }],
      source: { path: '/private/checkout' },
    }
    writeFileSync(metadata, JSON.stringify(receipt))
    writeFileSync(join(version, 'presentation.json'), JSON.stringify({ description: 'unreviewed text' }))
    return receipt
  }
  const receipt = publish()
  return { approval, archive, metadata, receipt, publish, shared }
}

test('discovery uses approved metadata and selection restores the local skill and its attribution', t => {
  const { approval } = fixture(t)
  assert.equal(catalog().some(item => item.id === id), false)
  assert.deepEqual(searchSkills(''), [...catalog(), ...localCatalog()])
  assert.equal(searchSkills('整理成简报')[0].id, id)
  const skill = readSkill(id)
  assert.equal(skill.markdown, markdown)
  assert.equal(skill.summary, '写简报')
  assert.equal(skill.origin?.author, 'Team')
  assert.deepEqual(skill.files, { 'references/notes.md': 'Use supplied facts.', 'LICENSE.md': notice })
  assert.doesNotMatch(JSON.stringify([localCatalog(), skill]), /private|unreviewed/)
  writeFileSync(approval, '[]')
  assert.deepEqual(localCatalog(), [])
  assert.throws(() => readSkill(id), /不在可用目录/)
})

test('unapproved versions, remote dependencies, extra components and unknown licenses cannot be selected', t => {
  const { receipt, metadata } = fixture(t)
  for (const change of [
    { ref: 'sample/brief@1.0.1' }, { sha256: '0'.repeat(64) }, { network: true }, { external_knowledge: true },
    { licenses: {} }, { licenses: { LICENSE: '../../outside' } },
    { components: [...receipt.components, { kind: 'hook' }] },
  ]) {
    writeFileSync(metadata, JSON.stringify({ ...receipt, ...change }))
    assert.deepEqual(localCatalog(), [])
    assert.throws(() => readSkill(id), /不在可用目录/)
  }
})

test('listing does not open archives, while selection verifies every byte against the reviewed receipt', t => {
  const { archive, shared, publish } = fixture(t)
  writeFileSync(archive, 'not a ZIP')
  assert.equal(localCatalog().length, 1)
  assert.throws(() => readSkill(id), /审核记录/)
  writeFileSync(archive, zipSync({
    'SKILL.md': strToU8(markdown),
    'references/notes.md': strToU8('substitution'),
  }, { level: 0 }))
  assert.throws(() => readSkill(id), /审核记录/)
  publish()
  writeFileSync(join(shared, sha(notice)), notice + '\n')
  assert.throws(() => readSkill(id), /审核记录/)
  publish()
  rmSync(archive)
  symlinkSync(join(shared, sha(notice)), archive)
  assert.throws(() => readSkill(id), /审核记录/)
})

test('even a matching receipt cannot enable code, incompatible terms or unsafe paths', t => {
  const { publish } = fixture(t)
  for (const path of ['scripts/routine.py', 'references/tool.py', 'references/../../hidden.md', '.env']) {
    publish(markdown, { [path]: 'unused' })
    assert.throws(() => readSkill(id), /审核记录/)
  }
  for (const header of ['license: CC BY-NC-SA 4.0', 'hooks: {}', 'allowed-tools: Bash']) {
    publish(markdown.replace('license: MIT', header))
    assert.throws(() => readSkill(id), /审核记录/)
  }
  publish(markdown, {}, 'No rights granted.')
  assert.throws(() => readSkill(id), /审核记录/)
})
