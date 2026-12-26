import type { AcceptanceCondition, ContrastStatus } from './acceptance-contract.ts'
import type { ObservationCounts } from './decision-contract.ts'
import type { EvaluationProtocol } from '../contract.ts'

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

export interface EvidenceCaseItem {
  comparison: number
  caseId?: string
  bucket: 'development' | 'independent' | 'regression' | 'specified'
  paired: boolean
  independent: boolean
  status?: 'pass' | 'fail' | 'uncertain' | 'invalid'
  reused?: boolean
  repeats?: ObservationCounts
}

export interface EvidenceReport {
  // All case numbers use the released run's one-based comparison numbering.
  pairedCases: number[]
  pairedCaseIds?: string[]
  development: ObservationCounts
  independent: ObservationCounts
  regression: ObservationCounts
  specified: ObservationCounts
  repeats?: ObservationCounts
  items?: EvidenceCaseItem[]
  controls: Record<ContrastStatus, number>
  gaps: { selected: string[]; baseline: string[]; comparison: string[] }
  scenarios: { scenario: UsageScenario; tested: number[]; independent: number[] }[]
  claims: {
    conditionId: string
    subject: NonNullable<AcceptanceCondition['kind']>
    status: AcceptanceCondition['status']
    cases: number[]
    caseIds?: string[]
    independent: number[]
    independentCaseIds?: string[]
    proofIds: string[]
    controls: Record<ContrastStatus, number>
  }[]
}
