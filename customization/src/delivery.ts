import { ActorUnavailable } from './trial-failure.ts'
import { EnvironmentIntegrityError, EnvironmentPending } from './environments/protocol.ts'
import { isNodeHelper, isPythonHelper, validText } from './bundle-files.ts'
import { projectInstructions } from './project-instructions.ts'
import { pluginPlan, validatePlugin } from './plugins.ts'
import { resolveDependencies, skillPackages } from './dependency-runtime.ts'
import { portableMcpConfig } from './mcp.ts'
import { deepseekLaunchGuide } from './deepseek-mcp.ts'
import { harnessName, mcpPaths } from './harness.ts'
import { strToU8, unzipSync, zipSync } from 'fflate'
import { createHash } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { Answer, Harness, Origin, Skill, Verdict } from '../contract.ts'
import { assembleComponents, componentDigest, validateComponent, validateComponents } from './components.ts'
import { check, recordCheck, summarizeEntries } from './delivery-report.ts'
import { fixedFileDigest, fixedNativeDigest } from './fixed-runtime.ts'
import { exportOptions } from './delivery-export.ts'
import type { DeliveryReport } from './delivery-contract.ts'
import type { InstallProbe } from './delivery-probe.ts'

export type Install = {
  project: string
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
}

export type DeliveryEnvironment = {
  id: string
  digest: string
  components: { id: string; type: string }[]
  runtimes: ReturnType<typeof import('./environments/runtime-component.ts').runtimeManifest>
}

export type DeliveryInfo = {
  report?: DeliveryReport
  taskEnvironments?: DeliveryEnvironment[]
  expectedDependencies?: string[]
  probes?: InstallProbe[]
  nativeProbes?: boolean
  executions?: () => Answer['executions']
  harness?: Harness
  harnessBin?: string
  checkedLauncher?: () => string | undefined
  smoke?: (restored: Skill[]) => Promise<Verdict>
  onBundle?: (archiveSha256: string, packageSha256: string) => void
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

export function dependencyLock(skills: Skill[]) {
  if (!skills.some(skill => skillPackages(skill).length || skill.runtime?.python ||
      Object.keys(skill.files ?? {}).some(path => isPythonHelper(path) || isNodeHelper(path)))) return
  const lock = resolveDependencies(skills)
  return skills.some(skill => Object.keys(skill.files ?? {}).some(isNodeHelper))
    ? { ...lock, node: { version: process.versions.node, sha256: fixedFileDigest(process.execPath) } }
    : lock
}

export function verifyDependencyLock(skills: Skill[], lock: unknown) {
  if (lock !== undefined && !isDeepStrictEqual(lock, dependencyLock(skills)))
    throw new Error('脚本入口、解释器或包文件与交付锁不一致，请按清单准备依赖后重试。')
}

function nativeInstructions(skills: Skill[], harness: Harness) {
  const lines: string[] = []
  const packages = [...new Set(skills.flatMap(skillPackages))]
  if (skills.some(skill => Object.keys(skill.files ?? {}).some(isPythonHelper)))
    lines.push('请用已准备好依赖的 python3 调用 Python 脚本。自动安装仅为 scripts/ 下首行指定常规 Python 3 解释器的 .py 文件设置所有者执行位。直接启动时的解释器可能不同于当前虚拟环境。')
  if (packages.length) lines.push(
    '本包需要第三方 Python 包 ' + packages.join('、') + '。请在可信的独立环境中准备并核对依赖，确保项目使用的 python3 能加载它们。ZIP 不含运行环境。',
    '清单 dependencyLock 记录解释器及各组件声明包的文件摘要。受管终端按入口选择只读文件子集，用户项目需另行配置搜索路径并复验。',
  )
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
function instructions(skills: Skill[], version: string, info?: DeliveryInfo) {
  const harness = info?.harness ?? 'codex'
  const app = harnessName(harness)
  return [
    '# ' + app + ' 项目组件安装说明',
    '',
    '目标环境为 ' + app + ' CLI ' + version + '。安装前请检查脚本、资料和许可。',
    '成绩、业务评价、当前建议和适用限制随交付报告单独提供，不写入本 ZIP。更新建议不会改变已验证的交付包。',
    '如需导回 HarnessGrad，请保留完整 ZIP。单独复制已安装的子目录会丢失清单中的类型、来源和依赖。',
    ...(info ? [deploymentGuide,
      '准备好清单中的依赖后，在可信仓库运行 `node customization/src/deploy.ts verify 本包.zip --json`。该命令在空白项目中启动固定底座并执行隔离检查，不调用线上模型。受管终端的权限限制不会随安装包转移至用户项目。',
      '清单的 plugins 列出本次采用的插件版本。components 是已适配并交付的组件，gaps 记录未适配能力。不要直接执行上游扩展、钩子或启动命令。',
      '请核对 `manifest.json` 中的来源、版本和运行环境。每个组件都附有 SKILL.md，资料、模板和脚本的入口由 entry 指定。必需依赖要一并安装，可选依赖未包含时需按技能说明处理。',
    ] : []),
    '',
    ...(info?.taskEnvironments?.length ? [
      '任务环境',
      '',
      'manifest.json 的 taskEnvironments 保存公开组件和运行时锁。轻量包不含业务凭据、私有测试、仓库和仿真资产。请在目标环境中准备对应资源。',
      '',
    ] : []),
    '手动安装步骤',
    '',
    '1. 在目标项目根目录创建 `.agents/skills/`。',
    '2. 按下表复制每个完整目录，保留所有子目录和文件。若有同名目录，请先备份并移走旧版，不要合并目录，以免残留旧附件。',
    ...nativeInstructions(skills, harness).map((line) => '   - ' + line),
    ...(info?.harness === 'opencode'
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
  const { id, version, author, license, source, upstreamId } = origin
  const fields = { id, version, author, license, source, upstreamId }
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
    requires: requires?.map(({ name, sha256, optional }) => ({ name, sha256, optional })),
    runtime: runtime && { harness: runtime.harness, python: runtime.python, packages: runtime.packages },
    origin: origin === undefined ? undefined : portableOrigin(origin),
    derivedFrom: derivedFrom === undefined ? undefined : portableOrigin(derivedFrom),
    history: history?.map(({ name, sha256 }) => ({ name, sha256 })),
  }
}

type Component = ReturnType<typeof component>
type Files = Record<string, Uint8Array>
const mismatch = '交付包与试用版本的文件或清单不一致。'

function payload(skills: Skill[], harness: Harness) {
  const files: Files = {}
  for (const [path, text] of Object.entries(projectFiles(skills, harness))) files[path] = strToU8(text)
  for (const { name, markdown, files: helpers } of skills) {
    const prefix = 'skills/' + name + '/'
    files[prefix + 'SKILL.md'] = strToU8(markdown)
    for (const [path, body] of Object.entries(helpers ?? {})) files[prefix + path] = strToU8(body)
  }
  return files
}

// Check every entry of the actual archive, including the manifest, before
// staging any file. No verification step is allowed to rewrite the ZIP.
function roundTrip(files: Files) {
  const archive = zipSync(files, { mtime: new Date(2000, 0, 1) })
  const missing = new Set(Object.keys(files))
  const restored = unzipSync(archive, {
    filter({ name, originalSize }) {
      if (!missing.delete(name) || files[name].length !== originalSize) throw new Error(mismatch)
      return true
    },
  })
  if (missing.size) throw new Error(mismatch)
  for (const [path, expected] of Object.entries(files))
    if (!restored[path] || !Buffer.from(expected).equals(restored[path])) throw new Error(mismatch)
  return { archive, restored }
}

// Never follow a link supplied in place of a component or its ancestors.
// The clean baseline consists of just the two empty installation directories.
async function checkTree(project: string, expected: string[]) {
  if (!(await lstat(project)).isDirectory()) throw new Error(mismatch)
  const directories = new Set(['.agents', '.agents/skills'])
  const files = new Set(expected)
  for (const path of files)
    for (let dir = dirname(path); dir !== '.'; dir = dirname(dir)) directories.add(dir)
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
  if (skills) validateComponents(skills, harness)
  const active = phase === 'installed' ? skills ?? [] : []
  const instructions = projectInstructions(active)
  const config = portableMcpConfig(active, harness)
  if (config ? !input.mcpConfig || !Buffer.from(config).equals(input.mcpConfig) : input.mcpConfig !== undefined)
    throw new Error(harnessName(harness) + ' 的 MCP 配置与组件清单不一致。')
  const files = new Map<string, string | undefined>()
  if (phase === 'installed') {
    if (instructions) files.set('AGENTS.md', instructions)
    for (const id of names) {
      const dir = '.agents/skills/' + id + '/'
      const skill = skills?.find((item) => item.name === id)
      files.set(dir + 'SKILL.md', skill?.markdown)
      for (const [file, body] of Object.entries(skill?.files ?? {})) files.set(dir + file, body)
    }
  }
  try {
    await checkTree(project, [...files.keys()])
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

// Reconstruct only the portable fields, from the ZIP manifest and the files
// that the harness actually saw. Planner summaries and trial inputs stay out.
async function installedSkills(project: string, restored: Files, harness: Harness = 'codex'): Promise<Skill[]> {
  const { components, plugins } = JSON.parse(Buffer.from(restored['manifest.json']).toString()) as {
    components: Component[]
    plugins: unknown
  }
  const skills: Skill[] = []
  for (const { path, files: paths, sha256, ...metadata } of components) {
    const contents: Record<string, string> = {}
    for (const file of paths) {
      const relative = path + '/' + file
      const bytes = await readFile(join(project, '.agents', relative))
      if (!bytes.equals(restored[relative])) throw new Error(mismatch)
      contents[file] = bytes.toString()
    }
    const { 'SKILL.md': markdown, ...files } = contents
    const skill = { ...metadata, summary: metadata.name, markdown, files }
    if (componentDigest(skill) !== sha256) throw new Error(mismatch)
    skills.push(skill)
  }
  validateComponents(skills, harness)
  if (!isDeepStrictEqual(plugins, pluginPlan(skills, harness))) throw new Error(mismatch)
  return skills
}

async function smoke(info: DeliveryInfo, restored: Skill[], signal: AbortSignal) {
  signal.throwIfAborted()
  if (!info.smoke) {
    info.onCheck?.('smoke', 'uncertain')
    return
  }
  let status: Verdict['status'] = 'uncertain'
  try {
    const verdict = await info.smoke(restored)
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

async function remove(input: Install, verify: Reinstall, info?: DeliveryInfo) {
  const { project, signal, names = [input.name] } = input
  const root = join(project, '.agents/skills')
  try {
    for (const dir of [project, join(project, '.agents'), root])
      if (!(await lstat(dir)).isDirectory()) throw new Error(mismatch)
    for (const name of names) await rm(join(root, name), { recursive: true })
    if (input.skills?.some((skill) => skill.kind === 'instruction')) await rm(join(project, 'AGENTS.md'))
    await checkTree(project, [])
    if (verify.verifyRemoved) {
      // A smoke trial can take long enough for the pinned file to change.
      await verify.verifyRemoved({ ...input, launcher: info?.checkedLauncher?.() })
      await checkTree(project, [])
    }
    signal.throwIfAborted()
  } catch (error) {
    if (!signal.aborted) info?.onCheck?.('remove', 'fail')
    throw error
  }
  info?.onCheck?.('remove', verify.verifyRemoved ? 'pass' : 'uncertain')
}

async function publish(
  skills: Skill[],
  version: string,
  signal: AbortSignal,
  verify: Reinstall,
  info?: DeliveryInfo,
): Promise<Uint8Array> {
  signal.throwIfAborted()
  const harness = info?.harness ?? 'codex'
  skills = assembleComponents(skills, harness)
  const files = payload(skills, harness)
  const installGuide = strToU8(instructions(skills, version, info))
  files['README.md'] = installGuide
  if (info) {
    const lock = dependencyLock(skills)
    if (lock && info.expectedDependencies?.some(sha256 => sha256 !== lock.sha256))
      throw new Error('本次依赖与定制时的执行回执不一致，请恢复对应版本后重试。')
    // Stable archive manifest only (Plan Section 6.2 & 7.3 Phase 4):
    // no mutable scores, decisions, fieldResults, or limitations inside the ZIP.
    const manifest = {
      harness,
      harnessVersion: version,
      plugins: pluginPlan(skills, harness),
      components: skills.map(skill => component(skill, true)),
      dependencyLock: lock,
      ...(info.taskEnvironments?.length && { taskEnvironments: info.taskEnvironments }),
      ...(info.harnessBin && info.report && { harnessSha256: fixedNativeDigest(harness, info.harnessBin) }),
    }
    files['manifest.json'] = strToU8(JSON.stringify(manifest, null, 2) + '\n')
  }
  const { archive, restored } = roundTrip(files)
  if (info?.onBundle) {
    const entries = Object.keys(restored).sort().map((path) => [
      path,
      createHash('sha256').update(restored[path]).digest('hex'),
    ])
    info.onBundle(
      createHash('sha256').update(archive).digest('hex'),
      createHash('sha256').update(JSON.stringify(entries)).digest('hex'),
    )
  }
  return verifyArchive(skills, version, signal, verify, archive, restored, info)
}

// Both creation and explicit target verification consume the original ZIP
// bytes. Callers must first bound and validate all entries (roundTrip or inspectZip).
export async function verifyArchive(
  skills: Skill[], version: string, signal: AbortSignal, verify: Reinstall,
  archive: Uint8Array, restored: Files, info?: DeliveryInfo,
) {
  let project: string | undefined
  let installed = false
  const harness = info?.harness ?? 'codex'
  const names = skills.map((skill) => skill.name)
  const report = info?.report
  if (report && info) {
    const notify = info.onCheck
    info = { ...info, onCheck(step, status) { recordCheck(report, step, status); notify?.(step, status) } }
    if (report.format === 'lightweight') {
      report.archiveSha256 = createHash('sha256').update(archive).digest('hex')
      report.build = check('pass', '已核对轻量 ZIP 中的清单、配置和文件。')
    } else {
      report.build = check('pass', '完整包逐字节匹配。使用受信任的本机底座复验同一项目，未运行包内启动器。')
    }
  }
  try {
    const manifest = info && JSON.parse(Buffer.from(restored['manifest.json']).toString())
    const lock = manifest?.dependencyLock
    const matchRuntime = (current: Skill[]) => {
      verifyDependencyLock(current, lock)
      if (manifest?.harnessSha256 !== undefined &&
          (!info?.harnessBin || fixedNativeDigest(harness, info.harnessBin) !== manifest.harnessSha256))
        throw new Error('当前底座与交付时的文件摘要不符，请重新核对所选版本。')
    }
    matchRuntime(skills)
    if (report) {
      if (lock) report.target.dependencySha256 = lock.sha256
      if (report.format === 'lightweight') exportOptions(skills, report, info?.harnessBin, info?.taskEnvironments)
    }
    project = await mkdtemp(join(tmpdir(), 'hg-reinstall-'))
    await mkdir(join(project, '.agents/skills'), { recursive: true })
    const paths: string[] = []
    for (const [path, bytes] of Object.entries(restored)) {
      if (!path.startsWith('skills/') && path !== 'AGENTS.md') continue
      signal.throwIfAborted()
      const relative = path === 'AGENTS.md' ? path : '.agents/' + path
      paths.push(relative)
      const target = join(project, relative)
      await mkdir(dirname(target), { recursive: true })
      await writeFile(target, bytes, { flag: 'wx', mode: 0o400, signal })
    }
    signal.throwIfAborted()
    const selected = info ? { names, harnessBin: info.harnessBin, version } : {}
    const input = { project, name: names[0], signal, ...selected, skills: structuredClone(skills) }
    await verify({
      ...input, skills: structuredClone(input.skills), ...(input.names && { names: [...input.names] }),
      launcher: info?.checkedLauncher?.(),
      mcpConfig: restored[mcpPaths(harness).archive]?.slice(),
    })
    signal.throwIfAborted()
    await checkTree(project, paths)
    const recovered = info ? await installedSkills(project, restored, harness) : input.skills
    // Rebuild the expected native entries from the versions read from disk.
    for (const [path, text] of Object.entries(projectFiles(recovered, harness))) {
      if (!restored[path] || !Buffer.from(restored[path]).equals(Buffer.from(text))) throw new Error(mismatch)
      if (path === 'AGENTS.md' && !(await readFile(join(project, path))).equals(restored[path]))
        throw new Error(mismatch)
    }
    signal.throwIfAborted()
    matchRuntime(recovered)
    installed = true
    info?.onCheck?.('install', 'pass')
    try {
      if (info?.nativeProbes && report) {
        const { probeEntries } = await import('./delivery-probe.ts')
        await probeEntries({ ...input, launcher: info.checkedLauncher?.(), skills: recovered }, report, info.probes)
      }
      if (info) await smoke(info, recovered, signal)
      try {
        matchRuntime(recovered)
      } catch (error) {
        info?.onCheck?.('install', 'fail')
        throw error
      }
    } finally {
      if (report) summarizeEntries(report, info?.executions?.())
      if (!signal.aborted) await remove(input, verify, info)
    }
    if (report && [report.terminal, report.tools, report.permissions].some(item => item.status === 'fail'))
      throw new Error('重装后的终端、权限或工具检查失败。任务成绩已单独记录，请查看交付报告。')
    signal.throwIfAborted()
    return archive
  } catch (error) {
    if (!installed && !signal.aborted) info?.onCheck?.('install', 'fail')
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
  return publish([skill], version, signal, verify)
}

export function deliverBundle(
  skills: Skill[],
  version: string,
  signal: AbortSignal,
  verify: Reinstall,
  info: DeliveryInfo = {},
): Promise<Uint8Array> {
  return publish(skills, version, signal, verify, info)
}

// Standalone registry exports declare their dependencies without packaging
// the whole graph. Full combinations are checked again at delivery.
export function exportSkill(skill: Skill, target?: Harness): Uint8Array {
  validateComponent(skill, target)
  const harness = target ?? projectHarness([skill]) ?? 'codex'
  const files = payload([skill], harness)
  files['manifest.json'] = strToU8(JSON.stringify({
    harness: target, components: [component(skill)], dependencyLock: dependencyLock([skill]),
  }, null, 2) + '\n')
  const selected = target
    ? '清单中的 harness 仅表示导出时选择的 ' + harnessName(target) + ' 项目配置格式。此单组件包未验装。\n'
    : skill.kind === 'mcp' && !skill.runtime?.harness
      ? '此服务未限定答题底座。单独导出时默认提供 Codex 配置，也可指定 Pi、OpenCode 或 DeepSeek Harness 后重新导出。\n'
      : ''
  files['README.md'] = strToU8(
    '这是单个组件的导出包。请先核对 manifest.json 中的运行环境、依赖、来源和许可，另行安装必要依赖。\n' +
      selected +
      deploymentGuide + '\n' +
      '清单中组件的 plugin.gaps 标明未适配能力。不要直接执行上游扩展、钩子或启动命令。\n' +
      '将 skills/' +
      skill.name +
      '/ 整个目录复制到目标项目的 .agents/skills/ 下。卸载时只移除本次添加的目录。\n' +
      nativeInstructions([skill], harness).join('\n'),
  )
  return zipSync(files, { mtime: new Date(2000, 0, 1) })
}
