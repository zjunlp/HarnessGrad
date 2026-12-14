import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { migrate } from '../src/migrations.ts'

test('upgrade only unapplied SQL steps, preserve rows, and keep the attached project version independent', (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec(
    "CREATE TABLE records (id TEXT); INSERT INTO records VALUES('first'); ATTACH DATABASE ':memory:' AS shared",
  )
  const steps = [
    'CREATE TABLE IF NOT EXISTS records(id TEXT)',
    'ALTER TABLE records ADD COLUMN active INTEGER DEFAULT 1',
  ]
  migrate(db, steps)
  migrate(db, steps)
  migrate(db, ['CREATE TABLE shared.records (id INTEGER)'], 'shared')
  assert.equal(db.prepare("SELECT active FROM records WHERE id='first'").get()!.active, 1)
  assert.equal(db.prepare('PRAGMA main.user_version').get()!.user_version, 2)
  assert.equal(db.prepare('PRAGMA shared.user_version').get()!.user_version, 1)
  assert.throws(() => migrate(db, [steps[0]]), /版本/)
  assert.equal(db.isTransaction, false)
})

test('a failed migration rolls back its own DDL and version', (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  migrate(db, ['CREATE TABLE a (id TEXT)'])
  assert.throws(() => migrate(db, ['', 'CREATE TABLE b(id TEXT)', 'INSERT INTO missing VALUES(1)']))
  assert.equal(db.prepare('PRAGMA user_version').get()!.user_version, 1)
  assert.ok(!db.prepare("SELECT name FROM sqlite_schema WHERE name='b'").get())
})
