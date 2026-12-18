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
  // An advisory belongs to its original run. A worker enqueue is not a receipt.
  delivery?: 'pending' | 'delivered' | 'superseded'
}
export type Conversation = {
  revision: number
  previousRunId?: string
  nextRunId?: string
  messages: ProjectMessage[]
}

export interface EnvironmentReceipt {
  operationId: string
  attemptId: string
  sessionId: string
  version: string
  requestDigest: string
  evidenceDigest: string
  complete: boolean
  cleanupPending: boolean
}

export interface DependencyLock {
  format: number
  python: { entry: string; version: string; sha256: string }
  components: {
    name: string
    entries: string[]
    packages: { name: string; version: string; sha256: string }[]
  }[]
  sha256: string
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
  taskEnvironment?: string
  components: string
  grading?: string
  answerDigest?: string
  receipt?: EnvironmentReceipt
  dependencies?: DependencyLock
  retryOf?: string
  failureOrigin?: 'candidate' | 'platform' | 'unknown' | 'cancelled'
  operationId?: string
  trace?: import('./diagnosis-contract.ts').ExecutionTrace
  reusedFrom?: { runId: string; id: string }
  // Stored only on the service. An unconfirmed file is never a submitted answer.
  late?: Answer
  unconfirmed?: Pick<Answer, 'artifacts' | 'artifactEncodings' | 'extraArtifactCount'>
}
