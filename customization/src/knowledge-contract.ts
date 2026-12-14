// Local Console contract. Agent tools use a narrower projection without cross-project provenance.
export type KnowledgeKind = 'method' | 'experience'
export interface KnowledgeText {
  title: string
  body: string
  basis: string
  appliesTo?: 'rules' | 'general'
  script?: string
}
export type MethodResult = 'pass' | 'mismatch' | 'completed' | 'error'
export interface MethodObservation {
  result: MethodResult
  at: number
  runId: string
}
export interface KnowledgeItem extends KnowledgeText {
  id: string
  kind: KnowledgeKind
  projectId: string
  runId: string
  author: 'agent' | 'user'
  version: number
  shared: boolean
  createdAt: number
  updatedAt: number
  applications: number
  state: 'active' | 'review' | 'inactive'
  scopeRunId: string
  reviewedAt?: number
  authorized?: boolean
  lastTest?: MethodObservation
  lastUse?: MethodObservation
  publicResult?: { runId: string; total: number; original: number; candidate: number }
}
