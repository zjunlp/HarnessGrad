import type { IndependentDraft } from './task-draft.ts'
import type { AcceptanceResourcesState } from './acceptance-resources-contract.ts'

export interface AcceptanceCondition {
  id: string
  requirement: string
  description: string
  method: string
  kind?: 'behavior' | 'artifact' | 'source' | 'execution' | 'research'
  status: 'passed' | 'failed' | 'missing' | 'unverified' | 'error' | 'clarify'
  // The reviewer may end exploration regardless of the verdict.
  stopReason?: string
  reason?: string
  proofIds?: string[]
}
export const conditionTitle = (c: AcceptanceCondition) => c.requirement + '（' + c.description + '）'
export interface AcceptanceProof {
  id: string
  // Console link to the operation that produced this proof, excluded from agent context.
  operationId?: string
  at: number
  kind: string
  summary: string
  status: 'pass' | 'fail' | 'uncertain' | 'error'
  detail?: string
  // Set by the service only when it inspected a recorded action by the author.
  authorActivity?: true
  // Report-only references to the author's already visible materials.
  sourceEvidenceIds?: string[]
  // The Console can request a filtered execution receipt after release.
  hasCheck?: true
  conditionIds: string[]
  // One-based index into this round's comparisons, if applicable.
  comparison?: number
}
export interface AcceptanceCheck {
  code?: string
  script?: string
  expected: string
  stdout?: string
}
export interface AcceptanceSpace {
  id: string
  candidate: number
  startedAt: number
  updatedAt: number
  status: 'preparing' | 'prepared' | 'running' | 'completed' | 'waiting'
  progress?: {
    reviewed?: number
    conditions: number
    cases: number
    reviewedCases?: number
    rejectedDrafts?: number
    executedCases?: number
    gradedCases?: number
    proofs: number
    lastKind?: string
  }
  conditions: AcceptanceCondition[]
  proofs: AcceptanceProof[]
  cases: {
    id: string
    purpose: string
    conditionIds: string[]
    draft: IndependentDraft
    // Report only. Rejected inputs and expected answers stay in the draft.
    rejections?: { stage: 'input' | 'answer' | 'review'; reason?: string }[]
    comparison?: number
    error?: string
  }[]
  notes: string[]
  resources?: AcceptanceResourcesState
  summary?: string
  deferred?: string[]
  question?: string
}
