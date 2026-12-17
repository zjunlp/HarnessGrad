import type { Comparison } from '../contract.ts'
import { differentScope, effectiveStatus, scoringConflict, type MetricPair } from './assessment-score.ts'
import type { Metric } from './evaluation/types.ts'

export { sameFiles, metricPairs, type MetricPair } from './assessment-score.ts'

export interface Variant {
  remove?: string[]
  replace?: { name: string; catalogId: string }[]
  pruneUnusedTools?: boolean
}

// The Console and both kinds of comparison must interpret the same pair alike.
export function comparisonOutcome(
  row: Comparison,
): 'gain' | 'loss' | 'bothPass' | 'bothFail' | 'unresolved' | 'conflict' {
  if (scoringConflict(row)) return 'conflict'
  const a = effectiveStatus(row, 'original')
  const b = effectiveStatus(row, 'candidate')
  if (
    row.reassessment?.outcome === 'unresolved' ||
    (row.review && !['accept', 'overlap'].includes(row.review.status)) ||
    row.error ||
    !row.original ||
    !row.candidate ||
    differentScope(row) ||
    (a !== 'pass' && a !== 'fail') ||
    (b !== 'pass' && b !== 'fail')
  )
    return 'unresolved'
  if (a === b) return a === 'pass' ? 'bothPass' : 'bothFail'
  return b === 'pass' ? 'gain' : 'loss'
}

export interface ComponentObservation {
  name: string
  access?: 'loaded' | 'read'
  calls?: Partial<Record<'succeeded' | 'failed' | 'unknown', number>>
}

export interface RepeatedMetric extends Metric {
  id: string
  count: number
  unresolved: number
  meanDelta?: number
  minDelta?: number
  maxDelta?: number
  // Sample standard deviation of observed differences, only with two or more pairs.
  sdDelta?: number
}

// Counts include the current pair. Each run contributes once for this case.
export interface RepeatSummary {
  gain: number
  loss: number
  bothPass: number
  bothFail: number
  unresolved: number
  scoringConflict: boolean
  varied: boolean
  metrics?: RepeatedMetric[]
}

export interface ContrastReport {
  // 0 compares against the current starting combination.
  control: number
  scope?: 'single' | 'joint' | 'sourceOnly' | 'unchanged'
  changes: {
    name: string
    action: 'add' | 'remove' | 'edit' | 'replace'
    parts: string[]
    before?: string
    after?: string
  }[]
  checks: {
    example: number
    outcome: 'gain' | 'loss' | 'bothPass' | 'bothFail' | 'unresolved'
    before: string[]
    after: string[]
    observations?: { before: ComponentObservation[]; after: ComponentObservation[] }
    scoringConflict?: boolean
    repeats?: RepeatSummary
    metrics?: MetricPair[]
    beforeMs?: number
    afterMs?: number
  }[]
}

export function contrastScope(changes: ContrastReport['changes']): NonNullable<ContrastReport['scope']> {
  if (!changes.length) return 'unchanged'
  if (changes.every((c) => c.parts.length === 1 && c.parts[0] === 'source')) return 'sourceOnly'
  return changes.length === 1 ? 'single' : 'joint'
}
