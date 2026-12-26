import type { ActivityTrace, Answer, ServiceEvidence, TaskComponentReport } from '../contract.ts'

export type ProjectMessage = {
  id: string
  runId: string
  text: string
  createdAt: number
  // Strictly monotonic order per run for admission and closing cutoff.
  sequence?: number
  // Explicit user selection permitting this message as an outbound research clue (Plan §4.1).
  allowOutboundSearch?: boolean
  // Whether this message answers a pending clarification question when stage === 'waiting' (Plan §6.1).
  resolvesClarification?: boolean
  inReplyTo?: string
  // Arrived after closing cutoff was frozen; preserved as follow-up without altering this version.
  afterClosingCutoff?: boolean
  state: 'received' | 'read' | 'applied' | 'answered'
  deliveredAt?: number
  repliedAt?: number
  influencedDecision?: string
  reply?: string
  checkCriteria?: boolean
  revision?: number
  // Direct delivery tracking to the active Pi session.
  delivery?: 'delivered'
}
export type Conversation = {
  revision: number
  previousRunId?: string
  nextRunId?: string
  // Last ordinary message sequence admitted before closing; retries/recovery never move it.
  closingCutoffSequence?: number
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
  scope: 'development' | 'validation' | 'regression' | 'ablation' | 'installation' | 'user_verification'
  // Provenance for new public cases. Kept separate from the actor input
  // and the execution cache key, which may be shared across trials.
  publicTrial?: { candidate: number; binding: string }
  revision: number
  input: string
  environment: string
  taskEnvironment?: string
  // Bind a sealed reinstallation to its package and slot independently of
  // the report row. Scheduler time is outside the workspace seal.
  installation?: { binding: string; durationMs?: number }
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
