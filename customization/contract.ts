import type { ComponentFields } from './src/component-contract.ts'

// Data crossing the service/Console boundary. Secrets and local installation paths stay on the host.
export type Stage =
  | 'queued'
  | 'pausing'
  | 'paused'
  | 'planning'
  | 'baseline'
  | 'designing'
  | 'comparing'
  | 'improving'
  | 'validating'
  | 'packaging'
  | 'ready'
  | 'unchanged'
  | 'waiting'
  | 'failed'
  | 'cancelled'
export type Harness = 'codex' | 'pi'
export interface FileTask {
  inputs: Record<string, string>
  outputs: Record<string, string>
}
export interface ResearchEvidence {
  id: string
  kind: 'abstract' | 'document' | 'passage' | 'analysis'
  title: string
  excerpt: string
  sourceId?: string
  url?: string
  offset?: number
  length?: number
  sha256?: string
  sourceIds?: string[]
  code?: string
  at: number
}
export interface ResearchJob {
  id: string
  tool: string
  status: 'running' | 'done' | 'error' | 'cancelled'
  startedAt: number
  endedAt?: number
}
export interface Source {
  sha256?: string
  textSha256?: string
  passages?: { offset: number; length: number; excerpt: string }[]
  accessedAt?: number
  title: string
  url: string
  excerpt: string
  id?: string
  filename?: string
  mediaType?: string
  bytes?: number
}
export interface Status {
  harnesses: { id: Harness; versions: string[] }[]
  mode: 'live' | 'offline'
  planner: string
  actor: string
  catalog?: CatalogEntry[]
  available: boolean
  problem?: string
  example: { goal: string; trial: string }
}
export interface Activity {
  at: number
  role: 'service' | 'planner' | 'original' | 'candidate' | 'reviewer'
  text: string
}
export interface Origin {
  upstreamId?: string
  id: string
  version: string
  author?: string
  license?: string
  source?: string
}
export interface CatalogEntry extends Origin {
  componentSha256?: string
  component?: ComponentFields
  name: string
  description: string
  tags?: string[]
}
export interface Skill extends ComponentFields {
  name: string
  markdown: string
  summary: string
  files?: Record<string, string>
  origin?: Origin
}
export interface Answer {
  extraArtifactCount?: number
  artifacts?: Record<string, string>
  output: string
  skillRead: boolean | null
  durationMs: number
  skillReads?: string[]
  commands?: { command: string; exitCode: number | null }[]
}
export interface Check {
  fileTask?: FileTask
  label: string
  prompt: string
  expected: string
  match: 'exact' | 'rubric'
  purpose: string
}
export interface Verdict {
  status: 'pass' | 'fail' | 'uncertain'
  reason: string
}
export interface TaskReview {
  status: 'accept' | 'revise' | 'clarify' | 'overlap'
  reason: string
}
export interface Comparison {
  review?: TaskReview
  kind: 'development' | 'validation' | 'regression' | 'ablation'
  source: 'user' | 'agent' | 'history'
  check: Check
  original?: Answer
  candidate?: Answer
  originalVerdict?: Verdict
  candidateVerdict?: Verdict
  error?: string
}
export interface Attempt {
  citations?: { component: string; evidenceId: string; claim: string }[]
  comparisons?: Comparison[]
  reason: string
  changes: string[]
  skills: Skill[]
  answer?: Answer
  verdict?: Verdict
}
export interface RunSummary {
  harness?: Harness
  harnessVersion?: string
  id: string
  title: string
  parentId?: string
  projectId?: string
  active?: boolean
  createdAt: number
  updatedAt: number
  stage: Stage
  mode: Status['mode']
}
export interface AcceptanceCase {
  fileTask?: FileTask
  prompt: string
  expected: string
  exact?: boolean
}
export type EvaluationPolicy = 'trial' | 'specified' | 'repair' | 'independent'
export interface ReviewRound {
  candidate: number
  comparisons: Comparison[]
  feedback: string
  at: number
}
export interface Inputs {
  policy?: EvaluationPolicy
  baselineId?: string
  pruneUnusedTools?: boolean
  harness?: Harness
  fileTask?: FileTask
  goal: string
  trial?: string
  expected?: string
  exact?: boolean
  reference?: string
  validation?: AcceptanceCase
  additionalValidations?: AcceptanceCase[]
  harnessVersion?: string
  parentId?: string
  reuseSkill?: boolean
  // Omit one component of a previous combination while keeping everything else fixed.
  omitSkill?: string
}
export type StartRequest = Inputs & { operationId?: string }
export interface AgentStep {
  tool: string
  summary: string
  startedAt: number
  endedAt?: number
  outcome?: 'done' | 'error' | 'waiting'
  detail?: string
  result?: string
}
export interface Run extends RunSummary, Omit<Inputs, 'parentId' | 'harnessVersion'> {
  rounds?: ReviewRound[]
  delivery?: {
    install?: Verdict['status']
    smoke?: Verdict['status']
    remove?: Verdict['status']
    trial?: Comparison
  }
  planner: string
  actor: string
  harnessVersion: string
  activities: Activity[]
  skill?: Skill
  skills?: Skill[]
  original?: Answer
  candidate?: Answer
  error?: string
  downloadUrl?: string
  restored?: boolean
  criteria?: string[]
  comparisons?: Comparison[]
  steps?: AgentStep[]
  sources?: Source[]
  evidence?: ResearchEvidence[]
  researchJobs?: ResearchJob[]
  phase?: 'agent' | 'evaluation' | 'packaging'
  pendingSelection?: number
  reservedChecks?: Comparison[]
  resumable?: boolean
  elapsedMs?: number
  resumedAt?: number
  selectedAttempt?: number
  attempts?: Attempt[]
  question?: string
  decision?: 'recommend' | 'keep' | 'review' | 'clarify'
  conclusion?: string
  limitations?: string[]
  usage?: { calls: number; input: number; output: number }
}
