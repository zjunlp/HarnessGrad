import type { ControlScratch } from './evaluation/control-contract.ts'
import type { DevelopmentFileSource, ResearchCache, ResearchEvidence, ResearchFinding, ResearchJob, Source } from '../contract.ts'
import type { Control, GradingRecord } from './evaluation/types.ts'
import type { FileChange } from './acceptance-contract.ts'

// Host-generated identifiers only. One private directory is shared by all
// revisions within this acceptance workspace, including after restore.
export function acceptanceSourceDirectory(runId: string, spaceId: string) {
  return 'acceptance-' + runId + '-' + spaceId
}

export interface EvaluationMethod {
  id: string
  version: number
  at: number
  title: string
  body: string
  basis: string
  script?: string
  // Omitted on ordinary analysis plugins, including historical versions.
  kind?: 'grader' | 'reference'
  tests?: EvaluationTest[]
  seal?: string
}

export type EvaluationTest = {
  prompt: string
  inputs: Record<string, string>
} & (Control | { expected: Record<string, string> })

export interface EvaluationDiagnostic {
  comparison: number
  version: string
  at: number
  criterion?: string
  positive?: number
  negative?: number
  derivation?: string
  changes?: FileChange[]
  targets?: string[]
  checks: GradingRecord['checks']
  tests: Control[]
  status: GradingRecord['status']
}

export interface EvaluationFile {
  developmentFiles?: DevelopmentFileSource[]
  sha256?: string
  id: string
  name: string
  content: string
  encoding?: 'base64'
  evidenceId?: string
  referenceId?: string
}

export interface AcceptanceResourcesState extends ControlScratch {
  projectId: string
  runId: string
  spaceId: string
  sources: Source[]
  evidence: (ResearchEvidence & { fileIds?: string[] })[]
  findings: ResearchFinding[]
  jobs: ResearchJob[]
  researchCache?: ResearchCache
  files: EvaluationFile[]
  methods: EvaluationMethod[]
  diagnostics?: EvaluationDiagnostic[]
  applications: {
    id: string
    version: number
    at: number
    result: 'referenced' | 'completed' | 'error'
    evidenceId?: string
    preflight?: { index: number; snapshot: string; outcome: 'pass' | 'fail' | 'uncertain' }
    reference?: {
      receipt: string
      inputDigest: string
      fileIds: string[]
      outputFiles: string[]
      outputDigest: string
    }
    replay?: {
      comparison: number
      repeat?: number
      version: string
      executionId: string
      answerDigest: string
      outcomes: { id: string; outcome: string }[]
    }
  }[]
}
