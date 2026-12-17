import type { RequirementLink } from '../contract.ts'
import type { AcceptanceCondition } from './acceptance-contract.ts'

// Check numbers are one-based in the run's visible comparison list.
// A linked task can provide context for a file or execution check.
export interface RequirementCoverage extends RequirementLink {
  requirement: string
  source: 'goal' | 'reference'
  // Earlier records and case-only plans omit the condition types.
  kinds?: NonNullable<AcceptanceCondition['kind']>[]
  checks: number[]
  independent: number[]
  status: 'passed' | 'failed' | 'unverified' | 'missing'
}

export function requiresIndependentCase(row: RequirementCoverage) {
  return !row.kinds?.length || row.kinds.includes('behavior')
}

// Persist the public assessment separately from reserved cases so a resume
// does not replan half of a test suite. No generated answers belong here.
export interface EvaluationPlan {
  requirements: {
    requirement: string
    source: 'goal' | 'reference'
    publicChecks: number[]
  }[]
  targets: { purpose: string; requirements: string[]; status?: 'verified' | 'unverified' }[]
  unavailable?: boolean
  contextDigest?: string
}
