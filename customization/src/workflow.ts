import { randomUUID } from 'node:crypto'
import { Records, terminal, normalize } from './records.ts'
import type { Runtime } from './config.ts'
import type { Run, StartRequest } from '../contract.ts'
import { runExperiment, type Engines } from './experiment.ts'
export type { Engines } from './experiment.ts'

export class RequestError extends Error {
  statusCode: number
  constructor(code: number, message: string) {
    super(message)
    this.statusCode = code
  }
}

function validate(input: StartRequest, previous: Run | undefined, runtime: Runtime, records: Records) {
  const { status } = runtime
  if (!status.available) throw new RequestError(503, status.problem || '模型服务未就绪')
  if (!input.goal.trim()) throw new RequestError(400, '请填写定制需求')
  if (input.parentId && !previous) throw new RequestError(404, '未找到原始定制记录')
  if (previous && !terminal(previous.stage)) throw new RequestError(409, '前一次运行仍在进行')
  if (input.expected?.trim() && !input.trial?.trim())
    throw new RequestError(400, '请填写期望答案对应的试用输入')
  if (input.exact && !input.expected?.trim()) throw new RequestError(400, '逐字匹配需要期望答案')
  const project = previous?.projectId ?? previous?.id
  if (input.additionalValidations?.length && !input.validation)
    throw new RequestError(400, '请先填写第一条验收')
  const unique = new Set<string>()
  for (const { prompt, expected } of input.validation
    ? [input.validation, ...(input.additionalValidations ?? [])]
    : []) {
    const key = normalize(prompt)
    if (unique.has(key)) throw new RequestError(400, '请合并输入相同的验收用例')
    unique.add(key)
    if (!prompt.trim() || !expected.trim()) throw new RequestError(400, '请同时填写验证输入和判据')
    if (
      normalize(prompt) === normalize(input.trial ?? '') ||
      (project && records.usedForDevelopment(project, prompt))
    )
      throw new RequestError(400, '验证请使用未参与试用或修改的新输入')
  }
  const skills = previous?.skills ?? (previous?.skill ? [previous.skill] : [])
  if (input.reuseSkill && (!skills.length || !input.trial?.trim() || previous?.goal !== input.goal))
    throw new RequestError(400, '沿用插件需要已生成的版本、相同的需求和一条试用输入')
  const version = input.codexVersion ?? previous?.codexVersion ?? status.codexVersion
  if (!(status.codexVersions ?? [status.codexVersion]).includes(version))
    throw new RequestError(400, '请选择本机已安装的 Codex 版本')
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
      version !== previous.codexVersion ||
      previous.actor !== status.actor ||
      input.trial !== previous.trial
    )
      throw new RequestError(400, '移除对照需保持相同底座、答题模型和试用输入')
    if (input.validation) throw new RequestError(400, '移除对照沿用已有检查，请勿新增验证输入')
  }
  return { version, project }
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
    const { version, project } = validate(input, previous, this.runtime, this.records)
    const now = Date.now(),
      id = randomUUID()
    const run: Run = {
      id,
      projectId: project ?? id,
      title: input.goal.trim().split('\n')[0]!,
      goal: input.goal,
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
  async cancel(id: string) {
    const job = this.jobs.get(id)
    if (job) {
      job.controller.abort()
      await job.done
    }
    const run = this.records.get(id)
    if (!run) throw new RequestError(404, '运行不存在')
    return run
  }
  async close() {
    this.closing = true
    await Promise.all([...this.jobs.keys()].map((id) => this.cancel(id)))
  }
}
