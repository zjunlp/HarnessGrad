import {
  accessSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
} from 'node:fs'
import { basename, delimiter, isAbsolute, join } from 'node:path'
import type { Harness, Skill } from '../contract.ts'
import { dependencyStatus } from './dependency-check.ts'
import { resolveDependencies, skillPackages } from './dependency-runtime.ts'
import { detectDependencies } from './import-dependencies.ts'
import { HARNESSES } from './harness.ts'
import { deepseekLaunchGuide } from './deepseek-mcp.ts'

function command(harness: Harness) {
  return harness === 'deepseek-harness' ? 'dsh' : harness
}

// PATH is user controlled. Discovery must never launch a model, a wrapper or
// a command planted in the project. Only report what static inspection finds.
function executable(name: string) {
  for (const folder of (process.env.PATH ?? '').split(delimiter)) {
    if (!isAbsolute(folder)) continue
    try {
      const path = realpathSync(join(folder, name))
      accessSync(path, constants.X_OK)
      if (statSync(path).isFile()) return path
    } catch {
      /* Continue searching PATH. */
    }
  }
}

function supportsIsolation(path: string) {
  // No execution, including --version. A binary containing the option still
  // needs a manual runtime test against the machine's namespace policy.
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile()) return false
    const flag = '--disable-userns'
    const chunk = Buffer.allocUnsafe(64 * 1024)
    let suffix = ''
    let left = stat.size
    while (left > 0) {
      const n = readSync(fd, chunk, 0, Math.min(left, chunk.length), null)
      if (!n) return false
      left -= n
      const text = suffix + chunk.toString('latin1', 0, n)
      if (text.includes(flag)) return true
      suffix = text.slice(1 - flag.length)
    }
    return false
  } finally {
    closeSync(fd)
  }
}

function disabled(file: string) {
  try {
    return readFileSync(file, 'utf8').trim() === '0'
  } catch {
    return false
  }
}

export function checkRuntime(skills: Skill[], target?: Harness, version?: string) {
  const errors: string[] = []
  const warnings: string[] = []
  if (target) {
    const cli = command(target)
    if (!executable(cli)) errors.push('请将 ' + cli + ' 命令加入 PATH。')
    if (version) warnings.push('请手动核对 ' + cli + ' --version 与交付版本 ' + version + '。')
    if (target === 'opencode') warnings.push('请确认 OpenCode 项目发现已开启，并核对 .agents/skills 下同名技能的加载来源。')
  } else if (!HARNESSES.map(command).some(executable)) {
    errors.push('PATH 中未找到可用的底座命令，请安装 ' + HARNESSES.map(command).join('、') + ' 中的一个。')
  }
  const python = executable('python3')
  // Never probe a wrapper selected by the project's PATH. Only the fixed
  // system interpreter may be asked for its complete release number.
  let systemPython: string | undefined
  try {
    systemPython = realpathSync('/usr/bin/python3')
  } catch {}
  for (const skill of skills) {
    // Recheck actual attachments, including older ZIPs whose manifests
    // predate portable dependency fields. Do not trust a producer's verdict.
    const checked = { ...skill, dependencies: detectDependencies(skill) }
    const external = skill.kind !== 'mcp' && python !== systemPython
    const status = dependencyStatus(checked, undefined, external ? 'external' : 'system')
    if (status.status !== 'ready') errors.push(...status.reasons.map((reason) => skill.name + ' ' + reason))
    if (skill.kind === 'mcp') continue
    if (status.status === 'ready') {
      for (const name of new Set(checked.dependencies.commands)) {
        if (name === 'python3') continue
        const path = executable(name)
        if (!path) errors.push(skill.name + ' 需要 PATH 中的 ' + name + '。')
        else if (name === 'node' && path !== realpathSync(process.execPath))
          warnings.push(skill.name + ' 使用的 node 与预检解释器不同，请手动确认 Node.js 版本与脚本兼容。')
      }
    }
    const specs = new Set(checked.dependencies.python)
    if (skill.runtime?.python) specs.add(skill.runtime.python)
    const packages = skillPackages(checked)
    if (packages.length && status.status === 'ready') {
      try {
        resolveDependencies([checked])
      } catch {
        errors.push(skill.name + ' 无法确认 ' + packages.join('、') + ' 的模块文件及内容摘要。')
      }
      warnings.push(
        skill.name +
          ' 需要第三方包 ' +
          packages.join('、') +
          '。这里只核对预供包。HG_CUSTOMIZATION_SKILL_PACKAGES 不会配置用户项目的 Python 搜索路径，请另行准备项目解释器并验证脚本入口。',
      )
    }
    if (
      !packages.length &&
      !specs.size &&
      !checked.dependencies.commands.includes('python3') &&
      !Object.keys(skill.files ?? {}).some((path) => path.endsWith('.py'))
    )
      continue
    if (!python) errors.push(skill.name + ' 需要 PATH 中的 python3。')
    else if (external) {
      const required = [...specs].join('、') || '3'
      warnings.push('未执行 PATH 中的自定义解释器，请手动确认 ' + skill.name + ' 所需 Python ' + required + '。')
    }
  }
  if (skills.some((s) => s.kind === 'mcp')) {
    if (target === 'pi') warnings.push('请审查项目并授予 Pi 项目访问权限，确认已启用 MCP 并核对 pi mcp list --json。')
    if (target === 'deepseek-harness') warnings.push(deepseekLaunchGuide())
    if (process.platform !== 'linux') errors.push('本地 MCP 服务需要 Linux。')
    if (
      disabled('/proc/sys/kernel/unprivileged_userns_clone') ||
      disabled('/proc/sys/user/max_user_namespaces')
    )
      errors.push('本机未启用普通用户所需的用户命名空间。')
    const bwrap = executable('bwrap')
    let compatible = false
    try {
      compatible = !!bwrap && supportsIsolation(bwrap)
    } catch {
      /* Unreadable executable. */
    }
    if (!compatible)
      errors.push(
        '未找到可确认支持 --disable-userns 的 bwrap。请将兼容的 Bubblewrap 加入 PATH，或按 README 调整 command。',
      )
    else warnings.push('请手动运行 bwrap --disable-userns --version 核对选项，并另行确认用户命名空间可用。')
    try {
      accessSync('/bin/python3', constants.X_OK)
      accessSync(join('/usr/lib', basename(realpathSync('/bin/python3')), 'runpy.py'), constants.R_OK)
    } catch {
      errors.push('MCP 需要 /bin/python3 和 /usr/lib 下对应的 Python 标准库。')
    }
    const arch = process.arch === 'arm64' ? 'aarch64' : 'x86_64'
    if (
      !['/usr/lib/' + arch + '-linux-gnu', '/usr/lib64', '/usr/lib'].some((dir) =>
        existsSync(join(dir, 'libseccomp.so.2')),
      )
    )
      errors.push('MCP 需要系统库 libseccomp.so.2。')
  }
  return { errors, warnings }
}
