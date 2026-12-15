import type { IndependentDraft } from './task-draft.ts'
import type { AcceptanceResourcesState } from './acceptance-resources-contract.ts'

export interface AcceptanceCondition {
  id: string
  requirement: string
  description: string
  method: string
  kind?: 'behavior' | 'artifact' | 'source' | 'execution' | 'research'
  status: 'passed' | 'failed' | 'missing' | 'unverified' | 'error' | 'clarify'
  reason?: string
  proofIds?: string[]
}
export const conditionTitle = (c: AcceptanceCondition) => c.requirement + '（' + c.description + '）'
export interface AcceptanceProof {
  id: string
  at: number
  kind: string
  summary: string
  status: 'pass' | 'fail' | 'uncertain' | 'error'
  detail?: string
  // Report-only references to the author's already visible materials.
  sourceEvidenceIds?: string[]
  conditionIds: string[]
  // One-based index into this round's comparisons, if applicable.
  comparison?: number
}
export interface AcceptanceSpace {
  id: string
  candidate: number
  startedAt: number
  updatedAt: number
  status: 'preparing' | 'prepared' | 'running' | 'completed' | 'waiting'
  progress?: { reviewed?: number; conditions: number; cases: number; proofs: number; lastKind?: string }
  conditions: AcceptanceCondition[]
  proofs: AcceptanceProof[]
  cases: {
    id: string
    purpose: string
    conditionIds: string[]
    draft: IndependentDraft
    comparison?: number
    error?: string
  }[]
  notes: string[]
  resources?: AcceptanceResourcesState
  summary?: string
  deferred?: string[]
  question?: string
}
