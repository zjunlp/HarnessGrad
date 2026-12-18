import type { RequirementLink } from '../contract.ts'
import type { IndependentDraft, Verification } from './task-draft.ts'
import type { AcceptanceResourcesState } from './acceptance-resources-contract.ts'

export interface RequirementOrigin {
  requirement: string
  method: 'original' | 'derived' | 'reused' | 'unknown'
  records: { source: string; lines: number[]; digest: string }[]
  // The reviewed delivery check for a predeclared fixed constraint.
  delivery?: string
  // Private derivation, plus one-based positions in the reviewer's controls.
  // Equal positions explicitly report that the two behaviors look the same.
  contrast?: {
    hypothesis: string
    derivation: string
    criterion: string
    positive: number
    negative: number
  }
}

export type RequirementChange = 'fixed' | 'regressed' | 'unchanged' | 'unknown'
export type ContrastStatus = 'verified' | 'joint' | 'indistinguishable' | 'unverified'

export interface AcceptanceCondition extends RequirementLink {
  contrasts?: { comparison: number; status: ContrastStatus }[]
  // Private, one-based comparison numbers. An item may improve on one
  // example and regress on another even when both whole answers fail.
  comparison?: Record<RequirementChange, number[]>
  id: string
  source?: 'goal' | 'reference'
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
export const conditionTitle = (c: AcceptanceCondition) =>
  (c.source === 'reference' ? '【用户指定资料】' : '') + c.requirement + '（' + c.description + '）'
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
  // Distinguish a catalog original from a comparison with the delivery,
  // and a file read from the inventory containing the citation list.
  comparedDelivery?: true
  citationList?: true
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
export interface RevisionItem {
  id: string
  cause: 'incorrect' | 'missing' | 'extra' | 'order' | 'format' | 'execution' | 'evidence'
}
export interface AcceptanceSpace {
  basis?: {
    purpose: 'diagnostic' | 'final'
    at: number
    conditions: string[]
    objectives: string[]
    tradeoffs: string[]
  }
  casePlan?: import('./case-plan-contract.ts').CasePlan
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
    answers?: { original: number; candidate: number }
    gradedCases?: number
    proofs: number
    lastKind?: string
  }
  conditions: AcceptanceCondition[]
  proofs: AcceptanceProof[]
  cases: (Verification & {
    id: string
    purpose: string
    conditionIds: string[]
    planId?: string
    planSample?: number
    replacementReason?: string
    draft: IndependentDraft
    // Report only. Rejected inputs and expected answers stay in the draft.
    rejections?: { stage: 'input' | 'answer' | 'review'; reason?: string }[]
    comparison?: number
    error?: string
  })[]
  notes: string[]
  resources?: AcceptanceResourcesState
  summary?: string
  // An explicit request from the reviewer, separate from the verdict.
  revision?: RevisionItem[]
  // Material the author can change while keeping the same installed version.
  authorBasis?: { source: string; research: string }
  deferred?: string[]
  question?: string
}
