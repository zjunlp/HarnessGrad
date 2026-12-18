import { actorWire, actorWires, harnessName, isHarness, supportsActorWire, type ActorWire } from './harness.ts'
import { continuation } from './conversation.ts'
import type { ProjectMessage } from './project-contract.ts'
import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { makeVariant } from './contrast.ts'
import { validateComponents } from './components.ts'
import { Records, terminal, caseKey, stopClock } from './records.ts'
import { supportsThinking, type Runtime } from './config.ts'
import { validateFileTask } from './file-task.ts'
import { checkEnvironmentOutputs, planEnvironment, type EnvironmentPlan } from './environments/catalog.ts'
import { taskBrowserStatus } from './environments/task-browser.ts'
import { deliveryPaths, hasFileReference } from './file-contract.ts'
import type { AcceptanceCase, Comparison, Run, StartRequest, Harness, Status } from '../contract.ts'
import { bindScoring, controlMethods, validateControls } from './evaluation/plan.ts'
import { verifySubmission } from './sealed-submission.ts'
import { regradeSavedComparison } from './evaluation/regrade.ts'
import { comparisonSnapshot } from './console-snapshot.ts'
import { digest, lockEnvironment } from './execution.ts'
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
    // The legacy Pi clients could request high independently of model defaults.
    if (locked[field] === undefined)
      return '旧记录未保存' + label + '的思考强度，无法核对原配置。请另开一次运行。'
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
function resolveScoring(input: StartRequest, previous: Run | undefined, runtime: Runtime): StartRequest {
  const earlier = previous?.validation ? [previous.validation, ...(previous.additionalValidations ?? [])] : []
  function resolve(row: AcceptanceCase | StartRequest, prior?: AcceptanceCase | Run) {
    const prompt = 'prompt' in row ? row.prompt : row.trial
    if (row.reuseScoring) {
      if (
        row.scoring !== undefined ||
        !prior?.scoring ||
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
  const validation = (row: AcceptanceCase) => {
    const copy = { ...row }
    resolve(
      copy,
      earlier.find((item) => item.prompt === row.prompt && isDeepStrictEqual(item.fileTask, row.fileTask)),
    )
    return copy
  }
  if (input.validation) draft.validation = validation(input.validation)
  if (input.additionalValidations) draft.additionalValidations = input.additionalValidations.map(validation)
  return draft
}

function validate(input: StartRequest, previous: Run | undefined, runtime: Runtime, records: Records) {
  const { status } = runtime
  if (!status.available) throw new RequestError(503, status.problem || '模型服务未就绪')
  if (!input.goal.trim()) throw new RequestError(400, '请填写定制需求')
  if (input.parentId && !previous) throw new RequestError(404, '未找到原始定制记录')
  if (previous && !terminal(previous.stage)) throw new RequestError(409, '前一次运行仍在进行')
  const taskLocks = new Map<string, string>()
  const plans = new Map<string, EnvironmentPlan>()
  try {
    for (const row of [input, input.validation, ...(input.additionalValidations ?? [])]) {
      if (row?.fileTask !== undefined) validateFileTask(row.fileTask)
      const env = row?.fileTask?.environment
      if (env && row.fileTask) {
        const plan = plans.get(env) ?? planEnvironment(env)
        checkEnvironmentOutputs(plan, deliveryPaths(row.fileTask))
        plans.set(env, plan)
        taskLocks.set(env, plan.digest)
      }
      if (row?.fileTask?.service?.browser) {
        const browser = taskBrowserStatus()
        if (!browser.available) throw new Error(browser.reason || '未安装浏览器环境。')
      }
      if (row?.fileTask?.reply === 'forbidden' && row.expected?.trim())
        throw new Error('禁止提交正文时不能另填正文期望。')
      if (row?.fileTask && row.expected?.trim() && !row.fileTask.reply && !row.scoring)
        row.fileTask = { ...row.fileTask, reply: 'required' }
    }
  } catch (error) {
    throw new RequestError(400, error instanceof Error ? error.message : '文件格式有误')
  }
  if (input.fileTask && !input.trial?.trim()) throw new RequestError(400,
    input.fileTask.environment || input.fileTask.service ? '请说明需要完成的交互任务' : '请说明要对文件执行的操作')
  if (input.expected?.trim() && !input.trial?.trim())
    throw new RequestError(400, '请填写期望答案对应的试用输入')
  if (input.exact && !input.fileTask && !input.expected?.trim())
    throw new RequestError(400, '逐字匹配需要期望答案')
  const project = previous?.projectId ?? previous?.id
  if (input.additionalValidations?.length && !input.validation)
    throw new RequestError(400, '请先填写第一条验收')
  if (input.policy === 'trial' && input.validation)
    throw new RequestError(400, '仅试用不执行独立验收，请更改验收目标或移除保留案例')
  if (
    !input.variant &&
    !input.omitSkill &&
    input.policy === 'specified' &&
    !input.validation &&
    !input.scoring &&
    !input.expected?.trim() &&
    !hasFileReference(input.fileTask)
  )
    throw new RequestError(400, '请提供需要核对的期望结果或指定验收案例')
  if (input.policy === 'repair' && !input.trial?.trim())
    throw new RequestError(400, '请提供需要修复的原始任务')
  if (input.variant && input.omitSkill !== undefined)
    throw new RequestError(400, '请在同一组对照中指定全部改动。')
  if (input.pruneUnusedTools && !input.omitSkill)
    throw new RequestError(400, '只有移除组件时能清理不再使用的工具')
  const unique = new Set<string>()
  for (const { prompt, expected, fileTask, scoring } of input.validation
    ? [input.validation, ...(input.additionalValidations ?? [])]
    : []) {
    const key = caseKey(prompt, fileTask)
    if (unique.has(key)) throw new RequestError(400, '请合并输入相同的验收用例')
    unique.add(key)
    if (!prompt.trim() || (!hasFileReference(fileTask) && !scoring && !expected?.trim()))
      throw new RequestError(400, '请同时填写验证输入和判据')
    if (
      key === caseKey(input.trial ?? '', input.fileTask) ||
      (project && records.usedForDevelopment(project, prompt, fileTask))
    )
      throw new RequestError(400, '验证请使用未参与试用或修改的新输入')
  }
  const skills = previous?.skills ?? (previous?.skill ? [previous.skill] : [])
  if (input.reuseSkill && (!skills.length || !input.trial?.trim() || previous?.goal !== input.goal))
    throw new RequestError(400, '沿用插件需要已生成的版本、相同的需求和一条试用输入')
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
  if (input.baselineId !== undefined) {
    const base = records.get(input.baselineId)
    if (
      !project ||
      input.omitSkill ||
      input.variant ||
      !base ||
      (base.projectId ?? base.id) !== project ||
      base.stage !== 'ready' ||
      !base.restored ||
      !base.skills?.length ||
      base.harness !== harness ||
      base.harnessVersion !== version
    )
      throw new RequestError(400, '请选择本项目中已重装通过且底座版本相同的对照版本')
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
  }
  if (input.reuseSkill) {
    try {
      const variant =
        input.variant ??
        (input.omitSkill
          ? { remove: [input.omitSkill], pruneUnusedTools: input.pruneUnusedTools }
          : undefined)
      if (variant) variantSkills = makeVariant(skills, variant, harness, project).skills
      else validateComponents(skills, harness)
    } catch (err) {
      throw new RequestError(400, err instanceof Error ? err.message : '所选组件不满足安装要求')
    }
  }
  return { version, project, harness, actorWireApi, variantSkills, taskLocks }
}

export class Workflow {
  runtime: Runtime
  records: Records
  engines: Engines
  private jobs = new Map<string, { run: Run; controller: AbortController; done: Promise<void> }>()
  private regrades = new Map<string, { controller: AbortController; done: Promise<Comparison> }>()
  private readonly capacity = concurrency()
  private closing = false
  private dispatching = false
  constructor(runtime: Runtime, records: Records, engines: Engines, options?: { deferDispatch: boolean }) {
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
    return !this.dispatching || this.closing || this.jobs.size > 0 || this.regrades.size > 0
  }
  regradeReceipt(run: Run, operationId: string, inputDigest?: string) {
    if (typeof operationId !== 'string' || !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(operationId))
      throw new RequestError(400, '复评请求编号必须是 UUID。')
    const id = operationId.toLowerCase()
    const result = this.records.regradeRequest(run, id, inputDigest)
    if (result === 'conflict') throw new RequestError(409, '该复评编号对应的输入或原始记录不同，未再次复评。')
    if (result === 'started' && this.regrades.has(id))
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
    client: AbortSignal,
  ) {
    const { operationId = randomUUID(), ...payload } = input
    const inputDigest = digest(payload)
    const saved = this.regradeReceipt(run, operationId, inputDigest)
    if (saved) return saved
    const id = operationId.toLowerCase()
    if (!this.dispatching || this.closing) throw new RequestError(503, '定制服务暂不可用。')
    if (run.stage !== 'ready' && run.stage !== 'unchanged')
      throw new RequestError(409, '请在本次定制完成后复评。')
    const row = run.comparisons?.[input.comparison - 1]
    if (!Number.isSafeInteger(input.comparison) || input.comparison < 1 || row?.kind !== 'development')
      throw new RequestError(400, '请选择已完成的公开试用案例。')
    const { planner, actor, timeoutMs } = this.runtime
    if (!input.reason.trim() || [planner, actor].some(({ apiKey }) => privateContent(input.reason, apiKey)))
      throw new RequestError(400, '请说明复评依据，勿包含受保护内容。')
    const scoring = checkedPlan(input.scoring, row.check.fileTask, this.runtime)
    const verifySaved = () => {
      for (const side of ['original', 'candidate'] as const) {
        const attempt = row.executionIds?.[side]
        const answer = row[side]
        if (!attempt || !answer) continue
        const ticket = run.executionHistory?.find((item) => item.id === attempt)
        try {
          if (!ticket || ticket.side !== side || ticket.answerDigest !== digest(answer))
            throw new Error()
          verifySubmission(this.records.environmentRoot, run.projectId ?? run.id, ticket, answer)
        } catch {
          throw new RequestError(409, '答卷与封存证据不一致或证据缺失，未派发复评。')
        }
      }
    }
    verifySaved()
    if (this.jobs.size + this.regrades.size >= this.capacity)
      throw new RequestError(409, '当前并发任务已达上限，请稍后再试。')
    const controller = new AbortController()
    const signals = [controller.signal, client]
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
    const done = regradeSavedComparison(
      preview,
      { reason: input.reason, scoring },
      { model: planner, signal, grade: this.engines.grade, receipts: run.executionHistory, verifySaved },
    )
    this.regrades.set(id, { controller, done })
    try {
      const result = await done
      signal.throwIfAborted()
      return this.records.saveRegrade(
        run,
        input.comparison,
        input.reason,
        comparisonSnapshot(result, true),
        id,
      )
    } catch (error) {
      this.records.stopRegrade(id, !signal.aborted && error instanceof SubmissionIssue ? 'failed' : 'unknown')
      if (signal.aborted)
        throw new RequestError(
          408,
          '复评已取消或超时，结果未知，可能已计费。原判保持不变，请按编号 ' + id + ' 查询。',
        )
      if (error instanceof SubmissionIssue) throw new RequestError(400, error.message)
      throw new RequestError(500, '复评结果未知，可能已计费。原判保持不变，请按编号 ' + id + ' 查询。')
    } finally {
      this.regrades.delete(id)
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
    )
    return { components: variantSkills!.map(({ name }) => name) }
  }
  start(input: StartRequest) {
    const previous = input.parentId ? this.records.get(input.parentId) : undefined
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
  message(id: string, input: { operationId: string; text: string }) {
    if (this.closing || !this.dispatching) throw new RequestError(503, '定制服务暂不可用。')
    const job = this.jobs.get(id)
    const run = job && !terminal(job.run.stage) ? job.run : this.records.get(id)
    if (!run) throw new RequestError(404, '运行不存在')
    const { operationId, text } = input
    if (
      typeof text !== 'string' ||
      !text.trim() ||
      [this.runtime.actor, this.runtime.planner].some((m) => privateContent(text, m.apiKey))
    )
      throw new RequestError(400, '请输入消息，勿包含受保护内容。')
    if (typeof operationId !== 'string' || !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(operationId))
      throw new RequestError(400, '请求编号必须是 UUID')
    const key = operationId.toLowerCase()
    const thread = (run.conversation ??= { revision: 1, messages: [] })
    const prior = thread.messages.find((m) => m.id === key)
    if (prior) {
      if (prior.runId !== id || prior.text !== text) throw new RequestError(409, '消息编号已用于其他内容。')
      return run
    }
    if (thread.nextRunId) {
      if (
        run.stage === 'waiting' &&
        thread.messages.some((m) => m.runId === id && m.state === 'applied' && m.text === text)
      )
        return run
      throw new RequestError(409, '本次需求已有后续版本，请打开新版本后再发消息。')
    }
    if (
      job?.controller.signal.aborted ||
      run.stage === 'pausing' ||
      (terminal(run.stage) &&
        run.stage !== 'waiting' &&
        !(run.resumable && ['paused', 'failed'].includes(run.stage)))
    )
      throw new RequestError(409, '当前版本无法接收消息，请从已有版本继续定制。')
    const message: ProjectMessage = { id: key, text, createdAt: Date.now(), runId: id, state: 'received' }
    if (run.stage === 'waiting') {
      if (thread.messages.some((m) => m.checkCriteria && m.revision === thread.revision))
        throw new RequestError(409, '请先编辑并核对本版本的试用和验收要求。')
      this.advance({ ...run, conversation: { ...thread, messages: [...thread.messages, message] } }, [
        message,
      ])
      this.wake()
      return this.records.get(id)!
    }
    thread.messages.push(message)
    run.updatedAt = message.createdAt
    this.records.put(run)
    return run
  }

  private advance(run: Run, updates: ProjectMessage[]) {
    const thread = run.conversation!
    const parent = { ...run, activities: [...run.activities], resumable: false }
    if (parent.stage !== 'waiting') {
      parent.stage = 'cancelled'
      stopClock(parent, Date.now())
    }
    parent.updatedAt = Date.now()
    const next = this.prepare(continuation(run, updates, this.records.requirements(run)), parent)
    const revision = next.conversation!.revision
    const messages = thread.messages.map((m) => {
      if (updates.includes(m)) return { ...m, state: 'applied' as const, revision }
      if (m.runId === run.id && m.delivery === 'pending')
        return {
          ...m,
          state: 'answered' as const,
          delivery: 'superseded' as const,
          reply: '原版本已停止，这条公开补充未确认送达，也未转给新版本。',
        }
      return m
    })
    parent.conversation = { ...thread, nextRunId: next.id, messages }
    next.conversation = { revision, previousRunId: run.id, messages }
    if (updates.some((m) => m.checkCriteria)) {
      next.resumable = false
      next.stage = 'waiting'
      next.decision = 'clarify'
      next.question = '补充内容可能影响原任务或判据。请编辑并核对试用、期望结果和保留案例后再开始。'
      next.activities.push({ at: next.updatedAt, role: 'service', text: next.question })
    }
    parent.activities.push({
      at: parent.updatedAt,
      role: 'service',
      text: '后续工作已转入需求版本 ' + revision + '。',
    })
    this.records.enqueue(undefined, () => next, parent)
    Object.assign(run, parent)
  }
  private prepare(input: StartRequest, previous?: Run): Run {
    const { status } = this.runtime
    input = resolveScoring(input, previous, this.runtime)
    const { version, project, harness, actorWireApi, variantSkills, taskLocks } = validate(input, previous, this.runtime, this.records)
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
      policy: variantSkills ? previous!.policy : (input.policy ?? 'independent'),
      ...(variantSkills && { skills: variantSkills, variant: input.variant }),
      baselineId: input.baselineId,
      pruneUnusedTools: input.pruneUnusedTools,
      title: input.goal.trim().split('\n')[0]!,
      goal: input.goal,
      harness,
      fileTask: input.fileTask,
      ...(taskLocks.size && { taskEnvironments: Object.fromEntries(taskLocks) }),
      phase: 'agent',
      resumable: true,
      elapsedMs: 0,
      parentId: input.parentId,
      trial: input.trial?.trim() ? input.trial : undefined,
      expected: variantSkills ? previous!.expected : input.expected?.trim() ? input.expected : undefined,
      scoring: variantSkills ? previous!.scoring : input.scoring,
      exact: variantSkills ? previous!.exact : input.exact,
      reference: input.reuseSkill
        ? previous?.reference
        : input.reference?.trim()
          ? input.reference
          : undefined,
      validation: input.validation,
      additionalValidations: input.additionalValidations,
      reuseSkill: input.reuseSkill,
      omitSkill: input.omitSkill,
      mode: status.mode,
      planner: status.planner,
      actor: status.actor,
      actorWireApi,
      ...thinkingSettings(this.runtime),
      modelRoute: this.runtime.modelRoute,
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
    return prepared
  }
  private schedule(run: Run) {
    this.wake()
    return run
  }
  private wake() {
    while (!this.closing && this.jobs.size + this.regrades.size < this.capacity) {
      const run = this.records.claimNext(this.runtime.timeoutMs)
      if (!run) break
      const previous = run.parentId ? this.records.get(run.parentId) : undefined
      const problem = this.unavailable(run, previous)
      if (problem) {
        run.stage = 'paused'
        delete run.resumedAt
        delete run.deadlineAt
        run.activities.push({ role: 'service', at: run.updatedAt, text: problem })
        this.records.put(run)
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
    const done = Promise.resolve()
      .then(() =>
        runExperiment(run, previous, runtime, this.engines, this.records, controller.signal, (updates) => {
          controller.signal.throwIfAborted()
          this.advance(run, updates)
          controller.abort(new DOMException('Revised', 'RevisionError'))
        }),
      )
      .finally(() => {
        clearTimeout(timer)
        this.jobs.delete(id)
        this.wake()
      })
    this.jobs.set(id, { run, controller, done })
  }
  private unavailable(run: Run, previous?: Run) {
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
    if (run.baselineId && !this.records.get(run.baselineId)?.skills?.length) return '无法找到已选定的对照版本'
    if (run.parentId && !previous) return '无法找到本次依赖的历史版本'
  }
  resume(id: string) {
    if (!this.dispatching) throw new RequestError(503, '服务正在启动')
    if (this.closing) throw new RequestError(503, '服务即将停止')
    const run = this.records.get(id)
    if (!run) throw new RequestError(404, '运行不存在')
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
      text: run.phase === 'packaging' && run.delivery?.status
        ? '已排队重试交付，保留已完成的验收结果。'
        : '已排队等待继续，复用已完成的回答和评分',
      at: run.updatedAt,
    })
    if (!this.records.claimResume(run, stage, updatedAt))
      throw new RequestError(409, '运行状态已经变更，请刷新后核对进度')
    return this.schedule(run)
  }
  private stopQueued(run: Run, stage: 'paused' | 'cancelled') {
    run.stage = stage
    run.resumable = stage === 'paused'
    run.updatedAt = Date.now()
    run.activities.push({
      role: 'service',
      at: run.updatedAt,
      text: stage === 'paused' ? '已在排队时暂停，等待继续' : '已取消排队',
    })
    this.records.put(run)
    return run
  }
  async pause(id: string) {
    const job = this.jobs.get(id)
    const run = this.records.get(id)
    if (!run) throw new RequestError(404, '运行不存在')
    if (!job && run.stage === 'queued') return this.stopQueued(run, 'paused')
    if (job && !terminal(run.stage) && !job.controller.signal.aborted) {
      run.stage = 'pausing'
      this.records.put(run)
      job.controller.abort(new DOMException('Pause', 'PauseError'))
    }
    if (job) await job.done
    return this.records.get(id)!
  }
  async cancel(id: string) {
    const job = this.jobs.get(id)
    if (job) {
      const pending = this.records.get(id)
      if (pending && !terminal(pending.stage)) {
        pending.stage = 'pausing'
        pending.resumable = false
        this.records.put(pending)
      }
      job.controller.abort()
      await job.done
    }
    const run = this.records.get(id)
    if (!run) throw new RequestError(404, '运行不存在')
    if (!job && run.stage === 'queued') return this.stopQueued(run, 'cancelled')
    if (run.stage === 'paused') {
      run.stage = 'cancelled'
      run.resumable = false
      run.updatedAt = Date.now()
      run.activities.push({ role: 'service', text: '已停止本次定制', at: run.updatedAt })
      this.records.put(run)
    }
    return run
  }
  async close() {
    this.closing = true
    // An unsuccessful launch must preserve every unclaimed ticket in FIFO order.
    if (!this.dispatching) return
    for (const { controller } of this.regrades.values()) controller.abort()
    await Promise.all([
      Promise.allSettled(Array.from(this.regrades.values(), ({ done }) => done)),
      ...[...this.records.queuedIds(), ...this.jobs.keys()].map((id) => this.pause(id)),
    ])
  }
}
