import { createHash } from 'node:crypto'
import {
  closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readSync,
  realpathSync, writeSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { researchSecret } from '../research-privacy.ts'
import { customizationHome } from '../state-paths.ts'

export class RuntimeIssue extends Error {}

export function requireRuntime(value: unknown, reason: string): asserts value {
  if (!value) throw new RuntimeIssue(reason)
}

// Only these relative names may be turned into public entry points or
// dependency paths. No hidden metadata, platform separators or shell syntax.
export function portablePath(value: unknown): value is string {
  return typeof value === 'string' && value.split('/').every(name =>
    /^[a-zA-Z0-9_@][a-zA-Z0-9_.@+-]*$/.test(name) &&
    !/^(?:__proto__|constructor|prototype|__pycache__|credentials?|id_rsa|id_ed25519|(?:private|hidden)[-_]tests?)(?:\.|$)|\.(?:key|pem|p12|pyc)$/i.test(name)) &&
    publicText(value)
}

export function checksum(bytes: string | Uint8Array) {
  return createHash('sha256').update(bytes).digest('hex')
}

const unsafe = '运行时来源不可用。请检查专用目录、文件名、权限和链接。'
const sensitive = '运行时含有受保护内容，请重新准备仅供答题者使用的文件。'

export function publicText(value: string) {
  return !researchSecret(value) &&
    !/\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA)[a-z0-9_-]{8,}/i.test(value) &&
    !/(?:^|[\s"'=])(?:file:\/\/|\/(?:home|root|tmp|mnt|var|run|opt|srv|Users)\/)|-----BEGIN [A-Z ]*PRIVATE KEY-----|\bBearer\s+\S+|\b(?:api[_-]?key|access[_-]?token|password)["']?\s*[:=]\s*["']?[^\s"']+/i.test(value)
}

// The archive verifier can check the same tree layout directly in memory.
export function resourceHash() {
  const hash = createHash('sha256')
  let files = 0
  let bytes = 0
  return {
    directory(path: string) {
      hash.update(JSON.stringify([path, 'directory']))
    },
    file(path: string, executable: boolean, digest: string, size: number) {
      hash.update(JSON.stringify([path, 'file', executable, digest]))
      files++
      bytes += size
    },
    finish(directory: boolean) {
      requireRuntime(files > 0, '运行时目录为空。')
      return { sha256: hash.digest('hex'), directory, files, bytes }
    },
  }
}

type Capture = (path: string, bytes?: Uint8Array, executable?: boolean) => void

// A private, operator-curated distribution is the trust boundary. Inspect
// and copy the same bytes through a single open descriptor. Never mount the
// mutable source directory, including when a program needs a whole tree.
export function runtimeTree(source: string, destination?: string, capture?: Capture) {
  const hash = resourceHash()
  const buffer = Buffer.allocUnsafe(128 * 1024)
  let captured = 0
  const visit = (path: string) => {
    const input = path ? join(source, path) : source
    const output = destination && (path ? join(destination, path) : destination)
    const info = lstatSync(input)
    requireRuntime(!(info.mode & 0o7002) && realpathSync.native(input) === input, unsafe)
    if (info.isDirectory()) {
      hash.directory(path)
      capture?.(path)
      if (output) mkdirSync(output, { mode: 0o700 })
      for (const name of readdirSync(input).sort()) {
        requireRuntime(portablePath(name), unsafe)
        visit(path ? path + '/' + name : name)
      }
      return
    }
    requireRuntime(info.isFile() && info.nlink === 1, unsafe)
    const fd = openSync(input, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW)
    let target: number | undefined
    try {
      const stat = fstatSync(fd)
      requireRuntime(stat.isFile() && stat.nlink === 1 && stat.ino === info.ino &&
        stat.dev === info.dev && stat.mode === info.mode && realpathSync.native('/proc/self/fd/' + fd) === input, unsafe)
      const executable = !!(stat.mode & 0o111)
      if (output) target = openSync(output, 'wx', executable ? 0o500 : 0o400)
      const content = createHash('sha256')
      const chunks: Buffer[] = []
      let size = 0
      let length: number
      let tail = ''
      const decoder = new StringDecoder('utf8')
      while ((length = readSync(fd, buffer))) {
        const chunk = buffer.subarray(0, length)
        content.update(chunk)
        size += length
        if (capture) {
          captured += length
          requireRuntime(captured < 2 ** 31, '运行时超出完整交付包读取上限。')
          chunks.push(Buffer.from(chunk))
        }
        // Scan readable strings inside binaries too, across chunk boundaries.
        const inspect = tail + decoder.write(chunk).replaceAll('\0', ' ')
        requireRuntime(publicText(inspect) && !inspect.includes(source), sensitive)
        tail = inspect.slice(-8192)
        if (target !== undefined) {
          let offset = 0
          while (offset < length) offset += writeSync(target, chunk, offset, length - offset)
        }
      }
      hash.file(path, executable, content.digest('hex'), size)
      capture?.(path, Buffer.concat(chunks), executable)
    } finally {
      closeSync(fd)
      if (target !== undefined) closeSync(target)
    }
  }
  try {
    const registry = process.env.HG_CUSTOMIZATION_ENVIRONMENTS
    requireRuntime(process.platform === 'linux' && isAbsolute(source) && dirname(source) !== '/' &&
      portablePath(basename(source)) && registry !== source && !registry?.startsWith(source + '/') &&
      !/^\/(?:proc|dev|sys|etc|run)(?:\/|$)/.test(source) &&
      ![homedir(), process.cwd(), customizationHome()].some(root => root === source || root.startsWith(source + '/')) &&
      !source.startsWith(customizationHome() + '/') &&
      !destination?.startsWith(source + '/'), unsafe)
    const directory = lstatSync(source).isDirectory()
    visit('')
    return hash.finish(directory)
  } catch (error) {
    if (error instanceof RuntimeIssue) throw error
    throw new RuntimeIssue(unsafe)
  }
}
