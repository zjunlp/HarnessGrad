import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { formats, initializeStore } from '../src/store-schema.ts'

test('initialize empty databases once, reject wrong formats and roll back failed creation', t => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec("ATTACH ':memory:' AS shared")
  assert.throws(() => initializeStore(db, 'runs', 'CREATE TABLE data(id INTEGER); INSERT INTO missing VALUES(1)'))
  assert.equal(db.prepare('PRAGMA user_version').get()!.user_version, 0)
  const create = () => initializeStore(db, 'runs', 'CREATE TABLE data(id INTEGER)')
  create()
  db.exec('INSERT INTO data VALUES(123)')
  create()
  initializeStore(db, 'shared', 'CREATE TABLE shared.data(id INTEGER)')
  assert.throws(() => initializeStore(db, 'knowledge', ''), /版本/)
  assert.equal(db.prepare('SELECT id FROM data').get()!.id, 123)
  assert.equal(db.prepare('PRAGMA user_version').get()!.user_version, formats.runs)
  assert.equal(db.prepare('PRAGMA shared.user_version').get()!.user_version, formats.shared)
})

test('opening a database with an incompatible format reports both versions without changing the file', t => {
  const dir = mkdtempSync(join(tmpdir(), 'format-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'runs.sqlite')
  const version = formats.runs + 1
  const db = new DatabaseSync(path)
  db.exec(`CREATE TABLE data(id INTEGER); INSERT INTO data VALUES(123); PRAGMA user_version=${version}`)
  db.close()
  const before = readFileSync(path)
  const reopened = new DatabaseSync(path)
  try {
    assert.throws(() => initializeStore(reopened, 'runs', 'CREATE TABLE runs(id TEXT)'), (error: Error) =>
      error.message.includes('运行记录') && error.message.includes(String(version)) && error.message.includes(String(formats.runs)))
  } finally {
    reopened.close()
  }
  assert.deepEqual(readFileSync(path), before)
})
