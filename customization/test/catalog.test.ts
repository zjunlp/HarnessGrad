import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test, type TestContext } from 'node:test'
import { catalog, readSkill, searchSkills } from '../src/catalog.ts'
import { validateBundle } from '../src/bundle-files.ts'
import { componentKinds } from '../src/component-contract.ts'
import { exportSkill } from '../src/delivery.ts'
import { importSkills } from '../src/registry-source.ts'
import { RunCatalog } from '../src/run-catalog.ts'
import { designTool } from '../src/designer.ts'
import { componentDigest, validateComponent, validateStoredDeclaration } from '../src/components.ts'

const repo = resolve(import.meta.dirname, '../..')
const water = 'harnessgrad/ocean-water-level-qc@0.1.0'
const council = 'k-dense/consciousness-council@0.1.0'

function sandbox(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'hg-catalog-'))
  const keys = ['HG_CUSTOMIZATION_CATALOG_DIR', 'HG_CUSTOMIZATION_DIR']
  for (const key of keys) {
    const original = process.env[key]
    delete process.env[key]
    t.after(() => {
      if (original === undefined) delete process.env[key]
      else process.env[key] = original
    })
  }
  process.env.HG_CUSTOMIZATION_DIR = dir
  process.env.HG_CUSTOMIZATION_CATALOG_DIR = join(repo, 'customization/examples/catalog')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('a clean service has no business examples, including direct lookup by legacy id', t => {
  sandbox(t)
  delete process.env.HG_CUSTOMIZATION_CATALOG_DIR
  assert.deepEqual(catalog(), [])
  assert.deepEqual(searchSkills(''), [])
  for (const id of [water, council]) assert.throws(() => readSkill(id), /不在可用目录/)
})

test('previously delivered example bytes and attribution survive removal from the active catalog', async t => {
  sandbox(t)
  const skill = readSkill(water)
  const origin = { ...skill.origin!, source: 'customization/catalog/' + skill.name }
  const archive = exportSkill({ ...skill, origin })
  delete process.env.HG_CUSTOMIZATION_CATALOG_DIR
  const [restored] = await importSkills({ kind: 'zip', source: Buffer.from(archive).toString('base64') }, '.')
  assert.deepEqual(restored.upstream, origin)
  assert.equal(componentDigest(restored.skill), componentDigest(skill))
  assert.deepEqual(restored.skill.files, skill.files)
  assert.deepEqual(searchSkills(''), [])
})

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
  assert.equal(searchSkills('多视角决策分析')[0].id, council)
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
    const [row] = await importSkills({ kind: 'local', source: name }, join(repo, 'customization/examples/catalog'))
    const selected = readSkill(id)
    assert.deepEqual(JSON.parse(readFileSync(join(repo, 'customization/examples/catalog', name, 'component.json'), 'utf8')), component)
    assert.equal(row.skill.kind, selected.kind)
    assert.equal(row.skill.entry, selected.entry)
    assert.deepEqual(row.skill.runtime, selected.runtime)
    assert.equal(selected.kind, component.kind)
    assert.ok(!('component' in selected.origin!))
  }
})

test('an unavailable interpreter affects only the selected component, never metadata discovery', () => {
  const def = { name: 'inspect', kind: 'tool' as const, entry: 'scripts/check.py', runtime: { python: '>=3.999' } }
  assert.doesNotThrow(() => validateStoredDeclaration(def))
  assert.throws(() => validateComponent({
    ...def, summary: 'Inspect', files: { [def.entry]: 'pass' },
    markdown: '---\nname: inspect\ndescription: Inspect\n---\nRun scripts/check.py',
  }), /3.999/)
})

test('the CSV tool counts quoted newlines and inconsistent rows without returning data', t => {
  const dir = sandbox(t)
  const path = join(dir, 'observations.csv')
  writeFileSync(path, 'id,id,,note\n1,2,3,"two\nlines"\n4,5\n')
  const script = join(repo, 'customization/examples/catalog/csv-structure/scripts/inspect.py')
  const result = execFileSync('/usr/bin/python3', ['-IBS', script, path], { encoding: 'utf8' })
  assert.deepEqual(JSON.parse(result), {
    columns: 4, blank_headers: 1, duplicate_headers: 1, records: 2, width_mismatches: 1,
  })
})

test('every example selection is self-contained with relative references, notices and version identity', t => {
  sandbox(t)
  const selected = catalog().map(entry => {
    const skill = readSkill(entry.id)
    assert.equal(skill.origin?.id, entry.id)
    assert.equal(skill.origin.version, entry.version)
    assert.equal(skill.origin.author, entry.author)
    assert.equal(skill.origin.source, 'customization/examples/catalog/' + skill.name)
    assert.match(skill.files!.LICENSE ?? skill.files!['LICENSE.md'], /MIT License[\s\S]+Copyright \(c\)/)
    assert.equal(skill.summary, entry.description)
    for (const [, path] of skill.markdown.matchAll(/\]\((references\/[^)]+)\)/g))
      assert.ok(skill.files![path]?.trim(), path)
    return skill
  })
  validateBundle(selected)
  for (const value of ['../LICENSE', 'ocean-water-level-qc', 'harnessgrad/ocean-water-level-qc@9.0.0'])
    assert.throws(() => readSkill(value), /不在可用目录/)
})

test('the reviewed water and council versions retain their complete payloads and attribution', async t => {
  sandbox(t)
  const qc = readSkill(water)
  assert.equal(componentDigest(qc), '0892de264ea4d0e04a57563025c06b9ef986adc658bef7ab0b8c4e67034600ee')
  assert.match(qc.files!.LICENSE, /Copyright \(c\) 2026 Genius_XBQ/)
  assert.ok(qc.files!['scripts/inspect_levels.py'])
  const exercise = readSkill(council)
  assert.equal(componentDigest(exercise), 'e0a4e9d3f8824e964647d5edd4384d00452c3b5519be012c9d4e0c722ef0f2b1')
  assert.equal(exercise.origin?.author, 'AHK Strategies (ashrafkahoush-ux)')
  assert.match(exercise.files!['LICENSE.md'], /Copyright \(c\) 2025 K-Dense Inc\./)
  assert.ok(exercise.files!['references/advanced-configurations.md'])
  assert.doesNotMatch(JSON.stringify(exercise), /\/home\/|\/mnt\//)
  for (const skill of [qc, exercise]) {
    const source = Buffer.from(exportSkill(skill)).toString('base64')
    const [restored] = await importSkills({ kind: 'zip', source }, '.')
    assert.equal(componentDigest(restored.skill), componentDigest(skill))
    assert.deepEqual(restored.upstream, skill.origin)
    assert.equal(restored.license, 'MIT')
  }
})

const custom = {
  id: 'sample/list-check@1.2.3', description: 'Check lists', tags: ['lists'],
  author: 'Sample Team', files: ['references/schema.md'],
}

test('inspection pins all files and attribution before selection, derivation and resume', async t => {
  const root = sandbox(t)
  process.env.HG_CUSTOMIZATION_CATALOG_DIR = root
  const dir = join(root, 'list-check')
  mkdirSync(join(dir, 'references'), { recursive: true })
  const index = join(root, 'index.json')
  const file = join(dir, 'references/schema.md')
  writeFileSync(index, JSON.stringify([custom]))
  writeFileSync(join(dir, 'SKILL.md'), '---\nname: list-check\ndescription: Check lists\n---\nUse the schema.')
  writeFileSync(join(dir, 'LICENSE'), readFileSync(join(repo, 'LICENSE')))
  writeFileSync(file, 'Approved.')
  const saved = new Map<string, ReturnType<typeof readSkill>>()
  const open = () => new RunCatalog(catalog(), 'project', 'pi', {
    get: (id) => saved.get(id),
    save: (skill) => saved.set(skill.origin!.id, skill),
  })
  const runCatalog = open()
  runCatalog.read(custom.id).files!['references/schema.md'] = 'Changed by caller.'
  assert.equal(runCatalog.read(custom.id).files!['references/schema.md'], 'Approved.')
  writeFileSync(file, 'Changed under the same version.')
  const writer = designTool({
    runCatalog, previous: [], examples: [],
    model: { model: 'offline', apiKey: 'fixture-key', baseUrl: 'https://example.invalid' },
  })
  const reason = 'Use a schema.'
  await assert.rejects(writer.parse({ reason, catalogIds: [custom.id] }), /版本或来源/)
  const copy = { name: 'local-check', body: reason, description: reason, summary: reason, deriveFrom: custom.id }
  await assert.rejects(writer.parse({ reason, author: [copy] }), /版本或来源/)
  assert.throws(() => open().read(custom.id), /版本或来源/)
  writeFileSync(file, 'Approved.')
  assert.equal(open().read(custom.id).files!['references/schema.md'], 'Approved.')
  writeFileSync(index, JSON.stringify([{ ...custom, author: 'Another author' }]))
  assert.throws(() => open().read(custom.id), /版本或来源/)
  assert.equal(saved.get(custom.id)?.origin?.author, custom.author)
})

test('custom indexes replace the default without loading bodies during discovery', t => {
  const root = sandbox(t)
  process.env.HG_CUSTOMIZATION_CATALOG_DIR = root
  writeFileSync(join(root, 'index.json'), JSON.stringify([{ ...custom, private: 'host-only' }]))
  assert.deepEqual(catalog().map(e => e.id), [custom.id])
  assert.ok(!JSON.stringify(catalog()).includes('host-only'))
  assert.throws(() => readSkill(water), /不在可用目录/)
  assert.throws(() => readSkill(council), /不在可用目录/)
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
  writeFileSync(join(root, 'index.json'), JSON.stringify([{ ...custom, licenseFile: 'LICENSE.md' }]))
  assert.throws(() => readSkill(custom.id), /无法加载目录技能/)
  symlinkSync(join(dir, 'LICENSE'), join(dir, 'LICENSE.md'))
  assert.throws(() => readSkill(custom.id), /无法加载目录技能/)
  rmSync(join(dir, 'LICENSE.md'))
  writeFileSync(join(dir, 'LICENSE.md'), skill.files!.LICENSE)
  assert.deepEqual(readSkill(custom.id).files, {
    'references/schema.md': 'Check each label.',
    'LICENSE.md': skill.files!.LICENSE,
  })
  writeFileSync(reference, new Uint8Array([0xff]))
  assert.throws(() => readSkill(custom.id), /无法加载目录技能/)
  rmSync(reference)
  symlinkSync(join(root, 'index.json'), reference)
  assert.throws(() => readSkill(custom.id), /无法加载目录技能/)
})

test('custom catalogs cannot redirect lookups, inject code or alias another package name', t => {
  const root = sandbox(t)
  process.env.HG_CUSTOMIZATION_CATALOG_DIR = root
  for (const bad of [
    [{ ...custom, id: '../private@1.0.0' }],
    [{ ...custom, files: ['references/../../LICENSE.md'] }],
    [{ ...custom, files: ['scripts/unreviewed.py'] }],
    [{ ...custom, files: ['.env'] }],
    [{ ...custom, licenseFile: '../LICENSE' }],
    [{ ...custom, licenseFile: 'SKILL.md' }],
    [custom, { ...custom, id: 'other/list-check@1.2.3' }],
  ]) {
    writeFileSync(join(root, 'index.json'), JSON.stringify(bad))
    assert.throws(catalog, /index.json/)
  }
})
