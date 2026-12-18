import type { ContrastReport } from './contrast-contract.ts'

export type Selection = 'adopt' | 'keep' | 'no_selection' | 'alternatives'

export interface DecisionProposal {
  selection: Selection
  // A private justification, never included in the exported bundle.
  reason: string
  proofIds: string[]
}

export interface NextAction {
  action: 'collect_evidence' | 'resolve_dispute' | 'improve' | 'repair_execution' | 'ask_user' | 'deliver' | 'finish'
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
  // Arithmetic means of paired first answers. No values for an empty sample.
  before?: number
  after?: number
  delta?: number
}

// Portable, aggregate facts. No case identifiers, condition text or private
// observations are needed to distinguish fulfillment from comparison.
export interface Assessment {
  baseline?: Assessment['fulfillment']
  gaps?: string[]
  next?: NextAction
  efficiency?: EfficiencyComparison[]
  // Distinct requirements in each direction. A mixed requirement can
  // contribute once to both fixed and regressed.
  requirements?: Record<import('./acceptance-contract.ts').RequirementChange, number>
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
