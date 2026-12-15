import type { Check, FileTask } from '../contract.ts'

type DraftInput = { prompt: string; inputs?: FileTask['inputs'] }
type Stage = 'input' | 'answer' | 'review'

// Never pass this object to a model. Only the input is needed to resume
// derivation. A complete draft still needs a fresh, independent review.
export interface IndependentDraft {
  contextDigest?: string
  input?: DraftInput
  check?: Check
  stage?: Stage
  issue?: string
  rejected?: { stage: Stage; reason: string; input?: DraftInput; check?: Check }[]
}

export interface GenerationProgress {
  resumeInput?: DraftInput
  onInput?: (input: DraftInput) => void
  answerFeedback?: string
}
