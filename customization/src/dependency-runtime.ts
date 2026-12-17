import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
} from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import type { Skill } from '../contract.ts'
import { customizationHome } from './state-paths.ts'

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
function prepared() {
  const configured = process.env.HG_CUSTOMIZATION_SKILL_PACKAGES?.trim()
  if (!configured || !isAbsolute(configured) || !siteDirectories().length) return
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
  const versions = new Map<string, string | null>()
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (
      (!entry.isFile() && !entry.isDirectory()) ||
      /^(?:sitecustomize|usercustomize)(?:\.|$)/i.test(entry.name)
    )
      return
    if (!entry.isDirectory() || !entry.name.endsWith('.dist-info')) continue
    const fd = openSync(
      join(dir, entry.name, 'METADATA'),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    )
    try {
      if (!fstatSync(fd).isFile()) return
      const headers = readFileSync(fd, 'utf8').split(/\r?\n\r?\n/, 1)[0]
      const name = /^Name:[ \t]*(.+)$/im.exec(headers)?.[1]?.trim()
      const version = /^Version:[ \t]*(.+)$/im.exec(headers)?.[1]?.trim()
      if (!name || !distribution.test(name) || !version || !/^v?\d[a-z0-9._+!-]*$/i.test(version)) return
      const key = normalized(name)
      versions.set(key, versions.has(key) ? null : version)
    } finally {
      closeSync(fd)
    }
  }
  return { dir, versions }
}

function inventory() {
  try {
    return prepared()
  } catch {
    // Filesystem errors and operator paths must not reach the model or ZIP.
    return undefined
  }
}

function inspect(packages: string[], runtime: ReturnType<typeof inventory>) {
  const matched: { requirement: string; version: string }[] = []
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
    const installed = runtime?.versions.get(normalized(match[1]))
    if (installed && check(installed)) {
      available.push(request)
      matched.push({ requirement: request, version: installed })
    } else missing.push(request)
  }
  return { missing, available, invalid, matched, configured: !!runtime }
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

export async function skillPackageMounts(root: string, skills: Skill[]) {
  const requests = skills.flatMap(skillPackages)
  const targets = siteDirectories()
  const masks = (dir: string) => targets.flatMap((target) => ['--ro-bind', dir, target])
  if (!requests.length) return masks(join(root, 'empty'))
  if (skills.some((s) => s.kind === 'mcp' && skillPackages(s).length))
    throw new Error('MCP 隔离服务只支持 Python 标准库。')
  const runtime = inventory()
  if (!runtime || !targets.length || inspect(requests, runtime).missing.length)
    throw new Error('未找到匹配的受信任 Python 包，请检查 HG_CUSTOMIZATION_SKILL_PACKAGES 和版本要求。')

  // Python processes only this host-written data line. Its target is appended
  // after the standard library. Nested .pth lines in the package tree never run.
  const site = join(root, 'python-site')
  await mkdir(site, { mode: 0o700 })
  await writeFile(join(site, 'packages.pth'), '/opt/skill-packages\n', { flag: 'wx', mode: 0o400 })
  return [...masks(site), '--ro-bind', runtime.dir, '/opt/skill-packages']
}
