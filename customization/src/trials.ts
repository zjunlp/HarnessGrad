import { confirmed, outcome, refused, unresolvedItem, validationFailure, withToolValidation, type Gap } from './tool-operations.ts'
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { AcceptanceCase, Check, Comparison, FileTask, Run, TaskService } from '../contract.ts'
import { conditionTitle } from './acceptance-contract.ts'
import { isUngradedTrial } from './assessment-score.ts'
import { observe, type Progress } from './activity.ts'
import { AuthoringQuestion, authoringFeedback } from './review-session.ts'
import { checkBrowserMode, NeedsClarification, validateAuthoredCheck } from './checks.ts'
import {
  canCallModelDestination,
  canReceiveHistoricalSource,
  comparisonOutbound,
  developmentFilesRevoked,
  effectiveMaterialOutbound,
  isMaterialGroupRevokedLive,
  isSnapshotArchived,
  resolveComparisonSource,
} from './controls.ts'
import { taskBrowserStatus } from './environments/task-browser.ts'
import { currentGrading, prepareGrading, type GradingContext } from './evaluation/engine.ts'
import { scoringFileReferences } from './evaluation/file-references.ts'
import { bindScoring, fileChecks, specifiedCheck, validateScoringIntent } from './evaluation/plan.ts'
import { digest, taskInput } from './execution.ts'
import type { Engines } from './experiment.ts'
import { inputMaterials, type PriorMaterials } from './field/input-history.ts'
import { deliveryPaths, effectiveFileTask, hasFileReference } from './file-contract.ts'
import { checkFileContract, fileExamples, InvalidTaskInput } from './file-probes.ts'
import { publicFiles, validateFileTask } from './file-task.ts'
import { FileValidationError } from './file-validation.ts'
import { sameRules, sameExecution } from './knowledge-state.ts'
import { currentDisputes, evidenceResult } from './field/disputes.ts'
import { SubmissionIssue, type SessionInput } from './planner.ts'
import { answerFocus, probeRejection } from './probe-feedback.ts'
import { flattenProbeFiles, probeRequest } from './probe-request.ts'
import { reviewedCheck } from './protocol.ts'
import { caseKey, type Records } from './records.ts'
import { researchReference, reviewLibrary } from './research-review.ts'
import { OutboundBlockedError } from './research-client.ts'
import type { TrialScope } from './review-session.ts'
import { retainCitations, verifyCitations } from './trial-citations.ts'
import { needsDeliveryReview } from './review-policy.ts'
import { developmentAssignment, type DevelopmentCommission } from './public-cases.ts'
import { comparisonCaseId } from './opinions.ts'
import { mandatoryDevelopment, requiredTrialTask, type DevelopmentCaseRecord } from './material-groups.ts'
import { bindComparisonSample, primaryTrialInput, suppliedComparison, trialScope } from './sample-operations.ts'
import {
  hasServiceChecks,
  readServiceInput,
  serviceChecks,
  ServiceValidationError,
} from './service-contract.ts'
import type { DraftSource, GenerationProgress, IndependentDraft } from './task-draft.ts'
import { trialSignal } from './trial-control.ts'
import { scenarioCheck, scenarioProtocol } from './usage-scenarios.ts'

export type { IndependentDraft } from './task-draft.ts'

export type Request = Pick<SessionInput, 'model' | 'signal' | 'onUsage' | 'onMetrics' | 'beforeSend' | 'onWorkspaceActivity'>

export class CheckIssue extends Error {
  gap?: Gap
  constructor(message: string, gap?: Gap) {
    super(message)
    this.gap = gap
  }
  probeReview?: ReturnType<typeof probeRejection>
}
class ScoringIssue extends CheckIssue {
  grading?: Comparison['grading']
}

export interface DirectTrialSpec {
  prompt: string
  purpose?: string
  label?: string
  expected?: string
  exact?: boolean
  match?: 'exact' | 'rubric'
  scoring?: Check['scoring']
  inputs?: Record<string, string>
  outputs?: Record<string, string>
  deliverables?: string[]
  presenceOnly?: string[]
  reply?: FileTask['reply']
  evaluators?: FileTask['evaluators']
  encodings?: FileTask['encodings']
  actorView?: FileTask['actorView']
  outputMode?: FileTask['outputMode']
  environment?: string
  environmentRequirement?: FileTask['environmentRequirement']
  service?: TaskService
  fileTask?: Partial<FileTask>
  trialMaterials?: Check['trialMaterials']
  provenance?: Check['provenance']
  conditions?: string[]
  doubts?: string[]
  requirements?: string[]
  observeOnly?: boolean
  kind?: Comparison['kind']
  source?: Comparison['source']
  candidateOnly?: boolean
  originalOnly?: boolean
  materialGroupId?: string
  sourceRunId?: string
  reviewExchangeId?: string
  prior?: Check[]
  checkRoster?: boolean
}

export type VerifyPlan = (row: Comparison, prior?: Comparison['grading']) => Promise<Comparison>

type ProbeContext = TrialScope
type IndependentRequest = {
  context?: ProbeContext
  reviewDraft?: boolean
  observeOnly?: true
  purpose: string
  prior: Check[]
  draft: IndependentDraft
  requirements: string[]
  focus?: string[]
  check?: Check
  input?: IndependentDraft['input']
}

function key(c: Pick<Check, 'prompt' | 'fileTask'>) {
  return caseKey(c.prompt, c.fileTask)
}

function validateDraft(check: Check, prior: Check[], locked?: FileTask): Check {
  const environment = locked?.environment
  const { fileTask } = check
  try {
    if (fileTask?.environment !== environment) throw new CheckIssue('请保留用户指定的任务环境，不能新增、更换或移除。')
    if (!fileTask) {
      return validateAuthoredCheck(check, environment)
    }
    const examples = fileExamples(prior)
    return validateAuthoredCheck({ ...check, fileTask: checkFileContract(check, examples, false, locked) }, environment)
  } catch (error) {
    if (error instanceof SubmissionIssue) throw new CheckIssue(error.message)
    throw error
  }
}

function normalizeStringList(items?: string[]) {
  const cleaned = items?.map((s) => s.trim()).filter(Boolean)
  return cleaned?.length ? [...new Set(cleaned)] : undefined
}

export function hasObservedSide(row: Comparison, side: 'original' | 'candidate'): boolean {
  return Boolean((side === 'candidate' ? row.candidateVerdict : row.originalVerdict) || (row.observeOnly && row[side]))
}

export function parseDirectStringArray(value: unknown, field: string): string[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.some((v) => typeof v !== 'string' || !v.trim())) {
    throw new CheckIssue(field + ' 应为非空字符串数组。')
  }
  return value.map((v) => v.trim())
}

export function parseDirectProvenance(value: unknown): DirectTrialSpec['provenance'] {
  if (value === undefined) return undefined
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new CheckIssue('provenance 应为包含 source、url、materialId 或 note 的对象。')
  }
  const allowed = new Set(['source', 'url', 'materialId', 'note'])
  const obj = value as Record<string, unknown>
  if (Object.keys(obj).some((k) => !allowed.has(k) || (obj[k] !== undefined && typeof obj[k] !== 'string'))) {
    throw new CheckIssue('provenance 仅接受字符串字段 source、url、materialId、note。')
  }
  const cleaned = Object.fromEntries(
    Object.entries(obj)
      .filter(([, v]) => typeof v === 'string' && v.trim())
      .map(([k, v]) => [k, (v as string).trim()]),
  ) as NonNullable<DirectTrialSpec['provenance']>
  return Object.keys(cleaned).length ? cleaned : undefined
}

// Compare two trials that share the same caseKey(prompt, fileTask) so retries
// never silently swallow changed criteria, provenance, conditions, doubts, or mode.
export function trialSpecificationDifferences(existing: Comparison, next: Comparison): string[] {
  const diffs: string[] = []
  if (isUngradedTrial(existing) !== isUngradedTrial(next)) diffs.push('observeOnly')
  const before = effectiveFileTask(existing.check.fileTask)
  const after = effectiveFileTask(next.check.fileTask)
  const existingDeliverables = before ? deliveryPaths(before) : []
  const nextDeliverables = after ? deliveryPaths(after) : []
  if (!isDeepStrictEqual(existingDeliverables, nextDeliverables)) diffs.push('deliverables')
  for (const key of ['reply', 'outputMode', 'actorView'] as const) {
    if (before?.[key] !== after?.[key]) diffs.push(key)
  }
  if (!isDeepStrictEqual(before?.encodings ?? {}, after?.encodings ?? {})) diffs.push('encodings')
  if (!existing.observeOnly && !next.observeOnly) {
    if (!isDeepStrictEqual(new Set(existing.check.fileTask?.presenceOnly), new Set(next.check.fileTask?.presenceOnly)))
      diffs.push('presenceOnly')
    if (!isDeepStrictEqual(existing.check.expected, next.check.expected)) diffs.push('expected')
    if (existing.check.match !== next.check.match) diffs.push('match')
    if (!isDeepStrictEqual(existing.check.scoring ?? null, next.check.scoring ?? null)) diffs.push('scoring')
    if (!isDeepStrictEqual(existing.check.fileTask?.outputs ?? {}, next.check.fileTask?.outputs ?? {})) {
      diffs.push('outputs')
    }
    if (
      !isDeepStrictEqual(
        existing.check.fileTask?.evaluators ?? null,
        next.check.fileTask?.evaluators ?? null,
      )
    ) {
      diffs.push('evaluators')
    }
    if (
      !isDeepStrictEqual(
        existing.check.fileTask?.service ? serviceChecks(existing.check.fileTask.service) : undefined,
        next.check.fileTask?.service ? serviceChecks(next.check.fileTask.service) : undefined,
      )
    ) {
      diffs.push('serviceChecks')
    }
  }
  if (!isDeepStrictEqual(existing.check.requirements ?? [], next.check.requirements ?? [])) diffs.push('requirements')
  if (!isDeepStrictEqual(existing.check.trialMaterials, next.check.trialMaterials)) diffs.push('trialMaterials')
  if (!isDeepStrictEqual(existing.check.provenance ?? null, next.check.provenance ?? null)) {
    diffs.push('provenance')
  }
  if (!isDeepStrictEqual(existing.check.conditions ?? null, next.check.conditions ?? null)) {
    diffs.push('conditions')
  }
  if (!isDeepStrictEqual(existing.check.doubts ?? null, next.check.doubts ?? null)) {
    diffs.push('doubts')
  }
  return diffs
}

export interface BatchTrialResult<T> {
  batch: true
  count: number
  completed: number
  total: number
  interrupted: boolean
  failedAt?: number
  authoring?: unknown
  failedItemDispatched?: false
  execution?: string
  side?: 'original' | 'candidate'
  relatedExecutions?: string[]
  error?: string
  results: T[]
}

// Run a sequential batch of trials without losing completed prefix results when
// a later item fails validation or execution.
export async function runBatchTrials<T>(
  items: unknown[],
  runOne: (item: Record<string, unknown>, index: number) => Promise<T>,
  options?: {
    signal?: AbortSignal
    formatError?: (error: unknown) => string | { error: string; execution: string } | undefined
    verified?: (value: T) => boolean
  },
): Promise<BatchTrialResult<T>> {
  const results: T[] = []
  for (let i = 0; i < items.length; i++) {
    options?.signal?.throwIfAborted()
    const item = items[i]
    // A rejection of item N says nothing about the preceding N - 1 writes.
    // Only the owner can confirm those results against its saved trials.
    const failure = await withToolValidation(async () => {
      const target = 'cases/' + (i + 1)
      if (!item || typeof item !== 'object' || Array.isArray(item))
        return refused({ error: `第 ${i + 1} 项试验参数无效：每项必须是试验对象。` }, target, ['case'])
      try {
        const value = await runOne(item as Record<string, unknown>, i)
        if (value && typeof value === 'object' && 'error' in value && typeof value.error === 'string')
          return value as T & { error: string }
        results.push(value)
      } catch (error) {
        if (options?.signal?.aborted) throw error
        const formatted = options?.formatError?.(error)
        if (formatted === undefined) throw error
        if (typeof formatted !== 'string') return formatted
        const resolution = outcome(error)
        const detail = { error: formatted,
          ...(error instanceof AuthoringQuestion && formatted === error.message && { authoring: authoringFeedback(error) }) }
        if (resolution?.confirmed) return confirmed(detail, resolution.gap)
        return error instanceof CheckIssue || error instanceof SubmissionIssue
          ? validationFailure(detail, target, error instanceof CheckIssue ? error.gap : undefined)
          : { error: formatted }
      }
    })
    if (!failure) continue
    const stopped: BatchTrialResult<T> = {
      batch: true, count: results.length, completed: results.length, total: items.length,
      interrupted: true, failedAt: i + 1, error: failure.error, results,
      ...('authoring' in failure && { authoring: failure.authoring }),
      ...('execution' in failure && typeof failure.execution === 'string' && { execution: failure.execution }),
    }
    if (stopped.execution && 'side' in failure && (failure.side === 'original' || failure.side === 'candidate'))
      stopped.side = failure.side
    if (stopped.execution && 'relatedExecutions' in failure && Array.isArray(failure.relatedExecutions))
      stopped.relatedExecutions = failure.relatedExecutions
    const resolution = outcome(failure)
    const gap = resolution?.gap
    const verified = results.every(value => options?.verified?.(value))
    if (!resolution?.confirmed) {
      if (!gap) return verified ? unresolvedItem(stopped, item as Record<string, unknown>) : stopped
      if (!results.length) return refused(stopped, gap.target, gap.missing)
      stopped.failedItemDispatched = false
    }
    return verified ? confirmed(stopped, gap) : stopped
  }
  return {
    batch: true,
    count: results.length,
    completed: results.length,
    total: items.length,
    interrupted: false,
    results,
  }
}

// An association with a plan or list of conditions does not bind a grader.
// Only an actual criterion carrying that requirement can establish coverage.
function directReview(check: Check): NonNullable<Comparison['review']> {
  const covers = check.requirements?.filter(title => check.scoring?.criteria.some(c => c.requirement === title))
  return {
    status: 'accept',
    reason: '已核对试题格式与执行条件，未另行委托验题。',
    ...(check.trialMaterials?.evidenceIds && { sourceEvidenceIds: check.trialMaterials.evidenceIds }),
    ...(covers && { covers, independentCoverage: covers }),
  }
}

function validateFiles(task: FileTask) {
  try { validateFileTask(task) }
  catch (error) {
    if (error instanceof FileValidationError || error instanceof ServiceValidationError)
      throw new CheckIssue('文件清单、交付路径或服务配置无效。' + error.message)
    throw error
  }
}

// Only a scored case can supply operation checks. Both observation and
// delegated drafting receive just the simulated service's starting state.
function probeService(run: Run, service: TaskService | undefined, inputOnly: boolean) {
  if (service === undefined) return
  try {
    const value = inputOnly ? readServiceInput(service) : structuredClone(service)
    checkBrowserMode(value, !!requiredTrialTask(run)?.service?.browser, taskBrowserStatus().available)
    return value
  } catch (error) {
    if (error instanceof ServiceValidationError || error instanceof SubmissionIssue)
      throw new CheckIssue('service ' + error.message)
    throw error
  }
}

export function delegatedProbeInput(run: Run, prompt: string, fields: Partial<DirectTrialSpec>): IndependentDraft['input'] {
  const { inputs, encodings, deliverables, outputMode, presenceOnly, reply } = fields
  const service = probeService(run, fields.service, true)
  const environment = requiredTrialTask(run)?.environment
  if (!inputs && !deliverables && !outputMode && !presenceOnly && !service && !environment)
    return { prompt, ...(reply && { reply }) }
  const task = {
    inputs: inputs ?? {},
    ...(encodings && { encodings }),
    ...((deliverables || inputs) && { deliverables: deliverables ?? [] }),
    ...(outputMode && { outputMode }),
    ...(presenceOnly && { presenceOnly }),
    ...(reply && { reply }),
    ...(service && { service }),
    ...(environment && { environment }),
  }
  validateFiles({ ...task, outputs: {} })
  return { prompt, ...task }
}

// Build a reusable, unregistered case. A duplicate can be identified before
// binding a sample, validating a grading plan or dispatching an answer.
export function previewDirectComparison(
  run: Run, spec: DirectTrialSpec, parsed?: ReturnType<typeof probeRequest>,
): Comparison {
  const prompt = spec.prompt
  if (typeof prompt !== 'string' || !prompt.trim() || !prompt.isWellFormed() || prompt.includes('\0')) {
    throw new CheckIssue('请提供完整的任务输入 prompt。')
  }
  const kind = spec.kind ?? 'development'
  const source = spec.source ?? 'agent'
  const validation = kind === 'validation'
  const flat = flattenProbeFiles({ ...spec }, true)
  const { fields, mode } = parsed ?? probeRequest(run, flat, 'reject', validation)
  const observeOnly = mode === 'observe'
  const purpose = spec.purpose?.trim() || (observeOnly ? '观察实际作答' : '直接验证任务表现')
  const label = spec.label?.trim() || (observeOnly ? (validation ? '独立观察' : '公开观察（未评分）') : purpose)
  const requiredTask = requiredTrialTask(run)
  const expectedEnv = requiredTask?.environment
  const expectedEnvReq = requiredTask?.environmentRequirement
  const providedEnv = flat.environment
  if (providedEnv !== undefined && providedEnv !== expectedEnv) {
    throw new CheckIssue('请保留用户指定的任务环境，不能新增、更换或移除。')
  }
  if (flat.environmentRequirement !== undefined && flat.environmentRequirement !== expectedEnvReq)
    throw new CheckIssue('请保留用户指定的环境验收要求。')
  const service = probeService(run, fields.service, observeOnly)

  const { inputs = {}, outputs = {}, evaluators, presenceOnly } = fields
  const { deliverables, reply, outputMode } = fields
  const encodings = flat.encodings as FileTask['encodings']
  const actorView = flat.actorView as FileTask['actorView']
  let fileTask: FileTask | undefined
  if (Object.keys(inputs).length || Object.keys(outputs).length || deliverables?.length ||
      outputMode || service || expectedEnv || evaluators || encodings || reply === 'forbidden') {
    fileTask = structuredClone({
      inputs, outputs,
      ...(deliverables && { deliverables }),
      ...(outputMode && { outputMode }),
      ...(presenceOnly && { presenceOnly }),
      ...(reply && { reply }),
      ...(evaluators && { evaluators }),
      ...(encodings && { encodings }),
      ...(actorView && { actorView }),
      ...(expectedEnv && { environment: expectedEnv }),
      ...(!observeOnly && expectedEnvReq && { environmentRequirement: expectedEnvReq }),
      ...(service && { service }),
    })
  }
  if (observeOnly && fileTask) validateFiles(fileTask)

  const dailyTarget = validation
    ? run.acceptance?.conditions.find((c) => c.dailyRequest === prompt)?.dailyRequest
    : undefined
  const protocol = scenarioProtocol(run, dailyTarget)
  const provenance = spec.provenance && Object.values(spec.provenance).some((v) => typeof v === 'string' && v.trim())
    ? { ...spec.provenance }
    : undefined
  const conditions = normalizeStringList(spec.conditions)
  const doubts = normalizeStringList(spec.doubts)

  const inputSource: Check['inputSource'] = source === 'user' ? 'user' : 'agent'
  const common = {
    purpose, inputSource,
    ...(fileTask?.service && { serviceSource: inputSource }),
    ...(protocol && { protocol }),
    ...(spec.trialMaterials && { trialMaterials: spec.trialMaterials }),
    ...(provenance && { provenance }),
    ...(conditions && { conditions }),
    ...(doubts && { doubts }),
  }
  const identity = {
    kind, source,
    ...(spec.candidateOnly && { candidateOnly: true }),
    ...(spec.originalOnly && { originalOnly: true }),
    ...(spec.materialGroupId && { materialGroupId: spec.materialGroupId }),
    ...(spec.sourceRunId && { sourceRunId: spec.sourceRunId }),
    ...(spec.reviewExchangeId && { reviewExchangeId: spec.reviewExchangeId }),
  }
  if (observeOnly) {
    if (spec.trialMaterials?.criterionEvidence) throw new CheckIssue('纯观察没有判项，请在补判时提交判项引用。')
    const check = scenarioCheck(run, {
      ...common, label, prompt, expected: '', match: 'rubric', ...(fileTask && { fileTask }),
    }, validation)
    return { ...identity, observeOnly: true, check }
  }

  let scoring = fields.scoring
  if (fileTask) {
    if (scoring) {
      const resolved = scoringFileReferences(fileTask, scoring)
      fileTask = resolved.files
      scoring = resolved.scoring
    }
    validateFiles(fileTask)
  }
  if (!fields.expected && !scoring && !hasFileReference(fileTask))
    throw new CheckIssue('请提供正文、文件或操作检查依据，或设 observeOnly=true 仅观察。')
  const defined = specifiedCheck(prompt, fields.expected ?? '', fields.exact ?? fields.match === 'exact', label, fileTask, scoring)
  if (defined.scoring) defined.scoring = bindScoring(defined)
  const requirements = normalizeStringList(spec.requirements)
  // A directly authored plan may contain both bound and additional checks.
  // Keep the latter active without attributing them to a listed condition.
  const additional = defined.scoring?.criteria.filter(c => requirements?.length && !requirements.includes(c.requirement))
  if (additional?.length) defined.originalRequirements = Object.fromEntries(additional.map(c => [c.id, c.requirement]))
  const check = scenarioCheck(run, {
    ...defined, ...common,
    ...(requirements && { requirements }),
  }, validation)
  verifyCitations(check)
  return { ...identity, check, ...(validation && { review: directReview(check) }) }
}

function checkRoster(check: Check, prior: Check[]) {
  const identity = key(check)
  if (prior.some((other) => other.prompt === check.prompt && identity === key(other))) {
    throw new CheckIssue('当前题单中已有相同输入。请使用原记录或复答，避免重复登记。')
  }
}

export async function createDirectComparison(
  run: Run, spec: DirectTrialSpec, verifyPlan?: VerifyPlan, preview = previewDirectComparison(run, spec),
): Promise<Comparison> {
  if (spec.checkRoster) checkRoster(preview.check, spec.prior ?? [])
  const row = { ...preview }
  const purpose = spec.purpose?.trim()
  if (purpose && purpose !== row.check.purpose) {
    row.check = { ...row.check, purpose, ...(!row.observeOnly && !spec.label?.trim() && { label: purpose }) }
  }
  const verified = !row.observeOnly && verifyPlan ? await verifyPlan(row) : row
  return bindComparisonSample(verified, { scored: !verified.observeOnly })
}

export function replayable(row: Comparison): Comparison | undefined {
  // The public task owns its replay slot. A review-only control must not
  // duplicate that input on the next delivery or component comparison.
  if (row.historyOf || isUngradedTrial(row)) return
  if (row.kind === 'validation' && !row.original && !row.candidate && !row.originalVerdict && !row.candidateVerdict)
    return
  return row
}

// Preserve its visibility and copy only the reviewed task, never its answers.
export function contrastRows(
  previous: DevelopmentCommission & Partial<Pick<Run, 'id' | 'restoreContinuity' | 'comparisons' | 'acceptance' | 'variant'>>,
  records?: Records,
): Comparison[] {
  return (previous.comparisons ?? []).flatMap(c => {
    const specified = developmentAssignment(previous, c)
    if (!specified && !c.original && !c.candidate) return []
    const src = resolveComparisonSource(previous, c, records)
    if (!src.usable) return []
    const row = specified ? c : replayable(c)
    if (!row) return []
    const materialGroupId = c.materialGroupId ?? src.groupId
    const sourceRunId = (records ? src.sourceRunId : c.sourceRunId || src.sourceRunId) || previous.id
    const preservedCaseId = comparisonCaseId(c)
    const next: Comparison = {
      ...(preservedCaseId && { caseId: preservedCaseId }),
      kind: row.kind === 'development' ? 'ablation' : row.kind,
      check: row.check,
      review: row.review,
      source: 'history' as const,
      ...(c.sample && { sample: { ...c.sample } }),
      ...(materialGroupId && { materialGroupId }),
      ...(sourceRunId && { sourceRunId }),
    }
    return [
      bindComparisonSample(next, {
        id: preservedCaseId,
        groupId: materialGroupId,
        scored: !isUngradedTrial(row),
      }),
    ]
  })
}

// Prior examples may inform the author. They are not added to the new
// commission's roster or bound to the new version's execution environment.
export function historicalRows(run: Run, previous: Run | undefined, records: Records): Pick<Comparison, 'check'>[] {
  if (!previous || previous.id !== run.parentId || run.trialMode === 'observe' ||
      !run.trialId || !mandatoryDevelopment(run) || !sameExecution(previous, run) ||
      !sameRules(previous, run, previous.selectedAttempt ?? 0, undefined, records)) return []
  const currentInputs = new Set([caseKey(run.trial ?? '', run.fileTask),
    ...(run.developmentCases ?? []).map(entry => key(entry.case))])
  const disputes = currentDisputes(previous)
  return (previous.comparisons ?? []).flatMap((c, index) => {
    if (c.review && c.review.status !== 'accept') return []
    if (c.kind !== 'regression' && !(c.kind === 'development' && c.source === 'user')) return []
    const preservedCaseId = comparisonCaseId(c)
    if (!preservedCaseId || preservedCaseId === run.trialId || currentInputs.has(key(c.check))) return []
    const materialGroupId = c.materialGroupId
    if (materialGroupId !== 'development-inputs') return []
    const sourceRunId = c.kind === 'regression' ? c.sourceRunId : previous.id
    if (!sourceRunId) return []
    const origin = sourceRunId === previous.id ? previous : records.get(sourceRunId, run.projectId)
    if (!origin || origin.trialId !== preservedCaseId || !mandatoryDevelopment(origin) ||
        origin.trial !== c.check.prompt || !sameExecution(origin, run) ||
        !isDeepStrictEqual(
          effectiveFileTask(scenarioCheck(origin, { ...c.check, fileTask: origin.fileTask }).fileTask),
          effectiveFileTask(c.check.fileTask),
        )) return []
    const originals = origin.comparisons?.filter(row => row.kind === 'development' &&
      comparisonCaseId(row) === preservedCaseId && row.materialGroupId === materialGroupId)
    if (originals?.length !== 1 || !isDeepStrictEqual(originals[0].check, c.check)) return []
    if (!(['candidate', 'original'] as const).some(side => {
      const result = evidenceResult(previous, { comparison: index + 1, side }, disputes)
      return result === 'pass' || result === 'fail'
    })) return []
    const src = resolveComparisonSource(previous, c, records)
    if (!canReceiveHistoricalSource(run, src, records)) return []
    const row = replayable(c)
    return row ? [{ check: row.check }] : []
  })
}

export function trials(
  run: Run,
  previous: Run | undefined,
  records: Records,
  engines: Engines,
  source: Request,
  report: Progress,
  gradingFor?: (row: Comparison) => GradingContext,
) {
  // One factory serves both authoring and independent review. Resolve the
  // signal inside the operation rather than when the session was created.
  const request = {
    ...source,
    get signal() {
      return trialSignal(source.signal)
    },
  }
  const projectId = run.projectId ?? run.id
  const deliveryReview = !!engines.acceptanceSession && needsDeliveryReview(run)

  const inputs = async (validation: boolean, ids?: string[], context?: ProbeContext, locked = requiredTask) => {
    const library = ids?.length ? reviewLibrary(request.signal, engines.session) : undefined
    const files = context?.trialMaterials?.files
    const grants = files?.flatMap(f => f.developmentFiles ?? [])
    const research = await researchReference(run, request.signal, validation, ids, library, records, files)
    const scope = ids?.length ? { ...context, trialMaterials: { ...context?.trialMaterials, evidenceIds: ids } } : context
    const reference = [run.reference, research].filter(Boolean).join('\n\n') || undefined
    return { ...request, goal: run.goal, reference, userReference: run.reference ?? '',
      ...(grants?.length && { beforeSend() {
        if (developmentFilesRevoked(run, grants, records)) throw new CheckIssue('已选输入的授权已变更。')
        for (const { groupId } of grants) {
          const access = canCallModelDestination(request.model.baseUrl, effectiveMaterialOutbound(run, groupId, records))
          if (!access.allowed) throw new CheckIssue(access.reason)
        }
        request.beforeSend?.()
      } }),
      ...(locked?.environment && { taskEnvironment: { environment: locked.environment, environmentRequirement: locked.environmentRequirement } }),
      ...(scope && { scope }),
      ...(research && { research }), ...(library?.size && { reviewLibrary: library }) }
  }

  let priorMaterials: PriorMaterials | undefined
  function recordPriorMaterials(row: Comparison) {
    if (!deliveryReview || row.kind !== 'validation' || row.source === 'history') return
    const material = inputMaterials(row.check.fileTask)
    if (!material) return
    priorMaterials ??= records.priorMaterials(projectId, run.id)
    const priorUse = priorMaterials.get(material)
    if (priorUse) row.priorFileUse = priorUse
    const uses = priorMaterials.priorInputs(row.check.fileTask!)
    if (uses.length) row.priorInputUse = Object.fromEntries(uses)
  }

  const requiredTask = requiredTrialTask(run)
  const sameEnvironment = (check: Check) =>
    check.fileTask?.environment === requiredTask?.environment &&
    check.fileTask?.environmentRequirement === requiredTask?.environmentRequirement

  let trialFeedback: string | undefined

  const requirementAliases = (check: Check) => {
    const aliases = new Map(run.acceptance?.conditions.map((c) => [c.id, conditionTitle(c)]))
    for (const rule of check.protocol?.requirements ?? [])
      if (!aliases.has(rule.id)) aliases.set(rule.id, rule.quote + '（' + rule.comparison + '）')
    return aliases
  }

  const beforeModelCallFor = (row: Comparison) => () => {
    const liveRun = records.get(run.id) ?? run
    if (isSnapshotArchived(liveRun)) {
      throw new Error('该记录来自历史快照归档，已暂停模型调用。')
    }
    const perm = canCallModelDestination(request.model.baseUrl, comparisonOutbound(run, row, records))
    if (!perm.allowed) throw new OutboundBlockedError(perm.reason)
    request.beforeSend?.()
  }

  const verifyPlan: VerifyPlan = async (row: Comparison, prior?: Comparison['grading']) => {
    const { check, review } = row
    verifyCitations(check)
    if (
      !check.scoring &&
      !review?.controls?.length &&
      !review?.pendingEvidence?.length &&
      !review?.origins?.some((origin) => origin.delivery)
    )
      return row
    try {
      if (check.scoring) check.scoring = bindScoring(check, review, requirementAliases(check))
    } catch (error) {
      if (error instanceof SubmissionIssue) throw new ScoringIssue(error.message)
      throw error
    }
    comparisonOutbound(run, row, records)
    const beforeSend = beforeModelCallFor(row)
    const record = await observe(report, { work: 'grading' }, '用检查样例验证评分方案', () =>
      prepareGrading(
        row,
        gradingFor?.(row) ?? { ...request, grade: engines.grade, gradingProgress: report, beforeModelCall: beforeSend, beforeSend },
        prior,
      ),
    )
    if (record.status !== 'validated') {
      const reason = record.reason ?? '评分方案未通过检查。'
      report('评分方案核对未通过，已停止该项试用。')
      if (row.source === 'user' && check.scoring) {
        if (row.kind === 'development') run.rejectedGrading = record
        throw new Error(
          row.kind === 'validation' ? '用户提供的验收评分方案未能通过检查，请核对方案和运行环境。' : reason,
        )
      }
      const error = new ScoringIssue(reason)
      error.grading = record
      throw error
    }
    if (row.kind === 'development' && row.source === 'user') delete run.rejectedGrading
    return row
  }

  function recordedInput(check: Check) {
    return (
      records.previouslyChecked(projectId, check.prompt, check.fileTask) ||
      records.usedForDevelopment(projectId, check.prompt, check.fileTask)
    )
  }

  const directProbe = async (spec: DirectTrialSpec, preview?: Comparison): Promise<Comparison> => {
    request.signal.throwIfAborted()
    const row = await createDirectComparison(
      run,
      { ...spec, checkRoster: spec.checkRoster ?? true },
      verifyPlan, preview,
    )
    if (row.kind === 'validation' && row.source === 'agent' && recordedInput(row.check)) {
      row.source = 'history'
    }
    recordPriorMaterials(row)
    return row
  }

  // A supplied case can lock an input without supplying a grader. Derive
  // only the missing answer contract, never a second prompt or new fixture.
  const suppliedTrial = async (
    item: AcceptanceCase,
    { label, id, groupId, evidenceIds, purpose }: {
      label?: string; id?: string; groupId: string; evidenceIds?: string[]; purpose?: string
    },
  ) => {
    validateScoringIntent(item)
    const { row, needsCriteria } = suppliedComparison(run, item, { id, groupId, label, phase: 'development' })
    const fixed = row.check
    const { prompt, protocol } = fixed
    if (needsCriteria) {
      const files = fixed.fileTask
      comparisonOutbound(run, row, records)
      const resumeInput = {
        prompt,
        ...(files && {
          inputs: files.inputs, deliverables: deliveryPaths(files),
          ...(files.encodings && { encodings: files.encodings }),
          ...(files.reply && { reply: files.reply }),
          ...(files.actorView && { actorView: files.actorView }),
          ...(files.outputMode && { outputMode: files.outputMode }),
          ...(files.service && { service: files.service }),
          ...(files.presenceOnly?.length && { presenceOnly: files.presenceOnly }),
        }),
      }
      const proposed = await observe(report, { work: 'authoring' }, '根据已给的输入推导核对依据', async () =>
        engines.createTask({
          ...(await inputs(false, evidenceIds, undefined, files)),
          beforeSend: beforeModelCallFor(row),
          ...(protocol && { protocol }),
          previous: [], ...(files && { files: [] }), resumeInput: structuredClone(resumeInput),
          purpose: purpose ?? '按给定的日常输入和交付约定核对结果',
          ...(trialFeedback && { answerFeedback: trialFeedback }),
        }),
      )
      const check = scenarioCheck(run, {
        ...validateAuthoredCheck(proposed, files?.environment),
        ...(protocol && { protocol }),
      })
      if (check.prompt !== prompt || taskInput(check) !== taskInput(fixed) ||
          !isDeepStrictEqual(
            publicFiles({ ...check, fileTask: effectiveFileTask(check.fileTask) }),
            publicFiles({ ...fixed, fileTask: effectiveFileTask(files) }),
          ) ||
          files?.presenceOnly?.some(path => !check.fileTask?.presenceOnly?.includes(path)))
        throw new CheckIssue('推导判据不能改动已指定的题面、输入、交付约定或核对范围。')
      row.check = {
        ...check, inputSource: 'user', ...(label && { label }),
        ...(files?.service && { serviceSource: 'user' }),
      }
    }
    if (evidenceIds?.length) {
      if (!needsCriteria) await researchReference(run, request.signal, false, evidenceIds, undefined, records)
      row.check.trialMaterials = { ...row.check.trialMaterials, evidenceIds }
    }
    if (!isUngradedTrial(row)) await verifyPlan(row)
    if (needsCriteria) row.sample!.delegated = true
    return row
  }

  const makeTrial = async (evidenceIds?: string[], purpose?: string): Promise<Comparison> => {
    const { trial, expected } = run
    if (trial && !expected?.trim() && !run.fileTask && !run.scoring) validateScoringIntent(run)
    const protocol = scenarioProtocol(run)
    const primary = primaryTrialInput(run)
    if (primary && (expected?.trim() || run.fileTask || run.scoring || run.trialMode === 'observe')) {
      if (protocol) run.protocol = protocol
      const row = await suppliedTrial(
        primary,
        { id: run.trialId, groupId: 'development-inputs', evidenceIds, purpose },
      )
      const { check } = row
      const files = check.fileTask
      const scope = trialScope(row)
      const references = fileChecks(check, check.scoring).map(method => method.path)
      run.criteria = scope.mode === 'observe' ? ['只展示实际输出，未委托判分'] : [
        ...new Set(check.scoring?.criteria.map(c => c.requirement)),
        ...(!check.scoring && !files ? ['按给定期望检查试用结果'] : []),
        ...(files?.environment ? ['按指定任务环境中各组件的实际执行结果核对'] : []),
        ...(hasServiceChecks(files?.service) ? ['按完整记录核对要求和禁止的服务操作'] : []),
        ...(references.length ? ['核对参考文件 ' + references.join('、')] : []),
        ...(scope.presenceOnly?.length ? ['仅核对是否交付 ' + scope.presenceOnly.join('、')] : []),
        ...(scope.unchecked?.length ? ['尚未单独核对内容 ' + scope.unchecked.join('、')] : []),
      ]
      return row
    }

    // Prompt or criteria omitted: explicitly delegated authoring via designChecks, then direct format/script validation.
    const result = await observe(report, { work: 'authoring' }, '设计公开试用及核对方法', async () =>
      engines.designChecks({
        ...(await inputs(false, evidenceIds)),
        reference: run.reference,
        trial,
        ...(protocol && { usage: protocol }),
        expected,
        exact: run.exact,
        developmentOnly: true,
        ...(purpose && { purpose }),
        ...(trialFeedback && { feedback: trialFeedback }),
      }),
    )
    if (!sameEnvironment(result.development)) {
      throw new CheckIssue('公开试用只能使用用户指定的任务环境。')
    }
    const fixture = result.development.fileTask
    if (trial && !run.fileTask && fixture && (Object.keys(fixture.inputs).length || fixture.service))
      throw new CheckIssue('用户固定的具体样本不能另加输入文件或服务。')
    if ((trial ?? protocol?.dailyRequest) && result.development.prompt !== (trial ?? protocol?.dailyRequest))
      throw new CheckIssue('推导判据不能改动已指定的题面。')
    const check: Check = {
      ...result.development,
      ...(evidenceIds?.length && { trialMaterials: { ...result.development.trialMaterials, evidenceIds } }),
      inputSource: trial ? 'user' : 'agent',
      ...(result.development.fileTask?.service && { serviceSource: run.fileTask?.service ? 'user' : 'agent' }),
      ...((protocol || result.protocol) && {
        protocol: scenarioProtocol(run, protocol?.dailyRequest, result.protocol),
      }),
    }
    const row = await verifyPlan({
      kind: 'development',
      source: expected || run.fileTask || run.scoring ? 'user' : 'agent',
      check: scenarioCheck(run, check),
      materialGroupId: 'development-inputs',
      ...(run.trialId && { caseId: run.trialId }),
    })
    bindComparisonSample(row, { id: run.trialId, groupId: 'development-inputs', scored: !row.observeOnly })
    if (row.check.protocol && !run.interpretation?.requirements) run.protocol = row.check.protocol
    row.sample!.delegated = true
    if (result.criteria.length) run.criteria = result.criteria
    return row
  }

  // Only a fixed replay lacks a lead agent to resolve the writer's question.
  // Keep it tied to the input the user can actually edit, even in a batch.
  const caseIssue = (id?: string) => (error: unknown): never => {
    if (run.reuseSkill && error instanceof AuthoringQuestion)
      throw new NeedsClarification((id ? '案例「' + id + '」' : '主试用') + '：' + error.message)
    throw error
  }

  const developmentExtras = async (
    selected?: ReadonlySet<DevelopmentCaseRecord>,
  ): Promise<Comparison[]> => {
    const extras = run.developmentCases ?? []
    if (!extras.length) return []
    const rows: Comparison[] = []
    for (const [idx, entry] of extras.entries()) {
      if (selected ? !selected.has(entry) : !mandatoryDevelopment(run, entry)) continue
      const live = records.get(run.id) ?? run
      if (isMaterialGroupRevokedLive(live, entry.groupId, records)) continue
      const item = entry.case
      const row = await suppliedTrial(item, {
        label: '研发补充案例 ' + (idx + 1), id: entry.id, groupId: entry.groupId,
      }).catch(caseIssue(entry.id))
      comparisonOutbound(run, row, records)
      rows.push(row)
    }
    return rows
  }

  const trial = async (evidenceIds?: string[], purpose?: string) => {
    try {
      return await makeTrial(evidenceIds, purpose).catch(caseIssue(run.trialId))
    } catch (error) {
      if (error instanceof CheckIssue || error instanceof SubmissionIssue) {
        // The task writer ended without returning a trial to the executor.
        // A new submission may revise the rejected design using this feedback.
        trialFeedback = error.message
        confirmed(error, { target: 'trial', missing: [trialFeedback] })
      }
      throw error
    }
  }

  const generateCheck = async (
    purpose: string,
    prior: Check[],
    {
      validation = true,
      evidenceIds,
      focus,
      context,
      ...progress
    }: GenerationProgress & { validation?: boolean; feedback?: string; evidenceIds?: string[]; focus?: string[]; context?: ProbeContext } = {},
  ) => {
    const examples = prior.filter(sameEnvironment)
    const browserRequired = !!requiredTask?.service?.browser
    const environment = requiredTask?.environment
    if (progress.resumeInput?.environment !== undefined && progress.resumeInput.environment !== environment)
      throw new InvalidTaskInput('已保存的输入与用户指定的任务环境不符。')
    const daily = validation
      ? run.acceptance?.conditions.find((c) => c.dailyRequest && focus?.includes(conditionTitle(c)))?.dailyRequest
      : undefined
    const protocol = scenarioProtocol(run, daily)
    const check = await observe(
      report,
      { work: 'authoring' },
      validation ? '生成独立验收任务' : '生成补充试用',
      async () =>
        engines.createTask({
          ...(await inputs(validation, evidenceIds, context)),
          ...(protocol && { protocol }),
          reusableScoring: (run.comparisons ?? []).findLast(
            (c) =>
              c.kind === (validation ? 'validation' : 'development') &&
              c.source === 'agent' &&
              c.grading?.status === 'validated' &&
              !!c.check.scoring,
          )?.check.scoring,
          ...progress,
          purpose,
          previous: examples.filter(c => !c.fileTask).map(c => c.prompt),
          ...((environment || progress.resumeInput?.inputs || progress.resumeInput?.service || (!progress.resumeInput && examples.some(c => c.fileTask))) && { files: fileExamples(examples) }),
        }),
    )
    if (check.fileTask?.service) checkBrowserMode(check.fileTask.service, browserRequired || !!progress.resumeInput?.service?.browser)
    if (!sameEnvironment(check))
      throw new InvalidTaskInput('请保留用户指定的任务环境，不能新增、更换或移除。')
    return check
  }

  // A delegated draft can be reviewed before dispatch. Directly authored
  // checks use checkIndependent's direct path and do not enter this flow.
  const prepare = async (
    { purpose, prior, draft, check: submitted, input, requirements, focus, context, reviewDraft }: IndependentRequest,
    kind: 'validation' | 'development',
  ): Promise<Comparison> => {
    request.signal.throwIfAborted()
    const validation = kind === 'validation'
    const label = validation ? '独立验收' : '补测'
    // The reviewer sees previous prompts and files. Bind a correction to
    // those materials even after its draft is replaced or promoted to a row.
    const sources: DraftSource[] = validation ? [{ groupId: 'development-inputs' }] : []
    if (validation) {
      const previous = new Set(prior)
      for (const row of [...(run.comparisons ?? []), ...(run.unmeasuredProbes ?? [])]) {
        if (!previous.has(row.check) || !row.materialGroupId) continue
        if (!sources.some(s => s.groupId === row.materialGroupId && s.sourceRunId === row.sourceRunId))
          sources.push({ groupId: row.materialGroupId, sourceRunId: row.sourceRunId })
      }
    }
    const contextDigest = createHash('sha256')
      .update(
        JSON.stringify([
          run.goal,
          run.reference,
          (await inputs(validation, draft.evidenceIds, context)).reference,
          purpose,
          requiredTask,
          scenarioProtocol(run),
          run.usageScenarios,
          run.dailyRequest,
          run.executionEnvironment,
          requirements,
          focus,
          reviewDraft,
          context,
          sources,
        ]),
      )
      .digest('hex')
    if (draft.contextDigest && draft.contextDigest !== contextDigest) {
      delete draft.input
      delete draft.answerFocus
      delete draft.check
      delete draft.issue
      delete draft.reviewed
      delete draft.reviewAttempt
      delete draft.scoringFailure
    }
    draft.contextDigest = contextDigest
    if (validation) draft.sources = sources
    const newInput = input && (!draft.input || digest(input) !== digest(draft.input))
    if (newInput) {
      draft.input = input
      delete draft.answerFocus
      delete draft.check
      delete draft.issue
      delete draft.reviewed
      delete draft.reviewAttempt
      delete draft.scoringFailure
    }
    if (submitted) {
      draft.check = submitted
      delete draft.answerFocus
      delete draft.input
      delete draft.issue
    }
    draft.stage = draft.check ? 'review' : draft.input ? 'answer' : 'input'
    let rejectedReview: Awaited<ReturnType<Engines['reviewTask']>> | undefined
    try {
      if (!draft.check) {
        const progress = newInput
          ? '已收到指定输入，正在推导判据'
          : draft.input
            ? '沿用已保存的输入，继续推导判据'
            : '正在设计新输入'
        report(label + progress)
        const check = await generateCheck(purpose, prior, {
          validation,
          context,
          evidenceIds: draft.evidenceIds,
          requirements,
          focus,
          feedback: draft.input ? undefined : draft.issue,
          resumeInput: draft.input,
          answerFeedback: draft.input && draft.issue,
          answerFocus: !newInput && draft.input ? draft.answerFocus : undefined,
          onInput(material) {
            request.signal.throwIfAborted()
            draft.input = material
            draft.stage = 'answer'
            delete draft.issue
            report(label + '输入已保存，等待推导判据')
          },
        })
        request.signal.throwIfAborted()
        draft.check = check
        draft.stage = 'review'
        delete draft.answerFocus
        delete draft.issue
      }
      const validated = validateDraft(draft.check, prior.filter(sameEnvironment), requiredTask)
      const protocol =
        validated.protocol ??
        scenarioProtocol(
          run,
          validation
            ? run.acceptance?.conditions.find((c) => c.dailyRequest === validated.prompt)?.dailyRequest
            : undefined,
        )
      let check = scenarioCheck(run, { ...validated, ...(protocol && { protocol }), ...context }, validation)
      if (draft.evidenceIds?.length || validated.trialMaterials)
        check.trialMaterials = { ...check.trialMaterials, ...validated.trialMaterials,
          ...(draft.evidenceIds?.length && { evidenceIds: draft.evidenceIds }) }
      draft.check = check
      checkRoster(check, prior)
      let review: Comparison['review']
      if (reviewDraft) {
        const fixedRequirements = run.acceptance?.conditions
          .filter((c) => c.verification === 'fixed')
          .map((c) => requirements.indexOf(conditionTitle(c)) + 1)
          .filter((n) => n > 0)
        const base = await inputs(validation, draft.evidenceIds, context)
        const files = prior.some((c) => c.fileTask) ? fileExamples(prior) : undefined
        const reviewResult = await observe(report, { work: 'review' }, '核对生成题稿与覆盖范围', () =>
          engines.reviewTask({
            ...base,
            check,
            kind,
            userProvided: false,
            previous: prior.filter(c => !c.fileTask).map(c => c.prompt),
            ...(files?.length && { files }),
            requirements,
            ...(fixedRequirements?.length && { fixedRequirements }),
            ...(focus?.length && { focusRequirements: focus.map((t) => requirements.indexOf(t) + 1).filter((n) => n > 0) }),
          }),
        )
        if (reviewResult.status !== 'accept' && reviewResult.status !== 'overlap') {
          rejectedReview = reviewResult
          if (reviewResult.status === 'clarify')
            throw new AuthoringQuestion(reviewResult.question ?? reviewResult.reason, {
              check, reason: reviewResult.reason, issues: reviewResult.issues,
            })
          throw new CheckIssue(reviewResult.reason)
        }
        const reviewed = reviewedCheck(check, reviewResult, false)
        retainCitations(check, reviewed)
        check = reviewed
        review = {
          ...reviewResult,
          ...(draft.evidenceIds && { sourceEvidenceIds: [...draft.evidenceIds] }),
        }
      }
      if (validation && !review) {
        if (focus?.length) check.requirements = [...focus]
        review = directReview(check)
      }
      // The grading version includes the entire Check. Add the origin and
      // caveats before preparing controls so the frozen plan stays reusable.
      const row: Comparison = {
        kind,
        source: validation && recordedInput(check) ? 'history' : 'agent',
        check,
        ...(review && { review }),
      }
      if (draft.reviewed?.grading && currentGrading({ ...row, grading: draft.reviewed.grading }, gradingFor?.(row) ?? request)) {
        row.grading = draft.reviewed.grading
      }
      const verified = await verifyPlan(row, draft.scoringFailure?.grading ?? draft.reviewed?.grading)
      bindComparisonSample(verified, {
        groupId: verified.materialGroupId,
        scored: !verified.observeOnly,
      })
      verified.sample!.delegated = true
      recordPriorMaterials(verified)
      delete draft.issue
      delete draft.scoringFailure
      return verified
    } catch (error) {
      request.signal.throwIfAborted()
      if (error instanceof ScoringIssue && draft.check) {
        draft.issue = error.message
        draft.scoringFailure = { reason: error.message, grading: error.grading }
        report(label + '评分方案待修正，已保留输入与参考。')
      } else if (error instanceof AuthoringQuestion) {
        draft.issue = error.message
        error.draft ??= draft.check ?? draft.input
        report(label + '有待核对的问题，已保留原稿交回委托方。')
      } else if (error instanceof SubmissionIssue && !(error instanceof InvalidTaskInput)) {
        draft.issue = error.message
        report(label + '提交未完成，已保留可继续的步骤')
      } else if (
        error instanceof CheckIssue ||
        error instanceof InvalidTaskInput
      ) {
        draft.issue = error.message
        const savedInput = draft.input ?? (error instanceof InvalidTaskInput ? error.input : undefined)
        ;(draft.rejected ??= []).push({
          stage: draft.stage,
          reason: draft.issue,
          ...(draft.sources && { sources: draft.sources }),
          ...(rejectedReview?.issues?.length && { issues: rejectedReview.issues }),
          ...(draft.check ? { check: draft.check } : { input: savedInput }),
        })
        if (savedInput && rejectedReview?.revise === 'answer') {
          draft.input = savedInput
          draft.answerFocus = answerFocus(rejectedReview.issues ?? [])
          draft.stage = 'answer'
        } else {
          delete draft.input
          delete draft.answerFocus
          draft.stage = 'input'
        }
        delete draft.check
        delete draft.review
        delete draft.reviewed
        delete draft.reviewAttempt
        delete draft.scoringFailure
        report(label + '题稿未通过格式或评分核验，已保留未计分的记录')
      }
      if ((error instanceof CheckIssue || error instanceof SubmissionIssue) && draft.issue === error.message)
        confirmed(error, { target: draft.stage, missing: [draft.issue] })
      throw error
    }
  }

  const checkIndependent = async (args: IndependentRequest): Promise<Comparison> => {
    request.signal.throwIfAborted()
    if (args.observeOnly) {
      const { input } = args
      if (!input || args.check) {
        throw new CheckIssue('仅观察需要明确的合成输入。')
      }
      const row = await directProbe({
        ...input,
        ...args.context,
        purpose: args.purpose,
        observeOnly: true,
        kind: 'validation',
        source: 'agent',
        prior: args.prior,
        checkRoster: true,
      })
      return row
    }
    // A completed Check already contains display summaries and an inferred match.
    // Keep its bound definition intact on retries, including optional replies.
    if (args.check) {
      const priorGrading = args.draft.scoringFailure?.grading ?? args.draft.reviewed?.grading
      try {
        const check = validateAuthoredCheck(structuredClone(args.check), requiredTask?.environment)
        if (!sameEnvironment(check)) throw new CheckIssue('请保留用户指定的任务环境。')
        if (check.fileTask?.service) checkBrowserMode(check.fileTask.service, !!requiredTask?.service?.browser)
        checkRoster(check, args.prior)
        const row = await verifyPlan({ check, kind: 'validation', source: 'agent', review: directReview(check) }, priorGrading)
        if (row.kind === 'validation' && row.source === 'agent' && recordedInput(row.check)) {
          row.source = 'history'
        }
        recordPriorMaterials(row)
        if (args.draft.evidenceIds && row.review) {
          row.review.sourceEvidenceIds = [...args.draft.evidenceIds]
        }
        args.draft.check = row.check
        args.draft.stage = 'review'
        delete args.draft.issue
        delete args.draft.scoringFailure
        return row
      } catch (error) {
        if (error instanceof ScoringIssue) {
          args.draft.check = args.check
          args.draft.stage = 'review'
          args.draft.issue = error.message
          args.draft.scoringFailure = { reason: error.message, grading: error.grading }
        }
        throw error
      }
    }
    return prepare(args, 'validation')
  }

  const probe = async (
    purpose: string,
    prior: Check[],
    input?: IndependentDraft['input'],
    evidenceIds?: string[],
    context?: ProbeContext,
    reviewDraft = false,
  ) => {
    if (run.probeDraft?.purpose !== purpose) run.probeDraft = { purpose }
    run.probeDraft.evidenceIds = [...(evidenceIds ?? [])]
    const row = await prepare({ purpose, prior, draft: run.probeDraft, input, requirements: [], context, reviewDraft }, 'development')
    delete run.probeDraft
    return row
  }

  return {
    trial,
    developmentExtras,
    get trialFeedback() {
      return trialFeedback
    },
    directProbe,
    probe,
    checkIndependent,
    get history() {
      return historicalRows(run, previous, records).map((row) => row.check)
    },
  }
}
