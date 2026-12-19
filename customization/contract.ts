import type { ControlScratch } from './src/evaluation/control-contract.ts'
import type { ActorWire, Harness } from './src/harness.ts'
import type { ScoringPlan, FindingDetails, GradingRecord, GradeRevision, Control } from './src/evaluation/types.ts'
import type { StepDetails } from './src/step-contract.ts'
import type { ThinkingLevel } from './src/thinking.ts'
import type { AcceptanceSpace } from './src/acceptance-contract.ts'
import type { IndependentDraft } from './src/task-draft.ts'
import type { Variant, ContrastReport } from './src/contrast-contract.ts'
import type { ComponentFields } from './src/component-contract.ts'

import type { PluginSource } from './src/plugin-contract.ts'
import type {
  ImprovementHypothesis,
  TrialDiagnosis,
  DiagnosticProbe,
  ImplementationReview,
} from './src/diagnosis-contract.ts'
import type { RequirementCoverage, EvaluationPlan } from './src/evaluation-contract.ts'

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
export type { Harness }
export type FileEvaluator =
  | { kind: 'text' | 'bytes' }
  | { kind: 'csv' | 'json'; absoluteTolerance?: number; relativeTolerance?: number; key?: string }
export interface TaskRoute {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
  path: string
  label?: string
  response: string
  expect?: 'required' | 'forbidden'
  from?: string
  to?: string
}
export interface TaskService {
  initial?: string
  browser?: { title: string; intro?: string }
  routes: TaskRoute[]
}
export type BrowserAction = {
  pageDigest: string
} & ({ action: 'observe' } | { action: 'click'; button: number; label: string; call: number })
export interface ServiceCall {
  method: TaskRoute['method']
  path: string
  status: number
}
export interface ServiceEvidence {
  calls: ServiceCall[]
  state?: string
  browser?: { driver: string; chromium: string; actions: BrowserAction[] }
}
export interface TaskEnvironmentInfo {
  id: string
  title: string
  description: string
  components: { id: string; type: string; capabilities?: TaskCapabilities }[]
}
export interface TaskCapabilities {
  operations: string[]
  tools?: Record<string, string>
  recovery: string[]
  limits: string[]
}
export interface OperationFacts {
  target?: number
  controls?: { id: number; enabled: boolean; writable: boolean; checked?: boolean }[]
  outputBytes?: number
  httpStatus?: number
  path?: string
  effect?: 'confirmed' | 'rejected' | 'unknown' | 'none' | 'blocked'
  reason?: string
  recovery?: string[]
}
export interface TaskComponentReport {
  offered?: string[]
  guide?: { instructions?: string; tools?: Record<string, string> }
  id: string
  type: string
  status: 'pass' | 'fail' | 'uncertain'
  reason: string
  // ok is the tool outcome. Only a provider can attest to a business effect.
  calls: { tool: string; ok: boolean; digest: string; sequence?: number; durationMs?: number; facts?: OperationFacts }[]
  details?: Record<string, unknown>
}
export interface TaskReport {
  id: string
  digest: string
  components: TaskComponentReport[]
}
export interface FileTask {
  environment?: string
  service?: TaskService
  // Declared paths are public. Only the evaluator receives output references.
  // Older tasks implicitly declare exactly the reference paths.
  deliverables?: string[]
  reply?: 'optional' | 'required' | 'forbidden'
  evaluators?: Record<string, FileEvaluator>
  encodings?: Record<string, 'base64'>
  inputs: Record<string, string>
  outputs: Record<string, string>
}
export interface ResearchFinding {
  id: string
  at: number
  claim: string
  rationale: string
  relation: 'supports' | 'contradicts' | 'gap'
  evidenceId?: string
  supersedes?: string
}
export interface ResearchEvidence {
  receipt?: {
    runId: string
    actor: 'planner'
    phase: 'agent'
    tool: 'download_source' | 'read_source'
    status: 'succeeded'
  }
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
export interface ResearchAccess {
  host: string
  bytesReceived?: number
  totalBytes?: number
  reason?: string
  retryAt?: number
  route: 'direct' | 'proxy'
  stage: 'configuration' | 'dns' | 'connect' | 'redirect' | 'http' | 'encoding' | 'format' | 'quota' | 'transfer' | 'storage' | 'complete' | 'cancelled'
  httpStatus?: number
  redirects?: { host: string; status: number }[]
  at: number
}
// Private to one authoring run or acceptance workspace. Never project the
// saved job results to Console, actor requests or task construction.
export interface ResearchCache {
  owner: string
  results?: { job: ResearchJob; result: unknown }[]
  routes?: ResearchAccess[]
}
export interface Source {
  access?: ResearchAccess
  charset?: string
  extraction?: 'ready' | 'empty' | 'unsupported' | 'skipped' | 'failed'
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
export interface SearchStatus {
  state: 'off' | 'disabled' | 'ready' | 'unverified' | 'incomplete' | 'unadapted' | 'unsupported'
  provider: string
  label: string
  engine?: string
  tested?: 'passed' | 'failed'
  reason?: string
}
export interface Status {
  environments?: TaskEnvironmentInfo[]
  browser?: { available: boolean; reason?: string }
  timeoutMs?: number
  search?: SearchStatus
  harnesses: { id: Harness; versions: string[]; wireApis?: ActorWire[] }[]
  mode: 'live' | 'offline'
  planner: string
  actor: string
  plannerThinkingLevel?: ThinkingLevel
  actorThinkingLevel?: ThinkingLevel
  catalog?: CatalogEntry[]
  available: boolean
  problem?: string
  example: { goal: string; trial: string }
}
export type Work = 'planner' | 'authoring' | 'review' | 'acceptance' | 'answer' | 'grading' | 'delivery' | 'recovery'
export interface ActivityTrace {
  operation?: { sequence: number; ok: boolean; durationMs: number; facts?: OperationFacts }
  work?: Work
  stage?: Stage
  operationId?: string
  parentId?: string
  stepId?: string
  round?: number
  candidate?: number
  caseNo?: number
  tool?: string
  request?: number
  reusedFrom?: number
  state?: 'started' | 'receiving' | 'completed' | 'rejected' | 'failed' | 'resumed'
  durationMs?: number
}
export interface Activity {
  trace?: ActivityTrace
  at: number
  role: 'service' | 'planner' | 'original' | 'candidate' | 'reviewer'
  text: string
  model?: { phase: 'started' } | { phase: 'completed' | 'failed'; durationMs: number }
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
  // Local catalog lineage only. Never forwarded to the portable bundle.
  historical?: boolean
  catalogGroup?: string
  plugin?: PluginSource
  componentSha256?: string
  component?: ComponentFields
  name: string
  description: string
  tags?: string[]
}
export interface Component extends ComponentFields {
  name: string
  markdown: string
  summary: string
  files?: Record<string, string>
  origin?: Origin
}
// Installer-facing name for components materialized with a Skill entry point.
export type Skill = Component

export interface AnswerUsage {
  input: number
  output: number
  reportedRequests: number
  requests: number
}

export interface Answer {
  environment?: TaskReport
  service?: ServiceEvidence
  usage?: AnswerUsage
  executions?: {
    kind: 'python' | 'node' | 'mcp'
    component: string
    entry: string
    status: 'succeeded' | 'failed' | 'unknown'
  }[]
  artifactEncodings?: Record<string, 'base64'>
  extraArtifactCount?: number
  artifacts?: Record<string, string>
  output: string
  skillRead: boolean | null
  durationMs: number
  skillReads?: string[]
  commands?: { command: string; exitCode: number | null }[]
}
// Older records retain their original local IDs. New references are scoped
// to the project and identify the cited requirement independently of R1/C1.
export interface RequirementLink {
  requirementId?: string
  requirementVersion?: string
  authorityQuote?: string
}
export interface EvaluationProtocol {
  scenario: 'given' | 'retained'
  basis: 'explicit' | 'inferred'
  scenarioEvidence?: { source: 'goal' | 'reference'; quote: string }
  information: string
  requirements: (RequirementLink & {
    id: string
    source: 'goal' | 'reference'
    quote: string
    comparison: string
  })[]
}
export interface Check {
  // A case reviewer can bind a user criterion to an acceptance condition.
  // The model still grades the user's original wording.
  originalRequirements?: Record<string, string>
  scoring?: ScoringPlan
  inputSource?: 'user' | 'agent'
  // A user may supply the prompt while the task designer supplies the service.
  serviceSource?: 'user' | 'agent'
  protocol?: EvaluationProtocol
  requirements?: string[]
  requestedMatch?: 'exact' | 'rubric'
  fileTask?: FileTask
  label: string
  prompt: string
  expected: string
  match: 'exact' | 'rubric'
  purpose: string
}
type GradeEvidence = { source: 'answer' | 'expected'; lines: number[] }
export interface Verdict {
  binding?: import('./src/evaluation/types.ts').GradeEvidenceBinding
  // Completed trial requested without a grader. An inconclusive grade is different.
  ungraded?: true
  version?: string
  initialFindings?: Verdict['findings']
  evidence?: GradeEvidence
  findings?: (FindingDetails & {
    evidence?: GradeEvidence
    requirement: string
    status: 'pass' | 'fail' | 'uncertain'
    reason: string
    invalidCriterion?: string
  })[]
  invalidCriterion?: string
  difference?: { position: number; actual: string; expected: string }
  status: 'pass' | 'fail' | 'uncertain'
  reason: string
}
export interface TaskReview {
  // Incomplete supplementary controls, never evidence of a passing check.
  pendingEvidence?: { code: string; path: string; riskId?: string }[]
  // Private input witnesses, indexed against the immutable task materials.
  origins?: import('./src/acceptance-contract.ts').RequirementOrigin[]
  sourceEvidenceIds?: string[]
  controls?: Control[]
  literalBasis?: string
  independentCoverage?: string[]
  covers?: string[]
  // A new branch and an independent input are different properties.
  novelCoverage?: string[]
  status: 'accept' | 'revise' | 'clarify' | 'overlap'
  reason: string
}
export interface AnswerSeal extends ControlScratch {
  binding: string
  risks: string[]
  durations: Partial<Record<'original' | 'candidate', number>>
}
export interface Comparison {
  // Public, redacted view only.
  sealed?: true
  reservedIndex?: number
  // Answers stay in the execution store, outside the reviewer and author contexts.
  seal?: AnswerSeal
  // Earlier private rounds that informed the choice of this version.
  usedInReview?: number[]
  planId?: string
  planSample?: number
  // Fresh selected-side executions for the same input, excluded from case totals.
  repetitions?: Comparison[]
  // Private evaluator requests are cumulative and idempotent across restarts.
  repeatRequests?: { total: number; reason: string }[]
  candidateOnly?: boolean
  executionIds?: Partial<Record<'original' | 'candidate', string>>
  grading?: GradingRecord
  revisions?: GradeRevision[]
  reassessment?: {
    original?: Verdict
    candidate?: Verdict
    outcome: 'confirmed' | 'invalid' | 'unresolved'
    reason: string
    affected?: string[]
    priorMeasurements?: number
    pendingRuling?: boolean
    pendingGrade?: boolean
  }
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
  lineage?: {
    base: number
    components: { name: string; digest: string; from?: number; sourceDigest?: string }[]
    removed: string[]
  }
  lessons?: {
    conclusion: 'supported' | 'refuted' | 'inconclusive'
    conditions: string
    lesson: string
    at: number
    revision: number
    evidence: { example: number; control: number; outcome: string; before?: string; after?: string }[]
  }[]
  hypothesis?: ImprovementHypothesis
  diagnostics?: TrialDiagnosis[]
  citations?: { component: string; evidenceId: string; claim: string }[]
  comparisons?: Comparison[]
  reason: string
  changes: string[]
  skills: Skill[]
  answer?: Answer
  verdict?: Verdict
}
export interface RunSummary {
  actorWireApi?: ActorWire
  revision?: number
  nextRunId?: string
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
  hasScoring?: true
  reuseScoring?: boolean
  scoring?: ScoringPlan
  fileTask?: FileTask
  prompt: string
  expected?: string
  exact?: boolean
}
export type EvaluationPolicy = 'trial' | 'specified' | 'repair' | 'independent'
export interface ReviewRound {
  coverage?: RequirementCoverage[]
  acceptance?: AcceptanceSpace
  evaluationPlan?: EvaluationPlan
  candidate: number
  comparisons: Comparison[]
  feedback: string
  at: number
}
export interface Inputs {
  actorWireApi?: ActorWire
  hasScoring?: true
  reuseScoring?: boolean
  scoring?: ScoringPlan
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
  variant?: Variant
}
export type StartRequest = Inputs & { operationId?: string }
// Public development only. Results stay on the original task and receipt.
export interface TrialJob {
  cursor?: number
  id: string
  stepId: string
  tool: string
  startedAt: number
  endedAt?: number
  status: 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted'
  executions: string[]
  summary?: string
}
export interface AgentStep extends StepDetails {
  tool: string
  summary: string
  startedAt: number
  catalogRead?: { id: string; path: string }
  endedAt?: number
  outcome?: 'done' | 'error' | 'waiting' | 'interrupted'
  detail?: string
  result?: string
}
// Separate, user-requested evaluations. These never enter the adoption decision.
export interface ManualRegrade {
  operationId?:string
  id: number
  comparison: number
  at: number
  reason: string
  priorVersion?: string
  grading: GradingRecord
  originalVerdict?: Verdict
  candidateVerdict?: Verdict
}
export type PlannerMetrics = {
  requests: number
  requestBytes: number
  retries: number
  failures: number
  cacheRead: number
  cacheWrite: number
  missingUsage: number
  corrections: number
  compactions: number
  compactionFailures: number
}

export interface Run extends RunSummary, Omit<Inputs, 'parentId' | 'harnessVersion'> {
  trialPlan?: import('./src/case-plan-contract.ts').CasePlan
  responseDigest?: string
  conversation?: import('./src/project-contract.ts').Conversation
  executionHistory?: import('./src/project-contract.ts').Execution[]
  assessment?: import('./src/decision-contract.ts').Assessment
  manualRegrades?: ManualRegrade[]
  rejectedGrading?: GradingRecord
  protocol?: EvaluationProtocol
  pluginSearches?: import('./src/discovery-contract.ts').SearchHistory
  discoveries?: {
    candidate: import('./src/discovery-contract.ts').DiscoveryCandidate
    name?: string
    source?: string
    license?: string
    catalogId: string
    version: string
    subdir: string
  }[]
  acceptance?: AcceptanceSpace
  contrasts?: { candidate: number; report: ContrastReport }[]
  baselineDiagnostics?: TrialDiagnosis[]
  diagnosticProbes?: DiagnosticProbe[]
  implementationReviews?: ImplementationReview[]
  coverage?: RequirementCoverage[]
  evaluationPlan?: EvaluationPlan
  findings?: ResearchFinding[]
  rounds?: ReviewRound[]
  deliveryProbes?: import('./src/delivery-contract.ts').DeliveryProbeBinding[]
  delivery?: import('./src/delivery-contract.ts').Delivery
  planner: string
  actor: string
  // Older receipts have no recorded levels. Do not infer "default" from a missing field.
  plannerThinkingLevel?: ThinkingLevel
  actorThinkingLevel?: ThinkingLevel
  modelRoute?: string
  // New runs pin the measured answer environment. A legacy version label
  // alone is insufficient to establish comparable executions.
  executionEnvironment?: string
  // Bound lazily when the first browser task is dispatched. Plain file
  // and service tasks have no dependency on a local browser installation.
  browserEnvironment?: string
  taskEnvironments?: Record<string, string>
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
  trialJobs?: TrialJob[]
  researchJobs?: ResearchJob[]
  researchCache?: ResearchCache
  phase?: 'agent' | 'evaluation' | 'packaging'
  probeDraft?: { purpose: string } & IndependentDraft
  unmeasuredProbes?: (Comparison & { caseNo?: number })[]
  pendingSelection?: number
  reservedChecks?: Comparison[]
  reservedDrafts?: IndependentDraft[]
  pendingReviews?: number[]
  resumable?: boolean
  elapsedMs?: number
  resumedAt?: number
  deadlineAt?: number
  selectedAttempt?: number
  attempts?: Attempt[]
  question?: string
  /** recommend/review are historical records. Pending questions have no selection. */
  decision?: import('./src/decision-contract.ts').Selection | 'recommend' | 'review' | 'clarify'
  nextAction?: import('./src/decision-contract.ts').NextAction
  conclusion?: string
  limitations?: string[]
  plannerMetrics?: PlannerMetrics
  usage?: { calls: number; input: number; output: number }
  actorUsage?: AnswerUsage & { attempts: number; reportedAttempts: number }
  usageByWork?: Partial<Record<Work, NonNullable<Run['usage']>>>
}
