import type { Run } from '../contract.ts'
import type { Delivery, DeliveryEntry } from './delivery-contract.ts'
import { failedTrials } from './delivery-history.ts'
import { deliveryVerified } from './delivery-report.ts'

export function deliveryEvidenceStatus(
  delivery?: Delivery,
): { kind: 'counterevidence' | 'failed' | 'unverified'; reason: string } | undefined {
  if (!delivery) return undefined
  if (failedTrials(delivery).length > 0) {
    return {
      kind: 'counterevidence',
      reason: '重装后公开任务复测曾未通过，请核对历次复测结果。',
    }
  }
  const report = delivery.report
  if (report?.entries.some((e) => e.required && (e.invocation?.status === 'fail' || e.tool.status === 'fail' || e.permissions.status === 'fail'))) {
    return {
      kind: 'failed',
      reason: '重装后必需入口检查未通过，请核对交付检查报告。',
    }
  }
  const reportFailed = Boolean(
    report &&
      [
        report.build,
        report.install,
        report.terminal,
        report.permissions,
        report.remove,
      ].some((item) => item?.status === 'fail'),
  )
  if (
    delivery.install === 'fail' ||
    delivery.remove === 'fail' ||
    (delivery.status === 'failed' && (!report || !delivery.business?.cases.some(item => item.gap))) ||
    reportFailed
  ) {
    return {
      kind: 'failed',
      reason: '重装交付检查未通过（构建、安装、终端、权限、工具或卸载存在失败项），请核对交付检查报告。',
    }
  }
  if (delivery.status === 'unverified' || (delivery.status === 'ready' && report && !deliveryVerified(report))) {
    return {
      kind: 'unverified',
      reason: '交付包的重装、安全、卸载或必查入口尚未全部核实，请核对交付检查报告。',
    }
  }
  if (delivery.business && report && delivery.status !== 'running' &&
      (delivery.business.cases.some(item => item.gap) ||
        delivery.trialLinks?.some(link => link.status !== 'observed' && link.status !== 'pass') ||
        !delivery.trialLinks?.length))
    return { kind: 'unverified', reason: '已安排的装后业务实测未全部核实，请查看缺测范围与各次结果。' }
  return undefined
}

export function hasEntryFailure(entry: DeliveryEntry) {
  return entry.invocation?.status === 'fail' || entry.permissions.status === 'fail' ||
    entry.tool.status === 'fail' || !!entry.replay?.failed
}

// Derive notices from the installation under review. Never forward raw logs,
// user examples or another commission's opinions to a subsequent planner.
export function deliveryLimitations(delivery?: Delivery) {
  const status = deliveryEvidenceStatus(delivery)
  const notes = status ? [status.reason] : []
  const report = delivery?.report
  if (!report) return notes
  for (const name of report.usageUnknown ?? [])
    notes.push(name + ' 的随包脚本用途尚未说明，不能确认本版是否依赖这些脚本。')
  for (const entry of report.entries) {
    const name = entry.component + '/' + entry.entry
    if (entry.required && entry.invocation?.status !== 'pass')
      notes.push(name + (entry.invocation?.status === 'fail' ? ' 装后调用失败。' : ' 尚未核实安装后能否成功调用。'))
    if (!entry.required && hasEntryFailure(entry))
      notes.push(name + ' 的可选入口检查或调用曾失败，不能据此确认该用法可用。')
    if (entry.replay?.unrecovered)
      notes.push(name + ' 在 ' + entry.replay.unrecovered +
        ' 次装后业务作答中调用失败，未见同次作答恢复。入口独立检查另计。')
  }
  return notes
}

export function withDeliveryChecks(run: Run): Run {
  const delivery = run.delivery
  const status = deliveryEvidenceStatus(delivery)
  if (!status) return run
  return {
    ...run, limitations: [...new Set([...(run.limitations ?? []), status.reason])],
  }
}
