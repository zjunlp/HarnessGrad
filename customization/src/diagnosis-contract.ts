// Candidate 0 is the starting version. Public example, review and finding
// numbers start at 1. They never index the evaluator's private case list.
export interface TrialDiagnosis {
  execution?: string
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

// IDs are local to one execution receipt. Native IDs, arguments and output
// are transient. Times describe when the adapter observed each event.
export interface TrialCall {
  id: number
  kind: 'shell' | 'python' | 'node' | 'mcp' | 'read' | 'write' | 'edit' | 'skill' | 'patch'
  status: 'succeeded' | 'failed' | 'unknown'
  startedAt?: number
  endedAt?: number
  command?: string
  cwd?: '/work' | 'other' | 'unknown'
  exitCode?: number | null
  component?: string
  entry?: string
  issue?: string
  line?: number
}

export interface ExecutionTrace {
  usage?: import('../contract.ts').AnswerUsage
  source: import('./harness.ts').Harness
  capture: 'complete' | 'partial' | 'unavailable'
  gaps: string[]
  reads: { component: string; status: 'confirmed' | 'notObserved' | 'unobservable' }[]
  calls: TrialCall[]
  interruption?: 'cancelled' | 'timeout'
}
