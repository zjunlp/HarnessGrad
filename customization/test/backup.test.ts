import assert from 'node:assert/strict'
import { execFile, execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { promisify } from 'node:util'

const script = resolve(import.meta.dirname, '../src/backup.ts')
const source = 'sources/first-run/dead-beef'
const file = Buffer.alloc(150_000, 7)
const extracted = '已提取文本\n'
const digest = (value: Buffer | string) => createHash('sha256').update(value).digest('hex')

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'hg-backup-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, 'home')
  const snapshot = join(root, '快照 1')
  const restored = join(root, 'restored')
  mkdirSync(join(home, source), { mode: 0o700, recursive: true })
  chmodSync(home, 0o700)
  const env = { HG_CUSTOMIZATION_DIR: home, HG_CUSTOMIZATION_API_KEY: 'excluded-secret', HOME: root }
  const run = (...args: string[]) => spawnSync(process.execPath, [script, ...args], { env, encoding: 'utf8' })
  const ok = (...args: string[]) => {
    const result = run(...args)
    assert.equal(result.status, 0, result.stderr)
    assert.doesNotMatch(result.stdout, /excluded-secret/)
  }
  const fail = (...args: string[]) => {
    const result = run(...args)
    assert.equal(result.status, 1, result.stderr)
    assert.doesNotMatch(result.stderr, /excluded-secret/)
    assert.deepEqual(
      readdirSync(root).filter((x) => x.startsWith('.hg-backup-')),
      [],
    )
    return result.stderr
  }
  const data = JSON.stringify({
    sources: [
      { id: 'dead-beef', bytes: file.length, sha256: digest(file), textSha256: digest(extracted) },
      { title: 'abstract without an attachment' },
    ],
  })
  writeFileSync(join(home, source, 'original'), file)
  writeFileSync(join(home, source, 'text.txt'), extracted)
  const db = new DatabaseSync(join(home, 'customization.sqlite'))
  db.exec('PRAGMA journal_mode=WAL; CREATE TABLE runs(id TEXT, data TEXT, archive BLOB)')
  db.prepare('INSERT INTO runs VALUES (?,?,?)').run('first-run', data, Buffer.from('archived'))
  db.close()
  return { root, home, snapshot, restored, env, ok, fail }
}

test('backups verify raw-only downloads without requiring or inventing a text projection', (t) => {
  const { home, snapshot, restored, ok, fail } = fixture(t)
  const dir = 'sources/first-run/aabbccdd'
  mkdirSync(join(home, dir))
  writeFileSync(join(home, dir, 'original'), file)
  const db = new DatabaseSync(join(home, 'customization.sqlite'))
  const raw = { id: 'aabbccdd', bytes: file.length, sha256: digest(file), extraction: 'unsupported' }
  db.prepare("UPDATE runs SET data=json_insert(data, '$.sources[#]', json(?))").run(JSON.stringify(raw))
  db.close()
  ok('create', snapshot)
  ok('restore', snapshot, restored)
  assert.deepEqual(readFileSync(join(restored, dir, 'original')), file)
  assert.equal(existsSync(join(restored, dir, 'text.txt')), false)
  writeFileSync(join(home, dir, 'original'), Buffer.alloc(file.length))
  fail('create', snapshot + '-changed')
})

test('private snapshot restores records, research, knowledge and both libraries without host configuration', (t) => {
  const { home, snapshot, restored, ok } = fixture(t)
  const databases = ['knowledge.sqlite', 'library/library.sqlite', 'project-library/library.sqlite']
  for (const name of databases) {
    if (name.includes('/')) mkdirSync(join(home, name.split('/')[0]))
    const db = new DatabaseSync(join(home, name))
    db.exec('CREATE TABLE entries(value TEXT)')
    db.prepare('INSERT INTO entries VALUES (?)').run(name)
    db.close()
  }
  for (const name of ['service.json', 'service.json.interrupted', '.env', 'credentials.json'])
    writeFileSync(join(home, name), 'excluded-secret')
  for (const name of ['console', 'runs', 'imports']) {
    mkdirSync(join(home, name))
    writeFileSync(join(home, name, 'key.txt'), 'excluded-secret')
  }
  ok('create', snapshot)
  ok('verify', snapshot)
  ok('restore', snapshot, restored)
  assert.deepEqual(readdirSync(restored).sort(), [
    'customization.sqlite',
    'knowledge.sqlite',
    'library',
    'project-library',
    'sources',
  ])
  assert.deepEqual(readdirSync(snapshot).sort(), ['data', 'manifest.json'])
  assert.doesNotMatch(
    readFileSync(join(snapshot, 'manifest.json'), 'utf8'),
    /excluded-secret|service\.json|credentials/,
  )
  for (const dir of [snapshot, restored]) {
    for (const name of ['', ...readdirSync(dir, { recursive: true, encoding: 'utf8' })]) {
      const path = join(dir, name)
      const stat = statSync(path)
      assert.equal(stat.mode & 0o077, 0)
      if (stat.isFile()) assert.equal(readFileSync(path).includes('excluded-secret'), false)
    }
  }
  assert.deepEqual(readFileSync(join(restored, source, 'original')), file)
  assert.equal(readFileSync(join(restored, source, 'text.txt'), 'utf8'), extracted)
  assert.equal(statSync(join(restored, source, 'original')).mode & 0o777, 0o400)
  for (const name of databases) {
    const db = new DatabaseSync(join(restored, name))
    assert.equal(db.prepare('SELECT value FROM entries').get()?.value, name)
    db.close()
  }
  const db = new DatabaseSync(join(restored, 'customization.sqlite'))
  const result = db.prepare('SELECT archive FROM runs').get()
  assert.equal(Buffer.from(result!.archive as Uint8Array).toString(), 'archived')
  db.close()
  ok('verify', snapshot)
})

test('private research in active and historical acceptance workspaces is verified on backup and restore', (t) => {
  const { home, snapshot, restored, ok, fail } = fixture(t)
  const attachment = {
    id: 'ace-dead-beef',
    bytes: file.length,
    sha256: digest(file),
    textSha256: digest(extracted),
  }
  const space = (id: string) => ({ id, resources: { sources: [attachment] } })
  const db = new DatabaseSync(join(home, 'customization.sqlite'))
  db.prepare('INSERT INTO runs(id,data) VALUES (?,?)').run(
    'audit',
    JSON.stringify({
      acceptance: space('current'),
      rounds: [{ acceptance: space('prior') }, {}],
    }),
  )
  db.close()
  for (const id of ['current', 'prior']) {
    const path = join(home, 'sources', 'acceptance-audit-' + id, attachment.id)
    mkdirSync(path, { mode: 0o700, recursive: true })
    writeFileSync(join(path, 'original'), file)
    writeFileSync(join(path, 'text.txt'), extracted)
  }
  for (const id of ['current', 'prior']) {
    const path = join(home, 'sources', 'acceptance-audit-' + id, attachment.id)
    writeFileSync(join(path, 'text.txt'), 'incorrect')
    assert.match(fail('create', snapshot), /研究材料/)
    writeFileSync(join(path, 'text.txt'), extracted)
  }
  ok('create', snapshot)
  ok('restore', snapshot, restored)
  for (const id of ['current', 'prior']) {
    const path = join(restored, 'sources', 'acceptance-audit-' + id, attachment.id)
    assert.deepEqual(readFileSync(join(path, 'original')), file)
    assert.equal(readFileSync(join(path, 'text.txt'), 'utf8'), extracted)
  }
})

test('the same Linux abstract lock as main blocks overlapping access', async (t) => {
  const { home, snapshot, ok, fail } = fixture(t)
  const { dev, ino } = statSync(home, { bigint: true })
  const lock = createServer()
  lock.listen('\0hg-customization-' + dev + '-' + ino)
  await once(lock, 'listening')
  try {
    assert.match(fail('create', snapshot), /停止服务/)
    assert.equal(existsSync(snapshot), false)
  } finally {
    lock.close()
  }
  ok('create', snapshot)
})

test('committed WAL rows survive an interrupted service without rewriting the input', (t) => {
  const { home, snapshot, restored, ok } = fixture(t)
  const file = join(home, 'customization.sqlite')
  // Keep a synthetic crash image, with all recent commits still in the WAL.
  const writer = new DatabaseSync(file)
  writer.exec('PRAGMA wal_autocheckpoint=0')
  writer.prepare('INSERT INTO runs(id,data) VALUES (?,?)').run('saved', '{}')
  const before = [file, file + '-wal', file + '-shm'].map((path) => [path, readFileSync(path)] as const)
  writer.close()
  for (const [path, bytes] of before) writeFileSync(path, bytes)
  ok('create', snapshot)
  ok('restore', snapshot, restored)
  for (const [path, bytes] of before) assert.deepEqual(readFileSync(path), bytes)
  assert.equal(existsSync(join(restored, 'customization.sqlite-wal')), false)
  const db = new DatabaseSync(join(restored, 'customization.sqlite'))
  assert.equal(db.prepare('SELECT count(*) AS n FROM runs').get()?.n, 2)
  db.close()
})

test('invalid databases, missing research and corrupted copies are never published', (t) => {
  const { home, snapshot, restored, ok, fail } = fixture(t)
  const text = join(home, source, 'text.txt')
  writeFileSync(text, 'changed')
  assert.match(fail('create', snapshot), /研究材料/)
  rmSync(text)
  assert.match(fail('create', snapshot), /研究材料/)
  writeFileSync(text, extracted)
  writeFileSync(join(home, 'knowledge.sqlite'), 'corrupt')
  assert.match(fail('create', snapshot), /SQLite/)
  rmSync(join(home, 'knowledge.sqlite'))
  ok('create', snapshot)
  const original = join(snapshot, 'data', source, 'original')
  chmodSync(original, 0o600)
  writeFileSync(original, Buffer.alloc(file.length))
  assert.match(fail('verify', snapshot), /清单/)
  assert.match(fail('restore', snapshot, restored), /清单/)
  assert.equal(existsSync(restored), false)
  writeFileSync(original, file)
  writeFileSync(join(snapshot, 'manifest.json'), '{"entries":[{"path":"../forged"}]}')
  fail('restore', snapshot, restored)
  assert.equal(existsSync(restored), false)
})

test('links, special files, recursive paths and existing targets are rejected', (t) => {
  const { home, root, snapshot, restored, ok, fail } = fixture(t)
  assert.match(fail('create', join(home, 'copy')), /源目录/)
  const link = join(root, 'link')
  symlinkSync(home, link)
  fail('create', join(link, 'copy'))
  fail('create', link)
  const text = join(home, source, 'text.txt')
  rmSync(text)
  const other = join(root, 'outside')
  writeFileSync(other, extracted)
  for (const create of [
    () => symlinkSync(other, text),
    () => linkSync(other, text),
    () => execFileSync('/usr/bin/mkfifo', [text]),
  ]) {
    create()
    assert.match(fail('create', snapshot), /链接/)
    rmSync(text)
  }
  chmodSync(home, 0o755)
  assert.match(fail('create', snapshot), /0700/)
  chmodSync(home, 0o700)
  copyFileSync(other, text)
  ok('create', snapshot)
  fail('create', snapshot)
  fail('restore', snapshot, join(snapshot, 'new-home'))
  mkdirSync(restored)
  fail('restore', snapshot, restored)
  assert.deepEqual(readdirSync(restored), [])
  rmSync(restored, { recursive: true })
  symlinkSync(home, restored)
  fail('restore', snapshot, restored)
  rmSync(restored)
  const damaged = join(snapshot, 'data', source, 'text.txt')
  rmSync(damaged)
  symlinkSync(other, damaged)
  fail('verify', snapshot)
  fail('restore', snapshot, restored)
  assert.equal(existsSync(restored), false)
  assert.equal(readFileSync(other, 'utf8'), extracted)
})

test('concurrent restores cannot merge into or overwrite an existing directory', async (t) => {
  const { root, snapshot, restored, env, ok } = fixture(t)
  ok('create', snapshot)
  const results = await Promise.allSettled(
    [1, 2].map(() => promisify(execFile)(process.execPath, [script, 'restore', snapshot, restored], { env })),
  )
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1)
  assert.equal(results.filter((r) => r.status === 'rejected').length, 1)
  assert.deepEqual(
    readdirSync(root).filter((x) => x.startsWith('.hg-backup-')),
    [],
  )
  assert.deepEqual(readFileSync(join(restored, source, 'original')), file)
  ok('verify', snapshot)
})
