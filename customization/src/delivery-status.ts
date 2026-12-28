import type { Run } from '../contract.ts'
import type { Delivery } from './delivery-contract.ts'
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
  if (report?.entries.some((e) => e.required && (e.tool.status === 'fail' || e.permissions.status === 'fail'))) {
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

export function withDeliveryChecks(run: Run): Run {
  const delivery = run.delivery
  const status = deliveryEvidenceStatus(delivery)
  if (!status) return run
  return {
    ...run, limitations: [...new Set([...(run.limitations ?? []), status.reason])],
  }
}
