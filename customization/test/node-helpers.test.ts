import assert from 'node:assert/strict'
import { test } from 'node:test'
import { strToU8, zipSync } from 'fflate'
import { validateComponents } from '../src/components.ts'
import { dependencyStatus } from '../src/dependency-check.ts'
import { designTool } from '../src/designer.ts'
import { authorComponent } from '../src/designer-components.ts'
import { checkScripts } from '../src/designer-scripts.ts'
import { exportSkill } from '../src/delivery.ts'
import { importSkills } from '../src/registry-source.ts'

const markdown = '---\nname: report\ndescription: Report\n---\nRun node scripts/sum.mjs.\n'
async function load(files: Record<string, string>, body = markdown) {
  const entries = Object.entries({ 'SKILL.md': body, ...files })
  const source = Buffer.from(zipSync(Object.fromEntries(entries.map(([k, v]) => [k, strToU8(v)])))).toString('base64')
  const [item] = await importSkills({ kind: 'zip', source }, '')
  return item.skill
}

test('Node helpers compile without evaluation and keep their literal imports through delivery and derivation', async () => {
  const files = {
    'scripts/sum.mjs': "import { readFileSync } from 'node:fs'\nimport sum from '../lib/sum.cjs'\nthrow Error()",
    'lib/sum.cjs': "const p = require('path')\nmodule.exports = require('../src/calc.cjs')",
    'src/calc.cjs': 'module.exports = x => x+1',
    'helpers/data.mjs': "export { basename } from 'node:path'",
  }
  const skill = await load(files)
  assert.deepEqual(skill.files, files)
  assert.deepEqual(skill.dependencies?.commands, ['node'])
  assert.equal(dependencyStatus(skill).status, 'ready')
  await checkScripts([skill])
  validateComponents([skill])
  const [restored] = await importSkills({ kind: 'zip', source: '' }, '', exportSkill(skill))
  assert.deepEqual(restored.skill.files, files)
  const origin = { id: 'team/report@1.0.0', source: 'fixture', version: '1.0.0' }
  const source = { ...skill, origin }
  const edited = authorComponent(
    { name: 'derived', summary: 'Copy', deriveFrom: origin.id, files: { 'scripts/new.py': 'pass' } },
    new Map(), () => source,
  )
  assert.deepEqual(edited.files, { ...files, 'scripts/new.py': 'pass' })
  const instructions = authorComponent(
    { name: 'manual', summary: 'Use documentation only', deriveFrom: origin.id,
      body: 'Use the documented formula.', remove: Object.keys(files) }, new Map(), () => source,
  )
  assert.deepEqual(instructions.dependencies?.commands ?? [], [])
  assert.throws(() => validateComponents([{ ...skill, kind: 'instruction' }]), /只读组件/)
  assert.throws(() => validateComponents([{ ...skill, kind: 'tool', entry: 'scripts/sum.mjs' }]), /Python/)
})

test('the candidate writer can relocate Node helpers and rechecks the complete module graph after edits', async () => {
  const source = await load({
    'scripts/sum.mjs': "import sum from '../lib/sum.cjs'\nconsole.log(sum(2))",
    'lib/sum.cjs': 'module.exports = x => x + 1',
  })
  const writer = designTool({ previous: [source], catalog: [], examples: [],
    model: { model: 'fixture', baseUrl: 'http://localhost', apiKey: 'test-fixture' } })
  const publish = (replacement: string) => writer.parse({
    reason: 'Select a local helper.',
    author: [{
      name: source.name, summary: 'Relocate the implementation.',
      changes: [{ path: 'scripts/sum.mjs', before: '../lib/sum.cjs', after: replacement }],
      files: { 'helpers/sum.cjs': 'module.exports = x => x + 2' },
      remove: ['lib/sum.cjs'],
    }],
  })
  const [revised] = (await publish('../helpers/sum.cjs')).skills
  assert.deepEqual(revised.dependencies?.commands, ['node'])
  assert.match(revised.files!['scripts/sum.mjs'], /helpers/)
  assert.equal(revised.files!['lib/sum.cjs'], undefined)
  await assert.rejects(publish('../helpers/missing.cjs'), /Node.js/)
  await assert.rejects(publish('external-npm-module'), /Node.js/)
  assert.ok(source.files!['lib/sum.cjs'])
})

test('Node imports and optional calls do not imply required network access', async () => {
  const skill = await load({ 'scripts/sum.mjs': "import 'node:https'\nexport const update = url => fetch(url)" })
  assert.equal(skill.dependencies?.network, false)
  await checkScripts([skill])
  validateComponents([skill])
})

test('external, missing, computed and invalid modules never qualify for automatic use', async () => {
  for (const [path, code] of [
    ['scripts/sum.mjs', "import 'third-party'"],
    ['scripts/sum.mjs', "export * from '../lib/missing.mjs'"],
    ['scripts/sum.mjs', "import '/other.mjs'"],
    ['scripts/sum.mjs', 'await import(name)'],
    ['scripts/sum.mjs', "import { createRequire } from 'node:module'"],
    ['scripts/sum.mjs', 'const = bad'],
    ['scripts/sum.cjs', "require('module-name')"],
    ['scripts/sum.cjs', "require('./nested/' + name)"],
    ['scripts/sum.cjs', "const load = require; load('dynamic')"],
    ['scripts/sum.cjs', 'require('],
  ]) {
    const skill = await load({ [path]: code })
    assert.notEqual(dependencyStatus(skill).status, 'ready', code)
    const untrusted = { ...skill, dependencies: undefined }
    await assert.rejects(checkScripts([untrusted]), /Node.js/)
    assert.throws(() => validateComponents([untrusted]), /Node.js/)
  }
  const clean = { 'scripts/sum.mjs': 'console.log(42)' }
  const manifest = await load({ ...clean, 'lib/package.json': '{"scripts":{"install":"private-command"}}' })
  assert.deepEqual(manifest.files, clean)
  assert.notEqual(dependencyStatus(manifest).status, 'ready')
  assert.equal(dependencyStatus(await load(clean, markdown + 'Never run npm install.')).status, 'ready')
  const unsafe = await load({ ...clean, 'lib/extra.cjs': 'const api_key = "sk-never-share-12345"' })
  assert.doesNotMatch(JSON.stringify(unsafe), /never-share/)
  assert.notEqual(dependencyStatus(unsafe).status, 'ready')
})

test('cached module checks never survive a changed import or removed dependency', async () => {
  const skill = await load({
    'scripts/sum.mjs': "import '../lib/data.mjs'",
    'lib/data.mjs': 'export const value = 1',
    'lib/helper.test.mjs': "import 'test-only'",
  })
  assert.equal(skill.files!['lib/helper.test.mjs'], undefined)
  await checkScripts([skill])
  delete skill.files!['lib/data.mjs']
  await assert.rejects(checkScripts([skill]), /Node.js/)
  skill.files!['scripts/sum.mjs'] = 'export const value = 2'
  await checkScripts([skill])
  skill.files!['scripts/sum.mjs'] = 'await import(process.argv[1])'
  await assert.rejects(checkScripts([skill]), /Node.js/)
})
