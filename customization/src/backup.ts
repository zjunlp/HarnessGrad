import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createServer } from 'node:net'
import { constants as system } from 'node:os'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import type { Source } from '../contract.ts'
import { acceptanceSourceDirectory } from './acceptance-resources-contract.ts'
import { CliError, home, privateDirectory } from './cli-client.ts'
import type {
  EvidenceManifest,
  Manifest,
  OperationStatus,
  SealReceipt,
  SessionRef,
} from './environments/protocol.ts'
import { sha256 } from './environments/store.ts'
import type { Execution } from './project-contract.ts'
import { lockAddress, runDatabase } from './state-paths.ts'

const usage = `node customization/src/backup.ts create <新备份目录>
node customization/src/backup.ts verify <备份目录>
node customization/src/backup.ts restore <备份目录> <新状态目录>`
const databases = new Set([
  runDatabase,
  'knowledge.sqlite',
  'library/library.sqlite',
  'project-library/library.sqlite',
])
const environmentDatabase = /^environments\/[a-f0-9]{64}\/journal\.sqlite$/
const environmentObject = /^environments\/[a-f0-9]{64}\/objects\/([a-f0-9]{64})$/
const knownDatabase = (path: string) => databases.has(path) || environmentDatabase.test(path)
const brokenSeal = '任务环境日志或封存证据缺失、损坏，或与操作记录不符。'
const brokenReceipt = '答卷回执与任务环境封存结果不符，或缺少对应的操作记录。'
const unsafe = '只允许当前用户拥有的普通文件和目录，请排除符号链接、硬链接及特殊文件。'
const mismatch = '备份的文件清单、大小或 SHA-256 不匹配，请使用完整且可信的备份。'
const exists = '目标已存在，请另选未使用的目录名。'
const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
const uid = process.getuid?.()
type Entry = { path: string; bytes?: number; sha256?: string }

function ensure(value: unknown, message = unsafe): asserts value {
  if (!value) throw new CliError(message)
}

function owned(path: string, directory: boolean, strict: boolean) {
  const info = lstatSync(path)
  ensure(info.uid === uid && (directory ? info.isDirectory() : info.isFile() && info.nlink === 1))
  if (strict) ensure(!(info.mode & 0o077), '备份应仅允许当前用户访问。')
}

function directory<T>(path: string, action: (fd: number) => T): T {
  const fd = openSync(path, flags | constants.O_DIRECTORY)
  try {
    return action(fd)
  } finally {
    closeSync(fd)
  }
}

// A single pass can verify a snapshot or restore it into a private staging
// directory. No path from the manifest is ever used to access the filesystem.
function transfer(path: string, src: string, dst?: string, checksum = true): Entry {
  const input = openSync(src, flags)
  try {
    const before = fstatSync(input, { bigint: true })
    ensure(before.isFile() && before.nlink === 1n && Number(before.uid) === uid)
    const hash = checksum ? createHash('sha256') : undefined
    const output = dst ? openSync(dst, 'wx', path.startsWith('sources/') ? 0o400 : 0o600) : undefined
    try {
      const buf = Buffer.allocUnsafe(64 * 1024)
      let bytes = 0
      for (;;) {
        const count = readSync(input, buf)
        if (!count) break
        bytes += count
        const chunk = buf.subarray(0, count)
        hash?.update(chunk)
        if (output !== undefined) writeFileSync(output, chunk)
      }
      const after = fstatSync(input, { bigint: true })
      ensure(
        before.ctimeNs === after.ctimeNs && after.size === BigInt(bytes),
        '读取期间文件已改变，请停止写入后重试。',
      )
      if (output !== undefined) fsyncSync(output)
      return { path, bytes, sha256: hash?.digest('hex') }
    } finally {
      if (output !== undefined) closeSync(output)
    }
  } finally {
    closeSync(input)
  }
}

function inventory(root: string, initial: boolean, destination?: string) {
  const entries: Entry[] = []
  function walk(src: string, prefix: string) {
    owned(src, true, !initial)
    directory(src, (fd) => {
      const pinned = '/proc/self/fd/' + fd
      for (const name of readdirSync(pinned).sort()) {
        const path = prefix + name
        const from = join(pinned, name)
        const to = destination && join(destination, path)
        if (
          /^environments(?:\/[a-f0-9]{64}(?:\/objects)?)?$/.test(path) ||
          /^(?:library|project-library|sources(?:\/[a-zA-Z0-9_-]+(?:\/[a-f0-9-]+)?)?)$/.test(path)
        ) {
          if (to) mkdirSync(to, { mode: 0o700 })
          entries.push({ path })
          walk(from, path + '/')
          continue
        }
        const db = path.replace(/-(wal|shm|journal)$/, '')
        const sidecar = knownDatabase(db) && db !== path
        if (initial && /^environments\/[a-f0-9]{64}\/objects\/\.tmp-[a-f0-9-]+$/.test(path)) {
          owned(from, false, true)
          continue
        }
        const research = /^sources\/[a-zA-Z0-9_-]+\/[a-f0-9-]+\/(original|text\.txt)$/.test(path)
        if (!knownDatabase(path) && !environmentObject.test(path) && !research && !(initial && sidecar)) {
          // Never copy service.json, environment files, import staging,
          // Console settings or unrelated runs from the live data directory.
          ensure(initial && !prefix, mismatch)
          const info = lstatSync(from)
          ensure(info.isDirectory() || (info.isFile() && info.nlink === 1))
          continue
        }
        owned(from, false, !initial)
        if (sidecar) {
          ensure(!path.endsWith('-journal'), '发现 SQLite 回滚日志，请先让服务完成恢复并正常停止。')
          if (path.endsWith('-shm')) continue // Rebuilt from WAL on the private copy.
        }
        entries.push(transfer(path, from, to, !initial))
      }
    })
    if (destination) directory(join(destination, prefix), fsyncSync)
  }
  walk(root, '')
  ensure(
    entries.some((entry) => entry.path === runDatabase),
    '找不到运行数据库 customization.sqlite。',
  )
  return entries
}

// Only the temporary copy is opened for writing. A stopped or interrupted
// service can leave committed SQLite pages in the WAL.
function checkpoint(root: string, entries: Entry[]) {
  for (const { path } of entries) {
    if (!path.endsWith('-wal')) continue
    const file = path.slice(0, -4)
    ensure(
      entries.some((row) => row.path === file),
      '发现缺少主数据库的 SQLite 日志。',
    )
    const db = new DatabaseSync(join(root, file))
    try {
      db.exec('PRAGMA trusted_schema=OFF')
      const row = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()
      ensure(row?.busy === 0 && row.log === 0, '无法合并 SQLite 日志，请检查源数据库。')
    } finally {
      db.close()
    }
  }
}

function hasTable(db: DatabaseSync, name: string) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name)
}

function sameSession(seal: SealReceipt, other: Partial<SessionRef>) {
  const keys = ['operationId', 'attemptId', 'sessionId', 'requestDigest', 'version'] as const
  return keys.every((key) => typeof seal[key] === 'string' && seal[key] && seal[key] === other[key])
}

function sameSeal(seal: SealReceipt, receipt: SealReceipt) {
  return (
    sameSession(seal, receipt) &&
    seal.evidenceDigest === receipt.evidenceDigest &&
    seal.complete === receipt.complete
  )
}

// Opening an EnvironmentEngine would create tables and WALs in a snapshot.
// Read only files already admitted by inventory, including seals committed
// immediately before a crash that prevented the Run from recording a receipt.
function validateJournal(
  root: string,
  path: string,
  db: DatabaseSync,
  files: Map<string, Entry>,
  submissions: Map<string, SealReceipt>,
) {
  const project = dirname(path)
  ensure(!db.prepare('PRAGMA foreign_key_check').get(), brokenSeal)
  for (const row of db.prepare('SELECT id, attempt, record FROM operations').iterate()) {
    const op = JSON.parse(String(row.record)) as OperationStatus & { manifest: Manifest }
    const seal = op.seal
    ensure(op.operationId === row.id && op.attemptId === row.attempt, brokenSeal)
    if (seal === undefined) {
      ensure(['reserved', 'active', 'issued'].includes(op.phase), brokenSeal)
      continue
    }
    ensure(seal && ['sealed', 'collected', 'closed'].includes(op.phase) && sameSession(seal, op), brokenSeal)
    const object = files.get(project + '/objects/' + seal.evidenceDigest)
    ensure(object?.sha256 && object.sha256 === seal.evidenceDigest, brokenSeal)
    const fd = openSync(join(root, object.path), flags)
    try {
      const info = fstatSync(fd)
      ensure(info.isFile() && info.nlink === 1 && info.uid === uid && info.size === object.bytes, brokenSeal)
      const bytes = readFileSync(fd)
      ensure(sha256(bytes) === object.sha256, brokenSeal)
      const evidence = JSON.parse(bytes.toString('utf8')) as EvidenceManifest<{ output?: string }>
      ensure(
        evidence.schema === 'environment-evidence-v1' &&
          evidence.projectDigest === basename(project) &&
          sameSession(seal, evidence) &&
          evidence.reason === op.reason &&
          evidence.initialDigest === op.initialDigest &&
          isDeepStrictEqual(evidence.manifest, op.manifest) &&
          typeof seal.complete === 'boolean' &&
          evidence.complete === seal.complete,
        brokenSeal,
      )
      if (
        ['workspace', 'workspace-service', 'workspace-browser', 'task-composition'].includes(evidence.manifest.id) &&
        evidence.manifest.version === '1' &&
        evidence.reason === 'completed' &&
        evidence.complete &&
        typeof evidence.result?.output === 'string'
      ) {
        submissions.set(object.path, seal)
      }
    } finally {
      closeSync(fd)
    }
  }
  // Suite receipts live in the project journal, outside execution_receipts.
  if (!hasTable(db, 'environment_jobs')) return
  const jobs = db.prepare(`SELECT j.body->'receipt' AS receipt, o.record->'seal' AS seal,
    CASE j.body->>'side' WHEN 'original' THEN s.plan->>'original'
      WHEN 'candidate' THEN s.plan->>'candidate' END AS version
    FROM environment_jobs j JOIN environment_suites s ON j.suite=s.id
    LEFT JOIN operations o ON o.id=j.body->>'operationId'
    WHERE json_type(j.body, '$.receipt') IS NOT NULL`)
  for (const row of jobs.iterate()) {
    const seal = JSON.parse(String(row.seal)) as SealReceipt | null
    const receipt = JSON.parse(String(row.receipt)) as SealReceipt | null
    ensure(seal && receipt && seal.version === row.version && sameSeal(seal, receipt), brokenSeal)
  }
}

function validateReceipts(db: DatabaseSync, submissions: Map<string, SealReceipt>) {
  // Legacy databases predate the execution table or contain tickets written
  // before dependency locks and environment receipts were introduced.
  if (!hasTable(db, 'execution_receipts')) return
  const tickets = db.prepare(`SELECT e.id, e.data, coalesce(r.data->>'projectId', r.id) AS project
    FROM execution_receipts e LEFT JOIN runs r ON r.id=e.run_id
    WHERE json_type(e.data, '$.receipt') IS NOT NULL OR
      (e.data->>'dependencies' IS NOT NULL AND e.data->>'status' IN ('completed','reused'))`)
  for (const row of tickets.iterate()) {
    const ticket = JSON.parse(String(row.data)) as Execution
    const receipt = ticket.receipt
    ensure(receipt && row.id === ticket.id && typeof row.project === 'string', brokenReceipt)
    const seal = submissions.get('environments/' + sha256(row.project) + '/objects/' + receipt.evidenceDigest)
    ensure(
      seal &&
        sameSeal(seal, receipt) &&
        ticket.version === seal.version &&
        seal.attemptId === seal.operationId &&
        (ticket.reusedFrom || ticket.id === seal.operationId),
      brokenReceipt,
    )
  }
}

function validateState(root: string, entries: Entry[]) {
  const files = new Map(entries.map((e) => [e.path, e]))
  const submissions = new Map<string, SealReceipt>()
  const journals: string[] = []
  for (const { path, sha256 } of entries) {
    if (environmentDatabase.test(path)) journals.push(path)
    const hash = environmentObject.exec(path)?.[1]
    if (hash) ensure(hash === sha256 && files.has(dirname(dirname(path)) + '/journal.sqlite'), brokenSeal)
  }
  for (const path of [...journals, ...databases]) {
    if (!files.has(path)) continue
    const url = pathToFileURL(join(root, path))
    url.search = '?immutable=1'
    const db = new DatabaseSync(url.href, { readOnly: true })
    try {
      db.exec('PRAGMA trusted_schema=OFF')
      ensure(
        db.prepare('PRAGMA integrity_check').get()?.integrity_check === 'ok',
        'SQLite 完整性检查未通过。',
      )
      if (environmentDatabase.test(path)) validateJournal(root, path, db, files, submissions)
      if (path !== runDatabase) continue
      validateReceipts(db, submissions)
      // Include both the active workspace and older revisions. A previous
      // round may be the last owner of an independently verified source.
      const references = db.prepare(`
        SELECT id, NULL AS space, data->'sources' AS sources FROM runs
        UNION ALL
        SELECT id, data->>'$.acceptance.id', data->'$.acceptance.resources.sources' FROM runs
        UNION ALL
        SELECT r.id, j.value->>'$.acceptance.id', j.value->'$.acceptance.resources.sources'
        FROM runs r, json_each(r.data, '$.rounds') j
      `)
      for (const row of references.iterate()) {
        const owner =
          row.space === null ? row.id : acceptanceSourceDirectory(String(row.id), String(row.space))
        const sources: Source[] = JSON.parse(String(row.sources)) ?? []
        for (const source of sources) {
          if (!source.id) continue
          const prefix = 'sources/' + owner + '/' + source.id + '/'
          const original = files.get(prefix + 'original')
          const text = files.get(prefix + 'text.txt')
          ensure(
            original &&
              (text || (source.sha256 && source.extraction && ['unsupported', 'failed', 'skipped'].includes(source.extraction))) &&
              (source.bytes === undefined || original.bytes === source.bytes) &&
              (!source.sha256 || source.sha256 === original.sha256) &&
              (!source.textSha256 || source.textSha256 === text?.sha256),
            '研究材料丢失或与运行记录不一致。',
          )
        }
      }
    } finally {
      db.close()
    }
  }
}

function manifest(entries: Entry[]) {
  return JSON.stringify({ format: 'harnessgrad-customization-v1', entries }, null, 2) + '\n'
}

function verify(snapshot: string, destination?: string) {
  owned(snapshot, true, true)
  ensure(readdirSync(snapshot).sort().join('/') === 'data/manifest.json', mismatch)
  const data = join(snapshot, 'data')
  const entries = inventory(data, false, destination)
  const file = join(snapshot, 'manifest.json')
  owned(file, false, true)
  const expected = createHash('sha256').update(manifest(entries)).digest('hex')
  ensure(transfer('manifest.json', file).sha256 === expected, mismatch)
  validateState(destination ?? data, entries)
}

// Node's rename may replace an empty directory. Linux RENAME_NOREPLACE
// publishes the entire tree in one operation even if another writer races us.
const publish = `
import ctypes, os, sys
libc = ctypes.CDLL(None, use_errno=True)
old, new = map(os.fsencode, sys.argv[1:])
if libc.renameat2(3, old, 3, new, 1):
    sys.exit(ctypes.get_errno())
`

function atomic(source: string, target: string, write: (temporary: string) => void) {
  ensure(!target.startsWith(source + sep) && source !== target, '目标目录不能位于源目录中。')
  const parent = dirname(target)
  ensure(realpathSync.native(parent) === parent)
  directory(parent, (fd) => {
    const pinned = '/proc/self/fd/' + fd
    const name = basename(target)
    ensure(!lstatSync(join(pinned, name), { throwIfNoEntry: false }), exists)
    const temp = mkdtempSync(join(pinned, '.hg-backup-'))
    let done = false
    try {
      write(temp)
      directory(temp, fsyncSync)
      try {
        execFileSync('/usr/bin/python3', ['-I', '-S', '-c', publish, basename(temp), name], {
          env: {},
          stdio: ['ignore', 'ignore', 'ignore', fd],
        })
      } catch (error) {
        if ((error as { status?: number }).status === system.errno.EEXIST) throw new CliError(exists)
        throw new CliError('无法原子写入，请检查系统 Python 3、Linux renameat2 和目标目录权限。')
      }
      done = true
      fsyncSync(fd)
    } finally {
      if (!done) rmSync(temp, { recursive: true, force: true })
    }
  })
}

async function create(target: string) {
  await privateDirectory(home)
  ensure(realpathSync.native(home) === home)
  const { dev, ino } = lstatSync(home, { bigint: true })
  const lock = createServer((client) => client.destroy())
  lock.listen(lockAddress(dev, ino))
  try {
    await once(lock, 'listening')
  } catch {
    throw new CliError('服务或另一备份正在使用数据目录，请先停止服务并等待备份完成。')
  }
  try {
    atomic(home, target, (temp) => {
      const data = join(temp, 'data')
      mkdirSync(data, { mode: 0o700 })
      checkpoint(data, inventory(home, true, data))
      directory(data, fsyncSync)
      const entries = inventory(data, false)
      validateState(data, entries)
      writeFileSync(join(temp, 'manifest.json'), manifest(entries), { mode: 0o600, flag: 'wx', flush: true })
    })
  } finally {
    lock.close()
  }
}

async function main(args: string[]) {
  process.umask(0o077)
  const [command, input, output] = args
  if (command === '--help') return console.log(usage)
  ensure(process.platform === 'linux' && uid !== undefined, '请在 Linux 上执行此命令。')
  ensure(input && (command === 'restore' ? output && args.length === 3 : args.length === 2), usage)
  const path = resolve(input)
  switch (command) {
    case 'create':
      await create(path)
      console.log('离线备份完成。外置项目库、配置和凭据请另行保管。')
      return
    case 'verify':
      ensure(realpathSync.native(path) === path)
      verify(path)
      console.log('备份文件、数据库、任务环境和研究材料校验通过。')
      return
    case 'restore':
      ensure(realpathSync.native(path) === path)
      atomic(path, resolve(output), (temp) => verify(path, temp))
      console.log('已恢复到新目录。启动前请核对 HG_CUSTOMIZATION_DIR 和外置项目库配置。')
      return
    default:
      throw new CliError(usage)
  }
}

if (import.meta.main)
  main(process.argv.slice(2)).catch((error) => {
    console.error(
      error instanceof CliError ? error.message : '无法处理备份，请检查目录、权限、磁盘和 SQLite 数据库。',
    )
    process.exitCode = 1
  })
