// The browser selects a file version or a completed turn, never a blob by
// hash. The SQLite journal is outside /work.
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { setImmediate } from 'node:timers/promises'
import { turnZip, zip32Files } from './workbench-archive.ts'
import { contentCheck } from './workbench-content.ts'
import { openProjectFile, pageSize, projectFilePath, projectFiles, WorkbenchFileError } from './workbench-files.ts'

const missing = () => new WorkbenchFileError(404, '文件版本不存在或无法安全下载。')
const digest = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
type Row = Record<string, SQLOutputValue>

function version(row: Row, side: 'before' | 'after') {
  const sha256 = row[side], size = row[side + 'Size']
  if (sha256 === null && size === null) return
  if (!digest(sha256) || typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0) throw missing()
  return { sha256, size }
}

export function fileVersions(db: DatabaseSync, key: string) {
  db.exec(`
    PRAGMA secure_delete=ON;
    CREATE TABLE IF NOT EXISTS file_events(
      event TEXT PRIMARY KEY, time INTEGER NOT NULL, kind TEXT NOT NULL,
      added INTEGER, modified INTEGER, deleted INTEGER, unchanged INTEGER
    ) STRICT;
    CREATE TABLE IF NOT EXISTS file_versions(
      event TEXT NOT NULL, path TEXT NOT NULL, before TEXT, beforeSize INTEGER, after TEXT, afterSize INTEGER,
      PRIMARY KEY(event,path)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS file_chunks(
      hash TEXT NOT NULL, part INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY(hash,part)
    ) STRICT, WITHOUT ROWID;
  `)
  const exists = db.prepare('SELECT 1 FROM file_chunks WHERE hash=? AND part=0')
  const insert = db.prepare('INSERT INTO file_chunks VALUES(?,?,?)')
  const before = db.prepare('INSERT INTO file_versions(event,path,before,beforeSize) VALUES(?,?,?,?)')
  const after = db.prepare(`INSERT INTO file_versions(event,path,after,afterSize) VALUES(?,?,?,?)
    ON CONFLICT(event,path) DO UPDATE SET after=excluded.after,afterSize=excluded.afterSize`)
  const summary = db.prepare("SELECT added,modified,deleted,unchanged FROM file_events WHERE event=? AND kind='turn'")
  const find = db.prepare('SELECT * FROM file_versions WHERE event=? AND path=?')
  let generation = randomUUID()
  // History can change even when the current file bytes are unchanged.
  let historyRevision = randomUUID()

  // A selection belongs to this launch and exactly one changed version, not
  // a basename, a position on the page or a blob shared by several paths.
  const secret = randomBytes(32)
  function choice(row: Row) {
    return createHmac('sha256', secret).update(JSON.stringify([
      row.event, row.path, row.before, row.beforeSize, row.after, row.afterSize,
    ])).digest('hex')
  }

  // A pinned file can be read twice without buffering its contents. Unchanged
  // files and copies shared by different paths or turns incur no new blob.
  async function archive(dir: string, path: string, signal: AbortSignal) {
    signal.throwIfAborted()
    const file = openProjectFile(dir, path)
    try {
      const check = contentCheck(path, key)
      const hash = createHash('sha256')
      for (const bytes of file.chunks()) {
        signal.throwIfAborted()
        hash.update(bytes)
        check.push(bytes)
        await setImmediate()
      }
      if (check.private()) throw new WorkbenchFileError(409, '文件可能含凭据或私密推理内容，无法保留版本。')
      const id = hash.digest('hex')
      if (!exists.get(id)) {
        let part = 0
        for (const bytes of file.chunks()) {
          signal.throwIfAborted()
          insert.run(id, part++, bytes)
          await setImmediate()
        }
      }
      return { hash: id, size: file.size }
    } finally { file.close() }
  }

  // A turn or transfer owns the only writer until commit. Polls can read
  // conversation state, but history browsing waits for publication.
  async function save(signal: AbortSignal, write: () => Promise<void>) {
    const next = randomUUID()
    db.exec('BEGIN IMMEDIATE')
    try {
      await write()
      signal.throwIfAborted()
      db.exec('COMMIT')
      historyRevision = next
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK')
      if (signal.aborted || error instanceof WorkbenchFileError) throw error
      throw new WorkbenchFileError(507, '文件版本未保存，请检查磁盘空间。已保留作答或替换前的项目文件。')
    }
  }

  async function complete(id: string, inputs: string, staging: string, signal: AbortSignal, publish: () => void) {
    let modified = false
    await save(signal, async () => {
      for (const [dir, record] of [[inputs, before], [staging, after]] as const) {
        for (const { path } of projectFiles(dir)) {
          const { hash, size } = await archive(dir, path, signal)
          record.run(id, path, hash, size)
        }
      }
      db.prepare(`INSERT INTO file_events SELECT ?,?,'turn',
        count(*) FILTER (WHERE before IS NULL), count(*) FILTER (WHERE before<>after),
        count(*) FILTER (WHERE after IS NULL), count(*) FILTER (WHERE before=after)
        FROM file_versions WHERE event=?`).run(id, Date.now(), id)
      const counts = summary.get(id)!
      modified = !!(counts.added || counts.modified || counts.deleted)
      publish()
    })
    return modified
  }
  async function backup(dir: string, path: string, signal: AbortSignal) {
    await save(signal, async () => {
      const id = randomUUID()
      const { hash, size } = await archive(dir, path, signal)
      before.run(id, path, hash, size)
      db.prepare("INSERT INTO file_events(event,time,kind) VALUES(?,?,'replace')").run(id, Date.now())
    })
  }

  function list(turn: string | undefined, page: number) {
    if (!Number.isSafeInteger(page * pageSize) || page < 0 || !Number.isInteger(page) ||
        (turn !== undefined && typeof turn !== 'string')) throw new WorkbenchFileError(400, '请检查文件记录和页码。')
    if (turn !== undefined && !summary.get(turn)) throw missing()
    const sql = 'SELECT * FROM file_events e JOIN file_versions v USING(event) WHERE ' +
      (turn === undefined ? 'before IS NOT after ORDER BY e.rowid DESC,path' : "event=? AND kind='turn' ORDER BY path") +
      ' LIMIT ? OFFSET ?'
    const rows = db.prepare(sql).all(...(turn === undefined ? [] : [turn]), pageSize + 1, page * pageSize)
    const files = rows.slice(0, pageSize).map(row => ({
      event: row.event, kind: row.kind, time: row.time, path: row.path,
      before: version(row, 'before'), after: version(row, 'after'),
      ...(turn && row.after && row.after !== row.before && { choice: choice(row) }),
    }))
    return { files, more: rows.length > pageSize }
  }

  // Pin the same SQLite snapshot during preflight and the entire response.
  // Never substitute the live project if any version is missing or corrupt.
  async function snapshot<T>(read: () => Promise<T>) {
    db.exec('BEGIN')
    const close = () => db.exec('ROLLBACK')
    try {
      return { ...await read(), close }
    } catch (error) {
      close()
      throw error
    }
  }

  const parts = db.prepare('SELECT part,data FROM file_chunks WHERE hash=? ORDER BY part')
  async function checked(path: string, { sha256, size }: NonNullable<ReturnType<typeof version>>, signal: AbortSignal) {
    function* chunks() {
      let index = 0
      for (const { part, data } of parts.iterate(sha256)) {
        signal.throwIfAborted()
        if (part !== index++ || !(data instanceof Uint8Array) || !data.length) throw missing()
        yield Buffer.from(data.buffer, data.byteOffset, data.byteLength)
      }
    }
    signal.throwIfAborted()
    let length = 0
    const hash = createHash('sha256')
    const check = contentCheck(path, key)
    for (const bytes of chunks()) {
      length += bytes.length
      hash.update(bytes)
      check.push(bytes)
      await setImmediate()
    }
    if (length !== size || hash.digest('hex') !== sha256 || check.private()) throw missing()
    return { path, size, chunks }
  }

  async function download(event: string | undefined, path: string, side: string | undefined, signal: AbortSignal) {
    if (typeof event !== 'string' || !projectFilePath(path) || (side !== 'before' && side !== 'after')) throw missing()
    return snapshot(async () => {
      const row = find.get(event, path)
      const stored = row && version(row, side)
      if (!stored) throw missing()
      return checked(path, stored, signal)
    })
  }

  function* members(turn: string, choices?: ReadonlySet<string>) {
    const counts = summary.get(turn)
    if (!counts || !db.prepare("SELECT 1 FROM turns WHERE id=? AND state='completed'").get(turn)) throw missing()
    const actual = { added: 0, modified: 0, deleted: 0, unchanged: 0 }
    const inventory = db.prepare('SELECT * FROM file_versions WHERE event=? ORDER BY path')
    for (const row of inventory.iterate(turn)) {
      if (choices && !choices.has(choice(row))) continue
      const path = row.path
      const old = version(row, 'before'), current = version(row, 'after')
      if (typeof path !== 'string' || !projectFilePath(path) || (!old && !current)) throw missing()
      if (!current) actual.deleted++
      else if (current.sha256 === old?.sha256) actual.unchanged++
      else {
        if (old) actual.modified++
        else actual.added++
        yield { path, current }
      }
    }
    // A partial ZIP is never an acceptable substitute for the selection.
    const total = actual.added + actual.modified
    if (!total || (choices ? total !== choices.size : Object.entries(actual).some(([k, n]) => counts[k] !== n))) throw missing()
  }

  function selection(turn: string, files: unknown) {
    if (!Array.isArray(files) || !files.length || !files.every(digest))
      throw new WorkbenchFileError(400, '请选择本轮新增或修改的文件，每个文件只选一次。')
    if (files.length > zip32Files) throw new WorkbenchFileError(413, '超出 ZIP 文件数量限制，请分批下载。')
    const choices = new Set(files)
    if (choices.size !== files.length) throw new WorkbenchFileError(400, '请勿重复选择同一文件。')
    for (const _ of members(turn, choices)) { /* reject stale or mixed selections before issuing a download */ }
    return { turn, choices }
  }

  async function changes(turn: string, signal: AbortSignal, choices?: ReadonlySet<string>) {
    if (typeof turn !== 'string') throw missing()
    return snapshot(async () => {
      const zip = turnZip()
      // Keep the filename stable across clicks and restarts, independent of
      // selection order. Do not use per-launch choice tokens as a label.
      const label = choices && createHash('sha256').update(turn)
      for (const { path, current } of members(turn, choices)) {
        zip.add(await checked(path, current, signal))
        label?.update(JSON.stringify([path, current.sha256]))
      }
      signal.throwIfAborted()
      return { size: zip.size, chunks: zip.chunks, label: label?.digest('hex').slice(0, 8) }
    })
  }

  function clear() {
    db.exec('BEGIN IMMEDIATE')
    try {
      db.exec('DELETE FROM file_events; DELETE FROM file_versions; DELETE FROM file_chunks; COMMIT')
      generation = randomUUID()
      historyRevision = randomUUID()
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK')
      throw error
    }
  }
  return { complete, backup, clear, list, download, changes, selection, revision: () => historyRevision,
    summary: (turn: string) => summary.get(turn), generation: () => generation }
}
