// Candidate 0 is the starting version. Public example, review and finding
// numbers start at 1. They never index the evaluator's private case list.
export interface TrialDiagnosis {
  example: number
  result: 'pass' | 'fail' | 'gain' | 'regression' | 'uncertain' | 'ungraded'
  observations: string[]
}

export interface ImprovementHypothesis {
  candidate: number
  examples: number[]
  cause: string
  prediction: string
}

export interface ProbeContrast {
  expected: string
  alternative: string
}

export interface DiagnosticProbe {
  example: number
  candidate: number
  purpose: string
  contrast?: ProbeContrast
  review?: number
  finding?: number
}

export interface ImplementationFinding {
  component: string
  path: string
  risk: string
  purpose: string
  contrast: ProbeContrast
}

export interface ImplementationReview {
  id: number
  candidate: number
  examples: number[]
  focus?: string
  summary: string
  findings: ImplementationFinding[]
  at: number
  digest: string
}
