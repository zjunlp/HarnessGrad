import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate'
import type { Skill } from '../contract.ts'
import { validateBundle } from '../src/bundle-files.ts'
import { componentDigest } from '../src/components.ts'
import { deliverBundle, exportSkill } from '../src/delivery.ts'
import { inspectZip, managedProject } from '../src/deploy-project.ts'
import { verifyInventory } from '../src/registry-inventory.ts'
import { importSkills } from '../src/registry-source.ts'
import { readSnapshot, runFilesSchema, snapshotFiles } from '../src/run-files.ts'
import { encodeSkillFile, skillFileBytes, skillFileInfo, skillFileView } from '../src/skill-files.ts'
import { stageComponents } from '../src/stage-components.ts'

const table = 'assets/区域 codes.bin'
const data = Buffer.from([0, 255, 7, 68, 0, 254, 255])
const template = 'templates/report.j2'
const text = '\uFEFF订单 {{order}}\r\n'
const entry = 'scripts/report.py'
const source = '#!/usr/bin/env python3\nprint("report")\n'
const doc = '---\nname: report\ndescription: Region report\n---\nRun scripts/report.py.\n'

function directory(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'skill-files-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

async function fixture(t: TestContext) {
  const zip = zipSync({
    'SKILL.md': strToU8(doc), [entry]: strToU8(source), [table]: data, [template]: strToU8(text),
    'scripts/labels.csv': Buffer.from([0xc1, 0xc2, 13, 10]),
  })
  const [item] = await importSkills({ kind: 'zip', source: Buffer.from(zip).toString('base64') }, directory(t))
  return item
}

function installed(root: string) {
  const component = join(root, '.agents/skills/report')
  assert.deepEqual(readFileSync(join(component, table)), data)
  assert.equal(readFileSync(join(component, template), 'utf8'), text)
  assert.equal(statSync(join(component, table)).mode & 0o111, 0)
  assert.equal(statSync(join(component, template)).mode & 0o111, 0)
  assert.equal(statSync(join(component, entry)).mode & 0o111, 0o100)
  return join(component, table)
}

test('raw data survives import, trial, delivery and a fresh install with original paths and modes', async t => {
  const { skill, inventory, archive } = await fixture(t)
  verifyInventory(skill, inventory, archive)
  assert.deepEqual(skill.fileEncodings, { [table]: 'base64', 'scripts/labels.csv': 'base64' })
  const info = { bytes: data.length, sha256: createHash('sha256').update(data).digest('hex'), encoding: 'base64' }
  assert.deepEqual(skillFileInfo(skill, table), info)
  const view = skillFileView(skill)
  assert.ok('binaryFiles' in view)
  assert.deepEqual(view.binaryFiles[table], info)
  assert.equal(view.files![template], text)
  assert.ok(!JSON.stringify(view).includes(data.toString('base64')))
  const changed = { ...skill, files: { ...skill.files, [table]: Buffer.from(data).reverse().toString('base64') } }
  assert.notEqual(componentDigest(changed), componentDigest(skill))
  assert.throws(() => verifyInventory(changed, inventory, archive), /不一致/)
  const stage = directory(t)
  await stageComponents(stage, [skill])
  installed(stage)
  const zip = await deliverBundle([skill], '1.2.3', t.signal, async ({ project }) => {
    installed(project)
  }, { harnessBin: '/unused' })
  const bundle = inspectZip(zip)
  const [restored] = bundle.skills
  assert.equal(componentDigest(restored), componentDigest(skill))
  assert.deepEqual(skillFileBytes(restored, 'scripts/labels.csv'), Buffer.from([0xc1, 0xc2, 13, 10]))
  const root = directory(t)
  managedProject(bundle, root, 'install')
  const path = installed(root)
  managedProject(bundle, root, 'check-installed')
  chmodSync(path, 0o500)
  assert.throws(() => managedProject(bundle, root, 'check-installed'), /额外执行权限/)
  chmodSync(path, 0o600)
  writeFileSync(path, Buffer.from(data).reverse())
  assert.throws(() => managedProject(bundle, root, 'check-installed'), /不一致/)
  assert.throws(() => managedProject(bundle, root, 'remove'))
  assert.deepEqual(readFileSync(path), Buffer.from(data).reverse())
  writeFileSync(path, data)
  managedProject(bundle, root, 'remove')
})

test('ZIP receipts bind the exact bytes, encoding and file list on install and re-import', async t => {
  const { skill } = await fixture(t)
  const zip = exportSkill(skill)
  const files = unzipSync(zip)
  const path = 'skills/report/' + table
  assert.deepEqual(Buffer.from(files[path]), data)
  const manifest = JSON.parse(strFromU8(files['manifest.json']))
  const row = manifest.components[0]
  assert.deepEqual(row.binaryFiles[table], skillFileInfo(skill, table))
  const [again] = await importSkills({ kind: 'zip', source: Buffer.from(zip).toString('base64') }, directory(t))
  assert.equal(componentDigest(again.skill), componentDigest(skill))
  assert.deepEqual(skillFileBytes(again.skill, table), data)
  files[path][1] ^= 1
  assert.throws(() => inspectZip(zipSync(files)), /摘要/)
  files[path][1] ^= 1
  for (const value of [undefined, { ...row.binaryFiles, [table]: { ...row.binaryFiles[table], bytes: 1 } }]) {
    row.binaryFiles = value
    const bad = zipSync({ ...files, 'manifest.json': strToU8(JSON.stringify(manifest)) })
    assert.throws(() => inspectZip(bad), /二进制附件/)
    await assert.rejects(importSkills({ kind: 'zip', source: Buffer.from(bad).toString('base64') }, directory(t)), /二进制附件/)
  }
})

test('attachments use the existing run file store and cannot resolve another run’s bytes', () => {
  const db = new DatabaseSync(':memory:')
  try {
    db.exec("CREATE TABLE runs(id TEXT PRIMARY KEY); INSERT INTO runs VALUES ('a'), ('b');" + runFilesSchema)
    const raw = Buffer.alloc(12000, 255)
    const skill: Skill = {
      name: 'report', summary: 'Report', markdown: doc,
      files: { [table]: raw.toString('base64') }, fileEncodings: { [table]: 'base64' },
    }
    const run = { id: 'a', skills: [skill, skill] }
    const snapshot = snapshotFiles(db, run)
    snapshot.commit()
    assert.ok(!snapshot.json.includes(raw.toString('base64')))
    assert.equal(db.prepare('SELECT * FROM run_files').all().length, 1)
    const saved = readSnapshot<typeof run>(db, 'a', snapshot.json)
    assert.deepEqual(skillFileBytes(saved.skills[1], table), raw)
    snapshotFiles(db, saved).commit()
    assert.deepEqual(readSnapshot(db, 'a', snapshot.json, 'verify'), run)
    assert.throws(() => readSnapshot(db, 'b', snapshot.json, 'verify'), /文件缺失/)
  } finally {
    db.close()
  }
})

test('the importer excludes executable data and preserves unsupported originals separately', async t => {
  const files = {
    'SKILL.md': strToU8(doc),
    'scripts/report.py': strToU8(source),
    'assets/renamed.dat': Buffer.from('7f454c460102', 'hex'),
    'lib/addon.node': Buffer.from('compiled module'),
    'assets/notes.bin': Buffer.from('\0api_key=sk-never-return-1234'),
    'assets/image.png': Buffer.from('89504e470d0a1a0a', 'hex'),
    'assets/theme.css': strToU8('body { color: navy; }'),
    'assets/demo.xyz': data,
    'assets/LICENSE': strToU8('Assets notice'),
    'scripts/vendor/COPYING': strToU8('Helper notice'),
  }
  const zip = zipSync(files)
  const [item] = await importSkills({ kind: 'zip', source: Buffer.from(zip).toString('base64') }, directory(t))
  const rows = item.inventory!.files
  for (const path of ['assets/renamed.dat', 'lib/addon.node', 'assets/notes.bin']) {
    const row = rows.find(row => row.path === path)!
    assert.ok(row.action === 'exclude' && row.reason && row.sha256 === undefined)
  }
  assert.deepEqual(item.archive, { 'assets/demo.xyz': data.toString('base64') })
  assert.deepEqual(skillFileBytes(item.skill, 'assets/image.png'), files['assets/image.png'])
  assert.equal(item.skill.files!['assets/theme.css'], 'body { color: navy; }')
  assert.equal(item.skill.files!['assets/LICENSE'], 'Assets notice')
  assert.equal(item.skill.files!['scripts/vendor/COPYING'], 'Helper notice')
  assert.doesNotMatch(JSON.stringify(item), /sk-never-return/)
})

test('untrusted metadata cannot enable programs, host settings or malformed encodings', () => {
  const skill: Skill = { name: 'report', summary: 'Report', markdown: doc }
  const content = data.toString('base64')
  for (const path of ['../assets/a.bin', 'scripts/config.bin', 'assets/driver.so', 'data/start.pth',
    'hooks/start.png', 'assets/node.node', 'scripts/sitecustomize.py', 'assets/secret.db', 'scripts/start.sh'])
    assert.throws(() => encodeSkillFile(path, data))
  for (const path of ['hooks/logo.bin', 'foo/tool.node', 'main.py', 'settings/.env', 'plugin.json', 'sitecustomize.py'])
    assert.throws(() => encodeSkillFile(table, data, path))
  for (const hex of ['7f454c46', '4d5a0000', '0061736d', 'cafebabe', '23212f62696e2f7368', '504b0304'])
    assert.throws(() => encodeSkillFile(table, Buffer.from(hex, 'hex')))
  assert.throws(() => encodeSkillFile(entry, Buffer.from(source), table))
  for (const [path, value] of [[table, content + '\n'], [table, 'AB=='], [template, content], [entry, content]])
    assert.throws(() => validateBundle([{ ...skill, files: { [path]: value }, fileEncodings: { [path]: 'base64' } }]))
  assert.throws(() => validateBundle([{ ...skill, fileEncodings: { [table]: 'base64' } }]))
  assert.throws(() => validateBundle([{ ...skill, files: { [table]: content } }]))
})
