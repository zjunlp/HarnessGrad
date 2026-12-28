import { checkPins, pin, DependencyEnvironmentError } from './dependency-pins.ts'
import { execFileSync } from 'node:child_process'
import { lstatSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { isDeepStrictEqual } from 'node:util'
import { homedir, tmpdir } from 'node:os'
import { basename, delimiter, dirname, isAbsolute, join, resolve } from 'node:path'
import type { Skill } from '../contract.ts'
import type { DependencyLock, WheelSet } from './project-contract.ts'
import { validateDependencies } from './import-dependencies.ts'
import { DependencyError, installWheels, wheelSources, type PackageAccess } from './wheel-source.ts'
import { isNodeHelper, isPythonHelper } from './bundle-files.ts'
import { type Distribution, lockDistribution, readMetadata, sha256 } from './dependency-files.ts'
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

const distribution = /^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/i
const normalized = (name: string) => name.toLowerCase().replace(/[-_.]+/g, '-')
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
  return [...new Set([...(skill.runtime?.packages ?? []), ...(skill.dependencies?.packages ?? [])])]
}

export function usesPython(skill: Skill) {
  return skill.kind === 'mcp' || !!skill.runtime?.python || !!skill.dependencies?.python.length ||
    !!skill.dependencies?.commands.includes('python3') || !!skillPackages(skill).length ||
    Object.keys(skill.files ?? {}).some(isPythonHelper)
}

export function usesNode(skill: Skill) {
  return !!skill.dependencies?.commands.includes('node') || Object.keys(skill.files ?? {}).some(isNodeHelper)
}

function siteDirectories() {
  const name = basename(realpathSync('/usr/bin/python3'))
  return [
    '/usr/lib/python3/dist-packages',
    '/usr/lib/' + name + '/dist-packages',
    '/usr/lib/' + name + '/site-packages',
  ].filter((path) => lstatSync(path, { throwIfNoEntry: false })?.isDirectory())
}

// The operator supplies a dedicated package directory. Never resolve a package
// name as a path, execute an interpreter or inspect the host Python search path.
function prepared(configured: string) {
  if (!isAbsolute(configured)) return
  const dir = realpathSync(configured)
  const home = homedir()
  const state = customizationHome()
  const info = lstatSync(dir)
  if (
    dir !== resolve(configured) ||
    dirname(dir) === '/' ||
    !info.isDirectory() ||
    info.mode & 0o002 ||
    /^\/(?:proc|dev|sys|run|etc|usr\/(?:lib|lib64|bin|sbin)|usr\/local\/lib\/python[\d.]+)(?:\/|$)/.test(
      dir,
    ) ||
    [home, state, process.cwd()].some((path) => path === dir || path.startsWith(dir + '/')) ||
    dir.startsWith(state + '/') ||
    dir.startsWith(join(home, '.local/lib/python'))
  )
    return
  return scan(dir)
}

function scan(dir: string) {
  const versions = new Map<string, Distribution | null>()
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (
      (!entry.isFile() && !entry.isDirectory()) ||
      /^(?:sitecustomize|usercustomize)(?:\.|$)/i.test(entry.name)
    )
      return
    if (!entry.isDirectory() || !entry.name.endsWith('.dist-info')) continue
    const metadata = entry.name + '/METADATA'
    const bytes = readMetadata(dir, metadata)
    const headers = bytes.toString('utf8').split(/\r?\n\r?\n/, 1)[0]
    const name = /^Name:[ \t]*(.+)$/im.exec(headers)?.[1]?.trim()
    const version = /^Version:[ \t]*(.+)$/im.exec(headers)?.[1]?.trim()
    if (!name || !distribution.test(name) || !version || !/^v?\d[a-z0-9._+!-]*$/i.test(version)) return
    const key = normalized(name)
    versions.set(key, versions.has(key) ? null : {
      name: key, version, root: dir, metadata, metadataSha256: sha256(bytes),
    })
  }
  return versions
}

function inventory() {
  try {
    const configured = process.env.HG_CUSTOMIZATION_SKILL_PACKAGES?.trim()
    if (!configured || !siteDirectories().length) return
    const sources = new Map<string, Distribution[]>()
    for (const path of new Set(configured.split(delimiter))) {
      const versions = prepared(path)
      if (!versions) return
      for (const [name, item] of versions) {
        if (item) sources.set(name, [...(sources.get(name) ?? []), item])
      }
    }
    return sources
  } catch {
    // Filesystem errors and operator paths must not reach the model or ZIP.
    return undefined
  }
}

function inspect(packages: string[], runtime: ReturnType<typeof inventory>, selected = new Map<string, Distribution>()) {
  const matched: { requirement: string; version: string }[] = []
  const issues: { requirement: string; reason: 'missing' | 'mismatch' | 'ambiguous' | 'conflict'; versions: string[] }[] = []
  const missing: string[] = [],
    available: string[] = [],
    invalid: string[] = []
  for (const request of new Set(packages)) {
    const match = /^([a-z0-9._-]+)\s*(.*)$/i.exec(request.trim())
    const check = match?.[2] ? constraints(match[2]) : () => true
    if (!match || !distribution.test(match[1]) || !check || /[\r\n\0]/.test(request)) {
      invalid.push(request)
      missing.push(request)
      continue
    }
    const key = normalized(match[1])
    const prepared = runtime?.get(key) ?? []
    const candidates = prepared.filter((item) => check(item.version))
    // A second matching store would silently make directory order a resolver.
    if (candidates.length === 1 && (!selected.has(key) || selected.get(key) === candidates[0])) {
      available.push(request)
      selected.set(key, candidates[0])
      matched.push({ requirement: request, version: candidates[0].version })
    } else {
      missing.push(request)
      const reason = !prepared.length ? 'missing' : !candidates.length ? 'mismatch' :
        candidates.length > 1 ? 'ambiguous' : 'conflict'
      // Only versions of the named package. Never list host locations, file
      // names, the unrelated package inventory, or raw operator errors.
      const versions = (reason === 'ambiguous' ? candidates : prepared)
        .map((item) => item.version).filter((version) => !researchSecret(version))
      issues.push({ requirement: request, reason, versions })
    }
  }
  return { missing, available, invalid, matched, issues, configured: !!runtime }
}

export function packageProblems(result: ReturnType<typeof inspect>) {
  if (!result.configured && result.issues.length) {
    const names = result.issues.map(({ requirement }) => requirement).filter((s) => !researchSecret(s))
    return ['无法读取预供第三方包 ' + names.join('、') + '。请检查 HG_CUSTOMIZATION_SKILL_PACKAGES 和可用的 wheel 来源，或改用 Python 标准库。']
  }
  return result.issues.map(({ requirement, reason, versions }) => {
    const name = researchSecret(requirement) ? '指定的第三方包' : requirement
    const unique = [...new Set(versions)]
    const list = unique.length ? '可见版本 ' + unique.join('、') + '。' : ''
    if (reason === 'conflict')
      return name + ' 与本组件的其他版本要求冲突。请统一同一发行包的版本。' + list
    if (reason === 'ambiguous')
      return name + ' 匹配多个预供包。' + list + (unique.length > 1
        ? '请核实兼容性后用 == 指定唯一版本。' : '请管理员检查预供包是否重复。')
    if (reason === 'mismatch') return name + ' 版本要求不匹配。' + list + '请核实兼容性或更换依赖。'
    return '隔离环境缺少匹配的第三方包 ' + name + '。可按需准备兼容的 wheel，或选择其他依赖。'
  })
}

export function inspectPackages(packages: string[]) {
  return inspect(packages, inventory())
}

// A listing or import preview can contain many components. Read the package
// directory lazily once per request, never cache a stale environment across requests.
export function packageSnapshot(): typeof inspectPackages {
  let snapshot: ReturnType<typeof inventory> | null = null
  return (requests) => {
    if (snapshot === null) snapshot = inventory()
    return inspect(requests, snapshot)
  }
}

const base = '/opt/skill-packages'
const packageError = '无法唯一匹配已声明的 Python 包，请检查 HG_CUSTOMIZATION_SKILL_PACKAGES 和版本要求。'

type OnFiles = (skillName: string, distributionName: string, files: string[]) => void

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
  skills: Skill[], destination?: string, project = '/work', onFiles?: OnFiles, executable = '/usr/bin/python3',
  wheelDirectory = cachePath,
) {
  const runtimes = interpreters(skills, executable)
  const count = skills.filter((s) => skillPackages(s).length).length
  const runtime = skills.some(s => !s.wheels && skillPackages(s).length) ? inventory() : undefined
  const paths = new Map<string, string>()
  const components = skills.map((skill) => {
    const { name } = skill
    const entries = Object.keys(skill.files ?? {}).filter((key) => isPythonHelper(key) || isNodeHelper(key)).sort()
    const requests = skillPackages(skill)
    const packages: ReturnType<typeof lockDistribution>[] = []
    if (requests.length) {
      if (skill.kind === 'mcp') throw new DependencyError('MCP 隔离服务只支持 Python 标准库。')
      if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) throw new DependencyError('组件名无效。')
      let selected: Map<string, Distribution>
      if (skill.wheels) {
        checkSet(skill.wheels, requests, executable)
        selected = distributions(wheelDirectory(skill.wheels))
      } else {
        if (!runtime) {
          if (process.env.HG_CUSTOMIZATION_SKILL_PACKAGES?.trim()) throw new DependencyEnvironmentError(packageError)
          throw new DependencyError(name + ' 需要 ' + requests.join('、') + '，当前仅有 Python 标准库。请先准备运行依赖。')
        }
        selected = new Map()
        const result = inspect(requests, runtime, selected)
        if (result.missing.length)
          throw new DependencyError(name + ' ' + (packageProblems(result).join(' ') || packageError))
      }
      const suffix = count === 1 ? '' : '/' + name
      const owned = new Set<string>()
      for (const key of [...selected.keys()].sort()) {
        try {
          packages.push(lockDistribution(selected.get(key)!, owned, destination && destination + suffix,
            onFiles && ((files) => onFiles(name, key, files))))
        } catch {
          throw new DependencyEnvironmentError('无法核对 ' + name + ' 的 ' + key + ' 文件，请检查包清单、权限和模块冲突。')
        }
      }
      if (skill.wheels && !isDeepStrictEqual(skill.wheels, wheelSet(requests, executable, skill.wheels.source, packages)))
        throw new DependencyEnvironmentError(name + ' 的依赖文件已变化，请恢复锁定版本。')
      for (const entry of entries.filter(isPythonHelper))
        paths.set(project + '/.agents/skills/' + name + '/' + entry, base + suffix)
    }
    return { name, entries, packages, ...(skill.wheels && { wheels: skill.wheels }) }
  })
  const conditions = { format: 1, ...runtimes, components }
  return { lock: { ...conditions, sha256: sha256(JSON.stringify(conditions)) }, paths }
}

// This lock is safe to include in a receipt. Host source paths stay private.
// Package byte hashes are recomputed when staging, even for identical versions.
export function resolveDependencies(skills: Skill[]) {
  return build(skills).lock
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
      const { destination } = await installWheels(requirements, '/usr/bin/python3', root, {}, lock)
      scratch.set(lock.sha256, destination)
    }
    const { lock } = build(skills, undefined, undefined, undefined, undefined,
      wheels => scratch.get(wheels.sha256) ?? cachePath(wheels))
    checkPins(skills, lock)
    return lock
  } finally {
    await Promise.all(roots.map(dir => rm(dir, { recursive: true, force: true })))
  }
}

// The probe uses -I -S and a separate process. It mounts only its own
// distribution files and adds their path after the process policy is active.
export function probeDependencies(root: string, skill: Skill) {
  const destination = join(root, 'skill-packages')
  const { lock, paths } = build([skill], destination)
  checkPins([skill], lock)
  return { lock, mounts: paths.size ? ['--ro-bind', destination, base] : [] }
}

export async function skillPackageMounts(root: string, skills: Skill[], expected?: string, project?: string) {
  const targets = siteDirectories()
  const masks = (dir: string) => targets.flatMap((target) => ['--ro-bind', dir, target])
  if (!expected && !skills.some((s) => skillPackages(s).length)) return masks(join(root, 'empty'))
  const destination = join(root, 'skill-packages')
  const { lock, paths } = build(skills, destination, project)
  checkPins(skills, lock)
  if (expected && expected !== lock.sha256) throw new DependencyEnvironmentError('脚本入口或运行依赖已变化，请重新锁定候选。')
  if (!paths.size) return masks(join(root, 'empty'))

  // Only the host-written line runs during site initialization. Direct script
  // invocations get their own dependencies, after the standard library. The
  // shared terminal is one trust boundary, not a sandbox between components.
  const site = join(root, 'python-site')
  const table = JSON.stringify(Object.fromEntries(paths))
  const line = 'import os, sys; p = ' + table +
    '.get(os.path.abspath(sys.argv[0])) if sys.argv else None; p and p not in sys.path and sys.path.append(p)\n'
  await mkdir(site, { mode: 0o700 })
  await writeFile(join(site, 'packages.pth'), line, { flag: 'wx', mode: 0o400 })
  return [...masks(site), '--ro-bind', destination, base]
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

function distributions(root: string) {
  try {
    if (realpathSync(root) !== root) throw new Error()
    const stored = scan(root)
    if (!stored?.size || [...stored.values()].some(item => !item)) throw new Error()
    return stored as Map<string, Distribution>
  } catch {
    throw new DependencyEnvironmentError('wheel 目录缺失、包重复或元数据无效，请按锁恢复。')
  }
}

function wheelSet(
  requests: string[], python: string, source: WheelSet['source'], packages: DependencyLock['components'][number]['packages'],
): WheelSet {
  const data = {
    requests: requests.slice().sort(), platform: wheelPlatform, interpreter: fixedFileDigest(python), source,
    pins: packages.map(p => p.name + '==' + p.version),
  }
  return { ...data, sha256: sha256(JSON.stringify([data, packages])) }
}

function checkSet(lock: WheelSet, requests: string[], python?: string) {
  if (!lock || !requests.length || !isDeepStrictEqual(lock.requests, requests.slice().sort()) ||
    typeof lock.sha256 !== 'string' || typeof lock.interpreter !== 'string' ||
    !/^[0-9a-f]{64}$/.test(lock.sha256) || !/^[0-9a-f]{64}$/.test(lock.interpreter) ||
    !['pypi', 'wheelhouse'].includes(lock.source) || !Array.isArray(lock.pins) || !lock.pins.length ||
    !lock.pins.every(pin => typeof pin === 'string' && /^[a-z0-9]+(?:-[a-z0-9]+)*==v?\d[a-z0-9._+!-]*$/i.test(pin)) ||
    (python && (lock.interpreter !== fixedFileDigest(python) || lock.platform !== wheelPlatform)))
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
    const versions = distributions(cachePath(lock))
    return isDeepStrictEqual([...versions.keys()].sort().map(k => k + '==' + versions.get(k)!.version), lock.pins)
  } catch { return false }
}

function cachePointer(requests: string[], python: string) {
  return sha256(JSON.stringify([requests.slice().sort(), fixedFileDigest(python), wheelPlatform])) + '.json'
}

function fromCache(skill: Skill, requests: string[], python: string, lock?: WheelSet): Skill | undefined {
  try {
    const cached: WheelSet = lock ?? JSON.parse(readMetadata(cache(), cachePointer(requests, python)).toString())
    checkSet(cached, requests, python)
    if (lstatSync(cachePath(cached), { throwIfNoEntry: false })) {
      const selected = { ...skill, wheels: cached }
      build([selected], undefined, undefined, undefined, python)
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
  if (!requests.length || skill.dependencyPin || skill.wheels || !inspectPackages(requests).missing.length)
    return skill
  return fromCache(skill, requests, '/usr/bin/python3') ?? skill
}

// Only the host resolves packages. Store immutable per-resolution snapshots;
// rebuilding from a ZIP must reproduce every staged file, not just versions.
async function prepare(
  skill: Skill, python: string, access: PackageAccess, refresh = false, allowPreinstalled = true,
): Promise<Skill> {
  access.signal?.throwIfAborted()
  const requests = skillPackages(skill)
  if (!requests.length) return skill
  if (skill.kind === 'mcp') throw new DependencyError('MCP 隔离服务只支持 Python 标准库。')
  validateDependencies({ packages: requests, python: [], commands: [], services: [], network: false, notes: [] })
  if (researchSecret(requests)) throw new DependencyError('请移除包声明中的凭据。')
  const { wheels, ...bare } = skill
  const lock = refresh ? undefined : wheels
  if (lock) checkSet(lock, requests, python)
  if (!lock && allowPreinstalled && !inspectPackages(requests).missing.length) return bare
  const pointer = cachePointer(requests, python)
  const parent = cache()
  if (!refresh) {
    const cached = fromCache(bare, requests, python, lock)
    if (cached) return cached
  }
  const { local, online } = wheelSources()
  if (!local && !online) {
    if (!allowPreinstalled) throw new DependencyError('未命中符合要求的 wheel 缓存，且未配置 wheel 来源。')
    const reasons = packageProblems(inspectPackages(requests)).join(' ')
    throw new DependencyError((reasons || '本地缺少 ' + requests.join('、') + '。') + '未配置 wheel 来源。')
  }
  await mkdir(parent, { recursive: true, mode: 0o700 })
  const root = await mkdtemp(join(cache(), '.stage-'))
  try {
    const { destination, source } = await installWheels(requests, python, root, access, lock)
    access.signal?.throwIfAborted()
    const selected = distributions(destination)
    const owned = new Set<string>()
    const packages = [...selected.keys()].sort().map(k => {
      try { return lockDistribution(selected.get(k)!, owned) }
      catch { throw new DependencyError('wheel 文件清单不完整，或组件依赖存在文件冲突。') }
    })
    const result = wheelSet(requests, python, source, packages)
    checkSet(result, requests, python)
    if (lock && !isDeepStrictEqual(result, lock))
      throw new DependencyError('实际 wheel 文件与原锁不一致，未替换原有依赖。')
    // A concurrent request may have published identical content first.
    try {
      await rename(destination, cachePath(result))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOTEMPTY') throw error
      build([{ ...bare, wheels: result }], undefined, undefined, undefined, python)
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
  skills: Skill[], access: PackageAccess = {}, refresh = false, allowPreinstalled = true,
) {
  const ready: Skill[] = []
  for (const skill of skills) {
    try {
      ready.push(await prepare(skill, '/usr/bin/python3', access, refresh, allowPreinstalled))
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
  const input: Skill = { name: 'analysis', summary: '', markdown: '', runtime: { packages } }
  const skill = await prepare(input, python, access, false, realpathSync(python) === realpathSync('/usr/bin/python3'))
  const { lock } = build([skill], destination, undefined, undefined, python)
  return { directory: destination, lock }
}

export function stageProjectDependencies(skills: Skill[], destination: string, onFiles?: OnFiles) {
  const staged = build(skills, destination, '', onFiles)
  const paths = new Map([...staged.paths].map(([entry, path]) => [entry.slice(1), destination + path.slice(base.length)]))
  return { lock: staged.lock, paths }
}
