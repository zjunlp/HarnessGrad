import { randomUUID } from 'node:crypto'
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
  return (
    status.harnesses?.find((h) => h.id === harness)?.versions ??
    (harness === 'codex' ? (status.codexVersions ?? [status.codexVersion]) : [])
  )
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
    input.codexVersion ??
    (previous && (previous.harness ?? 'codex') === harness ? previous.codexVersion : choices[0])
  if (!version || !choices.includes(version))
    throw new RequestError(400, '请选择本机已安装的 ' + (harness === 'codex' ? 'Codex' : 'Pi') + ' 版本')
  if (input.omitSkill !== undefined) {
    if (
      !input.reuseSkill ||
      !previous ||
      previous.stage !== 'ready' ||
      skills.length < 2 ||
      !skills.some((s) => s.name === input.omitSkill)
    )
      throw new RequestError(400, '移除对照需要在已完成的多组件版本中指定一个插件')
    if (
      harness !== (previous.harness ?? 'codex') ||
      caseKey(input.trial ?? '', input.fileTask) !== caseKey(previous.trial ?? '', previous.fileTask) ||
      version !== previous.codexVersion ||
      previous.actor !== status.actor ||
      input.trial !== previous.trial
    )
      throw new RequestError(400, '移除对照需保持相同底座、答题模型和试用输入')
    if (input.validation) throw new RequestError(400, '移除对照沿用已有检查，请勿新增验证输入')
  }
  return { version, project, harness }
}

export class Workflow {
  runtime: Runtime
  records: Records
  engines: Engines
  private jobs = new Map<string, { controller: AbortController; done: Promise<void> }>()
  private closing = false
  constructor(runtime: Runtime, records: Records, engines: Engines) {
    this.runtime = runtime
    this.records = records
    this.engines = engines
  }
  start(input: StartRequest) {
    if (this.closing) throw new RequestError(503, '服务即将停止')
    const { status } = this.runtime
    const previous = input.parentId ? this.records.get(input.parentId) : undefined
    const { version, project, harness } = validate(input, previous, this.runtime, this.records)
    const now = Date.now(),
      id = randomUUID()
    const run: Run = {
      id,
      projectId: project ?? id,
      title: input.goal.trim().split('\n')[0]!,
      goal: input.goal,
      harness,
      fileTask: input.fileTask,
      phase: 'agent',
      resumable: true,
      resumedAt: now,
      elapsedMs: 0,
      parentId: input.parentId,
      trial: input.trial?.trim() ? input.trial : undefined,
      expected: input.expected?.trim() ? input.expected : undefined,
      exact: input.exact,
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
      codexVersion: version,
      createdAt: now,
      updatedAt: now,
      stage: 'queued',
      activities: [],
      attempts: [],
      comparisons: [],
      limitations: [],
    }
    return this.schedule(run, previous)
  }
  private schedule(run: Run, previous?: Run) {
    const { id } = run
    this.records.put(run)
    const controller = new AbortController()
    const timeout = this.runtime.timeoutMs
    const timer =
      timeout === undefined
        ? undefined
        : setTimeout(() => controller.abort(new DOMException('Timeout', 'TimeoutError')), timeout)
    const done = Promise.resolve()
      .then(() => runExperiment(run, previous, this.runtime, this.engines, this.records, controller.signal))
      .finally(() => {
        clearTimeout(timer)
        this.jobs.delete(id)
      })
    this.jobs.set(id, { controller, done })
    return run
  }
  resume(id: string) {
    if (this.closing) throw new RequestError(503, '服务即将停止')
    const run = this.records.get(id)
    if (!run) throw new RequestError(404, '运行不存在')
    if (!run.resumable || !['paused', 'failed'].includes(run.stage) || this.jobs.has(id))
      throw new RequestError(409, '只能继续已暂停或中断的任务')
    const { status } = this.runtime
    if (
      !status.available ||
      status.mode !== run.mode ||
      status.actor !== run.actor ||
      status.planner !== run.planner ||
      !versions(status, run.harness ?? 'codex').includes(run.codexVersion)
    )
      throw new RequestError(409, '请恢复本次使用的模型及答题底座版本后继续')
    const previous = run.parentId ? this.records.get(run.parentId) : undefined
    if (run.parentId && !previous) throw new RequestError(409, '无法找到本次依赖的历史版本')
    run.stage = 'queued'
    run.resumedAt = run.updatedAt = Date.now()
    delete run.error
    run.activities.push({
      role: 'service',
      text: '从保存的进度继续，复用已完成的回答和评分',
      at: run.updatedAt,
    })
    return this.schedule(run, previous)
  }
  async pause(id: string) {
    const job = this.jobs.get(id)
    const run = this.records.get(id)
    if (!run) throw new RequestError(404, '运行不存在')
    if (job && !terminal(run.stage) && !job.controller.signal.aborted) {
      job.controller.abort(new DOMException('Pause', 'PauseError'))
      run.stage = 'pausing'
      this.records.put(run)
    }
    if (job) await job.done
    return this.records.get(id)!
  }
  async cancel(id: string) {
    const job = this.jobs.get(id)
    if (job) {
      job.controller.abort()
      await job.done
    }
    const run = this.records.get(id)
    if (!run) throw new RequestError(404, '运行不存在')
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
    await Promise.all([...this.jobs.keys()].map((id) => this.pause(id)))
  }
}
