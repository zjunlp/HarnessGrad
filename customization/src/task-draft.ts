import type { Check, FileTask, TaskReview } from '../contract.ts'
import type { GradingRecord, ScoringPlan } from './evaluation/types.ts'

// Private evidence held between an independent computation and its review.
export type Verification = {
  derivation?: { lines: number[]; basis: string; result: string; code?: string }
  referenceOutput?: string | null
  failedCalculation?: { code: string; error: string }
}

type DraftInput = { prompt: string } & Partial<Pick<FileTask, 'inputs' | 'deliverables' | 'reply'>>
type Stage = 'input' | 'answer' | 'review'
export interface Counterexample {
  dimension: string
  basis: string
  excerpt: string
  conflict: string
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
  // A retry can leave the proposed fields unchanged while the reviewer or
  // a calibration check produces a different outcome. Keep both observations.
  earlierFailures?: { issue: NonNullable<CaseRevision['issue']>; grading?: GradingRecord }[]
  // Private preflight observation only. Never count it as a measurement.
  missingIndependentFor?: string[]
  failedGrading?: GradingRecord
  issue?: { path: string; error: string; actualType?: string; allowed?: string[]; reads?: string[] }
}

// Never pass this object to a model. Only the input is needed to resume
// derivation. A complete draft still needs a fresh, independent review.
export interface IndependentDraft {
  revisions?: CaseRevision[]
  requests?: { id: string; digest: string; revision: number; result?: Record<string, unknown> }[]
  // Reuse a semantic decision only for the exact material its reviewer saw.
  reviewed?: { digest: string; review: TaskReview & Pick<Check, 'scoring'>; grading?: GradingRecord }
  scoringFailure?: { reason: string; grading?: GradingRecord }
  evidenceIds?: string[]
  review?: { focus: ReviewFocus; verification: Verification }
  contextDigest?: string
  input?: DraftInput
  check?: Check
  stage?: Stage
  issue?: string
  rejected?: {
    stage: Stage
    reason: string
    input?: DraftInput
    check?: Check
    counterexample?: Counterexample
  }[]
}

export interface GenerationProgress {
  requirements?: string[]
  reusableScoring?: ScoringPlan
  resumeInput?: DraftInput
  onInput?: (input: DraftInput) => void
  answerFeedback?: string
}
