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
export type MethodFailure = 'timeout' | 'sandbox' | 'output_limit' | 'encoding' | 'execution' | 'withheld'
export interface MethodReceipt {
  observationId: string
  failure?: MethodFailure
  truncated?: true
  warning?: true
}
export interface MethodObservation {
  result: MethodResult
  at: number
  runId: string
  receipt?: MethodReceipt
}
export type KnowledgeFeedback = 'effective' | 'not_applicable'
export interface RetiredKnowledge {
  id: string
  version: number
  applications: number
  observations: number
  feedback: { effective: number; notApplicable: number; current?: KnowledgeFeedback }
}
export const knowledgeFindings = [
  'duplicate',
  'conflict',
  'context_changed',
  'inactive',
  'failure',
  'mixed',
  'not_applicable',
] as const
export type KnowledgeFinding = (typeof knowledgeFindings)[number]

// Public pairs describe the complete task. They are never method ratings.
export type PublicRepeats = Partial<Record<'original' | 'candidate', Record<'pass' | 'fail' | 'uncertain', number>>>
export interface PublicPairs {
  total: number
  original: number
  candidate: number
  improved: number
  regressed: number
  repeats?: PublicRepeats
}

export interface KnowledgeEffectiveness {
  reasons: string[]
  findings: KnowledgeFinding[]
  tests: { pass: number; mismatch: number; error: number }
  uses: { referenced: number; completed: number; error: number }
  references: string[]
  observations: (MethodObservation & { operation: 'test' | 'apply' })[]
  feedbackHistory: { runId: string; at: number; result: KnowledgeFeedback | 'clear'; reason?: string }[]
  feedback: { effective: number; notApplicable: number; current?: KnowledgeFeedback }
  related: { id: string; version: number; title: string; relation: 'duplicate' | 'conflict' }[]
}
export interface KnowledgeItem extends KnowledgeText {
  id: string
  kind: KnowledgeKind
  projectId: string
  runId: string
  author: 'agent' | 'user'
  version: number
  shared: boolean
  sharedWith?: string[]
  agentCanDelete?: boolean
  outboundRestricted?: boolean
  trialOnly?: boolean
  createdAt: number
  updatedAt: number
  applications: number
  state: 'active' | 'inactive'
  contextChanged?: boolean
  disabledByOwner?: boolean
  scopeRunId: string
  reviewedAt?: number
  authorized?: boolean
  lastTest?: MethodObservation
  lastUse?: MethodObservation
  effectiveness?: KnowledgeEffectiveness
}
