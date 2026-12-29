import { createHash } from 'node:crypto'
import {
  closeSync,
  constants,
  fchmodSync,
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

type Distribution = {
  name: string
  version: string
  metadata: string
  metadataSha256: string
}

export function sha256(bytes: Buffer | string) {
  return createHash('sha256').update(bytes).digest('hex')
}

// Read only regular files in the private installation or metadata snapshot.
function open(root: string, relative: string) {
  const path = join(root, relative)
  if (!path.startsWith(root + '/') || realpathSync.native(path) !== path) throw new Error()
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.nlink !== 1 || stat.mode & 0o002 ||
      realpathSync.native('/proc/self/fd/' + fd) !== path) throw new Error()
    return { fd, executable: !!(stat.mode & 0o100) }
  } catch (error) {
    closeSync(fd)
    throw error
  }
}

export function readMetadata(root: string, relative: string) {
  const { fd } = open(root, relative)
  try {
    return readFileSync(fd)
  } finally {
    closeSync(fd)
  }
}

export function validatePackagePath(path: string) {
  if (path.split('/').some((part) => !part || part === '.' || part === '..' || /[\\\p{Cc}\p{Cf}]/u.test(part)))
    throw new Error()
}

const distribution = /^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/i
const normalized = (name: string) => name.toLowerCase().replace(/[-_.]+/g, '-')

export function scanDistributions(dir: string) {
  const versions = new Map<string, Distribution>()
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.endsWith('.dist-info')) continue
    const metadata = entry.name + '/METADATA'
    const bytes = readMetadata(dir, metadata)
    const headers = bytes.toString('utf8').split(/\r?\n\r?\n/, 1)[0]
    const name = /^Name:[ \t]*(.+)$/im.exec(headers)?.[1]?.trim()
    const version = /^Version:[ \t]*(.+)$/im.exec(headers)?.[1]?.trim()
    if (!name || !distribution.test(name) || !version || !/^v?\d[a-z0-9._+!-]*$/i.test(version)) throw new Error()
    const key = normalized(name)
    if (versions.has(key)) throw new Error()
    versions.set(key, {
      name: key, version, metadata, metadataSha256: sha256(bytes),
    })
  }
  return versions
}

// uv installs into a new, private target. Preserve the whole tree, including
// package resources and entry points. Startup hooks stay inert under -I -S.
function packageFiles(root: string) {
  const files: string[] = []
  function collect(prefix: string) {
    const dir = join(root, prefix)
    const stat = lstatSync(dir)
    if (!stat.isDirectory() || stat.mode & 0o002) throw new Error()
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = prefix + entry.name
      validatePackagePath(path)
      if (entry.isDirectory()) collect(path + '/')
      else if (!entry.isFile()) throw new Error()
      else if (path !== '.lock') files.push(path) // uv's target lock
    }
  }
  collect('')
  return files.sort()
}

// Preserve only the owner execution bit from an authorized wheel. The same
// inventory and hash cover staging, installation and offline verification.
export type PackageFile = [path: string, executable: boolean]

export function hashPackageFile(
  hash: ReturnType<typeof createHash>, file: PackageFile, fd: number, buffer: Buffer, target?: number,
) {
  const fileHash = createHash('sha256')
  let length
  while ((length = readSync(fd, buffer))) {
    fileHash.update(buffer.subarray(0, length))
    if (target !== undefined) {
      let offset = 0
      while (offset < length) offset += writeSync(target, buffer, offset, length - offset)
    }
  }
  const digest = fileHash.digest('hex')
  hash.update(JSON.stringify([...file, digest]))
  return digest
}

// Stage the exact bytes we hash into a private directory. The actor subsequently
// sees only this copy, never the mutable source directory. Stream large wheels.
export function snapshotPackages(root: string, destination?: string, onFiles?: (files: PackageFile[]) => void) {
  const distributions = scanDistributions(root)
  if (!distributions.size) throw new Error()
  const metadata = new Map([...distributions.values()].map(d => [d.metadata, d.metadataSha256]))
  const hash = createHash('sha256')
  const buffer = Buffer.allocUnsafe(128 * 1024)
  const files: PackageFile[] = []
  for (const path of packageFiles(root)) {
    const { fd, executable } = open(root, path)
    let target: number | undefined
    try {
      if (destination) {
        const output = join(destination, path)
        mkdirSync(dirname(output), { recursive: true, mode: 0o700 })
        target = openSync(output, 'wx', 0o400)
      }
      const file: PackageFile = [path, executable]
      const digest = hashPackageFile(hash, file, fd, buffer, target)
      if (target !== undefined && executable) fchmodSync(target, 0o500)
      if (onFiles) files.push(file)
      if (metadata.has(path)) {
        if (metadata.get(path) !== digest) throw new Error()
        metadata.delete(path)
      }
    } finally {
      closeSync(fd)
      if (target !== undefined) closeSync(target)
    }
  }
  if (metadata.size) throw new Error()
  onFiles?.(files)
  const packages = [...distributions.keys()].sort().map(name => {
    const { version, metadataSha256 } = distributions.get(name)!
    return { name, version, sha256: metadataSha256 }
  })
  return { packages, payloadSha256: hash.digest('hex') }
}
