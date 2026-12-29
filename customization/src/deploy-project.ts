import { addSkillFile } from './skill-files.ts'
import { unzipSync } from 'fflate'
import { createHash } from 'node:crypto'
import { accessSync, constants, lstatSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { Harness, Skill } from '../contract.ts'
import { skillRuntimeFields, validateSkillPath } from './bundle-files.ts'
import { mcpServerId } from './mcp.ts'
import { componentDigest, validateStoredComponents } from './components.ts'
import { needsDependencyLock, projectHarness, verifiedProjectFiles, verifyDependencyLock } from './delivery.ts'
import { deliveryProfiles } from './environments/runtime-archive.ts'
import { projectPackages, pythonLauncher, pythonRoot } from './deploy-python.ts'
import { bindDependencyLock, DependencyEnvironmentError, prepareSkillDependencies, pythonBuildNotice, verifyOfflineDependencies } from './dependency-runtime.ts'
import { fixedFileDigest } from './fixed-runtime.ts'
import { checkRuntime } from './deploy-runtime.ts'
import { HARNESSES, isHarness, mcpPaths } from './harness.ts'
import type { PackageDiagnostic } from './wheel-source.ts'
import { applyFiles, receiptPath, type FileOperation, type InstalledProject } from './deploy-files.ts'
import { parseMetadata, receipts, restoreReceipt } from './registry-manifest.ts'
import { checkBytes } from './registry-source.ts'
import { checkedEntries } from './delivery-report.ts'

const invalid = '交付包缺少文件、含额外文件或与清单不一致，请重新下载完整 ZIP。'
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const rootFiles = new Set(['manifest.json', 'README.md', 'AGENTS.md', ...HARNESSES.map((id) => mcpPaths(id).archive)])

// Keep all bytes in memory. Only accept the portable delivery layout. No
// extracted path can point at a host file, configuration or executable.
export function inspectZip(bytes: Uint8Array) {
  const names = new Set<string>()
  let total = 0
  checkBytes(bytes.byteLength)
  const files = unzipSync(bytes, {
    filter({ name, size, originalSize, compression }) {
      if (names.has(name) || ![0, 8].includes(compression) || (!compression && originalSize !== size))
        throw new Error(invalid)
      if (!rootFiles.has(name)) {
        const helper = /^skills\/[a-z0-9-]+\/(.+)$/.exec(name)?.[1]
        if (!helper) throw new Error(invalid)
        if (helper !== 'SKILL.md') validateSkillPath(helper)
      }
      checkBytes((total += originalSize))
      names.add(name)
      return true
    },
  })
  function raw(path: string) {
    if (!names.delete(path)) throw new Error(invalid)
    return files[path]
  }
  const read = (path: string) => decoder.decode(raw(path))
  const text = read('manifest.json')
  read('README.md')
  const metadata = parseMetadata(text)
  const { harness, harnessVersion, harnessSha256, dependencyLock, taskEnvironments } = metadata as {
    harness?: Harness; harnessVersion?: string; harnessSha256?: unknown; dependencyLock?: unknown; taskEnvironments?: unknown
  }
  const profiles = deliveryProfiles(taskEnvironments)
  if (harness !== undefined && !isHarness(harness)) throw new Error(invalid)
  if (harnessSha256 !== undefined && (typeof harnessSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(harnessSha256)))
    throw new Error(invalid)
  if (
    harnessVersion !== undefined &&
    (typeof harnessVersion !== 'string' || !/^[a-zA-Z0-9._+-]+$/.test(harnessVersion))
  )
    throw new Error(invalid)
  const skills: Skill[] = []
  for (const row of receipts(text).values()) {
    const markdown = read(row.path + '/SKILL.md')
    if (skillRuntimeFields(markdown ?? '').length)
      throw new Error('组件的 SKILL.md 头部声明了不支持的工具或运行时能力。')
    const skill: Skill = { name: row.name, summary: row.name, markdown, files: {} }
    for (const path of row.files)
      if (path !== 'SKILL.md') addSkillFile(skill, path, raw(row.path + '/' + path))
    skill.origin = restoreReceipt(skill, row)
    if (row.pluginGroup) skill.pluginGroup = row.pluginGroup
    if (componentDigest(skill) !== row.sha256) throw new Error(skill.name + ' 的组件摘要不一致，请核对来源。')
    skills.push(skill)
  }
  if (!skills.length || (harnessVersion && (!harness || !Array.isArray(metadata.plugins)))) throw new Error(invalid)
  if (needsDependencyLock(skills) && dependencyLock === undefined)
    throw new Error('交付包缺少依赖锁，请重新下载完整 ZIP。')
  bindDependencyLock(skills, dependencyLock)
  const target = harness ?? projectHarness(skills)
  const native = verifiedProjectFiles(skills, target, read)
  if (names.size) throw new Error(invalid)
  const requiredEntries = checkedEntries(skills, metadata.requiredEntries)
  return { archive: bytes, skills, harness, harnessVersion, harnessSha256, target, native, dependencyLock, profiles, files, requiredEntries,
    sha256: createHash('sha256').update(bytes).digest('hex') }
}

// Do not load the target's configuration. An existing file requires a manual
// merge even when it contains no conflicting section with an obvious name.
function conflicts(project: string, { skills, native, sha256, target, dependencyLock }: ReturnType<typeof inspectZip>, installed = false) {
  const root = resolve(project)
  if (realpathSync.native(root) !== root || !lstatSync(root).isDirectory())
    throw new Error('请选择已存在且路径不含符号链接的项目目录。')
  const errors: string[] = []
  function available(relative: string, conflict: string, writing = true) {
    // Installed paths are checked against the receipt below. Other files
    // may shadow a component even after a successful installation.
    if (installed && writing) return
    const parts = relative.split('/')
    const file = parts.pop()!
    let dir = root
    for (const part of parts) {
      const child = join(dir, part)
      const info = lstatSync(child, { throwIfNoEntry: false })
      if (!info) break
      if (!info.isDirectory()) {
        errors.push(relative + ' 的上级路径含符号链接或非目录。')
        return
      }
      dir = child
    }
    if (lstatSync(join(root, relative), { throwIfNoEntry: false })) {
      errors.push(relative + ' 已存在。' + conflict)
      return
    }
    if (!writing) return
    try {
      accessSync(dir, constants.W_OK | constants.X_OK)
    } catch {
      errors.push(file + ' 缺少目录写入权限。')
    }
  }
  for (const skill of skills) {
    available('.agents/skills/' + skill.name, '请先核对并备份同名目录，避免合并旧文件。')
    // DSH prefers .dsh/skills over .agents/skills and also loads flat Markdown.
    if (target === 'deepseek-harness') {
      const collision = 'DeepSeek Harness 可能加载已有的同名技能，请核对技能来源。'
      available('.dsh/skills/' + skill.name, collision, false)
      available('.dsh/skills/' + skill.name + '.md', collision, false)
      available('.agents/skills/' + skill.name + '.md', collision, false)
    }
  }
  const packages = projectPackages(skills, sha256, dependencyLock)
  if (packages) {
    if (root.includes(':')) errors.push('项目路径含 PATH 分隔符，无法启用项目 Python 环境。')
    available(pythonRoot(packages), '请检查现有的项目 Python 环境。')
  }
  available(receiptPath(sha256), '请检查上次安装的回执。')
  if (native['AGENTS.md']) {
    available('AGENTS.md', '请审阅并手动合并项目指令区块。')
    if (lstatSync(join(root, 'AGENTS.override.md'), { throwIfNoEntry: false }))
      errors.push('AGENTS.override.md 可能遮蔽项目指令。')
  }
  if (target && native[mcpPaths(target).project]) {
    const names = skills.filter((s) => s.kind === 'mcp').map((s) => mcpServerId(s.name, target))
    const message = '请核对并手动合并 MCP 服务 ' + names.join('、') + '。'
    available(mcpPaths(target).project, message)
    // OpenCode can also discover project configuration under these names.
    if (target === 'opencode')
      for (const path of ['opencode.json', '.opencode/opencode.json', '.opencode/opencode.jsonc'])
        available(path, message, false)
  }
  return [...new Set(errors)]
}

type Bundle = ReturnType<typeof inspectZip>
type ProjectAction = 'install' | 'check-installed' | 'remove'
export type ProjectOperation = FileOperation & { action: ProjectAction; diagnostics?: PackageDiagnostic[] }

// CLI and managed sessions use the same project installer. The CLI discovers
// commands on PATH. The service starts its pinned runtime in isolation instead.
function applyProject(
  bundle: Bundle, project: string, action: 'check' | ProjectAction,
  managed?: { paths: string[]; authorize?: () => void; operation?: ProjectOperation },
  offlineLock?: Awaited<ReturnType<typeof verifyOfflineDependencies>> | null,
) {
  const { skills, harness, harnessVersion, target, native } = bundle
  const packages = projectPackages(skills, bundle.sha256, bundle.dependencyLock)
  const launcher = packages && pythonLauncher(packages)
  const paths = [
    ...skills.map((skill) => '.agents/skills/' + skill.name + '/'),
    ...Object.keys(native),
    ...(packages ? [pythonRoot(packages) + '/'] : []),
  ]
  if (action === 'remove') {
    applyFiles(project, bundle, action, packages, managed?.paths, managed?.operation)
    return { ok: true, action, harness, harnessVersion, paths, errors: [], warnings: [] }
  }
  const { errors, warnings } = checkRuntime(skills, target, harnessVersion,
    action === 'check-installed' || offlineLock !== undefined, !!managed)
  if (bundle.profiles.length)
    warnings.push('轻量包只附带任务环境清单。若要复现原业务试验，请另行准备清单中的运行时和其他环境组件。')
  try {
    const notice = pythonBuildNotice(bundle.dependencyLock)
    if (notice) warnings.push(notice)
    if (packages && action === 'check-installed' && skills.some(s => s.wheels)) {
      const { lock } = packages
      if (!lock.python || (lock.node && lock.node.sha256 !== fixedFileDigest(process.execPath))) throw new Error()
    } else {
      if (offlineLock === null) throw new Error()
      verifyDependencyLock(skills, bundle.dependencyLock, offlineLock)
    }
  } catch {
    const reason = '无法重现清单中的运行条件，请核对脚本、解释器和依赖文件。' +
      (action === 'check-installed' ? '请保留修改并核对安装回执。' :
        skills.some(skill => skill.wheels) ? '请检查本地 wheel 来源、uv 和缓存。预检离线，获准联网取包时可用 install --allow-package-download。' : '')
    if (managed) throw new DependencyEnvironmentError(reason)
    errors.push(reason)
  }
  if (!harness || !harnessVersion) warnings.push('单独导出的组件没有整包重装结论，请核对目标环境并另行试用。')
  const installed = new Set(skills.map((s) => s.name))
  const missing = new Set<string>()
  for (const skill of skills) {
    for (const dep of skill.requires ?? []) {
      if (installed.has(dep.name)) continue
      if (dep.optional) warnings.push(skill.name + ' 未随附可选依赖 ' + dep.name + '，请核对回退方式。')
      else missing.add(dep.name)
    }
    for (const gap of skill.plugin?.gaps ?? []) warnings.push(skill.plugin!.id + ' 未适配能力，' + gap)
  }
  if (missing.size)
    errors.push('缺少必需组件 ' + [...missing].join('、') + '。请核对外部依赖或下载完整组合。')
  else if (!errors.length) validateStoredComponents(skills, target)
  errors.push(...conflicts(project, bundle, action === 'check-installed'))
  if (action === 'check-installed') {
    try {
      for (const { path, missing } of applyFiles(project, bundle, 'verify', packages, managed?.paths, managed?.operation))
        errors.push(path + (missing
          ? packages && path.startsWith(pythonRoot(packages) + '/')
            ? ' 缺少所有者执行权限。请核对后恢复启动器或依赖文件权限。'
            : ' 缺少所有者执行权限。可用 ' + (path.endsWith('.py') ? 'python3' : 'node') +
              ' 调用，或在核对脚本来源后恢复所有者执行权限。'
          : ' 存在额外执行权限。请在使用前核对文件权限。'))
    } catch {
      errors.push('安装回执、组件内容或目录与原包不一致，或无法安全读取。现有文件已保留。请使用原始 ZIP 核对。')
    }
  }
  if (!errors.length && action === 'install') {
    managed?.authorize?.()
    applyFiles(project, bundle, action, packages, managed?.paths, managed?.operation)
  }
  return {
    ok: !errors.length,
    launcher,
    action,
    harness,
    harnessVersion,
    paths,
    errors,
    warnings: [...new Set(warnings)],
  }
}

export async function deploy(bundle: Bundle, project: string, action: 'check' | ProjectAction) {
  const offlineLock = action === 'check' && bundle.skills.some(skill => skill.wheels)
    ? await verifyOfflineDependencies(bundle.skills).catch(() => null) : undefined
  return applyProject(bundle, project, action, undefined, offlineLock)
}

export function managedProject(
  bundle: Bundle, project: string, action: ProjectAction, authorize?: () => void,
  operation?: ProjectOperation,
): { paths: string[]; runtime: InstalledProject } {
  const paths: string[] = []
  const result = applyProject(bundle, project, action, { paths, authorize, operation })
  if (!result.ok) throw new Error(result.errors.join(' '))
  const launcher = 'launcher' in result && result.launcher ? '/work/' + result.launcher : undefined
  return { paths, runtime: { project, launcher } }
}

export async function restoreWheels(
  skills: Skill[], allowDownload: boolean, signal?: AbortSignal, diagnostics?: PackageDiagnostic[],
) {
  if (!skills.some(skill => skill.wheels)) return skills
  const prepared = await prepareSkillDependencies(skills.filter(skill => skill.wheels), {
    signal,
    allowDownload, diagnostics,
    // Source restrictions and content verification are enforced by the resolver.
    authorize: allowDownload ? () => signal?.throwIfAborted() : undefined,
  })
  let index = 0
  return skills.map(skill => skill.wheels ? prepared[index++] : skill)
}
