import { binaryFiles, skillFileBytes } from './skill-files.ts'
import { ActorUnavailable } from './trial-failure.ts'
import { EnvironmentIntegrityError, EnvironmentPending } from './environments/protocol.ts'
import { isNodeHelper, isPythonHelper, validText } from './bundle-files.ts'
import { projectInstructions } from './project-instructions.ts'
import { pluginPlan, validatePlugin } from './plugins.ts'
import { checkPins } from './dependency-pins.ts'
import { compatibleLock, DependencyError, DependencyEnvironmentError, pythonBuildNotice, resolveDependencies, skillPackages, usesNode, usesPython } from './dependency-runtime.ts'
import type { InstalledProject } from './deploy-files.ts'
import { pythonPrerequisites } from './deploy-python.ts'
import type { inspectZip, ProjectOperation } from './deploy-project.ts'
import { portableMcpConfig } from './mcp.ts'
import { deepseekLaunchGuide } from './deepseek-mcp.ts'
import { harnessName, mcpPaths } from './harness.ts'
import { strToU8, zipSync } from 'fflate'
import { lstat, mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { Answer, Harness, Origin, Skill, Verdict } from '../contract.ts'
import { assembleComponents, componentDigest, validateComponent, validateComponents, validateStoredComponents } from './components.ts'
import { check, needsTerminal, recordCheck, summarizeEntries } from './delivery-report.ts'
import { fixedNativeDigest } from './fixed-runtime.ts'
import { exportOptions } from './delivery-export.ts'
import type { DeliveryReport, RequiredEntries, ProbeResult } from './delivery-contract.ts'
import type { InstallProbe } from './delivery-probe.ts'

export type Install = {
  project: string
  deployment?: { runtime: InstalledProject; paths: string[] }
  name: string
  names?: string[]
  skills?: Skill[]
  mcpConfig?: Uint8Array
  harnessBin?: string
  launcher?: string
  version?: string
  signal: AbortSignal
}

export type Reinstall = ((input: Install) => Promise<void>) & {
  verifyRemoved?: (input: Install) => Promise<void>
  checksInstructionContext?: boolean
}

export type DeliveryEnvironment = {
  id: string
  digest: string
  components: { id: string; type: string }[]
  runtimes: ReturnType<typeof import('./environments/runtime-component.ts').runtimeManifest>
}

export type DeliveryInfo = {
  report?: DeliveryReport
  requiredEntries?: RequiredEntries
  taskEnvironments?: DeliveryEnvironment[]
  expectedDependencies?: string[]
  probes?: InstallProbe[]
  nativeProbes?: boolean
  executions?: () => Answer['executions']
  harness?: Harness
  harnessBin?: string
  authorize?: () => void
  checkedLauncher?: () => string | undefined
  smoke?: (restored: Skill[], installed: InstalledProject) => Promise<Verdict>
  onBundle?: (archiveSha256: string) => void
  onOperation?: (operation: ProjectOperation) => void
  onProbe?: (result: ProbeResult) => void
  onCheck?: (step: 'install' | 'smoke' | 'remove', status: Verdict['status']) => void
}

// Standalone exports lack a tested harness. Preserve the historical Codex
// configuration for portable services unless a runtime explicitly targets a CLI.
export function projectHarness(skills: Skill[]) {
  return skills.find((s) => s.runtime?.harness)?.runtime?.harness ??
    (skills.some((s) => s.kind === 'mcp') ? 'codex' : undefined)
}

// Ship inspectable native configuration separately. Never unpack a user's
// supplied config into a trusted harness configuration directory.
export function projectFiles(skills: Skill[], harness: Harness = projectHarness(skills) ?? 'codex') {
  const files: Record<string, string> = {}
  const rules = projectInstructions(skills)
  if (rules) files['AGENTS.md'] = rules
  if (skills.some((s) => s.kind === 'mcp')) {
    const config = portableMcpConfig(skills, harness)
    if (!config) throw new Error('未能生成 MCP 配置。')
    files[mcpPaths(harness).archive] = config
  }
  return files
}

// Identical mapping for fresh deliveries and a user's downloaded ZIP.
export function verifiedProjectFiles(skills: Skill[], harness: Harness | undefined, read: (path: string) => string) {
  const mcp = mcpPaths(harness ?? 'codex')
  const native: Record<string, string> = {}
  for (const [path, expected] of Object.entries(projectFiles(skills, harness))) {
    const content = read(path)
    if (content !== expected) throw new Error(path + ' 与组件清单不一致。')
    native[path === mcp.archive ? mcp.project : path] = content
  }
  return native
}

export function needsDependencyLock(skills: Skill[]) {
  return skills.some(skill => usesPython(skill) || usesNode(skill))
}

export function dependencyLock(skills: Skill[], resolved?: ReturnType<typeof resolveDependencies>) {
  if (!needsDependencyLock(skills)) return
  const lock = resolved ?? resolveDependencies(skills)
  checkPins(skills, lock)
  return lock
}

export function verifyDependencyLock(skills: Skill[], lock: unknown, resolved?: ReturnType<typeof resolveDependencies>) {
  const actual = needsDependencyLock(skills) ? resolved ?? resolveDependencies(skills) : undefined
  if (actual ? !compatibleLock(lock, actual) : lock !== undefined)
    throw new Error('脚本入口、解释器或包文件与交付锁不一致，请按清单准备依赖后重试。')
}

function runtimeInstructions(skills: Skill[], lock: ReturnType<typeof dependencyLock>) {
  const lines: string[] = []
  if (lock?.node) lines.push('Node.js 版本 ' + lock.node.version + '，SHA-256 ' + lock.node.sha256 + '。')
  if (skills.some(skill => Object.keys(skill.files ?? {}).some(isNodeHelper)))
    lines.push('从项目根目录用 `node .agents/skills/<组件名>/<组件内脚本路径>` 调用 .mjs 或 .cjs 文件。请核对 PATH 中 node 的版本。scripts/ 下首行指定无参数标准 node 解释器的 .mjs 和 .cjs 文件可直接执行。')
  const packages = [...new Set(skills.flatMap(skillPackages))]
  if (skills.some(skill => skill.kind !== 'mcp' && Object.keys(skill.files ?? {}).some(isPythonHelper)))
    lines.push('安装后从项目根目录使用安装结果中的启动器运行底座。它只为本次会话调整 PATH。用 `python3 .agents/skills/<组件名>/<组件内脚本路径>` 通过系统解释器调用脚本，支持 -u、-O、-W、-X 等常用选项。手动复制、绝对解释器路径、模块启动或自行重置 PATH 的终端需另验。仅 scripts/ 下首行指定常规 Python 3 解释器的 .py 文件可直接执行，固定解释器的首行会绕过启动器。')
  if (skills.some(skill => skill.kind !== 'mcp' && Object.keys(skill.files ?? {}).filter(isPythonHelper).length > 1))
    lines.push('自动安装会为多文件 Python 组件预留空的只读 __pycache__ 目录，请勿将文件放入其中。')
  if (packages.length) lines.push(
    '第三方 Python 包需求为 ' + packages.join('、') + '。轻量 ZIP 携带 dependencyLock，不含第三方包。请优先使用可信的 deploy.ts install 自动安装。',
    '优先使用本机已核实的缓存，缺少缓存时用 uv 从 HG_CUSTOMIZATION_WHEELHOUSE 指定的本地目录重建。对于来自 PyPI 的包，未指定本地目录时可为 install 或 verify 加 --allow-package-download，允许向 PyPI 查询和下载依赖。',
    '启动器按脚本位置加载对应组件的依赖。保留依赖文件的所有者执行位，不自动运行启动钩子，不把依赖目录加入 PATH。',
  )
  if (lock) lines.push(...pythonPrerequisites(lock))
  return lines
}

function nativeInstructions(skills: Skill[], harness: Harness) {
  const lines: string[] = []
  if (skills.some((s) => s.kind === 'instruction'))
    lines.push(
      '项目指令会在会话开始时加载。请将 `AGENTS.md` 放到项目根目录。已有该文件时先审阅并合并有名称标记的区块，避免覆盖已有规则。卸载时只删除本包添加的区块。',
    )
  if (skills.some((s) => s.kind === 'mcp')) {
    const { archive, project } = mcpPaths(harness)
    const command = harness === 'opencode' ? 'command[0]' : 'command'
    const review = '审查脚本和 `' + archive + '`，确认项目和用户配置中的服务名没有冲突。'
    const remove = '卸载时先关闭会话，移除对应配置，再删除组件目录。'
    lines.push(
      '本地 MCP 服务需要 Linux、可用的用户命名空间、`/bin/python3`、`/usr/lib` 下的标准库和 `libseccomp.so.2`。运行 `bwrap --disable-userns --version` 检查 Bubblewrap。若命令缺失或提示未知参数，请把配置里的 `' + command + '` 改成兼容的 Bubblewrap 绝对路径，保留全部隔离参数。',
    )
    if (harness === 'deepseek-harness') {
      lines.push(review + '将补丁复制到项目的 `' + project + '`，不要覆盖已有文件。' + deepseekLaunchGuide() + remove)
    } else {
      const section = { codex: 'mcp_servers', pi: 'mcpServers', opencode: 'mcp.servers' }[harness]
      const verify = harness === 'pi'
        ? '请核对 `autoEnableCodemode` 设置，明确授予项目访问权限并启用 MCP。运行 `pi mcp list --json`，确认服务已连接且工具列表非空。'
        : '请核对服务和工具列表后再调用。'
      lines.push(review + '将所需的 `' + section + '` 条目合入项目的 `' + project + '`。请在受信任的项目根目录启动 ' + harnessName(harness) + '。' + verify + remove)
    }
  }
  return lines
}

const deploymentGuide = '如已安装 HarnessGrad，请在可信的仓库根目录运行 `node customization/src/deploy.ts check 本包.zip 项目目录`，替换文件名和项目目录。该命令只检查文件、依赖和冲突，不执行包内代码。Linux 上审阅通过后可将 check 换成 install 自动安装。保留原 ZIP，核对现有安装时将 install 换成 check-installed，卸载时换成 remove。手动安装不产生卸载回执。'

// Per Plan Section 6.2 & 7.3 Phase 4: the ZIP README records ONLY stable facts
// (components, dependencies, target environment, installation, usage, verification,
// and uninstallation). Scores, business judgments, current recommendations, and
// mutable limitations are delivered with the report — updating advice never alters the ZIP.
function instructions(skills: Skill[], version: string, info: DeliveryInfo, lock: ReturnType<typeof dependencyLock>) {
  const harness = info.harness ?? 'codex'
  const app = harnessName(harness)
  return [
    '# ' + app + ' 项目组件安装说明',
    '',
    '目标环境为 ' + app + ' CLI ' + version + '。安装前请检查脚本、资料和许可。',
    '成绩、业务评价、当前建议和适用限制随交付报告单独提供，不写入本 ZIP。更新建议不会改变已验证的交付包。',
    '如需导回 HarnessGrad，请保留完整 ZIP。单独复制已安装的子目录会丢失清单中的类型、来源和依赖。',
    deploymentGuide,
    '准备好清单中的依赖后，在可信仓库运行 `node customization/src/deploy.ts verify 本包.zip --json`。该命令使用 install、check-installed 和 remove 的安装器，在空白项目中启动固定底座并核对所需权限，不调用线上模型。本地结果不改变服务端报告。受管终端的权限限制不会随安装包转移至用户项目。',
    ...(needsDependencyLock(skills) ? [
      '工具和 MCP 的 entry 为固定入口。清单的 requiredEntries 按组件名列出本版依赖的普通 Skill 脚本。组件对应空数组表示无需执行它的脚本。若随附脚本但未声明用途，请先核对对应的 SKILL.md。',
      '独立核对入口时为 verify 加上 --probes 样例.json。文件为数组，每项指定 component。脚本另填 entry、argv、inputs 和 outputs，MCP 另填 tool、arguments 和可选的 expectedText。脚本 outputs 填 {} 或 MCP 不填 expectedText 时仅核对调用。',
    ] : []),
    '清单的 plugins 列出本次采用的插件版本。components 是已适配并交付的组件，gaps 记录未适配能力。不要直接执行上游扩展、钩子或启动命令。',
    '请核对 `manifest.json` 中的来源、版本和运行环境。每个组件都附有 SKILL.md，资料、模板和脚本的入口由 entry 指定。必需依赖要一并安装，可选依赖未包含时需按技能说明处理。',
    '',
    ...runtimeInstructions(skills, lock),
    ...(info.taskEnvironments?.length ? [
      '任务环境',
      '',
      'manifest.json 的 taskEnvironments 保存公开组件和运行时锁。轻量包不含业务凭据、私有测试、仓库和仿真资产。复现原业务试验时请另行准备对应资源。',
      '',
    ] : []),
    skills.some(s => skillPackages(s).length) ? '手动复制组件（须另行配置依赖）' : '手动安装步骤',
    '',
    '1. 在目标项目根目录创建 `.agents/skills/`。',
    '2. 按下表复制每个完整目录，保留所有子目录和文件。若有同名目录，请先备份并移走旧版，不要合并目录，以免残留旧附件。',
    ...nativeInstructions(skills, harness).map((line) => '   - ' + line),
    ...(info.harness === 'opencode'
      ? ['   - 请在受信任的项目中启用 OpenCode 项目发现，确认项目技能来自 `.agents/skills/`，并检查同名技能是否遮蔽本包。']
      : []),
    '3. 在该项目重新打开 ' + app + '，检查组件列表，再用自己的输入试用。',
    '4. 卸载时只移除下列本次新增的目标目录。如有旧版备份，请还原并重新打开 ' +
      app +
      '，核实列表与安装前一致。',
    '',
    '| 解压后的目录 | 项目内的目标目录 |',
    '| --- | --- |',
    ...skills.map(({ name }) => '| `skills/' + name + '/` | `.agents/skills/' + name + '/` |'),
    '',
  ].join('\n')
}

export function portableOrigin(origin: Origin): Origin {
  if (!origin || typeof origin !== 'object') throw new Error('组件来源信息不完整。')
  const { id, version, author, license, source, upstreamId, upstreamVersion } = origin
  const fields = { id, version, author, license, source, upstreamId, upstreamVersion }
  if (origin.noAdaptation !== undefined && origin.noAdaptation !== true) throw new Error('请核对组件改编限制。')
  if (origin.licensePending !== undefined && origin.licensePending !== true) throw new Error('请核对组件许可状态。')
  if (origin.trialOnly !== undefined && origin.trialOnly !== true) throw new Error('请核对组件试用限制。')
  if (
    !id ||
    !version ||
    Object.values(fields).some((value) => value !== undefined && (!validText(value) || /[\r\n]/.test(value)))
  )
    throw new Error('请核对组件的来源标识、版本和许可。')
  for (const value of [id, upstreamId])
    if (value && /^[~/]|[\\:\s?#]|(^|\/)\.\.(\/|$)/.test(value)) throw new Error('组件来源标识不合法。')
  // Only retain the portable identity, never a local import path or a signed URL.
  if (source) {
    const url = URL.parse(source)
    if (
      source.trim() !== source ||
      /[\\?#\t]/.test(source) ||
      (url
        ? !/^https:\/\//i.test(source) || url.username || url.password
        : /^[/~]|:|(^|\/)\.\.(\/|$)/.test(source))
    )
      throw new Error('技能来源需使用公开链接或仓库相对路径。')
  }
  return {
    id,
    version,
    ...Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)),
    ...(origin.licensePending && { licensePending: true }),
    ...(origin.noAdaptation && { noAdaptation: true }),
    ...(origin.trialOnly && { trialOnly: true }),
  }
}

function component(skill: Skill, includeGroup = false) {
  const { name, kind = 'skill', entry, requires, runtime, history, files, origin, derivedFrom, plugin } = skill
  if (plugin !== undefined) validatePlugin(plugin)
  return {
    name,
    kind,
    plugin,
    ...(includeGroup && skill.pluginGroup && { pluginGroup: skill.pluginGroup }),
    dependencies: skill.dependencies,
    entry,
    sha256: componentDigest(skill),
    path: 'skills/' + name,
    files: ['SKILL.md', ...Object.keys(files ?? {}).sort()],
    binaryFiles: binaryFiles(skill),
    requires: requires?.map(({ name, sha256, optional }) => ({ name, sha256, optional })),
    runtime: runtime && { harness: runtime.harness, python: runtime.python, packages: runtime.packages },
    origin: origin === undefined ? undefined : portableOrigin(origin),
    derivedFrom: derivedFrom === undefined ? undefined : portableOrigin(derivedFrom),
    reuse: skill.reuse?.map(source => ({ ...source, origin: portableOrigin(source.origin) })),
    history: history?.map(({ name, sha256 }) => ({ name, sha256 })),
  }
}

type Files = Record<string, Uint8Array>
const mismatch = '交付包与试用版本的文件或清单不一致。'

function payload(skills: Skill[], harness: Harness) {
  const files: Files = {}
  for (const [path, text] of Object.entries(projectFiles(skills, harness))) files[path] = strToU8(text)
  for (const skill of skills) {
    const prefix = 'skills/' + skill.name + '/'
    files[prefix + 'SKILL.md'] = strToU8(skill.markdown)
    for (const path of Object.keys(skill.files ?? {})) files[prefix + path] = skillFileBytes(skill, path)
  }
  return files
}

// Never follow a link supplied in place of a component or its ancestors.
// A clean project starts empty and must be empty after removal.
async function checkTree(project: string, expected: string[]) {
  if (!(await lstat(project)).isDirectory()) throw new Error(mismatch)
  const directories = new Set<string>()
  const files = new Set<string>()
  for (const path of expected) {
    if (path.endsWith('/')) directories.add(path.slice(0, -1))
    else files.add(path)
    for (let dir = dirname(path); dir !== '.'; dir = dirname(dir)) directories.add(dir)
  }
  const pending = ['']
  while (pending.length) {
    const dir = pending.pop()!
    for (const entry of await readdir(join(project, dir), { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory() && directories.delete(path)) pending.push(path)
      else if (!entry.isFile() || !files.delete(path)) throw new Error(mismatch)
    }
  }
  if (files.size || directories.size) throw new Error(mismatch)
}

// Inspect the clean project before the native CLI sees it. A configuration
// file, link, undeclared helper or leftover component invalidates the probe.
export async function nativeProject(input: Install, phase: 'installed' | 'removed', harness: Exclude<Harness, 'codex'>) {
  const { project, name, names = [name], skills, signal } = input
  signal.throwIfAborted()
  const manifest = new Set(names)
  if (!manifest.has(name) || manifest.size !== names.length ||
      names.some((id) => !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id)) ||
      (skills && (skills.length !== names.length || skills.some((item) => !manifest.has(item.name)))))
    throw new Error('请检查重装清单中的技能名称和项目配置。')
  if (skills && input.deployment) validateStoredComponents(skills, harness)
  else if (skills) validateComponents(skills, harness)
  const active = phase === 'installed' ? skills ?? [] : []
  const instructions = projectInstructions(active)
  const config = portableMcpConfig(active, harness)
  if (config ? !input.mcpConfig || !Buffer.from(config).equals(input.mcpConfig) : input.mcpConfig !== undefined)
    throw new Error(harnessName(harness) + ' 的 MCP 配置与组件清单不一致。')
  const files = new Map<string, string | Buffer | undefined>()
  if (phase === 'installed') {
    if (instructions) files.set('AGENTS.md', instructions)
    if (config) files.set(mcpPaths(harness).project, config)
    for (const id of names) {
      const dir = '.agents/skills/' + id + '/'
      const skill = skills?.find((item) => item.name === id)
      files.set(dir + 'SKILL.md', skill?.markdown)
      if (skill) for (const file of Object.keys(skill.files ?? {})) files.set(dir + file, skillFileBytes(skill, file))
    }
  }
  try {
    const expected = phase === 'installed'
      ? input.deployment?.paths ?? [...files.keys()]
      : input.deployment ? [] : ['.agents/skills/']
    await checkTree(project, expected)
    for (const [path, content] of files) {
      signal.throwIfAborted()
      const file = join(project, path)
      const stat = await lstat(file)
      if (!stat.isFile() || stat.nlink !== 1 ||
          (content !== undefined && !(await readFile(file)).equals(Buffer.from(content)))) throw new Error(mismatch)
    }
  } catch {
    signal.throwIfAborted()
    const issue = phase === 'installed' ? '重装后的技能与清单不符' : '卸载后的项目仍有残留或目录异常'
    throw new Error(harnessName(harness) + ' ' + issue + '，请检查 .agents/skills 和 AGENTS.md。')
  }
  signal.throwIfAborted()
  return { names, instructions, skills: active }
}

async function smoke(info: DeliveryInfo, restored: Skill[], signal: AbortSignal, installed: InstalledProject) {
  signal.throwIfAborted()
  if (!info.smoke) return
  info.authorize?.()
  let status: Verdict['status'] = 'uncertain'
  try {
    const verdict = await info.smoke(restored, installed)
    signal.throwIfAborted()
    status = verdict.status
  } catch (error) {
    signal.throwIfAborted()
    if (error instanceof EnvironmentIntegrityError || error instanceof EnvironmentPending || error instanceof ActorUnavailable) throw error
    throw new Error('重装后执行代表性任务时出错，请查看交付检查记录并重试。')
  } finally {
    if (!signal.aborted) info.onCheck?.('smoke', status)
  }
  // The business verdict limits recommendations. Installation, safety and cleanup are checked independently.
}

async function remove(input: Install, verify: Reinstall, info: DeliveryInfo, removeFiles: () => void) {
  const { project, signal } = input
  try {
    removeFiles()
    await checkTree(project, [])
    if (verify.verifyRemoved) {
      // A smoke trial can take long enough for the pinned file to change.
      await verify.verifyRemoved({ ...input, launcher: info.checkedLauncher?.() })
      await checkTree(project, [])
    }
    signal.throwIfAborted()
  } catch (error) {
    if (!signal.aborted) info.onCheck?.('remove', 'fail')
    throw error
  }
  info.onCheck?.('remove', verify.verifyRemoved ? 'pass' : 'uncertain')
}

export async function deliverBundle(
  skills: Skill[],
  version: string,
  signal: AbortSignal,
  verify: Reinstall,
  info: DeliveryInfo = {},
): Promise<Uint8Array> {
  signal.throwIfAborted()
  const harness = info.harness ?? 'codex'
  // Lock a stable source for byte checks across asynchronous probes.
  skills = structuredClone(assembleComponents(skills, harness))
  const files = payload(skills, harness)
  const lock = dependencyLock(skills)
  files['README.md'] = strToU8(instructions(skills, version, info, lock))
  if (lock && info.expectedDependencies?.some(sha256 => sha256 !== lock.sha256))
    throw new Error('本次依赖与定制时的执行回执不一致，请恢复对应版本后重试。')
  // Only stable installation facts belong in the ZIP.
  const manifest = {
    harness,
    harnessVersion: version,
    requiredEntries: info.requiredEntries,
    plugins: pluginPlan(skills, harness),
    components: skills.map(skill => component(skill, true)),
    dependencyLock: lock,
    ...(info.taskEnvironments?.length && { taskEnvironments: info.taskEnvironments }),
    ...(info.harnessBin && info.report && { harnessSha256: fixedNativeDigest(harness, info.harnessBin) }),
  }
  files['manifest.json'] = strToU8(JSON.stringify(manifest, null, 2) + '\n')
  const archive = zipSync(files, { mtime: new Date(2000, 0, 1) })
  const { inspectZip } = await import('./deploy-project.ts')
  const bundle = inspectZip(archive)
  const restored = bundle.files
  if (Object.keys(files).length !== Object.keys(restored).length ||
      Object.entries(files).some(([path, expected]) => !restored[path] || !Buffer.from(expected).equals(restored[path])))
    throw new Error(mismatch)
  info.onBundle?.(bundle.sha256)
  await verifyArchive(bundle, signal, verify, info)
  return archive
}

// All reinstall paths start with a checked ZIP. No builder metadata or
// package directories from the research session are available to the actor.
export async function verifyArchive(
  bundle: ReturnType<typeof inspectZip>, signal: AbortSignal, verify: Reinstall, info: DeliveryInfo,
  allowDownload = false,
) {
  const { managedProject, restoreWheels } = await import('./deploy-project.ts')
  let project: string | undefined
  let installed = false
  const { skills, harness, harnessVersion: version, dependencyLock: lock, profiles } = bundle
  if (!harness || !version || (info.report && (info.report.target.harness !== harness ||
      info.report.target.version !== version))) throw new Error(mismatch)
  const names = skills.map((skill) => skill.name)
  const report = info.report
  if (report) {
    const notify = info.onCheck
    info = { ...info, onCheck(step, status) {
      recordCheck(report, step, status)
      if (step !== 'smoke' && status === 'pass' && skills.some(skill => skill.kind === 'instruction')) {
        report[step].detail += verify.checksInstructionContext
          ? (step === 'install' ? '本机模拟请求已包含 AGENTS.md 指令。' : '本机模拟请求已不含 AGENTS.md 指令。')
          : (step === 'install' ? '已核对 AGENTS.md 文件内容。' : '已核对 AGENTS.md 文件移除。') +
            '此项未核对模型请求上下文。'
      }
      notify?.(step, status)
    } }
    if (report.format === 'lightweight') {
      report.archiveSha256 = bundle.sha256
      report.build = check('pass', '已核对轻量 ZIP 中的清单、配置和文件。' +
        (profiles.length ? '任务环境仅附公开清单，未在验装时复现。' : ''))
    } else {
      report.build = check('pass', '完整包逐字节匹配。使用受信任的本机底座验装内嵌轻量包，未运行完整包的启动器或底座。')
    }
  }
  try {
    const matchRuntime = () => {
      signal.throwIfAborted()
      if (bundle.harnessSha256 !== undefined &&
          (!info.harnessBin || fixedNativeDigest(harness, info.harnessBin) !== bundle.harnessSha256))
        throw new Error('当前底座与交付时的文件摘要不符，请重新核对所选版本。')
    }
    matchRuntime()
    if (report) {
      if (lock) report.target.dependencySha256 = (lock as { sha256: string }).sha256
      if (report.format === 'lightweight') exportOptions(skills, report, info.harnessBin, profiles)
    }
    const diagnostics: ProjectOperation['diagnostics'] = info.onOperation ? [] : undefined
    function operate(directory: string, action: ProjectOperation['action']) {
      const operation: ProjectOperation | undefined = info.onOperation
        ? { action, files: [], ...(action === 'install' && diagnostics?.length && { diagnostics }) } : undefined
      try {
        return managedProject(bundle, directory, action, info.authorize, operation)
      } catch (error) {
        if (operation) operation.error ??= (error as NodeJS.ErrnoException)?.code ??
          (error instanceof Error ? error.message : '项目文件操作失败。')
        throw error
      } finally {
        if (operation) info.onOperation?.(operation)
      }
    }
    info.authorize?.()
    try {
      bundle.skills = await restoreWheels(skills, allowDownload, signal, diagnostics)
    } catch (error) {
      info.onOperation?.({ action: 'install', files: [], diagnostics,
        error: error instanceof DependencyError ? error.message : '未能按交付锁恢复项目依赖。' })
      signal.throwIfAborted()
      if (report) report.build = check('fail', '未能按锁恢复项目依赖，请核对 wheel 来源、缓存及取包授权。')
      throw new Error('未能按交付锁恢复项目依赖。')
    }
    project = await mkdtemp(join(tmpdir(), 'hg-reinstall-'))
    matchRuntime()
    const deployment = operate(project, 'install')
    const notice = pythonBuildNotice(lock)
    if (report && notice) report.build.detail += notice
    const input = { project, deployment, name: names[0], names, harnessBin: info.harnessBin, version, signal, skills: bundle.skills }
    const mcpConfig = bundle.files[mcpPaths(harness).archive]
    await checkTree(project, deployment.paths)
    info.authorize?.()
    await verify({
      ...input, skills: structuredClone(input.skills), names: [...names],
      launcher: info.checkedLauncher?.(), mcpConfig: mcpConfig ? Uint8Array.from(mcpConfig) : undefined,
    })
    matchRuntime()
    await checkTree(project, deployment.paths)
    operate(project, 'check-installed')
    installed = true
    info.onCheck?.('install', 'pass')
    try {
      if (info.nativeProbes && report) {
        const { probeEntries } = await import('./delivery-probe.ts')
        await probeEntries({ ...input, launcher: info.checkedLauncher?.() }, report, info.probes, info.authorize, info.onProbe)
      }
      await smoke(info, structuredClone(input.skills), signal, deployment.runtime)
      if (report?.terminal.status === 'not-applicable' && needsTerminal(input.skills, info.executions?.())) {
        report.terminal = report.permissions = check('uncertain', '装后观察到组件脚本调用，尚未核实终端权限。')
        if (info.nativeProbes) {
          const { probeTerminal } = await import('./delivery-terminal.ts')
          signal.throwIfAborted()
          info.authorize?.()
          await probeTerminal({ ...input, launcher: info.checkedLauncher?.() }, report)
        }
      }
      try {
        matchRuntime()
        operate(project, 'check-installed')
      } catch (error) {
        info.onCheck?.('install', 'fail')
        throw error
      }
    } finally {
      if (report) summarizeEntries(report, info.executions?.())
      if (!signal.aborted) await remove(input, verify, info, () => operate(input.project, 'remove'))
    }
    if (report && (report.terminal.status === 'fail' || report.permissions.status === 'fail' ||
        report.entries.some(e => e.required && e.tool.status === 'fail')))
      throw new Error('重装后的终端、权限或工具检查失败。任务成绩已单独记录，请查看交付报告。')
    signal.throwIfAborted()
  } catch (error) {
    if (!installed && !signal.aborted) info.onCheck?.('install', 'fail')
    if (report && error instanceof DependencyEnvironmentError)
      report.install.detail += '请按 README.md 核对插件的解释器和锁定依赖。'
    for (const option of report?.formats ?? []) {
      if (!option.available) continue
      option.available = false
      option.reason = '本次交付检查未通过或未完成。'
    }
    throw error
  } finally {
    if (project) await rm(project, { recursive: true, force: true })
  }
}

export function deliver(skill: Skill, version: string, signal: AbortSignal, verify: Reinstall) {
  return deliverBundle([skill], version, signal, verify)
}

// Standalone registry exports declare their dependencies without packaging
// the whole graph. Full combinations are checked again at delivery.
export function exportSkill(skill: Skill, target?: Harness): Uint8Array {
  validateComponent(skill, target)
  const harness = target ?? projectHarness([skill]) ?? 'codex'
  const files = payload([skill], harness)
  const lock = dependencyLock([skill])
  files['manifest.json'] = strToU8(JSON.stringify({
    harness: target, components: [component(skill)], dependencyLock: lock,
  }, null, 2) + '\n')
  const selected = target
    ? '清单中的 harness 仅表示导出时选择的 ' + harnessName(target) + ' 项目配置格式。此单组件包未验装。\n'
    : skill.kind === 'mcp' && !skill.runtime?.harness
      ? '此服务未限定答题底座。单独导出时默认提供 Codex 配置，也可指定 Pi、OpenCode 或 DeepSeek Harness 后重新导出。\n'
      : ''
  files['README.md'] = strToU8(
    '这是单个组件的导出包。请先核对 manifest.json 中的运行环境、依赖、来源和许可。\n' +
      selected +
      deploymentGuide + '\n' +
      '清单中组件的 plugin.gaps 标明未适配能力。不要直接执行上游扩展、钩子或启动命令。\n' +
      '若手动安装，将 skills/' +
      skill.name +
      '/ 整个目录复制到目标项目的 .agents/skills/ 下。卸载时只移除本次添加的目录。\n' +
      [...runtimeInstructions([skill], lock), ...nativeInstructions([skill], harness)].join('\n'),
  )
  return zipSync(files, { mtime: new Date(2000, 0, 1) })
}
