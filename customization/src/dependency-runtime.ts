import { execFileSync } from 'node:child_process'
import { lstatSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, delimiter, dirname, isAbsolute, join, resolve } from 'node:path'
import type { Skill } from '../contract.ts'
import { isNodeHelper, isPythonHelper } from './bundle-files.ts'
import { type Distribution, lockDistribution, readMetadata, sha256 } from './dependency-files.ts'
import { fixedFileDigest } from './fixed-runtime.ts'
import { customizationHome } from './state-paths.ts'
import { researchSecret } from './research-privacy.ts'

// A symlink like python3.10 omits the patch release. Probe only the fixed
// actor interpreter, without site hooks, plugin code or the operator's PATH.
let interpreter: { identity: string; version: string } | undefined
export function pythonVersion() {
  const path = '/usr/bin/python3'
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
    return ['无法读取预供第三方包 ' + names.join('、') + '。请检查 HG_CUSTOMIZATION_SKILL_PACKAGES，或改用 Python 标准库。']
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
    return '隔离环境缺少匹配的第三方包 ' + name + '。请改用已提供的依赖或请管理员准备此包。'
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

export class DependencyError extends Error {}

function build(skills: Skill[], destination?: string, project = '/work') {
  const version = pythonVersion()
  if (!version) throw new Error('隔离环境无法确认 Python 3 版本。')
  const python = { entry: 'python3', version, sha256: fixedFileDigest('/usr/bin/python3') }
  const count = skills.filter((s) => skillPackages(s).length).length
  const runtime = count ? inventory() : undefined
  const paths = new Map<string, string>()
  const components = skills.map((skill) => {
    const { name } = skill
    const entries = Object.keys(skill.files ?? {}).filter((key) => isPythonHelper(key) || isNodeHelper(key)).sort()
    const requests = skillPackages(skill)
    const packages: ReturnType<typeof lockDistribution>[] = []
    if (requests.length) {
      if (skill.kind === 'mcp') throw new DependencyError('MCP 隔离服务只支持 Python 标准库。')
      if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) throw new DependencyError('组件名无效。')
      if (!runtime) throw new Error(packageError)
      const selected = new Map<string, Distribution>()
      const result = inspect(requests, runtime, selected)
      if (result.missing.length)
        throw new DependencyError(name + ' ' + (packageProblems(result).join(' ') || packageError))
      const suffix = count === 1 ? '' : '/' + name
      const owned = new Set<string>()
      for (const key of [...selected.keys()].sort()) {
        try {
          packages.push(lockDistribution(selected.get(key)!, owned, destination && destination + suffix))
        } catch {
          throw new Error('无法核对 ' + name + ' 的 ' + key + ' 文件，请检查包清单、权限和模块冲突。')
        }
      }
      for (const entry of entries.filter(isPythonHelper))
        paths.set(project + '/.agents/skills/' + name + '/' + entry, base + suffix)
    }
    return { name, entries, packages }
  })
  const conditions = { format: 1, python, components }
  return { lock: { ...conditions, sha256: sha256(JSON.stringify(conditions)) }, paths }
}

// This lock is safe to include in a receipt. Host source paths stay private.
// Package byte hashes are recomputed when staging, even for identical versions.
export function resolveDependencies(skills: Skill[]) {
  return build(skills).lock
}

// The probe uses -I -S and a separate process. It mounts only its own
// distribution files and adds their path after the process policy is active.
export function probeDependencies(root: string, skill: Skill) {
  const destination = join(root, 'skill-packages')
  const { lock, paths } = build([skill], destination)
  return { lock, mounts: paths.size ? ['--ro-bind', destination, base] : [] }
}

export async function skillPackageMounts(root: string, skills: Skill[], expected?: string, project?: string) {
  const targets = siteDirectories()
  const masks = (dir: string) => targets.flatMap((target) => ['--ro-bind', dir, target])
  if (!expected && !skills.some((s) => skillPackages(s).length)) return masks(join(root, 'empty'))
  const destination = join(root, 'skill-packages')
  const { lock, paths } = build(skills, destination, project)
  if (expected && expected !== lock.sha256) throw new Error('脚本入口或运行依赖已变化，请重新锁定候选。')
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
