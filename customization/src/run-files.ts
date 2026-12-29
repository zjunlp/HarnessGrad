import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { Run } from '../contract.ts'
import { archivedFiles, type ComponentOriginals } from './import-contract.ts'
import { decodeFileValues, encodeFileValues } from './file-values.ts'

// These are values of the current snapshot, committed and collected in the
// same transaction. They are not independently addressable by any client.
export const runFilesSchema = `
  CREATE TABLE run_files (
    run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
    hash TEXT NOT NULL, bytes BLOB NOT NULL, PRIMARY KEY(run_id,hash)
  ) STRICT;`

const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')

export function snapshotFiles<T extends Pick<Run, 'id'>>(db: DatabaseSync, run: T) {
  const bodies = new Map<string, Buffer>()
  const kept = new Set<string>()
  const json = encodeFileValues(run, value => {
    // Preserve the exact serialized string, including base64 spellings.
    const bytes = Buffer.from(JSON.stringify(value))
    const key = hash(bytes)
    bodies.set(key, bytes)
    return key
  }, { store: db, id: run.id, keep: key => kept.add(key) })
  return {
    json,
    commit() {
      for (const row of db.prepare('SELECT hash FROM run_files WHERE run_id=?').all(run.id)) {
        if (!bodies.delete(String(row.hash)) && !kept.has(String(row.hash)))
          db.prepare('DELETE FROM run_files WHERE run_id=? AND hash=?').run(run.id, row.hash)
      }
      for (const [key, bytes] of bodies)
        db.prepare('INSERT INTO run_files VALUES(?,?,?)').run(run.id, key, bytes)
    },
  }
}

export class RunFileUnavailable extends Error {
  constructor() { super('运行记录中的文件缺失或内容校验失败，无法执行依赖该文件的操作。') }
}

// A source snapshot can outlive several candidate snapshots. Its archived
// files are collected with the run, never with an individual draft.
export function readOriginalFiles(db: DatabaseSync, runId: string, data: unknown): ComponentOriginals {
  const { subdir, inventory }: ComponentOriginals = JSON.parse(String(data))
  const read = db.prepare('SELECT bytes FROM run_component_files WHERE run_id=? AND sha256=?')
  const archive = Object.fromEntries(Array.from(archivedFiles(inventory), ({ file, key }) => {
    if (!file.sha256) throw new RunFileUnavailable()
    const bytes = read.get(runId, file.sha256)?.bytes
    if (!(bytes instanceof Uint8Array) || bytes.length !== file.bytes || hash(bytes) !== file.sha256)
      throw new RunFileUnavailable()
    return [key, Buffer.from(bytes).toString('base64')]
  }))
  return { subdir, inventory, archive }
}

export function readSnapshot<T = Run>(db: DatabaseSync, id: string, data: unknown, mode: 'onDemand' | 'verify' = 'onDemand'): T {
  const loaded = new Map<string, string>()
  return decodeFileValues<T>(String(data), key => {
    const cached = loaded.get(key)
    if (cached !== undefined) return cached
    const bytes = db.prepare('SELECT bytes FROM run_files WHERE run_id=? AND hash=?').get(id, key)?.bytes
    if (!(bytes instanceof Uint8Array) || hash(bytes) !== key)
      throw new RunFileUnavailable()
    let value: unknown
    try {
      value = JSON.parse(Buffer.from(bytes).toString())
    } catch {
      throw new RunFileUnavailable()
    }
    if (typeof value !== 'string') throw new RunFileUnavailable()
    loaded.set(key, value)
    return value
  }, mode === 'verify' ? undefined : { store: db, id })
}

// Derived facts (e.g. an execution fingerprint) require all their inputs.
// A failed check is never permission to use a partial file or a substitute.
export function ifFilesAvailable<T>(read: () => T): T | undefined {
  try {
    return read()
  } catch (error) {
    if (!(error instanceof RunFileUnavailable)) throw error
  }
}

// Only visit fields that survived the reader's authorization projection.
// Do not mutate the original: subsequent checks must still reject a missing
// input. JSON Pointer identifies each omitted value, including repeated names.
export function visibleRunFiles<T extends object>(view: T): T & { unavailableFiles?: string[] } {
  const unavailableFiles: string[] = []
  const path: string[] = []
  function visit(value: unknown): unknown {
    if (!value || typeof value !== 'object') return value
    const source = value as Record<string, unknown>
    let copy: Record<string, unknown> | undefined
    function clone(): Record<string, unknown> {
      if (Array.isArray(source)) return source.slice() as unknown as Record<string, unknown>
      return Object.create(Object.getPrototypeOf(source), Object.getOwnPropertyDescriptors(source))
    }
    for (const name of Object.keys(source)) {
      path.push(name)
      try {
        const current = source[name]
        const next = visit(current)
        if (next !== current) {
          copy ??= clone()
          copy[name] = next
          // When a file task omits its delivery list, the output paths
          // declare it. Loss of a reference answer cannot drop a requirement.
          if (name === 'outputs' && source.inputs && !source.deliverables && current && typeof current === 'object')
            copy.deliverables = Object.keys(current)
        }
      } catch (error) {
        if (!(error instanceof RunFileUnavailable)) throw error
        unavailableFiles.push('/' + path.map(part => part.replaceAll('~', '~0').replaceAll('/', '~1')).join('/'))
        copy ??= clone()
        delete copy[name]
      } finally {
        path.pop()
      }
    }
    return copy ?? source
  }
  const result = visit(view) as T
  return unavailableFiles.length ? { ...result, unavailableFiles } : result
}
