import type { Comparison, RequirementLink } from '../contract.ts'
import type { GradingContext } from './evaluation/engine.ts'
import type { IndependentDraft, Verification } from './task-draft.ts'
import type { AcceptanceResourcesState } from './acceptance-resources-contract.ts'
import type { trials } from './trials.ts'

export interface Runner {
  grading?: GradingContext
  checkIndependent?: ReturnType<typeof trials>['checkIndependent']
  directProbe?: ReturnType<typeof trials>['directProbe']
  execute: (row: Comparison) => Promise<void>
}

export interface FileChange {
  path: string
  kind: 'missing' | 'added' | 'empty' | 'content' | 'equivalent'
}

// Private and locked with the initial plan. Only the service assigns IDs.
export interface AcceptanceRisk {
  id: string
  conditionId: string
  hypothesis: string
  purpose: 'required' | 'exploratory'
  scope: 'isolated' | 'joint'
  criterion?: string
  change?: 'missing' | 'empty' | 'content'
  // New plans require a witness for the error, optionally in each named
  // group. Missing on earlier plans which retained per-grader obligations.
  coverage?: 'witness'
  planIds?: string[]
  targetFiles?: string[]
  // Recomputed for the current evidence. Never accept these in a plan.
  status?: ContrastStatus
  hypothesisStatus?: 'unassessed' | 'supported' | 'unsupported'
  open?: boolean
  checks?: RiskCheck[]
}

export interface RiskCheck {
  comparison: number
  version?: string
  criterion: string
  status: ContrastStatus
  source: 'review' | 'diagnostic' | 'blind'
  positive?: number
  negative?: number
  targets?: string[]
  changes?: FileChange[]
  supportsHypothesis?: boolean
}

export interface RiskContrast {
  // No ID on legacy contrasts. New, unplanned probes are exploratory.
  riskId?: string
  exploratory?: true
  hypothesis: string
  conflictingHypothesis?: string
  supportsHypothesis?: boolean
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
  contrast?: RiskContrast
  additionalContrasts?: RiskContrast[]
  // Independent controls on a sealed comparison never replace the original
  // tests or acquire a new grading version.
  supplements?: {
    contrast: RiskContrast
    tests: import('./evaluation/types.ts').Control[]
    checks: import('./evaluation/types.ts').GradingRecord['checks']
    version: string
  }[]
}

export type RequirementChange = 'fixed' | 'regressed' | 'unchanged' | 'unknown'
export type ContrastStatus = 'verified' | 'joint' | 'indistinguishable' | 'unverified' | 'not_applicable'

// Non-binding statements have no condition ID, verdict, or proof obligation.
export interface AcceptanceConsideration extends RequirementLink {
  scope: 'preference' | 'permission' | 'context' | 'diagnostic'
  source: 'goal' | 'reference'
  requirement: string
  description: string
  method?: string
  kind?: AcceptanceCondition['kind']
}

export interface AcceptanceCondition extends RequirementLink {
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
  contrasts?: { comparison: number; status: ContrastStatus; riskId?: string; exploratory?: true }[]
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
  // Set by the service only when it inspected a recorded action by the author.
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
  // One-based index into this round's comparisons, if applicable.
  comparison?: number
}
// The record is private. A proof ID survives renumbering of comparisons on
// reselection. Evidence collected by the requester never enters blind review.
export interface DisputeRecord {
  proofId: string
  at: number
  version: string
  kind: 'criterion' | 'grade' | 'program'
  inputLines?: number[]
  criterion?: string
  reason?: string
  evidenceIds: string[]
  observations: string[]
  previous?: Comparison['reassessment']
  verification?: Verification
}

export interface RevisionItem {
  id: string
  cause: 'incorrect' | 'missing' | 'extra' | 'order' | 'format' | 'execution' | 'evidence'
}
export interface AcceptanceSpace {
  field?: import('./field/types.ts').FieldState
  // Private resume identity, excluded from all agent and report projections.
  recoveryKey?: string
  // Stored only in the private workspace. Records remain keyed to a proof
  // across candidate reselection, even when comparison indices move.
  disputeHistory?: DisputeRecord[]
  considerations?: AcceptanceConsideration[]
  // Read-only Console shape. Independent assessment is issued exclusively as field.report.
  proposal?: import('./decision-contract.ts').DecisionProposal
  materials?: {
    snapshot: string
    items: { index: number; files: string[]; paths: string[]; reference?: 'pass' | 'fail' | 'uncertain' }[]
  }
  risks?: AcceptanceRisk[]
  basis?: {
    purpose: 'final'
    at: number
    conditions: string[]
    improvementIds?: string[]
    objectives: string[]
    tradeoffs: string[]
    // Private review of the user's meaning. Only aggregate measurements
    // and their status are included in the portable assessment.
    efficiency?: {
      metric: 'durationMs' | 'requests'
      role: 'objective' | 'tradeoff'
      quote: string
      target: string
      rationale: string
      // The private evaluator supplies a normalized reading for a quantity
      // expressed in words. Retain the literal and its source independently.
      normalized?: { value: string; unit: 'percent' | 'ms' | 'seconds' | 'requests' }
      statistic?: 'mean' | 'unsupported'
      includeFailures?: boolean
      requirementVersion: string
    }[]
  }
  casePlan?: import('./case-plan-contract.ts').CasePlan
  id: string
  candidate: number
  startedAt: number
  updatedAt: number
  status: 'running' | 'completed' | 'waiting'
  progress?: {
    reviewed?: number
    conditions: number
    cases: number
    reviewedCases?: number
    pendingReviews?: number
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
  // Material the author can change while keeping the same installed version.
  authorBasis?: { source: string; research: string }
  deferred?: string[]
  question?: string
}
