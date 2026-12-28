import type { Run } from '../contract.ts'
import type { ObservationCounts } from './decision-contract.ts'

// Workbench metadata contains only counts for the installed version. Opinion
// text, trial inputs and private evidence stay in the authorized report.
export interface DeliveryEvaluation {
  historical?: 'changed' | 'unknown'
  version: number
  passed: number
  failed: number
  unverified: number
  missing: number
  repeats: number
  original: number
  repeatFailed?: number
  repeatUnverified?: number
  repeatMissing?: number
  originalFailed?: number
  originalUnverified?: number
  originalMissing?: number
  excluded?: number
}

function total(c: ObservationCounts) {
  return c.passed + c.failed + c.unverified + c.unmeasured
}

export function deliveryEvaluation(run: Run): DeliveryEvaluation | undefined {
  const version = run.selectedAttempt
  const observations = run.assessment?.observations
  if (!version || !Number.isSafeInteger(version) || version < 1 || !observations?.selected ||
      (run.delivery?.candidate !== undefined && run.delivery.candidate !== version)) return
  const { selected: { first, repeats }, baseline } = observations
  const original = baseline ? [baseline.first, baseline.repeats] : []
  const groups = [first, repeats, ...original]
  const sum = (key: keyof ObservationCounts) => original.reduce((n, c) => n + c[key], 0)
  if (groups.some(c => !c || [c.passed, c.failed, c.unverified, c.unmeasured, c.notApplicable, total(c)]
      .some(n => !Number.isSafeInteger(n) || n < 0))) return
  const excluded = groups.reduce((n, c) => n + c.notApplicable, 0)
  const before = original.reduce((n, c) => n + total(c), 0)
  if (!Number.isSafeInteger(before) || !Number.isSafeInteger(excluded)) return
  return {
    version,
    passed: first.passed, failed: first.failed, unverified: first.unverified, missing: first.unmeasured,
    repeats: total(repeats), original: before,
    ...(repeats.failed && { repeatFailed: repeats.failed }),
    ...(repeats.unverified && { repeatUnverified: repeats.unverified }),
    ...(repeats.unmeasured && { repeatMissing: repeats.unmeasured }),
    ...(sum('failed') && { originalFailed: sum('failed') }),
    ...(sum('unverified') && { originalUnverified: sum('unverified') }),
    ...(sum('unmeasured') && { originalMissing: sum('unmeasured') }),
    ...(excluded && { excluded }),
  }
}

export function usageNotes(e: DeliveryEvaluation) {
  const describe = (title: string, total: number, failed = 0, unverified = 0, missing = 0) =>
    title + (total ? '通过 ' + (total - failed - unverified - missing) + ' 项，未通过 ' + failed +
      ' 项，未核实 ' + unverified + ' 项，缺测 ' + missing + ' 项。' : '未测。')
  return {
    headline: (e.historical === 'changed' ? '答题配置已变化，以下为历史结果 · '
      : e.historical === 'unknown' ? '无法核实答题配置一致，以下为历史结果 · ' : '') + '候选第 ' + e.version + ' 版',
    text: [
      describe('候选版首答', e.passed + e.failed + e.unverified + e.missing, e.failed, e.unverified, e.missing),
      describe('候选版复答', e.repeats, e.repeatFailed, e.repeatUnverified, e.repeatMissing),
      describe('起始版合计', e.original, e.originalFailed, e.originalUnverified, e.originalMissing),
      ...(e.excluded ? ['另有 ' + e.excluded + ' 项判据无效或不适用，未计入以上统计。'] : []),
      '结果仅对应受测输入。请在 Console 查看各方意见和当前限制。',
    ],
  }
}
