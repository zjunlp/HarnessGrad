import { needsDeliveryReview } from './review-policy.ts'
import { withActivity } from './activity.ts'
import { actorRoute } from './deployment-comparison.ts'
import { experimentScheduler } from './experiment-scheduler.ts'
import { declareScenarios } from './usage-scenarios.ts'
import { actorWire, actorWires, harnessName, isHarness, supportsActorWire, type ActorWire } from './harness.ts'
import type { Execution, ProjectMessage } from './project-contract.ts'
import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import {
  buildMaterialReceipt,
  isMaterialPurpose,
  isTighteningOutbound,
  normalizeMaterialGroups,
  resolveOutboundPolicy,
  type DevelopmentCaseRecord,
  type MaterialGroupPolicy,
  type OpinionRevision,
  type OutboundPolicy,
  type SharedUserArtifactInfo,
  type SharedUserMaterialRecord,
  type SharedUserOriginalRecord,
  type UserVerificationCaseRecord,
} from './material-groups.ts'
import {
  canCallModelDestination,
  canRegradeComparison,
  canRunIsolatedUse,
  canUseAsBaseline,
  effectiveOutboundPolicy,
  isLoopbackUrl,
  isMaterialGroupRevokedLive,
  isSharedMaterialRevoked,
  isSnapshotArchived,
  resolveGroupSource,
} from './controls.ts'
import { continuation, lockClosingCutoff, maxMessageSequence, messageAllowed } from './conversation.ts'
import { runUserVerification } from './user-verification.ts'
import { lockedReplay, makeVariant } from './contrast.ts'
import { components, originalSummary, resultSummary } from './decision.ts'
import { contrastRows } from './trials.ts'
import { assembleComponents, componentDigest } from './components.ts'
import { checkSelection } from './catalog.ts'
import { resolveDependencies, skillPackages } from './dependency-runtime.ts'
import { Records, terminal, caseKey, stopClock, StaleEpochError, StorageUnavailableError, isStorageError } from './records.ts'
import { projectRunOpinions, validateOpinionRevisionInput } from './opinions.ts'
import { supportsThinking, type Runtime } from './config.ts'
import { validateFileTask } from './file-task.ts'
import { checkEnvironmentOutputs, planEnvironment, type EnvironmentPlan } from './environments/catalog.ts'
import { deliveryPaths, hasFileReference } from './file-contract.ts'
import type { AcceptanceCase, Answer, Comparison, Run, Skill, StartRequest, Harness, Status } from '../contract.ts'
import { bindScoring, controlMethods, validateControls } from './evaluation/plan.ts'
import { resolveComparisonReceipt, type ResolvedComparisonReceipt, verifySubmission } from './sealed-submission.ts'
import { verifyComponentSupplement } from './deploy.ts'
import { regradeSavedComparison, regradeScopedCriterion } from './evaluation/regrade.ts'
import { comparisonSnapshot } from './console-snapshot.ts'
import { browserDigest, digest, lockEnvironment } from './execution.ts'
import type { ScoringPlan } from './evaluation/types.ts'
import { SubmissionIssue } from './planner.ts'
import { privateContent } from './planner-data.ts'
import { runExperiment, type Engines } from './experiment.ts'
export type { Engines } from './experiment.ts'

export class RequestError extends Error {
  statusCode: number
  constructor(code: number, message: string) {
    super(message)
    this.statusCode = code
  }
}

export type ActiveOperationKind = 'run' | 'regrade' | 'regrade-scoped' | 'delivery-checks' | 'user-verification'

export interface ActiveOperationInfo {
  operationId: string
  kind: ActiveOperationKind
  runId: string
  startedAt: number
  status: 'running' | 'cancelling'
}

interface ActiveOperationEntry extends ActiveOperationInfo {
  controller: AbortController
  done: Promise<unknown>
  remoteModelAffected: boolean
  cancel?: () => Promise<unknown> | void
}

export interface ScopedRegradeResponse {
  operationId: string
  complete: boolean
  suspended: boolean
  updatedIndices: number[]
  failedIndices: { index: number; reason: string }[]
  gaps: string[]
  updatedComparisons: number[]
  failedComparisons: { comparison: number; reason: string }[]
}

const SNAPSHOT_ARCHIVED_READONLY =
  '该记录来自历史时点快照归档（只读），不允许原地修改、续跑或补充操作；如需复用请新建独立委托并显式指定对照基线。'

function assertNotSnapshotArchived(run?: Pick<Run, 'restoreContinuity'>) {
  if (isSnapshotArchived(run)) {
    throw new RequestError(409, SNAPSHOT_ARCHIVED_READONLY)
  }
}

function rowVerdictStatuses(row?: Comparison) {
  return {
    original: row?.originalVerdict?.status,
    candidate: row?.candidateVerdict?.status,
    repeats: (row?.repetitions ?? []).map((rep) => ({
      original: rep.originalVerdict?.status,
      candidate: rep.candidateVerdict?.status,
    })),
  }
}

function verdictStatusesChanged(
  before: ReturnType<typeof rowVerdictStatuses>,
  after: ReturnType<typeof rowVerdictStatuses>,
): boolean {
  if (before.original !== after.original || before.candidate !== after.candidate) return true
  if (before.repeats.length !== after.repeats.length) return true
  for (let i = 0; i < before.repeats.length; i++) {
    if (
      before.repeats[i]!.original !== after.repeats[i]!.original ||
      before.repeats[i]!.candidate !== after.repeats[i]!.candidate
    ) {
      return true
    }
  }
  return false
}

function sideDegraded(
  statuses: ReturnType<typeof rowVerdictStatuses>,
  side: 'original' | 'candidate',
): boolean {
  const top = statuses[side]
  if (top === 'fail' || top === 'uncertain') return true
  return statuses.repeats.some((rep) => rep[side] === 'fail' || rep[side] === 'uncertain')
}

// Plan §5.2 & §7.3: Internal regrade checks ONLY the selected tasks, answers,
// criteria, and directly required materials. Blocking public export NEVER blocks
// authorized internal regrade, nor do unrelated material revocations.
function assertRegradeAuthorized(run: Run, rows: Comparison[], records?: Records) {
  const gate = canRegradeComparison(run, rows, records)
  if (!gate.allowed) {
    throw new RequestError(409, gate.reason)
  }
}

function collectRegradeReceipts(run: Run, rows: Comparison[], records: Records): {
  receipts: Execution[]
  findReceipt(item: Comparison, side: 'original' | 'candidate'): Execution | undefined
} {
  const byId = new Map<string, Execution>()
  const localById = new Map<string, Execution>()
  for (const entry of run.executionHistory ?? []) {
    localById.set(entry.id, entry)
    byId.set(entry.id, entry)
  }
  const cache = new Map<string, ResolvedComparisonReceipt | null>()
  const findReceipt = (item: Comparison, side: 'original' | 'candidate'): Execution | undefined => {
    const resolved = resolveComparisonReceipt(run, item, side, {
      environmentRoot: records.environmentRoot,
      records,
      localById,
      cache,
    })
    if (resolved) byId.set(resolved.ticket.id, resolved.ticket)
    return resolved?.ticket
  }
  const hydrateRow = (item: Comparison) => {
    for (const side of ['original', 'candidate'] as const) findReceipt(item, side)
    for (const rep of item.repetitions ?? []) hydrateRow(rep)
  }
  for (const row of rows) hydrateRow(row)
  return {
    receipts: [...byId.values()],
    findReceipt,
  }
}

function applyGradingUsage(target: Run, delta: { calls: number; input: number; output: number }) {
  if (delta.calls <= 0) return
  const total = (target.usage ??= { calls: 0, input: 0, output: 0 })
  const byWork = (target.usageByWork ??= {})
  const grading = (byWork.grading ??= { calls: 0, input: 0, output: 0 })
  for (const bucket of [total, grading]) {
    bucket.calls += delta.calls
    bucket.input += delta.input
    bucket.output += delta.output
  }
}

function buildSuspensionGaps(
  affected: number[],
  failed: { comparison: number; reason: string }[],
): string[] {
  const failedSet = new Set(failed.map((f) => f.comparison))
  const sortedFailed = [...failed].sort((a, b) => a.comparison - b.comparison)
  const sortedPending = [...new Set(affected)]
    .filter((c) => !failedSet.has(c))
    .sort((a, b) => a - b)
  return [
    ...sortedFailed.map((f) => `案例 #${f.comparison} 重判失败：${f.reason}`),
    ...sortedPending.map((c) => `案例 #${c} 尚待按同批共同判据完成重判`),
  ]
}

const SHARED_OUTPUT_PREVIEW_LIMIT = 2000
const SHARED_INLINE_ARTIFACT_LIMIT = 4
const SHARED_INLINE_ARTIFACT_MAX_CHARS = 1000

function sanitizeSharedAnswer(
  answer: Answer | undefined,
  secrets: string[],
): { answer: Answer; outputSafe: boolean } | undefined {
  if (!answer) return undefined
  const clone = structuredClone(answer)
  const hasSecret = (value: unknown) => secrets.some((k) => privateContent(value, k))
  const outputSafe = typeof clone.output === 'string' && !hasSecret(clone.output)
  if (!outputSafe) clone.output = ''
  if (clone.artifacts) {
    const cleanArtifacts: Record<string, string> = {}
    const cleanEncodings: Record<string, 'base64'> = {}
    for (const [path, content] of Object.entries(clone.artifacts)) {
      if (typeof content !== 'string' || hasSecret(content)) continue
      cleanArtifacts[path] = content
      if (clone.artifactEncodings?.[path] === 'base64') {
        cleanEncodings[path] = 'base64'
      }
    }
    if (Object.keys(cleanArtifacts).length) clone.artifacts = cleanArtifacts
    else delete clone.artifacts
    if (Object.keys(cleanEncodings).length) clone.artifactEncodings = cleanEncodings
    else delete clone.artifactEncodings
  } else if (clone.artifactEncodings) {
    delete clone.artifactEncodings
  }
  if (clone.commands && hasSecret(clone.commands)) delete clone.commands
  return { answer: clone, outputSafe }
}

function buildSharedArtifactInventory(answer: Answer | undefined): SharedUserArtifactInfo[] {
  if (!answer?.artifacts) return []
  const inventory: SharedUserArtifactInfo[] = []
  for (const [path, content] of Object.entries(answer.artifacts)) {
    if (typeof content !== 'string') continue
    const encoding = answer.artifactEncodings?.[path] === 'base64' ? 'base64' : undefined
    const raw = Buffer.from(content, encoding ?? 'utf8')
    inventory.push({
      path,
      bytes: raw.length,
      ...(encoding && { encoding }),
      sha256: createHash('sha256').update(raw).digest('hex'),
    })
  }
  return inventory
}

function summarizeSharedAnswers(
  cleanCandidate: { answer: Answer; outputSafe: boolean } | undefined,
  cleanOriginal: { answer: Answer; outputSafe: boolean } | undefined,
): Pick<
  NonNullable<SharedUserMaterialRecord['sharedResult']>,
  | 'answerOutput'
  | 'answerOutputLength'
  | 'answerOutputTruncated'
  | 'answerOutputSha256'
  | 'baselineOutputLength'
  | 'answerArtifacts'
  | 'artifactInventory'
  | 'baselineArtifactInventory'
  | 'hasBaselineAnswer'
> {
  const primary = cleanCandidate ?? cleanOriginal
  const baseline = cleanCandidate && cleanOriginal ? cleanOriginal : undefined
  const out: Pick<
    NonNullable<SharedUserMaterialRecord['sharedResult']>,
    | 'answerOutput'
    | 'answerOutputLength'
    | 'answerOutputTruncated'
    | 'answerOutputSha256'
    | 'baselineOutputLength'
    | 'answerArtifacts'
    | 'artifactInventory'
    | 'baselineArtifactInventory'
    | 'hasBaselineAnswer'
  > = {}
  if (primary?.outputSafe) {
    const full = primary.answer.output
    out.answerOutput =
      full.length > SHARED_OUTPUT_PREVIEW_LIMIT ? full.slice(0, SHARED_OUTPUT_PREVIEW_LIMIT) : full
    out.answerOutputLength = full.length
    out.answerOutputTruncated = full.length > SHARED_OUTPUT_PREVIEW_LIMIT
    out.answerOutputSha256 = createHash('sha256').update(full, 'utf8').digest('hex')
  }
  const primaryInventory = buildSharedArtifactInventory(primary?.answer)
  if (primaryInventory.length) {
    out.artifactInventory = primaryInventory
  }
  if (primary?.answer.artifacts) {
    const inline: Record<string, string> = {}
    for (const [path, content] of Object.entries(primary.answer.artifacts)) {
      if (Object.keys(inline).length >= SHARED_INLINE_ARTIFACT_LIMIT) break
      if (primary.answer.artifactEncodings?.[path] === 'base64') continue
      if (typeof content !== 'string' || content.length > SHARED_INLINE_ARTIFACT_MAX_CHARS) continue
      inline[path] = content
    }
    if (Object.keys(inline).length) out.answerArtifacts = inline
  }
  if (baseline) {
    out.hasBaselineAnswer = true
    if (baseline.outputSafe) {
      out.baselineOutputLength = baseline.answer.output.length
    }
    const baselineInventory = buildSharedArtifactInventory(baseline.answer)
    if (baselineInventory.length) {
      out.baselineArtifactInventory = baselineInventory
    }
  }
  return out
}

function versions(status: Status, harness: Harness) {
  return status.harnesses.find((h) => h.id === harness)?.versions ?? []
}

function thinkingSettings({ actor, planner, status }: Runtime) {
  return {
    plannerThinkingLevel: planner.thinkingLevel ?? status.plannerThinkingLevel ?? 'default',
    actorThinkingLevel: actor.thinkingLevel ?? status.actorThinkingLevel ?? 'default',
  } as const
}

// A saved actor setting can be supported by only one of the installed
// harnesses. Check the actual wire before enqueue and again before dispatch.
function thinkingProblem(runtime: Runtime, harness: Harness, wire: ActorWire, locked?: Run) {
  const levels = thinkingSettings(runtime)
  const { status } = runtime
  const supported = status.harnesses.find(item => item.id === harness)?.wireApis
  if (!supportsActorWire(harness, wire) || (supported && !supported.includes(wire)) ||
      (runtime.actor.wireApi !== undefined && runtime.actor.wireApi !== wire))
    return harnessName(harness) + ' 不支持所选答题协议，请核对模型和底座设置。'
  if (locked) {
    if (locked.actorWireApi === undefined && actorWires(harness).length > 1)
      return '缺少原答题协议记录，请另开一次运行。'
    if ((locked.actorWireApi ?? actorWire(harness)) !== wire)
      return '组件对照需保持原答题协议。'
  }
  for (const [field, label] of [
    ['plannerThinkingLevel', '定制模型'],
    ['actorThinkingLevel', '答题模型'],
  ] as const) {
    if (status[field] !== undefined && levels[field] !== status[field])
      return label + '的思考强度与运行配置不一致，请重新保存模型设置。'
    if (!locked || locked[field] === levels[field]) continue
    // The current model default cannot establish the level used for a recorded run.
    if (locked[field] === undefined)
      return '运行记录缺少' + label + '的思考强度，无法核对原配置。请另开一次运行。'
    return '请先将' + label + '的思考强度恢复为 ' + locked[field] + '。'
  }
  const level = levels.actorThinkingLevel
  if (!supportsThinking(runtime.actor.model, level, wire)) {
    const name = harnessName(harness) + (wire === 'openai-responses' ? '（Responses）' : '（Chat Completions）')
    return '当前答题模型在 ' + name + ' 下不支持所选思考强度，请修改答题模型设置或选择兼容的底座。'
  }
}

function startOperation({ operationId, ...payload }: StartRequest) {
  if (operationId === undefined) return
  if (typeof operationId !== 'string' || !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(operationId))
    throw new RequestError(400, '请求编号必须是 UUID')
  // Compare the entire original request, including private acceptance cases.
  // Only object key order is immaterial. Keep strings, arrays and omissions exact.
  const canonical = JSON.stringify(payload, (_key, value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, value[key]]),
    )
  })
  return { id: operationId.toLowerCase(), digest: createHash('sha256').update(canonical).digest('hex') }
}

function concurrency() {
  const raw = process.env.HG_CUSTOMIZATION_CONCURRENCY?.trim()
  if (!raw) return Infinity
  const value = Number(raw)
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < 1)
    throw new Error('HG_CUSTOMIZATION_CONCURRENCY 需要正整数，留空表示不限同时运行的任务数')
  return value
}

function checkedPlan(scoring: ScoringPlan, fileTask: StartRequest['fileTask'], runtime: Runtime) {
  if ([runtime.planner, runtime.actor].some(({ apiKey }) => privateContent(scoring, apiKey)))
    throw new RequestError(400, '评分方案含有受保护内容。')
  try {
    // bindScoring reads the full plan and checks paths against this task's declared outputs.
    const plan = bindScoring({ fileTask, scoring })
    if (!plan) throw new RequestError(400, '请提供有效的评分方案。')
    validateControls(controlMethods({ fileTask, scoring: plan }), plan.tests ?? [])
    return plan
  } catch (error) {
    if (error instanceof SubmissionIssue) throw new RequestError(400, error.message)
    throw error
  }
}

// Only the service has the saved programs and controls. A continuation can
// opt in to the parent's own plan for an identical request, never a generated
// check, an older revision or a case on the other side of the holdout boundary.
function resolveScoring(
  input: StartRequest,
  previous: Run | undefined,
  runtime: Runtime,
  records: Records,
): StartRequest {
  const earlierDev = (previous?.developmentCases ?? []).map((entry) => entry.case)
  const earlierUserOnly = previous ? records.userVerificationCases(previous.id).map((entry) => entry.case) : []
  function resolve(row: AcceptanceCase | StartRequest, prior?: AcceptanceCase | Run) {
    const prompt = 'prompt' in row ? row.prompt : row.trial
    if (row.reuseScoring) {
      if (
        row.scoring !== undefined ||
        !prior?.scoring ||
        input.dailyRequest !== previous?.dailyRequest ||
        prompt !== ('prompt' in prior ? prior.prompt : prior.trial) ||
        !isDeepStrictEqual(row.fileTask, prior.fileTask) ||
        (row.expected ?? '') !== (prior.expected ?? '')
      )
        throw new RequestError(
          400,
          '沿用评分方案需与上个版本的输入、文件和期望答案一致，请勿同时提供新方案。',
        )
      row.scoring = prior.scoring
    }
    delete row.reuseScoring
    if (row.scoring === undefined) return
    if (!prompt?.trim()) throw new RequestError(400, '请填写评分方案对应的任务输入。')
    if (row.exact) throw new RequestError(400, '评分方案与逐字匹配不能同时使用。')
    row.scoring = checkedPlan(row.scoring, row.fileTask, runtime)
  }
  const draft = { ...input }
  resolve(draft, previous)
  const matchIn = (pool: AcceptanceCase[], row: AcceptanceCase) =>
    pool.find((item) => item.prompt === row.prompt && isDeepStrictEqual(item.fileTask, row.fileTask))
  const resolveCase = (row: AcceptanceCase, purposeHint?: StartRequest['validationPurpose']) => {
    const copy = { ...row }
    // Keep scoring reuse strictly within the same authorization boundary:
    // user_only never crosses into development and vice versa.
    const effective = purposeHint ?? 'user_only'
    const pool = effective === 'development' ? earlierDev : earlierUserOnly
    resolve(copy, matchIn(pool, row))
    return copy
  }
  if (input.validation) draft.validation = resolveCase(input.validation, input.validationPurpose)
  if (input.additionalValidations) {
    draft.additionalValidations = input.additionalValidations.map((item) =>
      resolveCase(item, input.validationPurpose),
    )
  }
  if (input.materialGroups) {
    draft.materialGroups = input.materialGroups.map((group) => ({
      ...group,
      ...(group.cases && { cases: group.cases.map((item) => resolveCase(item, group.purpose)) }),
    }))
  }
  return draft
}

function reuseDependencies(candidate?: Skill[], base?: Run, source?: Run) {
  const locks: Record<string, string> = {}
  for (const skills of [candidate, base?.skills]) {
    if (!skills?.some(skill => skillPackages(skill).length)) continue
    const components = digest(skills.map(componentDigest))
    const lock = resolveDependencies(skills).sha256
    const parent = skills === candidate ? source : base
    const saved = parent?.executionHistory?.findLast(t => t.components === components &&
      t.side === 'candidate' && (t.status === 'completed' || t.status === 'reused') && t.dependencies)
    if (saved && saved.dependencies!.sha256 !== lock) throw new Error('原组件的包内容已变化。')
    locks[components] = lock
  }
  if (Object.keys(locks).length) return locks
}

function validate(
  input: StartRequest,
  previous: Run | undefined,
  runtime: Runtime,
  records: Records,
  hasReviewer: boolean,
  inheritUserCases = false,
) {
  const { status } = runtime
  if (!status.available) throw new RequestError(503, status.problem || '模型服务未就绪')
  if (input.dailyRequest !== undefined && (typeof input.dailyRequest !== 'string' || !input.dailyRequest.trim() ||
      !input.dailyRequest.isWellFormed() || input.dailyRequest.includes('\0') ||
      [runtime.planner, runtime.actor].some(m => privateContent(input.dailyRequest, m.apiKey))))
    throw new RequestError(400, '日常请求应为不含凭据的非空文字。')
  if (!input.goal.trim()) throw new RequestError(400, '请填写定制需求')
  if (input.parentId && !previous) throw new RequestError(404, '未找到原始定制记录')
  if (previous && !terminal(previous.stage)) throw new RequestError(409, '前一次运行仍在进行')
  const taskLocks = new Map<string, string>()
  const plans = new Map<string, EnvironmentPlan>()
  let browserEnvironment: string | undefined
  function bindEnvironment(task: StartRequest['fileTask']) {
    if (task?.service?.browser) browserEnvironment ??= browserDigest()
    const env = task?.environment
    if (!env) return
    const plan = plans.get(env) ?? planEnvironment(env)
    checkEnvironmentOutputs(plan, deliveryPaths(task), task.environmentRequirement)
    plans.set(env, plan)
    taskLocks.set(env, plan.digest)
  }
  const allGroupCases = (input.materialGroups ?? []).flatMap((g) => g.cases ?? [])
  try {
    for (const row of [input, input.validation, ...(input.additionalValidations ?? []), ...allGroupCases]) {
      if (row?.fileTask !== undefined) validateFileTask(row.fileTask)
      bindEnvironment(row?.fileTask)
      if (row?.fileTask?.reply === 'forbidden' && row.expected?.trim())
        throw new Error('禁止提交正文时不能另填正文期望。')
      if (row?.fileTask && row.expected?.trim() && !row.fileTask.reply && !row.scoring)
        row.fileTask = { ...row.fileTask, reply: 'required' }
    }
  } catch (error) {
    throw new RequestError(400, error instanceof Error ? error.message : '文件格式有误')
  }
  if (input.validationPurpose !== undefined && !isMaterialPurpose(input.validationPurpose))
    throw new RequestError(400, '材料用途仅支持 development 或 user_only。')
  if (input.fileTask && !input.trial?.trim()) throw new RequestError(400,
    input.fileTask.environment || input.fileTask.service ? '请说明需要完成的交互任务' : '请说明要对文件执行的操作')
  if (input.expected?.trim() && !input.trial?.trim())
    throw new RequestError(400, '请填写期望答案对应的试用输入')
  if (input.exact && !input.fileTask && !input.expected?.trim())
    throw new RequestError(400, '逐字匹配需要期望答案')
  const project = previous?.projectId ?? previous?.id
  if (input.additionalValidations?.length && !input.validation)
    throw new RequestError(400, '请先填写第一条验证案例')
  if (input.policy === 'repair' && !input.trial?.trim())
    throw new RequestError(400, '请提供需要修复的原始任务')
  if (input.variant && input.omitSkill !== undefined)
    throw new RequestError(400, '请在同一组对照中指定全部改动。')
  if (input.pruneUnusedTools && !input.omitSkill)
    throw new RequestError(400, '只有移除组件时能清理不再使用的工具')
  let normalizedMaterials: ReturnType<typeof normalizeMaterialGroups>
  try {
    normalizedMaterials = normalizeMaterialGroups(input, previous)
  } catch (error) {
    throw new RequestError(400, error instanceof Error ? error.message : '材料分组配置有误')
  }
  const explicitGroupIds = new Set<string>(
    (input.materialGroups ?? []).map((g) => g.id.trim()).filter(Boolean),
  )
  if (input.validation || input.additionalValidations?.length) {
    explicitGroupIds.add('validation-cases')
  }
  const hasRetained = normalizedMaterials.userOnlyCases.length > 0
  const hasSpecifiedDevCase = normalizedMaterials.developmentExtraCases.some(
    ({ case: item }) => !!(item.expected?.trim() || item.scoring || hasFileReference(item.fileTask)),
  )
  const hasInheritedSpecifiedCase = Boolean(
    !input.variant &&
      !input.omitSkill &&
      input.policy === 'specified' &&
      previous &&
      ((inheritUserCases &&
        records
          .userVerificationCases(previous.id)
          .some(
            (entry) =>
              !explicitGroupIds.has(entry.groupId) &&
              !isMaterialGroupRevokedLive(previous, entry.groupId, records),
          )) ||
        (previous.stage === 'waiting' &&
          input.materialGroups === undefined &&
          (previous.developmentCases ?? []).some(
            (entry) =>
              !entry.sharedFromUserVerification &&
              !isMaterialGroupRevokedLive(previous, entry.groupId, records) &&
              !!(entry.case.expected?.trim() || entry.case.scoring || hasFileReference(entry.case.fileTask)),
          ))),
  )
  if (input.policy === 'trial' && hasRetained)
    throw new RequestError(400, '仅试用不执行仅供用户核验任务，请更改策略或移除 user_only 核验案例')
  if (
    !input.variant &&
    !input.omitSkill &&
    input.policy === 'specified' &&
    !hasRetained &&
    !hasSpecifiedDevCase &&
    !hasInheritedSpecifiedCase &&
    !input.scoring &&
    !input.expected?.trim() &&
    !hasFileReference(input.fileTask)
  )
    throw new RequestError(400, '请提供需要核对的期望结果或指定验证案例')
  const trialKey = input.trial?.trim() ? caseKey(input.trial, input.fileTask) : undefined
  const uniqueDev = new Set<string>(trialKey ? [trialKey] : [])
  for (const { case: item } of normalizedMaterials.developmentExtraCases) {
    if (!item.prompt.trim()) throw new RequestError(400, '研发材料分组中的案例请提供非空任务输入')
    const key = caseKey(item.prompt, item.fileTask)
    if (uniqueDev.has(key)) throw new RequestError(400, '请合并输入相同的研发用例')
    uniqueDev.add(key)
  }
  const uniqueUserOnly = new Set<string>()
  for (const { case: item } of normalizedMaterials.userOnlyCases) {
    const { prompt, expected, fileTask, scoring } = item
    const key = caseKey(prompt, fileTask)
    if (uniqueUserOnly.has(key)) throw new RequestError(400, '请合并输入相同的核验用例')
    uniqueUserOnly.add(key)
    if (!prompt.trim() || (!hasFileReference(fileTask) && !scoring && !expected?.trim()))
      throw new RequestError(400, '请同时填写验证输入和判据')
  }
  const skills = components(previous)
  if (
    input.reuseSkill &&
    (!skills.length || (!input.trial?.trim() && !input.deliveryReview) || previous?.goal !== input.goal)
  )
    throw new RequestError(400, '沿用插件需要已生成的版本、相同的需求和一条试用输入（或明确委托交付版独立意见）')
  if (input.reuseSkill && previous) {
    const prevGate = canRunIsolatedUse(previous, records)
    if (!prevGate.allowed) {
      throw new RequestError(409, '来源版本存在生效撤权或必需入口损坏限制，无法复用其组件：' + prevGate.reason)
    }
  }
  const harness = input.harness ?? previous?.harness ?? status.harnesses?.[0]?.id ?? 'codex'
  if (!isHarness(harness)) throw new RequestError(400, '不支持所选答题底座')
  const choices = versions(status, harness)
  const version =
    input.harnessVersion ??
    (previous && (previous.harness ?? 'codex') === harness ? previous.harnessVersion : choices[0])
  if (!version || !choices.includes(version))
    throw new RequestError(400, '请选择本机已安装的 ' + harnessName(harness) + ' 版本')
  // A continuation on the same CLI inherits the recorded wire, not today's
  // default. A new project or change of CLI starts with its configured wire.
  const previousWire = previous && (previous.harness ?? 'codex') === harness ? previous.actorWireApi : undefined
  const defaultWire = status.harnesses.find(item => item.id === harness)?.wireApis?.[0]
  const actorWireApi = input.actorWireApi !== undefined ? input.actorWireApi
    : previousWire ?? runtime.actor.wireApi ?? defaultWire ?? actorWire(harness)
  const problem = thinkingProblem(runtime, harness, actorWireApi, input.omitSkill || input.variant ? previous : undefined)
  if (problem) throw new RequestError(400, problem)
  let resolvedBaselineId: string | undefined
  if (input.baselineId === null) {
    if (input.omitSkill || input.variant)
      throw new RequestError(400, '移除或替换对照不能同时指定对照基线。')
    resolvedBaselineId = undefined
  } else if (input.baselineId !== undefined) {
    const base = typeof input.baselineId === 'string' && input.baselineId.trim()
      ? records.get(input.baselineId)
      : undefined
    if (
      !project ||
      input.omitSkill ||
      input.variant ||
      !base ||
      (base.projectId ?? base.id) !== project ||
      base.stage !== 'ready' ||
      !base.restored ||
      !base.skills?.length ||
      (base.harness ?? 'codex') !== harness ||
      base.harnessVersion !== version
    )
      throw new RequestError(400, '请选择本项目中已重装通过且底座版本相同的对照版本')
    if (!records.archive(base.id))
      throw new RequestError(409, '所选对照版本的交付包缺失或已损坏，不能作为对照基线。')
    const baseGate = canUseAsBaseline(base, records, { explicit: true })
    if (!baseGate.allowed)
      throw new RequestError(409, '所选对照版本不可用：' + baseGate.reason)
    resolvedBaselineId = base.id
  } else if (
    previous &&
    project &&
    !input.reuseSkill &&
    !input.variant &&
    !input.omitSkill &&
    previous.stage !== 'waiting'
  ) {
    const selected = records.projectSelection(project)
    if (!selected || selected.bare) {
      resolvedBaselineId = undefined
    } else {
      const active = records.get(selected.id)
      const noSilentFallback =
        '系统未静默回退到裸底座。请先恢复或切换项目选用版本、显式指定兼容的 baselineId，或显式传入 baselineId: null（CLI 使用 --baseline bare）以裸底座作为对照。'
      if (
        !active ||
        active.stage !== 'ready' ||
        !active.restored ||
        !active.skills?.length ||
        !records.archive(active.id)
      ) {
        throw new RequestError(
          409,
          `项目当前默认选用的对照基线 ${selected.id} 不可用（未完成重装验收、缺少组件或交付包缺失/损坏），${noSilentFallback}`,
        )
      }
      const gate = canUseAsBaseline(active, records, { explicit: false })
      if (!gate.allowed) {
        throw new RequestError(
          409,
          `项目当前默认选用的对照基线 ${selected.id} 不可自动继承（${gate.reason}），${noSilentFallback}`,
        )
      }
      if ((active.harness ?? 'codex') !== harness || active.harnessVersion !== version) {
        throw new RequestError(
          409,
          `项目当前默认选用的对照基线 ${selected.id} 对应 ${active.harness ?? 'codex'} ${active.harnessVersion}，与本次目标底座 ${harness} ${version} 不兼容，${noSilentFallback}`,
        )
      }
      resolvedBaselineId = active.id
    }
  }
  let variantSkills
  if (input.omitSkill !== undefined || input.variant) {
    if (
      !input.reuseSkill ||
      !previous ||
      previous.stage !== 'ready' ||
      (!input.variant && (skills.length < 2 || !skills.some((s) => s.name === input.omitSkill)))
    )
      throw new RequestError(400, '移除对照需要在已完成的多组件版本中指定一个插件')
    if (
      harness !== (previous.harness ?? 'codex') ||
      caseKey(input.trial ?? '', input.fileTask) !== caseKey(previous.trial ?? '', previous.fileTask) ||
      version !== previous.harnessVersion ||
      previous.actor !== status.actor ||
      previous.planner !== status.planner ||
      (previous.modelRoute && previous.modelRoute !== runtime.modelRoute) ||
      !isDeepStrictEqual(input.fileTask, previous.fileTask) ||
      input.trial !== previous.trial
    )
      throw new RequestError(400, '组件对照需保持相同底座、答题模型和试用输入')
    if (input.validation) throw new RequestError(400, '移除对照沿用已有检查，请勿新增验证输入')
    if (
      (input.policy !== undefined && input.policy !== previous.policy) ||
      (input.reference !== undefined && input.reference !== previous.reference) ||
      (input.expected !== undefined && input.expected !== previous.expected) ||
      (input.scoring !== undefined && !isDeepStrictEqual(input.scoring, previous.scoring)) ||
      (input.exact !== undefined && input.exact !== previous.exact)
    )
      throw new RequestError(400, '组件对照沿用原有资料、验收方式和评分要求。')
    // A replay can require an environment used only by a retained private
    // check. Resolve it before queueing without disclosing that check.
    try {
      for (const row of contrastRows(previous, records)) bindEnvironment(row.check.fileTask)
      if (browserEnvironment && browserEnvironment !== previous.browserEnvironment) throw new Error()
      for (const [id, lock] of taskLocks)
        if (previous.taskEnvironments?.[id] !== lock) throw new Error()
    } catch {
      throw new RequestError(409, '对照所需的任务环境不可用或版本已变化，请恢复原授权和配置。')
    }
  }
  let lockedSkills
  if (input.reuseSkill) {
    try {
      const variant =
        input.variant ??
        (input.omitSkill
          ? { remove: [input.omitSkill], pruneUnusedTools: input.pruneUnusedTools }
          : undefined)
      if (variant) variantSkills = makeVariant(skills, variant, harness, project).skills
      // A new child can reinstall the entire parent bundle on another
      // harness. Resolve its grant here, never on resume of the locked job.
      lockedSkills = structuredClone(variantSkills ?? checkSelection(assembleComponents(skills, harness), project))
    } catch (err) {
      throw new RequestError(400, err instanceof Error ? err.message : '所选组件不满足安装要求')
    }
  }
  const base = variantSkills ? previous : resolvedBaselineId ? records.get(resolvedBaselineId) : undefined
  try {
    return {
      version, project, harness, actorWireApi, variantSkills, taskLocks, browserEnvironment, lockedSkills,
      baselineId: resolvedBaselineId,
      packages: reuseDependencies(lockedSkills, base, previous),
      materials: normalizedMaterials,
    }
  } catch {
    throw new RequestError(409, '无法确认复用组件的运行依赖，请恢复原安装与包版本后重试。')
  }
}

export class Workflow {
  runtime: Runtime
  records: Records
  engines: Engines
  private jobs = new Map<string, { run: Run; controller: AbortController; done: Promise<void>; cancelRequested: boolean }>()
  // Unified registry for runs, regrade, scoped regrade, delivery-checks, and user-verification.
  private activeOperations = new Map<string, ActiveOperationEntry>()
  private activeScopedRegrades = new Map<string, Set<number>>()
  private storageErrors = new Map<string, { at: number; message: string }>()
  private readonly capacity = concurrency()
  private closing = false
  private dispatching = false
  constructor(runtime: Runtime, records: Records, engines: Engines, options?: { deferDispatch: boolean }) {
    experimentScheduler(records)
    this.runtime = runtime
    this.records = records
    this.engines = engines
    if (!options?.deferDispatch) this.activate()
  }
  // The launcher waits for its listeners before claiming potentially billable work.
  activate() {
    if (this.closing || this.dispatching) return
    this.dispatching = true
    this.wake()
  }
  get busy() {
    return !this.dispatching || this.closing || this.activeOperations.size > 0
  }
  listOperations(): ActiveOperationInfo[] {
    return Array.from(this.activeOperations.values(), ({ operationId, kind, runId, startedAt, status }) => ({
      operationId,
      kind,
      runId,
      startedAt,
      status,
    }))
  }
  getOperation(operationId: string): ActiveOperationInfo | undefined {
    const entry = this.activeOperations.get(operationId) ?? this.activeOperations.get(operationId.toLowerCase())
    if (!entry) return undefined
    const { operationId: id, kind, runId, startedAt, status } = entry
    return { operationId: id, kind, runId, startedAt, status }
  }
  async cancelOperation(operationId: string): Promise<ActiveOperationInfo> {
    const entry = this.activeOperations.get(operationId) ?? this.activeOperations.get(operationId.toLowerCase())
    if (!entry) throw new RequestError(404, '未找到正在进行的该操作。')
    entry.status = 'cancelling'
    const info: ActiveOperationInfo = {
      operationId: entry.operationId,
      kind: entry.kind,
      runId: entry.runId,
      startedAt: entry.startedAt,
      status: 'cancelling',
    }
    if (entry.cancel) {
      await entry.cancel()
    } else {
      if (!entry.controller.signal.aborted) {
        entry.controller.abort(new DOMException('Cancelled', 'AbortError'))
      }
      await entry.done.catch(() => {})
    }
    return info
  }
  unconfirmedStorageError(id: string): { at: number; message: string } | undefined {
    return this.storageErrors.get(id)
  }
  unconfirmedStorageErrors(): { runId: string; at: number; message: string }[] {
    return Array.from(this.storageErrors.entries(), ([runId, info]) => ({ runId, ...info }))
  }
  private abortRunDeliveryCheck(runId: string) {
    const entry = this.activeOperations.get('delivery:' + runId)
    if (entry && !entry.controller.signal.aborted) {
      entry.status = 'cancelling'
      entry.controller.abort(new DOMException('Cancelled', 'AbortError'))
    }
  }
  async verifyComponents(run: Run, input: { archiveSha256: string; probes: unknown[] }, client?: AbortSignal) {
    assertNotSnapshotArchived(run)
    const id = 'delivery:' + run.id
    if (!this.dispatching || this.closing) throw new RequestError(503, '定制服务暂不可用。')
    if (this.activeOperations.has(id)) throw new RequestError(409, '该交付包正在补验，请稍后查看记录。')
    if (this.activeOperations.size >= this.capacity)
      throw new RequestError(409, '当前并发任务已达上限，请稍后再试。')
    const archive = run.stage === 'ready' && this.records.archive(run.id, input.archiveSha256)
    if (!archive || input.archiveSha256 !== run.delivery?.archiveSha256)
      throw new RequestError(409, '请确认运行已交付且使用本次原始 ZIP 的摘要。')
    const controller = new AbortController()
    const signals: AbortSignal[] = [controller.signal]
    if (client) signals.push(client)
    if (this.runtime.timeoutMs) signals.push(AbortSignal.timeout(this.runtime.timeoutMs))
    const signal = AbortSignal.any(signals)
    if (signal.aborted) throw new RequestError(408, '补验已取消，未派发请求。')
    const done = verifyComponentSupplement(archive, input.probes, this.runtime, signal)
    this.activeOperations.set(id, {
      operationId: id,
      kind: 'delivery-checks',
      runId: run.id,
      startedAt: Date.now(),
      status: 'running',
      controller,
      done,
      remoteModelAffected: false,
    })
    try {
      const receipt = await done.catch(() => {
        if (!signal.aborted) throw new RequestError(400, '请核对交付包、组件入口和公开检查样例。')
      })
      if (!receipt || signal.aborted) throw new RequestError(408, '补验已取消或超时，未保存未完成的检查。')
      if (receipt.archiveSha256 !== input.archiveSha256)
        throw new RequestError(409, '补验包与原交付记录不一致。')
      this.records.recordSupplement(run.id, receipt)
      return receipt
    } finally {
      this.activeOperations.delete(id)
      this.wake()
    }
  }
  regradeReceipt(run: Run, operationId: string, inputDigest?: string) {
    if (typeof operationId !== 'string' || !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(operationId))
      throw new RequestError(400, '复评请求编号必须是 UUID。')
    const id = operationId.toLowerCase()
    const result = this.records.regradeRequest(run, id, inputDigest)
    if (result === 'conflict') throw new RequestError(409, '该复评编号对应的输入或原始记录不同，未再次复评。')
    if (result === 'started' && this.activeOperations.has(id))
      throw new RequestError(409, '复评仍在进行中，请稍后按原编号查询。')
    if (result === 'started' || result === 'unknown')
      throw new RequestError(409, '上次复评结果未知，可能已计费。未再次派发，请核对后再决定是否另行复评。')
    if (result === 'failed')
      throw new RequestError(409, '上次复评未通过，原判保持不变。请核对方案后使用新编号。')
    return result
  }
  async regrade(
    run: Run,
    input: { operationId?: string; comparison: number; reason: string; scoring: ScoringPlan },
    client?: AbortSignal,
  ) {
    assertNotSnapshotArchived(run)
    const { operationId = randomUUID(), ...payload } = input
    const inputDigest = digest(payload)
    const saved = this.regradeReceipt(run, operationId, inputDigest)
    if (saved) return saved
    const id = operationId.toLowerCase()
    if (!this.dispatching || this.closing) throw new RequestError(503, '定制服务暂不可用。')
    if (run.stage !== 'ready' && run.stage !== 'unchanged')
      throw new RequestError(409, '请在本次定制完成后复评。')
    const row = run.comparisons?.[input.comparison - 1]
    if (!Number.isSafeInteger(input.comparison) || input.comparison < 1 || row?.kind !== 'development' || row.observeOnly)
      throw new RequestError(400, '请选择已完成且已评分的公开案例进行复评。')
    assertRegradeAuthorized(run, [row], this.records)
    const { planner, actor, timeoutMs } = this.runtime
    if (!input.reason.trim() || [planner, actor].some(({ apiKey }) => privateContent(input.reason, apiKey)))
      throw new RequestError(400, '请说明复评依据，勿包含受保护内容。')
    const scoring = checkedPlan(input.scoring, row.check.fileTask, this.runtime)
    if (scoring.criteria.some((c) => c.kind === 'model')) {
      const perm = canCallModelDestination(planner.baseUrl, effectiveOutboundPolicy(run, this.records))
      if (!perm.allowed) throw new RequestError(409, perm.reason)
    }
    const { receipts, findReceipt } = collectRegradeReceipts(run, [row], this.records)
    const verifySaved = () => {
      for (const item of [row, ...(row.repetitions ?? [])]) {
        for (const side of ['original', 'candidate'] as const) {
          const attempt = item.executionIds?.[side]
          const answer = item[side]
          if (!attempt || !answer) continue
          const ticket = findReceipt(item, side)
          try {
            if (!ticket || ticket.side !== side || ticket.answerDigest !== digest(answer))
              throw new Error()
            verifySubmission(this.records.environmentRoot, run.projectId ?? run.id, ticket, answer)
          } catch {
            throw new RequestError(409, '答卷与封存证据不一致或证据缺失，未派发复评。')
          }
        }
      }
    }
    verifySaved()
    if (this.activeOperations.size >= this.capacity)
      throw new RequestError(409, '当前并发任务已达上限，请稍后再试。')
    const controller = new AbortController()
    const signals: AbortSignal[] = [controller.signal]
    if (client) signals.push(client)
    if (timeoutMs) signals.push(AbortSignal.timeout(timeoutMs))
    const signal = AbortSignal.any(signals)
    // This is a separate report on the saved answers. Never enqueue, select,
    // run the actor or persist a replacement for the original measurement.
    const preview = structuredClone(row)
    // Private controls from the original review belong to the old version.
    // A caller-supplied script must never receive their sample answers.
    if (preview.review) delete preview.review.controls
    if (signal.aborted) throw new RequestError(408, '复评已取消，未派发请求。')
    if (!this.records.beginRegrade(run, input.comparison, id, inputDigest)) {
      const concurrent = this.regradeReceipt(run, id, inputDigest)
      if (concurrent) return concurrent
      throw new RequestError(409, '复评请求状态已变化，请按原编号查询。')
    }
    const beforeModelCall = () => {
      const latest = this.records.get(run.id) ?? run
      assertNotSnapshotArchived(latest)
      const liveRow = latest.comparisons?.[input.comparison - 1] ?? row
      assertRegradeAuthorized(latest, [liveRow], this.records)
      const perm = canCallModelDestination(planner.baseUrl, effectiveOutboundPolicy(latest, this.records))
      if (!perm.allowed) throw new RequestError(409, perm.reason)
    }
    const usageDelta = { calls: 0, input: 0, output: 0 }
    const onUsage = ({ input: inTokens, output: outTokens }: { input: number; output: number }) => {
      usageDelta.calls++
      usageDelta.input += inTokens
      usageDelta.output += outTokens
    }
    const persistUsage = () => {
      if (usageDelta.calls <= 0) return
      const delta = { ...usageDelta }
      usageDelta.calls = 0
      usageDelta.input = 0
      usageDelta.output = 0
      this.records.mutateRun(run.id, (latest) => {
        applyGradingUsage(latest, delta)
        return {
          result: undefined,
          persist: true,
          ...(latest.stage === 'ready' && { archive: this.records.archive(latest.id) }),
        }
      })
      const updated = this.records.get(run.id)
      if (updated) {
        run.usage = updated.usage
        run.usageByWork = updated.usageByWork
      }
    }
    const done = withActivity({ work: 'grading' }, () =>
      regradeSavedComparison(
        preview,
        { reason: input.reason, scoring },
        {
          model: planner,
          signal,
          grade: this.engines.grade,
          receipts,
          verifySaved,
          beforeModelCall,
          onUsage,
        },
      ),
    )
    this.activeOperations.set(id, {
      operationId: id,
      kind: 'regrade',
      runId: run.id,
      startedAt: Date.now(),
      status: 'running',
      controller,
      done,
      remoteModelAffected: true,
    })
    try {
      const result = await done
      signal.throwIfAborted()
      const latest = this.records.get(run.id) ?? run
      assertNotSnapshotArchived(latest)
      assertRegradeAuthorized(latest, [latest.comparisons?.[input.comparison - 1] ?? row], this.records)
      const report = this.records.saveRegrade(
        latest,
        input.comparison,
        input.reason,
        comparisonSnapshot(result, true),
        id,
      )
      persistUsage()
      return report
    } catch (error) {
      if (!isStorageError(error)) {
        try {
          persistUsage()
        } catch {
          /* Preserve original error if storage is unavailable */
        }
        try {
          this.records.stopRegrade(
            id,
            !signal.aborted && (error instanceof SubmissionIssue || error instanceof RequestError) ? 'failed' : 'unknown',
          )
        } catch {
          /* Preserve original error if storage is unavailable */
        }
      }
      if (error instanceof StorageUnavailableError || isStorageError(error)) throw error
      if (signal.aborted)
        throw new RequestError(
          408,
          '复评已取消或超时，结果未知，可能已计费。原判保持不变，请按编号 ' + id + ' 查询。',
        )
      if (error instanceof RequestError) throw error
      if (error instanceof SubmissionIssue) throw new RequestError(400, error.message)
      throw new RequestError(500, '复评结果未知，可能已计费。原判保持不变，请按编号 ' + id + ' 查询。')
    } finally {
      this.activeOperations.delete(id)
      this.wake()
    }
  }
  scopedRegradeReceipt(run: Run, operationId: string, inputDigest?: string): ScopedRegradeResponse | undefined {
    if (typeof operationId !== 'string' || !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(operationId)) {
      throw new RequestError(400, '范围重判请求编号必须是 UUID。')
    }
    const opId = operationId.toLowerCase()
    const saved = this.records.scopedRegradeRequest<ScopedRegradeResponse>(opId)
    if (!saved) return undefined
    if (saved.runId !== run.id) {
      if (inputDigest === undefined) return undefined
      throw new RequestError(409, '该范围重判编号已用于其他运行，未再次派发。')
    }
    if (inputDigest !== undefined && saved.digest !== inputDigest) {
      throw new RequestError(409, '该范围重判编号对应的输入或范围与原请求不同，未再次派发。')
    }
    if (saved.status === 'completed' && saved.result) return saved.result
    if (saved.status === 'started') {
      if (this.activeOperations.has(opId)) {
        throw new RequestError(409, '范围重判仍在进行中，请稍后按原编号查询。')
      }
      throw new RequestError(409, '上次范围重判结果未知，可能已计费。未再次派发，请核对后再决定是否使用新编号。')
    }
    if (saved.status === 'unknown') {
      throw new RequestError(409, '上次范围重判结果未知，可能已计费。未再次派发，请核对后再决定是否使用新编号。')
    }
    throw new RequestError(409, saved.error || '上次范围重判未完成，请核对方案后使用新编号。')
  }
  async regradeScoped(
    run: Run,
    input: { operationId?: string; comparisons: number[]; reason: string; scoring: ScoringPlan },
    client?: AbortSignal,
  ): Promise<ScopedRegradeResponse> {
    assertNotSnapshotArchived(run)
    if (run.stage !== 'ready' && run.stage !== 'unchanged')
      throw new RequestError(409, '只能在已完成版本上执行共同判据范围重判。')
    if (!input.reason.trim()) throw new RequestError(400, '请说明共同判据更正的具体依据。')
    const indices = [...new Set(input.comparisons)].sort((a, b) => a - b)
    if (!indices.length || indices.some((n) => !Number.isSafeInteger(n) || n < 1 || n > (run.comparisons?.length ?? 0)))
      throw new RequestError(400, '请提供有效的受影响案例序号列表（从 1 开始）。')
    const operationId = input.operationId ?? randomUUID()
    if (typeof operationId !== 'string' || !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(operationId)) {
      throw new RequestError(400, '范围重判请求编号必须是 UUID。')
    }
    const opId = operationId.toLowerCase()
    const inputDigest = digest({ comparisons: indices, reason: input.reason.trim(), scoring: input.scoring })
    const existingReceipt = this.scopedRegradeReceipt(run, opId, inputDigest)
    if (existingReceipt) return existingReceipt
    if (!this.dispatching || this.closing) throw new RequestError(503, '定制服务暂不可用。')

    const zeroBased = indices.map((n) => n - 1)
    const affectedRows = zeroBased.map((idx) => run.comparisons![idx]!)
    if (affectedRows.some((row) => row.observeOnly)) {
      throw new RequestError(400, '仅观察未评分的记录不能执行共同判据范围重判。')
    }
    assertRegradeAuthorized(run, affectedRows, this.records)
    const scoring = checkedPlan(input.scoring, affectedRows[0]!.check.fileTask, this.runtime)
    for (const extraRow of affectedRows.slice(1)) {
      if (!isDeepStrictEqual(extraRow.check.fileTask, affectedRows[0]!.check.fileTask)) {
        checkedPlan(input.scoring, extraRow.check.fileTask, this.runtime)
      }
    }
    if (scoring.criteria.some((c) => c.kind === 'model')) {
      const perm = canCallModelDestination(this.runtime.planner.baseUrl, effectiveOutboundPolicy(run, this.records))
      if (!perm.allowed) throw new RequestError(409, perm.reason)
    }
    const { receipts, findReceipt } = collectRegradeReceipts(run, affectedRows, this.records)
    const verifySaved = () => {
      for (const row of affectedRows) {
        for (const item of [row, ...(row.repetitions ?? [])]) {
          for (const side of ['original', 'candidate'] as const) {
            const attempt = item.executionIds?.[side]
            const answer = item[side]
            if (!attempt || !answer) continue
            const ticket = findReceipt(item, side)
            try {
              if (!ticket || ticket.side !== side || ticket.answerDigest !== digest(answer)) {
                throw new Error()
              }
              verifySubmission(this.records.environmentRoot, run.projectId ?? run.id, ticket, answer)
            } catch {
              throw new RequestError(409, '答卷与封存证据不一致或证据缺失，未派发重判。')
            }
          }
        }
      }
    }
    verifySaved()
    if (this.activeOperations.size >= this.capacity) {
      throw new RequestError(409, '当前并发任务已达上限，请稍后再试。')
    }
    let activeSet = this.activeScopedRegrades.get(run.id)
    if (activeSet && zeroBased.some((idx) => activeSet!.has(idx))) {
      throw new RequestError(
        409,
        '受影响案例正在执行其他判据更正，请等待完成并刷新后再提交，未覆盖或重复调用模型。',
      )
    }
    const controller = new AbortController()
    const signals: AbortSignal[] = [controller.signal]
    if (client) signals.push(client)
    if (this.runtime.timeoutMs) signals.push(AbortSignal.timeout(this.runtime.timeoutMs))
    const signal = AbortSignal.any(signals)
    if (signal.aborted) throw new RequestError(408, '范围重判已取消，未派发请求。')

    if (!this.records.beginScopedRegrade(opId, run.id, inputDigest)) {
      const concurrent = this.scopedRegradeReceipt(run, opId, inputDigest)
      if (concurrent) return concurrent
      throw new RequestError(409, '范围重判请求状态已变化，请按原编号查询。')
    }
    if (!activeSet) {
      activeSet = new Set<number>()
      this.activeScopedRegrades.set(run.id, activeSet)
    }
    for (const idx of zeroBased) activeSet.add(idx)

    const usageDelta = { calls: 0, input: 0, output: 0 }
    const onUsage = ({ input: inTokens, output: outTokens }: { input: number; output: number }) => {
      usageDelta.calls++
      usageDelta.input += inTokens
      usageDelta.output += outTokens
    }
    const persistRemainingUsage = () => {
      if (usageDelta.calls <= 0) return
      const delta = { ...usageDelta }
      usageDelta.calls = 0
      usageDelta.input = 0
      usageDelta.output = 0
      this.records.mutateRun(run.id, (latest) => {
        applyGradingUsage(latest, delta)
        return {
          result: undefined,
          persist: true,
          ...(latest.stage === 'ready' && { archive: this.records.archive(latest.id) }),
        }
      })
      const updated = this.records.get(run.id)
      if (updated) {
        run.usage = updated.usage
        run.usageByWork = updated.usageByWork
      }
    }

    const work = (async (): Promise<ScopedRegradeResponse> => {
      const expectedDigests = zeroBased.map((idx) => digest(run.comparisons![idx]))
      const cloned = structuredClone(run.comparisons!)
      const beforeByIndex = new Map(zeroBased.map((idx) => [idx, rowVerdictStatuses(run.comparisons![idx])]))
      let controlBlock: RequestError | undefined
      const beforeModelCall = () => {
        const live = this.records.get(run.id) ?? run
        assertNotSnapshotArchived(live)
        const liveRows = zeroBased
          .map((i) => live.comparisons?.[i])
          .filter((r): r is Comparison => Boolean(r))
        try {
          assertRegradeAuthorized(live, liveRows.length ? liveRows : affectedRows, this.records)
          const perm = canCallModelDestination(this.runtime.planner.baseUrl, effectiveOutboundPolicy(live, this.records))
          if (!perm.allowed) throw new RequestError(409, perm.reason)
        } catch (err) {
          if (err instanceof RequestError) controlBlock = err
          throw err
        }
      }
      const result = await withActivity({ work: 'grading' }, () =>
        regradeScopedCriterion(
          cloned,
          zeroBased,
          { reason: input.reason.trim(), scoring },
          {
            model: this.runtime.planner,
            signal,
            grade: this.engines.grade,
            receipts,
            verifySaved,
            beforeModelCall,
            onUsage,
          },
        ),
      )
      signal.throwIfAborted()
      // Atomically verify CAS pre-image digests and merge ONLY completed targeted indices under
      // SQLite BEGIN IMMEDIATE so overlapping concurrent corrections never clobber each other
      // and partial failures preserve all already-paid completed rows.
      const pendingUsage = { ...usageDelta }
      this.records.mutateRun(
        run.id,
        (latest) => {
          assertNotSnapshotArchived(latest)
          const latestRows = zeroBased
            .map((i) => latest.comparisons?.[i])
            .filter((r): r is Comparison => Boolean(r))
          assertRegradeAuthorized(latest, latestRows.length ? latestRows : affectedRows, this.records)
          if (controlBlock && result.updatedIndices.length === 0) throw controlBlock
          if (!latest.comparisons || latest.comparisons.length !== cloned.length) {
            throw new RequestError(409, '重判期间比较记录已变化，未覆盖原结果。')
          }
          for (let i = 0; i < zeroBased.length; i++) {
            const idx = zeroBased[i]!
            if (digest(latest.comparisons[idx]) !== expectedDigests[i]) {
              throw new RequestError(
                409,
                '受影响案例在重判期间已被其他更正更新，未覆盖已有原判与更正记录。请刷新后基于最新记录重新提交。',
              )
            }
          }
          if (pendingUsage.calls > 0) {
            applyGradingUsage(latest, pendingUsage)
          }
          const now = Date.now()
          const comparisons = latest.comparisons
          // Save ALL completed rows even on partial failure so paid work is never discarded.
          for (const idx of result.updatedIndices) {
            comparisons[idx] = cloned[idx]!
          }
          const succeededComparisons = new Set(result.updatedIndices.map((i) => i + 1))
          const prev = latest.regradeSuspension
          const failedMap = new Map<number, { comparison: number; reason: string }>()
          for (const item of prev?.failedComparisons ?? []) {
            if (!succeededComparisons.has(item.comparison)) failedMap.set(item.comparison, item)
          }
          for (const { index, reason } of result.failedIndices) {
            const comparison = index + 1
            failedMap.set(comparison, { comparison, reason })
          }
          const remainingFailed = [...failedMap.values()].sort((a, b) => a.comparison - b.comparison)
          const remainingPending = [
            ...new Set([
              ...(prev?.affectedComparisons ?? []).filter((c) => !succeededComparisons.has(c)),
              ...indices.filter((c) => !succeededComparisons.has(c)),
              ...failedMap.keys(),
            ]),
          ].sort((a, b) => a - b)

          if (remainingFailed.length === 0 && remainingPending.length === 0) {
            delete latest.regradeSuspension
          } else {
            const gaps = buildSuspensionGaps(remainingPending, remainingFailed)
            latest.regradeSuspension = {
              at: now,
              reason: input.reason.trim(),
              affectedComparisons: remainingPending,
              failedComparisons: remainingFailed,
              gaps,
            }
          }

          const hasFieldReport = Boolean(latest.acceptance?.field?.report)
          const revisions = (latest.opinionRevisions ??= [])
          const updatedComparisons = result.updatedIndices.map((i) => i + 1)
          const evidenceRefs = indices.map((comparison) => {
            const row = comparisons[comparison - 1]
            return {
              comparison,
              ...(row?.caseId || row?.publicCase?.id ? { caseId: row.caseId ?? row.publicCase?.id } : {}),
              ...(row?.grading?.version && { criteriaVersion: row.grading.version }),
            }
          })

          const supersededSet = new Set(revisions.map((r) => r.supersedes).filter(Boolean))
          const priorServiceRegrade = [...revisions]
            .reverse()
            .find((r) => r.author === 'service' && r.trigger === 'regrade' && !supersededSet.has(r.id))
          if (hasFieldReport) {
            // Preserve field.report readable with per-opinion invalidation/suspension via opinions.ts
            // rather than blindly wiping unrelated opinions or overwriting global decision inconsistently.
            const projected = projectRunOpinions(latest, this.records, this.runtime, { reader: 'development' })
            if (projected.decision) {
              latest.decision = projected.decision
              if (
                projected.decision === 'adopt' ||
                projected.decision === 'keep' ||
                projected.decision === 'alternatives'
              ) {
                latest.recommendation = projected.decision
              } else {
                delete latest.recommendation
              }
            }
            const revLimitations = latest.regradeSuspension ? [...latest.regradeSuspension.gaps] : []
            revisions.push({
              id: randomUUID(),
              at: now,
              author: 'service',
              ...(priorServiceRegrade && { supersedes: priorServiceRegrade.id }),
              area: 'note',
              basis: result.suspended
                ? `共同判据重判已完成 ${updatedComparisons.length ? '#' + updatedComparisons.join('、#') : '0 项'}，以下案例尚未完成并按范围暂缓关联意见：${latest.regradeSuspension!.gaps.join('；')}（${input.reason.trim()}）`
                : `已完成受影响案例（#${indices.join('、#')}）按同一新判据重判：${input.reason.trim()}`,
              evidenceRefs,
              limitations: revLimitations,
              trigger: 'regrade',
            })
          } else {
            const afterByIndex = new Map(
              result.updatedIndices.map((idx) => [idx, rowVerdictStatuses(comparisons[idx])]),
            )
            const anyFlipped = result.updatedIndices.some((idx) =>
              verdictStatusesChanged(beforeByIndex.get(idx)!, afterByIndex.get(idx)!),
            )
            const priorDecision = latest.decision
            const selectedSide: 'original' | 'candidate' =
              priorDecision === 'keep'
                ? 'original'
                : latest.stage === 'ready' || latest.skills?.length || latest.versionKind === 'bare'
                  ? 'candidate'
                  : 'original'
            const degraded = result.updatedIndices.some((idx) => {
              const statuses = afterByIndex.get(idx)!
              if (priorDecision === 'alternatives') {
                return sideDegraded(statuses, 'candidate') && sideDegraded(statuses, 'original')
              }
              return sideDegraded(statuses, selectedSide)
            })
            const baselineSkills = components(latest.baselineId ? this.records.get(latest.baselineId) : undefined)
            const recomputed = latest.skills
              ? resultSummary(
                  latest.comparisons,
                  latest.policy ?? 'independent',
                  latest.coverage,
                  { baseline: baselineSkills, candidate: latest.skills },
                  latest,
                )
              : originalSummary(latest.comparisons, latest.policy ?? 'independent', latest.coverage, latest)
            let opinionDecision: OpinionRevision['decision']
            let opinionLimitations: string[] = []
            if (result.updatedIndices.length > 0 && (anyFlipped || degraded)) {
              latest.assessment = recomputed.assessment
              if (degraded || recomputed.decision === 'no_selection') {
                opinionDecision = 'no_selection'
                latest.decision = 'no_selection'
                delete latest.recommendation
                const note = degraded
                  ? '共同判据重判后受影响案例（含复答）存在未通过或未定结论，原推荐已失效。'
                  : '共同判据重判后受影响案例结论发生变化，原推荐不再成立。'
                latest.conclusion = recomputed.conclusion ? note + ' ' + recomputed.conclusion : note
                opinionLimitations = [...new Set([note, ...recomputed.limitations])]
                latest.limitations = [...new Set([...(latest.limitations ?? []), ...opinionLimitations])]
              } else {
                opinionDecision = recomputed.decision
                latest.decision = recomputed.decision
                latest.recommendation = recomputed.decision
                opinionLimitations = [...recomputed.limitations]
                if (recomputed.conclusion) latest.conclusion = recomputed.conclusion
                if (recomputed.limitations.length) {
                  latest.limitations = [...new Set([...(latest.limitations ?? []), ...recomputed.limitations])]
                }
              }
            } else {
              if (result.updatedIndices.length > 0) latest.assessment = recomputed.assessment
              const currentDecision =
                latest.decision === 'adopt' ||
                latest.decision === 'keep' ||
                latest.decision === 'alternatives'
                  ? latest.decision
                  : undefined
              const stillSupported =
                recomputed.decision === 'adopt' ||
                recomputed.decision === 'keep' ||
                recomputed.decision === 'alternatives'
              opinionDecision = currentDecision && stillSupported ? currentDecision : 'no_selection'
              if (opinionDecision === 'no_selection' && currentDecision) {
                latest.decision = 'no_selection'
                delete latest.recommendation
              }
            }
            if (latest.regradeSuspension) {
              latest.decision = 'no_selection'
              delete latest.recommendation
              opinionDecision = 'no_selection'
              opinionLimitations = [...new Set([...opinionLimitations, ...latest.regradeSuspension.gaps])]
            }
            revisions.push({
              id: randomUUID(),
              at: now,
              author: 'service',
              ...(priorServiceRegrade && { supersedes: priorServiceRegrade.id }),
              area: 'selection',
              basis: result.suspended
                ? `共同判据重判部分失败（已完成 ${updatedComparisons.length ? '#' + updatedComparisons.join('、#') : '0 项'}；${input.reason.trim()}），已保留已完成项并暂缓未完成范围建议。`
                : `已完成受影响案例（#${indices.join('、#')}）按同一新判据原子重判：${input.reason.trim()}`,
              decision: opinionDecision,
              evidenceRefs,
              limitations: opinionLimitations,
              trigger: 'regrade',
            })
          }
          latest.updatedAt = now
          latest.activities.push({
            role: 'service',
            at: now,
            text: result.suspended
              ? `共同判据重判已保存已完成项（${updatedComparisons.length ? '#' + updatedComparisons.join('、#') : '无'}），未完成范围已暂缓：${latest.regradeSuspension!.gaps.join('；')}`
              : latest.regradeSuspension
                ? `已按共同判据原子重判案例 #${indices.join('、#')}（含配对双侧与复答）；其余待重判项仍暂缓建议：${latest.regradeSuspension.gaps.join('；')}`
                : `已按共同判据原子重判案例 #${indices.join('、#')}（含配对双侧与复答）。`,
          })
          // Keep the delivered ZIP strictly immutable across opinion & grading revisions.
          return {
            result: undefined,
            persist: true,
            ...(latest.stage === 'ready' && { archive: this.records.archive(latest.id) }),
          }
        },
        { authChanged: true },
      )
      if (pendingUsage.calls > 0) {
        usageDelta.calls = 0
        usageDelta.input = 0
        usageDelta.output = 0
        const updated = this.records.get(run.id)
        if (updated) {
          run.usage = updated.usage
          run.usageByWork = updated.usageByWork
        }
      }
      const response: ScopedRegradeResponse = {
        operationId: opId,
        ...result,
        updatedComparisons: result.updatedIndices.map((i) => i + 1),
        failedComparisons: result.failedIndices.map(({ index, reason }) => ({ comparison: index + 1, reason })),
      }
      this.records.finishScopedRegrade(opId, 'completed', response)
      return response
    })()

    this.activeOperations.set(opId, {
      operationId: opId,
      kind: 'regrade-scoped',
      runId: run.id,
      startedAt: Date.now(),
      status: 'running',
      controller,
      done: work,
      remoteModelAffected: true,
    })

    try {
      return await work
    } catch (error) {
      if (!isStorageError(error)) {
        try {
          persistRemainingUsage()
        } catch {
          /* Preserve original error if storage is unavailable */
        }
        try {
          const failStatus =
            !signal.aborted && (error instanceof SubmissionIssue || error instanceof RequestError)
              ? 'failed'
              : 'unknown'
          this.records.finishScopedRegrade(
            opId,
            failStatus,
            undefined,
            error instanceof Error ? error.message : '范围重判未完成。',
          )
        } catch {
          /* Preserve original error if storage is unavailable */
        }
      }
      if (error instanceof StorageUnavailableError || isStorageError(error)) throw error
      if (signal.aborted) {
        throw new RequestError(
          408,
          '范围重判已取消或超时，结果未知，可能已计费。请按编号 ' + opId + ' 查询。',
        )
      }
      if (error instanceof RequestError) throw error
      if (error instanceof SubmissionIssue) throw new RequestError(400, error.message)
      throw error
    } finally {
      this.activeOperations.delete(opId)
      const currentSet = this.activeScopedRegrades.get(run.id)
      if (currentSet) {
        for (const idx of zeroBased) currentSet.delete(idx)
        if (currentSet.size === 0) this.activeScopedRegrades.delete(run.id)
      }
      this.wake()
    }
  }
  previewVariant(previous: Run, variant: NonNullable<StartRequest['variant']>) {
    const { variantSkills } = validate(
      {
        parentId: previous.id,
        reuseSkill: true,
        goal: previous.goal,
        harness: previous.harness,
        harnessVersion: previous.harnessVersion,
        trial: previous.trial,
        fileTask: previous.fileTask,
        variant,
      },
      previous,
      this.runtime,
      this.records,
      false,
    )
    return {
      components: variantSkills!.map(({ name }) => name),
      ...(variant.bare && { versionKind: 'bare', removed: components(previous).map(({ name }) => name) }),
    }
  }
  start(input: StartRequest) {
    const previous = input.parentId ? this.records.get(input.parentId) : undefined
    if (previous?.stage === 'waiting' && isSnapshotArchived(previous)) {
      throw new RequestError(
        409,
        '该待澄清记录来自历史时点快照归档（只读），不可原地答复或写入后续链接；请新建独立委托。',
      )
    }
    const question = previous?.stage === 'waiting' ? previous : undefined
    const operation = startOperation(input)
    // Editors and the CLI can answer the same question through /runs.
    // Different transport request IDs must still identify one answer.
    const response = question && (operation ?? startOperation({ ...input, operationId: randomUUID() }))!
    if (question?.conversation?.nextRunId && (!operation || !this.records.operationRunId(operation.id))) {
      const child = this.records.get(question.conversation.nextRunId)
      if (child && question.responseDigest === response?.digest) {
        if (operation) this.records.recordRepeat(operation, child)
        return child
      }
      throw new RequestError(409, '问题已有答复，请从后续版本继续定制。')
    }
    let preparedUserCases: UserVerificationCaseRecord[] = []
    const entry = this.records.enqueue(
      operation,
      () => {
        if (!this.dispatching) throw new RequestError(503, '服务正在启动')
        if (this.closing) throw new RequestError(503, '服务即将停止')
        const { run, userOnlyCases } = this.prepare(input, previous, {
          inheritUserCases: Boolean(previous && !input.variant && !input.omitSkill),
        })
        preparedUserCases = userOnlyCases
        if (question && response) {
          const thread = (question.conversation ??= { revision: 1, messages: [] })
          thread.nextRunId = run.id
          question.responseDigest = response.digest
          question.updatedAt = Date.now()
          question.activities.push({
            at: question.updatedAt,
            role: 'service',
            text: '已通过编辑器或命令行确认要求，后续工作转入版本 ' + run.conversation!.revision + '。',
          })
        }
        return run
      },
      question,
      () => preparedUserCases,
    )
    if (!entry) throw new RequestError(409, '该请求编号已用于其他输入，请核对原请求或使用新的编号')
    return entry.created ? this.schedule(entry.run) : entry.run
  }
  message(
    id: string,
    input: { operationId: string; text: string; allowOutboundSearch?: boolean; resolvesClarification?: boolean },
  ) {
    if (this.closing || !this.dispatching) throw new RequestError(503, '定制服务暂不可用。')
    const job = this.jobs.get(id)
    const initial = this.records.get(id)
    if (!initial) throw new RequestError(404, '运行不存在')
    assertNotSnapshotArchived(initial)
    const { operationId, text } = input
    if (!messageAllowed(text, this.runtime.actor.apiKey, this.runtime.planner.apiKey))
      throw new RequestError(400, '请输入消息，勿包含凭据。')
    if (typeof operationId !== 'string' || !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(operationId))
      throw new RequestError(400, '请求编号必须是 UUID')
    const key = operationId.toLowerCase()
    const { message, resume } = this.records.mutateRun<{ message?: ProjectMessage; resume?: boolean }>(id, (run) => {
      assertNotSnapshotArchived(run)
      const thread = (run.conversation ??= { revision: 1, messages: [] })
      const prior = thread.messages.find((m) => m.id === key)
      if (prior) {
        if (prior.runId !== id || prior.text !== text ||
          Boolean(prior.allowOutboundSearch) !== (input.allowOutboundSearch === true) ||
          (prior.resolvesClarification !== false) !== (input.resolvesClarification !== false))
          throw new RequestError(409, '消息编号已用于其他内容、用途或联网授权。')
        return { result: {}, persist: false }
      }
      if (thread.nextRunId) throw new RequestError(409, '本次需求已有后续版本，请打开新版本后再发消息。')
      if (job?.controller.signal.aborted || run.stage === 'pausing' ||
          (terminal(run.stage) && run.stage !== 'waiting' &&
            !(run.resumable && ['paused', 'failed'].includes(run.stage))))
        throw new RequestError(409, '当前版本无法接收消息，请从已有版本继续定制。')

      const locked = thread.closingCutoffSequence !== undefined
      const resume = !locked && run.stage === 'waiting' && input.resolvesClarification !== false
      if (resume && run.replyMode !== 'message')
        throw new RequestError(409, '请先编辑并核对本版本的委托输入和判据。')
      const now = Date.now()
      const message: ProjectMessage = {
        id: key, runId: id, text, sequence: maxMessageSequence(run) + 1, createdAt: now,
        state: 'received',
        ...(input.allowOutboundSearch && { allowOutboundSearch: true }),
        ...(input.resolvesClarification === false && { resolvesClarification: false }),
        ...(locked && { afterClosingCutoff: true }),
        ...(resume && { resolvesClarification: true, inReplyTo: run.question }),
      }
      thread.messages.push(message)
      run.updatedAt = now
      if (resume) {
        run.stage = 'queued'
        delete run.question
        delete run.replyMode
        delete run.decision
        delete run.nextAction
        delete run.resumedAt
        delete run.deadlineAt
        run.activities.push({ role: 'service', at: now, text: '已收到澄清答复，主 Agent 将从当前进度继续。' })
      }
      return { result: { message, resume } }
    })
    if (message && job && !resume) {
      const thread = (job.run.conversation ??= { revision: 1, messages: [] })
      if (!thread.messages.some((m) => m.id === key)) thread.messages.push(structuredClone(message))
    }
    if (resume && !job) this.wake()
    return this.records.get(id)!
  }

  // Direct local controls: tighten outbound destinations independently of settings
  // write lock and without waiting for running/queued jobs to finish (Section 6.1 & 7.1).
  private validateOutboundPatch(patch: unknown, fieldHint: string): Partial<OutboundPolicy> {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw new RequestError(400, `请提供至少一项有效的外发控制策略（${fieldHint}）。`)
    }
    const raw = patch as Record<string, unknown>
    const allowedKeys = new Set(['remoteModel', 'toolNetwork', 'hostedSearch'])
    const unknown = Object.keys(raw).filter((k) => !allowedKeys.has(k))
    if (unknown.length) {
      throw new RequestError(400, `外发控制策略包含不支持的字段：${unknown.join('、')}。`)
    }
    const clean: Partial<OutboundPolicy> = {}
    for (const key of ['remoteModel', 'toolNetwork', 'hostedSearch'] as const) {
      if (raw[key] !== undefined) {
        if (typeof raw[key] !== 'boolean') {
          throw new RequestError(400, `外发策略字段 ${key} 必须为布尔值。`)
        }
        clean[key] = raw[key]
      }
    }
    if (!Object.keys(clean).length) {
      throw new RequestError(400, `请至少指定一项有效的外发控制策略（${fieldHint}）。`)
    }
    return clean
  }

  private abortRemoteWork(targetRunId?: string) {
    const plannerRemote = !isLoopbackUrl(this.runtime.planner.baseUrl)
    const actorRemote = !isLoopbackUrl(this.runtime.actor.baseUrl)
    if (!plannerRemote && !actorRemote) return
    for (const entry of this.activeOperations.values()) {
      if (targetRunId && entry.runId !== targetRunId) continue
      if (entry.kind === 'run') {
        if (!entry.controller.signal.aborted) {
          entry.controller.abort(new DOMException('Pause', 'PauseError'))
        }
        continue
      }
      if (!entry.remoteModelAffected) continue
      const affected =
        entry.kind === 'user-verification' ? actorRemote || plannerRemote : plannerRemote
      if (affected && !entry.controller.signal.aborted) {
        entry.status = 'cancelling'
        entry.controller.abort(new DOMException('OutboundBlocked', 'AbortError'))
      }
    }
  }

  restrictServiceOutbound(patch: Partial<OutboundPolicy> & { allowWiden?: boolean }) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw new RequestError(400, '请至少指定一项有效的外发控制策略。')
    }
    const { allowWiden, ...rawChanges } = patch as Record<string, unknown>
    if (allowWiden !== undefined && typeof allowWiden !== 'boolean') {
      throw new RequestError(400, 'allowWiden 必须为布尔值。')
    }
    const changes = this.validateOutboundPatch(rawChanges, 'remoteModel/toolNetwork/hostedSearch')
    const current = effectiveOutboundPolicy(undefined, this.records)
    if (!allowWiden && !isTighteningOutbound(current, changes)) {
      throw new RequestError(400, '扩大外发授权须由有权用户显式确认（allowWiden=true）。')
    }
    const next: OutboundPolicy = {
      ...current,
      ...changes,
      updatedAt: Date.now(),
      updatedBy: 'user_control',
    }
    this.records.saveServiceOutboundPolicy(next)
    if (changes.remoteModel === false) this.abortRemoteWork()
    return next
  }

  updateRunControls(
    id: string,
    input:
      | { action: 'restrict_outbound'; outboundPolicy?: Partial<OutboundPolicy>; allowWiden?: boolean }
      | { action: 'revoke_material'; groupId?: string; reason?: string }
      | { action: 'share_user_cases'; caseIds?: string[]; includeResult?: boolean; note?: string }
      | { action: 'block_publication'; reason?: string },
  ) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new RequestError(400, '控制请求体格式无效。')
    }
    const raw = input as Record<string, unknown>
    const allowedFieldsByAction: Record<string, Set<string>> = {
      restrict_outbound: new Set(['action', 'outboundPolicy', 'allowWiden']),
      revoke_material: new Set(['action', 'groupId', 'reason']),
      share_user_cases: new Set(['action', 'caseIds', 'includeResult', 'note']),
      block_publication: new Set(['action', 'reason']),
    }
    const allowedFields = typeof raw.action === 'string' ? allowedFieldsByAction[raw.action] : undefined
    if (!allowedFields) throw new RequestError(400, '未知的控制操作。')
    const unexpected = Object.keys(raw).filter((key) => raw[key] !== undefined && !allowedFields.has(key))
    if (unexpected.length) {
      throw new RequestError(400, `控制操作 ${raw.action} 不支持参数：${unexpected.join('、')}。`)
    }
    const job = this.jobs.get(id)
    const initial = this.records.get(id)
    if (!initial) throw new RequestError(404, '运行不存在')
    assertNotSnapshotArchived(initial)
    const now = Date.now()
    const syncControlsToJob = (updated: Run) => {
      if (!job) return
      job.run.outboundPolicy = updated.outboundPolicy
      job.run.materialGroups = updated.materialGroups
      job.run.materialReceipt = updated.materialReceipt
      job.run.publicationBlocked = updated.publicationBlocked
      job.run.sharedUserMaterials = updated.sharedUserMaterials
      job.run.developmentCases = updated.developmentCases
      job.run.revocationGeneration = updated.revocationGeneration
    }
    if (input.action === 'restrict_outbound') {
      if (input.allowWiden !== undefined && typeof input.allowWiden !== 'boolean') {
        throw new RequestError(400, 'allowWiden 必须为布尔值。')
      }
      const policyPatch = this.validateOutboundPatch(input.outboundPolicy, 'outboundPolicy')
      const current = effectiveOutboundPolicy(initial, this.records)
      if (!input.allowWiden && !isTighteningOutbound(current, policyPatch)) {
        throw new RequestError(400, '扩大该运行的外发授权须由有权用户显式确认（allowWiden=true）。')
      }
      const nextPolicy: OutboundPolicy = {
        ...current,
        ...policyPatch,
        updatedAt: now,
        updatedBy: 'user_control',
      }
      this.records.mutateRun(
        id,
        (run) => {
          assertNotSnapshotArchived(run)
          run.outboundPolicy = nextPolicy
          if (run.materialGroups) {
            run.materialReceipt = buildMaterialReceipt(run.materialGroups, run.outboundPolicy, {
              remotePlanner: !isLoopbackUrl(this.runtime.planner.baseUrl),
              remoteActor: !isLoopbackUrl(this.runtime.actor.baseUrl),
              searchLabel: this.runtime.status.search?.label,
            })
          }
          run.updatedAt = now
          run.activities.push({
            role: 'service',
            at: now,
            text: '已通过直接控制更新本运行的外发许可，新限制立即对后续调用、重试和恢复生效。',
          })
          return { result: undefined, persist: true }
        },
        { authChanged: true },
      )
      const updated = this.records.get(id)!
      syncControlsToJob(updated)
      if (policyPatch.remoteModel === false) this.abortRemoteWork(id)
      return updated
    }
    if (input.action === 'revoke_material') {
      if (typeof input.groupId !== 'string' || !input.groupId.trim()) {
        throw new RequestError(400, '请指定要撤权的材料分组编号（groupId）。')
      }
      if (input.reason !== undefined && typeof input.reason !== 'string') {
        throw new RequestError(400, '撤权说明（reason）必须为字符串。')
      }
      const groupId = input.groupId.trim()
      const reason = (input.reason ?? '').trim() || '用户撤回该组材料权限。'
      this.records.mutateRun(
        id,
        (run) => {
          assertNotSnapshotArchived(run)
          const group = run.materialGroups?.find((g) => g.id === groupId)
          if (!group) throw new RequestError(404, '未找到指定的材料分组。')
          group.revokedAt = now
          group.revokedReason = reason
          group.allowOutboundSearch = false
          group.allowDistribution = false
          run.revocationGeneration = (run.revocationGeneration ?? 0) + 1
          run.materialReceipt = buildMaterialReceipt(
            run.materialGroups!,
            effectiveOutboundPolicy(run, this.records),
            {
              remotePlanner: !isLoopbackUrl(this.runtime.planner.baseUrl),
              remoteActor: !isLoopbackUrl(this.runtime.actor.baseUrl),
              searchLabel: this.runtime.status.search?.label,
            },
          )
          run.updatedAt = now
          run.activities.push({
            role: 'service',
            at: now,
            text: `已撤回材料组「${group.label}」的读取、使用与外发许可，受影响的新动作与导出已立即阻止。`,
          })
          return { result: undefined, persist: true }
        },
        { authChanged: 'global' },
      )
      const updated = this.records.get(id)!
      syncControlsToJob(updated)
      return updated
    }
    if (input.action === 'share_user_cases') {
      if (
        !Array.isArray(input.caseIds) ||
        !input.caseIds.length ||
        input.caseIds.some((cid) => typeof cid !== 'string' || !cid.trim())
      ) {
        throw new RequestError(400, '请指定至少一条要显式分享给研发的用户核验案例编号（caseIds）。')
      }
      if (input.includeResult !== undefined && typeof input.includeResult !== 'boolean') {
        throw new RequestError(400, 'includeResult 必须为布尔值。')
      }
      if (input.note !== undefined && typeof input.note !== 'string') {
        throw new RequestError(400, '分享说明（note）必须为字符串。')
      }
      const requestedIds = [...new Set(input.caseIds.map((cid) => cid.trim()))]
      const allUserCases = this.records.userVerificationCases(id)
      const byId = new Map(allUserCases.map((entry) => [entry.id, entry]))
      const selected: UserVerificationCaseRecord[] = []
      for (const cid of requestedIds) {
        const found = byId.get(cid)
        if (!found) throw new RequestError(404, `未找到仅供用户核验案例 ${cid}。`)
        if (isMaterialGroupRevokedLive(initial, found.groupId, this.records)) {
          throw new RequestError(409, `案例 ${cid} 所属材料组已被撤权，无法分享。`)
        }
        selected.push(found)
      }
      const includeResult = Boolean(input.includeResult)
      const note = input.note?.trim() || undefined
      const userReport = includeResult ? this.records.userVerificationReport(id) : undefined
      const resultByCase = new Map((userReport?.results ?? []).map((r) => [r.caseId, r]))
      const secrets = [this.runtime.planner.apiKey, this.runtime.actor.apiKey]
      this.records.mutateRun(
        id,
        (run) => {
          assertNotSnapshotArchived(run)
          // Plan §5.3: Sharing after this run's bundle is already packaged provides input for
          // subsequent development without retroactively restricting re-download of the original bundle.
          const alreadyPackaged = run.stage === 'ready' || run.packagedAt !== undefined
          const devCases = (run.developmentCases ??= [])
          const sharedList = (run.sharedUserMaterials ??= [])
          const existingDevIds = new Set(devCases.map((entry) => entry.id))
          for (const item of selected) {
            const shareId = randomUUID()
            const result = includeResult ? resultByCase.get(item.id) : undefined
            const cleanCandidate = result ? sanitizeSharedAnswer(result.candidate, secrets) : undefined
            const cleanOriginal = result ? sanitizeSharedAnswer(result.original, secrets) : undefined
            const sharedPreview = result ? summarizeSharedAnswers(cleanCandidate, cleanOriginal) : undefined
            const originalRecord: SharedUserOriginalRecord = {
              shareId,
              sourceRunId: run.id,
              groupId: item.groupId,
              caseId: item.id,
              sharedAt: now,
              sharedBy: 'user',
              includeResult,
              ...(note && { note }),
              case: structuredClone(item.case),
              ...(result && {
                result: {
                  status: result.status,
                  reason: result.reason,
                  targetKind: result.targetKind,
                  ...(result.targetCandidate !== undefined && { targetCandidate: result.targetCandidate }),
                  ...(result.archiveSha256 && { archiveSha256: result.archiveSha256 }),
                  ...(result.executionId && { executionId: result.executionId }),
                  ...(result.baselineExecutionId && { baselineExecutionId: result.baselineExecutionId }),
                  checkedAt: result.checkedAt,
                  method: result.method,
                  ...(result.originalVerdict && { originalVerdict: structuredClone(result.originalVerdict) }),
                  ...(result.candidateVerdict && { candidateVerdict: structuredClone(result.candidateVerdict) }),
                  ...(cleanOriginal && { original: cleanOriginal.answer }),
                  ...(cleanCandidate && { candidate: cleanCandidate.answer }),
                },
              }),
            }
            this.records.saveSharedOriginal(originalRecord, run.id)
            const sharedRecord: SharedUserMaterialRecord = {
              id: shareId,
              sourceRunId: run.id,
              groupId: item.groupId,
              caseId: item.id,
              sharedAt: now,
              sharedBy: 'user',
              includeResult,
              ...(note && { note }),
              case: structuredClone(item.case),
              originalAvailable: true,
              ...(alreadyPackaged && { sharedAfterPackaging: true }),
              ...(result && {
                sharedResult: {
                  status: result.status,
                  reason: result.reason,
                  targetKind: result.targetKind,
                  ...(result.targetCandidate !== undefined && { targetCandidate: result.targetCandidate }),
                  ...(result.archiveSha256 && { archiveSha256: result.archiveSha256 }),
                  ...(result.executionId && { executionId: result.executionId }),
                  ...(result.baselineExecutionId && { baselineExecutionId: result.baselineExecutionId }),
                  checkedAt: result.checkedAt,
                  method: result.method,
                  ...sharedPreview,
                },
              }),
            }
            sharedList.push(sharedRecord)
            if (!alreadyPackaged && !existingDevIds.has(item.id)) {
              devCases.push({
                id: item.id,
                groupId: item.groupId,
                case: structuredClone(item.case),
                sharedFromUserVerification: {
                  sourceRunId: run.id,
                  sourceGroupId: item.groupId,
                  sourceCaseId: item.id,
                  sharedAt: now,
                  includeResult,
                  ...(note && { note }),
                },
              })
              existingDevIds.add(item.id)
            }
            const group = run.materialGroups?.find((g) => g.id === item.groupId)
            if (group) {
              group.sharedCaseIds = [...new Set([...(group.sharedCaseIds ?? []), item.id])]
            }
          }
          if (run.materialGroups) {
            run.materialReceipt = buildMaterialReceipt(
              run.materialGroups,
              effectiveOutboundPolicy(run, this.records),
              {
                remotePlanner: !isLoopbackUrl(this.runtime.planner.baseUrl),
                remoteActor: !isLoopbackUrl(this.runtime.actor.baseUrl),
                searchLabel: this.runtime.status.search?.label,
              },
            )
          }
          run.updatedAt = now
          run.activities.push({
            role: 'service',
            at: now,
            text: `有权用户已显式分享 ${selected.length} 条核验案例（${selected.map((c) => c.id).join('、')}）给后续研发${includeResult ? '（含对应核验结果）' : ''}，未选定案例继续隔离${alreadyPackaged ? '，原交付包下载权限不受影响' : ''}。`,
          })
          return { result: undefined, persist: true }
        },
        { authChanged: true },
      )
      const updated = this.records.get(id)!
      syncControlsToJob(updated)
      return updated
    }
    if (input.action === 'block_publication') {
      if (input.reason !== undefined && typeof input.reason !== 'string') {
        throw new RequestError(400, '禁止发布说明（reason）必须为字符串。')
      }
      const reason = (input.reason ?? '').trim() || '用户通过直接控制禁止对外导出与发布。'
      this.records.mutateRun(
        id,
        (run) => {
          assertNotSnapshotArchived(run)
          run.publicationBlocked = { at: now, reason, by: 'user' }
          run.updatedAt = now
          run.activities.push({
            role: 'service',
            at: now,
            text: '已登记禁止导出/发布控制，该版本交付包不再对外导出或公开发布（不影响隔离试用、只读报告、项目选用与内部重判）。',
          })
          return { result: undefined, persist: true }
        },
        { authChanged: 'global' },
      )
      const updated = this.records.get(id)!
      syncControlsToJob(updated)
      return updated
    }
    throw new RequestError(400, '未知的控制操作。')
  }

  addOpinionRevision(
    id: string,
    input: {
      author: OpinionRevision['author']
      supersedes?: string
      rebuts?: string
      area?: OpinionRevision['area']
      target?: OpinionRevision['target']
      action?: OpinionRevision['action']
      condition?: string
      basis: string
      decision?: OpinionRevision['decision']
      evidenceRefs?: OpinionRevision['evidenceRefs']
      originalRefs?: OpinionRevision['originalRefs']
      limitations?: string[]
      trigger?: OpinionRevision['trigger']
    },
  ): OpinionRevision {
    const initial = this.records.get(id)
    if (!initial) throw new RequestError(404, '运行不存在')
    assertNotSnapshotArchived(initial)
    return this.records.mutateRun(
      id,
      (latest) => {
        assertNotSnapshotArchived(latest)
        if (latest.stage !== 'ready' && latest.stage !== 'unchanged') {
          throw new RequestError(409, '仅可在已完成版本上登记有出处的意见更正或补充意见。')
        }
        const check = validateOpinionRevisionInput(latest, input, this.records)
        if (!check.ok) throw new RequestError(400, check.error)
        const resolvedArea =
          input.area ?? (!input.rebuts && input.decision !== undefined ? ('selection' as const) : undefined)
        let resolvedTarget = input.target
        if (resolvedArea === 'reuse' && !resolvedTarget && input.supersedes) {
          const prior = projectRunOpinions(latest, undefined, undefined, { reader: 'development' })
            .opinions.find((op) => op.id === input.supersedes)
          if (prior?.target && (prior.target.kind === 'candidate' || prior.target.kind === 'baseline')) {
            resolvedTarget = prior.target
          }
        }
        const list = (latest.opinionRevisions ??= [])
        const now = Date.now()
        const entry: OpinionRevision = {
          id: randomUUID(),
          at: now,
          author: input.author,
          ...(input.supersedes?.trim() && { supersedes: input.supersedes.trim() }),
          ...(input.rebuts?.trim() && { rebuts: input.rebuts.trim() }),
          ...(resolvedArea && { area: resolvedArea }),
          ...(resolvedTarget && { target: resolvedTarget }),
          ...(input.action && { action: input.action }),
          ...(input.condition?.trim() && { condition: input.condition.trim() }),
          basis: input.basis.trim(),
          ...(input.decision && { decision: input.decision }),
          ...(input.evidenceRefs?.length && { evidenceRefs: input.evidenceRefs }),
          ...(input.originalRefs?.length && { originalRefs: input.originalRefs }),
          limitations: (input.limitations ?? []).filter((s) => typeof s === 'string' && s.trim()),
          ...(input.trigger && { trigger: input.trigger }),
        }
        list.push(entry)
        latest.updatedAt = now
        // Updating advice never mutates the verified archive ZIP or changes user's project selection.
        return {
          result: entry,
          persist: true,
          ...(latest.stage === 'ready' && { archive: this.records.archive(latest.id) }),
        }
      },
      { authChanged: true },
    )
  }

  async runUserVerification(id: string, client?: AbortSignal) {
    if (!this.dispatching || this.closing) throw new RequestError(503, '定制服务暂不可用。')
    const run = this.records.get(id)
    if (!run) throw new RequestError(404, '运行不存在')
    assertNotSnapshotArchived(run)
    if (run.stage !== 'ready' && run.stage !== 'unchanged')
      throw new RequestError(409, '请在受测版本锁定并完成后执行仅供用户核验任务。')
    const opId = 'user-verification:' + id
    if (this.activeOperations.has(opId))
      throw new RequestError(409, '该版本正在执行仅供用户核验任务，请稍后查看结果。')
    if (this.activeOperations.size >= this.capacity)
      throw new RequestError(409, '当前并发任务已达上限，请稍后再试。')
    const targetKind = run.versionKind === 'bare'
      ? 'bare'
      : run.reuseSkill
        ? 'reused_bundle'
        : run.stage === 'unchanged'
          ? 'baseline'
          : 'candidate'
    const baseline = components(run.baselineId ? this.records.get(run.baselineId) : undefined)
    const archiveBytes = run.stage === 'ready' ? this.records.archive(run.id) : undefined
    const controller = new AbortController()
    const signals: AbortSignal[] = [controller.signal]
    if (client) signals.push(client)
    if (this.runtime.timeoutMs) signals.push(AbortSignal.timeout(this.runtime.timeoutMs))
    const signal = AbortSignal.any(signals)
    if (signal.aborted) throw new RequestError(408, '用户核验已取消，未派发请求。')
    const done = runUserVerification({
      run,
      runtime: this.runtime,
      records: this.records,
      engines: this.engines,
      targetKind,
      targetCandidate: run.selectedAttempt,
      skills: run.skills ?? [],
      baseline,
      archiveBytes,
      archiveSha256: run.delivery?.archiveSha256,
      signal,
    })
    this.activeOperations.set(opId, {
      operationId: opId,
      kind: 'user-verification',
      runId: id,
      startedAt: Date.now(),
      status: 'running',
      controller,
      done,
      remoteModelAffected: true,
    })
    try {
      const report = await done
      if (!report) throw new RequestError(404, '本次委托没有仅供用户核验的材料。')
      return report
    } catch (error) {
      if (error instanceof StorageUnavailableError || isStorageError(error)) throw error
      if (signal.aborted) throw new RequestError(408, '用户核验已取消或超时，结果未知。')
      throw error
    } finally {
      this.activeOperations.delete(opId)
      this.wake()
    }
  }

  private advance(run: Run, updates: ProjectMessage[]) {
    const thread = run.conversation!
    const parent = { ...run, activities: [...run.activities], resumable: false }
    parent.stage = 'cancelled'
    stopClock(parent, Date.now())
    parent.updatedAt = Date.now()
    const savedRequirements = this.records.requirements(run)
    const { sharedDevelopmentCases, ...baseRequirements } = savedRequirements ?? {}
    const input = continuation(
      run,
      updates,
      savedRequirements ? (baseRequirements as StartRequest) : undefined,
    )
    if (input.materialGroups?.length) {
      const activeGroups = input.materialGroups.filter(
        (g) => g.id !== 'shared-user-materials' && !isMaterialGroupRevokedLive(run, g.id, this.records),
      )
      if (activeGroups.length) input.materialGroups = activeGroups
      else delete input.materialGroups
    }
    if (isMaterialGroupRevokedLive(run, 'validation-cases', this.records)) {
      delete input.validation
      delete input.additionalValidations
    }
    const { run: next, userOnlyCases } = this.prepare(input, parent, {
      inheritUserCases: true,
      ...(sharedDevelopmentCases?.length && { sharedDevelopmentCases }),
    })
    next.researchGoalRunId = run.goalAllowOutboundSearch ? run.id : run.researchGoalRunId
    const revision = next.conversation!.revision
    const changed = new Map(updates.map((m) => [m.id, m]))
    const messages = thread.messages.map((m) => {
      const update = changed.get(m.id)
      return update ? { ...update, state: 'applied' as const, revision } : m
    })
    parent.conversation = { ...thread, nextRunId: next.id, messages }
    next.conversation = { revision, previousRunId: run.id, messages }
    if (updates.some((m) => m.checkCriteria)) {
      next.replyMode = 'revision'
      next.resumable = false
      next.stage = 'waiting'
      next.decision = 'clarify'
      next.question = '补充内容可能影响原任务或判据。请编辑并核对日常请求、试用、期望结果、评分和保留案例后再开始。'
      next.activities.push({ at: next.updatedAt, role: 'service', text: next.question })
    }
    parent.activities.push({
      at: parent.updatedAt,
      role: 'service',
      text: '后续工作已转入需求版本 ' + revision + '。',
    })
    this.records.enqueue(undefined, () => next, parent, userOnlyCases)
    Object.assign(run, parent)
  }

  private prepare(
    input: StartRequest,
    previous?: Run,
    options?: { inheritUserCases?: boolean; sharedDevelopmentCases?: DevelopmentCaseRecord[] },
  ): { run: Run; userOnlyCases: UserVerificationCaseRecord[] } {
    const { status } = this.runtime
    if (input.reuseSkill && previous) {
      if (input.dailyRequest !== undefined && previous.dailyRequest !== input.dailyRequest)
        throw new RequestError(400, '沿用插件试用或比较组件时请保留原日常请求。要改用其他请求，请更新需求。')
      input = { ...input, dailyRequest: previous.dailyRequest }
    }
    input = resolveScoring(input, previous, this.runtime, this.records)
    const deliveryReview = !input.variant && !input.omitSkill && needsDeliveryReview(input)
    const hasReviewer = deliveryReview && !!this.engines.acceptanceSession
    const {
      version, project, harness, actorWireApi, variantSkills, taskLocks, lockedSkills, browserEnvironment, baselineId, packages, materials,
    } = validate(input, previous, this.runtime, this.records, hasReviewer, Boolean(options?.inheritUserCases))
    const outboundPolicy = resolveOutboundPolicy(input.outboundPolicy, previous?.outboundPolicy)
    // Carry forward explicitly shared user-verification cases from non-revoked parent groups
    // on ordinary continuations (never unshared user_only cases, never revoked groups, and
    // never widening outbound/distribution permissions).
    const carriedSharedMaterials: SharedUserMaterialRecord[] = []
    const carriedSharedDevCases: DevelopmentCaseRecord[] = [...materials.developmentExtraCases]
    const carriedGroups: MaterialGroupPolicy[] = [...materials.groups]
    const prevGroupsById = new Map((previous?.materialGroups ?? []).map((g) => [g.id, g]))
    const trialKey = input.trial?.trim() ? caseKey(input.trial, input.fileTask) : undefined
    const existingDevKeys = new Set(carriedSharedDevCases.map((c) => caseKey(c.case.prompt, c.case.fileTask)))
    const existingDevIds = new Set(carriedSharedDevCases.map((c) => c.id))
    // On waiting clarification when input.materialGroups is omitted, preserve non-revoked
    // extra development groups (and their developmentCases) so answering a question never
    // silently drops authorized development groups.
    if (
      previous?.stage === 'waiting' &&
      input.materialGroups === undefined &&
      !input.variant &&
      !input.omitSkill &&
      input.policy !== 'trial'
    ) {
      const explicitValidationProvided = Boolean(input.validation || input.additionalValidations?.length)
      for (const prevGroup of previous.materialGroups ?? []) {
        if (prevGroup.purpose !== 'development' || isMaterialGroupRevokedLive(previous, prevGroup.id, this.records)) continue
        if (prevGroup.id === 'validation-cases' && explicitValidationProvided) continue
        const groupCases = (previous.developmentCases ?? []).filter(
          (entry) => entry.groupId === prevGroup.id && !entry.sharedFromUserVerification,
        )
        let targetGroup = carriedGroups.find((g) => g.id === prevGroup.id)
        if (!targetGroup) {
          targetGroup = {
            ...structuredClone(prevGroup),
            caseCount: 0,
            sharedCaseIds: undefined,
          }
          delete targetGroup.sharedCaseIds
          carriedGroups.push(targetGroup)
        }
        for (const entry of groupCases) {
          const key = caseKey(entry.case.prompt, entry.case.fileTask)
          if (key === trialKey || existingDevIds.has(entry.id) || existingDevKeys.has(key)) continue
          carriedSharedDevCases.push(structuredClone(entry))
          existingDevIds.add(entry.id)
          existingDevKeys.add(key)
          targetGroup.caseCount++
        }
      }
    }
    if (previous && !input.variant && !input.omitSkill) {
      const verifyLiveSharedSource = (
        localGroupId: string,
        sourceRunId: string,
        sourceGroupId: string,
      ): { allowed: boolean; allowOutboundSearch: boolean; allowDistribution: boolean; label?: string } => {
        if (
          isMaterialGroupRevokedLive(previous, localGroupId, this.records) ||
          isSharedMaterialRevoked(previous, { groupId: localGroupId, sourceRunId, sourceGroupId }, this.records)
        ) {
          return { allowed: false, allowOutboundSearch: false, allowDistribution: false }
        }
        const originRun = sourceRunId === previous.id ? previous : this.records.get(sourceRunId)
        if (!originRun || isMaterialGroupRevokedLive(originRun, sourceGroupId, this.records)) {
          return { allowed: false, allowOutboundSearch: false, allowDistribution: false }
        }
        const livePolicy = resolveGroupSource(originRun, sourceGroupId, this.records)
        if (!livePolicy.usable || livePolicy.revoked) {
          return { allowed: false, allowOutboundSearch: false, allowDistribution: false }
        }
        const originGroup = originRun.materialGroups?.find((g) => g.id === sourceGroupId)
        const prevGroup = prevGroupsById.get(localGroupId)
        return {
          allowed: true,
          allowOutboundSearch: Boolean(
            livePolicy.allowOutboundSearch && (prevGroup ? prevGroup.allowOutboundSearch : false),
          ),
          allowDistribution: Boolean(
            livePolicy.allowDistribution && (prevGroup ? prevGroup.allowDistribution : false),
          ),
          label: prevGroup?.label || originGroup?.label,
        }
      }
      const ensureSharedGroup = (
        groupId: string,
        caseId: string,
        policy: { allowOutboundSearch: boolean; allowDistribution: boolean; label?: string },
      ) => {
        let targetGroup = carriedGroups.find((g) => g.id === groupId)
        if (!targetGroup) {
          targetGroup = {
            id: groupId,
            label: policy.label || '用户显式分享核验材料',
            purpose: 'user_only',
            releaseTiming: 'explicit_user_share',
            mandatory: false,
            allowOutboundSearch: policy.allowOutboundSearch,
            allowDistribution: policy.allowDistribution,
            caseCount: 0,
            sharedCaseIds: [caseId],
          }
          carriedGroups.push(targetGroup)
        } else {
          targetGroup.sharedCaseIds = [...new Set([...(targetGroup.sharedCaseIds ?? []), caseId])]
          if (!policy.allowOutboundSearch) targetGroup.allowOutboundSearch = false
          if (!policy.allowDistribution) targetGroup.allowDistribution = false
        }
      }

      for (const entry of previous.sharedUserMaterials ?? []) {
        const live = verifyLiveSharedSource(entry.groupId, entry.sourceRunId, entry.groupId)
        if (!live.allowed) continue
        const { sharedAfterPackaging: _, ...carriedEntry } = structuredClone(entry)
        carriedSharedMaterials.push(carriedEntry)
        ensureSharedGroup(entry.groupId, entry.caseId, live)
        const key = caseKey(entry.case.prompt, entry.case.fileTask)
        if (!existingDevIds.has(entry.caseId) && !existingDevKeys.has(key)) {
          carriedSharedDevCases.push({
            id: entry.caseId,
            groupId: entry.groupId,
            case: structuredClone(entry.case),
            sharedFromUserVerification: {
              sourceRunId: entry.sourceRunId,
              sourceGroupId: entry.groupId,
              sourceCaseId: entry.caseId,
              sharedAt: entry.sharedAt,
              includeResult: entry.includeResult,
              ...(entry.note && { note: entry.note }),
            },
          })
          existingDevIds.add(entry.caseId)
          existingDevKeys.add(key)
        }
      }
      for (const entry of [...(options?.sharedDevelopmentCases ?? []), ...(previous.developmentCases ?? [])]) {
        const shared = entry.sharedFromUserVerification
        if (!shared) continue
        const live = verifyLiveSharedSource(entry.groupId, shared.sourceRunId, shared.sourceGroupId)
        if (!live.allowed) continue
        const key = caseKey(entry.case.prompt, entry.case.fileTask)
        if (existingDevIds.has(entry.id) || existingDevKeys.has(key)) continue
        ensureSharedGroup(entry.groupId, shared.sourceCaseId, live)
        carriedSharedDevCases.push(structuredClone(entry))
        existingDevIds.add(entry.id)
        existingDevKeys.add(key)
      }
    }
    const explicitGroupIds = new Set<string>(
      (input.materialGroups ?? []).map((g) => g.id.trim()).filter(Boolean),
    )
    if (input.validation || input.additionalValidations?.length) {
      explicitGroupIds.add('validation-cases')
    }
    const finalUserCases: UserVerificationCaseRecord[] = [...materials.userOnlyCases]
    if (options?.inheritUserCases && previous && input.policy !== 'trial') {
      const existingUserIds = new Set(finalUserCases.map((entry) => entry.id))
      const existingUserKeys = new Set(finalUserCases.map((entry) => caseKey(entry.case.prompt, entry.case.fileTask)))
      const inherited = this.records
        .userVerificationCases(previous.id)
        .filter(
          (entry) =>
            !explicitGroupIds.has(entry.groupId) &&
            !isMaterialGroupRevokedLive(previous, entry.groupId, this.records) &&
            carriedGroups.find((g) => g.id === entry.groupId)?.purpose !== 'development',
        )
      const countsByGroup = new Map<string, number>()
      for (const entry of inherited) {
        const key = caseKey(entry.case.prompt, entry.case.fileTask)
        if (existingUserIds.has(entry.id) || existingUserKeys.has(key)) continue
        const copy: UserVerificationCaseRecord = {
          ...structuredClone(entry),
          index: finalUserCases.length + 1,
        }
        finalUserCases.push(copy)
        existingUserIds.add(copy.id)
        existingUserKeys.add(key)
        countsByGroup.set(copy.groupId, (countsByGroup.get(copy.groupId) ?? 0) + 1)
      }
      for (const [gid, count] of countsByGroup) {
        const prevGroup = prevGroupsById.get(gid)
        const existing = carriedGroups.find((g) => g.id === gid)
        if (!existing) {
          carriedGroups.push({
            id: gid,
            label: prevGroup?.label || '用户单独核验材料',
            purpose: 'user_only',
            releaseTiming: 'explicit_user_share',
            mandatory: prevGroup?.mandatory ?? true,
            allowOutboundSearch: false,
            allowDistribution: false,
            caseCount: count,
          })
        } else {
          existing.caseCount = count
          existing.mandatory = prevGroup?.mandatory ?? existing.mandatory
        }
      }
    }
    const materialReceipt = buildMaterialReceipt(carriedGroups, outboundPolicy, {
      remotePlanner: !isLoopbackUrl(this.runtime.planner.baseUrl),
      remoteActor: !isLoopbackUrl(this.runtime.actor.baseUrl),
      searchLabel: status.search?.label,
    })
    const now = Date.now(),
      id = randomUUID()
    const prepared: Run = {
      id,
      projectId: project ?? id,
      conversation: {
        revision: project ? this.records.nextRevision(project) : 1,
        previousRunId: previous?.id,
        messages:
          previous?.conversation?.messages.filter(
            (m) =>
              (m.state === 'applied' && (m.revision ?? 0) <= (previous.conversation?.revision ?? 1)) ||
              m.state === 'answered',
          ) ?? [],
      },
      // Plan Section 1.2 & 5.2: Ordinary development runs always allow autonomous
      // on-demand collaboration with the Acceptance Agent via request_review.
      ...(!input.reuseSkill && !variantSkills && { collaboration: { exchanges: [] } }),
      policy: variantSkills ? previous!.policy : (input.policy ?? 'independent'),
      deliveryReview,
      ...(input.goalAllowOutboundSearch !== undefined && { goalAllowOutboundSearch: input.goalAllowOutboundSearch }),
      ...(input.validationPurpose && { validationPurpose: input.validationPurpose }),
      materialGroups: carriedGroups,
      materialReceipt,
      ...(carriedSharedDevCases.length && { developmentCases: carriedSharedDevCases }),
      ...(carriedSharedMaterials.length && { sharedUserMaterials: carriedSharedMaterials }),
      outboundPolicy,
      versionKind: input.variant?.bare ? 'bare' : lockedSkills ? 'bundle' : 'baseline',
      ...(lockedSkills && { skills: lockedSkills, variant: input.variant }),
      ...(baselineId !== undefined && { baselineId }),
      pruneUnusedTools: input.pruneUnusedTools,
      title: input.goal.trim().split('\n')[0]!,
      goal: input.goal,
      harness,
      fileTask: input.fileTask,
      ...(taskLocks.size && { taskEnvironments: Object.fromEntries(taskLocks) }),
      ...(browserEnvironment && { browserEnvironment }),
      ...(packages && { reuseDependencies: packages }),
      phase: 'agent',
      resumable: true,
      elapsedMs: 0,
      parentId: input.parentId,
      dailyRequest: input.dailyRequest,
      trial: input.trial?.trim() ? input.trial : undefined,
      expected: variantSkills ? previous!.expected : input.expected?.trim() ? input.expected : undefined,
      scoring: variantSkills ? previous!.scoring : input.scoring,
      exact: variantSkills ? previous!.exact : input.exact,
      reference: input.reuseSkill
        ? previous?.reference
        : input.reference?.trim()
          ? input.reference
          : undefined,
      reuseSkill: input.reuseSkill,
      omitSkill: input.omitSkill,
      mode: status.mode,
      planner: status.planner,
      actor: status.actor,
      actorWireApi,
      ...thinkingSettings(this.runtime),
      modelRoute: this.runtime.modelRoute,
      actorRoute: actorRoute(this.runtime),
      harnessVersion: version,
      createdAt: now,
      updatedAt: now,
      stage: 'queued',
      activities: [],
      attempts: [],
      comparisons: [],
      limitations: [],
    }
    try {
      lockEnvironment(prepared, this.runtime)
    } catch {
      throw new RequestError(409, '无法核对答题底座、隔离工具或 Python，请检查本次安装。')
    }
    if (previous?.conversation && this.records.keepRevision(previous, prepared))
      prepared.conversation!.revision = previous.conversation.revision
    if (variantSkills && previous?.usageScenarios) prepared.usageScenarios = structuredClone(previous.usageScenarios)
    else if (prepared.dailyRequest)
      declareScenarios(prepared, [{ request: prepared.dailyRequest }], this.runtime.planner.apiKey)
    // Plan §6.1: Fixed replay/contrast runs without a Main Agent lock their target & message cutoff at submit time.
    if (input.reuseSkill || input.variant || input.omitSkill) {
      lockClosingCutoff(prepared)
    }
    return { run: prepared, userOnlyCases: finalUserCases }
  }
  private schedule(run: Run) {
    this.wake()
    return run
  }
  private wake() {
    while (!this.closing && this.activeOperations.size < this.capacity) {
      let run: Run | undefined
      try {
        run = this.records.claimNext(this.runtime.timeoutMs)
      } catch (error) {
        if (isStorageError(error)) {
          this.storageErrors.set('__queue__', {
            at: Date.now(),
            message:
              error instanceof StorageUnavailableError
                ? error.message
                : '存储暂不可用，已暂停自动调度队列；请恢复存储后核对状态。',
          })
          break
        }
        throw error
      }
      if (!run) break
      const previous = run.parentId ? this.records.get(run.parentId) : undefined
      const problem = this.unavailable(run, previous)
      if (problem) {
        run.stage = 'paused'
        delete run.resumedAt
        delete run.deadlineAt
        run.activities.push({ role: 'service', at: run.updatedAt, text: problem })
        try {
          this.records.put(run)
        } catch (error) {
          if (isStorageError(error)) {
            this.storageErrors.set(run.id, {
              at: Date.now(),
              message:
                error instanceof StorageUnavailableError
                  ? error.message
                  : '存储暂不可用，运行状态无法确认；请恢复存储后核对实际执行状态与回执。',
            })
            break
          }
          throw error
        }
        continue
      }
      this.launch(run, previous)
    }
  }
  private launch(run: Run, previous?: Run) {
    const { id } = run
    const controller = new AbortController()
    let timer: NodeJS.Timeout | undefined
    if (run.deadlineAt !== undefined) {
      const remaining = run.deadlineAt - Date.now()
      const expire = () => controller.abort(new DOMException('Timeout', 'TimeoutError'))
      if (remaining <= 0) expire()
      else timer = setTimeout(expire, remaining)
    }
    const runtime = {
      ...this.runtime,
      planner: { ...this.runtime.planner, thinkingLevel: run.plannerThinkingLevel },
      actor: { ...this.runtime.actor, thinkingLevel: run.actorThinkingLevel },
    }
    let storageFailed = false
    let hadError = false
    const done = Promise.resolve()
      .then(() =>
        runExperiment(run, previous, runtime, this.engines, this.records, controller.signal, (updates) => {
          controller.signal.throwIfAborted()
          this.advance(run, updates)
          controller.abort(new DOMException('Revised', 'RevisionError'))
        }),
      )
      .catch((error) => {
        if (error instanceof StaleEpochError) return
        hadError = true
        const isStorage = error instanceof StorageUnavailableError || isStorageError(error)
        if (isStorage) storageFailed = true
        const message =
          error instanceof StorageUnavailableError
            ? error.message
            : isStorage
              ? '存储暂不可用，运行状态无法确认；请恢复存储后核对实际执行状态与回执。'
              : '保存运行终态失败，运行状态无法确认；请核对存储与实际执行回执。'
        this.storageErrors.set(id, { at: Date.now(), message })
      })
      .finally(() => {
        clearTimeout(timer)
        this.jobs.delete(id)
        this.activeOperations.delete(id)
        if (!hadError) this.storageErrors.delete(id)
        if (!storageFailed) {
          this.wake()
        }
      })
    this.jobs.set(id, { run, controller, done, cancelRequested: false })
    this.activeOperations.set(id, {
      operationId: id,
      kind: 'run',
      runId: id,
      startedAt: Date.now(),
      status: 'running',
      controller,
      done,
      remoteModelAffected: true,
      cancel: () => this.cancel(id),
    })
  }
  private unavailable(run: Run, previous?: Run) {
    if (isSnapshotArchived(run)) {
      return '该记录来自历史时点快照归档（只读），不恢复执行。如需复用请在委托中明确选择对象并按当前许可核实。'
    }
    const outbound = effectiveOutboundPolicy(run, this.records)
    const plannerPerm = canCallModelDestination(this.runtime.planner.baseUrl, outbound)
    if (!plannerPerm.allowed) return plannerPerm.reason
    const actorPerm = canCallModelDestination(this.runtime.actor.baseUrl, outbound)
    if (!actorPerm.allowed) return actorPerm.reason
    const { status } = this.runtime
    if (
      !status.available ||
      status.mode !== run.mode ||
      status.actor !== run.actor ||
      status.planner !== run.planner ||
      (run.modelRoute && run.modelRoute !== this.runtime.modelRoute) ||
      !versions(status, run.harness ?? 'codex').includes(run.harnessVersion)
    )
      return '请恢复本次使用的模型、服务地址、协议、思考强度及答题底座版本后继续'
    const harness = run.harness ?? 'codex'
    const problem = thinkingProblem(this.runtime, harness, run.actorWireApi ?? actorWire(harness), run)
    if (problem) return problem
    try {
      lockEnvironment(run, this.runtime)
    } catch {
      if (!run.executionEnvironment && run.executionHistory?.some((e) => e.status === 'completed' || e.status === 'reused'))
        return '无法确认旧答卷的执行环境。已保留原成绩，请另开一次运行。'
      return '无法确认与原答题环境一致。请恢复原安装位置、底座和隔离工具，或另开一次运行。'
    }
    const base = run.baselineId ? this.records.get(run.baselineId) : undefined
    if (run.baselineId && !base?.skills?.length) return '无法找到已选定的对照版本'
    if (base) {
      const baseGate = canUseAsBaseline(base, this.records, { explicit: true })
      if (!baseGate.allowed) return '已选定的对照版本不可用：' + baseGate.reason
    }
    if (run.parentId && !previous) return '无法找到本次依赖的历史版本'
    if ((run.variant || run.omitSkill) && previous) {
      const prevGate = canRunIsolatedUse(previous, this.records)
      if (!prevGate.allowed) return '对照依赖的来源版本不可用：' + prevGate.reason
    }
    if (run.reuseSkill && !lockedReplay(run))
      return '旧任务未保存入队时的组件版本，请重新选择组件后提交。'
    try {
      const baseline = run.variant || run.omitSkill ? previous : base
      const packages = reuseDependencies(run.reuseSkill ? run.skills : undefined, baseline)
      if (!isDeepStrictEqual(packages, run.reuseDependencies)) throw new Error()
    } catch {
      return '复用组件的运行依赖缺失或已变化，请恢复原安装与包版本后继续。'
    }
    if (previous && (run.variant || run.omitSkill)) {
      for (const row of contrastRows(previous, this.records)) {
        const id = row.check.fileTask?.environment
        if ((id && (!run.taskEnvironments?.[id] || run.taskEnvironments[id] !== previous.taskEnvironments?.[id])) ||
            (row.check.fileTask?.service?.browser && (!run.browserEnvironment || run.browserEnvironment !== previous.browserEnvironment)))
          return '旧对照未保存完整的环境版本，请重新提交对照。'
      }
    }
    try {
      if (run.browserEnvironment && browserDigest() !== run.browserEnvironment) throw new Error()
      for (const [id, lock] of Object.entries(run.taskEnvironments ?? {}))
        if (planEnvironment(id).digest !== lock) throw new Error()
    } catch {
      return '任务环境不可用或版本已变化，请恢复原授权和配置后继续。'
    }
  }
  resume(id: string) {
    if (!this.dispatching) throw new RequestError(503, '服务正在启动')
    if (this.closing) throw new RequestError(503, '服务即将停止')
    const run = this.records.get(id)
    if (!run) throw new RequestError(404, '运行不存在')
    assertNotSnapshotArchived(run)
    if (
      run.conversation?.nextRunId ||
      !run.resumable ||
      !['paused', 'failed'].includes(run.stage) ||
      this.jobs.has(id)
    )
      throw new RequestError(409, '只能继续已暂停或中断的任务')
    const unavailable = this.unavailable(run, run.parentId ? this.records.get(run.parentId) : undefined)
    if (unavailable) throw new RequestError(409, unavailable)
    const { stage, updatedAt } = run
    run.stage = 'queued'
    run.updatedAt = Date.now()
    delete run.resumedAt
    delete run.deadlineAt
    delete run.error
    run.activities.push({
      role: 'service',
      trace: { work: 'recovery', state: 'resumed', stage: 'queued' },
      text:
        run.phase === 'packaging' && run.delivery?.status
          ? '已排队重试交付，保留已完成的验收结果。'
          : '已排队等待继续，复用已完成的回答和评分',
      at: run.updatedAt,
    })
    if (!this.records.claimResume(run, stage, updatedAt))
      throw new RequestError(409, '运行状态已经变更，请刷新后核对进度')
    return this.schedule(run)
  }
  private stopQueued(id: string, stage: 'paused' | 'cancelled'): boolean {
    return this.records.mutateRun(
      id,
      (latest) => {
        assertNotSnapshotArchived(latest)
        if (latest.stage !== 'queued') return { result: false, persist: false }
        latest.stage = stage
        latest.resumable = stage === 'paused'
        latest.updatedAt = Date.now()
        latest.activities.push({
          role: 'service',
          at: latest.updatedAt,
          text: stage === 'paused' ? '已在排队时暂停，等待继续' : '已取消排队',
        })
        return { result: true, persist: true }
      },
      { bumpEpoch: true },
    )
  }
  private finalizeStoppedJob(id: string, job: { cancelRequested: boolean }) {
    this.records.mutateRun(id, (latest) => {
      if (latest.stage !== 'pausing') return { result: undefined, persist: false }
      const now = Date.now()
      stopClock(latest, now)
      const cancelling = latest.resumable === false || job.cancelRequested
      latest.stage = cancelling ? 'cancelled' : 'paused'
      latest.resumable = !cancelling && latest.delivery?.smoke !== 'fail'
      latest.updatedAt = now
      delete latest.downloadUrl
      delete latest.restored
      if (latest.phase === 'packaging' && latest.delivery) {
        latest.delivery.status = 'interrupted'
        latest.delivery.error ??= '交付已中断，验收结果保留。'
        latest.delivery.endedAt ??= now
        if (latest.delivery.trials && !latest.delivery.smoke) latest.delivery.smoke = 'uncertain'
        if (latest.delivery.smoke !== 'fail') {
          latest.nextAction = cancelling
            ? { action: 'finish', owner: 'user', reason: '交付已取消。' }
            : { action: 'repair_execution', owner: 'service', reason: '保留实测结论，恢复时可重试交付。' }
          if (latest.assessment) latest.assessment.next = latest.nextAction
        }
      } else {
        delete latest.nextAction
        delete latest.decision
        delete latest.conclusion
      }
      latest.activities.push({
        role: 'service',
        at: now,
        text: cancelling ? '本次定制已停止，已保留完成的步骤' : '已暂停，继续时接着处理未完成的步骤',
      })
      return { result: undefined, persist: true }
    })
  }
  async pause(id: string) {
    const initial = this.records.get(id)
    if (!initial) throw new RequestError(404, '运行不存在')
    assertNotSnapshotArchived(initial)
    this.abortRunDeliveryCheck(id)
    if (!this.jobs.has(id) && initial.stage === 'queued') {
      if (this.stopQueued(id, 'paused')) return this.records.get(id)!
    }
    const job = this.jobs.get(id)
    if (job) {
      const transitioned = this.records.mutateRun(
        id,
        (latest) => {
          assertNotSnapshotArchived(latest)
          if (terminal(latest.stage)) return { result: false, persist: false }
          latest.stage = 'pausing'
          latest.updatedAt = Date.now()
          return { result: true, persist: true }
        },
        { bumpEpoch: true },
      )
      if (transitioned && !job.controller.signal.aborted) {
        job.controller.abort(new DOMException('Pause', 'PauseError'))
      }
      await job.done
      this.finalizeStoppedJob(id, job)
    }
    return this.records.get(id)!
  }
  async cancel(id: string) {
    const initial = this.records.get(id)
    if (!initial) throw new RequestError(404, '运行不存在')
    assertNotSnapshotArchived(initial)
    this.abortRunDeliveryCheck(id)
    const job = this.jobs.get(id)
    if (job) {
      job.cancelRequested = true
      this.records.mutateRun(
        id,
        (latest) => {
          assertNotSnapshotArchived(latest)
          if (latest.stage === 'paused') {
            latest.stage = 'cancelled'
            latest.resumable = false
            latest.updatedAt = Date.now()
            latest.activities.push({ role: 'service', text: '已停止本次定制', at: latest.updatedAt })
            return { result: undefined, persist: true }
          }
          if (terminal(latest.stage)) return { result: undefined, persist: false }
          latest.stage = 'pausing'
          latest.resumable = false
          latest.updatedAt = Date.now()
          return { result: undefined, persist: true }
        },
        { bumpEpoch: true },
      )
      if (!job.controller.signal.aborted) job.controller.abort()
      await job.done
      this.finalizeStoppedJob(id, job)
    }
    this.records.mutateRun(
      id,
      (latest) => {
        assertNotSnapshotArchived(latest)
        if (latest.stage === 'queued') {
          latest.stage = 'cancelled'
          latest.resumable = false
          latest.updatedAt = Date.now()
          latest.activities.push({ role: 'service', text: '已取消排队', at: latest.updatedAt })
          return { result: undefined, persist: true }
        }
        if (latest.stage === 'paused' || latest.stage === 'pausing') {
          const now = Date.now()
          if (latest.stage === 'pausing') stopClock(latest, now)
          latest.stage = 'cancelled'
          latest.resumable = false
          latest.updatedAt = now
          latest.activities.push({ role: 'service', text: '已停止本次定制', at: now })
          return { result: undefined, persist: true }
        }
        return { result: undefined, persist: false }
      },
      { bumpEpoch: true },
    )
    return this.records.get(id)!
  }
  async close() {
    this.closing = true
    // An unsuccessful launch must preserve every unclaimed ticket in FIFO order.
    if (!this.dispatching) return
    const nonRunOps: Promise<unknown>[] = []
    for (const entry of this.activeOperations.values()) {
      if (entry.kind === 'run') continue
      entry.status = 'cancelling'
      if (!entry.controller.signal.aborted) {
        entry.controller.abort(new DOMException('Shutdown', 'AbortError'))
      }
      nonRunOps.push(entry.done)
    }
    const runIds = [...new Set([...this.records.queuedIds(), ...this.jobs.keys()])]
    await Promise.all([
      Promise.allSettled(nonRunOps),
      ...runIds.map(async (id) => {
        const row = this.records.get(id)
        if (!row || isSnapshotArchived(row)) return
        await this.pause(id).catch(() => {})
      }),
    ])
  }
}
