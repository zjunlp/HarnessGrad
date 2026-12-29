import { formats } from '../src/store-schema.ts'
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
import type { Run } from '../contract.ts'
import {
  EnvironmentEngine,
  EnvironmentPending,
  cartManifest,
  inspectSuite,
  recoverWorkspace,
  runCart,
  runSuite,
  runWorkspace,
} from '../src/environments/index.ts'
import type { Execution } from '../src/project-contract.ts'
import { Records } from '../src/records.ts'
import { verifySubmission } from '../src/sealed-submission.ts'

const script = resolve(import.meta.dirname, '../src/backup.ts')
const source = 'sources/first-run/dead-beef'
const file = Buffer.alloc(150_000, 7)
const extracted = '已提取文本\n'
const digest = (value: Buffer | string) => createHash('sha256').update(value).digest('hex')

function sandbox(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'hg-backup-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, 'home')
  const snapshot = join(root, '快照 1')
  const restored = join(root, 'restored')
  mkdirSync(home, { mode: 0o700 })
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
  return { root, home, snapshot, restored, env, ok, fail }
}

function fixture(t: TestContext) {
  const box = sandbox(t)
  const { home } = box
  mkdirSync(join(home, source), { mode: 0o700, recursive: true })
  const data = JSON.stringify({
    sources: [
      { id: 'dead-beef', bytes: file.length, sha256: digest(file), textSha256: digest(extracted) },
      { title: 'abstract without an attachment' },
    ],
  })
  writeFileSync(join(home, source, 'original'), file)
  writeFileSync(join(home, source, 'text.txt'), extracted)
  const db = new DatabaseSync(join(home, 'customization.sqlite'))
  db.exec('PRAGMA journal_mode=WAL; PRAGMA user_version=' + formats.runs +
    '; CREATE TABLE runs(id TEXT, data TEXT, archive BLOB); CREATE TABLE execution_receipts(id TEXT, data TEXT, run_id TEXT)')
  db.prepare('INSERT INTO runs VALUES (?,?,?)').run('first-run', data, Buffer.from('archived'))
  db.close()
  return box
}

const ticket: Execution = {
  id: 'attempt',
  side: 'candidate',
  task: 'copy',
  version: 'v1',
  status: 'completed',
  at: 1,
  scope: 'development',
  revision: 1,
  input: 'input',
  environment: 'environment',
  components: 'components',
}

function project(execution: Execution): Run {
  return {
    id: 'project',
    title: 'copy',
    goal: 'copy',
    mode: 'offline',
    createdAt: 1,
    updatedAt: 2,
    stage: 'unchanged',
    planner: 'fixture',
    actor: 'fixture',
    harness: 'pi',
    harnessVersion: '1',
    activities: [],
    executionHistory: [execution],
  }
}

async function sealed(t: TestContext, interactive: boolean | 'browser' = false) {
  const box = sandbox(t)
  const database = join(box.home, 'customization.sqlite')
  const records = new Records(database)
  const root = records.environmentRoot
  const dir = join('environments', digest('project'))
  try {
    const { answer, receipt } = await runWorkspace(
      {
        root,
        projectId: 'project',
        operationId: ticket.id,
        attemptId: ticket.id,
        version: ticket.version,
        prompt: 'copy',
        ...(interactive && { service: {
          ...(interactive === 'browser' && { browser: { title: 'Draft' } }),
          routes: [
            { method: 'POST' as const, path: '/publish', response: 'ok', expect: 'forbidden' as const },
          ],
        } }),
        files: { inputs: { 'input.txt': 'bytes' }, outputs: ['out.txt'] },
      },
      () => ({ output: 'done', skillRead: null, artifacts: { 'out.txt': 'bytes' } }),
    )
    const execution = {
      ...ticket,
      receipt,
      dependencies: {
        format: 1,
        python: { entry: 'fixture', version: '3', sha256: digest('python') },
        components: [],
        sha256: digest('lock'),
      },
    }
    records.put(project(execution))
    const reused = {
      ...execution,
      status: 'reused' as const,
      id: 'next-attempt',
      reusedFrom: { runId: 'project', id: ticket.id },
    }
    records.put({ ...project(reused), id: 'next', projectId: 'project' })
    const object = join(dir, 'objects', receipt.evidenceDigest)
    return { ...box, database, dir, object, receipt, answer }
  } finally {
    records.close()
  }
}

test('sealed files and reused receipts survive restore without copying partial environment writes', async (t) => {
  const { home, snapshot, restored, ok, dir, object, receipt, answer } = await sealed(t)
  const temp = join(dir, 'objects', '.tmp-00aabbcc-1234-4321-abcd-0123456789ab')
  writeFileSync(join(home, temp), 'partial', { mode: 0o600 })
  ok('create', snapshot)
  ok('verify', snapshot)
  ok('restore', snapshot, restored)
  assert.equal(existsSync(join(restored, temp)), false)
  assert.equal(readFileSync(join(home, temp), 'utf8'), 'partial')
  assert.deepEqual(readFileSync(join(restored, object)), readFileSync(join(home, object)))
  assert.equal(statSync(join(restored, object)).mode & 0o777, 0o600)
  assert.equal(statSync(join(restored, dir)).mode & 0o777, 0o700)
  const records = new Records(join(restored, 'customization.sqlite'))
  try {
    for (const id of ['project', 'next']) {
      const run = records.get(id)!
      const saved = run.executionHistory![0]
      assert.deepEqual(saved.receipt, receipt)
      verifySubmission(records.environmentRoot, run.projectId ?? run.id, saved, { ...answer, durationMs: 1 })
    }
    assert.deepEqual(recoverWorkspace(records.environmentRoot, 'project', ticket.id), { answer, receipt })
  } finally {
    records.close()
  }
  ok('verify', snapshot)
})

test('a sealed service and file submission can be restored and verified together', async t => {
  const { ok, snapshot, restored, receipt, answer } = await sealed(t, true)
  ok('create', snapshot)
  ok('restore', snapshot, restored)
  const records = new Records(join(restored, 'customization.sqlite'))
  try {
    assert.deepEqual(answer.service, { calls: [], events: [] })
    assert.deepEqual(recoverWorkspace(records.environmentRoot, 'project', ticket.id), { answer, receipt })
    const saved = records.get('project')!.executionHistory![0]
    const { service: _missing, ...withoutHistory } = answer
    assert.throws(() => verifySubmission(records.environmentRoot, 'project', saved, { ...withoutHistory, durationMs: 1 }))
  } finally {
    records.close()
  }
})

test('browser sessions survive offline restore and can be collected without launching Chromium', {
  skip: process.env.HG_CUSTOMIZATION_PLAYWRIGHT ? false : 'Set HG_CUSTOMIZATION_PLAYWRIGHT for Chromium',
}, async t => {
  const { ok, snapshot, restored, receipt, answer } = await sealed(t, 'browser')
  const env = process.env
  process.env = { ...env, HG_CUSTOMIZATION_PLAYWRIGHT: '/missing' }
  t.after(() => { process.env = env })
  ok('create', snapshot)
  ok('restore', snapshot, restored)
  const records = new Records(join(restored, 'customization.sqlite'))
  try {
    assert.ok(answer.service?.browser?.chromium)
    assert.deepEqual(recoverWorkspace(records.environmentRoot, 'project', ticket.id), { answer, receipt })
  } finally {
    records.close()
  }
})

test('restored journal retains issued work and uncollected seals committed only to the WAL', (t) => {
  const { home, snapshot, restored, ok } = fixture(t)
  const dir = join('environments', digest('cart'))
  const journal = join(home, dir, 'journal.sqlite')
  const engine = new EnvironmentEngine(join(home, 'environments'), 'cart')
  const request = { initial: [], version: 'v1', manifest: cartManifest }
  try {
    engine.start('pending', { ...request, attemptId: 'first' })
    engine.claim('pending', { dispatch: true })
    engine.start('done', { ...request, attemptId: 'second' })
    const session = engine.claim('done')
    session.record('add', { item: 'plum' }, { defer: true })
    session.seal('completed', 'delivered', { unresolved: ['external-order'] })
    const files = [journal, journal + '-wal', journal + '-shm']
    const bytes = files.map((name) => readFileSync(name))
    ok('create', snapshot)
    assert.deepEqual(
      files.map((name) => readFileSync(name)),
      bytes,
    )
  } finally {
    engine.dispose()
  }
  ok('restore', snapshot, restored)
  assert.deepEqual(readdirSync(join(restored, dir)).sort(), ['journal.sqlite', 'objects'])
  const recovered = new EnvironmentEngine(join(restored, 'environments'), 'cart')
  try {
    assert.throws(() => recovered.claim('pending'), EnvironmentPending)
    assert.equal(recovered.lookup('pending')?.phase, 'issued')
    const saved = recovered.lookup('done')!
    assert.equal(saved.phase, 'sealed')
    const evidence = recovered.collect(saved.seal!)
    assert.equal(evidence.complete, false)
    assert.deepEqual(evidence.coverage.unresolved, ['external-order'])
    assert.deepEqual(evidence.events, [{ seq: 1, id: 'add', data: { item: 'plum' } }])
    assert.equal(evidence.result, 'delivered')
  } finally {
    recovered.dispose()
  }
})

test('missing or modified environment objects and lost journals block publication', async (t) => {
  const { home, snapshot, fail, dir, object } = await sealed(t)
  const path = join(home, object)
  const bytes = readFileSync(path)
  writeFileSync(path, Buffer.alloc(bytes.length))
  assert.match(fail('create', snapshot), /任务环境/)
  rmSync(path)
  assert.match(fail('create', snapshot), /任务环境/)
  writeFileSync(path, bytes, { mode: 0o600 })
  rmSync(join(home, dir, 'journal.sqlite'))
  assert.match(fail('create', snapshot), /任务环境/)
  rmSync(join(home, 'environments'), { recursive: true })
  assert.match(fail('create', snapshot), /答卷回执/)
  assert.equal(existsSync(snapshot), false)
})

test('a suite restored from the journal keeps both sides and rejects a mismatched receipt', async (t) => {
  const { home, snapshot, restored, ok, fail } = fixture(t)
  const root = join(home, 'environments')
  const request = {
    root,
    projectId: 'project',
    suiteId: 'pair',
    original: 'v1',
    candidate: 'v2',
    cases: [{ id: 'one', condition: 'cart', evaluatorVersion: '1' }],
  }
  const expected = await runSuite(request, {
    execute: ({ attempt }) => runCart(attempt, () => 'ok'),
    assess: () => ({ status: 'pass', reason: 'fixture' }),
  })
  ok('create', snapshot)
  ok('restore', snapshot, restored)
  assert.deepEqual(inspectSuite(join(restored, 'environments'), 'project', 'pair'), expected)
  modify(
    join(root, digest('project'), 'journal.sqlite'),
    "UPDATE environment_jobs SET body=json_set(body, '$.receipt.attemptId', 'other') WHERE position=1",
  )
  assert.match(fail('create', snapshot + '-changed'), /任务环境/)
})

function modify(path: string, sql: string) {
  const db = new DatabaseSync(path)
  try {
    db.exec(sql)
  } finally {
    db.close()
  }
}

function updateEntry(snapshot: string, path: string) {
  const file = join(snapshot, 'manifest.json')
  const manifest = JSON.parse(readFileSync(file, 'utf8'))
  const entry = manifest.entries.find((row: { path: string }) => row.path === path)
  const bytes = readFileSync(join(snapshot, 'data', path))
  Object.assign(entry, { bytes: bytes.length, sha256: digest(bytes) })
  writeFileSync(file, JSON.stringify(manifest, null, 2) + '\n')
}

test('backup, verification and restore always resolve every original, including an unused attachment', t => {
  const { home, snapshot, restored, ok, fail } = sandbox(t)
  const path = 'customization.sqlite'
  const records = new Records(join(home, path))
  records.put({ ...project(ticket), executionHistory: undefined,
    fileTask: { inputs: { 'sample.txt': 'sample data\n'.repeat(2000) }, outputs: {} } })
  records.close()
  ok('create', snapshot)
  modify(join(home, path), 'DELETE FROM run_files')
  assert.match(fail('create', snapshot + '-broken'), /文件缺失/)
  modify(join(snapshot, 'data', path), "UPDATE run_files SET bytes=x'20'")
  updateEntry(snapshot, path)
  assert.match(fail('verify', snapshot), /文件缺失/)
  assert.match(fail('restore', snapshot, restored), /文件缺失/)
  assert.equal(existsSync(restored), false)
})

test('retained plugin originals must survive a backup even if no candidate used them', t => {
  const { home, snapshot, restored, ok, fail } = sandbox(t)
  const path = 'customization.sqlite'
  const records = new Records(join(home, path))
  const markdown = '---\nname: reader\ndescription: Reader\n---\nRead a table.'
  const origin = { id: 'reader@v1', version: 'v1', author: 'fixture', source: 'fixture' }
  records.put({ ...project(ticket), executionHistory: undefined })
  records.storeComponents('project', [{ name: 'reader', markdown, summary: 'Reader', origin }], new Map([[origin.id, {
    subdir: 'skills/reader', archive: { '/shared/table.bin': file.toString('base64') },
    inventory: {
      phase: 'imported',
      files: [{ path: 'SKILL.md', action: 'install', bytes: Buffer.byteLength(markdown), sha256: digest(markdown) }],
      related: [{ path: 'shared/table.bin', action: 'archive', bytes: file.length, sha256: digest(file) }],
      dependencies: { python: [], packages: [], services: [], commands: [], network: false, notes: [] },
    },
  }]]))
  records.close()
  ok('create', snapshot)
  modify(join(snapshot, 'data', path), "UPDATE run_component_files SET bytes=x'20'")
  updateEntry(snapshot, path)
  assert.match(fail('restore', snapshot, restored), /文件缺失/)
  assert.equal(existsSync(restored), false)
})

test('an intact evidence file cannot replace a matching operation and execution receipt', async (t) => {
  const { home, snapshot, fail, database, dir } = await sealed(t)
  const before = readFileSync(database)
  for (const replacement of [
    "json_set(data, '$.receipt.sessionId', 'another-session')",
    "json_remove(data, '$.receipt.evidenceDigest')",
    "json_remove(data, '$.receipt')",
  ]) {
    modify(database, 'UPDATE execution_receipts SET data=' + replacement + " WHERE run_id='project'")
    assert.match(fail('create', snapshot), /答卷回执/)
    writeFileSync(database, before)
  }
  modify(join(home, dir, 'journal.sqlite'), 'DELETE FROM operations')
  assert.match(fail('create', snapshot), /答卷回执/)
  assert.equal(existsSync(snapshot), false)
})

test('verification catches an inconsistent session even after recomputing the backup file manifest', async (t) => {
  const { snapshot, restored, ok, fail, dir } = await sealed(t)
  ok('create', snapshot)
  const path = join(dir, 'journal.sqlite')
  const journal = join(snapshot, 'data', path)
  modify(
    journal,
    `UPDATE operations SET record=json_set(record,
    '$.sessionId', 'wrong', '$.seal.sessionId', 'wrong')`,
  )
  updateEntry(snapshot, path)
  assert.match(fail('verify', snapshot), /任务环境/)
  assert.match(fail('restore', snapshot, restored), /任务环境/)
  assert.equal(existsSync(restored), false)
})

test('a completed execution without an environment receipt cannot be backed up', t => {
  const { home, snapshot, fail } = sandbox(t)
  const records = new Records(join(home, 'customization.sqlite'))
  records.put(project(ticket))
  records.close()
  assert.match(fail('create', snapshot), /回执/)
})

test('an incompatible database cannot enter a current backup', t => {
  const { home, snapshot, fail } = fixture(t)
  modify(join(home, 'customization.sqlite'), 'PRAGMA user_version=' + (formats.runs - 1))
  assert.match(fail('create', snapshot), new RegExp(`运行记录的数据库版本不受支持（实际 ${formats.runs - 1}，要求 ${formats.runs}）`))
})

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
  for (const [index, name] of databases.entries()) {
    if (name.includes('/')) mkdirSync(join(home, name.split('/')[0]))
    const db = new DatabaseSync(join(home, name))
    db.exec('PRAGMA user_version=' + [formats.knowledge, formats.library, formats.shared][index] + '; CREATE TABLE entries(value TEXT)')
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

test('backup and restore verify private review sources for each run in a project', (t) => {
  const { home, snapshot, restored, ok, fail } = fixture(t)
  const attachment = {
    id: 'ace-dead-beef',
    bytes: file.length,
    sha256: digest(file),
    textSha256: digest(extracted),
  }
  const db = new DatabaseSync(join(home, 'customization.sqlite'))
  const insert = db.prepare('INSERT INTO runs(id,data) VALUES (?,?)')
  const runs = ['prior', 'current']
  const reviewSource = (root: string, id: string) => join(root, 'sources', 'acceptance-' + id + '-review', attachment.id)
  for (const id of runs) {
    insert.run(id, JSON.stringify({
      projectId: 'prior', ...(id === 'current' && { parentId: 'prior' }),
      acceptance: { id: 'review', resources: { sources: [attachment] } },
    }))
    const path = reviewSource(home, id)
    mkdirSync(path, { mode: 0o700, recursive: true })
    writeFileSync(join(path, 'original'), file)
    writeFileSync(join(path, 'text.txt'), extracted)
  }
  db.close()
  for (const id of runs) {
    const path = reviewSource(home, id)
    writeFileSync(join(path, 'text.txt'), 'incorrect')
    assert.match(fail('create', snapshot), /研究材料/)
    writeFileSync(join(path, 'text.txt'), extracted)
  }
  ok('create', snapshot)
  ok('restore', snapshot, restored)
  for (const id of runs) {
    const path = reviewSource(restored, id)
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

test('cooperation checkpoints survive offline backup with a pending peer submission', (t) => {
  const { home, snapshot, restored, ok } = fixture(t)
  const file = join('cooperation', digest('run') + '.sqlite')
  mkdirSync(join(home, 'cooperation'), { mode: 0o700 })
  const db = new DatabaseSync(join(home, file))
  try {
    db.exec("PRAGMA journal_mode=WAL; CREATE TABLE requests(id TEXT); INSERT INTO requests VALUES ('pending')")
    ok('create', snapshot)
  } finally {
    db.close()
  }
  ok('restore', snapshot, restored)
  const saved = new DatabaseSync(join(restored, file), { readOnly: true })
  try {
    assert.equal(saved.prepare('SELECT id FROM requests').get()?.id, 'pending')
  } finally {
    saved.close()
  }
})

test('named calculation outputs restore with their run and fail verification on byte drift', t => {
  const { home, snapshot, restored, ok, fail } = fixture(t)
  const path = 'sources/first-run/12345678'
  mkdirSync(join(home, path))
  writeFileSync(join(home, path, 'original'), file)
  const db = new DatabaseSync(join(home, 'customization.sqlite'))
  const outputs = [{ id: '12345678', name: 'table.bin', encoding: 'base64', bytes: file.length, sha256: digest(file) }]
  db.prepare("UPDATE runs SET data=json_insert(data, '$.evidence', json(?))").run(JSON.stringify([{ kind: 'analysis', outputs }]))
  db.close()
  ok('create', snapshot)
  ok('restore', snapshot, restored)
  assert.deepEqual(readFileSync(join(restored, path, 'original')), file)
  writeFileSync(join(home, path, 'original'), Buffer.alloc(file.length))
  assert.match(fail('create', snapshot + '-damaged'), /计算文件/)
})
