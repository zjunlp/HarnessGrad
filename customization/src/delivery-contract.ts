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

// Host records for authorized diagnosis. They never belong to an exportable
// DeliveryReport or change the identity of the installed package.
export interface ProbeResult {
  component: string
  entry: string
  probeSha256?: string
  source?: DeliveryEntry['source']
  caseId?: string
  command?: string
  trace?: import('./diagnosis-contract.ts').ExecutionTrace
  artifacts?: Record<string, string>
  artifactEncodings?: Record<string, 'base64'>
  artifactOmissions?: import('../contract.ts').Answer['artifactOmissions']
  request?: string
  stdout?: string
  stderr?: string
  exitCode?: number | null
  signal?: string
  errorCode?: string
  unavailable?: string
}

export interface DeliveryDiagnostics {
  operations?: (import('./deploy-project.ts').ProjectOperation & { unavailable?: string })[]
  probes?: ProbeResult[]
}

export interface DeliveryAttempt {
  diagnostics?: DeliveryDiagnostics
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

// Archived attempts omit rows whose grades came from another attempt.
// The receipt and every reference keep the original one-based sample number.
export function recordedRows(entry: DeliveryAttempt, archived: boolean) {
  const omitted = new Set(archived ? entry.reused?.map(r => r.sample) : [])
  let sample = 0
  return (entry.trials ?? []).map(row => {
    sample++
    while (omitted.has(sample)) sample++
    return { sample, row }
  })
}

// A copied grade still belongs to its original attempt. If grading resumed on
// the same submission, cite the attempt that recorded the result.
export function installedSubmissions(delivery: Delivery) {
  const rows = new Map<string, {
    attempt: number; sample: number; candidate?: number; row: Comparison
    link?: NonNullable<Delivery['trialLinks']>[number]
  }>()
  const history = delivery.history ?? []
  for (const [i, entry] of [...history, delivery].entries()) {
    const links = new Map(entry.trialLinks?.map(link => [link.sample, link]))
    const reused = new Set(entry.reused?.map(item => item.sample))
    for (const { row, sample } of recordedRows(entry, i < history.length)) {
      const id = row.executionIds?.candidate
      if (!id || reused.has(sample)) continue
      rows.set(id, { attempt: i + 1, sample, candidate: entry.candidate, row, link: links.get(sample) })
    }
  }
  return rows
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

export function isFailedDelivery(run: Run) {
  return run.stage === 'failed' && run.phase === 'packaging' && run.delivery?.status === 'failed' &&
    !!run.skills?.length && !run.restoreContinuity?.archived && run.restoreContinuity?.mode !== 'snapshot'
}

export function deliveryAttempt(delivery: Delivery | undefined, attempt: number): DeliveryAttempt | undefined {
  return attempt === (delivery?.history?.length ?? 0) + 1 ? delivery : delivery?.history?.[attempt - 1]
}

export type DeliveryFormat = 'lightweight' | 'environment' | 'standalone'
export type DeliveryCheck = { status: Verdict['status'] | 'not-applicable'; detail: string }
// Per ordinary Skill. A missing key leaves usage unknown, an empty list declares no required scripts.
export type RequiredEntries = Record<string, string[]>
export type DeliveryEntry = {
  component: string
  kind: 'python' | 'node' | 'mcp'
  entry: string
  // A component export or an entry required for this candidate's intended usage.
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
  usageUnknown?: string[]
  attachments?: Pick<DeliveryEntry, 'component' | 'kind' | 'entry'>[]
  unresolvedBindings?: number
}
