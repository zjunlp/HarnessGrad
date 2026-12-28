import { isDeepStrictEqual } from 'node:util'
import type { Skill } from '../contract.ts'
import type { Availability, RegistryInspection } from './registry-contract.ts'
import { hasWheelSet, inspectPackages, matchesVersion, packageProblems, pythonVersion, skillPackages, supportedVersionRange } from './dependency-runtime.ts'
import { skillRuntimeFields } from './bundle-files.ts'
import { blocksInstallation, detectDependencies, hasDependencies, validateDependencies } from './import-dependencies.ts'
import { answerCommands } from './answer-commands.ts'

type Declaration = Pick<Skill, 'kind' | 'runtime' | 'dependencies' | 'wheels'>

const commands = new Set(answerCommands)

export function dependencyStatus(
  component: Declaration,
  inspect = inspectPackages,
  interpreter: 'system' | 'external' = 'system',
  deferPackages = false,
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
    else if (!deferPackages && component.wheels) {
      if (!hasWheelSet(packages, component.wheels)) errors.push('无法核对已准备的依赖，请按锁恢复运行环境。')
    } else if (!deferPackages) {
      const result = inspect(packages)
      errors.push(...packageProblems(result))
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
    pending.push(...dependencies.notes.filter(note => !blocksInstallation(note)))
  }
  if (errors.length || pending.length)
    return { status: errors.length ? 'blocked' : 'unverified', reasons: [...errors, ...pending] }
  return {
    status: 'ready',
    reasons: packages.length && !deferPackages
      ? ['已核对发行包名称与版本。运行前按组件核对文件摘要，实际兼容性仍需试用确认。']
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
      '预览未读取完整附件。导入后请阅读 SKILL.md，核实所需命令、版本和服务能否在离线环境中使用。脚本执行时不能联网或临时安装依赖。',
    ],
  }
}

// A receipt or a bundle must not widen its runtime by dropping requirements
// from the effective manifest. Preparing packages may defer availability only.
export function missingRequirements(skill: Declaration, detected: NonNullable<Skill['dependencies']>) {
  const declared = skill.dependencies
  if (!hasDependencies(detected) && !declared?.fromScripts) return false
  return !isDeepStrictEqual(declared?.fromScripts, detected.fromScripts) ||
    (detected.network && !declared?.network) ||
    (['commands', 'packages', 'services', 'python', 'notes'] as const).some((key) =>
      detected[key].some(
        (item) =>
          !declared?.[key].includes(item) &&
          !(key === 'commands' && item === 'node') &&
          !(key === 'packages' && skill.runtime?.packages?.includes(item)) &&
          !(key === 'python' && skill.runtime?.python === item),
      ),
    )
}

export function checkedDependencies(
  skill: Declaration,
  detected: NonNullable<Skill['dependencies']> | undefined,
  inspect = inspectPackages,
  interpreter: 'system' | 'external' = 'system',
  deferPackages = false,
): Availability {
  if (!detected) return dependencyStatus(skill, inspect, interpreter, deferPackages)
  const current = dependencyStatus({ ...skill, dependencies: detected }, inspect, interpreter, deferPackages)
  if (!missingRequirements(skill, detected)) return current
  return {
    status: current.status === 'blocked' ? 'blocked' : 'unverified',
    reasons: [...current.reasons, '附件中有未纳入清单的运行依赖，请核对组件声明。'],
  }
}

export function runtimeStatus(skill: Skill, interpreter: 'system' | 'external', deferPackages: boolean) {
  const dependencies = detectDependencies(skill)
  const status = checkedDependencies(skill, dependencies, undefined, interpreter, deferPackages)
  if (skillRuntimeFields(skill.markdown).length) {
    status.status = 'blocked'
    status.reasons.push('组件的 SKILL.md 头部声明了不支持的工具或运行时能力。')
  }
  return { dependencies, status }
}

export function requireDependencies(skill: Skill, deferPackages = false) {
  const { status } = runtimeStatus(skill, 'system', deferPackages)
  if (status.status !== 'ready') throw new Error(skill.name + ' ' + status.reasons.join(' '))
}
