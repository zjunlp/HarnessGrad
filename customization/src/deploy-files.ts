import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { skillFileBytes } from './skill-files.ts'
import { tmpdir } from 'node:os'
import { constants as buffer } from 'node:buffer'
import { projectPythonFiles, type DeploymentFile, type ProjectPackages } from './deploy-python.ts'
import { dirname, join, resolve } from 'node:path'
import type { Harness, Skill } from '../contract.ts'
import { isExecutableScript, isPythonHelper, validateBundle } from './bundle-files.ts'
import { mcpPaths } from './harness.ts'

// Internal-only transport between the reinstall probe and the actor sandbox.
// It cannot be supplied by a serialized task or an imported plugin.
export const installedProject = Symbol('installedProject')
export type InstalledProject = { project: string; launcher?: string }

type Bundle = { sha256: string; skills: Skill[]; target?: Harness; native: Record<string, string> }
const changed = '缺少安装回执，或文件与安装版本不一致。请保留修改并手动核对，未自动卸载。'

export function receiptPath(sha256: string) {
  if (!/^[a-f0-9]{64}$/.test(sha256)) throw new Error(changed)
  return '.agents/.harnessgrad-' + sha256 + '.json'
}

// Pin each parent when accessing a path. A replaced directory or a
// project-provided link cannot redirect writes into the user's home.
function at<T>(root: string, relative: string, apply: (path: string) => T) {
  const parts = relative.split('/')
  const name = parts.pop()!
  const flags = constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_RDONLY
  let fd = openSync(root, flags)
  try {
    for (const part of parts) {
      const child = openSync(join('/proc/self/fd', String(fd), part), flags)
      closeSync(fd)
      fd = child
    }
    return apply(join('/proc/self/fd', String(fd), name))
  } finally {
    closeSync(fd)
  }
}

function read(path: string, size: number, consume?: (fd: number) => void) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > size || stat.uid !== process.getuid?.())
      throw new Error(changed)
    if (consume) consume(fd)
    return { bytes: consume ? Buffer.alloc(0) : readFileSync(fd), mode: stat.mode }
  } finally {
    closeSync(fd)
  }
}

// Construct target paths from the validated components only. No manifest,
// archive or installation receipt can provide arbitrary paths to delete.
type Action = 'install' | 'remove' | 'verify'

// Only project-relative paths. Never publish host paths or an unexecuted
// installation plan as a receipt for completed file operations.
export type FileOperation = { files: string[]; rolledBack?: string[]; failedPath?: string; error?: string }

export function applyFiles(
  project: string, bundle: Bundle, action: Action, packages?: ProjectPackages,
  installedPaths?: string[], operation?: FileOperation,
) {
  const staging = packages?.lock.components.some(c => c.packages.length) && action === 'install' ? mkdtempSync(join(tmpdir(), 'hg-python-')) : undefined
  try {
    return apply(project, bundle, action, packages, staging, installedPaths, operation)
  } finally {
    if (staging) rmSync(staging, { force: true, recursive: true })
  }
}

function apply(
  project: string, bundle: Bundle, action: Action, packages?: ProjectPackages, staging?: string,
  installedPaths?: string[], operation?: FileOperation,
) {
  const root = resolve(project)
  validateBundle(bundle.skills)
  if (process.platform !== 'linux' || realpathSync.native(root) !== root)
    throw new Error('自动安装和移除仅适用于路径无符号链接的 Linux 项目。')
  const receipt = receiptPath(bundle.sha256)
  const files = new Map<string, DeploymentFile>()
  const scripts = new Set<string>()
  const caches = new Set<string>()
  for (const skill of bundle.skills) {
    const dir = '.agents/skills/' + skill.name + '/'
    files.set(dir + 'SKILL.md', skill.markdown)
    // Sibling imports normally write bytecode even when a script is called
    // directly by an absolute interpreter. Reserve empty read-only cache
    // directories instead of guessing which user files it is safe to delete.
    const helpers = Object.keys(skill.files ?? {}).filter(isPythonHelper)
    if (skill.kind !== 'mcp' && helpers.length > 1)
      for (const file of helpers) caches.add(dir + dirname(file) + '/__pycache__')
    for (const [path, body] of Object.entries(skill.files ?? {})) {
      files.set(dir + path, skill.fileEncodings?.[path] ? skillFileBytes(skill, path) : body)
      if (isExecutableScript(path, body)) scripts.add(dir + path)
    }
  }
  if (packages) projectPythonFiles(files, scripts, bundle.skills, packages, staging ? { staging } : {
    read: (path) => at(root, path, file => read(file, buffer.MAX_STRING_LENGTH).bytes.toString()),
  })
  if (bundle.native['AGENTS.md']) files.set('AGENTS.md', bundle.native['AGENTS.md'])
  const config = mcpPaths(bundle.target ?? 'codex').project
  if (bundle.native[config]) files.set(config, bundle.native[config])
  const parents = ['.agents', '.agents/skills', dirname(config)]
  const dirs = new Set<string>()
  for (const path of files.keys())
    for (let dir = dirname(path); dir !== '.'; dir = dirname(dir)) dirs.add(dir)
  for (const cache of caches) {
    if (dirs.has(cache) || files.has(cache)) throw new Error('组件文件与 Python 缓存目录冲突。')
    dirs.add(cache)
  }
  const ordered = [...dirs].sort()
  const marker = (created: string[]) => JSON.stringify({ format: 1, sha256: bundle.sha256, created }) + '\n'
  const created: string[] = []
  const written: string[] = []
  function write(path: string, text: DeploymentFile) {
    if (operation) operation.failedPath = path
    at(root, path, (target) => {
      const fd = openSync(target, 'wx', typeof text === 'string' ? 0o600 : 0o400)
      written.push(path)
      operation?.files.push(path)
      try {
        if (typeof text !== 'function') writeFileSync(fd, text)
        else text(fd)
        // Grant execute permission only after a complete exclusive write.
        // Never chmod an existing file or follow a replacement by name.
        if (scripts.has(path)) fchmodSync(fd, 0o500)
      } finally {
        closeSync(fd)
      }
    })
  }
  if (installedPaths && action !== 'remove') {
    for (const path of files.keys()) installedPaths.push(path)
    installedPaths.push(receipt)
    for (const cache of caches) installedPaths.push(cache + '/')
  }
  if (action === 'install') {
    try {
      for (const dir of ordered) {
        if (operation) operation.failedPath = dir + '/'
        at(root, dir, (path) => {
          if (parents.includes(dir) && lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) return
          mkdirSync(path, { mode: caches.has(dir) ? 0o500 : 0o700 })
          created.push(dir)
          operation?.files.push(dir + '/')
        })
      }
      for (const [path, text] of files) write(path, text)
      write(receipt, marker(created))
      if (operation) delete operation.failedPath
    } catch (error) {
      if (operation) operation.error = (error as NodeJS.ErrnoException)?.code
      // Only attempt to undo this invocation's exclusive creations.
      for (const path of written.reverse()) {
        try {
          at(root, path, unlinkSync)
          if (operation) (operation.rolledBack ??= []).push(path)
        } catch {
          /* The user may have changed the project. */
        }
      }
      for (const dir of created.reverse()) {
        try {
          at(root, dir, rmdirSync)
          if (operation) (operation.rolledBack ??= []).push(dir + '/')
        } catch {
          /* Never delete a nonempty directory. */
        }
      }
      throw new Error('安装失败，请检查目录权限、同名文件和旧的安装回执。')
    }
    return []
  }
  const permissions: { path: string; missing: boolean }[] = []
  try {
    if (operation) operation.failedPath = receipt
    const stored = at(root, receipt, (path) => read(path, Buffer.byteLength(marker(ordered)))).bytes.toString()
    const listed = JSON.parse(stored).created
    if (!Array.isArray(listed)) throw new Error(changed)
    for (const dir of ordered) {
      if (!parents.includes(dir) || listed.includes(dir)) created.push(dir)
      if (parents.includes(dir)) continue
      if (operation) operation.failedPath = dir + '/'
      at(root, dir, (path) => {
        const stat = lstatSync(path)
        if (!stat.isDirectory() || (caches.has(dir) &&
          ((stat.mode & 0o777) !== 0o500 || stat.uid !== process.getuid?.()))) throw new Error(changed)
        for (const name of readdirSync(path)) {
          const entry = dir + '/' + name
          if (!files.has(entry) && !dirs.has(entry)) throw new Error(changed)
        }
      })
    }
    if (operation) operation.failedPath = receipt
    if (stored !== marker(created)) throw new Error(changed)
    for (const [path, body] of files) {
      if (operation) operation.failedPath = path
      const { bytes, mode } = at(root, path, (file) => typeof body !== 'function'
        ? read(file, Buffer.byteLength(body)) : read(file, Number.MAX_SAFE_INTEGER, body))
      if (typeof body !== 'function' && !bytes.equals(Buffer.from(body))) throw new Error(changed)
      const expected = scripts.has(path) ? 0o100 : 0
      if ((mode & 0o111) !== expected)
        permissions.push({ path, missing: !!expected && !(mode & 0o100) })
    }
    if (operation) delete operation.failedPath
  } catch (error) {
    if (operation) operation.error = (error as NodeJS.ErrnoException)?.code
    throw new Error(changed)
  }
  if (action === 'verify') return permissions
  // Remove native activation files before the components they reference.
  for (const path of [...files.keys()].reverse().concat(receipt)) {
    if (operation) operation.failedPath = path
    at(root, path, unlinkSync)
    operation?.files.push(path)
  }
  for (const dir of created.reverse()) {
    if (operation) operation.failedPath = dir + '/'
    try {
      at(root, dir, rmdirSync)
      operation?.files.push(dir + '/')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOTEMPTY') throw error
    }
  }
  if (operation) delete operation.failedPath
  return []
}
