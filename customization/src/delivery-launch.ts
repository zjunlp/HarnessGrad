// The private workbench and one-off simulations use only a server-side
// receipt to select the archived components and pinned answer runtime.
import { execFileSync } from 'node:child_process'
import type { Run } from '../contract.ts'
import { type Runtime, supportsThinking } from './config.ts'
import { answerModel } from './execution.ts'
import { launcherFor } from './answer-runtimes.ts'
import { isHarness } from './harness.ts'
import { chatEndpoint } from './chat-endpoint.ts'
import { responsesUrl } from './actor.ts'
import { exportTarget } from './delivery-export.ts'
import { inspectZip, restoreWheels } from './deploy.ts'
import { DependencyEnvironmentError } from './dependency-runtime.ts'
import { projectPackages } from './deploy-python.ts'
import { validateStoredComponents } from './components.ts'
import { verifyDependencyLock } from './delivery.ts'
import {
  canCallModelDestination,
  canRunIsolatedUse,
  effectiveComponentOutbound,
} from './controls.ts'
import type { Records } from './records.ts'

type Use = 'workbench' | 'tryout'
export const launchErrors = {
  not_built: '请在 customization/workbench 中运行 npm ci 和 npm run build。',
  unsupported: '需要可用的交付包与对应报告。',
  blocked: '当前版本存在生效的材料撤权，已阻止启动。',
  outbound_blocked: '当前外发策略已禁止向远端答题模型发送请求。',
  no_codex: '交付时的 Codex 版本或隔离环境不可用。',
  no_harness: '交付时的底座版本或隔离环境不可用。',
  no_size: '当前 Bubblewrap 不支持 --size，请检查 HG_BWRAP_BIN。',
  no_disable_userns: '包内 MCP 服务需要支持 --disable-userns 的 Bubblewrap，请检查 HG_BWRAP_BIN。',
  no_bwrap_features: '当前 Bubblewrap 不支持 --size 和 --disable-userns，请检查 HG_BWRAP_BIN。',
  failed_checks: '请先处理交付报告中失败的构建、安装、终端或权限检查，再重试。',
  no_dependencies: '请按随包说明核对本机解释器和组件依赖，恢复交付锁中指定的版本和文件。',
  wrong_model: '请检查答题模型、协议和思考强度设置。',
  model_changed: '答题配置或对照记录已变化，请先核对模型和试用记录。',
  unavailable: '工作台暂时不可用。',
  changed: '交付包、已安装组件或依赖已变化，保留原项目，请先核对。',
  startup_failed: '工作台未能启动，请检查隔离环境和工作台构建。',
}
type Problem = keyof typeof launchErrors
export class LaunchError extends Error {
  code: Problem
  constructor(code: Problem, message = launchErrors[code]) {
    super(message)
    this.code = code
  }
}

export function installationError(error: unknown) {
  if (error instanceof LaunchError) return error
  return new LaunchError(error instanceof DependencyEnvironmentError ? 'no_dependencies' : 'changed')
}

// Probe only a launcher pinned by the runtime inventory. Never run an
// executable from PATH, a user file or the delivery archive for preflight.
function isolationProblem(launcher: string, mcp: boolean, use: Use): Problem | undefined {
  try {
    const help = execFileSync(launcher, ['--help'], {
      env: {}, encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'],
    })
    const missingSize = use === 'workbench' && !/(?:^|\s)--size(?:\s|$)/.test(help)
    const missingUserns = mcp && !/(?:^|\s)--disable-userns(?:\s|$)/.test(help)
    if (missingSize) return missingUserns ? 'no_bwrap_features' : 'no_size'
    if (missingUserns) return 'no_disable_userns'
  } catch {
    return 'no_harness'
  }
}

export function launchGovernanceBlocked(
  run: Run,
  records?: Partial<Pick<Records, 'get' | 'serviceOutboundPolicy'>>,
): boolean {
  return !canRunIsolatedUse(run, records).allowed
}

export function deliveryProblem(run: Run, runtime: Runtime, use: Use, records?: Records): Problem | undefined {
  if (launchGovernanceBlocked(run, records)) return 'blocked'
  const harness = run.harness ?? 'codex'
  if (!isHarness(harness) || run.stage !== 'ready' || !run.delivery?.archiveSha256 ||
      run.delivery.report?.target.harness !== harness) return 'unsupported'
  const { target, archiveSha256, build, install, permissions, terminal } = run.delivery.report
  if (archiveSha256 !== run.delivery.archiveSha256) return 'changed'
  if (run.delivery.install === 'fail' || [build, install, permissions, terminal].some(c => c?.status === 'fail'))
    return 'failed_checks'
  const missing = harness === 'codex' ? 'no_codex' : 'no_harness'
  if (target.version !== run.harnessVersion || !target.harnessSha256 ||
      target.arch !== process.arch || target.platform !== process.platform) return missing
  if (!runtime.binaries?.[harness]?.has(run.harnessVersion)) return missing
  if (harness !== 'codex') {
    try {
      const launcher = launcherFor(runtime, harness, run.harnessVersion)
      if (!launcher) return missing
      const problem = isolationProblem(launcher, run.delivery.report.entries.some(e => e.kind === 'mcp'), use)
      if (problem) return problem
    } catch {
      return missing
    }
  }
  try {
    const m = answerModel(run, runtime)
    const wire = m.wireApi
    if (!m.apiKey || !m.baseUrl || !m.model || !supportsThinking(m.model, m.thinkingLevel, wire))
      return 'wrong_model'
    if (wire === 'openai-responses') responsesUrl(m.baseUrl)
    else chatEndpoint(m.baseUrl)
    if (!canCallModelDestination(m.baseUrl, effectiveComponentOutbound(run, records)).allowed)
      return 'outbound_blocked'
  } catch {
    return 'wrong_model'
  }
}

export function preflight(run: Run, runtime: Runtime, archive: Buffer | undefined, use: Use) {
  const report = run.delivery!.report!
  const { harness, version, harnessSha256, nodeSha256, dependencySha256 } = report.target
  const bin = runtime.binaries![harness].get(version)!
  if (!archive) throw new LaunchError('changed')
  const bundle = inspectZip(archive)
  if (bundle.sha256 !== run.delivery!.archiveSha256 || bundle.harness !== harness ||
      bundle.harnessVersion !== version) throw new LaunchError('changed')
  const { skills, dependencyLock } = bundle
  validateStoredComponents(skills, harness)
  function verifyRuntime() {
    try {
      // A reopened project has its own installed packages. Inspect its files
      // with the installer, without requiring the original wheel cache.
      if (!projectPackages(skills, bundle.sha256, dependencyLock)) verifyDependencyLock(skills, dependencyLock)
    } catch {
      throw new LaunchError('no_dependencies')
    }
    if ((dependencyLock as { sha256?: string } | undefined)?.sha256 !== dependencySha256)
      throw new LaunchError('changed')
    // Recompute exactly the same target as packaging. DeepSeek Harness
    // may use a different private Node than the project's helper scripts.
    const target: typeof report.target = { harness, version, arch: process.arch, platform: process.platform }
    exportTarget(skills, { ...report, target }, bin, bundle.profiles)
    const launcher = launcherFor(runtime, harness, version)
    if (!launcher || target.harnessSha256 !== harnessSha256 || target.nodeSha256 !== nodeSha256 ||
        (bundle.harnessSha256 !== undefined && bundle.harnessSha256 !== harnessSha256))
      throw new LaunchError(harness === 'codex' ? 'no_codex' : 'no_harness')
    return launcher
  }
  const launcher = verifyRuntime()
  if (harness !== 'codex') {
    const problem = isolationProblem(launcher, skills.some(s => s.kind === 'mcp'), use)
    if (problem) throw new LaunchError(problem)
  }
  return { bundle, verifyRuntime, launcher, bin, harness, dependencySha256 }
}

// Only a new installation needs source distributions. Use the same local
// resolver as the deployment command. A status read never installs wheels.
export async function prepareInstallation(
  bundle: ReturnType<typeof inspectZip>, signal: AbortSignal, authorize: () => void,
) {
  signal.throwIfAborted()
  authorize()
  try {
    bundle.skills = await restoreWheels(bundle.skills, false, signal)
  } catch {
    signal.throwIfAborted()
    throw new LaunchError('no_dependencies')
  }
  signal.throwIfAborted()
  authorize()
}
