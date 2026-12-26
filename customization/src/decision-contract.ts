import type { ContrastReport } from './contrast-contract.ts'

export type Selection = 'adopt' | 'keep' | 'no_selection' | 'alternatives'

export interface DecisionProposal {
  selection: Selection
  // A private justification, never included in the exported bundle.
  reason: string
  tradeoff?: string
  proofIds: string[]
}

export interface NextAction {
  action: 'decide' | 'collect_evidence' | 'resolve_dispute' | 'improve' | 'repair_execution' | 'ask_user' | 'deliver' | 'finish'
  owner: 'evaluator' | 'author' | 'service' | 'user'
  reason: string
}

export interface EfficiencyComparison {
  metric: 'durationMs' | 'requests'
  scope: 'all' | 'initial'
  role: 'observation' | 'objective' | 'tradeoff'
  target?: string
  status: 'observed' | 'met' | 'unmet' | 'unverified'
  pairs: number
  missing: number
  includeFailures?: boolean
  // Arithmetic means of paired first answers. No values for an empty sample.
  before?: number
  after?: number
  delta?: number
}

// Portable, aggregate facts. No case identifiers, condition text or private
// observations are needed to distinguish fulfillment from comparison.
export type ObservationCounts = Record<
  'passed' | 'failed' | 'unverified' | 'unmeasured' | 'invalid' | 'notApplicable', number
>
type VersionObservations = { first: ObservationCounts; repeats: ObservationCounts }
export interface Assessment {
  observations?: { selected: VersionObservations; baseline?: VersionObservations }
  // Absence of a recommendation is distinct from an evaluator's abstention.
  recommendation?: 'pending' | 'proposed' | 'abstained' | 'stale'
  repair?: { status: 'verified' | 'unverified'; preservedCases: number }
  publicGains?: number
  // Comparable pairs after removing single-sided, stale and disputed work.
  // Regressions replay earlier inputs and need not be fresh or public.
  paired?: number
  publicPairs?: number
  // Verified on the selected version, including single-sided counterexamples.
  independentInputs?: number
  // Original measurements above remain historical after selector feedback.
  afterFeedback?: { inputs: number; pairs: number; reviewedPairs: number }
  independentPairs?: number
  unpaired?: number
  unverifiedPairs?: number
  baseline?: Assessment['fulfillment']
  gaps?: string[]
  gapDetails?: { selected: string[]; baseline: string[]; comparison: string[] }
  // Separate a gain on any task from proof of each requested improvement.
  improvementTargets?: Record<string, 'verified' | 'unverified'>
  next?: NextAction
  efficiency?: EfficiencyComparison[]
  // Distinct requirements in each direction. A mixed requirement can
  // contribute once to both fixed and regressed.
  requirements?: Record<import('./acceptance-contract.ts').RequirementChange, number>
  // One observation per named check per pair. Several checks may be
  // attributable to a single business requirement, or to none.
  checks?: Record<import('./acceptance-contract.ts').RequirementChange, number>
  fulfillment: 'met' | 'unmet' | 'unverified' | 'notAssessed'
  comparison: 'gain' | 'loss' | 'mixed' | 'tie' | 'inconclusive' | 'repeat' | 'notCompared'
  // Count each task at most once per direction. A task can contain both.
  gains: number
  losses: number
  independentGains: number
  scope?: ContrastReport['scope']
  // Observed means a changed component was accessed on a task showing a gain.
  // That association alone cannot establish a causal effect.
  contribution: 'observed' | 'unverified' | 'unchanged' | 'notCompared'
}
