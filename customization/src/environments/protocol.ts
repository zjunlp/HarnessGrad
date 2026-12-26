// Only plain data crosses the provider boundary. Neither an engine, an
// authorization token nor an evaluator is part of the actor's input.
export interface Manifest {
  id: string
  version: string
  capabilities: readonly string[]
  evidence: {
    source: string
    fields: readonly string[]
    granularity: string
    coverage: string
  }
  termination: string
  recovery?: 'collect' | 'resume'
}

export interface InstanceRequest {
  attemptId: string
  version: string
  manifest: Manifest
  initial: unknown
  // Candidate-specific inputs bind retries without constraining a paired initial state.
  executionIdentity?: unknown
  externalCleanup?: boolean
}

export interface SessionRef {
  operationId: string
  attemptId: string
  sessionId: string
  version: string
  requestDigest: string
}

export interface LeaseRef {
  generation: number
  expiresAt?: number
  token: string
}

export type StopReason = 'completed' | 'cancelled' | 'budget' | 'failed' | 'environment'
export type Phase = 'reserved' | 'active' | 'issued' | 'sealed' | 'collected' | 'closed'
export interface OperationStatus extends Omit<SessionRef, 'sessionId'> {
  phase: Phase
  sessionId?: string
  generation: number
  initialDigest: string
  seal?: SealReceipt
  reason?: StopReason
  cleanupPending: boolean
  // Count the receipt once, independently of repeated collect and close.
  collections: number
}

export interface EnvironmentEvent {
  seq: number
  id: string
  data: unknown
}

export interface SealReceipt extends SessionRef {
  evidenceDigest: string
  complete: boolean
}

export interface WorkspaceReceipt extends SealReceipt {
  cleanupPending: boolean
}

export interface EvidenceManifest<T = unknown> extends SessionRef {
  schema: 'environment-evidence-v1'
  projectDigest: string
  manifest: Manifest
  initialDigest: string
  sealedAt: number
  reason: StopReason
  complete: boolean
  coverage: { from: number; through: number; gaps: number[]; unresolved: string[] }
  usage?: Record<string, number>
  events: EnvironmentEvent[]
  result: T
}

export class EnvironmentPending extends Error {
  constructor(message = '环境操作仍待核实，已阻止自动重发。') {
    super(message)
    this.name = 'EnvironmentPending'
  }
}

export class EnvironmentStopped extends Error {
  constructor() {
    super('任务环境已中止，无法将此次执行作为完成的答卷。')
    this.name = 'EnvironmentStopped'
  }
}

export class EnvironmentIntegrityError extends Error {
  constructor() {
    super('任务环境证据缺失、损坏或与本次操作不匹配。')
    this.name = 'EnvironmentIntegrityError'
  }
}
