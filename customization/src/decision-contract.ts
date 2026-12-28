import type { ContrastReport } from './contrast-contract.ts'

export type Selection = 'adopt' | 'keep' | 'no_selection' | 'alternatives'

export interface NextAction {
  action: 'collect_evidence' | 'repair_execution' | 'ask_user' | 'deliver' | 'finish'
  owner: 'evaluator' | 'service' | 'user'
  reason: string
}

export interface EfficiencyComparison {
  metric: 'durationMs' | 'requests'
  scope: 'all' | 'commission'
  role: 'observation' | 'objective' | 'tradeoff'
  target?: string
  status: 'observed' | 'met' | 'unmet' | 'unverified'
  pairs: number
  missing: number
  includeFailures?: boolean
  comparison?: 'selected' | 'paired'
  statistic?: 'mean' | 'each' | 'percentile' | 'unsupported'
  percentile?: number
  excluded?: number
  side?: 'original' | 'candidate'
  samples?: number
  selected?: number
  violations?: number
  // Per-answer checks count counterexamples, never averaging away a miss.
  before?: number
  after?: number
  delta?: number
}

// Portable, aggregate facts. No case identifiers, condition text or private
// observations are needed to distinguish fulfillment from comparison.
export type ObservationCounts = Record<
  'passed' | 'failed' | 'unverified' | 'unmeasured' | 'notApplicable', number
>
type VersionObservations = { first: ObservationCounts; repeats: ObservationCounts }
export interface Assessment {
  observations?: { selected: VersionObservations; baseline?: VersionObservations }
  // Keep the original fault separate from the agent's interpretation of a fix.
  reportedFailure?: {
    caseId: string
    original: 'pass' | 'fail' | 'uncertain' | 'missing' | 'observed'
    candidate: 'pass' | 'fail' | 'uncertain' | 'missing' | 'observed'
    comparable: boolean
    otherInputsBothPassed: number
  }
  publicGains?: number
  // Comparable pairs after removing single-sided, stale and disputed work.
  // Regressions replay earlier inputs and need not be fresh or public.
  paired?: number
  publicPairs?: number
  unpaired?: number
  unverifiedPairs?: number
  baseline?: Assessment['fulfillment']
  gaps?: string[]
  gapDetails?: { selected: string[]; baseline: string[]; comparison: string[] }
  efficiency?: EfficiencyComparison[]
  // Distinct requirements in each direction. A mixed requirement can
  // contribute once to both fixed and regressed.
  requirements?: Record<import('./acceptance-contract.ts').RequirementChange, number>
  // One observation per named check per pair. Several checks may be
  // attributable to a single business requirement, or to none.
  checks?: Record<import('./acceptance-contract.ts').RequirementChange, number>
  // Specified and registered checks only. Experiments may support a scoped
  // recommendation without any such check or an opinion from the reviewer.
  fulfillment: 'met' | 'unmet' | 'unverified' | 'notAssessed'
  comparison: 'gain' | 'loss' | 'mixed' | 'tie' | 'inconclusive' | 'repeat' | 'notCompared'
  // Count each task at most once per direction. A task can contain both.
  gains: number
  losses: number
  scope?: ContrastReport['scope']
  // Observed means a changed component was accessed on a task showing a gain.
  // That association alone cannot establish a causal effect.
  contribution: 'observed' | 'unverified' | 'unchanged' | 'notCompared'
}
