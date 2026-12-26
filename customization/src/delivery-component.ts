import type { Comparison, Run, Skill } from '../contract.ts'
import { answerAdapters } from './answer-adapters.ts'
import { launcherFor } from './answer-runtimes.ts'
import type { Runtime } from './config.ts'
import { deliverBundle } from './delivery.ts'
import type { DeliveryProbeBinding, DeliveryReport } from './delivery-contract.ts'
import { parseProbes, type InstallProbe } from './delivery-probe.ts'
import { validateFileTask, type ActorFiles } from './file-task.ts'
import { publicResult, publicTrialExecutions, trialSnapshot } from './trial-files.ts'

export type ProbeRequest = Omit<DeliveryProbeBinding, 'sha256'>

// A recorded read is data for a component test, never a new service call.
// trialSnapshot checks the execution digest, input, answer, scope and revision.
// Only the local simulator has replayable public response bodies. No host
// path, web page, state transition, service socket or grader is mounted.
export function replayFiles(
  run: Run, row: Comparison, request: ProbeRequest, files: ActorFiles,
) {
  const { getFiles, executionId, candidate, example } = request
  if (!getFiles) return !row.check.fileTask?.service && !row.check.fileTask?.environment && !executionId
  if (!Object.keys(getFiles).length) return !executionId
  if (!example || !row.check.fileTask?.service) return false
  const attempt = run.attempts?.[candidate - 1]
  const tested = attempt && publicResult(attempt, row)
  const choices = [tested, row].filter((item): item is Comparison => !!item)
  const entries = publicTrialExecutions(run)
  for (const choice of choices) {
    for (const side of ['candidate', 'original'] as const) {
      const id = choice.executionIds?.[side]
      if (!id || (executionId && id !== executionId)) continue
      const item = entries.find(e => e.id === id && e.side === side)
      const responses = item && trialSnapshot(run, item, [choice], [])?.summary.context.localResponses
      if (!responses) continue
      const reads = Object.entries(getFiles).map(([file, path]) => {
        const hits = responses.filter(r => r.path === path && r.method === 'GET' && r.status === 200)
        return { file, value: hits.length === 1 && 'body' in hits[0] ? hits[0].body : undefined }
      })
      if (reads.some(r => r.value === undefined || Object.hasOwn(files.inputs, r.file))) continue
      const inputs = { ...files.inputs, ...Object.fromEntries(reads.map(r => [r.file, r.value!])) }
      try {
        validateFileTask({ inputs, outputs: {}, deliverables: files.outputs, encodings: files.encodings })
      } catch {
        return false
      }
      files.inputs = inputs
      request.executionId = id
      return true
    }
  }
  return false
}

// Synthetic examples use the deployment CLI's file and MCP validators.
// The agent cannot override the selected component or install extra code.
export function syntheticProbe(request: ProbeRequest, report: DeliveryReport, ...keys: (string | undefined)[]) {
  const { fixture, component, entry, argv } = request
  if (!fixture || typeof fixture !== 'object' || Array.isArray(fixture) || request.example !== undefined ||
      request.getFiles !== undefined || request.executionId !== undefined ||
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
) {
  const { harness, version } = report.target
  const harnessBin = runtime?.binaries?.[harness].get(version)
  if (!runtime || !harnessBin)
    return { status: 'uncertain', detail: '本次运行缺少可验证的底座，未执行组件检查。' } as const
  try {
    await deliverBundle(skills, version, signal, answerAdapters[harness].verify, {
      report, nativeProbes: true, probes: [probe], harness, harnessBin,
      checkedLauncher: () => launcherFor(runtime, harness, version),
    })
  } catch {
    signal.throwIfAborted()
    if (report.tools.status !== 'fail')
      return { status: 'uncertain', detail: '无法完成组件隔离安装或权限核对，未取得有效结论。' } as const
  }
  const item = report.entries.find(row => row.probeSha256 === probe.sha256)
  return item?.tool ?? { status: 'uncertain', detail: '没有可核对的入口记录。' } as const
}
