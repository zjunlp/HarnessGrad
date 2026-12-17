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
  expected?: string
  key?: string
  absoluteTolerance?: number
  relativeTolerance?: number
  script?: string
  modules?: Record<string, string>
  params?: Record<string, unknown>
  trace?: boolean
  metric?: Metric
}
export interface Control {
  name: string
  output?: string
  artifacts?: Record<string, string>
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
  id?: string
  kind?: Criterion['kind'] | 'files'
  path?: string
  observation?: string
  outcome?: Outcome | 'error'
  metric?: Metric & { value: number }
}
export type Finding = NonNullable<Verdict['findings']>[number]
export interface GradingRecord {
  version: string
  status: 'validated' | 'invalid' | 'error'
  explicit?: boolean
  methods: (Pick<Criterion, 'id' | 'requirement' | 'path' | 'trace'> & {
    kind: Criterion['kind'] | 'files'
  })[]
  checks: {
    name: string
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
  pendingScript?: { id: string; code: string }
  scoring?: ScoringPlan
  grading?: GradingRecord
  original?: Verdict
  candidate?: Verdict
}
