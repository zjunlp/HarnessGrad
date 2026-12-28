import { createHash } from 'node:crypto'
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  writeSync,
} from 'node:fs'
import { dirname, join } from 'node:path'

export type Distribution = {
  name: string
  version: string
  root: string
  metadata: string
  metadataSha256: string
}

export function sha256(bytes: Buffer | string) {
  return createHash('sha256').update(bytes).digest('hex')
}

// Only the operator's dedicated package store is read. No symlinks, devices,
// FIFOs, hard links or files supplied by a user-selected project directory.
function open(root: string, relative: string) {
  const path = join(root, relative)
  if (!path.startsWith(root + '/') || realpathSync.native(path) !== path) throw new Error()
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.nlink !== 1 || stat.mode & 0o002 ||
      realpathSync.native('/proc/self/fd/' + fd) !== path) throw new Error()
    return fd
  } catch (error) {
    closeSync(fd)
    throw error
  }
}

export function readMetadata(root: string, relative: string) {
  const fd = open(root, relative)
  try {
    return readFileSync(fd)
  } finally {
    closeSync(fd)
  }
}

export function validatePackagePath(path: string) {
  if (path.split('/').some((part) => !part || part.startsWith('.') || /[\\\p{Cc}\p{Cf}]/u.test(part)))
    throw new Error()
}

function included(path: string) {
  validatePackagePath(path)
  // Do not copy startup hooks, stale bytecode, direct_url.json or other
  // installer metadata that can include the operator's machine paths.
  return !/(?:^|\/)(?:__pycache__|[^/]+\.dist-info|sitecustomize|usercustomize)(?:\.|\/|$)|\.(?:pth|py[co])$/i.test(path)
}

function payload({ root, metadata, name }: Distribution) {
  const result = new Set<string>()
  const record = dirname(metadata) + '/RECORD'
  if (lstatSync(join(root, record), { throwIfNoEntry: false })) {
    // The first CSV column may be quoted. Reject multi-line paths and
    // unsupported rows. Never follow installer paths outside this tree.
    for (const line of readMetadata(root, record).toString('utf8').split(/\r?\n/)) {
      if (!line) continue
      const row = /^(?:"((?:[^"]|"")*)"|([^",]+)),[^,]*,[0-9]*$/.exec(line)
      if (!row) throw new Error()
      const path = row[1]?.replaceAll('""', '"') ?? row[2]
      if (included(path)) result.add(path)
    }
  } else {
    // Compatibility with operator-prepared pure Python modules without
    // RECORD. Never infer other import names or copy the enclosing store.
    const module = name.replaceAll('-', '_')
    function collect(path: string) {
      if (!included(path)) return
      const info = lstatSync(join(root, path), { throwIfNoEntry: false })
      if (!info) return
      if (info.isFile()) result.add(path)
      else if (info.isDirectory() && !(info.mode & 0o002)) {
        for (const child of readdirSync(join(root, path))) collect(path + '/' + child)
      } else throw new Error()
    }
    collect(module + '.py')
    collect(module)
  }
  if (!result.size) throw new Error()
  result.add(metadata)
  return [...result].sort()
}

export function hashFile(fd: number, buffer: Buffer, target?: number) {
  const fileHash = createHash('sha256')
  let length
  while ((length = readSync(fd, buffer))) {
    fileHash.update(buffer.subarray(0, length))
    if (target !== undefined) {
      let offset = 0
      while (offset < length) offset += writeSync(target, buffer, offset, length - offset)
    }
  }
  return fileHash.digest('hex')
}

// Stage the exact bytes we hash into a private directory. The actor subsequently
// sees only this copy, never the mutable source directory. Stream large wheels.
export function lockDistribution(item: Distribution, owned: Set<string>, destination?: string, onFiles?: (files: string[]) => void) {
  const hash = createHash('sha256')
  const buffer = Buffer.allocUnsafe(128 * 1024)
  const files = payload(item)
  for (const path of files) {
    if (owned.has(path)) throw new Error()
    owned.add(path)
    const fd = open(item.root, path)
    let target: number | undefined
    try {
      if (destination) {
        const output = join(destination, path)
        mkdirSync(dirname(output), { recursive: true, mode: 0o700 })
        target = openSync(output, 'wx', 0o400)
      }
      const digest = hashFile(fd, buffer, target)
      if (path === item.metadata && digest !== item.metadataSha256) throw new Error()
      hash.update(JSON.stringify([path, digest]))
    } finally {
      closeSync(fd)
      if (target !== undefined) closeSync(target)
    }
  }
  onFiles?.(files)
  return { name: item.name, version: item.version, sha256: hash.digest('hex') }
}
