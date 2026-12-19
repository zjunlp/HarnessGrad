import type { ActivityTrace, Answer, ServiceEvidence, TaskComponentReport } from '../contract.ts'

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

export interface TrialFileEntry {
  path: string
  source: 'artifact' | 'repository'
  kind: 'file' | 'modify' | 'add' | 'delete'
  bytes?: number
  sha256?: string
  binary?: boolean
}

export interface TrialEvidence {
  context?: {
    task?: string
    inputs: string[]
    outputs: string[]
    components?: { id: string; type: string; tools?: string[]; instructions?: string; hints?: Record<string, string> }[]
    localResponses?: { method: string; path: string; status: number; body?: string; withheld?: boolean }[]
    scope: string
  }
  manifest: TrialFileEntry[]
  missing: string[]
  extraArtifactCount?: number
  service?: Pick<ServiceEvidence, 'calls' | 'state'> & {
    browser?: { actions: ({ action: 'observe' } | { action: 'click'; button: number; label: string; call: number })[] }
  }
  taskEnvironment?: {
    id: string
    components: (Pick<TaskComponentReport, 'id' | 'type' | 'status' | 'reason'> & {
      calls: Omit<TaskComponentReport['calls'][number], 'digest'>[]
      checks?: { total: number; executed: number; failed: number }
      measurements?: Record<string, number | string | boolean>
    })[]
  }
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
  // Console snapshot only, derived from the bound public submission.
  trialSubmission?: 'verified' | 'unverified' | 'not_submitted'
  trialEvidence?: TrialEvidence
  // Observations from an attempt without a final component report.
  trialOperations?: (NonNullable<ActivityTrace['operation']> & { tool: string })[]
  reusedFrom?: { runId: string; id: string }
  // Stored only on the service. An unconfirmed file is never a submitted answer.
  late?: Answer
  unconfirmed?: Pick<Answer, 'artifacts' | 'artifactEncodings' | 'extraArtifactCount'>
}
