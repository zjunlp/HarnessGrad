import type { MetricPair } from './assessment-score.ts'
import type { Comparison } from '../contract.ts'

export { sameDeployment, sameFiles, metricPairs, pairOutcome as comparisonOutcome, type MetricPair } from './assessment-score.ts'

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
  // For an exported tool, reading the instructions and invoking this
  // entry are separate observations.
  entry?: string
  calls?: Partial<Record<'succeeded' | 'failed' | 'unknown', number>>
}

export function usedComponent(item: ComponentObservation) {
  return Boolean(item.calls?.succeeded || (item.access && !item.entry))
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

// Apply the same visibility boundary before grouping repeats, checking
// scores, or extracting public grading contracts from stored comparisons.
export function publicComparison(row: Comparison) {
  return row.kind === 'development' || row.kind === 'regression' || row.kind === 'ablation'
}
