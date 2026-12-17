import type { Check, FileTask } from '../contract.ts'
import type { ScoringPlan } from './evaluation/types.ts'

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

// Never pass this object to a model. Only the input is needed to resume
// derivation. A complete draft still needs a fresh, independent review.
export interface IndependentDraft {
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
