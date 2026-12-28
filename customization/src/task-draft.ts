import type { Check, FileTask, TaskReview } from '../contract.ts'
import type { GradingRecord, ScoringPlan } from './evaluation/types.ts'

// Private evidence held between an independent computation and its review.
export type Verification = {
  derivation?: { lines: number[]; basis: string; result: string; code?: string }
  referenceOutput?: string | null
  failedCalculation?: { code: string; error: string }
}

type DraftInput = { prompt: string } & Partial<Pick<FileTask,
  'inputs' | 'deliverables' | 'presenceOnly' | 'reply' | 'service' | 'environment' | 'actorView' | 'outputMode' | 'encodings'>>
type Stage = 'input' | 'answer' | 'review'
export type DraftSource = { groupId: string; sourceRunId?: string }
export interface Citation { source: string; first: number; last: number }
export interface Counterexample {
  locations?: { basis: Citation; excerpt: Citation }
  dimension: string
  basis: string
  excerpt: string
  conflict: string
  clarify?: boolean
  blindCheck?: boolean
}
export type ReviewFocus = Pick<Counterexample, 'dimension' | 'basis' | 'excerpt'>

// The saved request refers to immutable files in this acceptance workspace.
// A malformed proposed scorer is editable data, never an executable Check.
export interface CaseRevision {
  revision: number
  fields: Record<string, unknown>
  changed: string[]
  inputDigest?: string
  referenceDigest?: string
  scoringDigest?: string
  scoringOutputs?: string[]
  // A retry can leave the proposed fields unchanged while the reviewer or
  // a calibration check produces a different outcome. Keep both observations.
  earlierFailures?: { issue: NonNullable<CaseRevision['issue']>; grading?: GradingRecord }[]
  // Private preflight observation only. Never count it as a measurement.
  missingIndependentFor?: string[]
  failedGrading?: GradingRecord
  issue?: { path: string; error: string; actualType?: string; allowed?: string[]; reads?: string[] }
}

export type ReviewDetail = { code: string; path: string; relatedPath?: string; allowed?: (string | number)[] }
// Host-private checkpoint. A reviewer's proposed tool arguments are not a
// validated review and must never be projected into another role's context.
export interface ReviewAttempt {
  identity: string
  revision: number
  fields: Record<string, unknown>
  issue: ReviewDetail & { error: string }
  seen: string[]
  stopped?: true
}

// Never pass this object to a model. Only the input is needed to resume
// derivation. Only a requested draft review uses a separate session.
export interface IndependentDraft {
  revisions?: CaseRevision[]
  requests?: { id: string; digest: string; revision: number; result?: Record<string, unknown> }[]
  // Reuse a semantic decision only for the exact material its reviewer saw.
  reviewed?: { digest: string; review: TaskReview & Pick<Check, 'scoring'>; grading?: GradingRecord }
  scoringFailure?: { reason: string; grading?: GradingRecord }
  evidenceIds?: string[]
  // Only the private submission checker may resume proposed review fields.
  reviewAttempt?: ReviewAttempt
  review?: { focus: ReviewFocus; verification: Verification; disputes?: Counterexample[] }
  contextDigest?: string
  sources?: DraftSource[]
  // Only same-input re-derivation may receive these pointers.
  answerFocus?: AnswerFocus[]
  input?: DraftInput
  check?: Check
  stage?: Stage
  issue?: string
  rejected?: {
    stage: Stage
    reason: string
    sources?: DraftSource[]
    input?: DraftInput
    check?: Check
    issues?: Counterexample[]
    disputes?: Counterexample[]
  }[]
}

export type AnswerFocus = { dimension: 'answer' | 'format'; basis: Citation; excerpt: Citation }
export interface GenerationProgress {
  answerFocus?: AnswerFocus[]
  requirements?: string[]
  reusableScoring?: ScoringPlan
  resumeInput?: DraftInput
  onInput?: (input: DraftInput) => void
  answerFeedback?: string
}
