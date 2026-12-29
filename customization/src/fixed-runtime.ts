import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  accessSync,
  closeSync,
  constants,
  lstatSync,
  openSync,
  readFileSync,
  readlinkSync,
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

export function nativeVersion(launcher: string, sandbox: string[], command: string | readonly string[]) {
  return execFileSync(launcher, [
    ...sandbox, '--tmpfs', '/tmp', '--tmpfs', '/home', '--dir', '/home/actor',
    '--remount-ro', '/', '--', ...(typeof command === 'string' ? [command] : command), '--version',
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
  // The complete DeepSeek npm tree is checked separately by deepseekPayload.
  if (name === 'deepseek-harness') files.push(['node', deepseekPaths(bin).node])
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
  if (name === 'deepseek-harness') return deepseekPayload(bin).sha256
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

export const deepseekEntry = 'node_modules/@deepseek-ai/dsh/lib/bin.js'
// The actor relies on the CLI's tools.guard hook, sandbox runner
// arguments and completion events. Verify those before admitting another.
export const deepseekProtocolVersions: readonly string[] = ['0.3.0-rc.3', '0.3.0-rc.4', '0.3.0-rc.5']
const deepseekName = 'deepseek-harness'

function requireDsh(ok: unknown): asserts ok {
  if (!ok) throw new Error('DeepSeek Harness 固定安装与运行时回执不符。')
}

// Only the release's conventional layout can provide mounts. An absolute
// path in an older Python adapter receipt is never used for filesystem I/O.
export function deepseekPaths(bin: string) {
  requireDsh(arch === 'x86_64' && isAbsolute(bin) && bin.endsWith('/package/' + deepseekEntry))
  const pkg = bin.slice(0, -deepseekEntry.length - 1)
  const base = dirname(dirname(pkg))
  const store = dirname(dirname(base))
  const info = receipt(join(base, arch, 'runtime.json'))
  const { instance: id, version, node_version: nodeVersion } = info
  requireDsh(info.name === deepseekName && info.mode === 'fixed' && info.verified === true &&
    info.base === 'release' && (info.schema === 1 || info.schema === 2) &&
    typeof version === 'string' && deepseekProtocolVersions.includes(version) &&
    join(store, deepseekName, version) === base &&
    typeof id === 'string' && instance.test(id) && join(base, id, 'package') === pkg &&
    info.entrypoint === id + '/package/' + deepseekEntry &&
    typeof nodeVersion === 'string' && /^\d+\.\d+\.\d+$/.test(nodeVersion) &&
    typeof info.npm_version === 'string' && /^\d+\.\d+\.\d+$/.test(info.npm_version))
  const nodeDist = 'node-v' + nodeVersion + '-linux-x64'
  const nodeRoot = join(store, nodeDist)
  return { base, pkg, nodeRoot, node: join(nodeRoot, 'bin/node'), nodeDist, nodeVersion, info, version, id }
}

type NpmEntry = {
  path: string
  mode: number
  kind: 'directory' | 'file' | 'symlink'
  value: string | null
}

// Match tools/harness_setup/portable.py, including the root ".", directory
// modes, internal link text and Python's ensure_ascii JSON serialization.
function canonical(value: unknown) {
  return JSON.stringify(value).replace(/[\u007f-\uffff]/g,
    c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'))
}

type NpmTree = { rows: readonly NpmEntry[]; sha256: string; unchanged: () => boolean }
const npmTrees = new Map<string, NpmTree>()

function npmTree(root: string) {
  requireDsh(realpathSync.native(root) === root && lstatSync(root).isDirectory())
  const cached = npmTrees.get(root)
  if (cached?.unchanged()) return cached
  const rows: NpmEntry[] = []
  // Keep a stat record for every path, including directories. Replacing a
  // child, changing its mode or adding a new dependency invalidates the tree.
  const observed: { file: string; mode: number; dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint }[] = []
  const hash = createHash('sha256')
  function scan(path: string) {
    const file = join(root, path)
    const stat = lstatSync(file, { bigint: true })
    const mode = Number(stat.mode)
    const { dev, ino, size, mtimeNs, ctimeNs } = stat
    observed.push({ file, mode, dev, ino, size, mtimeNs, ctimeNs })
    let kind: NpmEntry['kind']
    let value: string | null
    if (stat.isDirectory()) {
      kind = 'directory'
      value = null
    } else if (stat.isFile()) {
      kind = 'file'
      if (size <= 65536n) {
        const fd = openSync(file, constants.O_NOFOLLOW | constants.O_RDONLY)
        try {
          value = createHash('sha256').update(readFileSync(fd)).digest('hex')
        } finally {
          closeSync(fd)
        }
      } else value = digest(file)
    } else {
      requireDsh(stat.isSymbolicLink())
      kind = 'symlink'
      value = readlinkSync(file)
      // The sandbox and standalone ZIP have different parent directories.
      // A relative link must stay inside the package at every component.
      requireDsh(!isAbsolute(value))
      let depth = path.split('/').length - 1
      for (const part of value.split('/')) {
        if (part === '..') requireDsh(--depth >= 0)
        else if (part && part !== '.') depth++
      }
      const target = realpathSync.native(file)
      requireDsh(target.startsWith(root + '/') && statSync(target).isFile())
    }
    rows.push(Object.freeze({ path, mode, kind, value }))
    hash.update(canonical([path, mode, value]) + '\n')
    if (kind === 'directory') {
      for (const name of readdirSync(file).sort()) {
        requireDsh(name !== '.git' && !/[\\\r\n]/.test(name))
        scan(join(path, name))
      }
    }
  }
  scan('.')
  const unchanged = () => observed.every(({ file, mode, dev, ino, size, mtimeNs, ctimeNs }) => {
    const stat = lstatSync(file, { bigint: true, throwIfNoEntry: false })
    return stat && Number(stat.mode) === mode && stat.dev === dev && stat.ino === ino && stat.size === size &&
      stat.mtimeNs === mtimeNs && stat.ctimeNs === ctimeNs
  })
  requireDsh(unchanged())
  const tree = { rows: Object.freeze(rows), sha256: hash.digest('hex'), unchanged }
  npmTrees.set(root, tree)
  return tree
}

const checkedLegacy = new Map<string, string>()

// Schema 1 authenticated the complete package and Node distribution with an
// absolute-path inventory. Recreate those names over today's local payloads
// without dereferencing any path supplied by an adapter.
function checkLegacyDsh(
  paths: ReturnType<typeof deepseekPaths>, tree: ReturnType<typeof npmTree>,
) {
  const { base, id, info, nodeDist, version, pkg, nodeRoot } = paths
  const install = receipt(join(base, 'installation.json'))
  for (const key of ['schema', 'instance', 'version', 'lock_sha256', 'package_integrity', 'npm_version', 'node_version'])
    requireDsh(install[key] === info[key])
  const manifest = join(base, id, 'harness/harness.json')
  requireDsh(install.manifest_sha256 === digest(manifest))
  const seed = receipt(manifest)
  const record = seed._dsh_runtime
  requireDsh(seed.name === deepseekName && object(record) && record.version === version &&
    record.layout === 'npm' && record.schema === 1 && record.system === 'Linux' && record.machine === arch &&
    record.cacheable === true && typeof record.root === 'string' && isAbsolute(record.root) && object(record.inventory))
  const prefix = dirname(dirname(dirname(dirname(record.root))))
  const origin = join(prefix, deepseekName, version, id, 'package')
  const originalNode = join(prefix, nodeDist)
  const runtimePaths = [origin, join(originalNode, 'bin/node'), originalNode]
  requireDsh(record.root === origin && record.node === runtimePaths[1] && record.cli === join(origin, deepseekEntry) &&
    canonical(record.argv) === canonical([record.node, record.cli]) &&
    canonical(record.runtime_paths) === canonical(runtimePaths) && canonical(seed.runtime_paths) === canonical(runtimePaths))
  const toolchain = npmTree(nodeRoot)
  const key = canonical([install.manifest_sha256, tree.sha256, toolchain.sha256])
  if (checkedLegacy.get(pkg) === key) return
  const rows: [string, number, string, ...unknown[]][] = []
  const counts = { files: 0, directories: 0, symlinks: 0 }
  for (const [root, old, entries] of [[pkg, origin, tree.rows], [nodeRoot, originalNode, toolchain.rows]] as const) {
    for (const { path, mode, kind, value } of entries) {
      const entry: typeof rows[number] = [join(old, path), mode & 0o7777, kind]
      if (kind === 'file') {
        counts.files++
        entry.push(value)
      } else if (kind === 'symlink') {
        counts.symlinks++
        const target = realpathSync.native(join(root, path))
        entry.push(value, join(old, target.slice(root.length + 1)), digest(target))
      } else counts.directories++
      rows.push(entry)
    }
  }
  rows.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
  const inventory = record.inventory
  requireDsh(inventory.files === counts.files && inventory.directories === counts.directories &&
    inventory.symlinks === counts.symlinks && single(inventory.excluded_directories, '.git') &&
    inventory.sha256 === createHash('sha256').update(canonical(rows)).digest('hex'))
  checkedLegacy.set(pkg, key)
}

export function deepseekPayload(bin: string) {
  const paths = deepseekPaths(bin)
  const { pkg, nodeRoot, node, info, version } = paths
  const metadata = receipt(join(pkg, 'node_modules/@deepseek-ai/dsh/package.json'))
  const lock = join(pkg, 'package-lock.json')
  requireDsh(metadata.name === '@deepseek-ai/dsh' && metadata.version === version &&
    object(metadata.bin) && metadata.bin.dsh === 'lib/bin.js' &&
    info.launcher_sha256 === info.sha256 && digest(bin) === info.sha256 && digest(lock) === info.lock_sha256)
  const packages = receipt(lock).packages
  const installed = object(packages) && packages['node_modules/@deepseek-ai/dsh']
  requireDsh(object(installed) && installed.version === version && installed.integrity === info.package_integrity &&
    typeof installed.integrity === 'string' && /^sha512-[A-Za-z0-9+/]{86}==$/.test(installed.integrity))
  const toolchain = receipt(join(nodeRoot, '.harnessgrad-node.json'))
  const nodeIdentity = executable(node, true)
  const nodeSha256 = digest(node, nodeIdentity)
  requireDsh(toolchain.node_sha256 === nodeSha256 && typeof toolchain.archive_sha256 === 'string' &&
    checksum.test(toolchain.archive_sha256) && toolchain.npm_sha256 === digest(join(nodeRoot, 'lib/node_modules/npm/bin/npm-cli.js')))
  const tree = npmTree(pkg)
  if (info.schema === 1) checkLegacyDsh(paths, tree)
  else requireDsh(info.platform === 'linux' && info.arch === arch && info.payload_sha256 === tree.sha256)
  const sha256 = createHash('sha256').update(canonical([
    deepseekName, version, deepseekEntry, tree.sha256, nodeIdentity.mode, nodeSha256,
  ])).digest('hex')
  return { pkg, node, nodeSha256, sha256, entries: tree.rows }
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
  const npm = name === 'codex' || name === 'deepseek-harness'
  const base = npm ? dir : native
  const suffix = {
    'deepseek-harness': 'package/' + deepseekEntry,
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
      (info.base === undefined ? 'arch' : info.base) !== (npm ? 'release' : 'arch') ||
      typeof info.sha256 !== 'string' || !checksum.test(info.sha256) ||
      typeof entry !== 'string'
    ) return
    const id = entry.split('/')[0]
    if (!instance.test(id) || entry !== id + '/' + suffix ||
        (info.instance !== undefined && info.instance !== id)) return
    if (name === 'deepseek-harness') {
      if (machine !== 'x86_64' || info.instance !== id) return
      return { bin: join(base, entry), sha256: info.sha256 }
    }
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

  if (name === 'deepseek-harness') return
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
    runtime.name === 'deepseek-harness' ? deepseekPayload(bin).sha256 : undefined,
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
