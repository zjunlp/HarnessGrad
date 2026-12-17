import { execFileSync } from 'node:child_process'
import { statSync } from 'node:fs'
import type { Skill } from '../contract.ts'
import type { Availability, RegistryInspection } from './registry-contract.ts'
import { inspectPackages, matchesVersion, skillPackages, supportedVersionRange } from './dependency-runtime.ts'
import { skillRuntimeFields } from './bundle-files.ts'
import { blocksInstallation, validateDependencies } from './import-dependencies.ts'

type Declaration = Pick<Skill, 'kind' | 'runtime' | 'dependencies'>

// Only commands bound into both offline answer environments. PATH on the
// host and a plugin's own command suggestions cannot extend this set.
const commands = new Set(['bash', 'sh', 'ls', 'cat', 'sed', 'grep', 'wc', 'head', 'tail', 'env', 'python3', 'node'])

// A symlink like python3.10 omits the patch release. Probe only the fixed
// actor interpreter, without site hooks, plugin code or the operator's PATH.
let interpreter: { identity: string; version: string } | undefined
function pythonVersion() {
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

export function dependencyStatus(
  component: Declaration,
  inspect = inspectPackages,
  interpreter: 'system' | 'external' = 'system',
): Availability {
  const { dependencies, runtime } = component
  if (dependencies) validateDependencies(dependencies)
  const errors: string[] = []
  const pending: string[] = []
  const packages = skillPackages(component)
  const specs = new Set(dependencies?.python)
  if (runtime?.python) specs.add(runtime.python)
  if (interpreter === 'external') {
    for (const spec of specs)
      if (!supportedVersionRange(spec)) errors.push('无法核对 Python 版本要求 ' + spec + '。')
  } else if (packages.length || specs.size || dependencies?.commands.includes('python3')) {
    const python = pythonVersion()
    if (!python) errors.push('隔离环境无法确认 Python 3 版本。')
    else
      for (const spec of specs)
        if (!matchesVersion(python, spec))
          errors.push('需要 Python ' + spec + '，隔离环境为 ' + python + '。')
  }
  if (packages.length) {
    if (component.kind === 'mcp') errors.push('本地 MCP 服务仅支持 Python 标准库。')
    else {
      const result = inspect(packages)
      const missing = result.missing.filter((p) => !result.invalid.includes(p))
      if (missing.length)
        errors.push(
          (result.configured
            ? '隔离环境缺少匹配的第三方包'
            : '仅有标准库，请配置 HG_CUSTOMIZATION_SKILL_PACKAGES 提供第三方包') +
            ' ' +
            missing.join('、') +
            '。',
        )
      if (result.invalid.length) pending.push('无法静态核验第三方包要求 ' + result.invalid.join('、') + '。')
    }
  }
  if (dependencies) {
    const absent = dependencies.commands.filter((c) => component.kind === 'mcp' || !commands.has(c))
    if (absent.length) errors.push('隔离环境未提供命令 ' + absent.join('、') + '。')
    if (dependencies.services.length)
      errors.push('隔离环境未接入服务 ' + dependencies.services.join('、') + '。')
    if (dependencies.network) errors.push('组件需要联网，试用环境禁止外网访问。')
    errors.push(...dependencies.notes.filter(blocksInstallation))
    if (dependencies.notes.some((note) => !blocksInstallation(note)))
      pending.push('请先核实未能解析的依赖说明。')
  }
  if (errors.length || pending.length)
    return { status: errors.length ? 'blocked' : 'unverified', reasons: [...errors, ...pending] }
  return {
    status: 'ready',
    reasons: packages.length
      ? ['已核对发行包名称与版本。试用会只读挂载整个依赖目录，间接依赖和实际兼容性仍需试用确认。']
      : [],
  }
}

export function previewAvailability(
  choice: RegistryInspection['components'][number],
  inspect = inspectPackages,
): Availability {
  if (choice.problem) return { status: 'blocked', reasons: [choice.problem] }
  const status = dependencyStatus({ dependencies: choice.inventory?.dependencies }, inspect)
  if (status.status !== 'ready') return status
  return {
    status: 'unverified',
    reasons: [
      '预览未读取完整附件。导入后请阅读 SKILL.md，核实所需命令、版本和服务能否在离线环境中使用。禁止联网或自行安装依赖。',
    ],
  }
}

export function requireDependencies(skill: Declaration & Pick<Skill, 'name' | 'markdown'>) {
  const status = dependencyStatus(skill)
  if (status.status !== 'ready') throw new Error(skill.name + ' ' + status.reasons.join(' '))
  if (skillRuntimeFields(skill.markdown).length)
    throw new Error('组件的 SKILL.md 头部声明了不支持的工具或运行时能力。')
}
