import { customizationTimeoutMs } from './resource-limits.ts'
import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs'
import { parseArgs, stripVTControlCharacters } from 'node:util'
import { validateStoredComponents } from './components.ts'
import { verifyArchive, verifyDependencyLock } from './delivery.ts'
import type { DeliveryFormat } from './delivery-contract.ts'
import { checkExpandedSize, exportTarget, readExpansion } from './delivery-export.ts'
import { check, deliveryReport, deliveryVerified } from './delivery-report.ts'
import { mcpPaths } from './harness.ts'
import { checkBytes } from './registry-source.ts'
import { deploy, inspectZip, restoreWheels } from './deploy-project.ts'

export { inspectZip, managedProject, restoreWheels } from './deploy-project.ts'

const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const usage = [
  'node customization/src/deploy.ts check|install|check-installed|remove <交付包.zip> <已有项目目录> [--json]',
  'node customization/src/deploy.ts verify <交付包.zip> [--format lightweight|environment|standalone] [--probes <探针.json>] [--json]',
  '默认离线。install 和 verify 可加 --allow-package-download，按锁从 PyPI 下载。配置 HG_CUSTOMIZATION_WHEELHOUSE 时只用本地目录。',
  '脚本 outputs 填 {} 或 MCP 省略 expectedText 时仅核实调用。无输入文件时 inputs 也填 {}。本地结果不会改变原报告。',
].join('\n')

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

export function checkDeployment(archive: string, project: string) {
  return deploy(inspectZip(regular(archive)), project, 'check')
}

// Explicit opt-in only. Static inspection and installation never start a
// harness, project script or model endpoint.
export async function verifyDeployment(archive: string, probesFile?: string, format: DeliveryFormat = 'lightweight', allowDownload = false) {
  const expansion = format === 'lightweight' ? undefined : readExpansion(regular(archive, true), format, checkBytes)
  const vectors = probesFile ? JSON.parse(decoder.decode(regular(probesFile))) : undefined
  const bundle = inspectZip(expansion?.original ?? regular(archive))
  const { skills, harness, harnessVersion, sha256, dependencyLock, profiles } = bundle
  if (!harness || !harnessVersion) throw new Error('独立复验需要锁定底座和版本的完整交付包。')
  validateStoredComponents(skills, harness)
  const report = deliveryReport(harness, harnessVersion, skills, Array.isArray(vectors) ? vectors : [], bundle.requiredEntries)
  report.build = expansion ? check('uncertain', '等待核对完整环境。') : check('pass', '已核对原始 ZIP 文件与清单。')
  report.archiveSha256 = expansion?.sha256 ?? sha256
  report.format = format
  const { parseProbes } = await import('./delivery-probe.ts')
  const probes = vectors === undefined ? [] : parseProbes(vectors, report)
  const { answerRuntimes, launcherFor } = await import('./answer-runtimes.ts')
  const { answerAdapters } = await import('./answer-adapters.ts')
  const runtime = answerRuntimes()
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
      expansion.check(bundle, report.target, harnessBin)
    } catch {
      report.build = check('fail', '完整包与目标形式、项目或受信任的本机运行文件不符。')
      return { ok: false, report }
    } finally {
      report.formats = []
    }
  }
  const timeout = customizationTimeoutMs()
  const signal = timeout ? AbortSignal.timeout(timeout) : new AbortController().signal
  try {
    await verifyArchive(bundle, signal, answerAdapters[harness].verify, {
      report, nativeProbes: true, probes, harnessBin,
      checkedLauncher: () => launcherFor(runtime, harness, harnessVersion),
    }, allowDownload)
    if (expansion && profiles.some(profile => profile.runtimes.length))
      report.build.detail += '已核对任务工具、依赖和解释器的公开锁，未执行任务工具。'
    const checked = report.entries.filter(row => row.probeSha256 && row.invocation?.status === 'pass' &&
      (row.tool.status === 'pass' || row.tool.status === 'not-applicable'))
    return { ok: checked.length === probes.length && deliveryVerified(report), report }
  } catch {
    return { ok: false, report }
  }
}

if (import.meta.main) {
  const json = process.argv.includes('--json')
  try {
    const { positionals, values } = parseArgs({
      allowPositionals: true,
      options: { 'allow-package-download': { type: 'boolean' }, json: { type: 'boolean' }, probes: { type: 'string' }, format: { type: 'string' }, help: { type: 'boolean' } },
    })
    const allowDownload = values['allow-package-download'] === true
    if (allowDownload && !['install', 'verify'].includes(positionals[0])) throw new Error(usage)
    if (values.help) console.log(usage)
    else if (positionals[0] === 'verify' && positionals.length === 2) {
      const format = values.format ?? 'lightweight'
      if (!['lightweight', 'environment', 'standalone'].includes(format)) throw new Error(usage)
      const result = await verifyDeployment(positionals[1], values.probes, format as DeliveryFormat, allowDownload)
      console.log(JSON.stringify(result, null, json ? 0 : 2))
      if (!result.ok) process.exitCode = 1
    } else {
      if (values.probes !== undefined || values.format !== undefined) throw new Error(usage)
      const [action, archive, project] = positionals
      if (positionals.length !== 3 ||
          (action !== 'check' && action !== 'install' && action !== 'check-installed' && action !== 'remove'))
        throw new Error(usage)
      const bundle = inspectZip(regular(archive))
      if (action === 'install') bundle.skills = await restoreWheels(bundle.skills, allowDownload)
      const report = await deploy(bundle, project, action)
      const success = {
        check: '静态检查通过。未修改项目。',
        'check-installed': '已核对原包、安装回执和组件文件。未修改项目，请在目标底座中确认实际加载情况。',
        install: '已安装并保存回执。请保留原始 ZIP，重新打开目标环境试用。',
        remove: '已卸载本包添加的文件。请重新打开目标环境核对。',
      }
      const patch = mcpPaths('deepseek-harness').project
      const command = bundle.target === 'deepseek-harness'
        ? 'dsh --profile headless' + (bundle.native[patch] ? ' --patch ' + patch : '') + ' "你的任务"'
        : bundle.target ?? '<底座命令>'
      const lines = [
        report.ok ? success[action] : action === 'check-installed' ? '现有安装未通过核对。' : '安装前请先处理下列问题。',
        ...report.paths.map((path) => '项目路径  ' + path),
        ...(action !== 'check' && 'launcher' in report && report.launcher && report.ok ? [
          '项目启动方式  ./' + report.launcher + ' ' + command,
        ] : []),
        ...report.errors.map((error) => '需处理  ' + error),
        ...report.warnings.map((warning) => '请确认  ' + warning),
        '未运行包内代码或底座。',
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
