import { validText } from './bundle-files.ts'
import { projectInstructions } from './project-instructions.ts'
import { pluginPlan, validatePlugin } from './plugins.ts'
import { inspectPackages, skillPackages } from './dependency-runtime.ts'
import { portableMcpConfig } from './codex-mcp.ts'
import { strToU8, unzipSync, zipSync } from 'fflate'
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { EvaluationPolicy, Harness, Origin, Skill, Verdict } from '../contract.ts'
import { assembleComponents, componentDigest, validateComponent, validateComponents } from './components.ts'

type Install = {
  project: string
  name: string
  names?: string[]
  skills?: Skill[]
  mcpConfig?: Uint8Array
  harnessBin?: string
  version?: string
  signal: AbortSignal
}

export type Reinstall = ((input: Install) => Promise<void>) & {
  verifyRemoved?: (input: Install) => Promise<void>
}

type DeliveryInfo = {
  harness?: Harness
  harnessBin?: string
  policy?: EvaluationPolicy
  decision: string
  checked: number
  passed: number
  limitations: string[]
  smoke?: (restored: Skill[]) => Promise<Verdict>
  onCheck?: (step: 'install' | 'smoke' | 'remove', status: Verdict['status']) => void
}

// Ship inspectable native configuration separately. Never unpack a user's
// supplied config into a trusted harness configuration directory.
export function projectFiles(skills: Skill[]) {
  const files: Record<string, string> = {}
  const rules = projectInstructions(skills)
  if (rules) files['AGENTS.md'] = rules
  if (skills.some((s) => s.kind === 'mcp')) {
    const toml = portableMcpConfig(skills)
    if (!toml) throw new Error('未能生成 MCP 配置。')
    files['codex-mcp.toml'] = toml
  }
  return files
}

function dependencyCheck(skills: Skill[]) {
  const requests = skills.flatMap(skillPackages)
  if (!requests.length) return
  const { missing, matched } = inspectPackages(requests)
  if (missing.length) throw new Error('第三方包环境已发生变化，请重新核对组件依赖。')
  return { method: 'python-distribution-metadata', mount: 'shared-read-only', packages: matched }
}

function nativeInstructions(skills: Skill[]) {
  const lines: string[] = []
  const packages = [...new Set(skills.flatMap(skillPackages))]
  if (packages.length) lines.push(
    '本包需要第三方 Python 包 ' + packages.join('、') + '。请在可信的独立环境中准备并核对依赖，确保项目使用的 python3 能加载它们。ZIP 不含运行环境。',
    '清单 dependencyCheck 只记录打包时对发行名称及版本元数据的静态核对。不能据此判断所有脚本、间接依赖或目标机器兼容性。',
  )
  if (skills.some((s) => s.kind === 'instruction'))
    lines.push(
      '项目指令会在会话开始时加载。请将 `AGENTS.md` 放到项目根目录。已有该文件时先审阅并合并有名称标记的区块，避免覆盖已有规则。卸载时只删除本包添加的区块。',
    )
  if (skills.some((s) => s.kind === 'mcp'))
    lines.push(
      '本地 MCP 服务需要 Linux、可用的用户命名空间、`/bin/python3`、`/usr/lib` 下的标准库和 `libseccomp.so.2`。运行 `bwrap --disable-userns --version` 检查 Bubblewrap。若命令缺失或提示未知参数，请把下述配置里的 `command` 改成支持该选项的 Bubblewrap 绝对路径，例如 Codex 随附的 `codex-resources/bwrap`。保留全部隔离参数。',
      '审查脚本和 `codex-mcp.toml`，确认组件名没有冲突，再将所需服务段合入项目的 `.codex/config.toml`。请在受信任的项目根目录启动 Codex，核对工具列表后再调用。卸载时先移除对应配置并关闭会话，再删除组件目录。',
    )
  return lines
}

const check = '如已安装 HarnessGrad，请在可信的仓库根目录运行 `node customization/src/deploy.ts check 本包.zip 项目目录`，替换文件名和项目目录。该命令只检查文件、依赖和冲突，不执行包内代码。Linux 上审阅通过后可将 check 换成 install 自动安装。保留原 ZIP，卸载时将 install 换成 remove。手动安装不产生卸载回执。'

function instructions(skills: Skill[], version: string, info?: DeliveryInfo) {
  const app = info?.harness === 'pi' ? 'Pi' : 'Codex'
  return [
    '# ' + app + ' 项目组件安装说明',
    '',
    '目标环境为 ' + app + ' CLI ' + version + '。安装前请检查脚本、资料和许可。',
    '如需导回 HarnessGrad，请保留完整 ZIP。单独复制已安装的子目录会丢失清单中的类型、来源和依赖。',
    ...(info ? [check,
      '清单的 plugins 列出本次采用的插件版本。components 是已适配并交付的组件，gaps 记录未适配能力。不要直接执行上游扩展、钩子或启动命令。'] : []),
    ...(info
      ? [
          '请核对 `manifest.json` 中的来源、版本和运行环境。每个组件都附有 SKILL.md，资料、模板和脚本的入口由 entry 指定。必需依赖要一并安装，可选依赖未包含时需按技能说明处理。',
        ]
      : []),
    '',
    '手动安装步骤',
    '',
    '1. 在目标项目根目录创建 `.agents/skills/`。',
    '2. 按下表复制每个完整目录，保留所有子目录和文件。若有同名目录，请先备份并移走旧版，不要合并目录，以免残留旧附件。',
    ...nativeInstructions(skills).map((line) => '   - ' + line),
    '3. 在该项目重新打开 ' + app + '，检查组件列表，再用自己的输入试用。',
    '4. 卸载时只移除下列本次新增的目标目录。如有旧版备份，请还原并重新打开 ' +
      app +
      '，核实列表与安装前一致。',
    '',
    '| 解压后的目录 | 项目内的目标目录 |',
    '| --- | --- |',
    ...skills.map(({ name }) => '| `skills/' + name + '/` | `.agents/skills/' + name + '/` |'),
    '',
    '重装检查确认组件可被目标环境识别。' +
      (info?.smoke
        ? '交付时还用本包还原的文件复跑了公开任务。结果仅适用于本次任务和环境。'
        : '本包未单独复跑代表性任务，重装后的任务效果尚未验证。'),
    '',
  ].join('\n')
}

export function portableOrigin(origin: Origin): Origin {
  if (!origin || typeof origin !== 'object') throw new Error('组件来源信息不完整。')
  const { id, version, author, license, source, upstreamId } = origin
  const fields = { id, version, author, license, source, upstreamId }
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
  }
}

function component(skill: Skill) {
  const { name, kind = 'skill', entry, requires, runtime, history, files, origin, derivedFrom, plugin } = skill
  if (plugin !== undefined) validatePlugin(plugin)
  return {
    name,
    kind,
    plugin,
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

function payload(skills: Skill[]) {
  const files: Files = {}
  for (const [path, text] of Object.entries(projectFiles(skills))) files[path] = strToU8(text)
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
  const archive = zipSync(files)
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
  let status: Verdict['status'] = 'fail'
  try {
    const verdict = await info.smoke(restored)
    signal.throwIfAborted()
    status = verdict.status
  } catch {
    signal.throwIfAborted()
    throw new Error('重装后执行代表性任务时出错，请查看交付检查记录并重试。')
  } finally {
    if (!signal.aborted) info.onCheck?.('smoke', status)
  }
  if (status !== 'pass') throw new Error('重装后未能通过代表性任务，请查看交付检查记录。')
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
    await verify.verifyRemoved?.(input)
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
  let project: string | undefined
  let installed = false
  try {
    skills = assembleComponents(skills, info?.harness ?? 'codex')
    const names = skills.map((skill) => skill.name)
    const files = payload(skills)
    files['README.md'] = strToU8(instructions(skills, version, info))
    if (info) {
      const { policy, decision, checked, passed, limitations, harness = 'codex' } = info
      const manifest = {
        harness,
        harnessVersion: version,
        plugins: pluginPlan(skills, harness),
        components: skills.map(component),
        dependencyCheck: dependencyCheck(skills),
        policy,
        decision,
        checked,
        passed,
        limitations,
      }
      files['manifest.json'] = strToU8(JSON.stringify(manifest, null, 2) + '\n')
    }
    const { archive, restored } = roundTrip(files)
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
      mcpConfig: restored['codex-mcp.toml']?.slice(),
    })
    signal.throwIfAborted()
    await checkTree(project, paths)
    const recovered = info ? await installedSkills(project, restored, info.harness) : input.skills
    // Rebuild the expected native entries from the versions read from disk.
    // The isolated native probe mounted the ZIP's TOML directly in its project.
    for (const [path, text] of Object.entries(projectFiles(recovered))) {
      if (!restored[path] || !Buffer.from(restored[path]).equals(Buffer.from(text))) throw new Error(mismatch)
      if (path === 'AGENTS.md' && !(await readFile(join(project, path))).equals(restored[path]))
        throw new Error(mismatch)
    }
    signal.throwIfAborted()
    installed = true
    info?.onCheck?.('install', 'pass')
    try {
      if (info) await smoke(info, recovered, signal)
    } finally {
      if (!signal.aborted) await remove(input, verify, info)
    }
    signal.throwIfAborted()
    return archive
  } catch (error) {
    if (!installed && !signal.aborted) info?.onCheck?.('install', 'fail')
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
  info: DeliveryInfo,
): Promise<Uint8Array> {
  return publish(skills, version, signal, verify, info)
}

// Standalone registry exports declare their dependencies without packaging
// the whole graph. Full combinations are checked again at delivery.
export function exportSkill(skill: Skill): Uint8Array {
  validateComponent(skill)
  const files = payload([skill])
  files['manifest.json'] = strToU8(JSON.stringify({
    components: [component(skill)], dependencyCheck: dependencyCheck([skill]),
  }, null, 2) + '\n')
  files['README.md'] = strToU8(
    '这是单个组件的导出包。请先核对 manifest.json 中的运行环境、依赖、来源和许可，另行安装必要依赖。\n' +
      check + '\n' +
      '清单中组件的 plugin.gaps 标明未适配能力。不要直接执行上游扩展、钩子或启动命令。\n' +
      '将 skills/' +
      skill.name +
      '/ 整个目录复制到目标项目的 .agents/skills/ 下。卸载时只移除本次添加的目录。\n' +
      nativeInstructions([skill]).join('\n'),
  )
  return zipSync(files, { mtime: new Date(2000, 0, 1) })
}
