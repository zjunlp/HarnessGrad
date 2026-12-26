import type { Comparison, FileTask, Harness, Run, Verdict } from '../contract.ts'
import type { ObservationCounts, Selection } from './decision-contract.ts'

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
  environment?: 'same' | 'changed' | 'unknown'
  sameDeployment?: boolean
  status: 'same' | 'changed' | 'unknown'
}

export type ComponentFixture =
  | Pick<FileTask, 'inputs' | 'outputs' | 'evaluators' | 'encodings'>
  | { tool: string; arguments: Record<string, unknown>; expectedText: string }

// Host-only. A synthetic fixture never becomes a user requirement, grading
// rule or independent acceptance sample. Keep it outside the archive.
export interface DeliveryProbeBinding {
  candidate: number
  example?: number
  getFiles?: Record<string, string>
  executionId?: string
  fixture?: ComponentFixture
  component: string
  entry: string
  argv: string[]
  sha256: string
}

export type FieldVersionCounts = { first: ObservationCounts; repeats: ObservationCounts }

// Aggregate facts for a field evaluation of a candidate. Keep the recommendation
// separate: a later delivery check can withdraw it without changing these counts.
export interface FieldDeliveryResults {
  choices?: import('./field/choice-contract.ts').FieldChoices
  candidate: FieldVersionCounts & { number: number }
  original: FieldVersionCounts
  candidateOnly: number
  unrecordedReserved: number
}

export interface DeliverySummary {
  fieldResults?: FieldDeliveryResults
  decision: Selection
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
  packageSha256?: string
  environmentSha256?: string
  install?: Verdict['status']
  smoke?: Verdict['status']
  remove?: Verdict['status']
  // Recorded at the start of this install attempt. An absent count is unknown.
  eligibleTrials?: number
  trials?: Comparison[]
  // Execution receipts linking reinstall trials back to original development executions.
  trialLinks?: { sample: number; caseId?: string; originalExecutionId?: string; reinstallExecutionId?: string; reusedFromAttempt?: number }[]
  // One-based public sample and the attempt that actually ran it.
  reused?: { sample: number; from: number }[]
}

export interface DeliverySupplement {
  archiveSha256: string
  at: number
  status: Verdict['status']
  report: DeliveryReport
}

export interface Delivery extends DeliveryAttempt {
  // Projected by the API, stored separately from the original delivery.
  supplements?: DeliverySupplement[]
  // Active availability/recommendation restriction triggered by a trusted post-delivery supplement.
  supplementRestriction?: {
    at: number
    archiveSha256: string
    failedEntries: string[]
    reason: string
  }
  // Present when bundle passed internal verification but distribution/export is restricted by material policy.
  distributionRestricted?: {
    reason: string
  }
  trial?: Comparison
  history?: DeliveryAttempt[]
  // Preserve the original task result across installation-only retries.
  assessment?: DeliverySummary | { decision: 'recommend' | 'review'; conclusion: string }
  // One-based attempt and public sample. Never inferred from installation,
  // entry checks, a missing answer or an interrupted regrade.
  counterevidence?: { attempt: number; sample: number; caseId?: string }[]
}

export type DeliveryFormat = 'lightweight' | 'environment' | 'standalone'
export type DeliveryCheck = { status: Verdict['status'] | 'not-applicable'; detail: string }
export type DeliveryEntry = {
  component: string
  kind: 'python' | 'node' | 'mcp'
  entry: string
  // An exported tool/MCP endpoint or an explicitly scheduled output check.
  required?: boolean
  // Only attributed calls from the public reinstall trials, never the probe itself.
  replay?: { succeeded: number; failed: number; unknown: number }
  probeSha256?: string
  source?: 'public' | 'agent' | 'operator'
  executionId?: string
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
