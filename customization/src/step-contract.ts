import type { ScriptTiming } from './script-probe-contract.ts'

// Public measurements only. Matching inputs do not identify the entry or
// the dependency lock.
export interface ProbeMeasurement {
  revision: number
  round: number
  candidate: number
  probeRef: string
  componentSha256: string
  component: string
  path: string
  dependencySha256: string
  inputDigest: string
  timing: ScriptTiming
  ok: boolean
  truncated: boolean
  exitCode?: number | null
  outputFiles: number
  origin: string
  example?: number
}

// Brief display labels. A link records a candidate without implying adoption.
// Authorized callers look up the underlying evidence separately.
export interface StepItem {
  title: string
  id?: string
  url?: string
  summary?: string
  version?: string
  provider?: string
}

export interface StepDetails {
  id?: string
  // 0 identifies the baseline. Case numbers refer to public examples only.
  candidate?: number
  control?: number
  caseNo?: number
  reviewId?: number | string
  findingId?: string
  reused?: boolean
  // A background tool request can finish before its job. Use researchJobs
  // for job status and duration, including after a cancellation or restart.
  jobId?: string
  // Public trials are separate from background research jobs. Link to a
  // projected receipt rather than copying tool responses or diagnostic code.
  trialJobId?: string
  trialExecution?: string
  scriptProbe?: ProbeMeasurement
  evidenceIds?: string[]
  sourceIds?: string[]
  query?: string
  total?: number
  items?: StepItem[]
  understanding?: string
  next?: string
}
