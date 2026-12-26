import type { FieldAction, FieldChoices } from './choice-contract.ts'
import type { Selection } from '../decision-contract.ts'

export type FileReuse = 'development' | 'review' | 'reserved'
export type FieldArea = 'batch' | 'reuse' | 'replacement' | 'permission'
export type OpinionAuthor = 'planner' | 'reviewer' | 'user' | 'service'
export type OpinionPurpose = FieldArea | 'selection' | 'note'
export type OpinionValidity = 'valid' | 'superseded' | 'invalidated' | 'pending_review' | 'withheld_access'

export type OpinionTarget =
  | { kind: 'candidate'; candidate?: number; side: 'candidate' }
  | { kind: 'baseline'; side: 'original' }
  | { kind: 'comparison'; candidate?: number; sides: ('candidate' | 'original')[] }
  | { kind: 'run' }

export type OriginalRef = {
  kind: 'case' | 'plan' | 'material' | 'component' | 'source' | 'delivery' | 'recomputation'
  id: string
  sourceRunId?: string
  label?: string
}

export type FieldLink = {
  comparison: number
  caseId?: string
  side: 'original' | 'candidate'
  repeat?: number
  executionId?: string
  sourceRunId?: string
  criteriaVersion?: string
  evaluationVersion?: string
  observation: string
}

export type FieldDispute = {
  cite: string
  execution: string
  link: FieldLink
  criterion: string
  reason: string
  recordOnly: boolean
  // Private binding for an authorized program review interrupted before a ruling.
  program?: string
  receipt?: string
}

// Private reviewer testimony. Only the derived coverage is projected.
export type RequirementEvidence = {
  cite: string
  observation: string
  requirement: string
  source: 'prompt' | 'attachment' | 'service' | 'binary'
  calculation?: number
  attachment?: string
  fact: string
  basis: string
  independent: boolean
  provenance?: string
  whitespaceRequirement?: string
  criterion?: string
}

export type FieldReport = {
  version: 2
  // Binds the opinion, never a replacement for the user's original requirement.
  interpretation?: string
  recheckBindings?: Record<string, string>
  requirementEvidence?: RequirementEvidence[]
  includesToolEvents?: true
  includesRepositoryChanges?: true
  includesEnvironmentTools?: true
  revision: string
  // Selection summarizes current replacement advice. Multiple scoped opinions can coexist.
  choices?: FieldChoices
  selection: Selection
  // A bounded recommendation is separate from automatic selection or authorization.
  recommendation: string
  // Open-ended natural-language analysis, hypotheses, counterexamples, caveats,
  // and actionable advice directed to the main agent (without leaking raw unpromoted holdouts).
  authorSummary?: string
  findings: {
    id?: string
    at?: number
    author?: OpinionAuthor
    area: FieldArea
    target?: OpinionTarget
    condition?: string
    text: string
    authorNote?: string
    links: FieldLink[]
    originalRefs?: OriginalRef[]
    action?: FieldAction
    // This concerns the cited deliverables as a whole. It never changes a grade.
    assessment?: 'meets' | 'violates' | 'undetermined'
    supersedes?: string
    rebuts?: string
    // Projected read-time status derived from current facts; never overwrites stored text.
    validity?: OpinionValidity
    validityReason?: string
    supersededBy?: string
    invalidatedFacts?: string[]
  }[]
  // Only public coordinates and typed facts. The inputs, code and results stay private.
  observations?: (Omit<FieldLink, 'observation'> & {
    recorded: 'pass' | 'fail' | 'unknown' | 'conflict'
    delivered: ('input' | 'answer' | 'actions' | 'check' | 'reference')[]
    calculationIds: number[]
    files?: {
      declared: number; withCriteria: number; inventory: 'pass' | 'fail' | 'uncertain' | 'absent'; missingCriteria?: true
      binary?: {
        inputs: number; artifacts: number; ungradedArtifacts: number
        // Unique paths observed across complete current calculations. Missing means unknown.
        fetched?: { inputs: number; artifacts: number; ungradedArtifacts: number; allFiles: number }
      }
    }
  })[]
  limitations: string[]
  disputes?: (Pick<FieldDispute, 'link' | 'receipt'> & Partial<Pick<FieldDispute, 'cite' | 'criterion' | 'reason'>> & { ungraded?: true })[]
  // Only initial outcomes are public. The supporting notes remain in the review space.
  initialChecks?: (Omit<FieldLink, 'observation'> & {
    initial: 'pass' | 'fail' | 'uncertain'
    recorded: 'pass' | 'fail' | 'unknown' | 'conflict'
  })[]
  recordedTools?: {
    requestedAnswers: number
    computations: number
    currentResults: number
    includedAnswers: number
  }
  // Measured against the original population. A successful repeat does not add a new example.
  coverage: {
    cases: number
    inputs: number
    reserved: number
    reservedTotal: number
    // File/input screening only. Neither necessary nor sufficient for independent evidence.
    unseen: number
    independent?: { candidate: number[]; original: number[]; paired: number[]; gains: number[] }
    // Independent, comparable pairs settled by a content review, never an automatic gain.
    reviewedIndependentPairs?: number[]
    // Successful, independently checked first answers on the exact daily wording.
    daily?: { candidate: number[]; original: number[] }
    reusedFiles?: { comparison: number; from: FileReuse }[]
    repeats: number
    pairs: number
    pairedCases?: number[]
    // Comparable receipts whose missing file checks require a reviewer.
    reviewablePairs?: number[]
    bothVersions?: number
    referenceReviews?: {
      comparison: number; side: FieldLink['side']; repeat?: number; receipt: string
      outcome: 'confirmed' | 'corrected' | 'unresolved'
      method?: 'predicate' | 'underdetermined' | 'possibilities'
      before: 'pass' | 'fail' | 'uncertain'; after: 'pass' | 'fail' | 'uncertain'
    }[]
    missing: number[]
    exceptions: { comparison: number; side: FieldLink['side']; repeat?: number; state: 'fail' | 'unknown' | 'conflict' }[]
  }
  // Consent never follows from eligibility. A withdrawal preserves the original recommendation.
  withdrawn?: string
}

// Private receipt for an optional investigation. It is never a failing
// criterion, a repair, a new trial, or a replacement for a recorded grade.
export type FieldInvestigation = {
  cite: string
  requirement: string
  scope: string
  calculation: number
  readId: string
  controlResult: string
  receipt: string
}

// A generated witness is private. Its files are evaluated together on one
// submission with the existing file comparators, never pooled across attempts.
export type WitnessResults = Record<string, { target?: Record<string, string> }>

export type PossibilitySet = {
  code: string; reason: string; ruleLines: number[]
  branches: Record<string, string>[][]
}

export type IndependentTargets = {
  code: string; ruleLines: number[]; targets: Record<string, string>
}

export type ReferenceDecision = {
  // An empty pair also records that this ruling used the conservative
  // scope. Older, completed reports retain their original projection.
  independent?: [] | [IndependentTargets, IndependentTargets]
  possibilities?: { first?: PossibilitySet; second?: PossibilitySet }
  outcome: 'confirmed' | 'corrected' | 'unresolved'
  reason: string
  ruleLines?: number[]
  derivation?: { code: string; ruleLines: number[]; output: string }
  // Private decisions on a generated reference. Predicates are evaluated
  // against isolated files only after a second session supplies controls.
  underdetermined?: { reason: string; ruleLines: number[] }
  predicate?: {
    code: string; reason: string; ruleLines: number[]
    controls: { content: string; expected: 'pass' | 'fail' }[]
    results: WitnessResults
  }
}
export type ReferenceReview = ReferenceDecision & {
  at: number; proofId: string; criterion: string; issue: string
  evidenceIds: string[]; observations: string[]
  scope: string; attempts: string[]; receipt: string
}

type ProbePrediction = 'pass' | 'fail'
type ProbeOutcome = import('../evaluation/types.ts').Outcome | 'error'

export type CriterionProbe = {
  at: number; cite: string; criterion: string; execution: string; version: string; readId: string
  code: string
  variants: {
    name: string; reason: string
    artifacts: Record<string, string>
    // Primary result retained for earlier records and single-item clients.
    expected?: ProbePrediction; actual: ProbeOutcome
    results?: { id: string; expected?: ProbePrediction; actual: ProbeOutcome }[]
  }[]
  receipt: string
}

// Only the reviewer sees individual paths. Absence means unknown.
export type FileReads = { cite: string; inputs: string[]; artifacts: string[] }[]

export type FieldState = {
  investigation?: FieldInvestigation
  // Private throughout review, including declarations awaiting a ruling.
  disputes?: FieldDispute[]
  disputeHistory?: {
    at: number; dispute: FieldDispute
    action: 'amended' | 'reviewed' | 'closed'; reason?: string; receipt?: string
  }[]
  // Console projection only. Never store hidden fragments or filter matches here.
  withheld?: true
  // Reference IDs are scoped to a specific review. Never project the raw material to the author.
  access?: { at: number; revision: string; links: FieldLink[]; sections: string[]; delivered?: string[] }[]
  // A Python result is an observation, not a grading oracle. Preserve its
  // inputs for a subsequent independent session, never export its contents.
  deliveredCalculations?: number[]
  calculations?: {
    at: number; revision: string; entries: { cite: string; link: FieldLink }[]
    code: string; ok: boolean; stdout?: string; stderr?: string; error?: string; truncated?: boolean
    fileReads?: FileReads
  }[]
  // Private simulations against one frozen script. No answers, proofs or disputes are issued.
  sensitivity?: CriterionProbe[]
  // Isolated synthetic runs, never proofs, scores, or author feedback.
  scriptProbes?: import('../script-probe-contract.ts').ScriptBatch[]
  // Fixed failure codes for this private review. No arguments, messages, or evidence references.
  toolDiagnostics?: import('./diagnostics.ts').ToolDiagnostic[]
  references?: ReferenceReview[]
  // Further executions of an approved program do not issue new rulings.
  predicateChecks?: {
    at: number; ruling: string; receipt: string
    results: WitnessResults
  }[]
  // Private, pre-disclosure observations. Neither proof of an error nor authorization to change a grade.
  judgments?: {
    at: number; revision: string; cite: string; link: FieldLink; execution: string; reviewTarget?: string
    outcome: 'pass' | 'fail' | 'uncertain'; reason: string
    status: 'pass' | 'fail' | 'unknown' | 'conflict'; disagreement: boolean
  }[]
  // Permissions required to use this report, including any prior opinion it confirms.
  reportGrants?: string[]
  report?: FieldReport
}
