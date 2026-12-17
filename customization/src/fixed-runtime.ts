import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  accessSync,
  closeSync,
  constants,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  realpathSync,
  statSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import type { Harness } from './harness.ts'

type Installation = { bin: string; version: string }
type Selection = { bin: string; sha256?: string }
type Runtime = {
  name: Harness
  launcher: (bin: string) => string
  probe: (bin: string, launcher: string) => string | undefined
  preferred?: string
}

const release = /^\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9.+-]+)?$/
const instance = /^install-[a-zA-Z0-9_-]+$/
const checksum = /^[a-f0-9]{64}$/
const arch = process.arch === 'arm64' ? 'aarch64' : process.arch === 'x64' ? 'x86_64' : undefined

export function nativeSandbox() {
  return [
    '--unshare-user', '--unshare-net', '--unshare-pid', '--unshare-ipc', '--unshare-uts',
    '--cap-drop', 'ALL', '--new-session', '--die-with-parent', '--clearenv',
    '--proc', '/proc', '--dev', '/dev', '--ro-bind', '/usr/lib', '/usr/lib',
    '--ro-bind', '/usr/lib64', '/usr/lib64', '--symlink', 'usr/lib', '/lib',
    '--symlink', 'usr/lib64', '/lib64', '--symlink', '../bin', '/usr/bin',
    '--setenv', 'PATH', '/bin', '--setenv', 'SHELL', '/bin/bash',
    '--setenv', 'HOME', '/home/actor', '--setenv', 'LANG', 'C.UTF-8',
  ]
}

export function nativeProjectFiles(root: string, instructions?: string) {
  return instructions ? ['--ro-bind', join(root, 'AGENTS.md'), '/work/AGENTS.md'] : []
}

export function nativeVersion(launcher: string, sandbox: string[], command: string) {
  return execFileSync(launcher, [
    ...sandbox, '--tmpfs', '/tmp', '--tmpfs', '/home', '--dir', '/home/actor',
    '--remount-ro', '/', '--', command, '--version',
  ], { env: {}, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 30_000, killSignal: 'SIGKILL' }).trim()
}

function storeDirectory(name: Harness) {
  const data = process.env.XDG_DATA_HOME || join(homedir(), '.local/share')
  const root = process.env.HG_HARNESS_INSTALL_ROOT ||
    process.env.HG_CONSOLE_HARNESS_INSTALL_ROOT || join(data, 'harnessgrad/base-harnesses')
  if (!isAbsolute(root)) throw new Error('安装目录需要绝对路径。')
  // The configured data root may be on a separate disk. Nothing below the
  // store root may redirect an installation to another release or checkout.
  return join(realpathSync.native(root), name)
}

function receipt(path: string): Record<string, unknown> {
  if (!lstatSync(path).isFile() || realpathSync.native(path) !== path)
    throw new Error('安装回执需要普通文件。')
  return JSON.parse(readFileSync(path, 'utf8'))
}

function single(values: unknown, expected: string | number) {
  return Array.isArray(values) && values.length === 1 && values[0] === expected
}

// Only these files enter the native answer sandbox. Derive every path from
// the fixed layout, even when a receipt contains additional runtime profiles.
export function nativeFiles(name: Harness, bin: string) {
  const files: [string, string][] = [['executable', bin]]
  if (name === 'pi') files.push(['package.json', join(dirname(bin), 'package.json')])
  if (name === 'codex') {
    const vendor = dirname(dirname(bin))
    files.push(
      ['code-mode-host', join(vendor, 'bin/codex-code-mode-host')],
      ['rg', join(vendor, 'codex-path/rg')],
      ['bwrap', join(vendor, 'codex-resources/bwrap')],
    )
  }
  return files
}

export function fixedFileDigest(file: string): string {
  return digest(realpathSync.native(file))
}

export function fixedNativeDigest(name: Harness, bin: string): string {
  const files = nativeFiles(name, bin).map(([role, path]) => {
    const file = name === 'codex' && bin === process.env.HG_CODEX_BIN ? realpathSync.native(path) : path
    const snapshot = identity(file, true)
    return [role, snapshot.mode, digest(file, snapshot)]
  })
  return createHash('sha256').update(JSON.stringify(files)).digest('hex')
}

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function validProfile(
  name: Harness, base: string, entry: string, info: Record<string, unknown>,
) {
  const profile = object(info.profiles) && info.profiles.native
  if (!object(profile) || profile.entrypoint !== entry || !Array.isArray(profile.files)) return false
  const expected = new Map(nativeFiles(name, entry))
  if (profile.files.length !== expected.size) return false
  for (const file of profile.files) {
    if (!object(file) || typeof file.role !== 'string' || typeof file.path !== 'string' ||
        expected.get(file.role) !== file.path) return false
    expected.delete(file.role)
    const path = join(base, file.path)
    const snapshot = identity(path, true)
    if (file.mode !== snapshot.mode || file.sha256 !== digest(path, snapshot) ||
        (file.role === 'executable' && file.sha256 !== info.sha256)) return false
  }
  return true
}

function piPackage(bin: string, version: string) {
  const pkg = receipt(join(dirname(bin), 'package.json'))
  return pkg.name === '@earendil-works/pi-coding-agent' && pkg.version === version
}

// Pi's original receipt authenticates the whole distribution. Reproduce the
// installer's sorted path inventory once per change to the two mounted files.
const piInventories = new Map<string, { key: string; sha256: string }>()
function piInventory(root: string) {
  const key = JSON.stringify([identity(join(root, 'pi'), true), identity(join(root, 'package.json'), true)])
  const saved = piInventories.get(root)
  if (saved?.key === key) return saved.sha256
  const entries: [string, string, number, string | null][] = []
  function scan(dir: string) {
    for (const name of readdirSync(join(root, dir)).sort()) {
      const path = join(dir, name)
      const file = join(root, path)
      const stat = lstatSync(file)
      if (stat.isDirectory()) {
        entries.push([path, 'directory', stat.mode & 0o7777, null])
        scan(path)
      } else if (stat.isFile()) entries.push([path, 'file', stat.mode & 0o7777, digest(file)])
      else throw new Error('Pi 安装目录包含链接或非常规文件。')
    }
  }
  scan('')
  const json = JSON.stringify(entries).replace(/[\u007f-\uffff]/g,
    (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'))
  const sha256 = createHash('sha256').update(json).digest('hex')
  piInventories.set(root, { key, sha256 })
  return sha256
}

// A legacy native receipt points at the adapter manifest. Use it only as
// integrity metadata, with all paths derived from the store's fixed layout.
function nativeInstallation(
  name: 'pi' | 'opencode', version: string, bin: string, info: Record<string, unknown>, sha256?: string,
) {
  const payload = name === 'pi' ? dirname(bin) : bin
  if (name === 'pi' && !piPackage(bin, version)) return
  let binding = info.runtime
  if (!sha256) {
    const seed = info.seed === undefined ? 'harness' : info.seed
    if (typeof seed !== 'string' || !/^harness(?:-[a-f0-9]{64})?$/.test(seed)) return
    const path = join(dirname(payload), seed, 'harness.json')
    if (typeof info.manifest_sha256 !== 'string' || digest(path) !== info.manifest_sha256) return
    const manifest = receipt(path)
    if (manifest.name !== name || !single(manifest.runtime_paths, payload) || '_opencode_source' in manifest)
      return
    binding = manifest['_' + name + '_runtime']
  } else if (binding === undefined && info.archive_sha256 === undefined) {
    return { bin, sha256 }
  }
  if (!binding || typeof binding !== 'object') return
  const runtime = binding as Record<string, unknown>
  if (
    runtime.version !== version || !single(runtime.argv, bin) || !single(runtime.runtime_paths, payload) ||
    typeof info.archive_sha256 !== 'string' || !checksum.test(info.archive_sha256) ||
    runtime.archive_sha256 !== info.archive_sha256
  ) return
  if (name === 'pi') {
    if (runtime.schema !== 1 || runtime.architecture !== arch ||
        (runtime.verified !== undefined && runtime.verified !== true) ||
        runtime.inventory_sha256 !== piInventory(payload)) return
  } else {
    const hashes = runtime.sha256
    if (runtime.schema !== 4 || runtime.verified !== true ||
        !single(runtime.modes, statSync(bin).mode & 0o7777) ||
        !Array.isArray(hashes) || hashes.length !== 1 || typeof hashes[0] !== 'string' ||
        !checksum.test(hashes[0]) || (sha256 && hashes[0] !== sha256)) return
    sha256 = hashes[0]
  }
  return { bin, sha256 }
}

function installed(name: Harness, store: string, version: string, machine: string): Selection | undefined {
  if (name === 'opencode' && (machine !== 'x86_64' || !/^2\.\d+\.\d+$/.test(version))) return
  const dir = join(store, version)
  const native = join(dir, machine)
  const base = name === 'codex' ? dir : native
  const suffix = {
    pi: 'pi/pi',
    opencode: 'opencode',
    codex: `package/node_modules/@openai/codex-linux-${process.arch}/vendor/${machine}-unknown-linux-musl/bin/codex`,
  }[name]
  const record = join(native, 'runtime.json')
  if (lstatSync(native, { throwIfNoEntry: false })?.isSymbolicLink()) return
  // A malformed or dangling runtime record must never reactivate a legacy
  // installation. Only its absence permits looking up the old active instance.
  if (lstatSync(record, { throwIfNoEntry: false })) {
    const info = receipt(record)
    const entry = info.entrypoint
    if (
      (info.schema !== 1 && info.schema !== 2) || info.name !== name || info.version !== version ||
      info.mode !== 'fixed' || info.verified !== true ||
      (info.base === undefined ? 'arch' : info.base) !== (name === 'codex' ? 'release' : 'arch') ||
      typeof info.sha256 !== 'string' || !checksum.test(info.sha256) ||
      typeof entry !== 'string'
    ) return
    const id = entry.split('/')[0]
    if (!instance.test(id) || entry !== id + '/' + suffix ||
        (info.instance !== undefined && info.instance !== id)) return
    if (info.schema === 2) {
      if (info.instance !== id || info.platform !== 'linux' || info.arch !== machine ||
          typeof info.payload_sha256 !== 'string' || !checksum.test(info.payload_sha256) ||
          !validProfile(name, base, entry, info)) return
      if (name !== 'codex') {
        const bin = join(base, entry)
        if ('runtime' in info || typeof info.archive_sha256 !== 'string' || !checksum.test(info.archive_sha256)) return
        if (name === 'pi' && (typeof info.inventory_sha256 !== 'string' ||
            !checksum.test(info.inventory_sha256) || !piPackage(bin, version))) return
        return { bin, sha256: info.sha256 }
      }
    } else if (name !== 'codex') {
      return nativeInstallation(name, version, join(base, entry), info, info.sha256)
    }
    for (const [expected, path] of [
      [info.lock_sha256, 'package-lock.json'],
      [info.launcher_sha256, 'node_modules/@openai/codex/bin/codex.js'],
    ] as const) {
      if (expected === undefined) continue
      if (info.instance !== id || typeof expected !== 'string' ||
          digest(join(base, id, 'package', path)) !== expected) return
    }
    return { bin: join(base, entry), sha256: info.sha256 }
  }

  const info = receipt(join(base, 'installation.json'))
  if (
    info.schema !== 1 || typeof info.instance !== 'string' || !instance.test(info.instance) ||
    ((name === 'codex' || info.version !== undefined) && info.version !== version) ||
    (info.mode !== undefined && info.mode !== 'fixed') ||
    (info.verified !== undefined && info.verified !== true)
  ) return
  const bin = join(base, info.instance, suffix)
  return name === 'codex' ? { bin } : nativeInstallation(name, version, bin, info)
}

function identity(file: string, managed: boolean) {
  if (managed && realpathSync.native(file) !== file) throw new Error('安装文件不能是链接。')
  const stat = statSync(file, { bigint: true })
  if (!stat.isFile()) throw new Error('底座文件类型错误。')
  // Back-to-back writes of equal length can share filesystem timestamps.
  // Compare the bytes of small metadata and launcher files on every lookup.
  const key = [file, stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':')
  const sha256 = stat.size <= 65536n ? createHash('sha256').update(readFileSync(file)).digest('hex') : undefined
  return { key, sha256, mode: Number(stat.mode & 0o7777n) }
}

function executable(file: string, managed: boolean) {
  accessSync(file, constants.X_OK)
  return identity(file, managed)
}

// Re-read the small receipts on every selection, but stream a large native
// binary only when its filesystem identity changes.
const hashes = new Map<string, { identity: string; sha256: string }>()
function digest(file: string, snapshot = identity(file, true)) {
  if (snapshot.sha256) return snapshot.sha256
  const { key } = snapshot
  const saved = hashes.get(file)
  if (saved?.identity === key) return saved.sha256
  const hash = createHash('sha256')
  const chunk = Buffer.allocUnsafe(1024 * 1024)
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    let size
    while ((size = readSync(fd, chunk))) hash.update(chunk.subarray(0, size))
  } finally {
    closeSync(fd)
  }
  const sha256 = hash.digest('hex')
  if (identity(file, true).key !== key) throw new Error('校验期间底座文件已变化。')
  hashes.set(file, { identity: key, sha256 })
  return sha256
}

const probes = new Map<string, { identity: string; version: string }>()
function identify(runtime: Runtime, bin: string, managed: boolean, sha256?: string) {
  const binary = executable(bin, managed)
  if (sha256 && digest(bin, binary) !== sha256) return
  const launcher = runtime.launcher(bin)
  const helpers = nativeFiles(runtime.name, bin).slice(1)
  const key = JSON.stringify([
    runtime.name, binary, executable(launcher, false),
    ...helpers.map(([role, file]) => role === 'package.json' ? identity(file, managed) : executable(file, managed)),
  ])
  const saved = probes.get(bin)
  if (saved?.identity === key) return saved.version
  const version = runtime.probe(bin, launcher)
  if (!version || !release.test(version)) return
  probes.set(bin, { identity: key, version })
  return version
}

// Request data can select a discovered version, never supply an executable.
export function fixedInstallations(runtime: Runtime, onlyBin?: string): Installation[] {
  if (process.platform !== 'linux' || !arch) return []
  const result: Installation[] = []
  let store: string | undefined
  let versions: string[] = []
  try {
    store = storeDirectory(runtime.name)
    if (realpathSync.native(store) === store)
      versions = readdirSync(store).sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))
  } catch { /* A manual Codex installation can still be available. */ }
  const bin = runtime.preferred
  let preferred: string | undefined
  if (bin && isAbsolute(bin) && (onlyBin === undefined || onlyBin === bin)) {
    try {
      // A preference inside the store changes ordering, never admission.
      const target = realpathSync.native(bin)
      if (store && (target.startsWith(store + '/') || bin.startsWith(store + '/'))) preferred = target
      else {
        const version = identify(runtime, bin, false)
        if (version) result.push({ bin, version })
      }
    } catch { /* Other installed versions can still be available. */ }
  }
  if (!store) return result
  const manual = result[0]?.version
  for (const version of versions) {
    if (!release.test(version) || version === manual) continue
    if (onlyBin !== undefined && !onlyBin.startsWith(join(store, version) + '/')) continue
    try {
      const selected = installed(runtime.name, store, version, arch)
      if (!selected || (onlyBin !== undefined && selected.bin !== onlyBin)) continue
      if (identify(runtime, selected.bin, true, selected.sha256) === version) {
        const item = { version, bin: selected.bin }
        if (item.bin === preferred) result.unshift(item)
        else result.push(item)
      }
    } catch { /* A broken release must not hide the others. */ }
  }
  return result
}
