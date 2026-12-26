import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import type { Harness, Skill } from '../contract.ts'
import { isExecutableScript, validateBundle } from './bundle-files.ts'
import { mcpPaths } from './harness.ts'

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

function read(path: string, size: number) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > size || stat.uid !== process.getuid?.())
      throw new Error(changed)
    return { bytes: readFileSync(fd), mode: stat.mode }
  } finally {
    closeSync(fd)
  }
}

// Construct target paths from the validated components only. No manifest,
// archive or installation receipt can provide arbitrary paths to delete.
export function applyFiles(project: string, bundle: Bundle, action: 'install' | 'remove' | 'verify') {
  const root = resolve(project)
  validateBundle(bundle.skills)
  if (process.platform !== 'linux' || realpathSync.native(root) !== root)
    throw new Error('自动安装和移除仅适用于路径无符号链接的 Linux 项目。')
  const receipt = receiptPath(bundle.sha256)
  const files = new Map<string, string>()
  const scripts = new Set<string>()
  for (const skill of bundle.skills) {
    const dir = '.agents/skills/' + skill.name + '/'
    files.set(dir + 'SKILL.md', skill.markdown)
    for (const [path, body] of Object.entries(skill.files ?? {})) {
      files.set(dir + path, body)
      if (isExecutableScript(path, body)) scripts.add(dir + path)
    }
  }
  if (bundle.native['AGENTS.md']) files.set('AGENTS.md', bundle.native['AGENTS.md'])
  const config = mcpPaths(bundle.target ?? 'codex').project
  if (bundle.native[config]) files.set(config, bundle.native[config])
  const parents = ['.agents', '.agents/skills', dirname(config)]
  const dirs = new Set<string>()
  for (const path of files.keys())
    for (let dir = dirname(path); dir !== '.'; dir = dirname(dir)) dirs.add(dir)
  const ordered = [...dirs].sort()
  const marker = (created: string[]) => JSON.stringify({ format: 1, sha256: bundle.sha256, created }) + '\n'
  const created: string[] = []
  const written: string[] = []
  function write(path: string, text: string) {
    at(root, path, (target) => {
      const fd = openSync(target, 'wx', 0o600)
      written.push(path)
      try {
        writeFileSync(fd, text)
        // Grant execute permission only after a complete exclusive write.
        // Never chmod an existing file or follow a replacement by name.
        if (scripts.has(path)) fchmodSync(fd, 0o500)
      } finally {
        closeSync(fd)
      }
    })
  }
  if (action === 'install') {
    try {
      for (const dir of ordered) {
        at(root, dir, (path) => {
          if (parents.includes(dir) && lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) return
          mkdirSync(path, { mode: 0o700 })
          created.push(dir)
        })
      }
      for (const [path, text] of files) write(path, text)
      write(receipt, marker(created))
    } catch {
      // Only attempt to undo this invocation's exclusive creations.
      for (const path of written.reverse()) {
        try {
          at(root, path, unlinkSync)
        } catch {
          /* The user may have changed the project. */
        }
      }
      for (const dir of created.reverse()) {
        try {
          at(root, dir, rmdirSync)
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
    const stored = at(root, receipt, (path) => read(path, Buffer.byteLength(marker(ordered)))).bytes.toString()
    const listed = JSON.parse(stored).created
    if (!Array.isArray(listed)) throw new Error(changed)
    for (const dir of ordered) {
      if (!parents.includes(dir) || listed.includes(dir)) created.push(dir)
      if (parents.includes(dir)) continue
      at(root, dir, (path) => {
        if (!lstatSync(path).isDirectory()) throw new Error(changed)
        for (const name of readdirSync(path)) {
          const entry = dir + '/' + name
          if (!files.has(entry) && !dirs.has(entry)) throw new Error(changed)
        }
      })
    }
    if (stored !== marker(created)) throw new Error(changed)
    for (const [path, body] of files) {
      const { bytes, mode } = at(root, path, (file) => read(file, Buffer.byteLength(body)))
      if (!bytes.equals(Buffer.from(body))) throw new Error(changed)
      const expected = scripts.has(path) ? 0o100 : 0
      if ((mode & 0o111) !== expected)
        permissions.push({ path, missing: !!expected && !(mode & 0o100) })
    }
  } catch {
    throw new Error(changed)
  }
  if (action === 'verify') return permissions
  // Remove native activation files before the components they reference.
  for (const path of [...files.keys()].reverse()) at(root, path, unlinkSync)
  at(root, receipt, unlinkSync)
  for (const dir of created.reverse()) {
    try {
      at(root, dir, rmdirSync)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOTEMPTY') throw error
    }
  }
  return []
}
