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
import { matchesVersion, skillPackages } from './dependency-runtime.ts'
import { detectDependencies } from './import-dependencies.ts'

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

export function checkRuntime(skills: Skill[], harness?: Harness, version?: string) {
  const errors: string[] = []
  const warnings: string[] = []
  const target = harness ?? skills.find((s) => s.runtime?.harness)?.runtime?.harness
  if (target) {
    if (!executable(target)) errors.push('请将 ' + target + ' 命令加入 PATH。')
    if (version) warnings.push('请手动核对 ' + target + ' --version 与交付版本 ' + version + '。')
  } else if (!executable('codex') && !executable('pi')) {
    errors.push('PATH 中未找到 codex 或 pi。')
  }
  const python = executable('python3')
  for (const skill of skills) {
    // Recheck actual attachments, including older ZIPs whose manifests
    // predate portable dependency fields. Do not trust a producer's verdict.
    const checked = { ...skill, dependencies: detectDependencies(skill) }
    const status = dependencyStatus(checked)
    if (status.status !== 'ready') errors.push(...status.reasons.map((reason) => skill.name + ' ' + reason))
    if (skill.kind === 'mcp') continue
    const specs = new Set(checked.dependencies.python)
    if (skill.runtime?.python) specs.add(skill.runtime.python)
    const packages = skillPackages(checked)
    if (packages.length)
      warnings.push(
        skill.name +
          ' 需要第三方包 ' +
          packages.join('、') +
          '。仅核对指定目录中的发行元数据，请确认项目解释器也能加载这些包。',
      )
    if (
      !packages.length &&
      !specs.size &&
      !Object.keys(skill.files ?? {}).some((path) => path.endsWith('.py'))
    )
      continue
    if (!python) errors.push(skill.name + ' 需要 PATH 中的 python3。')
    else
      for (const spec of specs) {
        const minor = /^python3\.(\d+)$/.exec(basename(python))?.[1]
        if (!minor) warnings.push('请手动确认 ' + skill.name + ' 所需 Python ' + spec + '。')
        else if (!matchesVersion('3.' + minor, spec))
          errors.push(skill.name + ' 需要 Python ' + spec + '，PATH 中识别到 3.' + minor + '。')
      }
  }
  if (skills.some((s) => s.kind === 'mcp')) {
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
