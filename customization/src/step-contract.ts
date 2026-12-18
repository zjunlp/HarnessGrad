// Short, display-only projections. Tool responses and model conversations stay
// in the session. A linked item is a candidate, not evidence of adoption.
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
  reviewId?: number
  findingId?: string
  reused?: boolean
  // A background tool request can finish before its job. Use researchJobs
  // for job status and duration, including after a cancellation or restart.
  jobId?: string
  // Public trials are separate from background research jobs. Link to a
  // projected receipt rather than copying tool responses or diagnostic code.
  trialJobId?: string
  trialExecution?: string
  evidenceIds?: string[]
  sourceIds?: string[]
  query?: string
  total?: number
  items?: StepItem[]
  understanding?: string
  next?: string
}
