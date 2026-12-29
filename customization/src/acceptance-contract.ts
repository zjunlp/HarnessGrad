import type { Comparison, RequirementLink } from '../contract.ts'
import type { GradingContext } from './evaluation/engine.ts'
import type { IndependentDraft, Verification } from './task-draft.ts'
import type { AcceptanceResourcesState } from './acceptance-resources-contract.ts'
import type { trials } from './trials.ts'

export interface Runner {
  grading?: GradingContext
  gradingFor?: (row: Comparison) => GradingContext
  checkIndependent?: ReturnType<typeof trials>['checkIndependent']
  directProbe?: ReturnType<typeof trials>['directProbe']
  execute: (row: Comparison) => Promise<void>
}

export interface FileChange {
  path: string
  kind: 'missing' | 'added' | 'empty' | 'content' | 'equivalent'
}

export interface ReviewContrast {
  hypothesis: string
  derivation: string
  criterion: string
  changes?: FileChange[]
  // Service-derived file checks fixed by the reviewed submission, never
  // inferred from which checks happened to reject it.
  targets?: string[]
  // One-based positions in the private reviewer's controls. Equal positions
  // explicitly report that the two behaviors look the same.
  positive: number
  negative: number
}

export interface RequirementOrigin {
  requirement: string
  method: 'original' | 'derived' | 'reused' | 'unknown'
  // An explicit reviewer veto also applies to fixed delivery checks.
  independent?: false
  transformation?: string
  records: {
    source: string
    lines: number[]
    digest: string
    // An opaque attachment has no readable lines. The digest covers all bytes.
    binary?: { parser: 'base64-v1'; scope: 'metadata'; bytes: number }
  }[]
  // The reviewed delivery check for a predeclared fixed constraint.
  delivery?: string
  contrasts?: ReviewContrast[]
}

export type RequirementChange = 'fixed' | 'regressed' | 'unchanged' | 'unknown'
export type ContrastStatus = 'verified' | 'joint' | 'indistinguishable' | 'unverified' | 'not_applicable'

// Non-binding statements have no condition ID, verdict, or proof obligation.
export interface AcceptanceConsideration extends RequirementLink {
  registeredAt?: number
  scope: 'preference' | 'permission' | 'context' | 'diagnostic'
  source: 'goal' | 'reference'
  requirement: string
  description: string
  method?: string
  kind?: AcceptanceCondition['kind']
}

export interface AcceptanceCondition extends RequirementLink {
  registeredAt?: number
  dailyRequest?: string
  // If the requirement itself is relational, all named behaviors must
  // be observed on the same answer to establish this condition.
  sameInputAs?: string[]
  verification?: 'fixed' | 'scenario' | 'stability'
  // Scope is set from the user's wording before inspecting the chosen version.
  // An omitted scope keeps legacy inspection rules.
  artifactScope?: 'implementation' | 'new' | 'required' | 'delivered' | 'internal'
  // A literal clause qualifying the object, e.g. "if a plug-in is added".
  applicability?: string
  contrasts?: { comparison: number; status: ContrastStatus; criterion: string }[]
  // Private, one-based comparison numbers. An item may improve on one
  // example and regress on another even when both whole answers fail.
  comparison?: Record<RequirementChange, number[]>
  id: string
  source?: 'goal' | 'reference'
  requirement: string
  description: string
  method: string
  kind?: 'behavior' | 'artifact' | 'source' | 'execution' | 'research'
  status: 'passed' | 'failed' | 'missing' | 'unverified' | 'error' | 'clarify' | 'not_applicable'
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
  // A verified action initiated by the author. The research record identifies the actual reader and any delegation.
  authorActivity?: true
  // Distinguish a catalog original from a comparison with the delivery,
  // and a file read from the inventory containing the citation list.
  comparedDelivery?: true
  citationList?: true
  // Service observation of the selected delivery only. Missing counts or
  // changes denote unknown inventory or baseline, never absence.
  artifact?: {
    subject: 'inventory' | 'contents'
    count?: number
    changed?: boolean
  }
  // Report-only references to the author's already visible materials.
  sourceEvidenceIds?: string[]
  conditionIds: string[]
  // One-based index into this run's comparisons, if applicable.
  comparison?: number
}
export interface AcceptanceSpace {
  field?: import('./field/types.ts').FieldState
  considerations?: AcceptanceConsideration[]
  id: string
  candidate: number
  startedAt: number
  updatedAt: number
  status: 'running' | 'completed'
  progress?: {
    reviewed?: number
    conditions: number
    cases: number
    reviewedCases?: number
    rejectedDrafts?: number
    executedCases?: number
    observedRepeats?: number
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
}
