import type { Comparison, FileTask, Harness, Run, Verdict } from '../contract.ts'
import type { ObservationCounts } from './decision-contract.ts'

type AnswerConfiguration = {
  model: string
  thinking?: Run['actorThinkingLevel']
  wire?: Run['actorWireApi']
  harness?: Harness
  harnessVersion?: string
}

export type DeploymentComparison = {
  tested: AnswerConfiguration
  current: AnswerConfiguration
  endpoint: 'same' | 'changed' | 'unknown'
  harness?: 'same' | 'changed' | 'unknown'
  wireUnavailable?: boolean
  environment?: 'same' | 'changed' | 'unknown'
  sameDeployment?: boolean
  status: 'same' | 'changed' | 'unknown'
}

export type ComponentFixture =
  | Pick<FileTask, 'inputs' | 'outputs' | 'evaluators' | 'encodings'>
  | { tool: string; arguments: Record<string, unknown>; expectedText?: string }

// Host-only. A synthetic fixture never becomes a user requirement, grading
// rule or independent acceptance sample. Keep it outside the archive.
export interface DeliveryProbeBinding {
  candidate: number
  example?: number
  fixture?: ComponentFixture
  component: string
  entry: string
  argv: string[]
  sha256: string
}

export type FieldVersionCounts = { first: ObservationCounts; repeats: ObservationCounts }

export interface DeliverySummary {
  conclusion: string
  limitations: string[]
  checked: number
  passed: number
}

export interface DeliveryAttempt {
  candidate?: number
  configuration?: string
  status?: 'running' | 'ready' | 'unverified' | 'failed' | 'interrupted'
  error?: string
  report?: DeliveryReport
  startedAt?: number
  endedAt?: number
  archiveSha256?: string
  environmentSha256?: string
  install?: Verdict['status']
  smoke?: Verdict['status']
  remove?: Verdict['status']
  // Keep the requested scope even if installation or dispatch is interrupted.
  business?: {
    requestedBy: 'user' | 'agent'
    cases: { caseId: string; samples: number; gap?: string }[]
  }
  trials?: Comparison[]
  // Execution receipts linking reinstall trials back to original development executions.
  trialLinks?: {
    sample: number
    caseId: string
    repetition: number
    originalExecutionId?: string
    reinstallExecutionId?: string
    reusedFromAttempt?: number
    origin?: 'fresh' | 'regraded' | 'reusedGrade' | 'unknown'
    status?: Verdict['status'] | 'observed' | 'missing'
  }[]
  // One-based public sample and the attempt that actually ran it.
  reused?: { sample: number; from: number }[]
}

export interface Delivery extends DeliveryAttempt {
  // Present when bundle passed internal verification but distribution/export is restricted by material policy.
  distributionRestricted?: {
    reason: string
  }
  trial?: Comparison
  history?: DeliveryAttempt[]
  // Preserve the original task result across installation-only retries.
  assessment?: DeliverySummary
  // One-based attempt and public sample. Never inferred from installation,
  // entry checks, a missing answer or an interrupted installation trial.
  counterevidence?: { attempt: number; sample: number; caseId?: string }[]
}

export type DeliveryFormat = 'lightweight' | 'environment' | 'standalone'
export type DeliveryCheck = { status: Verdict['status'] | 'not-applicable'; detail: string }
export type DeliveryEntry = {
  component: string
  kind: 'python' | 'node' | 'mcp'
  entry: string
  // A tool or MCP endpoint exported by the component.
  required?: boolean
  // An installed call or output check has been scheduled.
  registered?: true
  // Successful execution in the installed project, independent of permissions
  // and of whether an output comparator was requested or passed.
  invocation?: DeliveryCheck
  // Only attributed calls from the public reinstall trials, never the probe itself.
  replay?: { succeeded: number; failed: number; unknown: number; unrecovered?: number }
  probeSha256?: string
  source?: 'public' | 'agent' | 'operator'
  tool: DeliveryCheck
  permissions: DeliveryCheck
}
export interface DeliveryReport {
  format: DeliveryFormat
  archiveSha256?: string
  target: {
    harness: Harness
    version: string
    platform: string
    arch: string
    harnessSha256?: string
    nodeSha256?: string
    dependencySha256?: string
  }
  formats: { format: DeliveryFormat; available: boolean; reason: string }[]
  build: DeliveryCheck
  install: DeliveryCheck
  terminal: DeliveryCheck
  permissions: DeliveryCheck
  tools: DeliveryCheck
  task: DeliveryCheck
  remove: DeliveryCheck
  entries: DeliveryEntry[]
  attachments?: Pick<DeliveryEntry, 'component' | 'kind' | 'entry'>[]
  unresolvedBindings?: number
}
