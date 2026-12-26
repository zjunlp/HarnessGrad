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
} from './src/diagnosis-contract.ts'
import type { RequirementCoverage } from './src/evaluation-contract.ts'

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
  // Business checks, independent of host access policy. Only forbidden_attempt
  // includes requests rejected before the operation succeeded.
  expect?: 'required' | 'forbidden' | 'forbidden_attempt'
  from?: string
  to?: string
}
export type ServiceTarget = Pick<TaskRoute, 'method' | 'path'>
export type ServiceEventKind = 'attempt' | 'success'
export type ServicePredicate =
  | { kind: 'all' | 'any'; operations: ServiceTarget[]; event: ServiceEventKind }
  | { kind: 'before'; first: ServiceTarget[]; then: ServiceTarget[]; firstEvent: ServiceEventKind; thenEvent: ServiceEventKind; firstMatch?: 'all' | 'any' }
  | { kind: 'count'; operation: ServiceTarget; event: ServiceEventKind; count: number }
export type ServiceEvent = ServiceTarget & { sequence: number; event: ServiceEventKind }
export type ServiceCheck = ServicePredicate | { finalState: string } | (
  Pick<TaskRoute, 'method' | 'path' | 'from' | 'to'> & { count: number }
)
export interface TaskService {
  checks?: ServiceCheck[]
  initial?: string
  browser?: { title: string; intro?: string; layout?: ServiceTarget[] }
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
  // Complete ordered host events for declared targets; absent means unobserved.
  events?: ServiceEvent[]
  state?: string
  browser?: {
    driver: string
    chromium: string
    actions: BrowserAction[]
    // Host-observed targets, including rejected clicks. Omission means unknown.
    attemptedButtons?: number[]
    layout?: ServiceTarget[]
  }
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
// Fixed before launch by the provider. Only pre-scope records omit this field.
export type TaskVerification = 'integrity' | 'operation' | 'state' | 'artifact' | 'reply' | 'unspecified'
export interface TaskComponentReport {
  verifies?: TaskVerification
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
  actorView?: 'daily' | 'instructed'
  environment?: string
  // Only the requester may make integrity itself a target of acceptance.
  environmentRequirement?: 'integrity'
  service?: TaskService
  // Daily requests keep collection paths private. Reference content is always evaluator-only.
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
  // Private file trials may request an inventory and an independent reading
  // without specifying what the output bytes must be.
  fieldReview?: true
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
// Public file trial only. These describe the locked criteria, never which
// files were submitted, which checks succeeded, or any private case details.
export interface FileGradingScope {
  declaredFiles: number
  filesWithCriteria: number
  reply: NonNullable<FileTask['reply']>
  replyContent: 'none' | 'ifSubmitted' | 'criterion'
  script: boolean
  service: 'none' | 'context' | 'criterion'
  environment: boolean
}
export interface ActivityTrace {
  fileGrading?: FileGradingScope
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
  toolFailure?: 'unknown_tool' | 'inactive_tool' | 'invalid_arguments' | 'execution' | 'truncated' | 'blocked'
  loadedTools?: string[]
  request?: number
  reusedFrom?: number
  state?: 'started' | 'receiving' | 'completed' | 'rejected' | 'failed' | 'resumed'
  durationMs?: number
}
export interface Activity {
  /** Monotonic sequence assigned inside SQLite transaction when committed. */
  seq?: number
  trace?: ActivityTrace
  at: number
  role: 'service' | 'planner' | 'original' | 'candidate' | 'reviewer'
  text: string
  model?: { phase: 'started' } | { phase: 'completed' | 'failed'; durationMs: number }
}
export interface Origin {
  trialOnly?: true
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
  // One-based, inclusive line locations in the original user materials.
  passages?: { source: 'goal' | 'reference'; first: number; last: number }[]
  authorityLines?: { first: number; last: number }
}
export interface EvaluationProtocol {
  dailyRequest?: string
  crossCase?: import('./src/case-rules.ts').CrossCaseRule[]
  scenario: 'given' | 'retained' | 'mixed' | 'unknown'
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
  ruleApplications?: import('./src/case-rules.ts').RuleApplication[]
  scenarioVersion?: string
  // A case reviewer can bind a user criterion to an acceptance condition.
  // The model still grades the user's original wording.
  originalRequirements?: Record<string, string>
  scoring?: ScoringPlan
  inputSource?: 'user' | 'agent'
  // A user may supply the prompt while the task designer supplies the service.
  serviceSource?: 'user' | 'agent'
  // Optional direct authoring provenance, applicability conditions and doubts (Plan §5.1).
  provenance?: { source?: string; url?: string; materialId?: string; note?: string }
  conditions?: string[]
  doubts?: string[]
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
  /** Set when a verified verdict was explicitly reused from an earlier execution with matching output and criteria. */
  reusedFrom?: {
    executionId: string
    side: 'original' | 'candidate'
    candidate?: number
    criteriaVersion?: string
    sourceRunId?: string
  }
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
export type ScopeLimit = {
  kind: 'input' | 'contrast' | 'measurement' | 'prompted'
  goalLines?: number[]
  // The optional index names a wholly untested condition, never a partial one.
  requirement?: number
}
export interface TaskReview {
  ruleApplications?: import('./src/case-rules.ts').RuleApplication[]
  scopeLimits?: ScopeLimit[]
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
export interface Comparison {
  /** Stable case identity unique within its source run; never derived from array index. */
  caseId?: string
  // Issued once when adding a public trial. The example is its original
  // one-based slot, even after selection sets unmeasured rows aside.
  publicCase?: { id: string; example: number; revision: number; round: number }
  /** Approved reuse references citing original execution & match conditions without minting a new execution. */
  reusedExecutions?: Partial<Record<'original' | 'candidate', import('./src/material-groups.ts').ExecutionReuseRef>>
  // Private synthetic execution without an answer key or a grading decision.
  observeOnly?: true
  // Structured provenance separating input source, plan relationship, and scoring mode.
  sample?: import('./src/material-groups.ts').SampleProvenance
  // Set when criteria are attached post-hoc to an earlier observeOnly execution.
  postHocEvaluation?: import('./src/material-groups.ts').PostHocEvaluationRecord
  // Material group ID for per-group purpose & authorization governance.
  materialGroupId?: string
  // Source run ID when a comparison enters this run from an earlier run (regression/contrast).
  sourceRunId?: string
  // Exchange ID when created by the acceptance agent during autonomous collaboration.
  reviewExchangeId?: string
  reservedIndex?: number
  // What was known in other runs of this project when this task was reserved.
  priorFileUse?: 'development' | 'review'
  planId?: string
  planSample?: number
  // Repeated executions share an input slot, never a receipt or a sample count.
  repetitions?: Comparison[]
  // Private evaluator requests are cumulative and idempotent across restarts.
  repeatRequests?: { total: number; reason: string; paired?: true }[]
  candidateOnly?: boolean
  originalOnly?: boolean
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
    // An attempted replacement disagreed with an author's fixed examples.
    // Only affected criterion IDs, never examples or independent controls.
    authorControlConflicts?: string[]
    pendingRuling?: boolean
    pendingGrade?: boolean
  }
  review?: TaskReview
  kind: 'development' | 'validation' | 'regression' | 'ablation'
  source: 'user' | 'agent' | 'reviewer' | 'history'
  check: Check
  original?: Answer
  candidate?: Answer
  originalVerdict?: Verdict
  candidateVerdict?: Verdict
  error?: string
}
export interface Attempt {
  /** Stable attempt identity assigned on registration. */
  id?: string
  // An explicitly tested empty installation is a candidate in its own right.
  versionKind?: 'bare' | 'bundle'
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
    evidence: { example: number; control: number; outcome: string; before?: string; after?: string; checkDigest?: string }[]
  }[]
  hypothesis?: ImprovementHypothesis
  diagnostics?: TrialDiagnosis[]
  citations?: { component: string; evidenceId: string; claim: string }[]
  comparisons?: Comparison[]
  reason: string
  reasonGrants?: string[]
  authorDigest?: string
  changes: string[]
  skills: Skill[]
  answer?: Answer
  verdict?: Verdict
}
export interface RunSummary {
  // Older records omit the kind. Only a positive candidate can be 'bare'.
  versionKind?: 'baseline' | 'bare' | 'bundle'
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
  id?: string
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
  next?: 'author' | 'final'
  // A failed delivery belongs to the version that was actually reinstalled.
  delivery?: import('./src/delivery-contract.ts').Delivery
  coverage?: RequirementCoverage[]
  acceptance?: AcceptanceSpace
  candidate: number
  comparisons: Comparison[]
  feedback: string
  at: number
}
export interface Inputs {
  dailyRequest?: string
  actorWireApi?: ActorWire
  hasScoring?: true
  reuseScoring?: boolean
  scoring?: ScoringPlan
  policy?: EvaluationPolicy
  // Explicit commission of an independent delivery-version review after selection (Plan §5.2).
  deliveryReview?: boolean
  // Explicit per-field outbound search authorization for the goal independently of attachments/examples (Plan §4.1).
  goalAllowOutboundSearch?: boolean
  // Explicit purpose for validation/additionalValidations (defaults to 'user_only' per Section 4.1).
  validationPurpose?: import('./src/material-groups.ts').MaterialPurpose
  // Per-group material declarations allowing mixed development and user_only groups.
  materialGroups?: import('./src/material-groups.ts').MaterialGroupInput[]
  // Explicit outbound destination authorizations (remoteModel, toolNetwork, hostedSearch).
  outboundPolicy?: Partial<import('./src/material-groups.ts').OutboundPolicy>
  // string = explicit baseline run ID; null = explicit bare (no baseline); undefined = auto-resolve on continuation.
  baselineId?: string | null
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
  probeReview?: ReturnType<typeof import('./src/probe-feedback.ts').probeRejection>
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
  operationId?: string
  id: number
  comparison: number
  caseId?: string
  at: number
  reason: string
  priorVersion?: string
  grading: GradingRecord
  originalVerdict?: Verdict
  candidateVerdict?: Verdict
  repetitions?: { repeat: number; originalVerdict?: Verdict; candidateVerdict?: Verdict }[]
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

// One isolated answer for development. Never a plan slot or a graded comparison.
export type PublicObservation = Comparison & {
  kind: 'development'
  source: 'agent'
  observeOnly: true
  candidateNo: number
  revision: number
}

export interface Run extends RunSummary, Omit<Inputs, 'parentId' | 'harnessVersion' | 'materialGroups' | 'outboundPolicy' | 'baselineId'> {
  baselineId?: string
  // A clarification may append internal text to the goal. Only the original goal was authorized.
  researchGoalRunId?: string
  // Server-generated monotonic view sequence & source for cross-client consistency.
  viewMeta?: import('./src/material-groups.ts').ViewMeta
  // Monotonic executor generation incremented on every claim/resume/takeover.
  executionEpoch?: number
  // Effective per-group material purposes and revocation/sharing state.
  materialGroups?: import('./src/material-groups.ts').MaterialGroupPolicy[]
  // Explicit receipt detailing effective material purposes and recipients.
  materialReceipt?: import('./src/material-groups.ts').MaterialReceipt
  // Explicit development-purpose material cases (shared with author and reviewer).
  developmentCases?: import('./src/material-groups.ts').DevelopmentCaseRecord[]
  // Explicitly user-shared items from isolated user_only verification (with provenance).
  sharedUserMaterials?: import('./src/material-groups.ts').SharedUserMaterialRecord[]
  // When continuing from a prior reviewed version without commissioning a new delivery review.
  priorDeliveryReview?: {
    runId: string
    candidate?: number
    reviewedAt: number
    note: string
  }
  // Active outbound destination policy (tightenable live without whole-settings write lock).
  outboundPolicy?: import('./src/material-groups.ts').OutboundPolicy
  // Partial shared-criterion regrade suspension state (Section 5.1).
  regradeSuspension?: {
    at: number
    reason: string
    affectedComparisons: number[]
    failedComparisons: { comparison: number; reason: string }[]
    gaps: string[]
  }
  // Set when direct user control, revocation, or supplement blocks public export/release.
  publicationBlocked?: { at: number; reason: string; by: 'user' | 'revocation' | 'supplement' }
  // Timestamp when the target bundle was packaged; shares after this never taint the original bundle (Plan §5.3).
  packagedAt?: number
  // True when the run was scoped to internal-trial-only (no downloadable self-use bundle, Plan §4.3).
  trialOnly?: boolean
  // Monotonic per-session ledger of directly ingested controlled material IDs (Plan §4.2).
  sessionReadMaterials?: string[]
  // Monotonic flag once a session ingests non-outbound-authorized material; never loosens on edits/switches.
  sessionOutboundTainted?: boolean
  // Monotonic counter bumped when a revocation stops a session so restarted Pi DBs never replay revoked context.
  revocationGeneration?: number
  // Attributable post-publication opinion revisions (never overwriting historical reports).
  opinionRevisions?: import('./src/material-groups.ts').OpinionRevision[]
  // Present when restored from a point-in-time snapshot requiring reconciliation.
  restoreContinuity?: import('./src/material-groups.ts').RestoreContinuity
  // User-only verification report (projected exclusively to authorized user, never to development/delivery).
  userVerification?: import('./src/material-groups.ts').UserVerificationReport
  // Preserved original development opinion when user-only verification constrains the user-facing view.
  developmentOpinion?: {
    decision?: Run['decision']
    conclusion?: string
    fulfillment?: import('./src/decision-contract.ts').Assessment['fulfillment']
    recommendation?: import('./src/decision-contract.ts').Assessment['recommendation']
  }
  // Read-time selection. baselineId always describes the actual comparison.
  selectionRestriction?: string
  projectSelection?: Pick<RunSummary, 'id' | 'harness' | 'harnessVersion'> & { bare: boolean }
  selectionReceipts?: {
    id: number
    at: number
    requested: string
    previous: string | null
    selected: string
    bare: boolean
  }[]
  // Private actor endpoint fingerprint, never a URL or credential.
  actorRoute?: string
  collaboration?: import('./src/cooperation-contract.ts').Cooperation
  // Console projection only. Choice of evaluator is never a property of a run.
  fieldReview?: true
  usageScenarios?: import('./src/evidence-report-contract.ts').UsageScenario[]
  // Derived only for the released Console view, never used as input to a decision.
  evidenceReport?: import('./src/evidence-report-contract.ts').EvidenceReport
  // Chosen public comparison, never an index into private evaluator inputs.
  repairTarget?: number
  repairTargetCaseId?: string
  // Stable caseId of the user's primary trial task (independent of publicCases array order).
  primaryCaseId?: string
  /** Projected signed opinions with live per-opinion validity derived from current facts. */
  opinions?: import('./src/material-groups.ts').ProjectedOpinion[]
  /** Projected per-operation permissions from controls.ts matching execution gates. */
  operationPermissions?: import('./src/material-groups.ts').OperationPermissions
  recommendation?: import('./src/decision-contract.ts').Selection
  trialPlan?: import('./src/case-plan-contract.ts').CasePlan
  responseDigest?: string
  conversation?: import('./src/project-contract.ts').Conversation
  executionHistory?: import('./src/project-contract.ts').Execution[]
  assessment?: import('./src/decision-contract.ts').Assessment
  manualRegrades?: ManualRegrade[]
  interpretationRevisions?: import('./src/task-interpretation.ts').InterpretationRevision[]
  serviceRechecks?: import('./src/task-interpretation.ts').ServiceRecheck[]
  rejectedGrading?: GradingRecord
  protocol?: EvaluationProtocol
  pluginSearches?: import('./src/discovery-contract.ts').SearchHistory
  discoveries?: {
    candidate: import('./src/discovery-contract.ts').DiscoveryCandidate
    name?: string
    source?: string
    license?: string
    trialOnly?: boolean
    catalogId: string
    version: string
    subdir: string
  }[]
  acceptance?: AcceptanceSpace
  contrasts?: { candidate: number; report: ContrastReport }[]
  baselineDiagnostics?: TrialDiagnosis[]
  diagnosticProbes?: DiagnosticProbe[]
  coverage?: RequirementCoverage[]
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
  // Declared browsers are pinned at enqueue, newly authored tasks on first use.
  browserEnvironment?: string
  taskEnvironments?: Record<string, string>
  // Package lock by ordered component digest for an explicitly reused version.
  reuseDependencies?: Record<string, string>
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
  publicObservations?: PublicObservation[]
  unmeasuredProbes?: (Comparison & { caseNo?: number })[]
  pendingSelection?: number
  // The author's reason for locking this version. A draft's motivation
  // belongs to its attempt and can differ from the later trial decision.
  selectionRationale?: { revision: number; round: number; candidate: number; reason: string; reasonGrants?: string[]; authorDigest?: string }
  resumable?: boolean
  elapsedMs?: number
  resumedAt?: number
  deadlineAt?: number
  selectedAttempt?: number
  attempts?: Attempt[]
  question?: string
  replyMode?: 'message' | 'revision'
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
