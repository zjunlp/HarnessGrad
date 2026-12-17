import type { Answer } from '../contract.ts'

export type ProjectMessage = {
  id: string
  runId: string
  text: string
  createdAt: number
  state: 'received' | 'read' | 'applied' | 'answered'
  reply?: string
  checkCriteria?: boolean
  revision?: number
}
export type Conversation = {
  revision: number
  previousRunId?: string
  nextRunId?: string
  messages: ProjectMessage[]
}

export type Execution = {
  id: string
  side: 'original' | 'candidate'
  task: string
  version: string
  status: 'running' | 'completed' | 'failed' | 'interrupted' | 'reused'
  at: number
  endedAt?: number
  reason?: string
  scope: 'development' | 'validation' | 'regression' | 'ablation' | 'installation'
  revision: number
  input: string
  environment: string
  components: string
  grading?: string
  answerDigest?: string
  reusedFrom?: { runId: string; id: string }
  // Stored only on the service. An unconfirmed file is never a submitted answer.
  late?: Answer
  unconfirmed?: Pick<Answer, 'artifacts' | 'artifactEncodings' | 'extraArtifactCount'>
}
