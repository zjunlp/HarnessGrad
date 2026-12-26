import type { Answer, Verdict } from '../../contract.ts'

export type Outcome = 'pass' | 'fail' | 'uncertain' | 'clarify' | 'not_applicable'
export interface Metric {
  name: string
  unit: string
  direction: 'higher' | 'lower'
}
export interface Criterion {
  id: string
  requirement: string
  kind: 'text' | 'bytes' | 'csv' | 'json' | 'model' | 'python'
  path?: string
  requiredFiles?: string[]
  // Additional declared text artifacts to read alongside a model's target.
  contextFiles?: string[]
  expected?: string
  key?: string
  absoluteTolerance?: number
  relativeTolerance?: number
  script?: string
  modules?: Record<string, string>
  params?: Record<string, unknown>
  trace?: boolean
  serviceTrace?: boolean
  metric?: Metric
}
export interface Control {
  name: string
  output?: string
  artifacts?: Record<string, string>
  serviceCalls?: NonNullable<Answer['service']>['calls']
  executions?: Pick<NonNullable<Answer['executions']>[number], 'kind' | 'status'>[]
  expected: Record<string, Outcome>
  values?: Record<string, number>
}
export interface ScoringPlan {
  criteria: Criterion[]
  scripts?: Record<string, string>
  tests?: Control[]
}
export interface FindingDetails {
  // A successful host check can document context without testing a user goal.
  contextOnly?: true
  id?: string
  kind?: Criterion['kind'] | 'files' | 'service' | 'environment'
  path?: string
  observation?: string
  outcome?: Outcome | 'error'
  metric?: Metric & { value: number }
}
export type Finding = NonNullable<Verdict['findings']>[number]
export interface GradeEvidenceBinding {
  side: 'original' | 'candidate'
  executionId?: string
  reusedFrom?: string
  answerSha256: string
  receiptSha256?: string
  traceCoverage?: 'observed' | 'none_observed'
  // File model checks record the supplied view. [] denotes a host-side
  // result without a model call, an absent field is unknown or inapplicable.
  observations: { id: string; sha256: string; modelReads?: string[] }[]
  integrity: 'verified' | 'unverified'
  startedAt?: number
  endedAt?: number
}
export interface GradingRecord {
  version: string
  // Private links to controls are frozen independently of the scoring plan.
  riskBinding?: string
  status: 'validated' | 'invalid' | 'error'
  explicit?: boolean
  methods: (Pick<Criterion, 'id' | 'requirement' | 'path' | 'trace'> & {
    kind: Criterion['kind'] | 'files' | 'service' | 'environment'
    dependency?: string
    reads?: string[]
  })[]
  checks: {
    name: string
    source?: 'author' | 'reviewer'
    exploratory?: true
    reusedFrom?: string
    sample?: string
    observations?: GradeEvidenceBinding['observations']
    retained?: string[]
    dependency?: string
    triggered?: string[]
    joint?: boolean
    expected: Control['expected']
    actual: Control['expected']
    expectedValues?: Control['values']
    actualValues?: Control['values']
    passed: boolean
    reason?: string
  }[]
  reason?: string
}
export interface GradeRevision {
  at: number
  reason: string
  // The snapshot below is the prior measurement. A completed revision
  // points to its replacement by version, including a same-plan rescore.
  version?: string
  status?: 'reviewing' | 'upheld' | 'unresolved' | 'approved' | 'applied'
  dispute?: {
    kind: 'grade' | 'program'
    reason: string
    criterion?: string
    inputLines?: number[]
  }
  basis?: string
  affected?: string[]
  retained?: string[]
  authority?: 'user' | 'reviewer'
  pendingScript?: { id: string; code: string }
  scoring?: ScoringPlan
  grading?: GradingRecord
  original?: Verdict
  candidate?: Verdict
}
