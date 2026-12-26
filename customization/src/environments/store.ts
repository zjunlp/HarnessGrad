import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync,
  readFileSync, renameSync, rmSync, writeFileSync,
} from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { EnvironmentIntegrityError } from './protocol.ts'

export function sha256(value: string | Buffer) {
  return createHash('sha256').update(value).digest('hex')
}

// Match JSON wire semantics for absent optional fields. Reject values that
// would silently become null or disappear from the identity of an action.
export function encode(value: unknown): string {
  const text = JSON.stringify(value, function (key, v) {
    if ((v === undefined && (!key || Array.isArray(this))) ||
        typeof v === 'function' || typeof v === 'symbol' ||
        (typeof v === 'number' && !Number.isFinite(v))) throw new Error('任务环境数据必须可以序列化。')
    if (!v || typeof v !== 'object' || Array.isArray(v)) return v
    return Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]]))
  })
  if (!text) throw new Error('任务环境数据必须可以序列化。')
  return text
}

function privateDir(path: string, readOnly: boolean) {
  if (!readOnly) mkdirSync(path, { recursive: true, mode: 0o700 })
  const stat = lstatSync(path)
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077))
    throw new Error('任务环境存储必须是当前用户的私有目录。')
}

function checkFile(fd: number) {
  const info = fstatSync(fd)
  if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid?.() || (info.mode & 0o077))
    throw new EnvironmentIntegrityError()
}

const readFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK

export class EnvironmentStore {
  readonly db: DatabaseSync
  readonly projectDigest: string
  private readonly objects: string
  private readonly readOnly: boolean

  constructor(root: string, projectId: string, { readOnly = false } = {}) {
    this.readOnly = readOnly
    if (!isAbsolute(root)) throw new Error('任务环境存储必须使用绝对路径。')
    requireId(projectId)
    this.projectDigest = sha256(projectId)
    const project = join(root, this.projectDigest)
    this.objects = join(project, 'objects')
    privateDir(root, readOnly)
    privateDir(project, readOnly)
    privateDir(this.objects, readOnly)
    const file = join(project, 'journal.sqlite')
    const fd = readOnly ? openSync(file, readFlags) : openSync(file, readFlags | constants.O_CREAT, 0o600)
    try {
      checkFile(fd)
    } finally {
      closeSync(fd)
    }
    this.db = new DatabaseSync(file, { readOnly })
    try {
      this.db.exec('PRAGMA busy_timeout=5000; PRAGMA trusted_schema=OFF;')
      if (readOnly) return
      this.db.exec(`
        PRAGMA journal_mode=WAL;
        PRAGMA synchronous=FULL;
        PRAGMA foreign_keys=ON;
        CREATE TABLE IF NOT EXISTS operations(
          id TEXT PRIMARY KEY, attempt TEXT NOT NULL UNIQUE, record TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS actions(
          operation TEXT NOT NULL REFERENCES operations(id),
          seq INTEGER NOT NULL, id TEXT NOT NULL, body TEXT NOT NULL, committed INTEGER NOT NULL,
          PRIMARY KEY(operation,seq), UNIQUE(operation,id)
        ) STRICT;`)
    } catch (error) {
      this.db.close()
      throw error
    }
  }

  transaction<T>(work: () => T): T {
    this.db.exec(this.readOnly ? 'BEGIN' : 'BEGIN IMMEDIATE')
    try {
      const value = work()
      this.db.exec('COMMIT')
      return value
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK')
      throw error
    }
  }

  // Never commit a seal pointing at a partially written object. On a crash
  // before the database commit a fully written object may be unreferenced.
  put(value: unknown) {
    if (this.readOnly) throw new EnvironmentIntegrityError()
    const text = encode(value)
    const digest = sha256(text)
    const temp = join(this.objects, '.tmp-' + randomUUID())
    const fd = openSync(temp, 'wx', 0o600)
    try {
      writeFileSync(fd, text)
      fsyncSync(fd)
      renameSync(temp, join(this.objects, digest))
      const directory = openSync(this.objects, readFlags | constants.O_DIRECTORY)
      try {
        fsyncSync(directory)
      } finally {
        closeSync(directory)
      }
    } finally {
      closeSync(fd)
      rmSync(temp, { force: true })
    }
    this.get(digest)
    return digest
  }

  get(digest: string): unknown {
    if (!/^[a-f0-9]{64}$/.test(digest)) throw new EnvironmentIntegrityError()
    try {
      const fd = openSync(join(this.objects, digest), readFlags)
      try {
        checkFile(fd)
        const bytes = readFileSync(fd)
        if (sha256(bytes) !== digest) throw new EnvironmentIntegrityError()
        return JSON.parse(bytes.toString('utf8'))
      } finally {
        closeSync(fd)
      }
    } catch {
      throw new EnvironmentIntegrityError()
    }
  }
}

export function requireId(text: string) {
  if (typeof text !== 'string' || !text.trim() || !text.isWellFormed() || text.includes('\0'))
    throw new Error('任务环境标识无效。')
}
