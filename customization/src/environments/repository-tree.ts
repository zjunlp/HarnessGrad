import { constants as bufferLimits } from 'node:buffer'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync,
  readFileSync, readdirSync, readSync, realpathSync, rmSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { EnvironmentIntegrityError } from './protocol.ts'
import { encode, sha256 } from './store.ts'

// The current patch transport serializes changed bytes as a base64 string.
// A deployment can set tighter storage and process budgets per attempt.
const transportLimit = Math.floor(bufferLimits.MAX_STRING_LENGTH / 4) * 3
export type RepositoryLimits = { maxBytes?: number; maxFiles?: number; gitTimeoutMs?: number }

export function repositoryLimits(input: RepositoryLimits = {}) {
  const { maxFiles, maxBytes = transportLimit, gitTimeoutMs } = input
  for (const n of [maxFiles, maxBytes, gitTimeoutMs]) {
    if (n !== undefined && (!Number.isSafeInteger(n) || n < 1)) throw new Error('仓库资源限制无效。')
  }
  return { maxBytes: Math.min(maxBytes, transportLimit), maxFiles, gitTimeoutMs }
}
type Limits = ReturnType<typeof repositoryLimits>
type Mode = '100644' | '100755'
type Tree = Map<string, { mode: Mode; sha256: string; bytes: Buffer }>
export type RepositoryChange =
  | { path: string; kind: 'delete' }
  | { path: string; kind: 'add' | 'modify'; mode: Mode; sha256: string; base64: string }

function check(ok: unknown): asserts ok {
  if (!ok) throw new EnvironmentIntegrityError()
}

export function repositoryPath(path: string) {
  check(typeof path === 'string' && path.isWellFormed() && Buffer.byteLength(path) < 4096 &&
    !/[\\\p{Cc}]/u.test(path) && path.split('/').every(segment =>
      segment && segment !== '.' && segment !== '..' && segment.toLowerCase() !== '.git' &&
      Buffer.byteLength(segment) <= 255))
  return path
}

export function checkedPaths(paths: string[]) {
  check(Array.isArray(paths) && paths.length)
  return [...new Set(paths.map(path => path === '.' ? path : repositoryPath(path)))].sort()
}

// Read Git objects directly. The actor never receives .git, filters, hooks,
// uncommitted host files, the source working directory or a Git credential.
export function committedTree(source: string, commit: string, limits: Limits): Tree {
  check(isAbsolute(source) && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit))
  function git(args: string[], input?: string) {
    const child = spawnSync('/usr/bin/git', ['--no-replace-objects', '-C', source, ...args], {
      env: {
        GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
        GIT_ALLOW_PROTOCOL: '', GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0',
      },
      timeout: limits.gitTimeoutMs, maxBuffer: bufferLimits.MAX_STRING_LENGTH, input,
    })
    if (child.error || child.status !== 0) throw new Error('无法读取指定的本地 Git 提交。')
    return child.stdout
  }
  check(git(['rev-parse', '--show-toplevel']).toString() === realpathSync(source) + '\n')
  check(git(['cat-file', '-t', commit]).toString().trim() === 'commit')
  const listing = git(['ls-tree', '-rlz', '--full-tree', commit])
  const names = new TextDecoder('utf-8', { fatal: true }).decode(listing).split('\0')
  check(names.pop() === '' && (limits.maxFiles === undefined || names.length <= limits.maxFiles))
  let expectedSize = 0
  const entries = names.map(name => {
    const tab = name.indexOf('\t')
    const [mode, type, oid, length] = name.slice(0, tab).split(/ +/)
    if (type !== 'blob' || (mode !== '100644' && mode !== '100755'))
      throw new Error('仓库快照仅支持普通文件，无法接入符号链接或子模块。')
    check(tab > 0 && oid.length === commit.length && /^[a-f0-9]+$/.test(oid))
    expectedSize += Number(length)
    check(expectedSize <= limits.maxBytes)
    return { path: repositoryPath(name.slice(tab + 1)), mode: mode as Mode, oid }
  })
  const batch = git(['cat-file', '--batch'], entries.map(e => e.oid + '\n').join(''))
  let pos = 0
  let size = 0
  const tree: Tree = new Map()
  for (const { path, mode, oid } of entries) {
    const end = batch.indexOf(10, pos)
    check(end > pos)
    const [id, type, length] = batch.toString('ascii', pos, end).split(' ')
    check(id === oid && type === 'blob' && /^\d+$/.test(length))
    size += Number(length)
    check(size <= limits.maxBytes && !tree.has(path))
    const bytes = batch.subarray(end + 1, end + 1 + Number(length))
    pos = end + 2 + bytes.length
    check(bytes.length === Number(length) && batch[pos - 1] === 10)
    check(createHash(oid.length === 40 ? 'sha1' : 'sha256')
      .update('blob ' + length + '\0').update(bytes).digest('hex') === oid)
    tree.set(path, { mode, sha256: sha256(bytes), bytes })
  }
  check(size === expectedSize && pos === batch.length)
  return tree
}

function readTree(directory: string, limits: Limits, active = false) {
  const tree: Tree = new Map()
  let size = 0
  // The actor can rename a directory between listing and opening a child.
  // Anchor every descent to a pinned, symlink-free parent in the live copy.
  function walk(relative: string, parent: string) {
    if (!active) return files(relative, parent)
    const fd = openSync(parent, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
    try { files(relative, '/proc/self/fd/' + fd) } finally { closeSync(fd) }
  }
  function files(relative: string, parent: string) {
    if (!active) check(lstatSync(parent).isDirectory())
    for (const raw of readdirSync(parent, { encoding: 'buffer' })) {
      const name = raw.toString()
      check(Buffer.from(name).equals(raw))
      const path = repositoryPath(relative ? relative + '/' + name : name)
      const absolute = join(parent, name)
      const info = lstatSync(absolute)
      if (info.isDirectory()) {
        walk(path, absolute)
        continue
      }
      check(info.isFile() && info.nlink === 1 && !(info.mode & 0o7000) &&
        (limits.maxFiles === undefined || tree.size < limits.maxFiles))
      const fd = openSync(absolute, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW)
      try {
        const actual = fstatSync(fd)
        size += actual.size
        check(actual.isFile() && actual.nlink === 1 && actual.ino === info.ino && size <= limits.maxBytes)
        // Never chase growth beyond the size charged to the provider's limit.
        const bytes = active ? Buffer.alloc(actual.size) : readFileSync(fd)
        if (active) {
          for (let offset = 0; offset < bytes.length;) {
            const count = readSync(fd, bytes, offset, bytes.length - offset, null)
            check(count > 0)
            offset += count
          }
          const end = fstatSync(fd)
          check(end.ctimeMs === actual.ctimeMs && end.size === actual.size && end.nlink === 1)
        }
        check(bytes.length === actual.size)
        tree.set(path, { mode: actual.mode & 0o100 ? '100755' : '100644', sha256: sha256(bytes), bytes })
      } finally {
        closeSync(fd)
      }
    }
  }
  walk('', directory)
  return tree
}

// The byte set returned here is the one executed. Concurrent edits do not
// establish that the live mount was atomically observed at a single instant.
export function snapshotForCheck(directory: string, limits: Limits) {
  return readTree(directory, limits, true)
}

export function treeDigest(tree: Tree) {
  return sha256(encode([...tree.keys()].sort().map(path => {
    const { mode, sha256 } = tree.get(path)!
    return { path, mode, sha256 }
  })))
}

export function openTree(tree: Tree, limits: Limits) {
  const directory = mkdtempSync(join(tmpdir(), 'hg-repository-'))
  const close = () => rmSync(directory, { recursive: true, force: true })
  try {
    for (const [path, item] of tree) {
      const file = join(directory, repositoryPath(path))
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
      writeFileSync(file, item.bytes, { flag: 'wx', mode: 0o600 })
      chmodSync(file, item.mode === '100755' ? 0o755 : 0o644)
    }
    check(treeDigest(readTree(directory, limits)) === treeDigest(tree))
    return { directory, close }
  } catch (error) {
    close()
    throw error
  }
}

export async function withTree<T>(tree: Tree, limits: Limits, run: (directory: string) => Promise<T>) {
  const copy = openTree(tree, limits)
  try {
    return await run(copy.directory)
  } finally {
    copy.close()
  }
}

export class RepositoryPathError extends Error {}

function allowed(path: string, paths: string[]) {
  if (!paths.some(base => base === '.' || path === base || path.startsWith(base + '/')))
    throw new RepositoryPathError('仓库变更超出授权路径。')
}

export function changes(base: Tree, directory: string, paths: string[], limits: Limits) {
  const final = readTree(directory, limits)
  const changes: RepositoryChange[] = []
  for (const path of [...new Set([...base.keys(), ...final.keys()])].sort()) {
    const before = base.get(path)
    const after = final.get(path)
    if (before && before.mode === after?.mode && before.sha256 === after.sha256) continue
    allowed(path, paths)
    if (!after) changes.push({ path, kind: 'delete' })
    else changes.push({
      path, kind: before ? 'modify' : 'add', mode: after.mode, sha256: after.sha256, base64: after.bytes.toString('base64'),
    })
  }
  return { changes, finalDigest: treeDigest(final) }
}

export function applyChanges(base: Tree, paths: string[], changes: RepositoryChange[]) {
  const tree = new Map(base)
  const seen = new Set<string>()
  for (const item of changes) {
    const path = repositoryPath(item.path)
    allowed(path, paths)
    check(!seen.has(path))
    seen.add(path)
    if (item.kind === 'delete') check(tree.delete(path))
    else {
      check(item.kind === (base.has(path) ? 'modify' : 'add'))
      check(item.mode === '100755' || item.mode === '100644')
      const bytes = Buffer.from(item.base64, 'base64')
      check(bytes.toString('base64') === item.base64 && sha256(bytes) === item.sha256)
      tree.set(path, { mode: item.mode, sha256: item.sha256, bytes })
    }
  }
  return tree
}
