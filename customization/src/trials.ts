import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { Check, Comparison, FileTask, Run, TaskService } from '../contract.ts'
import { conditionTitle } from './acceptance-contract.ts'
import { observe, type Progress } from './activity.ts'
import { caseRules, CaseBindingIssue, UndeterminedCase, bindCaseRules, verifyCaseRules } from './case-rules.ts'
import { checkBrowserMode, NeedsClarification, readBoundCheck, readCheck } from './checks.ts'
import {
  canCallModelDestination,
  canReceiveHistoricalSource,
  effectiveOutboundPolicy,
  isSnapshotArchived,
  resolveComparisonSource,
} from './controls.ts'
import { taskBrowserStatus } from './environments/task-browser.ts'
import { currentGrading, prepareGrading } from './evaluation/engine.ts'
import { scoringFileReferences, ScoringReferenceIssue } from './evaluation/file-references.ts'
import { bindScoring, readScoring } from './evaluation/plan.ts'
import { remainingComparison } from './evaluation/remaining.ts'
import type { ReviewRisk } from './evidence.ts'
import { binary } from './evidence-overlap.ts'
import { digest } from './execution.ts'
import type { Engines } from './experiment.ts'
import { inputMaterials } from './field/input-history.ts'
import { deliveryPaths, hasFileReference, replyMode } from './file-contract.ts'
import { checkFileContract, fileExamples, InvalidTaskInput } from './file-probes.ts'
import { validateFileTask } from './file-task.ts'
import { FileValidationError } from './file-validation.ts'
import { sameRules } from './knowledge-state.ts'
import { SubmissionIssue, type DecisionInput } from './planner.ts'
import { probeRejection } from './probe-feedback.ts'
import { caseKey, type Records } from './records.ts'
import { researchReference } from './research-review.ts'
import { needsDeliveryReview } from './review-policy.ts'
import { comparisonCaseId } from './opinions.ts'
import { bindComparisonSample } from './sample-operations.ts'
import {
  hasServiceChecks,
  readServiceInput,
  serviceChecks,
  ServiceValidationError,
  validateTaskService,
} from './service-contract.ts'
import type { GenerationProgress, IndependentDraft } from './task-draft.ts'
import { trialSignal } from './trial-control.ts'
import { scenarioCheck, scenarioProtocol } from './usage-scenarios.ts'

export type { IndependentDraft } from './task-draft.ts'

export type Request = Pick<DecisionInput, 'model' | 'signal' | 'onUsage' | 'onMetrics' | 'beforeSend'>

export class CheckIssue extends Error {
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
  reply?: FileTask['reply']
  evaluators?: FileTask['evaluators']
  encodings?: FileTask['encodings']
  actorView?: FileTask['actorView']
  environment?: string
  environmentRequirement?: FileTask['environmentRequirement']
  service?: TaskService
  fileTask?: FileTask
  ruleApplications?: Check['ruleApplications']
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
  planId?: string
  planSample?: number
  prior?: Check[]
  checkRoster?: boolean
}

export type VerifyPlan = (row: Comparison, prior?: Comparison['grading']) => Promise<Comparison>

type IndependentRequest = {
  observeOnly?: true
  purpose: string
  prior: Check[]
  draft: IndependentDraft
  requirements: string[]
  focus?: string[]
  risks?: ReviewRisk[]
  check?: Check
  input?: IndependentDraft['input']
}

function key(c: Pick<Check, 'prompt' | 'fileTask'>) {
  return caseKey(c.prompt, c.fileTask)
}

function validateDraft(check: Check, prior: Check[], environment?: string): Check {
  const { fileTask } = check
  try {
    if (fileTask?.environment !== environment) throw new CheckIssue('请保留用户指定的任务环境，不能新增、更换或移除。')
    if (!fileTask) {
      checkBrowserMode(undefined, prior.some((example) => !!example.fileTask?.service?.browser))
      if (prior[0]?.fileTask?.service) throw new CheckIssue('请保留任务服务，给出本次独立输入。')
      return readCheck(check)
    }
    const examples = fileExamples(prior)
    return readBoundCheck({ ...check, fileTask: checkFileContract(check, examples) }, { environment })
  } catch (error) {
    if (error instanceof SubmissionIssue) throw new CheckIssue(error.message)
    throw error
  }
}

function specified(
  prompt: string,
  expected: string,
  exact?: boolean,
  label = '用户指定试用',
  fileTask?: Check['fileTask'],
  scoring?: Check['scoring'],
): Check {
  if (scoring)
    return {
      label,
      prompt,
      scoring,
      ...(fileTask && { fileTask }),
      expected: expected || scoring.criteria.map((c) => c.requirement).join('\n'),
      match: 'rubric',
      purpose: '按用户提供的评分方案核对',
    }
  if (fileTask && expected && (fileTask.reply || !deliveryPaths(fileTask).length))
    return {
      label,
      prompt,
      fileTask,
      expected,
      match: exact ? 'exact' : 'rubric',
      purpose: '按给定期望核对正文及交付文件',
      scoring: { criteria: [{ id: 'Q1', kind: exact ? 'text' : 'model', requirement: '回答正文', expected }] },
    }
  if (fileTask)
    return {
      label,
      prompt,
      fileTask,
      expected: Object.keys(fileTask.outputs).length ? '交付 ' + deliveryPaths(fileTask).join('、') : '',
      match: 'exact',
      purpose: fileTask.environment
        ? '核对环境执行结果与交付要求'
        : fileTask.service
          ? '核对服务操作和交付要求'
          : !Object.keys(fileTask.outputs).length
            ? '核对交付清单，缺少内容判据'
            : '按文件类型逐项核对交付内容',
    }
  return { label, prompt, expected, match: exact ? 'exact' : 'rubric', purpose: '按用户指定的期望结果核对' }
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
  if (Boolean(existing.observeOnly) !== Boolean(next.observeOnly)) diffs.push('observeOnly')
  const existingDeliverables = existing.check.fileTask ? deliveryPaths(existing.check.fileTask) : []
  const nextDeliverables = next.check.fileTask ? deliveryPaths(next.check.fileTask) : []
  if (!isDeepStrictEqual(existingDeliverables, nextDeliverables)) diffs.push('deliverables')
  if ((existing.check.fileTask?.reply ?? undefined) !== (next.check.fileTask?.reply ?? undefined)) {
    diffs.push('reply')
  }
  if (!existing.observeOnly && !next.observeOnly) {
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
    if (!isDeepStrictEqual(existing.check.ruleApplications ?? null, next.check.ruleApplications ?? null)) {
      diffs.push('ruleApplications')
    }
  }
  if (!isDeepStrictEqual(existing.check.requirements ?? [], next.check.requirements ?? [])) diffs.push('requirements')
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
    formatError?: (error: unknown) => string | undefined
  },
): Promise<BatchTrialResult<T>> {
  const results: T[] = []
  for (let i = 0; i < items.length; i++) {
    options?.signal?.throwIfAborted()
    const item = items[i]
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return {
        batch: true,
        count: results.length,
        completed: results.length,
        total: items.length,
        interrupted: true,
        failedAt: i + 1,
        error: `第 ${i + 1} 项试验参数无效：每项必须是试验对象。`,
        results,
      }
    }
    try {
      const value = await runOne(item as Record<string, unknown>, i)
      if (value && typeof value === 'object' && 'error' in value && typeof (value as { error?: unknown }).error === 'string') {
        return {
          batch: true,
          count: results.length,
          completed: results.length,
          total: items.length,
          interrupted: true,
          failedAt: i + 1,
          error: (value as { error: string }).error,
          results,
        }
      }
      results.push(value)
    } catch (error) {
      if (options?.signal?.aborted) throw error
      const formatted = options?.formatError?.(error)
      if (formatted === undefined) throw error
      return {
        batch: true,
        count: results.length,
        completed: results.length,
        total: items.length,
        interrupted: true,
        failedAt: i + 1,
        error: formatted,
        results,
      }
    }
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

// Unified direct trial authoring & validation shared by Main Agent (coordinator.ts),
// Peer Reviewer (experiment.ts), and Delivery Acceptance Agent (field/probes.ts) (Plan §5.1, §7.2).
// Validates format, file/service/environment contracts, browser mode, and script controls
// directly without forcing a multi-model task-writer → answer-deriver → blind-reviewer chain.
export async function createDirectComparison(
  run: Run,
  spec: DirectTrialSpec,
  verifyPlan?: VerifyPlan,
): Promise<Comparison> {
  const prompt = spec.prompt
  if (typeof prompt !== 'string' || !prompt.trim() || !prompt.isWellFormed() || prompt.includes('\0')) {
    throw new CheckIssue('请提供完整的任务输入 prompt。')
  }
  const kind = spec.kind ?? 'development'
  const source = spec.source ?? 'agent'
  const validation = kind === 'validation'
  const observeOnly = spec.observeOnly === true
  if (
    observeOnly &&
    (spec.expected?.trim() ||
      spec.scoring !== undefined ||
      spec.match !== undefined ||
      spec.exact !== undefined ||
      (spec.outputs && Object.keys(spec.outputs).length > 0) ||
      (spec.evaluators && Object.keys(spec.evaluators).length > 0))
  ) {
    throw new CheckIssue('observeOnly=true 时不能同时提供 expected、match、exact、outputs、evaluators 或 scoring。')
  }
  if (spec.match !== undefined && spec.exact !== undefined && (spec.match === 'exact') !== spec.exact)
    throw new CheckIssue('exact 与 match 的取值矛盾，请明确匹配方式。')
  const purpose = spec.purpose?.trim() || (observeOnly ? '观察实际作答' : '直接验证任务表现')
  const label = spec.label?.trim() || (observeOnly ? (validation ? '独立观察' : '公开观察（未评分）') : purpose)
  const prior = spec.prior ?? []
  const expectedEnv = run.fileTask?.environment
  const expectedEnvReq = run.fileTask?.environmentRequirement
  const providedEnv = spec.fileTask?.environment ?? spec.environment
  if (providedEnv !== undefined && providedEnv !== expectedEnv) {
    throw new CheckIssue('请保留用户指定的任务环境，不能新增、更换或移除。')
  }
  const browserRequired =
    !!run.fileTask?.service?.browser || prior.some((item) => !!item.fileTask?.service?.browser)
  const { available: browserAvailable } = taskBrowserStatus()

  let service = spec.fileTask?.service ?? spec.service
  if (service !== undefined) {
    try {
      service = observeOnly ? readServiceInput(service) : structuredClone(service)
      if (!observeOnly) validateTaskService(service)
      checkBrowserMode(service, browserRequired, browserAvailable)
    } catch (error) {
      if (error instanceof ServiceValidationError || error instanceof SubmissionIssue) {
        throw new CheckIssue('service ' + error.message)
      }
      throw error
    }
  } else {
    try {
      checkBrowserMode(undefined, browserRequired, browserAvailable)
    } catch (error) {
      if (error instanceof SubmissionIssue) throw new CheckIssue(error.message)
      throw error
    }
    if (run.fileTask?.service || prior[0]?.fileTask?.service) {
      throw new CheckIssue('请保留任务服务，给出本次模拟服务数据。')
    }
  }

  const hasFileFields = Boolean(
    spec.fileTask ||
      spec.inputs !== undefined ||
      spec.outputs !== undefined ||
      spec.deliverables !== undefined ||
      spec.reply !== undefined ||
      spec.evaluators !== undefined ||
      spec.encodings !== undefined ||
      service ||
      expectedEnv,
  )

  let fileTask: FileTask | undefined
  if (hasFileFields) {
    const base = spec.fileTask
    const inputs = base ? structuredClone(base.inputs) : structuredClone(spec.inputs ?? {})
    const outputs = observeOnly ? {} : base ? structuredClone(base.outputs) : structuredClone(spec.outputs ?? {})
    const deliverables = base?.deliverables
      ? [...base.deliverables]
      : spec.deliverables !== undefined
        ? [...spec.deliverables]
        : observeOnly && run.fileTask
          ? deliveryPaths(run.fileTask)
          : undefined
    const reply = base?.reply ?? spec.reply
    const evaluators = observeOnly ? undefined : base?.evaluators ?? spec.evaluators
    const encodings = base?.encodings ?? spec.encodings
    const actorView = base?.actorView ?? spec.actorView
    const env = base?.environment ?? expectedEnv
    const envReq = base?.environmentRequirement ?? expectedEnvReq
    const needed =
      Object.keys(inputs).length > 0 ||
      Object.keys(outputs).length > 0 ||
      (deliverables !== undefined && deliverables.length > 0) ||
      !!service ||
      !!env ||
      reply === 'forbidden'
    if (needed) {
      fileTask = {
        inputs,
        outputs,
        ...(deliverables !== undefined && { deliverables }),
        ...(reply && { reply }),
        ...(evaluators && Object.keys(evaluators).length > 0 && { evaluators: structuredClone(evaluators) }),
        ...(encodings && Object.keys(encodings).length > 0 && { encodings: { ...encodings } }),
        ...(actorView && { actorView }),
        ...(env && { environment: env }),
        ...(envReq && { environmentRequirement: envReq }),
        ...(service && { service }),
      }
      if (observeOnly || spec.scoring === undefined) {
        try {
          validateFileTask(fileTask)
        } catch (error) {
          if (error instanceof FileValidationError || error instanceof ServiceValidationError) {
            throw new CheckIssue('文件清单、交付路径或服务配置无效。' + error.message)
          }
          throw error
        }
      }
    }
  }

  const dailyTarget = validation
    ? run.acceptance?.conditions.find((c) => c.dailyRequest === prompt)?.dailyRequest
    : undefined
  const protocol = scenarioProtocol(run, dailyTarget)
  const provenance = spec.provenance && Object.values(spec.provenance).some((v) => typeof v === 'string' && v.trim())
    ? { ...spec.provenance }
    : undefined
  const conditions = normalizeStringList(spec.conditions)
  const doubts = normalizeStringList(spec.doubts)

  if (observeOnly) {
    const check = scenarioCheck(
      run,
      {
        label,
        purpose,
        prompt,
        expected: '',
        match: 'rubric',
        inputSource: source === 'user' ? 'user' : 'agent',
        ...(fileTask?.service && { serviceSource: source === 'user' ? 'user' : 'agent' }),
        ...(protocol && { protocol }),
        ...(fileTask && { fileTask }),
        ...(provenance && { provenance }),
        ...(conditions && { conditions }),
        ...(doubts && { doubts }),
      },
      validation,
    )
    if (spec.checkRoster && prior.some((other) => key(other) === key(check))) {
      throw new CheckIssue('当前题单中已有相同输入。请使用原记录或复答，避免重复登记。')
    }
    const row: Comparison = {
      kind,
      source,
      observeOnly: true,
      check,
      ...(spec.candidateOnly && { candidateOnly: true }),
      ...(spec.originalOnly && { originalOnly: true }),
      ...(spec.materialGroupId && { materialGroupId: spec.materialGroupId }),
      ...(spec.sourceRunId && { sourceRunId: spec.sourceRunId }),
      ...(spec.reviewExchangeId && { reviewExchangeId: spec.reviewExchangeId }),
      ...(spec.planId && { planId: spec.planId }),
      ...(spec.planSample !== undefined && { planSample: spec.planSample }),
    }
    bindComparisonSample(row, {
      groupId: row.materialGroupId,
      planId: row.planId,
      scored: false,
    })
    return row
  }

  let ruleApplications = spec.ruleApplications
  if (run.protocol?.crossCase?.length) {
    try {
      const bound = bindCaseRules(caseRules(run), ruleApplications, {
        prompt,
        inputs: fileTask?.inputs,
        service: fileTask?.service,
        paths: fileTask ? deliveryPaths(fileTask) : [],
      })
      ruleApplications = bound.ruleApplications
      if (fileTask) {
        fileTask = {
          ...fileTask,
          ...(bound.service && { service: bound.service }),
          ...(bound.evaluators && { evaluators: { ...fileTask.evaluators, ...bound.evaluators } }),
        }
        if (spec.scoring === undefined) validateFileTask(fileTask)
      }
    } catch (error) {
      if (error instanceof SubmissionIssue || error instanceof FileValidationError || error instanceof ServiceValidationError) {
        throw new CheckIssue(error.message)
      }
      throw error
    }
  }

  const rawExpected = typeof spec.expected === 'string' ? spec.expected : ''
  const exact = spec.match ? spec.match === 'exact' : Boolean(spec.exact)
  let scoring: Check['scoring']
  if (spec.scoring !== undefined) {
    try {
      const parsed = readScoring(spec.scoring)
      if (fileTask) {
        const resolved = scoringFileReferences(fileTask, parsed)
        fileTask = resolved.files
        scoring = bindScoring({ scoring: resolved.scoring, fileTask })
      } else {
        scoring = bindScoring({ scoring: parsed })
      }
    } catch (error) {
      if (error instanceof ScoringReferenceIssue) {
        throw new CheckIssue(error.message)
      }
      throw error
    }
  } else if (fileTask && rawExpected.trim()) {
    if (fileTask.reply === 'forbidden' && spec.fileTask === undefined) {
      throw new CheckIssue('禁止提交正文时不能提供正文期望 expected。')
    }
    const paths = deliveryPaths(fileTask)
    const explicitReplyExpectation =
      fileTask.reply !== 'forbidden' &&
      (spec.fileTask === undefined
        ? paths.length > 0
        : fileTask.reply === 'required' && paths.length > 0)
    if (explicitReplyExpectation) {
      scoring = {
        criteria: [{ id: 'Q1', kind: exact ? 'text' : 'model', requirement: '回答正文', expected: rawExpected }],
      }
    }
  }

  if (fileTask) {
    try {
      validateFileTask(fileTask)
    } catch (error) {
      if (error instanceof FileValidationError || error instanceof ServiceValidationError) {
        throw new CheckIssue('文件任务格式或服务配置无效。' + error.message)
      }
      throw error
    }
    const paths = deliveryPaths(fileTask)
    const needsReply = replyMode({ outputs: paths, reply: fileTask.reply }) === 'required'
    if (
      fileTask.reply === 'required' &&
      paths.length > 0 &&
      !scoring?.criteria.some((c) => !c.path || c.kind === 'python')
    ) {
      throw new CheckIssue('正文和文件均需交付时请同时提供正文期望或正文判项。')
    }
    if (
      needsReply &&
      !paths.length &&
      !rawExpected.trim() &&
      !scoring &&
      !fileTask.environment &&
      !hasServiceChecks(fileTask.service)
    ) {
      throw new CheckIssue('请提供期望答案 expected 或评分方案 scoring，或设 observeOnly=true 仅观察。')
    }
  } else if (!rawExpected.trim() && !scoring) {
    throw new CheckIssue('请提供期望答案 expected 或评分方案 scoring，或设 observeOnly=true 仅观察。')
  }

  const paths = fileTask ? deliveryPaths(fileTask) : []
  const expected =
    rawExpected ||
    (scoring
      ? scoring.criteria.map((c) => c.requirement).join('\n')
      : paths.length && Object.keys(fileTask?.outputs ?? {}).length
        ? '交付 ' + paths.join('、')
        : '')
  const match: Check['match'] =
    spec.match ??
    (scoring
      ? 'rubric'
      : spec.exact
        ? 'exact'
        : fileTask && Object.keys(fileTask.outputs).length > 0
          ? 'exact'
          : 'rubric')

  const requirements = normalizeStringList(spec.requirements)
  const check = scenarioCheck(
    run,
    {
      label,
      purpose,
      prompt,
      expected,
      match,
      inputSource: source === 'user' ? 'user' : 'agent',
      ...(fileTask?.service && { serviceSource: source === 'user' ? 'user' : 'agent' }),
      ...(protocol && { protocol }),
      ...(fileTask && { fileTask }),
      ...(scoring && { scoring }),
      ...(ruleApplications && { ruleApplications }),
      ...(requirements && { requirements }),
      ...(provenance && { provenance }),
      ...(conditions && { conditions }),
      ...(doubts && { doubts }),
    },
    validation,
  )

  if (spec.checkRoster && prior.some((other) => key(other) === key(check))) {
    throw new CheckIssue('当前题单中已有相同输入。请使用原记录或复答，避免重复登记。')
  }

  const row: Comparison = {
    kind,
    source,
    check,
    ...(validation && {
      review: {
        status: 'accept',
        reason: '已由提出方直接编写并完成格式、环境与评分方案核验。',
        ...(requirements && { covers: requirements, independentCoverage: requirements }),
      },
    }),
    ...(spec.candidateOnly && { candidateOnly: true }),
    ...(spec.originalOnly && { originalOnly: true }),
    ...(spec.materialGroupId && { materialGroupId: spec.materialGroupId }),
    ...(spec.sourceRunId && { sourceRunId: spec.sourceRunId }),
    ...(spec.reviewExchangeId && { reviewExchangeId: spec.reviewExchangeId }),
    ...(spec.planId && { planId: spec.planId }),
    ...(spec.planSample !== undefined && { planSample: spec.planSample }),
  }
  const verified = verifyPlan ? await verifyPlan(row) : row
  bindComparisonSample(verified, {
    groupId: verified.materialGroupId,
    planId: verified.planId,
    scored: true,
  })
  return verified
}

// Replay only assertions still supported by the review. A structured
// plan can retain independent criteria when one assertion is withdrawn.
export function replayable(row: Comparison): Comparison | undefined {
  if (row.observeOnly) return
  if (row.kind === 'validation' && !row.original && !row.candidate && !row.originalVerdict && !row.candidateVerdict)
    return
  return remainingComparison(row)
}

// Filtering a withdrawn public trial can leave a validation case first.
// Preserve its visibility and copy only the reviewed task, never its answers.
export function contrastRows(
  previous: Partial<
    Pick<
      Run,
      | 'id'
      | 'developmentCases'
      | 'sharedUserMaterials'
      | 'trial'
      | 'fileTask'
      | 'restoreContinuity'
      | 'materialGroups'
      | 'comparisons'
    >
  >,
  records?: Records,
): Comparison[] {
  return (previous.comparisons ?? []).flatMap((c) => {
    const src = resolveComparisonSource(previous, c, records)
    if (!src.usable) return []
    const row = replayable(c)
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
        scored: !next.observeOnly,
      }),
    ]
  })
}

function historicalRows(run: Run, previous: Run | undefined, records: Records): Comparison[] {
  if (!previous || !sameRules(previous, run, previous.selectedAttempt ?? 0, undefined, records)) return []
  return (previous.comparisons ?? []).flatMap((c) => {
    if (c.review && c.review.status !== 'accept') return []
    if (c.kind !== 'regression' && !(c.kind === 'development' && c.source === 'user')) return []
    const src = resolveComparisonSource(previous, c, records)
    if (!canReceiveHistoricalSource(run, src, records)) return []
    const row = replayable(c)
    if (!row) return []
    const materialGroupId = c.materialGroupId ?? src.groupId
    const sourceRunId = src.sourceRunId || previous.id
    const preservedCaseId = comparisonCaseId(c)
    const next: Comparison = {
      ...row,
      ...(preservedCaseId && { caseId: preservedCaseId }),
      ...(c.sample && { sample: { ...c.sample } }),
      ...(materialGroupId && { materialGroupId }),
      ...(sourceRunId && { sourceRunId }),
    }
    return [
      bindComparisonSample(next, {
        id: preservedCaseId,
        groupId: materialGroupId,
        scored: !next.observeOnly,
      }),
    ]
  })
}

export function trials(
  run: Run,
  previous: Run | undefined,
  records: Records,
  engines: Engines,
  source: Request,
  report: Progress,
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
  const privateReview = !!engines.acceptanceSession && needsDeliveryReview(run)

  const inputs = async (validation: boolean, ids?: string[]) => {
    const research = await researchReference(run, request.signal, validation, ids)
    const reference = [run.reference, research].filter(Boolean).join('\n\n') || undefined
    return { ...request, goal: run.goal, reference, userReference: run.reference ?? '' }
  }

  let priorMaterials: Map<string, 'development' | 'review'> | undefined
  function recordPriorMaterials(row: Comparison) {
    if (!privateReview || row.kind !== 'validation' || row.source === 'history') return
    const material = inputMaterials(row.check.fileTask)
    if (!material) return
    priorMaterials ??= records.priorMaterials(projectId, run.id)
    const priorUse = priorMaterials.get(material)
    if (priorUse) row.priorFileUse = priorUse
  }

  const sameEnvironment = (check: Check) =>
    check.fileTask?.environment === run.fileTask?.environment &&
    check.fileTask?.environmentRequirement === run.fileTask?.environmentRequirement

  let trialFeedback: string | undefined

  const requirementAliases = (check: Check) => {
    const aliases = new Map(run.acceptance?.conditions.map((c) => [c.id, conditionTitle(c)]))
    for (const rule of check.protocol?.requirements ?? [])
      if (!aliases.has(rule.id)) aliases.set(rule.id, rule.quote + '（' + rule.comparison + '）')
    return aliases
  }

  const verifyPlan: VerifyPlan = async (row: Comparison, prior?: Comparison['grading']) => {
    const { check, review } = row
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
    const beforeModelCall = () => {
      const liveRun = records.get(run.id) ?? run
      if (isSnapshotArchived(liveRun)) {
        throw new Error('该记录来自历史快照归档，已暂停模型判分调用。')
      }
      const perm = canCallModelDestination(request.model.baseUrl, effectiveOutboundPolicy(liveRun, records))
      if (!perm.allowed) throw new Error(perm.reason)
      request.beforeSend?.()
    }
    const record = await observe(report, { work: 'grading' }, '用检查样例验证评分方案', () =>
      prepareGrading(
        row,
        { ...request, grade: engines.grade, gradingProgress: report, beforeModelCall },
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

  function checkRoster(check: Check, prior: Check[]) {
    const identity = key(check)
    if (prior.some((other) => identity === key(other))) {
      throw new CheckIssue('当前题单中已有相同输入。请使用原记录或复答，避免重复登记。')
    }
  }

  function recordedInput(check: Check) {
    return (
      records.previouslyChecked(projectId, check.prompt, check.fileTask) ||
      records.usedForDevelopment(projectId, check.prompt, check.fileTask)
    )
  }

  const directProbe = async (spec: DirectTrialSpec): Promise<Comparison> => {
    request.signal.throwIfAborted()
    const row = await createDirectComparison(
      run,
      { ...spec, checkRoster: spec.checkRoster ?? true },
      verifyPlan,
    )
    if (row.kind === 'validation' && row.source === 'agent' && recordedInput(row.check)) {
      row.source = 'history'
    }
    recordPriorMaterials(row)
    return row
  }

  const makeTrial = async (evidenceIds?: string[], purpose?: string): Promise<Comparison> => {
    const { trial, expected } = run
    const protocol = scenarioProtocol(run)
    if (protocol && trial && (expected || run.fileTask || run.scoring)) run.protocol = protocol
    if (run.policy === 'trial' && trial && !expected && !hasFileReference(run.fileTask) && !run.scoring) {
      run.criteria = ['只展示两版实际输出，未指定评分依据']
      const row: Comparison = {
        kind: 'development',
        source: 'user',
        materialGroupId: 'development-inputs',
        check: scenarioCheck(run, {
          label: '用户试用',
          purpose: '查看输出',
          prompt: trial,
          expected: '',
          match: 'rubric',
          ...(run.fileTask && { fileTask: run.fileTask }),
        }),
      }
      return bindComparisonSample(row, { groupId: 'development-inputs', scored: false })
    }
    // User supplied prompt + criteria/files/scoring directly: validate and execute directly without reviewTask (Plan §5.1).
    if (trial && (expected || run.fileTask || run.scoring)) {
      const check: Check = {
        ...specified(trial, expected ?? '', run.exact, undefined, run.fileTask, run.scoring),
        inputSource: 'user',
        ...(run.fileTask?.service && { serviceSource: 'user' }),
        ...(protocol && { protocol }),
      }
      if (!sameEnvironment(check)) throw new CheckIssue('公开试用只能使用用户指定的任务环境。')
      const row = await verifyPlan({
        kind: 'development',
        source: 'user',
        check: scenarioCheck(run, check),
        materialGroupId: 'development-inputs',
      })
      bindComparisonSample(row, { groupId: 'development-inputs', scored: !row.observeOnly })
      run.trial = check.prompt
      if (check.fileTask) run.fileTask = check.fileTask
      run.criteria = run.scoring
        ? [...new Set(run.scoring.criteria.map((c) => c.requirement))]
        : run.fileTask
          ? [
              ...(expected ? ['核对回答正文'] : []),
              ...(run.fileTask.environment ? ['按指定任务环境中各组件的实际执行结果核对'] : []),
              ...(hasServiceChecks(run.fileTask.service) ? ['按完整记录核对要求和禁止的服务操作'] : []),
              ...(Object.keys(run.fileTask.outputs).length
                ? ['核对参考文件 ' + Object.keys(run.fileTask.outputs).join('、')]
                : expected || hasFileReference(run.fileTask)
                  ? []
                  : ['未提供内容判据，仅核对交付形式']),
            ]
          : ['按给定期望检查试用结果']
      return row
    }

    // Prompt or criteria omitted: explicitly delegated authoring via designChecks, then direct format/script validation.
    const result = await observe(report, { work: 'authoring' }, '设计公开试用及核对方法', async () =>
      engines.designChecks({
        ...request,
        goal: run.goal,
        reference: run.reference,
        research: await researchReference(run, request.signal, false, evidenceIds),
        trial: trial ?? protocol?.dailyRequest,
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
    const check: Check = {
      ...result.development,
      inputSource: trial ? 'user' : 'agent',
      ...(result.development.fileTask?.service && { serviceSource: run.fileTask?.service ? 'user' : 'agent' }),
      ...('protocol' in result &&
        result.protocol && {
          protocol: scenarioProtocol(run, protocol?.dailyRequest, result.protocol),
        }),
    }
    const row = await verifyPlan({
      kind: 'development',
      source: expected || run.fileTask || run.scoring ? 'user' : 'agent',
      check: scenarioCheck(run, check),
      materialGroupId: 'development-inputs',
    })
    bindComparisonSample(row, { groupId: 'development-inputs', scored: !row.observeOnly })
    if (row.check.protocol) run.protocol = row.check.protocol
    run.trial = check.prompt
    if (check.fileTask) run.fileTask = check.fileTask
    run.criteria = result.criteria
    return row
  }

  const developmentExtras = async (existing: Check[] = []): Promise<Comparison[]> => {
    const extras = run.developmentCases ?? []
    if (!extras.length) return []
    const liveRun = records.get(run.id) ?? run
    const revoked = new Set(
      [...(run.materialGroups ?? []), ...(liveRun.materialGroups ?? [])]
        .filter((g) => g.revokedAt !== undefined)
        .map((g) => g.id),
    )
    const seen = new Set(existing.map((c) => key(c)))
    const rows: Comparison[] = []
    for (const [idx, entry] of extras.entries()) {
      if (revoked.has(entry.groupId)) continue
      const item = entry.case
      const k = key({ prompt: item.prompt, fileTask: item.fileTask })
      if (seen.has(k)) continue
      seen.add(k)
      const check: Check = {
        ...specified(
          item.prompt,
          item.expected ?? '',
          item.exact,
          '研发补充案例 ' + (idx + 1),
          item.fileTask,
          item.scoring,
        ),
        inputSource: 'user',
        ...(item.fileTask?.service && { serviceSource: 'user' as const }),
      }
      const row = await verifyPlan({
        kind: 'development',
        source: 'user',
        check: scenarioCheck(run, check),
        materialGroupId: entry.groupId,
      })
      bindComparisonSample(row, { id: entry.id, groupId: entry.groupId, scored: !row.observeOnly })
      rows.push(row)
    }
    return rows
  }

  const trial = async (evidenceIds?: string[], purpose?: string) => {
    try {
      return await makeTrial(evidenceIds, purpose)
    } catch (error) {
      if (error instanceof CheckIssue || error instanceof SubmissionIssue) trialFeedback = error.message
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
      ...progress
    }: GenerationProgress & { validation?: boolean; feedback?: string; evidenceIds?: string[]; focus?: string[] } = {},
  ) => {
    if (binary(run.fileTask))
      throw new CheckIssue('二进制文件不自动出题，请给出独立的验收输入和期望文件。')
    const examples = prior.filter((check) => sameEnvironment(check) && !binary(check.fileTask))
    const browserRequired = !!run.fileTask?.service?.browser || examples.some((c) => c.fileTask?.service?.browser)
    const environment = run.fileTask?.environment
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
          ...(await inputs(validation, evidenceIds)),
          ...(protocol && { protocol }),
          reusableScoring: (run.comparisons ?? []).findLast(
            (c) =>
              c.kind === (validation ? 'validation' : 'development') &&
              c.source === 'agent' &&
              c.grading?.status === 'validated' &&
              !!c.check.scoring &&
              !c.reassessment,
          )?.check.scoring,
          ...progress,
          purpose,
          previous: examples.map((c) => c.prompt),
          ...((run.fileTask || browserRequired) && { files: fileExamples(examples) }),
        }),
    )
    checkBrowserMode(check.fileTask?.service, browserRequired || !!progress.resumeInput?.service?.browser)
    if (!sameEnvironment(check))
      throw new InvalidTaskInput('请保留用户指定的任务环境，不能新增、更换或移除。')
    return check
  }

  // Validate directly after format/file/scoring checks without a forced blind multi-model review loop.
  const prepare = async (
    { purpose, prior, draft, check: submitted, input, requirements, focus, risks }: IndependentRequest,
    kind: 'validation' | 'development',
  ): Promise<Comparison> => {
    request.signal.throwIfAborted()
    const validation = kind === 'validation'
    const label = validation ? '独立验收' : '补测'
    const contextDigest = createHash('sha256')
      .update(
        JSON.stringify([
          run.goal,
          run.reference,
          (await inputs(validation, draft.evidenceIds)).reference,
          purpose,
          run.fileTask,
          run.protocol,
          run.usageScenarios,
          run.dailyRequest,
          run.executionEnvironment,
          requirements,
        ]),
      )
      .digest('hex')
    if (draft.contextDigest && draft.contextDigest !== contextDigest) {
      delete draft.input
      delete draft.generatedInput
      delete draft.check
      delete draft.issue
      delete draft.reviewed
      delete draft.reviewAttempt
      delete draft.scoringFailure
    }
    draft.contextDigest = contextDigest
    if (input || submitted) delete draft.generatedInput
    const newInput = input && (!draft.input || digest(input) !== digest(draft.input))
    if (newInput) {
      draft.input = input
      delete draft.check
      delete draft.issue
      delete draft.reviewed
      delete draft.reviewAttempt
      delete draft.scoringFailure
    }
    if (submitted) {
      draft.check = submitted
      delete draft.input
      delete draft.issue
    }
    draft.stage = draft.check ? 'review' : draft.input ? 'answer' : 'input'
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
          evidenceIds: draft.evidenceIds,
          requirements,
          focus,
          feedback: draft.input ? undefined : draft.issue,
          resumeInput: draft.input,
          answerFeedback: draft.input && draft.issue,
          onInput(material, origin) {
            request.signal.throwIfAborted()
            draft.input = material
            if (!input && origin === 'generated') draft.generatedInput = true
            else delete draft.generatedInput
            draft.stage = 'answer'
            delete draft.issue
            report(label + '输入已保存，等待推导判据')
          },
        })
        request.signal.throwIfAborted()
        draft.check = check
        draft.stage = 'review'
        delete draft.issue
      }
      const validated = validateDraft(draft.check, prior.filter(sameEnvironment), run.fileTask?.environment)
      if (draft.check.ruleApplications !== undefined && run.protocol?.crossCase?.length) {
        Object.assign(validated, verifyCaseRules(caseRules(run), validated, draft.check.ruleApplications))
      }
      const protocol =
        validated.protocol ??
        scenarioProtocol(
          run,
          validation
            ? run.acceptance?.conditions.find((c) => c.dailyRequest === validated.prompt)?.dailyRequest
            : undefined,
        )
      const check = scenarioCheck(run, protocol ? { ...validated, protocol } : validated, validation)
      draft.check = check
      checkRoster(check, prior)
      const covers = (focus?.length ? focus : requirements).filter(Boolean)
      let review: Comparison['review']
      if (validation) {
        const fixedRequirements = run.acceptance?.conditions
          .filter((c) => c.verification === 'fixed')
          .map((c) => requirements.indexOf(conditionTitle(c)) + 1)
          .filter((n) => n > 0)
        const base = await inputs(true, draft.evidenceIds)
        const files = prior.some((c) => c.fileTask) ? fileExamples(prior) : undefined
        const reviewResult = await observe(report, { work: 'review' }, '核对生成题稿与覆盖范围', () =>
          engines.reviewTask({
            ...base,
            check,
            userProvided: false,
            previous: prior.map((c) => c.prompt),
            ...(files?.length && { files }),
            requirements,
            ...(risks?.length && { risks }),
            ...(fixedRequirements?.length && { fixedRequirements }),
            ...(focus?.length && { focusRequirements: focus.map((t) => requirements.indexOf(t) + 1).filter((n) => n > 0) }),
          }),
        )
        if (reviewResult.status === 'clarify') {
          throw new NeedsClarification(reviewResult.question ?? reviewResult.reason)
        }
        if (reviewResult.status !== 'accept' && reviewResult.status !== 'overlap') {
          throw new CheckIssue(reviewResult.reason)
        }
        review = {
          ...reviewResult,
          ...(draft.evidenceIds && { sourceEvidenceIds: [...draft.evidenceIds] }),
        }
      }
      const row: Comparison = {
        kind,
        source: validation && recordedInput(check) ? 'history' : 'agent',
        check,
        ...(review && { review }),
      }
      if (draft.reviewed?.grading && currentGrading({ ...row, grading: draft.reviewed.grading }, request)) {
        row.grading = draft.reviewed.grading
      }
      const verified = await verifyPlan(row, draft.scoringFailure?.grading ?? draft.reviewed?.grading)
      bindComparisonSample(verified, {
        groupId: verified.materialGroupId,
        planId: verified.planId,
        scored: !verified.observeOnly,
      })
      recordPriorMaterials(verified)
      delete draft.issue
      delete draft.scoringFailure
      return verified
    } catch (error) {
      request.signal.throwIfAborted()
      const regenerate = error instanceof UndeterminedCase && draft.stage === 'answer' && draft.input && draft.generatedInput
      if (error instanceof ScoringIssue && draft.check) {
        draft.issue = error.message
        draft.scoringFailure = { reason: error.message, grading: error.grading }
        report(label + '评分方案待修正，已保留输入与参考。')
      } else if (!regenerate && error instanceof SubmissionIssue && !(error instanceof InvalidTaskInput)) {
        draft.issue = error.message
        report(label + '提交未完成，已保留可继续的步骤')
        if (error instanceof UndeterminedCase || error instanceof CaseBindingIssue) throw error
      } else if (
        regenerate ||
        error instanceof CheckIssue ||
        error instanceof InvalidTaskInput ||
        error instanceof NeedsClarification
      ) {
        draft.issue = error.message
        const savedInput = draft.input ?? (error instanceof InvalidTaskInput ? error.input : undefined)
        ;(draft.rejected ??= []).push({
          stage: draft.stage,
          reason: draft.issue,
          ...(draft.check ? { check: draft.check } : { input: savedInput }),
        })
        delete draft.input
        delete draft.generatedInput
        if (regenerate) draft.stage = 'input'
        delete draft.check
        delete draft.review
        delete draft.reviewed
        delete draft.reviewAttempt
        delete draft.scoringFailure
        report(label + (regenerate ? '推导未定，已留存原稿。重试时会重新设计输入。' : '题稿未通过格式或评分核验，已保留未计分的记录'))
      }
      throw error
    }
  }

  const checkIndependent = async (args: IndependentRequest): Promise<Comparison> => {
    request.signal.throwIfAborted()
    if (args.observeOnly) {
      const { input } = args
      if (!input || args.check || input.environment || run.fileTask?.environment) {
        throw new CheckIssue('仅观察需要明确的合成输入。指定了任务环境时请按常规方式核验。')
      }
      const row = await directProbe({
        prompt: input.prompt,
        purpose: args.purpose,
        inputs: input.inputs,
        deliverables: input.deliverables,
        reply: input.reply,
        service: input.service,
        observeOnly: true,
        kind: 'validation',
        source: 'agent',
        prior: args.prior,
        checkRoster: true,
      })
      return row
    }
    // Direct authored check: validate format/file/scoring directly via createDirectComparison!
    if (args.check) {
      const covers = (args.focus?.length ? args.focus : args.requirements).filter(Boolean)
      const priorGrading = args.draft.scoringFailure?.grading ?? args.draft.reviewed?.grading
      const verifyWithPrior: VerifyPlan = (row) => verifyPlan(row, priorGrading)
      try {
        const row = await createDirectComparison(
          run,
          {
            prompt: args.check.prompt,
            purpose: args.check.purpose || args.purpose,
            label: args.check.label,
            expected: args.check.expected,
            match: args.check.match,
            scoring: args.check.scoring,
            fileTask: args.check.fileTask,
            ruleApplications: args.check.ruleApplications,
            provenance: args.check.provenance,
            conditions: args.check.conditions,
            doubts: args.check.doubts,
            requirements: covers.length ? covers : args.check.requirements,
            kind: 'validation',
            source: 'agent',
            prior: args.prior,
            checkRoster: true,
          },
          verifyWithPrior,
        )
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
  ) => {
    if (run.probeDraft?.purpose !== purpose) run.probeDraft = { purpose }
    run.probeDraft.evidenceIds = [...(evidenceIds ?? [])]
    const row = await prepare({ purpose, prior, draft: run.probeDraft, input, requirements: [] }, 'development')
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
    get regressions() {
      return historicalRows(run, previous, records)
    },
  }
}
