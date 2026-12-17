import type { ResearchCache, ResearchEvidence, ResearchFinding, ResearchJob, Source } from '../contract.ts'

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
}

export interface EvaluationFile {
  id: string
  name: string
  content: string
  encoding?: 'base64'
  evidenceId?: string
}

export interface AcceptanceResourcesState {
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
  applications: {
    id: string
    version: number
    at: number
    result: 'referenced' | 'completed' | 'error'
    evidenceId?: string
  }[]
}
