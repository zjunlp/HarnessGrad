import { selectSearchInputs } from './search-inputs.ts'
import { inheritedRecommendation, needsDeliveryReview, recommendationAuthor } from './review-policy.ts'
import { isFixedTrial } from './public-cases.ts'
import { requestedInstallations } from './delivery-scope.ts'
import { deliveryAttempt, isFailedDelivery } from './delivery-contract.ts'
import { selectedEntries } from './delivery-report.ts'
import { matchesDeliveryTarget } from './delivery-attempt.ts'
import { actorRoute } from './deployment-comparison.ts'
import { experimentScheduler } from './experiment-scheduler.ts'
import { declareScenarios, sameFileAgreement } from './usage-scenarios.ts'
import { actorWire, actorWires, harnessName, isHarness, supportsActorWire, type ActorWire } from './harness.ts'
import type { ProjectMessage } from './project-contract.ts'
import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import {
  buildMaterialReceipt,
  isTighteningOutbound,
  normalizeMaterialGroups,
  materialId,
  mandatoryDevelopment,
  type MaterialGroupPolicy,
  resolveOutboundPolicy,
  type DevelopmentCaseRecord,
  type OpinionRevision,
  type UserOpinionInput,
  type OutboundPolicy,
} from './material-groups.ts'
import {
  canRunIsolatedUse,
  canUseAsBaseline,
  effectiveOutboundPolicy,
  isLoopbackUrl,
  isMaterialGroupRevokedLive,
  isSnapshotArchived,
  componentSources,
} from './controls.ts'
import { continuedMessages, lockClosingCutoff, maxMessageSequence, messageAllowed, syncConversationMessages } from './conversation.ts'
import { lockedReplay, makeVariant } from './contrast.ts'
import { registryComponentSources } from './registry-store.ts'
import { components } from './decision.ts'
import { contrastRows } from './trials.ts'
import { assembleComponents, validateStoredComponents } from './components.ts'
import { checkPins } from './dependency-pins.ts'
import { checkSelection, readSkill } from './catalog.ts'
import { bindDependencyLock, localReplacement, resolveDependencies, skillPackages } from './dependency-runtime.ts'
import { Records, terminal, caseKey, stopClock, StaleEpochError, StorageUnavailableError, isStorageError } from './records.ts'
import { validateOpinionRevisionInput } from './opinions.ts'
import { modelKeys, supportsThinking, type Runtime } from './config.ts'
import { validateFileTask } from './file-task.ts'
import { bindTaskEnvironment } from './commission-environment.ts'
import { planEnvironment, type EnvironmentPlan } from './environments/catalog.ts'
import { hasScoringBasis } from './sample-operations.ts'
import { binary } from './evidence-overlap.ts'
import type { AcceptanceCase, Run, Skill, StartRequest, Harness, Status } from '../contract.ts'
import { bindScoring, controlMethods, validateControls, validateScoringIntent } from './evaluation/plan.ts'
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

export type ActiveOperationKind = 'run'

export interface ActiveOperationInfo {
  operationId: string
  kind: ActiveOperationKind
  runId: string
  startedAt: number
  status: 'running' | 'cancelling'
}

interface RunningJob {
  run: Run
  startedAt: number
  controller: AbortController
  done: Promise<void>
  cancelRequested: boolean
}

function operationInfo({ run, startedAt, cancelRequested }: RunningJob): ActiveOperationInfo {
  return { operationId: run.id, kind: 'run', runId: run.id, startedAt, status: cancelRequested ? 'cancelling' : 'running' }
}

const SNAPSHOT_ARCHIVED_READONLY =
  '快照归档的测量记录只读，不能续跑或追加测量。可以撤回材料、禁止发布或收紧外发许可。复用时请在新委托中显式指定对象。'

function assertNotSnapshotArchived(run?: Pick<Run, 'restoreContinuity'>) {
  if (isSnapshotArchived(run)) {
    throw new RequestError(409, SNAPSHOT_ARCHIVED_READONLY)
  }
}

function versions(status: Status, harness: Harness) {
  return status.harnesses.find((h) => h.id === harness)?.versions ?? []
}

function recipients({ planner, actor, grader, status }: Runtime) {
  return {
    remotePlanner: !isLoopbackUrl(planner.baseUrl),
    remoteActor: !isLoopbackUrl(actor.baseUrl),
    remoteGrader: !!grader && !isLoopbackUrl(grader.baseUrl),
    searchLabel: status.search?.label,
  }
}

function thinkingSettings({ actor, planner, grader, status }: Runtime) {
  return {
    plannerThinkingLevel: planner.thinkingLevel ?? status.plannerThinkingLevel ?? 'default',
    ...(grader && { graderThinkingLevel: grader.thinkingLevel ?? status.graderThinkingLevel ?? 'default' }),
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
    if (locked.grader !== runtime.grader?.model)
      return '本次使用的评分模型已变化，请恢复原评分设置。'
    if (locked.actorWireApi === undefined && actorWires(harness).length > 1)
      return '缺少原答题协议记录，请另开一次运行。'
    if ((locked.actorWireApi ?? actorWire(harness)) !== wire)
      return '组件对照需保持原答题协议。'
  }
  for (const [field, label] of [
    ['plannerThinkingLevel', '定制模型'],
    ['graderThinkingLevel', '评分模型'],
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
  if (scoring && Object.hasOwn(scoring, 'scriptRefs'))
    throw new RequestError(400, 'scriptRefs 仅供系统记录，请在 scripts 提供评分脚本。')
  if (modelKeys(runtime).some(key => privateContent(scoring, key)))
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

type Commission = StartRequest & { goal: string }

type PreparedMaterials = {
  groups: MaterialGroupPolicy[]
  developmentExtraCases: DevelopmentCaseRecord[]
}

// Use recorded originals for fields the editor did not replace.
function commission(
  request: StartRequest, previous: Run | undefined, runtime: Runtime, records: Records,
) {
  if (request.parentId && !previous) throw new RequestError(404, '未找到原始定制记录')
  const contrast = !!request.variant
  const editing = previous?.stage === 'waiting'
  // A clarification edits the pending commission, including its fixed target.
  if (editing && previous.reuseSkill && request.reuseSkill === undefined)
    request = { ...request, reuseSkill: true }
  const archived = isSnapshotArchived(previous)
  const keep = editing || contrast || request.reuseDraft
  if (request.answer !== undefined && (previous?.stage !== 'waiting' ||
      !messageAllowed(request.answer, ...modelKeys(runtime))))
    throw new RequestError(400, '仅能对等待答复的问题提交不含凭据的非空 answer。')
  if (contrast && request.materialGroups?.length)
    throw new RequestError(400, '组件对照沿用已有检查，请勿新增材料组。')
  const source = previous && !archived ? previous : undefined
  const goal = request.goal ?? source?.goal
  if (request.research === 'all' && (request.goalAllowOutboundSearch === false ||
    request.materialGroups?.some(group => group.allowOutboundSearch === false || group.searchInputs !== undefined)))
    throw new RequestError(400, '“使用全部研发内容”与逐项限制冲突，请选择仅用选定线索。')
  if (!goal?.trim()) throw new RequestError(400, '请填写定制需求，或指定可沿用目标的父版本。')
  if (request.policy !== undefined && !['trial', 'specified', 'repair', 'independent'].includes(request.policy))
    throw new RequestError(400, '请选择有效的委托快捷方式。')
  const policy = request.policy ?? source?.policy ?? 'independent'
  const samePolicy = policy === source?.policy
  const input: Commission = {
    ...request, goal, dailyRequest: request.dailyRequest === '' && previous ? undefined : request.dailyRequest,
    policy,
    recommendationRequest: request.recommendationRequest ??
      (samePolicy ? inheritedRecommendation(source.recommendationRequest, request.reuseSkill) : undefined)
      ?? (policy === 'trial' ? 'none' : 'optional'),
    deliveryReview: request.deliveryReview ?? (editing && source?.deliveryReview === true),
    installationTrials: request.installationTrials === undefined && editing ? source?.installationTrials : request.installationTrials,
    goalAllowOutboundSearch: request.research === 'all' ? true
      : request.research === 'off' ? false
      : request.goalAllowOutboundSearch ?? (request.goal === undefined && request.research === undefined
        ? source?.goalAllowOutboundSearch : undefined),
  }
  const rootId = 'development-inputs'
  const old = new Map(previous?.materialGroups?.map(g => [g.id, g]))
  const priorCases = new Map(previous?.developmentCases?.map(entry => [entry.id, entry]))
  const active = (id: string) => !isMaterialGroupRevokedLive(previous, id, records)
  const declared = normalizeMaterialGroups(input, previous)
  const root = declared.get(rootId)
  const primarySelected = root && (!root.searchInputs || root.searchInputs.some(item =>
    !item.caseId && item.caseIndex === undefined && item.field !== 'reference' && item.field !== 'dailyRequest'))
  const inherited = new Set<string>()
  const shouldReuseRoot = source && active(rootId)
  if (contrast && previous && input.dailyRequest !== undefined && input.dailyRequest !== previous.dailyRequest)
    throw new RequestError(400, '组件对照需保留原日常请求。')
  const prior = shouldReuseRoot ? records.requirements(source) ?? source : undefined
  if (shouldReuseRoot && prior) {
    if (request.dailyRequest === undefined && prior.dailyRequest) {
      inherited.add(rootId)
      input.dailyRequest = prior.dailyRequest
    }
    if (request.reference === undefined && prior.reference !== undefined) {
      inherited.add(rootId)
      input.reference = prior.reference
    }
    // A generated public trial is not a user submission. Only a fixed
    // contrast replays it and only against the parent's actual checks.
    if (contrast) {
      input.trial ??= source.trial
      input.fileTask ??= source.fileTask
      if ((input.trialId !== undefined && input.trialId !== source.trialId) ||
          (input.trialMandatory !== undefined && input.trialMandatory !== source.trialMandatory))
        throw new RequestError(400, '组件对照不能修改原案例编号或必检设置。')
      input.trialId ??= source.trialId
      input.trialMandatory ??= source.trialMandatory
      inherited.add(rootId)
    } else if (request.trial === undefined && prior.trial && (keep || mandatoryDevelopment(source) ||
        request.trialId || request.trialMandatory !== undefined || request.expected !== undefined ||
        request.trialMode !== undefined || request.trialSide !== undefined || request.trialRepeats !== undefined ||
        request.repairTargetCaseId === source?.trialId && request.repairTargetCaseId !== undefined ||
        request.fileTask || request.scoring || request.reuseScoring || primarySelected)) {
      if (request.trialId && request.trialId !== source.trialId)
        throw new RequestError(400, '主试用编号 trialId 与原委托不符。')
      input.trial = prior.trial
      input.fileTask ??= prior.fileTask
      inherited.add(rootId)
    }
  }
  // The same prompt can carry different input files or refer to a different service.
  const sameTrial = prior?.trialId && prior.trial && input.trial &&
    (input.trialId === undefined || input.trialId === prior.trialId) &&
    caseKey(input.trial, input.fileTask) === caseKey(prior.trial, prior.fileTask)
  if (input.trial?.trim()) {
    input.trialId = materialId(input.trialId ?? (sameTrial ? prior.trialId : undefined))
    input.trialMandatory ??= root?.mandatory ?? (sameTrial ? prior.trialMandatory : undefined) ?? true
    if (sameTrial && !contrast && request.trial === undefined && !input.scoring && !input.reuseScoring) {
      input.expected ??= prior.expected
      if (input.expected) input.exact ??= prior.exact
      if (request.expected === undefined) input.scoring = prior.scoring
    }
  } else if (input.trialId !== undefined) {
    throw new RequestError(400, '主试用编号 trialId 缺少对应案例。')
  }
  function resolve(row: AcceptanceCase | Commission, groupId: string) {
    const prompt = 'prompt' in row ? row.prompt : row.trial
    if (row.reuseScoring) {
      if (!previous || !old.has(groupId) || !active(groupId))
        throw new RequestError(400, '无法沿用已撤回或未指定来源的判据，请重新提供评分方案。')
      const entry = 'prompt' in row && row.id ? priorCases.get(row.id) : undefined
      const prior = !('prompt' in row) ? previous : entry?.groupId === groupId ? entry.case : undefined
      if (row.scoring !== undefined || !prior?.scoring || input.dailyRequest !== previous.dailyRequest ||
          (!('prompt' in row) && request.trialId !== undefined && request.trialId !== previous.trialId) ||
          prompt !== ('prompt' in prior ? prior.prompt : prior.trial) ||
          !sameFileAgreement(row.fileTask, prior.fileTask, !!prompt && prompt === input.dailyRequest) ||
          (row.expected ?? '') !== (prior.expected ?? ''))
        throw new RequestError(400, '沿用评分方案需核对原用途、组号、案例编号、输入、文件与期望，请勿同时提供新方案。')
      row.scoring = prior.scoring
      inherited.add(groupId)
    }
    delete row.reuseScoring
    if (row.scoring === undefined) return
    if (!prompt?.trim()) throw new RequestError(400, '请填写评分方案对应的任务输入。')
    row.scoring = checkedPlan(row.scoring, row.fileTask, runtime)
  }
  resolve(input, rootId)
  if (policy === 'repair' && !samePolicy) input.repairTargetCaseId ??= input.trialId
  const previousFault = samePolicy ? source.repairTargetCaseId : undefined
  if (sameTrial && input.trialId === previousFault) input.repairTargetCaseId ??= previousFault
  const materials: PreparedMaterials = { groups: [], developmentExtraCases: [] }
  const { groups, developmentExtraCases } = materials
  for (const id of new Set([rootId, ...declared.keys(), ...old.keys()])) {
    const raw = declared.get(id)
    const before = old.get(id)
    const replacing = raw?.cases !== undefined
    const available = before && active(id)
    if (before && raw && !replacing && !available)
      throw new RequestError(409, '无法沿用已撤回或来源不可用的材料组 ' + id + '。')
    const reuse = available && !replacing && (!archived || !!raw)
    const mandatory = raw?.mandatory ?? before?.mandatory ?? (input.policy === 'specified')
    const retain = reuse && (keep || before.mandatory || previous?.developmentCases?.some(entry => entry.groupId === id &&
      (entry.case.mandatory || entry.id === request.repairTargetCaseId)) || (raw && (id !== rootId || !raw.searchInputs ||
      raw.searchInputs.some(item => item.caseId || item.caseIndex !== undefined))))
    const cases = raw?.cases ?? []
    for (const item of cases) resolve(item, id)
    if (retain && previous) {
      for (const entry of previous.developmentCases ?? []) {
        if (entry.groupId !== id) continue
        inherited.add(id)
        const { mode, side, ...item } = entry.case
        if (entry.id === input.repairTargetCaseId) delete item.mandatory
        cases.push({ ...item, id: entry.id })
      }
    }
    if (id !== rootId && ((!raw && !retain) || (replacing && !cases.length))) continue
    const linked = before && inherited.has(id)
    const search = selectSearchInputs(request, id === rootId ? input : undefined, cases, raw, linked ? before : undefined)
    groups.push({
      id, purpose: 'development', mandatory,
      label: raw?.label?.trim() || before?.label || (id === rootId ? '研发共享示例与背景资料' : id),
      ...search,
      allowDistribution: (!linked || before.allowDistribution) &&
        (raw?.allowDistribution ?? before?.allowDistribution ?? true),
      caseCount: cases.length + (id === rootId && input.trial?.trim() ? 1 : 0),
      ...(linked && { sourceRunId: before.sourceRunId ?? previous!.id }),
    })
    for (const item of cases) {
      const entry = source && available ? priorCases.get(item.id!) : undefined
      const original = entry?.groupId === id && (!replacing ||
        caseKey(item.prompt, item.fileTask) === caseKey(entry.case.prompt, entry.case.fileTask)) ? entry.case : undefined
      if (original && item.id === previousFault) input.repairTargetCaseId ??= previousFault
      Object.assign(item, resolveTask(input, item, original, samePolicy))
      developmentExtraCases.push({ id: item.id!, groupId: id, case: item })
    }
  }
  if (!['none', 'optional', 'required'].includes(input.recommendationRequest!))
    throw new RequestError(400, '请指定是否需要选版建议。')
  const fault = input.repairTargetCaseId
  if (fault !== undefined && (!fault || (fault !== input.trialId && !developmentExtraCases.some(e => e.id === fault))))
    throw new RequestError(400, '请用 repairTargetCaseId 指定本次委托中唯一的原故障案例。')
  if (policy === 'repair' && !fault)
    throw new RequestError(400, '请提供需要修复的原始任务，换题后请用 repairTargetCaseId 指定新的故障案例。')
  if (input.trialId) {
    const agreement = sameTrial ? { mode: prior.trialMode, side: prior.trialSide, repeats: prior.trialRepeats } : undefined
    const primary = resolveTask(input, { id: input.trialId, prompt: input.trial!, fileTask: input.fileTask, expected: input.expected,
      scoring: input.scoring, mode: input.trialMode, side: input.trialSide, repeats: input.trialRepeats,
      mandatory: request.trialMandatory }, agreement, samePolicy)
    input.trialMode = primary.mode
    input.trialSide = primary.side
    input.trialRepeats = primary.repeats
    if (primary.mandatory) input.trialMandatory = true
  } else if (input.trialMode !== undefined || input.trialSide !== undefined || input.trialRepeats !== undefined)
    throw new RequestError(400, '主试用约定缺少对应案例。')
  if (groups.some(group => typeof group.mandatory !== 'boolean'))
    throw new RequestError(400, '材料组 mandatory 必须是布尔值。')
  input.installationTrials = requestedInstallations(input, developmentExtraCases)
  return { input, materials, editing }
}

// The shortcut sets defaults only for new or changed agreements. An explicit
// baseline compares both versions unless the user specified a concrete side.
function resolveTask(
  input: Commission, item: AcceptanceCase,
  prior: Pick<AcceptanceCase, 'mode' | 'side' | 'repeats'> | undefined, samePolicy: boolean,
) {
  const repair = item.id === input.repairTargetCaseId
  const inherited = samePolicy && !repair ? prior : undefined
  const direct = hasScoringBasis(item)
  const compare = input.reuseSkill && input.baselineId !== undefined
  const previousSide = inherited?.side ?? 'selected'
  const {
    mode = inherited?.mode ?? (input.policy === 'trial' && !direct && !repair ? 'observe' : 'grade'),
    side = repair || (compare && previousSide === 'selected') ? 'both' : previousSide,
    repeats = prior?.repeats ?? 0, mandatory,
  } = item
  if (!['observe', 'grade'].includes(mode) || !['selected', 'original', 'candidate', 'both'].includes(side) ||
      !Number.isSafeInteger(repeats) || repeats < 0 || !Number.isSafeInteger((1 + repeats) * (side === 'both' ? 2 : 1)) ||
      (mandatory !== undefined && typeof mandatory !== 'boolean'))
    throw new RequestError(400, '请核对案例的执行方式、版本、非负整数复答次数及必检设置。')
  if (repair && (mode !== 'grade' || side !== 'both' || mandatory === false))
    throw new RequestError(400, '原故障必须按两版判分核对，请勿设为仅观察、单侧或选测。')
  return { mode, side, repeats, ...(repair && { mandatory: true }) }
}

function reuseDependencies(candidate: Skill[] | undefined, base: Run | undefined, action: 'submit' | 'resume') {
  const locks: Record<string, string> = {}
  for (const [side, skills] of [['candidate', candidate], ['original', base?.skills]] as const) {
    if (!skills?.some(skill => skillPackages(skill).length)) continue
    const lock = resolveDependencies(skills)
    checkPins(skills, lock)
    // A catalog replacement may be entering a trial for the first time.
    // Only bind the newly submitted copy, never rebind an existing run.
    if (side === 'candidate' && action === 'submit') bindDependencyLock(skills, lock)
    locks[side] = lock.sha256
  }
  if (Object.keys(locks).length) return locks
}

function validate(
  input: Commission,
  previous: Run | undefined,
  runtime: Runtime,
  records: Records,
  normalizedMaterials: PreparedMaterials,
  editing: boolean,
) {
  const { status } = runtime
  if (!status.available) throw new RequestError(503, status.problem || '模型服务未就绪')
  if (input.dailyRequest !== undefined && (typeof input.dailyRequest !== 'string' || !input.dailyRequest.trim() ||
      !input.dailyRequest.isWellFormed() || input.dailyRequest.includes('\0') ||
      modelKeys(runtime).some(key => privateContent(input.dailyRequest, key))))
    throw new RequestError(400, '日常请求应为不含凭据的非空文字。')
  if (!input.goal.trim()) throw new RequestError(400, '请填写定制需求')
  if (input.parentId && !previous) throw new RequestError(404, '未找到原始定制记录')
  if (previous && !terminal(previous.stage)) throw new RequestError(409, '前一次运行仍在进行')
  const locks: Pick<Run, 'taskEnvironments' | 'browserEnvironment'> = {}
  const plans = new Map<string, EnvironmentPlan>()
  function bindEnvironment(task: StartRequest['fileTask'], origin?: Run, replay = false) {
    if (!task?.environment && !task?.service?.browser) return
    try {
      if (replay && ((task.environment && !origin?.taskEnvironments?.[task.environment]) ||
          (task.service?.browser && !origin?.browserEnvironment))) throw new Error()
      bindTaskEnvironment(locks, task, origin, plans)
    } catch (error) {
      if (input.variant)
        throw new RequestError(409, '对照所需的任务环境不可用或版本已变化，请恢复原授权和配置。')
      if (origin || replay)
        throw new RequestError(409, '沿用案例的任务环境不可用或已经变化，请恢复配置或重新提交材料。')
      throw new RequestError(400, error instanceof Error ? error.message : '任务环境不可用。')
    }
  }
  const { developmentExtraCases, groups } = normalizedMaterials
  const grouped = { trialMandatory: input.trialMandatory, materialGroups: groups }
  const required = developmentExtraCases.filter(entry => mandatoryDevelopment(grouped, entry))
  const requiredTrial = mandatoryDevelopment(grouped)
  try {
    for (const row of [input, ...developmentExtraCases.map(e => e.case)]) {
      if (row.fileTask !== undefined) validateFileTask(row.fileTask)
      validateScoringIntent(row)
    }
  } catch (error) {
    throw new RequestError(400, error instanceof Error ? error.message : '文件格式有误')
  }
  if (input.fileTask && !input.trial?.trim()) throw new RequestError(400,
    input.fileTask.environment || input.fileTask.service ? '请说明需要完成的交互任务' : '请说明要对文件执行的操作')
  if (input.expected?.trim() && !input.trial?.trim())
    throw new RequestError(400, '请填写期望答案对应的试用输入')
  const project = previous?.projectId ?? previous?.id
  if (input.variant && input.deliveryReview)
    throw new RequestError(400, '组件对照仅复测指定范围，不能同时委托交付版独立复核。可在固定整包复测时另行委托。')
  if (input.recommendationRequest === 'required' && !recommendationAuthor(input))
    throw new RequestError(400, input.variant
      ? '组件对照没有受托提供选版建议的 Agent。需要建议时，请改用固定整包复测并委托交付版独立复核。'
      : '固定整包复测没有主 Agent。需要选版建议时，请委托交付版独立复核，由复核 Agent 答复。')
  if (!input.variant &&
    [...(requiredTrial && input.trialMode !== 'observe' ? [input] : []),
      ...required.filter(e => e.case.mode !== 'observe').map(e => e.case)].some(item => binary(item.fileTask) && !hasScoringBasis(item)))
    throw new RequestError(400, '二进制文件不自动出题，请提供核对依据，或选择仅试用。')
  if (!input.variant && input.policy === 'specified') {
    if (input.trialMode !== 'observe' && requiredTrial && input.trial?.trim() && !hasScoringBasis(input))
      throw new RequestError(400, '主试用缺少核对依据，请填写正文期望、评分方案、文件参考、交付范围或操作要求。')
  }
  const ids = new Map<string, string>(input.trialId ? [[input.trialId, 'development-inputs']] : [])
  for (const entry of developmentExtraCases) {
    const { id, case: item, groupId } = entry
    if (ids.has(id)) throw new RequestError(400,
      '案例编号重复：' + id + '，涉及材料组 ' + ids.get(id) + ' 和 ' + groupId + '。')
    ids.set(id, groupId)
    if (!item.prompt.trim()) throw new RequestError(400, '研发材料分组中的案例请提供非空任务输入')
    if (!mandatoryDevelopment(grouped, entry)) continue
    if (item.mode !== 'observe' && input.policy === 'specified' && !hasScoringBasis(item))
      throw new RequestError(400, '研发材料组 ' + groupId + ' 的指定案例缺少核对依据，请提供判据或明确只核交付清单。')
  }
  const origin = (groupId: string) => {
    const source = groups.find(group => group.id === groupId)?.sourceRunId
    return source ? records.get(source, project) : undefined
  }
  const installed = new Set(input.installationTrials?.map(item => item.caseId))
  if (requiredTrial || installed.has(input.trialId)) bindEnvironment(input.fileTask, previous?.trialId === input.trialId
    ? origin('development-inputs') : undefined)
  for (const entry of developmentExtraCases.filter(e => required.includes(e) || installed.has(e.id)))
    bindEnvironment(entry.case.fileTask, origin(entry.groupId))
  const contrast = !!input.variant
  const skills = components(previous)
  if (input.reuseDraft && (input.reuseSkill || contrast || !previous || !isFailedDelivery(previous)))
    throw new RequestError(400, '请为交付失败的委托另开普通定制，不能同时固定组件。')
  if (input.reuseSkill && !skills.length)
    throw new RequestError(400, '请指定已有组件的版本。')
  if (input.reuseSkill && !contrast && input.policy === 'trial' &&
      !(requiredTrial && input.trial?.trim()) && !required.length)
    throw new RequestError(400, '固定版本试用需要提供实际作答的输入。')
  if (input.reuseSkill && previous) {
    const prevGate = canRunIsolatedUse(previous, records)
    if (!prevGate.allowed) {
      throw new RequestError(409, '无法复用来源版本的组件。' + prevGate.reason)
    }
  }
  const harness = input.harness ?? previous?.harness ?? status.harnesses?.[0]?.id ?? 'codex'
  if (!isHarness(harness)) throw new RequestError(400, '不支持所选答题底座')
  const draftSource = input.reuseDraft && previous
    ? { runId: previous.id, attempt: (previous.delivery?.history?.length ?? 0) + 1 }
    : editing && !input.reuseSkill ? previous?.draftSource : undefined
  let draft
  if (draftSource) {
    const source = records.get(draftSource.runId, project)
    const failed = deliveryAttempt(source?.delivery, draftSource.attempt)
    if (!source?.skills?.length || isSnapshotArchived(source) || failed?.status !== 'failed' ||
        !matchesDeliveryTarget(source, failed))
      throw new RequestError(409, '无法核实验装失败的候选组件及其交付记录。')
    const permission = canRunIsolatedUse(source, records)
    if (!permission.allowed) throw new RequestError(409, permission.reason)
    try {
      // The original runtime may need repair. Check the files and grants
      // here, leaving executable dependency checks to trial and selection.
      validateStoredComponents(source.skills, harness)
      const checked = checkSelection(source.skills, project, id => readSkill(id, project, records))
      draft = { source: draftSource, skills: checked, requiredEntries: selectedEntries(source),
        refs: componentSources(checked, source, 'draft') }
    } catch (error) {
      throw new RequestError(400, error instanceof Error ? error.message : '无法沿用原候选组件。')
    }
  }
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
  const sameSettings = editing && previous && (previous.harness ?? 'codex') === harness &&
    previous.harnessVersion === version && previous.actorWireApi === actorWireApi
  const problem = thinkingProblem(runtime, harness, actorWireApi,
    sameSettings || input.variant ? previous : undefined)
  if (problem) throw new RequestError(400, problem)
  if (sameSettings && (previous.mode !== status.mode || previous.actor !== status.actor ||
      previous.planner !== status.planner || previous.modelRoute !== runtime.modelRoute))
    throw new RequestError(409, '本任务的模型或服务设置已变化，请恢复原设置再确认。')
  if (contrast && input.baselineId !== undefined)
    throw new RequestError(400, '移除或替换对照不能同时指定对照基线。')
  const explicitBaseline = input.baselineId !== undefined || (editing && !!previous?.explicitBaseline)
  const fixedTrial = isFixedTrial({ ...input, materialGroups: groups, developmentCases: developmentExtraCases, explicitBaseline })
  const selected = !fixedTrial && !contrast && project && !editing && input.baselineId === undefined
    ? records.projectSelection(project) : undefined
  const resolvedBaselineId = fixedTrial ? undefined : contrast ? previous?.id :
    input.baselineId !== undefined ? input.baselineId ?? undefined :
    editing ? previous?.baselineId : selected?.bare ? undefined : selected?.id
  if (selected?.bare && (selected.harness !== harness || selected.harnessVersion !== version))
    throw new RequestError(409, '项目当前默认选用的裸底座版本不匹配，请恢复原底座或指定本次对照。')
  if (resolvedBaselineId !== undefined && !contrast) {
    const base = records.get(resolvedBaselineId)
    const label = (editing && input.baselineId === undefined ? '本任务原对照' :
      selected ? '项目当前默认选用的对照基线' : '所选对照版本') + ' ' + resolvedBaselineId
    const advise = '请恢复原版本、指定兼容的 baselineId，或显式传入 baselineId: null 以裸底座作为对照。'
    if (!project || !base || (base.projectId ?? base.id) !== project ||
        base.stage !== 'ready' || !base.restored || !base.skills?.length ||
        (base.harness ?? 'codex') !== harness || base.harnessVersion !== version)
      throw new RequestError(input.baselineId !== undefined ? 400 : 409,
        label + ' 不可用，需选择本项目中已核实安装且底座版本相同的对照版本。' + advise)
    if (!records.archive(base.id))
      throw new RequestError(409, label + ' 的交付包缺失或已损坏。' + advise)
    const gate = canUseAsBaseline(base, records, { explicit: explicitBaseline })
    if (!gate.allowed) throw new RequestError(409, label + ' 不可用：' + gate.reason + advise)
  }
  let variantSkills: Skill[] | undefined
  if (input.variant) {
    if (!input.reuseSkill || !previous || previous.stage !== 'ready')
      throw new RequestError(400, '组件对照需要指定已完成的组合。')
    if (
      harness !== (previous.harness ?? 'codex') ||
      caseKey(input.trial ?? '', input.fileTask) !== caseKey(previous.trial ?? '', previous.fileTask) ||
      version !== previous.harnessVersion ||
      previous.actor !== status.actor ||
      previous.planner !== status.planner ||
      (previous.modelRoute && previous.modelRoute !== runtime.modelRoute) ||
      !sameFileAgreement(input.fileTask, previous.fileTask, !!input.trial && (input.trial === input.dailyRequest ||
        !!previous.usageScenarios?.some(s => s.request === input.trial))) ||
      input.trial !== previous.trial
    )
      throw new RequestError(400, '组件对照需保持相同底座、答题模型和试用输入')
    if (
      input.goal !== previous.goal ||
      input.trialMode !== previous.trialMode || input.trialSide !== previous.trialSide ||
      input.trialRepeats !== previous.trialRepeats || input.repairTargetCaseId !== previous.repairTargetCaseId ||
      (input.reference !== undefined && input.reference !== previous.reference) ||
      (input.expected !== undefined && input.expected !== previous.expected) ||
      (input.scoring !== undefined && !isDeepStrictEqual(input.scoring, previous.scoring)) ||
      (input.exact !== undefined && input.exact !== previous.exact)
    )
      throw new RequestError(400, '组件对照沿用原有资料、验收方式和评分要求。')
    const replay = contrastRows(previous, records)
    if (!replay.length) throw new RequestError(409, '组件对照缺少可复测的原任务，请先核对案例和授权。')
    for (const row of replay) bindEnvironment(row.check.fileTask, previous, true)
  }
  let lockedSkills
  if (input.reuseSkill) {
    try {
      const variant = input.variant
      const load = (id: string) => readSkill(id, project, records)
      if (variant) {
        const replacements = new Set(variant.replace?.map(item => item.catalogId))
        variantSkills = makeVariant(skills, variant, harness, project, id =>
          replacements.has(id) ? localReplacement(load(id)) : load(id)).skills
      }
      // A new child can reinstall the entire parent bundle on another
      // harness. Resolve its grant here, never on resume of the locked job.
      lockedSkills = structuredClone(variantSkills ?? checkSelection(assembleComponents(skills, harness), project, load))
    } catch (err) {
      throw new RequestError(400, err instanceof Error ? err.message : '所选组件不满足安装要求')
    }
  }
  const base = variantSkills ? previous : resolvedBaselineId ? records.get(resolvedBaselineId) : undefined
  try {
    return {
      version, project, harness, actorWireApi, variantSkills, lockedSkills, draft,
      baselineId: resolvedBaselineId, explicitBaseline,
      packages: reuseDependencies(lockedSkills, base, 'submit'),
      bindTasks(run: Run) {
        if ((sameSettings || contrast) && previous?.executionEnvironment &&
            previous.executionEnvironment !== run.executionEnvironment)
          throw new RequestError(409, '本任务原答题环境已变化，请恢复原安装位置、底座和隔离工具。')
        Object.assign(run, locks)
      },
    }
  } catch {
    throw new RequestError(409, '无法确认复用组件的运行依赖，请恢复原安装与包版本后重试。')
  }
}

export class Workflow {
  runtime: Runtime
  records: Records
  engines: Engines
  private jobs = new Map<string, RunningJob>()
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
    return !this.dispatching || this.closing || this.jobs.size > 0
  }
  listOperations(): ActiveOperationInfo[] {
    return Array.from(this.jobs.values(), operationInfo)
  }
  getOperation(operationId: string): ActiveOperationInfo | undefined {
    const job = this.jobs.get(operationId) ?? this.jobs.get(operationId.toLowerCase())
    return job && operationInfo(job)
  }
  async cancelOperation(operationId: string): Promise<ActiveOperationInfo> {
    const info = this.getOperation(operationId)
    if (!info) throw new RequestError(404, '未找到正在进行的该操作。')
    await this.cancel(info.runId)
    return { ...info, status: 'cancelling' }
  }
  unconfirmedStorageError(id: string): { at: number; message: string } | undefined {
    return this.storageErrors.get(id)
  }
  unconfirmedStorageErrors(): { runId: string; at: number; message: string }[] {
    return Array.from(this.storageErrors.entries(), ([runId, info]) => ({ runId, ...info }))
  }
  previewVariant(previous: Run, variant: NonNullable<StartRequest['variant']>) {
    const { input, materials } = commission(
      { parentId: previous.id, reuseSkill: true, variant }, previous, this.runtime, this.records,
    )
    const { variantSkills } = validate(input, previous, this.runtime, this.records, materials, false)
    return {
      components: variantSkills!.map(({ name }) => name),
      ...(variant.bare && { versionKind: 'bare', removed: components(previous).map(({ name }) => name) }),
    }
  }
  start({ omitSkill, pruneUnusedTools, ...input }: StartRequest) {
    if (omitSkill !== undefined) {
      if (input.variant || !omitSkill.trim())
        throw new RequestError(400, '请在同一组对照中指定全部改动。')
      input.variant = { remove: [omitSkill], ...(pruneUnusedTools && { pruneUnusedTools }) }
    } else if (pruneUnusedTools) {
      throw new RequestError(400, '请在移除组件时指定清理选项。')
    }
    if ('validation' in input || 'additionalValidations' in input || 'validationPurpose' in input || 'verification' in input)
      throw new RequestError(400, '请用 materialGroups 明确提交用途为 development 的研发材料。')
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
    const entry = this.records.enqueue(
      operation,
      () => {
        if (!this.dispatching) throw new RequestError(503, '服务正在启动')
        if (this.closing) throw new RequestError(503, '服务即将停止')
        const run = this.prepare(input, previous)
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
    )
    if (!entry) throw new RequestError(409, '该请求编号已用于其他输入，请核对原请求或使用新的编号')
    return entry.created ? this.schedule(entry.run) : entry.run
  }
  message(
    id: string,
    input: { operationId: string; text: string; allowOutboundSearch?: boolean; allowPackageLookup?: boolean; resolvesClarification?: boolean; questionId?: string },
  ) {
    if (this.closing || !this.dispatching) throw new RequestError(503, '定制服务暂不可用。')
    const job = this.jobs.get(id)
    const initial = this.records.get(id)
    if (!initial) throw new RequestError(404, '运行不存在')
    assertNotSnapshotArchived(initial)
    const { operationId, text } = input
    if (!messageAllowed(text, ...modelKeys(this.runtime)))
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
          Boolean(prior.packageLookup?.allowed) !== (input.allowPackageLookup === true) ||
          prior.questionId !== input.questionId || prior.resolvesClarification !== input.resolvesClarification)
          throw new RequestError(409, '消息编号已用于其他内容、用途或联网授权。')
        return { result: {}, persist: false }
      }
      if (thread.nextRunId) throw new RequestError(409, '本次需求已有后续版本，请打开新版本后再发消息。')
      const locked = thread.closingCutoffSequence !== undefined
      const followUp = locked && (run.stage === 'ready' || run.stage === 'unchanged')
      if (job?.controller.signal.aborted || run.stage === 'pausing' ||
          (terminal(run.stage) && run.stage !== 'waiting' && !followUp &&
            !(run.resumable && ['paused', 'failed'].includes(run.stage))))
        throw new RequestError(409, '当前版本无法接收消息，请从已有版本继续定制。')

      const resume = input.resolvesClarification === true
      if (resume && (locked || run.stage !== 'waiting' || run.replyMode !== 'message' ||
          !input.questionId || input.questionId !== run.questionId))
        throw new RequestError(409, '待澄清问题已变更或须在编辑器确认，请刷新后核对。')
      if (input.allowPackageLookup && (!resume || !run.packageLookup))
        throw new RequestError(409, '请针对当前待确认的依赖声明答复。')
      if (!resume && input.questionId !== undefined) throw new RequestError(400, '答复问题须明确选择回复并继续。')
      const now = Date.now()
      const message: ProjectMessage = {
        id: key, runId: id, revision: thread.revision, text, sequence: maxMessageSequence(run) + 1, createdAt: now,
        state: 'received',
        ...(input.allowOutboundSearch && { allowOutboundSearch: true }),
        ...(resume && run.packageLookup && { packageLookup: { ...run.packageLookup, allowed: input.allowPackageLookup === true } }),
        ...(input.resolvesClarification === false && { resolvesClarification: false }),
        ...(locked && { afterClosingCutoff: true }),
        ...(resume && { resolvesClarification: true, questionId: run.questionId, inReplyTo: run.question }),
      }
      thread.messages.push(message)
      run.updatedAt = now
      if (resume) {
        run.stage = 'queued'
        delete run.question
        delete run.questionId
        delete run.packageLookup
        delete run.replyMode
        delete run.nextAction
        delete run.resumedAt
        delete run.deadlineAt
        run.activities.push({ role: 'service', at: now, text: '已收到澄清答复，主 Agent 将从当前进度继续。' })
      }
      return { result: { message, resume } }
    }, { authChanged: !input.allowOutboundSearch })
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
    const allowedKeys = new Set(['remoteModel', 'toolNetwork', 'research', 'hostedSearch'])
    const unknown = Object.keys(raw).filter((k) => !allowedKeys.has(k))
    if (unknown.length) {
      throw new RequestError(400, `外发控制策略包含不支持的字段：${unknown.join('、')}。`)
    }
    const clean: Partial<OutboundPolicy> = {}
    for (const key of ['remoteModel', 'toolNetwork', 'research', 'hostedSearch'] as const) {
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

  restrictServiceOutbound(patch: Partial<OutboundPolicy> & { allowWiden?: boolean }) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw new RequestError(400, '请至少指定一项有效的外发控制策略。')
    }
    const { allowWiden, ...rawChanges } = patch as Record<string, unknown>
    if (allowWiden !== undefined && typeof allowWiden !== 'boolean') {
      throw new RequestError(400, 'allowWiden 必须为布尔值。')
    }
    const changes = this.validateOutboundPatch(rawChanges, 'remoteModel/toolNetwork/research/hostedSearch')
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
    return next
  }

  updateRunControls(
    id: string,
    input:
      | { action: 'restrict_outbound'; outboundPolicy?: Partial<OutboundPolicy>; allowWiden?: boolean }
      | { action: 'withdraw_message'; messageId: string }
      | { action: 'revoke_material'; groupId?: string; reason?: string }
      | { action: 'block_publication'; reason?: string },
  ) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new RequestError(400, '控制请求体格式无效。')
    }
    const raw = input as Record<string, unknown>
    const allowedFieldsByAction: Record<string, Set<string>> = {
      restrict_outbound: new Set(['action', 'outboundPolicy', 'allowWiden']),
      withdraw_message: new Set(['action', 'messageId']),
      revoke_material: new Set(['action', 'groupId', 'reason']),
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
    const now = Date.now()
    const syncControlsToJob = (updated: Run) => {
      if (!job) return
      job.run.outboundPolicy = updated.outboundPolicy
      job.run.materialGroups = updated.materialGroups
      job.run.materialReceipt = updated.materialReceipt
      job.run.publicationBlocked = updated.publicationBlocked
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
          if (isSnapshotArchived(run) && !isTighteningOutbound(effectiveOutboundPolicy(run, this.records), policyPatch))
            throw new RequestError(409, '归档快照仅允许收紧外发许可。')
          run.outboundPolicy = nextPolicy
          if (run.materialGroups) {
            run.materialReceipt = buildMaterialReceipt(
              run.materialGroups, effectiveOutboundPolicy(run, this.records), recipients(this.runtime),
            )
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
      return updated
    }
    if (input.action === 'withdraw_message') {
      if (typeof input.messageId !== 'string' || !input.messageId) throw new RequestError(400, '请提供消息编号。')
      const source = initial.conversation?.messages.find(m => m.id === input.messageId)
      if (!source) throw new RequestError(404, '消息不存在。')
      const origin = source.originRunId ?? source.runId
      this.records.mutateRun(origin, latest => {
        assertNotSnapshotArchived(latest)
        const message = latest.conversation?.messages.find(m => m.id === source.id && m.runId === origin)
        if (!message || (latest.projectId ?? latest.id) !== (initial.projectId ?? initial.id))
          throw new RequestError(404, '消息来源不存在。')
        if (message.withdrawnAt !== undefined) return { result: undefined, persist: false }
        message.withdrawnAt = now
        latest.updatedAt = now
        latest.activities.push({ role: 'service', at: now,
          text: '用户撤回了第 ' + message.sequence + ' 条来信。已发送的请求无法保证追回。' })
        return { result: undefined }
      }, { authChanged: 'global' })
      for (const active of this.jobs.values()) {
        if (active.run.conversation?.messages.some(m => m.id === source.id && (m.originRunId ?? m.runId) === origin))
          syncConversationMessages(active.run, this.records.get(active.run.id))
      }
      return this.records.get(id)!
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
          const group = run.materialGroups?.find((g) => g.id === groupId)
          if (!group) throw new RequestError(404, '未找到指定的材料分组。')
          group.revokedAt = now
          group.revokedReason = reason
          group.allowOutboundSearch = false
          delete group.searchInputs
          group.allowDistribution = false
          run.materialReceipt = buildMaterialReceipt(
            run.materialGroups!,
            effectiveOutboundPolicy(run, this.records),
            recipients(this.runtime),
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
    if (input.action === 'block_publication') {
      if (input.reason !== undefined && typeof input.reason !== 'string') {
        throw new RequestError(400, '禁止发布说明（reason）必须为字符串。')
      }
      const reason = (input.reason ?? '').trim() || '用户通过直接控制禁止对外导出与发布。'
      this.records.mutateRun(
        id,
        (run) => {
          run.publicationBlocked = { at: now, reason, by: 'user' }
          run.updatedAt = now
          run.activities.push({
            role: 'service',
            at: now,
            text: '已登记禁止导出/发布控制，该版本交付包不再对外导出或公开发布（不影响隔离试用、只读报告与项目选用）。',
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

  addOpinionRevision(id: string, input: UserOpinionInput): OpinionRevision {
    if (input.operationId !== undefined && (typeof input.operationId !== 'string' ||
        !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(input.operationId)))
      throw new RequestError(400, '意见操作编号须为 UUID。')
    const { operationId, ...payload } = input
    const revisionId = operationId?.toLowerCase() ?? randomUUID()
    if (input.author !== undefined && input.author !== 'user')
      throw new RequestError(400, '用户只能提交本人的意见。对其他作者的意见可用 rebuts 提出反驳。')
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
        const previous = latest.opinionRevisions?.find(item => item.id === revisionId)
        if (previous) {
          if (latest.opinionOperationDigests?.[revisionId] !== digest(payload))
            throw new RequestError(409, '该操作编号已登记不同的意见。')
          return { result: previous, persist: false }
        }
        if (latest.acceptance?.field?.report?.findings.some(item => item.id === revisionId))
          throw new RequestError(409, '该操作编号已用于现有意见。')
        const audience = input.audience ?? 'private'
        const check = validateOpinionRevisionInput(latest, { ...input, audience, author: 'user' }, this.records)
        if (!check.ok) throw new RequestError(400, check.error)
        const list = (latest.opinionRevisions ??= [])
        const now = Date.now()
        const entry: OpinionRevision = {
          id: revisionId,
          at: now,
          author: 'user',
          audience,
          ...(input.supersedes?.trim() && { supersedes: input.supersedes.trim() }),
          ...(input.rebuts?.trim() && { rebuts: input.rebuts.trim() }),
          ...(check.target && { target: check.target }),
          ...(input.condition?.trim() && { condition: input.condition }),
          basis: input.basis,
          ...(check.evidenceRefs && { evidenceRefs: check.evidenceRefs }),
          ...(input.originalRefs?.length && { originalRefs: input.originalRefs }),
          limitations: (input.limitations ?? []).filter((s) => typeof s === 'string' && s.trim()),
        }
        list.push(entry)
        if (operationId) (latest.opinionOperationDigests ??= {})[revisionId] = digest(payload)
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

  private prepare(request: StartRequest, previous?: Run): Run {
    const { status } = this.runtime
    let operation: ReturnType<typeof commission>
    try {
      operation = commission(request, previous, this.runtime, this.records)
    } catch (error) {
      if (error instanceof RequestError || isStorageError(error)) throw error
      throw new RequestError(400, error instanceof Error ? error.message : '材料分组配置有误')
    }
    const { input, materials, editing } = operation
    const deliveryReview = needsDeliveryReview(input)
    const {
      version, project, harness, actorWireApi, variantSkills, lockedSkills, draft,
      baselineId, explicitBaseline, packages, bindTasks,
    } = validate(input, previous, this.runtime, this.records, materials, editing)
    const outboundPolicy = resolveOutboundPolicy(input.outboundPolicy, previous?.outboundPolicy)
    if (input.research === 'off') outboundPolicy.research = false
    if (previous?.outboundPolicy && !isTighteningOutbound(previous.outboundPolicy, outboundPolicy))
      throw new RequestError(400, '续作不能放宽父版本的委托外发限制。')
    const { groups: carriedGroups, developmentExtraCases } = materials
    const materialReceipt = buildMaterialReceipt(
      carriedGroups, effectiveOutboundPolicy({ outboundPolicy }, this.records), recipients(this.runtime),
    )
    const now = Date.now(),
      id = randomUUID()
    const revision = project ? this.records.nextRevision(project) : 1
    const prepared: Run = {
      id,
      projectId: project ?? id,
      conversation: {
        revision,
        previousRunId: previous?.id,
        messages: [],
      },
      // Plan Section 1.2 & 5.2: Ordinary development runs always allow autonomous
      // on-demand collaboration with the Acceptance Agent via request_review.
      ...(!input.reuseSkill && !variantSkills && { collaboration: { exchanges: [] } }),
      policy: variantSkills ? previous!.policy : (input.policy ?? 'independent'),
      recommendationRequest: input.recommendationRequest,
      repairTargetCaseId: input.repairTargetCaseId,
      trialMode: input.trialMode,
      trialSide: input.trialSide,
      trialRepeats: input.trialRepeats,
      deliveryReview,
      ...(input.installationTrials && { installationTrials: input.installationTrials }),
      ...((input.trialOnly || previous?.trialOnly || (baselineId && this.records.get(baselineId)?.trialOnly)) &&
        { trialOnly: true }),
      ...(previous && request.goal === undefined && request.research === undefined && request.goalAllowOutboundSearch !== false && {
        researchGoalRunId: previous.researchGoalRunId ?? (previous.goalAllowOutboundSearch ? previous.id : undefined),
      }),
      ...(input.goalAllowOutboundSearch !== undefined && { goalAllowOutboundSearch: input.goalAllowOutboundSearch }),
      materialGroups: carriedGroups,
      materialReceipt,
      ...(developmentExtraCases.length && { developmentCases: developmentExtraCases }),
      outboundPolicy,
      ...(lockedSkills && {
        versionKind: input.variant?.bare ? 'bare' : 'bundle',
        skills: lockedSkills, variant: input.variant,
      }),
      ...(baselineId !== undefined && { baselineId }),
      explicitBaseline,
      trialId: input.trialId,
      trialMandatory: input.trialMandatory,
      title: input.goal.trim().split('\n')[0]!,
      goal: input.goal,
      harness,
      fileTask: input.fileTask,
      ...(packages && { reuseDependencies: packages }),
      phase: 'agent',
      resumable: true,
      elapsedMs: 0,
      parentId: input.parentId,
      dailyRequest: input.dailyRequest,
      trial: input.trial,
      expected: variantSkills ? previous!.expected : input.expected,
      scoring: variantSkills ? previous!.scoring : input.scoring,
      exact: variantSkills ? previous!.exact : input.exact,
      reference: input.reference,
      reuseSkill: input.reuseSkill,
      mode: status.mode,
      planner: status.planner,
      ...(this.runtime.grader && { grader: this.runtime.grader.model }),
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
    if (draft) {
      prepared.draftSource = draft.source
      prepared.editingAttempt = 1
      prepared.attempts = [{
        id: randomUUID(), versionKind: 'bundle', skills: draft.skills,
        requiredEntries: draft.requiredEntries,
        reason: '沿用交付失败的组件作为可编辑草稿。', changes: [],
      }]
      prepared.reusedComponentSources = draft.refs
    }
    if (previous && lockedSkills?.length) {
      const replacements = new Set(input.variant?.replace?.map(item => item.name))
      const refs = componentSources(lockedSkills.filter(skill => !replacements.has(skill.name)), previous)
      refs.push(...registryComponentSources(lockedSkills.filter(skill => replacements.has(skill.name)), project ?? id, this.records))
      if (refs.length) prepared.reusedComponentSources = refs
    }
    try {
      lockEnvironment(prepared, this.runtime)
    } catch {
      throw new RequestError(409, '无法核对答题底座、隔离工具或 Python，请检查本次安装。')
    }
    bindTasks(prepared)
    if (previous?.conversation && this.records.keepRevision(previous, prepared))
      prepared.conversation!.revision = previous.conversation.revision
    const fixed = !!(input.reuseSkill || input.variant)
    prepared.conversation!.messages = continuedMessages(previous, id, prepared.conversation!.revision, fixed)
    // The existing requirement revision identifies a replay of the same
    // commission. No author is present to restate its reading on fixed runs.
    if (fixed && previous?.interpretation && prepared.conversation!.revision === previous.interpretation.revision &&
        !isSnapshotArchived(previous) && !isMaterialGroupRevokedLive(previous, 'development-inputs', this.records) &&
        !modelKeys(this.runtime).some(key => privateContent(previous.interpretation, key))) {
      prepared.interpretation = structuredClone(previous.interpretation)
    }
    if (fixed && input.answer) throw new RequestError(400, '固定复测请直接修改对应案例的输入、期望答案或评分方案。')
    if (input.answer && previous) {
      prepared.conversation!.messages.push({
        id: randomUUID(), runId: id, revision: prepared.conversation!.revision, questionId: previous.questionId,
        text: input.answer, inReplyTo: previous.question, createdAt: now, state: 'received',
        sequence: maxMessageSequence(prepared) + 1, resolvesClarification: true,
      })
    }
    if (variantSkills && previous?.usageScenarios) prepared.usageScenarios = structuredClone(previous.usageScenarios)
    else if (prepared.dailyRequest)
      declareScenarios(prepared, [{ request: prepared.dailyRequest }], this.runtime.planner.apiKey)
    // Plan §6.1: Fixed replay/contrast runs without a Main Agent lock their target & message cutoff at submit time.
    if (fixed) lockClosingCutoff(prepared)
    return prepared
  }
  private schedule(run: Run) {
    this.wake()
    return run
  }
  private wake() {
    while (!this.closing && this.jobs.size < this.capacity) {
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
      ...(this.runtime.grader && { grader: { ...this.runtime.grader, thinkingLevel: run.graderThinkingLevel } }),
      actor: { ...this.runtime.actor, thinkingLevel: run.actorThinkingLevel },
    }
    let storageFailed = false
    let hadError = false
    const done = Promise.resolve()
      .then(() => runExperiment(run, previous, runtime, this.engines, this.records, controller.signal))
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
        if (!hadError) this.storageErrors.delete(id)
        if (!storageFailed) {
          this.wake()
        }
      })
    this.jobs.set(id, { run, controller, done, startedAt: Date.now(), cancelRequested: false })
  }
  private unavailable(run: Run, previous?: Run) {
    if (isSnapshotArchived(run)) {
      return '该记录来自历史时点快照归档（只读），不恢复执行。如需复用请在委托中明确选择对象并按当前许可核实。'
    }
    // A committed stop only needs its recorded evidence to complete the report.
    if (run.stoppedWithoutTarget) return
    // A resumed run may only need sealed answers or local packaging. Model
    // permissions are checked against the actual recipient on every dispatch.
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
      if (!run.variant &&
          (base.stage !== 'ready' || !base.restored || !this.records.archive(base.id)))
        return '已选定的对照版本不可用，请恢复重装状态和交付包。'
      const baseGate = canUseAsBaseline(base, this.records, { explicit: run.explicitBaseline })
      if (!baseGate.allowed) return '已选定的对照版本不可用：' + baseGate.reason
    }
    if (run.parentId && !previous) return '无法找到本次依赖的历史版本'
    if (run.draftSource) {
      const permission = canRunIsolatedUse(run, this.records)
      if (!permission.allowed) return permission.reason
    }
    if (run.reuseSkill && previous) {
      const prevGate = canRunIsolatedUse(previous, this.records)
      if (!prevGate.allowed) return '复用组件的来源版本不可用：' + prevGate.reason
    }
    if (run.reuseSkill && !lockedReplay(run))
      return '旧任务未保存入队时的组件版本，请重新选择组件后提交。'
    try {
      const baseline = run.variant ? previous : base
      const packages = reuseDependencies(run.reuseSkill ? run.skills : undefined, baseline, 'resume')
      if (!isDeepStrictEqual(packages, run.reuseDependencies)) throw new Error()
    } catch {
      return '复用组件的运行依赖缺失或已变化，请恢复原安装与包版本后继续。'
    }
    if (previous && run.variant) {
      const replay = contrastRows(previous, this.records)
      if (!replay.length) return '组件对照缺少可复测的原任务，请先核对案例和授权。'
      for (const row of replay) {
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
      latest.resumable = !cancelling
      latest.updatedAt = now
      delete latest.downloadUrl
      delete latest.restored
      if (latest.phase === 'packaging' && latest.delivery) {
        latest.delivery.status = 'interrupted'
        latest.delivery.error ??= '交付已中断，验收结果保留。'
        latest.delivery.endedAt ??= now
        if (latest.delivery.trials && !latest.delivery.smoke) latest.delivery.smoke = 'uncertain'
        latest.nextAction = cancelling
          ? { action: 'finish', owner: 'user', reason: '交付已取消。' }
          : { action: 'repair_execution', owner: 'service', reason: '保留实测结论，恢复时可重试交付。' }
      } else {
        delete latest.nextAction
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
    const runIds = [...new Set([...this.records.queuedIds(), ...this.jobs.keys()])]
    await Promise.all(runIds.map(async (id) => {
      const row = this.records.get(id)
      if (!row || isSnapshotArchived(row)) return
      await this.pause(id).catch(() => {})
    }))
  }
}
