// The workbench serializes these operations with sandbox runs. Treat every
// filename and inode left by the last run as untrusted, including on reopen.
import {
  closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, opendirSync, readSync, realpathSync,
  linkSync, renameSync, rmdirSync, unlinkSync, type Stats, type Dir,
} from 'node:fs'
import { getDefaultHighWaterMark } from 'node:stream'
import type { StorageLimits } from './workbench-storage.ts'

const flags = constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW
const unsafe = '工作台文件中有不安全或无法访问的条目，请停止工作台后检查文件目录。'
export class WorkbenchFileError extends Error {
  statusCode: number
  constructor(statusCode: number, message: string) {
    super(message)
    this.statusCode = statusCode
  }
}

// The CLI runs in the persisted tree's root. Do not let a snapshot
// supply startup configuration to a later CLI or one of its runtimes.
const rootConfigs = new Set([
  'package.json', 'bunfig.toml', 'tsconfig.json', 'jsconfig.json', 'pyproject.toml',
  'settings.json', 'models.json', 'mcp.json', 'model.yml', 'policy.yml', 'deepseek-policy.mjs',
  'pi-mcp.json', 'opencode-mcp.json', 'deepseek-mcp.yml', 'harnessgrad-mcp.yml',
])

// Native instruction files, including DSH's local overlays, can also be
// discovered when the CLI accesses a descendant of the working directory.
// Reject replacement characters too: invalid UTF-8 directory entries decode
// to them and must never alias a different, well-formed filename.
function allowed(name: string, root: boolean) {
  return !!name && name === name.trim() && name.isWellFormed() && Buffer.byteLength(name) <= 255 &&
    !name.startsWith('.') && !/[\\/\p{Cc}\p{Bidi_Control}\u2028\u2029\uFFFD]/u.test(name) &&
    !/^(?:auth\.json|credentials\.json|config\.toml|history\.sqlite(?:-wal|-shm|-journal)?)$/i.test(name) &&
    !/^(?:AGENTS(?:\.override|\.local)?|CLAUDE(?:\.local)?|GEMINI|CONTEXT)\.md$/i.test(name) &&
    !/^(?:opencode\.jsonc?|cordis(?:\.patch)?\.ya?ml|node_modules|__pycache__|(?:site|user)customize(?:\.py[co]?)?)$/i.test(name) &&
    !(root && rootConfigs.has(name.toLowerCase()))
}

export function projectFilePath(path: string) {
  return typeof path === 'string' && path.split('/').every((name, i) => allowed(name, i === 0))
}

function fits(path: string) {
  // /run/inputs/ is the longer of the two paths used for sandbox copies.
  return Buffer.byteLength('/run/inputs/' + path) < 4096
}

function regular(info: Stats, device: number | 'mounted') {
  return info.isFile() && (device === 'mounted' || info.dev === device) &&
    info.uid === process.getuid?.() && info.nlink === 1 &&
    !!(info.mode & 0o400) && !(info.mode & 0o7000) && Number.isSafeInteger(info.size)
}

// Pin a parent before resolving one child name, never a browser path.
function directory(path: string, device?: number) {
  if (device === undefined && realpathSync.native(path) !== path) throw new WorkbenchFileError(409, unsafe)
  const fd = openSync(path, flags | constants.O_DIRECTORY)
  try {
    const info = fstatSync(fd)
    if (info.uid !== process.getuid?.() || (device === undefined ? (info.mode & 0o7777) !== 0o700 : device !== info.dev))
      throw new WorkbenchFileError(409, unsafe)
    return { fd, pinned: '/proc/self/fd/' + fd, device: info.dev }
  } catch (error) {
    closeSync(fd)
    throw error
  }
}

type File = { path: string; size: number }
type Usage = { files: number; entries: number; bytes: number; invalid: boolean }
export const emptyUsage = (): Usage => ({ files: 0, entries: 0, bytes: 0, invalid: false })

export function checkQuota(usage: { entries: number; bytes: number }, limits: StorageLimits) {
  if (limits.bytes !== undefined && usage.bytes > limits.bytes)
    throw new WorkbenchFileError(413, '超出项目文件容量（' + limits.bytes + ' 字节），可先下载或删除文件。')
  if (limits.entries !== undefined && usage.entries > limits.entries)
    throw new WorkbenchFileError(413, '超出项目文件和子目录数量（' + limits.entries + ' 项），可先下载或删除文件。')
}

// Iterative traversal keeps only open ancestors and one filename per level.
// Invalid entries reject a new snapshot, but do not hide safe siblings when
// browsing an old tree. The sandbox alone can skip its read-only mounts.
function* scan(root: string, usage: Usage, limits?: StorageLimits, mounted?: boolean): Generator<File> {
  const stack: (ReturnType<typeof directory> & { dir: Dir; prefix: string })[] = []
  function enter(target: string, prefix: string, device?: number) {
    const handle = directory(target, device)
    try {
      stack.push({ ...handle, dir: opendirSync(handle.pinned), prefix })
    } catch (error) {
      closeSync(handle.fd)
      throw error
    }
  }
  function leave() {
    const item = stack.pop()!
    try { item.dir.closeSync() } finally { closeSync(item.fd) }
  }
  try {
    enter(root, '')
    while (stack.length) {
      const { dir, pinned, prefix, device } = stack.at(-1)!
      const entry = dir.readSync()
      if (!entry) {
        leave()
        continue
      }
      const name = entry.name, child = pinned + '/' + name, path = prefix + name
      if (mounted !== undefined && !prefix) {
        if (name === '.agents' && entry.isDirectory()) continue
        if (mounted && name === 'AGENTS.md' && regular(lstatSync(child), 'mounted')) continue
      }
      usage.entries++
      if (limits) checkQuota(usage, limits)
      let file: File | undefined
      try {
        if (!allowed(name, !prefix) || !fits(path)) throw new WorkbenchFileError(409, unsafe)
        const info = lstatSync(child)
        if (info.isDirectory()) enter(child, path + '/', device)
        else if (regular(info, device)) {
          usage.files++
          usage.bytes += info.size
          file = { path, size: info.size }
        } else throw new WorkbenchFileError(409, unsafe)
      } catch {
        usage.invalid = true
        if (limits) throw new WorkbenchFileError(409, unsafe)
      }
      if (file) {
        if (limits) checkQuota(usage, limits)
        yield file
      }
    }
  } catch (error) {
    if (error instanceof WorkbenchFileError) throw error
    throw new WorkbenchFileError(409, unsafe)
  } finally {
    while (stack.length) leave()
  }
}

// Page size bounds the browser response only. Do not retain a complete
// inventory in memory or charge pagination to file access permissions.
export const pageSize = 50
export function listFiles(dir: string, page = 0) {
  const usage = emptyUsage()
  const files: File[] = []
  try {
    for (const file of scan(dir, usage))
      if (usage.files > page * pageSize && files.length < pageSize) files.push(file)
  } catch {
    usage.invalid = true
  }
  files.sort((a, b) => a.path.localeCompare(b.path))
  return { files, usage }
}

export function outputs(dir: string, hasInstructions: boolean, limits: StorageLimits) {
  return scan(dir, emptyUsage(), limits, hasInstructions)
}

export function projectFiles(dir: string) {
  return scan(dir, emptyUsage(), {})
}

export function verifyWorkbenchFiles(dir: string, limits: StorageLimits = {}) {
  const usage = emptyUsage()
  for (const _ of scan(dir, usage, limits)) { /* check every entry */ }
  return usage
}

function atFile<T>(dir: string, path: string, create: (() => void) | undefined,
  visit: (child: string, device: number) => T) {
  if (!projectFilePath(path) || !fits(path)) throw new WorkbenchFileError(400, '文件路径无效，请检查文件名和路径长度。')
  const parts = path.split('/')
  const name = parts.pop()!
  let parent
  try {
    parent = directory(dir)
    for (const part of parts) {
      const child = parent.pinned + '/' + part
      if (create) {
        try {
          mkdirSync(child, { mode: 0o700 })
          create()
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
        }
      }
      const next = directory(child, parent.device)
      closeSync(parent.fd)
      parent = next
    }
    return visit(parent.pinned + '/' + name, parent.device)
  } catch (error) {
    if (error instanceof WorkbenchFileError) throw error
    throw new WorkbenchFileError(409, unsafe)
  } finally {
    if (parent) closeSync(parent.fd)
  }
}

function exclusive<T>(create: () => T) {
  try {
    return create()
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST')
      throw new WorkbenchFileError(409, '已有同名文件，请更名后重新上传。')
    throw error
  }
}

export function checkUpload(name: string) {
  if (typeof name !== 'string' || !allowed(name, true))
    throw new WorkbenchFileError(400, '请使用普通文件名，不含路径、隐藏文件名或底座配置名。')
}

export function publishUpload(dir: string, name: string, source: string) {
  checkUpload(name)
  atFile(dir, name, undefined, child => exclusive(() => linkSync(source, child)))
}

// A conflict must be reported before charging for a second file, even when
// the existing project is exactly at its quota.
export function checkDestination(dir: string, name: string, replace: boolean) {
  checkUpload(name)
  return atFile(dir, name, undefined, (child, device) => {
    const info = lstatSync(child, { throwIfNoEntry: false })
    if (!replace && !info) return 0
    if (!info || !regular(info, device)) throw new WorkbenchFileError(409, '请选择已有的普通文件。')
    if (!replace) throw new WorkbenchFileError(409, '已有同名文件，请更名后重新上传。')
    return info.size
  })
}

export function replaceUpload(dir: string, name: string, source: string) {
  checkUpload(name)
  atFile(dir, name, undefined, (child, device) => {
    if (!regular(lstatSync(child), device)) throw new WorkbenchFileError(409, unsafe)
    renameSync(source, child)
  })
}

// Only for a private, unpublished staging tree. The caller discards it in
// full if any file is incomplete. Count newly created directories too.
export function stageFile(dir: string, path: string, create: () => void) {
  return atFile(dir, path, create, child => exclusive(() => openSync(child, 'wx', 0o600)))
}

const missing = () => new WorkbenchFileError(404, '文件不存在或无法安全下载。')

export function openProjectFile(dir: string, path: string) {
  try {
    return atFile(dir, path, undefined, (child, device) => {
      const info = lstatSync(child)
      if (!regular(info, device)) throw missing()
      const fd = openSync(child, flags)
      try {
        const before = fstatSync(fd)
        if (!regular(before, device) || before.ino !== info.ino) throw missing()
        function verify() {
          const after = fstatSync(fd)
          if (after.nlink !== 1 || after.size !== before.size || after.ctimeMs !== before.ctimeMs) throw missing()
        }
        return {
          size: before.size, close: () => closeSync(fd), verify,
          *chunks() {
            verify()
            for (let pos = 0; pos < before.size;) {
              const buf = Buffer.allocUnsafe(Math.min(getDefaultHighWaterMark(false), before.size - pos))
              const n = readSync(fd, buf, 0, buf.length, pos)
              if (!n) throw missing()
              pos += n
              yield buf.subarray(0, n)
            }
            verify()
          },
        }
      } catch (error) {
        closeSync(fd)
        throw error
      }
    })
  } catch {
    throw missing()
  }
}

// Delete only a regular file explicitly selected in the current revision.
// Remove empty parents, never recursively delete a directory supplied by a user.
export function removeFile(dir: string, path: string) {
  atFile(dir, path, undefined, (child, device) => {
    if (!regular(lstatSync(child), device)) throw missing()
    unlinkSync(child)
  })
  for (let p = path.lastIndexOf('/'); p !== -1; p = path.lastIndexOf('/')) {
    path = path.slice(0, p)
    try { atFile(dir, path, undefined, child => rmdirSync(child)) } catch { break }
  }
}
