import type { ControlScratch } from './src/evaluation/control-contract.ts'
import type { ActorWire, Harness } from './src/harness.ts'
import type { ScoringPlan, FindingDetails, GradingRecord, Control } from './src/evaluation/types.ts'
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
  // The storage and comparison rule is independent of what the actor was told.
  outputMode?: 'open' | 'fixed'
  environment?: string
  // Only the requester may make integrity itself a target of acceptance.
  environmentRequirement?: 'integrity'
  service?: TaskService
  // Daily requests keep collection paths private. Reference content is always evaluator-only.
  // If omitted, the reference paths form the delivery list.
  deliverables?: string[]
  // Grading scope only. These paths need no individual content check.
  presenceOnly?: string[]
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
export type AnalysisOutput = {
  id: string
  name: string
  bytes: number
  sha256: string
  encoding?: 'base64'
  stdout?: true
}
export type DevelopmentFileSource = { groupId: string; caseId?: string }
export type AnalysisInputs = {
  pluginFiles?: (import('./src/import-contract.ts').OriginalRef & { sha256: string })[]
  developmentFiles?: DevelopmentFileSource[]
  materialRanges?: import('./src/material-groups.ts').SearchInput[]
  materials: ('reference' | 'trial')[]
  sourceIds: string[]
  fileIds?: string[]
}
export interface ResearchEvidence {
  pluginFiles?: AnalysisInputs['pluginFiles']
  developmentFiles?: DevelopmentFileSource[]
  materialRanges?: AnalysisInputs['materialRanges']
  fileIds?: string[]
  outputs?: AnalysisOutput[]
  packages?: import('./src/project-contract.ts').DependencyLock
  materials?: AnalysisInputs['materials']
  receipt?: {
    runId: string
    actor: 'planner' | 'reviewer' | 'researcher'
    delegatedBy?: 'planner' | 'reviewer'
    phase: 'agent' | 'review'
    tool: 'download_source' | 'read_source' | 'fetch_source' | 'analyze_python'
    cached?: true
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
  stage: 'configuration' | 'dns' | 'connect' | 'redirect' | 'http' | 'encoding' | 'format' | 'quota' | 'transfer' | 'storage' | 'sensitive' | 'complete' | 'cancelled'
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
  researchProviders?: string[]
  dependencyHosts?: string[]
  outboundPolicy?: import('./src/material-groups.ts').OutboundPolicy
  harnesses: { id: Harness; versions: string[]; wireApis?: ActorWire[] }[]
  mode: 'live' | 'offline'
  planner: string
  actor: string
  grader?: string
  plannerThinkingLevel?: ThinkingLevel
  actorThinkingLevel?: ThinkingLevel
  graderThinkingLevel?: ThinkingLevel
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
  presenceOnly: number
  uncheckedFiles: number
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
  // A catalog can give an upstream release its own local version.
  upstreamVersion?: string
  licensePending?: true
  noAdaptation?: true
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
  // Host-only. These requirement hashes were supplied by assembly. Publisher
  // pins stay part of the original reviewed release.
  resolvedRequirements?: string[]
  // Host-issued pin of the interpreter and actual files for this component.
  // The portable package carries their full lock in the manifest instead.
  dependencyPin?: string
  wheels?: import('./src/project-contract.ts').WheelSet
  name: string
  markdown: string
  summary: string
  files?: Record<string, string>
  // Only non-text attachments. Installation and checks use decoded bytes.
  fileEncodings?: Record<string, 'base64'>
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
  /** Counts only. Omitted paths may themselves contain protected information. */
  artifactOmissions?: Partial<Record<'path' | 'type' | 'read' | 'size' | 'private', number>>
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
  // When present, user text and goal-line coordinates refer to this message.
  messageId?: string
  requirementId?: string
  requirementVersion?: string
  authorityQuote?: string
  // One-based, inclusive line locations in the original user materials.
  passages?: { source: 'goal' | 'reference'; first: number; last: number }[]
  authorityLines?: { first: number; last: number }
}
export interface EvaluationProtocol {
  interpretationVersion?: number
  dailyRequest?: string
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
  // References describe origin and use. Only the resolved actor input participates in case identity.
  trialMaterials?: {
    evidenceIds?: string[]
    criterionEvidence?: { criterion: string; evidenceIds: string[] }[]
    files?: { id: string; name: string; use: 'input' | 'output' | 'expected'; evidenceId?: string; developmentFiles?: DevelopmentFileSource[] }[]
  }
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
  fileTask?: FileTask
  label: string
  prompt: string
  expected: string
  match: 'exact' | 'rubric'
  purpose: string
}
type GradeEvidence = { source: 'answer' | 'expected'; lines: number[] }
export interface Verdict {
  // Read-time projection only. The recorded grade remains unchanged.
  disputed?: true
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
    disputed?: true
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
  scopeLimits?: ScopeLimit[]
  // Incomplete supplementary controls, never evidence of a passing check.
  pendingEvidence?: { code: string; path: string }[]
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
  publicCase?: { id: string; example: number; revision: number }
  /** Approved reuse references citing original execution & match conditions without minting a new execution. */
  reusedExecutions?: Partial<Record<'original' | 'candidate', import('./src/material-groups.ts').ExecutionReuseRef>>
  // Private synthetic execution without an answer key or a grading decision.
  observeOnly?: true
  // Structured provenance separating input source and scoring mode.
  sample?: import('./src/material-groups.ts').SampleProvenance
  // Set when criteria are attached post-hoc to an earlier observeOnly execution.
  postHocEvaluation?: import('./src/material-groups.ts').PostHocEvaluationRecord
  // Material group ID for per-group purpose & authorization governance.
  materialGroupId?: string
  // Source run ID when a comparison enters this run from an earlier run (regression/contrast).
  sourceRunId?: string
  // Exchange ID when created by the acceptance agent during autonomous collaboration.
  reviewExchangeId?: string
  // What was known in other runs of this project when this task was registered.
  priorFileUse?: 'development' | 'review'
  // Exposure of individual inputs at reservation, indexed by this task's paths.
  priorInputUse?: Record<string, 'development' | 'review'>
  // Additional delivery measurements never change the public trial they refer to.
  historyOf?: string
  // Repeated executions share an input slot, never a receipt or a sample count.
  repetitions?: Comparison[]
  // Private evaluator requests are cumulative and idempotent across restarts.
  repeatRequests?: { total: number; reason: string; paired?: true }[]
  candidateOnly?: boolean
  originalOnly?: boolean
  executionIds?: Partial<Record<'original' | 'candidate', string>>
  grading?: GradingRecord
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
  requiredEntries?: import('./src/delivery-contract.ts').RequiredEntries
  /** A proposal that has not reached a runnable combination yet. */
  preparationError?: string
  /** Target machine requirements and any clean project preflight for this combination. */
  prerequisites?: string[]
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
  // Fixed target only. A draft, even one with trial results, is not a selection.
  versionKind?: 'baseline' | 'bare' | 'bundle'
  // Explicit author stop. A selected baseline (candidate 0) is a real target.
  stoppedWithoutTarget?: boolean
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
export type TrialMode = 'observe' | 'grade'
export type TrialSide = 'selected' | 'original' | 'candidate' | 'both'
export interface AcceptanceCase {
  mode?: TrialMode
  side?: TrialSide
  // Additional answers after the first, on each requested side.
  repeats?: number
  mandatory?: boolean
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
export interface Inputs {
  // Opt in to reading material limited to internal trials. No portable delivery.
  trialOnly?: boolean
  dailyRequest?: string
  actorWireApi?: ActorWire
  hasScoring?: true
  reuseScoring?: boolean
  scoring?: ScoringPlan
  // The shortcut is retained for editing. The workflow resolves it on intake.
  policy?: EvaluationPolicy
  recommendationRequest?: 'none' | 'optional' | 'required'
  repairTargetCaseId?: string
  trialMode?: TrialMode
  trialSide?: TrialSide
  trialRepeats?: number
  // Explicit commission of an independent delivery-version review after selection (Plan §5.2).
  deliveryReview?: boolean
  // The primary trial may omit caseId. An explicit empty list rules out additional answers.
  installationTrials?: { caseId?: string; samples?: number }[]
  // Explicit per-field outbound search authorization for the goal independently of attachments/examples (Plan §4.1).
  goalAllowOutboundSearch?: boolean
  materialGroups?: import('./src/material-groups.ts').MaterialGroupInput[]
  // Explicit outbound destination authorizations (remoteModel, toolNetwork, research, hostedSearch).
  outboundPolicy?: Partial<import('./src/material-groups.ts').OutboundPolicy>
  // string = explicit baseline run ID; null = explicit bare (no baseline); undefined = auto-resolve on continuation.
  baselineId?: string | null
  harness?: Harness
  fileTask?: FileTask
  goal: string
  trialId?: string
  trialMandatory?: boolean
  trial?: string
  expected?: string
  exact?: boolean
  reference?: string
  harnessVersion?: string
  parentId?: string
  reuseSkill?: boolean
  variant?: Variant
}
// A continuation sends the user's operation. Only the stored commission requires a goal.
export type StartRequest = Omit<Inputs, 'goal'> & {
  goal?: string
  // Import the parent's failed delivery as editable work, never as a baseline.
  reuseDraft?: boolean
  // Convenience input. Normalized to variant before the operation is registered.
  omitSkill?: string
  pruneUnusedTools?: boolean
  operationId?: string
  answer?: string
  // One-time selection of the development originals in this commission.
  research?: 'off' | 'selected' | 'all'
}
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
export type PlannerMetrics = {
  requests: number
  requestBytes: number
  retries: number
  failures: number
  cacheRead?: number
  cacheWrite?: number
  missingUsage: number
  corrections: number
  compactions: number
  compactionFailures: number
}

export interface CustomizationUsage {
  calls: number // Provider replies with complete usage reports.
  input?: number
  output?: number
  requests?: number // Actual upstream attempts, including retries.
  retries?: number
  missingUsage?: number
}

// One isolated answer for development. Later readings do not turn it into
// a commissioned example, an independent score, or a new answer.
export type PublicObservation = Comparison & {
  kind: 'development'
  source: 'agent'
  observeOnly: true
  candidateNo: number
  revision: number
  repeatOf?: { execution: string; ordinal: number }
}

// Read-time links to authorized development attempts. These are not scores,
// new executions, or citations made by either author.
export interface DiagnosticObservation {
  candidate: number
  side: 'original' | 'candidate'
  observation?: number
  executionId: string
  at: number
  status: import('./src/project-contract.ts').Execution['status']
  recovered?: true
  repeatOf?: PublicObservation['repeatOf']
  postHoc?: { request: string; status: Verdict['status'] }[]
  firstAttempt?: string
  firstScored?: string
}

export interface SelectionReview {
  targetId: string
  previous: string | null
  bare: boolean
  candidate: number
  harness: NonNullable<Run['harness']>
  harnessVersion: string
  archiveSha256?: string
  technical?: {
    target: import('./src/delivery-contract.ts').DeliveryReport['target']
    checks: Record<'build' | 'install' | 'remove' | 'terminal' | 'permissions', import('./src/delivery-contract.ts').DeliveryCheck['status']>
    usageUnknown?: string[]
    entries: {
      component: string; entry: string; kind: string; required: boolean
      invocation?: string; permissions: string; tool: string
      replay?: import('./src/delivery-contract.ts').DeliveryEntry['replay']
      probeSha256?: string
    }[]
  }
  advice: { runId: string; opinions: import('./src/material-groups.ts').ProjectedOpinion[] }[]
  limitations: string[]
  fingerprint: string
}

export interface Run extends RunSummary, Omit<Inputs, 'parentId' | 'harnessVersion' | 'materialGroups' | 'outboundPolicy' | 'baselineId'> {
  baselineId?: string
  // Initial candidate 1 came from this one-based installation attempt.
  draftSource?: { runId: string; attempt: number }
  // The resolved project default never grants permission to use an archived version.
  explicitBaseline?: boolean
  // The prior submission whose original goal and grant were retained.
  researchGoalRunId?: string
  // Live projection for the user. Never used as a grant.
  researchScope?: {
    mode: 'off' | 'direct' | 'isolated' | 'unavailable'
    clues: string[]
    channels: string[]
    reason?: string
  }
  // Console-only JSON pointers to missing or invalid file values. Never empty-file substitutes.
  unavailableFiles?: string[]
  // Server-generated monotonic view sequence & source for cross-client consistency.
  viewMeta?: import('./src/material-groups.ts').ViewMeta
  // Monotonic executor generation incremented on every claim/resume/takeover.
  executionEpoch?: number
  // Effective permissions and revocations for development materials.
  materialGroups?: import('./src/material-groups.ts').MaterialGroupPolicy[]
  // Explicit receipt detailing effective material purposes and recipients.
  materialReceipt?: import('./src/material-groups.ts').MaterialReceipt
  // Explicit development-purpose material cases (shared with author and reviewer).
  developmentCases?: import('./src/material-groups.ts').DevelopmentCaseRecord[]
  /** Supplemental cases supplied to a development session, even if it stopped before trials. */
  developmentInputIds?: string[]
  // When continuing from a prior reviewed version without commissioning a new delivery review.
  priorDeliveryReview?: {
    runId: string
    candidate?: number
    reviewedAt: number
    note: string
  }
  // Active outbound destination policy (tightenable live without whole-settings write lock).
  outboundPolicy?: import('./src/material-groups.ts').OutboundPolicy
  // Set when direct user control or revocation blocks public export/release.
  publicationBlocked?: { at: number; reason: string; by: 'user' | 'revocation' }
  // True when the run was scoped to internal-trial-only (no downloadable self-use bundle, Plan §4.3).
  trialOnly?: boolean
  // Internal references only. Never exported in a portable manifest.
  reusedComponentSources?: { sourceRunId: string; archiveSha256?: string; componentSha256: string; selectedSha256?: string }[]
  // Monotonic per-session ledger of directly ingested controlled material IDs (Plan §4.2).
  sessionReadMaterials?: string[]
  // Monotonic flag once a session ingests non-outbound-authorized material; never loosens on edits/switches.
  sessionOutboundTainted?: boolean
  // Attributable post-publication opinion revisions (never overwriting historical reports).
  opinionRevisions?: import('./src/material-groups.ts').OpinionRevision[]
  opinionOperationDigests?: Record<string, string>
  // Present when restored from a point-in-time snapshot requiring reconciliation.
  restoreContinuity?: import('./src/material-groups.ts').RestoreContinuity
  // Read-time selection. baselineId always describes the actual comparison.
  baselineLimitations?: string[]
  selectionRestriction?: string
  selectionReview?: SelectionReview
  projectSelection?: Pick<RunSummary, 'id' | 'harness' | 'harnessVersion'> & { bare: boolean }
  selectionReceipts?: {
    archiveSha256?: string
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
  // Stable caseId of the user's primary trial task (independent of publicCases array order).
  primaryCaseId?: string
  /** Projected signed opinions with live per-opinion validity derived from current facts. */
  opinions?: import('./src/material-groups.ts').ProjectedOpinion[]
  /** Projected per-operation permissions from controls.ts matching execution gates. */
  operationPermissions?: import('./src/material-groups.ts').OperationPermissions
  // Read-only count of the active commission at the requested version.
  repeatReadings?: import('./src/repeat-evidence.ts').RepeatReading[]
  commissionProgress?: import('./src/case-obligations.ts').CommissionProgress
  responseDigest?: string
  conversation?: import('./src/project-contract.ts').Conversation
  executionHistory?: import('./src/project-contract.ts').Execution[]
  assessment?: import('./src/decision-contract.ts').Assessment
  interpretation?: import('./src/commission-requirements.ts').Interpretation
  interpretationHistory?: import('./src/commission-requirements.ts').Interpretation[]
  rejectedGrading?: GradingRecord
  protocol?: EvaluationProtocol
  pluginSearches?: import('./src/discovery-contract.ts').SearchHistory
  discoveries?: {
    candidate: import('./src/discovery-contract.ts').DiscoveryCandidate
    name?: string
    source?: string
    license?: string
    trialOnly?: boolean
    licensePending?: boolean
    noAdaptation?: true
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
  deliveryProbes?: import('./src/delivery-contract.ts').DeliveryProbeBinding[]
  installationSelection?: {
    candidate: number
    trials: { caseId: string; publicId: string; samples: number }[]
  }
  delivery?: import('./src/delivery-contract.ts').Delivery
  planner: string
  grader?: string
  actor: string
  // Older receipts have no recorded levels. Do not infer "default" from a missing field.
  plannerThinkingLevel?: ThinkingLevel
  graderThinkingLevel?: ThinkingLevel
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
  diagnosticObservations?: DiagnosticObservation[]
  // Released, authorized evaluation links. No private criteria or answers.
  postHocAssessments?: {
    request: string
    execution: string
    sourceRunId: string
    side: 'original' | 'candidate'
    candidate: number
    repeat?: number
    caseId?: string
    priorVersion?: string
    criteriaVersion: string
    evaluationVersion?: string
    status: Verdict['status']
    author: 'planner' | 'reviewer'
    at: number
  }[]
  // Supplementary judgments stay bound to one receipt, outside formal comparisons.
  observationAssessments?: {
    request: string
    execution: string
    sourceRunId: string
    side: 'original' | 'candidate'
    candidate: number
    caseId?: string
    repeat?: number
    priorVersion?: string
    criteria: Pick<Check, 'expected' | 'match' | 'scoring' | 'trialMaterials'> & {
      presenceOnly?: string[]
      serviceChecks?: ReturnType<typeof import('./src/service-contract.ts').serviceChecks>
    }
    grading: GradingRecord
    verdict: Verdict
    postHocEvaluation: NonNullable<Comparison['postHocEvaluation']>
  }[]
  unmeasuredProbes?: (Comparison & { caseNo?: number })[]
  stopReason?: string
  stopReasonGrants?: string[]
  // The author's reason for locking this version. A draft's motivation
  // belongs to its attempt and can differ from the later trial decision.
  selectionRationale?: {
    at?: number
    decision?: import('./src/decision-contract.ts').Selection
    evidenceRefs?: import('./src/material-groups.ts').OpinionEvidenceRef[]
    revision: number
    candidate: number
    reason: string
    reasonGrants?: string[]
  }
  resumable?: boolean
  elapsedMs?: number
  resumedAt?: number
  deadlineAt?: number
  /** The author's working draft, independent of any trial target or final choice. */
  editingAttempt?: number
  selectedAttempt?: number
  attempts?: Attempt[]
  question?: string
  questionId?: string
  packageLookup?: import('./src/project-contract.ts').PackageLookup
  replyMode?: 'message' | 'revision'
  nextAction?: import('./src/decision-contract.ts').NextAction
  conclusion?: string
  limitations?: string[]
  plannerMetrics?: PlannerMetrics
  usage?: CustomizationUsage
  actorUsage?: Pick<AnswerUsage, 'requests' | 'reportedRequests'> &
    Partial<Pick<AnswerUsage, 'input' | 'output'>> & { attempts: number; reportedAttempts: number }
  usageByWork?: Partial<Record<Work, NonNullable<Run['usage']>>>
}
