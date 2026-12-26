import type { MetricPair } from './assessment-score.ts'
import type { Comparison } from '../contract.ts'
import type { Metric } from './evaluation/types.ts'

export { sameFiles, metricPairs, pairOutcome as comparisonOutcome, type MetricPair } from './assessment-score.ts'

export interface Variant {
  // Explicitly compare without any components. Omit remove to remove all.
  bare?: boolean
  remove?: string[]
  replace?: { name: string; catalogId: string }[]
  pruneUnusedTools?: boolean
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
  const count = changes.filter(deploymentChange).length
  return !count ? 'sourceOnly' : count === 1 ? 'single' : 'joint'
}

export function deploymentChange(change: ContrastReport['changes'][number]) {
  return change.parts.length !== 1 || change.parts[0] !== 'source'
}

export function sameDeployment(scope?: ContrastReport['scope']) {
  return scope === 'unchanged' || scope === 'sourceOnly'
}

// Apply the same visibility boundary before grouping repeats, checking
// scores, or extracting public grading contracts from stored comparisons.
export function publicComparison(row: Comparison) {
  return row.kind === 'development' || row.kind === 'regression' || row.kind === 'ablation'
}
