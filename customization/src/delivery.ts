import { validText } from './bundle-files.ts'
import { strToU8, unzipSync, zipSync } from 'fflate'
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { EvaluationPolicy, Harness, Origin, Skill, Verdict } from '../contract.ts'
import { assembleComponents, componentDigest, validateComponent, validateComponents } from './components.ts'

type Install = {
  project: string
  name: string
  names?: string[]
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

function instructions(names: string[], version: string, info?: DeliveryInfo) {
  const app = info?.harness === 'pi' ? 'Pi' : 'Codex'
  return [
    '# ' + app + ' 项目组件安装说明',
    '',
    '目标环境为 ' + app + ' CLI ' + version + '。安装前请检查脚本、资料和许可。',
    ...(info
      ? [
          '请核对 `manifest.json` 中的来源、版本和运行环境。工具通过各自的 SKILL.md 载入，入口由 entry 指定。必需依赖要一并安装，可选依赖未包含时需按技能说明处理。',
        ]
      : []),
    '',
    '1. 在目标项目根目录创建 `.agents/skills/`。',
    '2. 按下表复制每个完整目录，保留所有子目录和文件。若有同名目录，请先备份并移走旧版，不要合并目录，以免残留旧附件。',
    '3. 在该项目重新打开 ' + app + '，检查组件列表，再用自己的输入试用。',
    '4. 卸载时只移除下列本次新增的目标目录。如有旧版备份，请还原并重新打开 ' +
      app +
      '，核实列表与安装前一致。',
    '',
    '| 解压后的目录 | 项目内的目标目录 |',
    '| --- | --- |',
    ...names.map((name) => '| `skills/' + name + '/` | `.agents/skills/' + name + '/` |'),
    '',
    '重装检查确认组件可被目标环境识别。' +
      (info?.smoke
        ? '交付时还用本包还原的文件复跑了一项公开任务。该结果仅适用于本次任务和环境。'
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
  const { name, kind = 'skill', entry, requires, runtime, history, files, origin, derivedFrom } = skill
  return {
    name,
    kind,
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
async function installedSkills(project: string, restored: Files, harness?: Harness): Promise<Skill[]> {
  const { components } = JSON.parse(Buffer.from(restored['manifest.json']).toString()) as {
    components: Component[]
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
    files['README.md'] = strToU8(instructions(names, version, info))
    if (info) {
      const { policy, decision, checked, passed, limitations, harness = 'codex' } = info
      const manifest = {
        harness,
        harnessVersion: version,
        components: skills.map(component),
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
      if (!path.startsWith('skills/')) continue
      signal.throwIfAborted()
      const relative = '.agents/' + path
      paths.push(relative)
      const target = join(project, relative)
      await mkdir(dirname(target), { recursive: true })
      await writeFile(target, bytes, { flag: 'wx', mode: 0o400, signal })
    }
    signal.throwIfAborted()
    const selected = info ? { names, harnessBin: info.harnessBin, version } : {}
    const input = { project, name: names[0], signal, ...selected }
    await verify(input.names ? { ...input, names: [...input.names] } : { ...input })
    signal.throwIfAborted()
    await checkTree(project, paths)
    const recovered = info ? await installedSkills(project, restored, info.harness) : []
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
  files['manifest.json'] = strToU8(JSON.stringify({ components: [component(skill)] }, null, 2) + '\n')
  files['README.md'] = strToU8(
    '这是单个组件的导出包。请先核对 manifest.json 中的运行环境、依赖、来源和许可，另行安装必要依赖。\n' +
      '将 skills/' +
      skill.name +
      '/ 整个目录复制到目标项目的 .agents/skills/ 下。卸载时只移除本次添加的目录。\n',
  )
  return zipSync(files, { mtime: new Date(2000, 0, 1) })
}
