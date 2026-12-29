import { isDeepStrictEqual } from 'node:util'
import type { Skill } from '../contract.ts'
import type { Availability } from './registry-contract.ts'
import { hasWheelSet, matchesVersion, pythonVersion, skillPackages, supportedVersionRange } from './dependency-runtime.ts'
import { skillRuntimeFields } from './bundle-files.ts'
import { blocksInstallation, detectDependencies, validateDependencies } from './import-dependencies.ts'
import { answerCommands } from './answer-commands.ts'

type Declaration = Pick<Skill, 'kind' | 'runtime' | 'dependencies' | 'wheels'>

type Phase = 'inspect' | 'stage' | 'run'
const commands = new Set(answerCommands)

export function dependencyStatus(
  component: Declaration,
  phase: Phase = 'inspect',
  interpreter: 'system' | 'external' = 'system',
): Availability {
  const { dependencies, runtime } = component
  if (dependencies) validateDependencies(dependencies)
  const errors: string[] = []
  const notes: string[] = []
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
    else if (phase !== 'stage') {
      if (component.wheels) {
        if (!hasWheelSet(packages, component.wheels)) errors.push('无法核对已准备的依赖，请按锁恢复运行环境。')
      } else {
        const reason = '试用前需按授权准备 Python 依赖 ' + packages.join('、') + '。'
        if (phase === 'run') errors.push(reason)
        else notes.push(reason)
      }
    }
  }
  if (dependencies) {
    const absent = dependencies.commands.filter((c) => component.kind === 'mcp' || !commands.has(c))
    if (absent.length) errors.push('隔离环境未提供命令 ' + absent.join('、') + '。')
    if (dependencies.services.length)
      errors.push('隔离环境未接入服务 ' + dependencies.services.join('、') + '。')
    if (dependencies.network) errors.push('组件需要联网，试用环境禁止外网访问。')
    errors.push(...dependencies.notes.filter(blocksInstallation))
    notes.push(...dependencies.notes.filter(note => !blocksInstallation(note)))
  }
  if (errors.length) return { status: 'blocked', reasons: [...errors, ...notes] }
  // Review notes describe what has not been established. They are not
  // requirements and do not preclude trying the component offline.
  if (phase === 'inspect' && notes.length) return { status: 'unverified', reasons: notes }
  return { status: 'ready', reasons: notes }
}

export function previewAvailability(component: Declaration): Availability {
  const status = dependencyStatus(component)
  if (status.status === 'blocked') return status
  return {
    status: 'unverified',
    reasons: [
      ...status.reasons,
      '预览未读取完整附件。导入后请核对 SKILL.md 和实际依赖，脚本在离线环境中试用。',
    ],
  }
}

// A receipt or a bundle must not widen its runtime by dropping requirements
// from the effective manifest. Preparing packages may defer availability only.
export function missingRequirements(skill: Declaration, detected: NonNullable<Skill['dependencies']>) {
  const declared = skill.dependencies
  return !isDeepStrictEqual(declared?.fromScripts?.python, detected.fromScripts?.python) ||
    !isDeepStrictEqual(declared?.fromScripts?.packages, detected.fromScripts?.packages) ||
    (detected.network && !declared?.network) ||
    (['commands', 'packages', 'services', 'python', 'notes'] as const).some((key) =>
      detected[key].some(
        (item) =>
          !declared?.[key].includes(item) &&
          !(key === 'notes' && !blocksInstallation(item)) &&
          !(key === 'commands' && item === 'node') &&
          !(key === 'packages' && skill.runtime?.packages?.includes(item)) &&
          !(key === 'python' && skill.runtime?.python === item),
      ),
    )
}

export function checkedDependencies(
  skill: Declaration,
  detected: NonNullable<Skill['dependencies']> | undefined,
  phase: Phase = 'inspect',
  interpreter: 'system' | 'external' = 'system',
): Availability {
  if (!detected) return dependencyStatus(skill, phase, interpreter)
  const current = dependencyStatus({ ...skill, dependencies: detected }, phase, interpreter)
  if (!missingRequirements(skill, detected)) return current
  return {
    status: 'blocked',
    reasons: [...current.reasons, '附件中有未纳入清单的运行依赖，请核对组件声明。'],
  }
}

export function runtimeStatus(skill: Skill, interpreter: 'system' | 'external', deferPackages: boolean) {
  const dependencies = detectDependencies(skill)
  const status = checkedDependencies(skill, dependencies, deferPackages ? 'stage' : 'run', interpreter)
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
