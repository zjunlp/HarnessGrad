import type { Run } from '../../contract.ts'
import type { AcceptanceSpace } from '../acceptance-contract.ts'
import type { Runtime } from '../config.ts'
import { isTextCredentialSafe } from '../opinions.ts'
import { usesDailyRequest } from '../usage-scenarios.ts'
import type { FieldReport, OpinionValidity } from './types.ts'

// Credential/host-secret hygiene check only. Business prose in authorized
// findings or limitations is never censored for wording overlap.
export function safeText(
  value: unknown,
  _space?: AcceptanceSpace,
  runtime?: Runtime,
): value is string {
  return isTextCredentialSafe(value, runtime)
}

export const dailyLimit = '用户指定的日常原话缺少支持该版本的通过记录或同题对照。请核对依据，必要时按原话补测。'

export type DailyGapReason =
  | 'unmeasured'
  | 'not_independent'
  | 'not_passed'
  | 'unpaired'
  | 'uncited'

export type DailySideBreakdown = {
  measured: number[]
  independent: number[]
  passed: number[]
  paired: number[]
  citedReuse: number[]
  citedReplacement: number[]
}

export type DailyGapItem = {
  scope: 'candidate' | 'original' | 'replacement'
  side: 'candidate' | 'original'
  reason: DailyGapReason
  message: string
}

export type DailyGapReport = {
  gaps: DailyGaps
  bySide: Record<'candidate' | 'original', DailySideBreakdown>
  items: DailyGapItem[]
}

export type DailyGaps = {
  candidate?: true
  original?: true
  replacement?: true
}

function isActiveValidity(validity?: OpinionValidity): boolean {
  return !validity || validity === 'valid'
}

function sideLabel(side: 'candidate' | 'original'): string {
  return side === 'candidate' ? '候选版' : '起始版'
}

function formatIds(ids: number[]): string {
  return ids.map((id) => '#' + id).join('、')
}

function baseDailyGap(
  scope: DailyGapItem['scope'],
  side: 'candidate' | 'original',
  stats: DailySideBreakdown,
): DailyGapItem | undefined {
  const label = sideLabel(side)
  if (!stats.measured.length) {
    return {
      scope,
      side,
      reason: 'unmeasured',
      message: `用户指定的日常原话在${label}尚未按原话完成实测（已按原话实测 0 项），结论不能视为按原话验证。`,
    }
  }
  if (!stats.independent.length) {
    return {
      scope,
      side,
      reason: 'not_independent',
      message: `用户指定的日常原话在${label}虽已按原话实测 ${stats.measured.length} 项（${formatIds(stats.measured)}），但均不具备独立验证资格（属公开/历史复用、附件复用或存在未决异议），独立原话样本为 0 项。`,
    }
  }
  if (!stats.passed.length) {
    return {
      scope,
      side,
      reason: 'not_passed',
      message: `用户指定的日常原话在${label}已有 ${stats.independent.length} 项独立实测（${formatIds(stats.independent)}），但均未取得通过结果（通过 0/${stats.independent.length} 项）。`,
    }
  }
  return undefined
}

// Inspect verbatim daily-wording measurement, independence, passing, pairing,
// and finding citation separately so distinct causes never collapse into one
// conflated limitation. Never clears or blanks opinions.
export function dailyGapReport(
  report: FieldReport,
  run?: Run,
  options?: { subjectSide?: 'candidate' | 'original' },
): DailyGapReport {
  const gaps: DailyGaps = {}
  const items: DailyGapItem[] = []
  const daily = report.coverage.daily
  const pairedSet = new Set([
    ...(report.coverage.independent?.paired ?? []),
    ...(report.coverage.reviewedIndependentPairs ?? []),
  ])
  const isCited = (area: 'replacement' | 'reuse', side: 'candidate' | 'original', id: number) => {
    if (!report.coverage.independent?.[side].includes(id)) return false
    const row = run?.comparisons?.[id - 1]
    if (run?.dailyRequest && (!row || !usesDailyRequest(row.check, run.dailyRequest))) return false
    return report.findings.some(
      (f) =>
        f.area === area &&
        f.action &&
        f.action !== 'defer' &&
        isActiveValidity(f.validity) &&
        f.links.some((link) => link.side === side && !link.repeat && link.comparison === id),
    )
  }

  const buildSide = (side: 'candidate' | 'original'): DailySideBreakdown => {
    const independentSet = new Set(report.coverage.independent?.[side] ?? [])
    const passed = (daily?.[side] ?? []).filter((id) => {
      if (!run?.dailyRequest) return true
      const row = run.comparisons?.[id - 1]
      return Boolean(row && usesDailyRequest(row.check, run.dailyRequest))
    })
    let measured: number[]
    let independent: number[]
    if (run?.dailyRequest && run.comparisons) {
      measured = []
      for (const [idx, row] of run.comparisons.entries()) {
        if (row.observeOnly || !row[side]) continue
        if (usesDailyRequest(row.check, run.dailyRequest)) measured.push(idx + 1)
      }
      independent = measured.filter((id) => independentSet.has(id))
      for (const id of passed) {
        if (!measured.includes(id)) measured.push(id)
        if (!independent.includes(id)) independent.push(id)
      }
      measured.sort((a, b) => a - b)
      independent.sort((a, b) => a - b)
    } else {
      measured = [...passed]
      independent = [...passed]
    }
    const paired = passed.filter((id) => pairedSet.has(id))
    const citedReuse = passed.filter((id) => isCited('reuse', side, id))
    const citedReplacement = paired.filter((id) => isCited('replacement', side, id))
    return { measured, independent, passed, paired, citedReuse, citedReplacement }
  }

  const bySide: Record<'candidate' | 'original', DailySideBreakdown> = {
    candidate: buildSide('candidate'),
    original: buildSide('original'),
  }
  const seenKeys = new Set<string>()
  const pushItem = (item: DailyGapItem) => {
    const key = `${item.side}:${item.reason}:${item.scope === 'replacement' ? 'replacement' : 'reuse'}`
    if (seenKeys.has(key)) return
    seenKeys.add(key)
    items.push(item)
  }

  const activeReuse = report.choices?.reuse.filter((item) => isActiveValidity(item.validity)) ?? []
  const activeReplacement = report.choices?.replacement.filter((item) => isActiveValidity(item.validity)) ?? []

  for (const side of ['candidate', 'original'] as const) {
    const stats = bySide[side]
    const label = sideLabel(side)
    const hasPositiveReuse = activeReuse.some((item) => item.side === side && item.action !== 'avoid')
    if (hasPositiveReuse && !stats.citedReuse.length) {
      gaps[side] = true
      const base = baseDailyGap(side, side, stats)
      if (base) {
        pushItem(base)
      } else {
        pushItem({
          scope: side,
          side,
          reason: 'uncited',
          message: `用户指定的日常原话在${label}已有 ${stats.passed.length} 项独立通过记录（${formatIds(stats.passed)}），但当前复用建议尚未引用这些日常原话证据。`,
        })
      }
    }

    const recommendsSide = activeReplacement.length
      ? activeReplacement.some(
          (item) => item.action === 'split' || item.action === (side === 'candidate' ? 'replace' : 'retain'),
        )
      : report.selection === 'alternatives' || report.selection === (side === 'candidate' ? 'adopt' : 'keep')
    if (recommendsSide && !stats.citedReplacement.length) {
      gaps.replacement = true
      const base = baseDailyGap('replacement', side, stats)
      if (base) {
        // Avoid repeating an identical base gap message if reuse already emitted it for the same side.
        if (!items.some((existing) => existing.side === side && existing.reason === base.reason)) {
          pushItem(base)
        }
      } else if (!stats.paired.length) {
        pushItem({
          scope: 'replacement',
          side,
          reason: 'unpaired',
          message: `用户指定的日常原话在${label}虽有 ${stats.passed.length} 项独立通过记录（${formatIds(stats.passed)}），但缺少可比的同题双版对照，不能据此单独支持换版比较。`,
        })
      } else {
        pushItem({
          scope: 'replacement',
          side,
          reason: 'uncited',
          message: `用户指定的日常原话已有 ${stats.paired.length} 组可比同题通过对照（${formatIds(stats.paired)}），但当前换版建议尚未引用这些日常原话对照。`,
        })
      }
    }
  }

  // If no directional reuse/replacement recommendation triggered a gap, still
  // report a subject-level daily gap when the evaluated subject lacks any passing
  // independent daily measurement (preserving distinct unmeasured / not_independent / not_passed causes).
  if (options?.subjectSide) {
    const stats = bySide[options.subjectSide]
    const base = baseDailyGap(options.subjectSide, options.subjectSide, stats)
    if (base && !items.some((existing) => existing.side === options.subjectSide && existing.reason === base.reason)) {
      pushItem(base)
    }
  }

  return { gaps, bySide, items }
}

// Informational check of whether cited daily-request evidence actually used
// the requested daily wording. Never clears or blanks opinions.
export function dailyRestrictions(report: FieldReport, run?: Run): DailyGaps {
  return dailyGapReport(report, run).gaps
}

export function dailyLimitations(
  report: FieldReport,
  run?: Run,
  subjectSide?: 'candidate' | 'original',
): string[] {
  if (!run?.dailyRequest) return []
  return [...new Set(dailyGapReport(report, run, { subjectSide }).items.map((item) => item.message))]
}
