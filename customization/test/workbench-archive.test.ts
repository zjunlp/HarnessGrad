import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { unzipSync } from 'fflate'
import { turnZip } from '../src/workbench-archive.ts'
import { fileVersions } from '../src/workbench-versions.ts'

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'hg-archive-'))
  const before = join(root, 'before'), after = join(root, 'after')
  for (const dir of [before, after]) mkdirSync(dir, { mode: 0o700 })
  const db = new DatabaseSync(':memory:')
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true }) })
  db.exec('CREATE TABLE turns(id TEXT PRIMARY KEY, state TEXT)')
  const versions = fileVersions(db, 'original-key')
  const save = (id: string) => versions.complete(id, before, after, t.signal, () => {
    db.prepare("INSERT INTO turns VALUES(?, 'completed')").run(id)
  })
  return { db, before, after, versions, save }
}

test('one archive includes changed versions across pages, preserving empty files, binary and nested names', async t => {
  const { before, after, versions, save } = fixture(t)
  for (const dir of [before, after]) writeFileSync(join(dir, 'input'), 'original')
  writeFileSync(join(before, 'removed'), 'old')
  writeFileSync(join(before, 'edited'), 'old')
  writeFileSync(join(after, 'edited'), 'new')
  const bytes = Buffer.alloc(210_000, 255)
  for (const folder of ['A', 'B']) {
    mkdirSync(join(after, folder))
    writeFileSync(join(after, folder, '报告 1.bin'), bytes)
  }
  for (let i = 0; i < 51; ++i) writeFileSync(join(after, 'empty-' + i), '')
  await save('turn')
  assert.equal(versions.list('turn', 0).more, true)
  const download = async () => {
    const zip = await versions.changes('turn', t.signal)
    try {
      const data = Buffer.concat([...zip.chunks()])
      assert.equal(data.length, zip.size)
      return data
    } finally { zip.close() }
  }
  const first = await download()
  rmSync(after, { recursive: true })
  assert.deepEqual(await download(), first)
  const files = unzipSync(first)
  assert.equal(Object.keys(files).length, 54)
  assert.equal(files.input, undefined)
  assert.equal(files.removed, undefined)
  assert.equal(Buffer.from(files.edited).toString(), 'new')
  for (const folder of ['A', 'B']) assert.deepEqual(Buffer.from(files[folder + '/报告 1.bin']), bytes)
  for (let i = 0; i < 51; ++i) assert.equal(files['empty-' + i].length, 0)
})

test('preflight checks the entire published turn and releases the transaction on any failure', async t => {
  const { db, before, after, versions, save } = fixture(t)
  writeFileSync(join(before, 'unchanged'), 'input')
  writeFileSync(join(after, 'unchanged'), 'input')
  writeFileSync(join(after, 'a'), 'ok')
  writeFileSync(join(after, 'z'), 'rotated-test-key')
  await save('turn')
  const reject = async (v = versions) => {
    await assert.rejects(v.changes('turn', t.signal), { statusCode: 404 })
    assert.equal(db.isTransaction, false)
  }
  const aborted = new AbortController()
  const pending = versions.changes('turn', aborted.signal)
  aborted.abort()
  await assert.rejects(pending, { name: 'AbortError' })
  assert.equal(db.isTransaction, false)
  await reject(fileVersions(db, 'rotated-test-key'))
  db.exec("UPDATE turns SET state='interrupted'")
  await reject()
  db.exec("UPDATE turns SET state='completed'; UPDATE file_events SET kind='replace'")
  await reject()
  db.exec("UPDATE file_events SET kind='turn'; UPDATE file_versions SET path='../z' WHERE path='z'")
  await reject()
  db.exec("UPDATE file_versions SET path='z' WHERE path='../z'; UPDATE file_chunks SET part=2 WHERE length(data)=16")
  await reject()
  db.exec('UPDATE file_chunks SET part=0, data=zeroblob(length(data)) WHERE part=2')
  await reject()
  db.exec("DELETE FROM file_versions WHERE path='z'")
  await reject()
  const remaining = await versions.download('turn', 'a', 'after', t.signal)
  try { assert.equal(Buffer.concat([...remaining.chunks()]).toString(), 'ok') } finally { remaining.close() }
})

test('a selection binds each changed path to the same turn and version, independently of page and input order', async t => {
  const { db, before, after, versions, save } = fixture(t)
  for (const root of [before, after]) writeFileSync(join(root, 'order.txt'), 'unchanged')
  writeFileSync(join(before, 'deleted'), 'removed')
  for (const name of ['A', 'Z']) {
    mkdirSync(join(after, name))
    writeFileSync(join(after, name, '交班 表.csv'), 'same contents')
  }
  for (let i = 0; i < 51; ++i) writeFileSync(join(after, 'draft-' + i), 'log')
  await save('first')
  await save('second')
  const items = [...versions.list('first', 0).files, ...versions.list('first', 1).files]
  const a = items.find(file => file.path === 'A/交班 表.csv')!.choice!
  const z = items.find(file => file.path === 'Z/交班 表.csv')!.choice!
  assert.notEqual(a, z)
  for (const path of ['order.txt', 'deleted']) assert.equal(items.find(file => file.path === path)!.choice, undefined)
  assert.ok(versions.list(undefined, 0).files.every(file => !file.choice))
  for (const bad of [[], [a, a], [a, 'Z/交班 表.csv'], [null], z])
    assert.throws(() => versions.selection('first', bad), { statusCode: 400 })
  assert.throws(() => versions.selection('first', [a, 'f'.repeat(64)]), { statusCode: 404 })
  assert.throws(() => versions.selection('second', [a]), { statusCode: 404 })
  assert.throws(() => fileVersions(db, 'other').selection('first', [a]), { statusCode: 404 })
  const selected = versions.selection('first', [z, a])
  const zip = await versions.changes('first', t.signal, selected.choices)
  try {
    const files = unzipSync(Buffer.concat([...zip.chunks()]))
    assert.deepEqual(Object.keys(files), ['A/交班 表.csv', 'Z/交班 表.csv'])
  } finally { zip.close() }
  db.exec("UPDATE file_versions SET path='Z/new' WHERE event='first' AND path='Z/交班 表.csv'")
  await assert.rejects(versions.changes('first', t.signal, selected.choices), { statusCode: 404 })
  await assert.rejects(versions.changes('second', t.signal, selected.choices), { statusCode: 404 })
  await assert.rejects(versions.changes('first', t.signal, new Set()), { statusCode: 404 })
  assert.equal(db.isTransaction, false)
})

test('one valid file remains selectable when another copy conflicts or has been corrupted', async t => {
  const { db, after, versions, save } = fixture(t)
  writeFileSync(join(after, 'Final'), 'new')
  writeFileSync(join(after, 'final'), 'other')
  await save('turn')
  const [first, second] = versions.list('turn', 0).files.map(file => file.choice!)
  await assert.rejects(versions.changes('turn', t.signal), { statusCode: 409 })
  db.exec("UPDATE file_chunks SET data=zeroblob(length(data)) WHERE length(data)=5")
  const both = versions.selection('turn', [first, second])
  await assert.rejects(versions.changes('turn', t.signal, both.choices), { statusCode: 404 })
  const only = versions.selection('turn', [first])
  const zip = await versions.changes('turn', t.signal, only.choices)
  try {
    const files = unzipSync(Buffer.concat([...zip.chunks()]))
    assert.deepEqual(Object.keys(files), ['Final'])
    assert.equal(Buffer.from(files.Final).toString(), 'new')
  } finally { zip.close() }
})

test('nonportable paths or ZIP32 overflow refuse the batch without renaming or dropping entries', () => {
  const file = (path: string, size = 0) => ({ path, size, chunks: () => [] })
  for (const name of ['/abs', '../bad', 'a/../escape', '.hidden', 'sub/AGENTS.md', 'C:/evil', 'x:y',
    'a\\b', 'a//b', 'LPT1.txt', 'dir./file', 'dir/Ａ：bad', 'x\0y', 'a/\u202eb'])
    assert.throws(() => turnZip().add(file(name)), { statusCode: 409 })
  for (const [a, b] of [['Task', 'task'], ['Ä', 'A\u0308'], ['A', 'a/file'], ['a/file', 'A'], ['same', 'same']]) {
    const zip = turnZip()
    zip.add(file(a))
    assert.throws(() => zip.add(file(b)), { statusCode: 409 })
  }
  assert.throws(() => turnZip().add(file('oversized', 0xffffffff)), { statusCode: 413 })
})
