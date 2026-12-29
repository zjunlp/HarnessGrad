import type { Skill } from '../contract.ts'
import { answerAdapters } from './answer-adapters.ts'
import { launcherFor } from './answer-runtimes.ts'
import type { Runtime } from './config.ts'
import { deliverBundle } from './delivery.ts'
import type { DeliveryDiagnostics, DeliveryProbeBinding, DeliveryReport, RequiredEntries } from './delivery-contract.ts'
import { parseProbes, protectedVector, type InstallProbe } from './delivery-probe.ts'

// Keep command outputs out of report projections. A receipt is either
// returned by the agent tool or attached to one delivery attempt.
export function collectDeliveryDetails(details: DeliveryDiagnostics, ...keys: (string | undefined)[]) {
  return {
    onOperation(operation: import('./deploy-project.ts').ProjectOperation) {
      const safe = protectedVector(operation, ...keys)
        ? { action: operation.action, files: [], unavailable: '操作明细含受保护内容。' }
        : operation
      const operations = details.operations ??= []
      operations.push(safe)
    },
    onProbe(result: import('./delivery-contract.ts').ProbeResult) {
      if (protectedVector(result, ...keys))
        (details.probes ??= []).push({ component: result.component, entry: result.entry, unavailable: '受保护内容未保留。' })
      else (details.probes ??= []).push(result)
    },
  }
}

export type ProbeRequest = Omit<DeliveryProbeBinding, 'sha256'>

// Synthetic examples use the deployment CLI's file and MCP validators.
// The agent cannot override the selected component or install extra code.
export function syntheticProbe(request: ProbeRequest, report: DeliveryReport, ...keys: (string | undefined)[]) {
  const { fixture, component, entry, argv } = request
  if (!fixture || typeof fixture !== 'object' || Array.isArray(fixture) || request.example !== undefined ||
      ['entry', 'component', 'argv'].some(k => Object.hasOwn(fixture, k))) return
  const target = report.entries.find(row => row.component === component && row.entry === entry)
  if (!target || (target.kind === 'mcp' && argv.length)) return
  const probe = target.kind === 'mcp' ? { ...fixture, component } : { ...fixture, component, entry, argv }
  try {
    return parseProbes([probe], report, ...keys)[0]
  } catch {
    return
  }
}

// Use the same clean installer, permissions probes, target CLI, dependency
// checks and offline response fixtures as the final package. Never execute
// user-supplied commands directly on the host or call a remote model.
export async function testComponent(
  skills: Skill[], probe: InstallProbe, report: DeliveryReport, runtime: Runtime | undefined, signal: AbortSignal,
  authorize: () => void, requiredEntries?: RequiredEntries, details?: DeliveryDiagnostics,
) {
  const { harness, version } = report.target
  const harnessBin = runtime?.binaries?.[harness].get(version)
  if (!runtime || !harnessBin)
    return { status: 'uncertain', detail: '本次运行缺少可验证的底座，未执行组件检查。' } as const
  try {
    await deliverBundle(skills, version, signal, answerAdapters[harness].verify, {
      report, requiredEntries, authorize, nativeProbes: true, probes: [probe], harness, harnessBin,
      ...(details && collectDeliveryDetails(details, runtime.actor.apiKey, runtime.planner.apiKey)),
      checkedLauncher: () => launcherFor(runtime, harness, version),
    })
  } catch {
    signal.throwIfAborted()
    if (report.tools.status !== 'fail')
      return { status: 'uncertain', detail: '无法完成组件隔离安装或权限核对，未取得有效结论。' } as const
  }
  const item = report.entries.find(row => row.probeSha256 === probe.sha256)
  if (item?.tool.status === 'not-applicable' && item.invocation) return item.invocation
  return item?.tool ?? { status: 'uncertain', detail: '没有可核对的入口记录。' } as const
}
