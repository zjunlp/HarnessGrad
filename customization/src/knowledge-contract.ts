// Local Console contract. Agent tools use a narrower projection without cross-project provenance.
export type KnowledgeKind = 'method' | 'experience'
export interface KnowledgeText {
  title: string
  body: string
  basis: string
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
}
