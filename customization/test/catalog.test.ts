import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test, type TestContext } from 'node:test'
import { catalog, readSkill, searchSkills } from '../src/catalog.ts'
import { validateBundle } from '../src/bundle-files.ts'
import { componentKinds } from '../src/component-contract.ts'
import { importSkills } from '../src/registry-source.ts'
import { validateComponent, validateDeclaration } from '../src/components.ts'

const repo = resolve(import.meta.dirname, '../..')
const water = 'harnessgrad/ocean-water-level-qc@0.1.0'

function sandbox(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'hg-catalog-'))
  const keys = ['HG_PREVIEW_CATALOG_DIR', 'HG_PLUGIN_LIBRARY']
  for (const key of keys) {
    const original = process.env[key]
    delete process.env[key]
    t.after(() => {
      if (original === undefined) delete process.env[key]
      else process.env[key] = original
    })
  }
  process.env.HG_PLUGIN_LIBRARY = join(dir, 'empty-library')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('the index carries only public metadata and searches Chinese requests and English tags', t => {
  sandbox(t)
  const entries = catalog()
  assert.deepEqual(searchSkills('  '), entries)
  assert.deepEqual(searchSkills('unrelated-topic'), [])
  assert.equal(searchSkills('请为热线工单做批量分流')[0].name, 'ordered-routing')
  assert.equal(searchSkills('JSON 字段抽取')[0].name, 'record-extraction')
  assert.equal(searchSkills('水位监测 CSV 质控')[0].id, water)
  assert.equal(searchSkills('buoy RMSE')[0].name, 'ocean-series-comparison')
  assert.equal(searchSkills(water)[0].id, water)
  for (const row of entries) {
    assert.equal(row.license, 'MIT')
    assert.ok(!('files' in row || 'markdown' in row))
    assert.ok(!JSON.stringify(row).includes(repo))
  }
})

test('catalog selections and direct imports from the same source agree on type and entry', async t => {
  sandbox(t)
  const entries = catalog()
  assert.deepEqual(new Set(entries.map(row => row.component?.kind ?? 'skill')), new Set(componentKinds))
  assert.equal(searchSkills('时区偏移')[0].name, 'time-offset-guide')
  for (const { name, component, id } of entries) {
    if (!component) continue
    const [row] = await importSkills({ kind: 'local', source: name }, join(repo, 'customization/catalog'))
    const selected = readSkill(id)
    assert.deepEqual(JSON.parse(readFileSync(join(repo, 'customization/catalog', name, 'component.json'), 'utf8')), component)
    assert.equal(row.skill.kind, selected.kind)
    assert.equal(row.skill.entry, selected.entry)
    assert.deepEqual(row.skill.runtime, selected.runtime)
    assert.equal(selected.kind, component.kind)
    assert.ok(!('component' in selected.origin!))
  }
})

test('an unavailable interpreter affects only the selected component, never metadata discovery', () => {
  const def = { name: 'inspect', kind: 'tool' as const, entry: 'scripts/check.py', runtime: { python: '>=3.999' } }
  assert.doesNotThrow(() => validateDeclaration(def))
  assert.throws(() => validateComponent({
    ...def, summary: 'Inspect', files: { [def.entry]: 'pass' },
    markdown: '---\nname: inspect\ndescription: Inspect\n---\nRun scripts/check.py',
  }), /3.999/)
})

test('the CSV tool counts quoted newlines and inconsistent rows without returning data', t => {
  const dir = sandbox(t)
  const path = join(dir, 'observations.csv')
  writeFileSync(path, 'id,id,,note\n1,2,3,"two\nlines"\n4,5\n')
  const script = join(repo, 'customization/catalog/csv-structure/scripts/inspect.py')
  const result = execFileSync('/usr/bin/python3', ['-IBS', script, path], { encoding: 'utf8' })
  assert.deepEqual(JSON.parse(result), {
    columns: 4, blank_headers: 1, duplicate_headers: 1, records: 2, width_mismatches: 1,
  })
})

test('every bundled selection is self-contained with relative references, notices and version identity', t => {
  sandbox(t)
  const selected = catalog().map(entry => {
    const skill = readSkill(entry.id)
    assert.equal(skill.origin?.id, entry.id)
    assert.equal(skill.origin.version, entry.version)
    assert.equal(skill.origin.author, entry.author)
    assert.match(skill.files!.LICENSE, /MIT License[\s\S]+Copyright \(c\) 2026 Genius_XBQ/)
    assert.equal(skill.summary, entry.description)
    for (const [, path] of skill.markdown.matchAll(/\]\((references\/[^)]+)\)/g))
      assert.ok(skill.files![path]?.trim(), path)
    return skill
  })
  validateBundle(selected)
  const source = join(repo, 'harnessgrad/plugins/sources/ocean-water-level-qc')
  const qc = readSkill(water)
  assert.equal(qc.markdown, readFileSync(join(source, 'SKILL.md'), 'utf8'))
  for (const file of ['scripts/inspect_levels.py', 'LICENSE'])
    assert.equal(qc.files![file], readFileSync(join(source, file), 'utf8'))
  for (const value of ['../LICENSE', 'ocean-water-level-qc', 'harnessgrad/ocean-water-level-qc@9.0.0'])
    assert.throws(() => readSkill(value), /不在可用目录/)
})

test('an installed water package cannot replace the reviewed helper or request a network dependency', t => {
  const root = sandbox(t)
  const version = join(root, 'harnessgrad/ocean-water-level-qc/0.1.0')
  mkdirSync(version, { recursive: true })
  symlinkSync(root, process.env.HG_PLUGIN_LIBRARY!)
  const license = '82ae945b07c46324863ffea0c5b269d2cebf724bbb3377e2b2786219430bd02d'
  mkdirSync(join(root, '.licenses'))
  copyFileSync(join(repo, 'LICENSE'), join(root, '.licenses', license))
  writeFileSync(join(version, 'package.zip'), 'replacement payload')
  for (const network of [false, true]) {
    writeFileSync(join(version, 'metadata.json'), JSON.stringify({
      ref: water, schema: 2, network, external_knowledge: false, licenses: { LICENSE: license },
      sha256: 'ca8cff080261ae7822e90d9a77a1ebe3b3c92488b85f01eb523e7dfd9a0fe3e5',
    }))
    assert.throws(() => readSkill(water), /无法加载目录技能/)
  }
  assert.ok(readSkill('harnessgrad/ordered-routing@1.0.0').markdown)
})

const custom = {
  id: 'sample/list-check@1.2.3', description: 'Check lists', tags: ['lists'],
  author: 'Sample Team', files: ['references/schema.md'],
}

test('custom indexes replace the default without loading bodies during discovery', t => {
  const root = sandbox(t)
  process.env.HG_PREVIEW_CATALOG_DIR = root
  writeFileSync(join(root, 'index.json'), JSON.stringify([{ ...custom, private: 'host-only' }]))
  assert.deepEqual(catalog().map(e => e.id), [custom.id])
  assert.ok(!JSON.stringify(catalog()).includes('host-only'))
  assert.throws(() => readSkill(water), /不在可用目录/)
  assert.throws(() => readSkill(custom.id), /无法加载目录技能/)
  const dir = join(root, 'list-check')
  mkdirSync(join(dir, 'references'), { recursive: true })
  writeFileSync(join(dir, 'SKILL.md'), '---\nname: list-check\ndescription: Check lists\n---\n\nUse the schema.\n')
  const reference = join(dir, 'references/schema.md')
  writeFileSync(reference, 'Check each label.')
  writeFileSync(join(dir, 'LICENSE'), 'MIT License\nCopyright (c) 2026 Sample Team')
  assert.throws(() => readSkill(custom.id), /无法加载目录技能/)
  writeFileSync(join(dir, 'LICENSE'), readFileSync(join(repo, 'LICENSE'), 'utf8').replace('Genius_XBQ', 'Sample Team'))
  const skill = readSkill(custom.id)
  assert.equal(skill.files!['references/schema.md'], 'Check each label.')
  assert.ok(!JSON.stringify(skill).includes(root))
  writeFileSync(reference, new Uint8Array([0xff]))
  assert.throws(() => readSkill(custom.id), /无法加载目录技能/)
  rmSync(reference)
  symlinkSync(join(root, 'index.json'), reference)
  assert.throws(() => readSkill(custom.id), /无法加载目录技能/)
})

test('custom catalogs cannot redirect lookups, inject code or alias another package name', t => {
  const root = sandbox(t)
  process.env.HG_PREVIEW_CATALOG_DIR = root
  for (const bad of [
    [{ ...custom, id: '../private@1.0.0' }],
    [{ ...custom, files: ['references/../../LICENSE.md'] }],
    [{ ...custom, files: ['scripts/unreviewed.py'] }],
    [{ ...custom, files: ['.env'] }],
    [custom, { ...custom, id: 'other/list-check@1.2.3' }],
  ]) {
    writeFileSync(join(root, 'index.json'), JSON.stringify(bad))
    assert.throws(catalog, /index.json/)
  }
})
