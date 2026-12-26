import { archiveEvaluation } from './delivery-field.ts'
import type { Runtime } from './config.ts'
import { customizationTimeoutMs } from './resource-limits.ts'
import { unzipSync } from 'fflate'
import { createHash } from 'node:crypto'
import {
  accessSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import { parseArgs, stripVTControlCharacters } from 'node:util'
import type { Harness, Skill } from '../contract.ts'
import { skillRuntimeFields, validateSkillPath } from './bundle-files.ts'
import { mcpServerId } from './mcp.ts'
import { componentDigest, validateStoredComponents } from './components.ts'
import { projectFiles, projectHarness, verifyArchive, verifyDependencyLock } from './delivery.ts'
import type { DeliveryFormat, DeliverySupplement } from './delivery-contract.ts'
import { checkExpandedSize, exportTarget, readExpansion } from './delivery-export.ts'
import { deliveryProfiles, registeredRuntime } from './environments/runtime-archive.ts'
import { check, deliveryReport } from './delivery-report.ts'
import { checkRuntime } from './deploy-runtime.ts'
import { HARNESSES, isHarness, mcpPaths } from './harness.ts'
import { applyFiles, receiptPath } from './deploy-files.ts'
import { parseMetadata, receipts, restoreReceipt } from './registry-manifest.ts'
import { checkBytes } from './registry-source.ts'

const usage = [
  'node customization/src/deploy.ts check|install|check-installed|remove <交付包.zip> <已有项目目录> [--json]',
  'node customization/src/deploy.ts verify <交付包.zip> [--format lightweight|environment|standalone] [--probes <探针.json>] [--json]',
  'node customization/src/deploy.ts verify-run <运行编号> --sha256 <原包摘要> --probes <探针.json> [--json]',
].join('\n')
const invalid = '交付包缺少文件、含额外文件或与清单不一致，请重新下载完整 ZIP。'
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const rootFiles = new Set(['manifest.json', 'README.md', 'AGENTS.md', ...HARNESSES.map((id) => mcpPaths(id).archive)])

function regular(path: string, expanded = false) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = fstatSync(fd)
    if (!info.isFile()) throw new Error('请选择普通 ZIP 文件。')
    if (expanded) checkExpandedSize(info.size)
    else checkBytes(info.size)
    return readFileSync(fd)
  } finally {
    closeSync(fd)
  }
}

// Keep all bytes in memory. Only accept the portable delivery layout. No
// extracted path can point at a host file, configuration or executable.
export function inspectZip(bytes: Uint8Array) {
  const names = new Set<string>()
  let total = 0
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
  function read(path: string) {
    if (!names.delete(path)) throw new Error(invalid)
    return decoder.decode(files[path])
  }
  const text = read('manifest.json')
  read('README.md')
  const metadata = parseMetadata(text)
  const evaluation = archiveEvaluation(metadata)
  const { harness, harnessVersion, harnessSha256, dependencyLock, taskEnvironments } = metadata as {
    harness?: Harness; harnessVersion?: string; harnessSha256?: unknown; dependencyLock?: unknown; taskEnvironments?: unknown
  }
  const profiles = deliveryProfiles(taskEnvironments)
  if (harness !== undefined && !isHarness(harness)) throw new Error(invalid)
  if (
    harnessVersion !== undefined &&
    (typeof harnessVersion !== 'string' || !/^[a-zA-Z0-9._+-]+$/.test(harnessVersion))
  )
    throw new Error(invalid)
  const skills: Skill[] = []
  for (const row of receipts(text).values()) {
    const bodies = Object.fromEntries(row.files.map((path) => [path, read(row.path + '/' + path)]))
    const { 'SKILL.md': markdown, ...files } = bodies
    if (skillRuntimeFields(markdown ?? '').length)
      throw new Error('组件的 SKILL.md 头部声明了不支持的工具或运行时能力。')
    const skill: Skill = { name: row.name, summary: row.name, markdown, files }
    skill.origin = restoreReceipt(skill, row)
    if (row.pluginGroup) skill.pluginGroup = row.pluginGroup
    if (componentDigest(skill) !== row.sha256) throw new Error(skill.name + ' 的组件摘要不一致，请核对来源。')
    skills.push(skill)
  }
  if (!skills.length) throw new Error(invalid)
  const target = harness ?? projectHarness(skills)
  const mcp = mcpPaths(target ?? 'codex')
  const native: Record<string, string> = {}
  for (const [path, expected] of Object.entries(projectFiles(skills, target))) {
    if (read(path) !== expected) throw new Error(path + ' 与组件清单不一致。')
    native[path === mcp.archive ? mcp.project : path] = expected
  }
  if (names.size) throw new Error(invalid)
  return { skills, harness, harnessVersion, harnessSha256, target, native, dependencyLock, profiles, files,
    ...(evaluation && { evaluation }),
    sha256: createHash('sha256').update(bytes).digest('hex') }
}

// Do not load the target's configuration. An existing file requires a manual
// merge even when it contains no conflicting section with an obvious name.
function conflicts(project: string, { skills, native, sha256, target }: ReturnType<typeof inspectZip>, installed = false) {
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

function deploy(archive: string, project: string, action: 'check' | 'install' | 'check-installed' | 'remove') {
  const bundle = inspectZip(regular(archive))
  const { skills, harness, harnessVersion, target, native } = bundle
  const paths = [
    ...skills.map((skill) => '.agents/skills/' + skill.name + '/'),
    ...Object.keys(native),
  ]
  if (action === 'remove') {
    applyFiles(project, bundle, action)
    return { ok: true, action, harness, harnessVersion, paths, errors: [], warnings: [] }
  }
  const { errors, warnings } = checkRuntime(skills, target, harnessVersion)
  if (bundle.profiles.length)
    warnings.push('轻量包只附带任务环境清单，请另行准备登记的运行时和其他环境组件并复验。')
  try {
    verifyDependencyLock(skills, bundle.dependencyLock)
  } catch {
    errors.push('无法重现清单中的运行条件，请核对脚本、解释器、包文件和 HG_CUSTOMIZATION_SKILL_PACKAGES。')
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
      for (const { path, missing } of applyFiles(project, bundle, 'verify'))
        errors.push(path + (missing
          ? ' 缺少所有者执行权限。可用 python3 调用，或在核对脚本来源后恢复所有者执行权限。'
          : ' 存在额外执行权限。请在使用前核对文件权限。'))
    } catch {
      errors.push('安装回执、组件内容或目录与原包不一致，或无法安全读取。现有文件已保留。请使用原始 ZIP 核对。')
    }
  }
  if (!errors.length && action === 'install') applyFiles(project, bundle, action)
  return {
    ok: !errors.length,
    action,
    harness,
    harnessVersion,
    paths,
    errors,
    warnings: [...new Set(warnings)],
  }
}

export function checkDeployment(archive: string, project: string) {
  return deploy(archive, project, 'check')
}

// Explicit opt-in only. Static inspection and installation never start a
// harness, project script or model endpoint.
export async function verifyDeployment(archive: string, probesFile?: string, format: DeliveryFormat = 'lightweight') {
  const expansion = format === 'lightweight' ? undefined : readExpansion(regular(archive, true), format, checkBytes)
  const probes = probesFile ? JSON.parse(decoder.decode(regular(probesFile))) : undefined
  return verifyBytes(expansion?.original ?? regular(archive), probes, format, expansion)
}

// Server-side supplements are scoped only to the submitted entry checks.
// Never invoke a model, start a business service, or require the original
// repository, simulator or web session to exist for a component experiment.
export async function verifyComponentSupplement(
  bytes: Buffer, vectors: unknown[], runtime: Runtime, signal: AbortSignal,
): Promise<DeliverySupplement> {
  const { ok, report } = await verifyBytes(bytes, vectors, 'lightweight', undefined, { runtime, signal })
  report.task = check('not-applicable', '此次只核对指定入口，不复跑业务任务。')
  report.build.detail += '补验范围不含业务环境与其他入口的输出。'
  const checked = report.entries.filter(e => e.probeSha256)
  const passed = ok && checked.length === vectors.length &&
    checked.every(e => e.tool.status === 'pass' && e.permissions.status === 'pass') &&
    [report.terminal, report.install, report.permissions, report.remove].every(c => c.status === 'pass')
  const failed = checked.some(e => e.tool.status === 'fail')
  return {
    at: Date.now(), archiveSha256: report.archiveSha256!, report,
    status: passed ? 'pass' : failed ? 'fail' : 'uncertain',
  }
}

async function verifyBytes(
  bytes: Uint8Array, vectors: unknown, format: DeliveryFormat,
  expansion?: ReturnType<typeof readExpansion>, supplement?: { runtime: Runtime; signal: AbortSignal },
) {
  const { skills, harness, harnessVersion, sha256, files, dependencyLock, profiles } = inspectZip(bytes)
  if (!harness || !harnessVersion) throw new Error('独立复验需要锁定底座和版本的完整交付包。')
  validateStoredComponents(skills, harness)
  const report = deliveryReport(harness, harnessVersion, skills, Array.isArray(vectors) ? vectors : [])
  report.build = expansion ? check('uncertain', '等待核对完整环境。') : check('pass', '已核对原始 ZIP 文件与清单。')
  report.archiveSha256 = expansion?.sha256 ?? sha256
  report.format = format
  const tools = profiles.flatMap(({ id: profile, runtimes }) => runtimes.map(lock => ({ profile, lock })))
  if (!expansion && !supplement) {
    try {
      for (const ref of tools) registeredRuntime(ref)
    } catch {
      report.build = check('fail', '本机登记的任务工具、依赖或解释器与轻量包的锁不符。')
      return { ok: false, report }
    }
  }
  const { parseProbes } = await import('./delivery-probe.ts')
  const probes = vectors === undefined && !supplement ? [] : parseProbes(
    vectors, report, supplement?.runtime.actor.apiKey, supplement?.runtime.planner.apiKey,
  )
  const { answerRuntimes, launcherFor } = await import('./answer-runtimes.ts')
  const { answerAdapters } = await import('./answer-adapters.ts')
  const runtime = supplement?.runtime ?? answerRuntimes()
  const harnessBin = runtime.binaries?.[harness].get(harnessVersion)
  if (!harnessBin) {
    report.install = check('fail', '未找到指定版本及兼容隔离工具，请核对受管底座。')
    return { ok: false, report }
  }
  if (expansion) {
    try {
      exportTarget(skills, report, harnessBin, profiles)
      verifyDependencyLock(skills, dependencyLock)
      if (dependencyLock) report.target.dependencySha256 = (dependencyLock as { sha256: string }).sha256
      expansion.check(skills, report.target, harnessBin)
    } catch {
      report.build = check('fail', '完整包与目标形式、项目或受信任的本机运行文件不符。')
      return { ok: false, report }
    } finally {
      report.formats = []
    }
  }
  const timeout = supplement ? undefined : customizationTimeoutMs()
  const client = supplement?.signal ?? new AbortController().signal
  const signal = timeout ? AbortSignal.any([client, AbortSignal.timeout(timeout)]) : client
  try {
    await verifyArchive(skills, harnessVersion, signal, answerAdapters[harness].verify, bytes, files, {
      report, nativeProbes: true, probes, harness, harnessBin,
      taskEnvironments: profiles,
      checkedLauncher: () => launcherFor(runtime, harness, harnessVersion),
    })
    if (!supplement && tools.length)
      report.build.detail += '已核对任务工具、依赖和解释器的公开锁，未执行任务工具或私有测试。'
    if (!supplement && profiles.some(p => p.components.some(c => c.type !== 'runtime')))
      report.build.detail += '其他任务环境组件需另行准备和验收。'
    return { ok: true, report }
  } catch {
    return { ok: false, report }
  }
}

if (import.meta.main) {
  const json = process.argv.includes('--json')
  try {
    const { positionals, values } = parseArgs({
      allowPositionals: true,
      options: { json: { type: 'boolean' }, sha256: { type: 'string' }, probes: { type: 'string' }, format: { type: 'string' }, help: { type: 'boolean' } },
    })
    if (values.help) console.log(usage)
    else if (positionals[0] === 'verify-run' && positionals.length === 2) {
      if (values.format !== undefined || !values.probes || !values.sha256 || !/^[a-f0-9]{64}$/.test(values.sha256))
        throw new Error(usage)
      const { query, runPath } = await import('./cli-client.ts')
      const result = await query<DeliverySupplement>(runPath(positionals[1]) + '/delivery-checks', {
        archiveSha256: values.sha256, probes: JSON.parse(decoder.decode(regular(values.probes))),
      })
      console.log(JSON.stringify(result, null, json ? 0 : 2))
      if (result.status !== 'pass') process.exitCode = 1
    } else if (values.sha256 !== undefined) throw new Error(usage)
    else if (positionals[0] === 'verify' && positionals.length === 2) {
      const format = values.format ?? 'lightweight'
      if (!['lightweight', 'environment', 'standalone'].includes(format)) throw new Error(usage)
      const result = await verifyDeployment(positionals[1], values.probes, format as DeliveryFormat)
      console.log(JSON.stringify(result, null, json ? 0 : 2))
      if (!result.ok) process.exitCode = 1
    } else {
      if (values.probes !== undefined || values.format !== undefined) throw new Error(usage)
      const [action, archive, project] = positionals
      if (positionals.length !== 3 ||
          (action !== 'check' && action !== 'install' && action !== 'check-installed' && action !== 'remove'))
        throw new Error(usage)
      const report = deploy(archive, project, action)
      const success = {
        check: '静态检查通过。未修改项目。',
        'check-installed': '已核对原包、安装回执和组件文件。未修改项目，请在目标底座中确认实际加载情况。',
        install: '已安装并保存回执。请保留原始 ZIP，重新打开目标环境试用。',
        remove: '已卸载本包添加的文件。请重新打开目标环境核对。',
      }
      const lines = [
        report.ok ? success[action] : action === 'check-installed' ? '现有安装未通过核对。' : '安装前请先处理下列问题。',
        ...report.paths.map((path) => '项目路径  ' + path),
        ...report.errors.map((error) => '需处理  ' + error),
        ...report.warnings.map((warning) => '请确认  ' + warning),
        '未运行包内代码或 PATH 中的自定义命令。',
      ]
      console.log(json ? JSON.stringify(report) : stripVTControlCharacters(lines.join('\n')))
      if (!report.ok) process.exitCode = 1
    }
  } catch (error) {
    // Do not display raw filesystem diagnostics, untrusted JSON or script content.
    const message =
      error instanceof Error &&
      !('code' in error) &&
      (error.message === usage || /[\u4e00-\u9fff]/.test(error.message))
        ? stripVTControlCharacters(error.message).replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, ' ')
        : '无法核对交付包或项目。请检查 ZIP、目标目录及访问权限。'
    if (json) console.log(JSON.stringify({ ok: false, errors: [message], warnings: [], paths: [] }))
    else console.error(message)
    process.exitCode = 1
  }
}
