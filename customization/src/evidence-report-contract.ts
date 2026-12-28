import type { AcceptanceCondition, ContrastStatus } from './acceptance-contract.ts'
import type { ObservationCounts } from './decision-contract.ts'
import type { EvaluationProtocol } from '../contract.ts'
import type { Execution } from './project-contract.ts'

// A scenario describes the public request, never the reference solution.
// The actor only gets request + the case's own public attachments and tools.
export interface UsageScenario {
  id: string
  version: string
  revision: number
  source: 'user' | 'goal' | 'agent'
  request: string
  materials: string
  capabilities: string
  retained: string
  knowledge?: EvaluationProtocol['scenario']
  knowledgeEvidence?: EvaluationProtocol['scenarioEvidence']
}

export interface AnswerReading {
  side: Execution['side']
  repeat?: number
  sourceRunId?: string
  executionId?: string
  executionStatus?: Execution['status']
  criteriaVersion?: string
  evaluationVersion?: string
  status: 'missing' | 'observed' | 'pass' | 'fail' | 'uncertain'
  recorded?: 'pass' | 'fail' | 'uncertain'
  disputed?: true
  reused?: true
  postHoc?: 'observation'
}

export interface EvidenceCaseItem {
  comparison: number
  caseId?: string
  taskRunId?: string
  historyOf?: string
  readings: AnswerReading[]
  bucket: 'development' | 'validation' | 'regression' | 'specified'
  scope?: 'specified' | 'registered' | 'exploration'
  paired: boolean
  observed?: boolean
  status?: 'pass' | 'fail' | 'uncertain'
  // A restriction never overwrites the measured grade.
  recorded?: 'pass' | 'fail' | 'uncertain'
  disputed?: true
  postHoc?: 'observation'
  reused?: boolean
  repeats?: ObservationCounts
}

export interface EvidenceReport {
  commissioned?: import('./case-obligations.ts').DevelopmentCoverage[]
  // Public execution receipts are indexed by issued example and version,
  // including attempts which never supplied a scored answer.
  publicAttempts?: (Pick<Execution, 'side' | 'status'> & {
    example: number
    caseId: string
    candidate: number
    executionId: string
    sourceRunId: string
    repeat?: number
    retryOf?: string
    grade?: 'ungraded' | 'pass' | 'fail' | 'uncertain' | 'pending'
  })[]
  // All case numbers use the released run's one-based comparison numbering.
  pairedCases: number[]
  pairedCaseIds?: string[]
  development: ObservationCounts
  validation: ObservationCounts
  regression: ObservationCounts
  specified: ObservationCounts
  repeats?: ObservationCounts
  items?: EvidenceCaseItem[]
  controls: Record<ContrastStatus, number>
  gaps: { selected: string[]; baseline: string[]; comparison: string[] }
  scenarios: { scenario: UsageScenario; tested: number[]; scored: number[] }[]
  claims: {
    conditionId: string
    subject: NonNullable<AcceptanceCondition['kind']>
    status: AcceptanceCondition['status']
    cases: number[]
    caseIds?: string[]
    proofIds: string[]
    controls: Record<ContrastStatus, number>
  }[]
}
