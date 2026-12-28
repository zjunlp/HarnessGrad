import type { FieldAction } from './choice-contract.ts'

// 'reserved' records reuse across trials within the current review.
export type FileReuse = 'development' | 'review' | 'reserved'
export type FieldArea = 'batch' | 'reuse' | 'replacement' | 'permission'
export type OpinionAuthor = 'planner' | 'reviewer' | 'user' | 'service'
export type OpinionPurpose = FieldArea | 'selection' | 'note'
// Read-time access, authorship relations and factual context. Never a grade of an opinion.
export type OpinionContext = {
  withheld?: string
  notices?: string[]
  supersededBy?: string
  rebuttedBy?: string[]
}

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
  // Omitted for a whole-answer citation. A criterion ID is never a scope marker.
  criterion?: string
  observation: string
}

export type FieldDispute = {
  cite: string
  execution: string
  link: FieldLink
  criterion?: string
  ungraded?: true
  reason: string
}

export type FieldReport = {
  version: 2
  revision: string
  findings: (OpinionContext & {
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
  })[]
  // Only public coordinates and typed facts. The inputs, code and results stay private.
  observations?: (Omit<FieldLink, 'observation'> & {
    recorded: 'pass' | 'fail' | 'unknown' | 'conflict'
    calculationIds: number[]
    files?: {
      declared: number; withCriteria: number; presenceOnly?: number
      inventory: 'pass' | 'fail' | 'uncertain' | 'absent'; missingCriteria?: true
      binary?: {
        inputs: number; artifacts: number; ungradedArtifacts: number
        // Unique paths observed across complete current calculations. Missing means unknown.
        fetched?: { inputs: number; artifacts: number; ungradedArtifacts: number; allFiles: number }
      }
    }
  })[]
  limitations: string[]
  disputes?: (Pick<FieldDispute, 'link' | 'ungraded'> & Partial<Pick<FieldDispute, 'cite' | 'criterion' | 'reason'>> & {
    scope?: 'answer' | 'criterion'
    state?: 'current' | 'historical' | 'pending_review'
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
    measured?: { candidate: number[]; original: number[] }
    // Successful first answers on the exact daily wording.
    daily?: { candidate: number[]; original: number[] }
    reusedFiles?: { comparison: number; from: FileReuse }[]
    repeats: number
    pairs: number
    pairedCases?: number[]
    bothVersions?: number
    exceptions: { comparison: number; side: FieldLink['side']; repeat?: number; state: 'fail' | 'unknown' | 'conflict' }[]
  }
}

// Only the reviewer sees individual paths. Absence means unknown.
export type FileReads = { cite: string; inputs: string[]; artifacts: string[] }[]

export type FieldState = {
  // Keep reviewer judgments private and separate from the original measurements.
  publicAssessments?: import('../../contract.ts').Run['observationAssessments']
  disputes?: FieldDispute[]
  // Console projection only. Never store hidden fragments or filter matches here.
  withheld?: true
  // Reference IDs are scoped to a specific review. Never project the raw material to the author.
  access?: { at: number; revision: string; links: FieldLink[]; sections: string[] }[]
  // A Python result is an observation, not a grading oracle. Preserve its
  // inputs for a subsequent independent session, never export its contents.
  calculations?: {
    at: number; revision: string; entries: { cite: string; link: FieldLink }[]
    code: string; ok: boolean; stdout?: string; stderr?: string; error?: string; truncated?: boolean
    fileReads?: FileReads
  }[]
  // Isolated synthetic runs, never proofs, scores, or author feedback.
  scriptProbes?: import('../script-probe-contract.ts').ScriptBatch[]
  // Fixed failure codes for this private review. No arguments, messages, or evidence references.
  toolDiagnostics?: import('./diagnostics.ts').ToolDiagnostic[]
  // Permissions required to use this report, including any prior opinion it confirms.
  reportGrants?: string[]
  report?: FieldReport
}
