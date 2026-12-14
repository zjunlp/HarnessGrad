// Check numbers are one-based in the run's visible comparison list.
// "passed" describes the mapped checks, not complete validation of a rule.
export interface RequirementCoverage {
  requirement: string
  source: 'goal' | 'reference'
  checks: number[]
  independent: number[]
  status: 'passed' | 'failed' | 'unverified' | 'missing'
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
