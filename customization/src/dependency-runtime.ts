import { pin, DependencyEnvironmentError } from './dependency-pins.ts'
import { execFileSync } from 'node:child_process'
import { lstatSync, realpathSync, statSync } from 'node:fs'
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { isDeepStrictEqual } from 'node:util'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Skill } from '../contract.ts'
import type { DependencyLock, WheelSet } from './project-contract.ts'
import { normalizePackage, validateDependencies } from './import-dependencies.ts'
import { DependencyError, installWheels, type PackageAccess } from './wheel-source.ts'
import { isNodeHelper, isPythonHelper } from './bundle-files.ts'
import { analysisEnvironment } from './analysis-packages.ts'
import { scanDistributions, snapshotPackages, readMetadata, sha256, type PackageFile } from './dependency-files.ts'
import { fixedFileDigest } from './fixed-runtime.ts'
import { customizationHome } from './state-paths.ts'
import { researchSecret } from './research-privacy.ts'

export { DependencyError, type PackageAccess } from './wheel-source.ts'

export { DependencyEnvironmentError }

// A symlink like python3.10 omits the patch release. Probe the chosen host
// interpreter without site hooks, plugin code or the operator's PATH.
let interpreter: { identity: string; version: string } | undefined
export function pythonVersion(path = '/usr/bin/python3') {
  try {
    const { dev, ino, ctimeNs } = statSync(path, { bigint: true })
    const identity = [dev, ino, ctimeNs].join(':')
    if (interpreter?.identity === identity) return interpreter.version
    const output = execFileSync(path, ['-IBS', '--version'], {
      cwd: '/', env: {}, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000,
    })
    const version = /^Python (3\.\d+\.\d+)$/.exec(output.trim())?.[1]
    if (version) interpreter = { identity, version }
    return version
  } catch {
    return undefined
  }
}

const numeric = /^\d+(?:\.\d+)*$/
const digits = (version: string) => version.split('.').map((part) => part.replace(/^0+(?=\d)/, ''))

// Compare release components as decimal strings, including versions too large
// for Number. Pre-releases, markers, URLs and extras need a manual review.
function compare(a: string[], b: string[]) {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const l = a[i] ?? '0'
    const r = b[i] ?? '0'
    if (l !== r) return l.length - r.length || (l < r ? -1 : 1)
  }
  return 0
}

function constraints(spec: string, allowBare = false) {
  const checks: ((value: string[]) => boolean)[] = []
  for (const part of spec.split(',')) {
    const match = /^(==|!=|>=|<=|~=|>|<)?\s*(\d+(?:\.\d+)*)(\.\*)?$/.exec(part.trim())
    if (!match) return
    const [, op, value, wildcard] = match
    const target = digits(value)
    if ((!op && !allowBare) || (wildcard && op !== '==' && op !== '!=') || (op === '~=' && target.length < 2))
      return
    checks.push((actual) => {
      if (!op || wildcard) return (compare(actual.slice(0, target.length), target) === 0) !== (op === '!=')
      const order = compare(actual, target)
      switch (op) {
        case '==':
          return order === 0
        case '!=':
          return order !== 0
        case '>=':
          return order >= 0
        case '<=':
          return order <= 0
        case '>':
          return order > 0
        case '<':
          return order < 0
        default:
          return order >= 0 && compare(actual.slice(0, target.length - 1), target.slice(0, -1)) === 0
      }
    })
  }
  return (version: string) => {
    if (!numeric.test(version)) return false
    const actual = digits(version)
    return checks.every((check) => check(actual))
  }
}

export function matchesVersion(version: string, spec: string): boolean {
  return constraints(spec, true)?.(version) ?? false
}

export function supportedVersionRange(spec: string) {
  return !!constraints(spec, true)
}

export function skillPackages(skill: Pick<Skill, 'runtime' | 'dependencies'>) {
  return [...new Set([...(skill.runtime?.packages ?? []), ...(skill.dependencies?.packages ?? [])].map(normalizePackage))]
}

export function usesPython(skill: Skill) {
  return skill.kind === 'mcp' || !!skill.runtime?.python || !!skill.dependencies?.python.length ||
    !!skill.dependencies?.commands.includes('python3') || !!skillPackages(skill).length ||
    Object.keys(skill.files ?? {}).some(isPythonHelper)
}

export function usesNode(skill: Skill) {
  return !!skill.dependencies?.commands.includes('node') || Object.keys(skill.files ?? {}).some(isNodeHelper)
}

type OnFiles = (skillName: string, files: PackageFile[]) => void

// Only interpreters needed by the components belong in the portable lock.
// The service's own execution environment is pinned separately.
function interpreters(skills: Skill[], executable: string) {
  const runtimes: Pick<DependencyLock, 'python' | 'node'> = {}
  if (skills.some(usesPython)) {
    const version = pythonVersion(executable)
    if (!version) throw new DependencyEnvironmentError('隔离环境无法确认 Python 3 版本。')
    runtimes.python = { entry: 'python3', version, sha256: fixedFileDigest(executable) }
  }
  if (skills.some(usesNode))
    runtimes.node = { version: process.versions.node, sha256: fixedFileDigest(process.execPath) }
  return runtimes
}

function build(
  skills: Skill[], { destination, onFiles, executable = '/usr/bin/python3', wheelDirectory = cachePath }: {
    destination?: string; onFiles?: OnFiles; executable?: string; wheelDirectory?: typeof cachePath
  } = {},
): DependencyLock {
  const runtimes = interpreters(skills, executable)
  const components = skills.map((skill) => {
    const { name, wheels } = skill
    const entries = Object.keys(skill.files ?? {}).filter((key) => isPythonHelper(key) || isNodeHelper(key)).sort()
    const requests = skillPackages(skill)
    if (!requests.length) return { name, entries, packages: [] }
    if (skill.kind === 'mcp') throw new DependencyError('MCP 隔离服务只支持 Python 标准库。')
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) throw new DependencyError('组件名无效。')
    if (!wheels) throw new DependencyError(name + ' 需要 ' + requests.join('、') + '，请先准备运行依赖。')
    checkSet(wheels, requests, executable)
    let snapshot: ReturnType<typeof snapshotPackages>
    try {
      snapshot = snapshotPackages(wheelDirectory(wheels), destination && join(destination, name),
        onFiles && ((files) => onFiles(name, files)))
    } catch {
      throw new DependencyEnvironmentError('无法核对 ' + name + ' 的安装目录，请检查依赖文件、元数据和权限。')
    }
    if (!isDeepStrictEqual(wheels, wheelSet(requests, executable, wheels.source, snapshot)))
      throw new DependencyEnvironmentError(name + ' 的依赖文件已变化，请恢复锁定版本。')
    return { name, entries, packages: snapshot.packages, wheels }
  })
  const conditions = { format: 1, ...runtimes, components }
  return { ...conditions, sha256: sha256(JSON.stringify(conditions)) }
}

// This lock is safe to include in a receipt. Host source paths stay private.
// Package byte hashes are recomputed when staging, even for identical versions.
export function resolveDependencies(skills: Skill[]) {
  return build(skills)
}

// A read-only preflight can reproduce missing wheels from the local mirror.
// Validate existing cache entries in place and never replace damaged ones.
export async function verifyOfflineDependencies(skills: Skill[]) {
  const scratch = new Map<string, string>()
  const roots: string[] = []
  try {
    for (const skill of skills) {
      const lock = skill.wheels
      if (!lock) continue
      const requirements = skillPackages(skill)
      checkSet(lock, requirements, '/usr/bin/python3')
      if (scratch.has(lock.sha256) || lstatSync(cachePath(lock), { throwIfNoEntry: false })) continue
      const root = await mkdtemp(join(tmpdir(), 'hg-preflight-'))
      roots.push(root)
      const { destination } = await installWheels(requirements, '/usr/bin/python3', root, { allowDownload: false }, lock)
      scratch.set(lock.sha256, destination)
    }
    return build(skills, { wheelDirectory: wheels => scratch.get(wheels.sha256) ?? cachePath(wheels) })
  } finally {
    await Promise.all(roots.map(dir => rm(dir, { recursive: true, force: true })))
  }
}

const series = (version: string) => version.split('.').slice(0, 2).join('.')

function pythonSeries(path: string) {
  const version = pythonVersion(path)
  if (!version) throw new DependencyEnvironmentError('无法确认目标 Python 版本。')
  return series(version)
}

function compatiblePython(tested: DependencyLock['python'], version: string) {
  return tested?.entry === 'python3' && /^3\.\d+\.\d+$/.test(tested.version) &&
    /^[a-f0-9]{64}$/.test(tested.sha256) && series(tested.version) === series(version)
}

export function pythonBuildNotice(lock: unknown) {
  const tested = (lock as DependencyLock | undefined)?.python
  if (!tested) return
  const version = pythonVersion()
  if (!version || !compatiblePython(tested, version)) throw new DependencyEnvironmentError('Python 版本与交付要求不符。')
  if (tested.version !== version || tested.sha256 !== fixedFileDigest('/usr/bin/python3'))
    return '本机 Python ' + version + ' 与受测解释器 ' + tested.version + ' 的构建不同。请在本机重新验证实际效果。'
}

// Project installs may use another patch build. Measured trials retain exact pins.
export function compatibleLock(expected: unknown, actual: DependencyLock) {
  if (isDeepStrictEqual(expected, actual)) return true
  const python = (expected as DependencyLock | undefined)?.python
  if (!actual.python || !compatiblePython(python, actual.python.version)) return false
  const { sha256: _, ...conditions } = { ...actual, python }
  return isDeepStrictEqual(expected, { ...conditions, sha256: sha256(JSON.stringify(conditions)) })
}

const wheelPlatform = process.platform + '-' + process.arch
function cache() {
  const root = join(customizationHome(), 'wheel-cache')
  const dir = lstatSync(root, { throwIfNoEntry: false })
  if (dir && (!dir.isDirectory() || dir.mode & 0o077 || dir.uid !== process.getuid?.() || realpathSync(root) !== root))
    throw new DependencyEnvironmentError('wheel 缓存目录必须为当前用户专用的真实目录。')
  return root
}
const cachePath = (lock: WheelSet) => join(cache(), lock.sha256)

function wheelSet(
  requests: string[], python: string, source: WheelSet['source'], { packages, payloadSha256 }: ReturnType<typeof snapshotPackages>,
): WheelSet {
  const data = {
    requests: requests.slice().sort(), platform: wheelPlatform, interpreter: pythonSeries(python), source,
    pins: packages.map(p => p.name + '==' + p.version), payloadSha256,
  }
  return { ...data, sha256: sha256(JSON.stringify([data, packages])) }
}

function checkSet(lock: WheelSet, requests: string[], python?: string) {
  if (!lock || !requests.length || !isDeepStrictEqual(lock.requests, requests.slice().sort()) ||
    typeof lock.sha256 !== 'string' || typeof lock.interpreter !== 'string' || typeof lock.payloadSha256 !== 'string' ||
    !/^[0-9a-f]{64}$/.test(lock.sha256) || !/^3\.\d+$/.test(lock.interpreter) || !/^[0-9a-f]{64}$/.test(lock.payloadSha256) ||
    !['pypi', 'wheelhouse'].includes(lock.source) || !Array.isArray(lock.pins) || !lock.pins.length ||
    !lock.pins.every(pin => typeof pin === 'string' && /^[a-z0-9]+(?:-[a-z0-9]+)*==v?\d[a-z0-9._+!-]*$/i.test(pin)) ||
    (python && (lock.interpreter !== pythonSeries(python) || lock.platform !== wheelPlatform)))
    throw new DependencyEnvironmentError('wheel 锁与声明、解释器或平台不一致。')
}

// An archive never supplies a cache location or an index. Binding permits an
// offline check/removal even before the original package source is available.
export function bindDependencyLock(skills: Skill[], expected: unknown) {
  const lock = expected as DependencyLock | undefined
  if (!Array.isArray(lock?.components)) return
  for (const [i, component] of lock.components.entries()) {
    const skill = skills[i]
    if (!skill || skill.name !== component?.name) throw new DependencyError('交付锁与组件不一致。')
    if (skillPackages(skill).length) skill.dependencyPin = pin(lock, i)
    if (!component.wheels) continue
    checkSet(component.wheels, skillPackages(skill))
    skill.wheels = component.wheels
  }
}

export function hasWheelSet(requests: string[], lock: WheelSet) {
  try {
    checkSet(lock, requests, '/usr/bin/python3')
    const versions = scanDistributions(cachePath(lock))
    return isDeepStrictEqual([...versions.keys()].sort().map(k => k + '==' + versions.get(k)!.version), lock.pins)
  } catch { return false }
}

function cachePointer(requests: string[], python: string) {
  // uv embeds the interpreter path in generated scripts and RECORD. A
  // private cache lookup must distinguish even same-series installations.
  return sha256(JSON.stringify([requests.slice().sort(), python, fixedFileDigest(python), wheelPlatform])) + '.json'
}

function fromCache(skill: Skill, requests: string[], python: string, lock?: WheelSet): Skill | undefined {
  try {
    const cached: WheelSet = lock ?? JSON.parse(readMetadata(cache(), cachePointer(requests, python)).toString())
    checkSet(cached, requests, python)
    if (lstatSync(cachePath(cached), { throwIfNoEntry: false })) {
      const selected = { ...skill, wheels: cached }
      build([selected], { executable: python })
      return selected
    }
  } catch (error) {
    if (lock || (error as NodeJS.ErrnoException).code !== 'ENOENT')
      throw new DependencyError('无法核对已缓存的 wheel 环境，请恢复原锁或明确重新解析。')
  }
}

// A directly requested comparison has no preparation phase. It can select a
// verified local set just like a proposal, without contacting a package index.
export function localReplacement(skill: Skill): Skill {
  const requests = skillPackages(skill)
  if (!requests.length || skill.dependencyPin || skill.wheels)
    return skill
  return fromCache(skill, requests, '/usr/bin/python3') ?? skill
}

function validateRequests(requests: string[]) {
  validateDependencies({ packages: requests, python: [], commands: [], services: [], network: false, notes: [] })
  if (researchSecret(requests)) throw new DependencyError('请移除包声明中的凭据。')
}

// Only the host resolves packages. Store immutable per-resolution snapshots;
// rebuilding from a ZIP must reproduce every staged file, not just versions.
async function prepare(
  skill: Skill, python: string, access: PackageAccess, refresh = false,
): Promise<Skill> {
  access.signal?.throwIfAborted()
  const requests = skillPackages(skill)
  if (!requests.length) return skill
  if (skill.kind === 'mcp') throw new DependencyError('MCP 隔离服务只支持 Python 标准库。')
  validateRequests(requests)
  const { wheels, ...bare } = skill
  const lock = refresh ? undefined : wheels
  if (lock) checkSet(lock, requests, python)
  const pointer = cachePointer(requests, python)
  const parent = cache()
  if (!refresh) {
    const cached = fromCache(bare, requests, python, lock)
    if (cached) return cached
  }
  await mkdir(parent, { recursive: true, mode: 0o700 })
  const root = await mkdtemp(join(cache(), '.stage-'))
  try {
    const { destination, source } = await installWheels(requests, python, root, { ...access, component: skill.name }, lock)
    access.signal?.throwIfAborted()
    let snapshot: ReturnType<typeof snapshotPackages>
    try {
      snapshot = snapshotPackages(destination)
    } catch {
      throw new DependencyError('无法核对安装目录中的依赖文件或包元数据。')
    }
    const result = wheelSet(requests, python, source, snapshot)
    checkSet(result, requests, python)
    if (lock && !isDeepStrictEqual(result, lock))
      throw new DependencyError('实际 wheel 文件与原锁不一致，未替换原有依赖。')
    // A concurrent request may have published identical content first.
    try {
      await rename(destination, cachePath(result))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOTEMPTY') throw error
      build([{ ...bare, wheels: result }], { executable: python })
    }
    if (!lock) {
      await writeFile(join(root, pointer), JSON.stringify(result), { mode: 0o600 })
      await rename(join(root, pointer), join(parent, pointer))
    }
    return { ...bare, wheels: result }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

export async function prepareSkillDependencies(
  skills: Skill[], access: PackageAccess = {}, refresh = false,
) {
  const ready: Skill[] = []
  for (const skill of skills) {
    try {
      ready.push(await prepare(skill, '/usr/bin/python3', access, refresh))
    } catch (error) {
      access.signal?.throwIfAborted()
      if (error instanceof DependencyError) throw new DependencyError(skill.name + ' ' + error.message)
      if ((error as NodeJS.ErrnoException)?.code)
        throw new DependencyError('无法准备 ' + skill.name + ' 的 wheel 环境，请核对本机文件和目录权限。')
      throw error
    }
  }
  return ready
}

export async function prepareAnalysisPackages(
  packages: string[], python: string, destination: string, access: PackageAccess = {},
): Promise<{ directory: string; lock: DependencyLock }> {
  packages = [...new Set(packages.map(normalizePackage))]
  validateRequests(packages)
  const existing = await analysisEnvironment(packages, python, destination, access, pythonVersion(python))
  if (existing) return existing
  const input: Skill = { name: 'analysis', summary: '', markdown: '', runtime: { packages } }
  // Use the same spelling as clean project rebuilds when research uses the
  // system interpreter. Custom research interpreters retain their own path.
  if (lstatSync('/usr/bin/python3', { throwIfNoEntry: false }) &&
    realpathSync(python) === realpathSync('/usr/bin/python3')) python = '/usr/bin/python3'
  const skill = await prepare(input, python, access)
  const lock = build([skill], { destination, executable: python })
  return { directory: join(destination, skill.name), lock }
}

export function stageProjectDependencies(skills: Skill[], destination: string, onFiles?: OnFiles) {
  return { lock: build(skills, { destination, onFiles }) }
}
