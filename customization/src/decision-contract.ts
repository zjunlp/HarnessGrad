import type { ContrastReport } from './contrast-contract.ts'

// Portable, aggregate facts. No case identifiers, condition text or private
// observations are needed to distinguish fulfillment from comparison.
export interface Assessment {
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
