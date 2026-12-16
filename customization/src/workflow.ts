import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { makeVariant } from './contrast.ts'
import { validateComponents } from './components.ts'
import { Records, terminal, caseKey } from './records.ts'
import type { Runtime } from './config.ts'
import { validateFileTask } from './file-task.ts'
import type { Run, StartRequest, Harness, Status } from '../contract.ts'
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

function validate(input: StartRequest, previous: Run | undefined, runtime: Runtime, records: Records) {
  const { status } = runtime
  if (!status.available) throw new RequestError(503, status.problem || '模型服务未就绪')
  if (!input.goal.trim()) throw new RequestError(400, '请填写定制需求')
  if (input.parentId && !previous) throw new RequestError(404, '未找到原始定制记录')
  if (previous && !terminal(previous.stage)) throw new RequestError(409, '前一次运行仍在进行')
  try {
    for (const row of [input, input.validation, ...(input.additionalValidations ?? [])]) {
      if (row?.fileTask !== undefined) validateFileTask(row.fileTask)
    }
  } catch (error) {
    throw new RequestError(400, error instanceof Error ? error.message : '文件格式有误')
  }
  if (input.fileTask && !input.trial?.trim()) throw new RequestError(400, '请说明要对文件执行的操作')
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
    !input.expected?.trim() &&
    !input.fileTask
  )
    throw new RequestError(400, '请提供需要核对的期望结果或指定验收案例')
  if (input.policy === 'repair' && !input.trial?.trim())
    throw new RequestError(400, '请提供需要修复的原始任务')
  if (input.variant && input.omitSkill !== undefined)
    throw new RequestError(400, '请在同一组对照中指定全部改动。')
  if (input.pruneUnusedTools && !input.omitSkill)
    throw new RequestError(400, '只有移除组件时能清理不再使用的工具')
  const unique = new Set<string>()
  for (const { prompt, expected, fileTask } of input.validation
    ? [input.validation, ...(input.additionalValidations ?? [])]
    : []) {
    const key = caseKey(prompt, fileTask)
    if (unique.has(key)) throw new RequestError(400, '请合并输入相同的验收用例')
    unique.add(key)
    if (!prompt.trim() || (!fileTask && !expected?.trim()))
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
  const choices = versions(status, harness)
  const version =
    input.harnessVersion ??
    (previous && (previous.harness ?? 'codex') === harness ? previous.harnessVersion : choices[0])
  if (!version || !choices.includes(version))
    throw new RequestError(400, '请选择本机已安装的 ' + (harness === 'codex' ? 'Codex' : 'Pi') + ' 版本')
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
  return { version, project, harness, variantSkills }
}

export class Workflow {
  runtime: Runtime
  records: Records
  engines: Engines
  private jobs = new Map<string, { controller: AbortController; done: Promise<void> }>()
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
    return !this.dispatching || this.closing || this.jobs.size > 0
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
    const entry = this.records.enqueue(startOperation(input), () => {
      if (!this.dispatching) throw new RequestError(503, '服务正在启动')
      if (this.closing) throw new RequestError(503, '服务即将停止')
      const previous = input.parentId ? this.records.get(input.parentId) : undefined
      return this.prepare(input, previous)
    })
    if (!entry) throw new RequestError(409, '该请求编号已用于其他输入，请核对原请求或使用新的编号')
    return entry.created ? this.schedule(entry.run) : entry.run
  }
  private prepare(input: StartRequest, previous?: Run): Run {
    const { status } = this.runtime
    const { version, project, harness, variantSkills } = validate(input, previous, this.runtime, this.records)
    const now = Date.now(),
      id = randomUUID()
    return {
      id,
      projectId: project ?? id,
      policy: variantSkills ? previous!.policy : (input.policy ?? 'independent'),
      ...(variantSkills && { skills: variantSkills, variant: input.variant }),
      baselineId: input.baselineId,
      pruneUnusedTools: input.pruneUnusedTools,
      title: input.goal.trim().split('\n')[0]!,
      goal: input.goal,
      harness,
      fileTask: input.fileTask,
      phase: 'agent',
      resumable: true,
      elapsedMs: 0,
      parentId: input.parentId,
      trial: input.trial?.trim() ? input.trial : undefined,
      expected: variantSkills ? previous!.expected : input.expected?.trim() ? input.expected : undefined,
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
  }
  private schedule(run: Run) {
    this.wake()
    return run
  }
  private wake() {
    while (!this.closing && this.jobs.size < this.capacity) {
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
    const done = Promise.resolve()
      .then(() => runExperiment(run, previous, this.runtime, this.engines, this.records, controller.signal))
      .finally(() => {
        clearTimeout(timer)
        this.jobs.delete(id)
        this.wake()
      })
    this.jobs.set(id, { controller, done })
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
      return '请恢复本次使用的模型、服务地址、协议及答题底座版本后继续'
    if (run.baselineId && !this.records.get(run.baselineId)?.skills?.length) return '无法找到已选定的对照版本'
    if (run.parentId && !previous) return '无法找到本次依赖的历史版本'
  }
  resume(id: string) {
    if (!this.dispatching) throw new RequestError(503, '服务正在启动')
    if (this.closing) throw new RequestError(503, '服务即将停止')
    const run = this.records.get(id)
    if (!run) throw new RequestError(404, '运行不存在')
    if (!run.resumable || !['paused', 'failed'].includes(run.stage) || this.jobs.has(id))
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
      text: '已排队等待继续，复用已完成的回答和评分',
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
    await Promise.all([...this.records.queuedIds(), ...this.jobs.keys()].map((id) => this.pause(id)))
  }
}
