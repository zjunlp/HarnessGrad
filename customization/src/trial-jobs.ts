import { randomUUID } from 'node:crypto'
import type { AgentStep, Run, TrialJob } from '../contract.ts'
import type { AgentTool } from './session-tools.ts'
import { publicTrialExecutions } from './trial-files.ts'
import { executionOperations, publicOperationIds, withTrial } from './trial-control.ts'
import { modelJSON } from './planner-data.ts'

const experiments = new Set([
  'prepare_trial', 'add_probe', 'check_candidate', 'propose_candidate', 'compare_variant', 'compare_without',
])
// One mutable public roster. Research, candidate inspection and analysis of
// previously submitted files may proceed while an experiment is in flight.
const exclusive = new Set([...experiments, 'ask_user', 'finish', 'review_implementation', 'bind_delivery_probe', 'import_plugin'])
const waitMs = {
  type: 'integer', minimum: 0, maximum: 2 ** 31 - 1,
  description: '本次最多等待的毫秒数，0 立即返回。只控制等待，不改变作业期限。',
}
const id = { type: 'string', minLength: 1, description: '本次公开试用的作业编号。' }
const validWait = (n: unknown) => n === undefined ||
  (typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= waitMs.maximum)

export function trialInput(name: string, input: Record<string, unknown>) {
  if (!experiments.has(name)) return input
  const { background: _, waitMs: __, ...args } = input
  return args
}

export function trialParameters(name: string, schema: AgentTool['parameters']) {
  if (!experiments.has(name)) return schema
  return {
    ...schema,
    properties: {
      ...(schema.properties as object),
      background: { type: 'boolean', description: '传 true 后台执行，可继续阅读资料、观察或终止试用。' },
      waitMs,
    },
  }
}

type Live = { job: TrialJob; cancel: AbortController; settled: Promise<void> }

function snapshot(run: Run, job: TrialJob) {
  const now = Date.now()
  const receipts = new Map(publicTrialExecutions(run).map(item => [item.id, item]))
  const attempts = job.executions.flatMap(id => receipts.get(id) ?? [])
  const spans = publicOperationIds(run, attempts)
  const latest = attempts.at(-1)
  const operations = latest && executionOperations(run, latest)
  const last = run.activities?.findLast(({ trace }) => trace?.stepId === job.stepId && trace.state &&
    (trace.work === 'grading' || trace.work === 'authoring' ||
      (trace.work === 'answer' && (spans.has(trace.operationId ?? '') || spans.has(trace.parentId ?? '')))))
  const step = run.steps?.find(s => s.id === job.stepId)
  return {
    ...job, executions: attempts.map(item => item.id),
    elapsedMs: Math.max(0, (job.endedAt ?? now) - job.startedAt),
    progress: {
      candidate: step?.candidate,
      caseNo: last?.trace?.caseNo ?? step?.caseNo,
      ...(last && {
        at: last.at, work: last.trace?.work, state: last.trace?.state, tool: last.trace?.tool,
        request: last.trace?.request, sinceUpdateMs: Math.max(0, (job.endedAt ?? now) - last.at),
      }),
      ...(latest && {
        execution: latest.id, side: latest.side, status: latest.status,
        operationCount: operations?.length, lastOperation: operations?.at(-1),
      }),
    },
    ...(job.status === 'running'
      ? { next: '可继续查资料或诊断已提交的文件。用 wait_trial_job 取回结果，或 cancel_trial_job 终止本次作业。' }
      : { next: '用 inspect_trial_execution 按执行编号核对已提交的答卷和操作。中断的外部写入可能已经生效，重试前请核实。' }),
  }
}

// No second store of answers. The short-lived response is only used to
// complete a wait in this session. Durable IDs resolve through the normal
// public receipt and submission checks after a restart.
export function trialJobs(run: Run, parent: AbortSignal, publish: (text: string) => void) {
  let active: Live | undefined
  const responses = new Map<string, string>()
  const failure = new AbortController()
  const signal = AbortSignal.any([parent, failure.signal])
  const jobs = () => run.trialJobs ?? []

  async function report(job: TrialJob, ms?: number) {
    const pending = active
    if (pending?.job === job && ms !== 0) {
      if (ms === undefined) await pending.settled
      else {
        let timer: NodeJS.Timeout | undefined
        try {
          await Promise.race([pending.settled, new Promise(resolve => { timer = setTimeout(resolve, ms) })])
        } finally {
          clearTimeout(timer)
        }
      }
    }
    signal.throwIfAborted()
    const result = responses.get(job.id)
    return { job: snapshot(run, job), ...(result !== undefined && { result: JSON.parse(result) }) }
  }

  const tools: AgentTool[] = [
    {
      name: 'inspect_trial_job',
      description: '查看公开试用的进度、用时、执行编号、最近一次环境操作和可选行动。省略 id 列出本次全部作业。',
      parameters: { type: 'object', additionalProperties: false, properties: { id } },
      async execute(args) {
        if (args.id === undefined) return { jobs: jobs().map(job => snapshot(run, job)) }
        const job = jobs().find(item => item.id === args.id)
        return job ? { job: snapshot(run, job) } : { error: '没有该公开试用作业。请用 inspect_trial_job 列出可查作业。' }
      },
    },
    {
      name: 'wait_trial_job',
      description: '等待公开试用并取回结果。可用 waitMs 控制等待。重启后用执行编号查阅已保存的结果。',
      parameters: { type: 'object', additionalProperties: false, properties: { id, waitMs }, required: ['id'] },
      async execute(args) {
        const job = jobs().find(item => item.id === args.id)
        if (!job || !validWait(args.waitMs)) return { error: '请从 inspect_trial_job 选择作业，等待毫秒数须为有效非负整数。' }
        return report(job, args.waitMs as number | undefined)
      },
    },
    {
      name: 'cancel_trial_job',
      description: '只终止指定公开作业并等待资源回收，保留已完成的案例和操作记录。无法撤销已发生的外部动作。',
      parameters: { type: 'object', additionalProperties: false, properties: { id }, required: ['id'] },
      async execute(args) {
        const job = jobs().find(item => item.id === args.id)
        if (!job) return { error: '没有该公开试用作业。请用 inspect_trial_job 核对编号。' }
        if (active?.job === job) active.cancel.abort()
        return report(job)
      },
    },
  ]

  return {
    signal, tools,
    gate(name: string, input: Record<string, unknown>) {
      signal.throwIfAborted()
      if (active && exclusive.has(name)) return {
        error: '已有试用正在更新同一组案例和候选，请等待结果或先终止这项试用。',
        job: snapshot(run, active.job),
      }
      if (experiments.has(name) && ((input.background !== undefined && typeof input.background !== 'boolean') ||
        !validWait(input.waitMs))) return { error: '请用布尔值 background 和有效的非负整数 waitMs。' }
    },
    start(step: AgentStep, input: Record<string, unknown>, execute: () => Promise<unknown>) {
      if (!experiments.has(step.tool) || (input.background !== true && input.waitMs === undefined))
        return execute()
      const job: TrialJob = {
        id: randomUUID(), tool: step.tool, stepId: step.id!, startedAt: step.startedAt,
        status: 'running', executions: [],
      }
      ;(run.trialJobs ??= []).push(job)
      const cancel = new AbortController()
      const stop = AbortSignal.any([signal, cancel.signal])
      const settle = async () => {
        try {
          const value = await withTrial(job, stop, execute)
          if (step.outcome === 'done' || step.outcome === 'error') {
            job.status = step.outcome === 'done' ? 'completed' : 'failed'
            responses.set(job.id, modelJSON(value ?? null))
          } else job.status = parent.aborted ? 'interrupted' : 'cancelled'
        } catch (error) {
          job.status = parent.aborted ? 'interrupted' : 'failed'
          // Propagate host faults (including unresolved dispatches) through
          // the session's normal pause/failure handling. Never stringify them.
          if (!parent.aborted) failure.abort(error)
        } finally {
          job.endedAt = step.endedAt ?? Date.now()
          job.summary = step.result
          active = undefined
          if (!parent.aborted) publish('公开试用作业' + ({
            completed: '已完成', failed: '未完成', interrupted: '已中断', cancelled: '已终止', running: '进行中',
          }[job.status]))
        }
      }
      active = { job, cancel, settled: Promise.resolve().then(settle).catch(e => failure.abort(e)) }
      return report(job, (input.waitMs as number | undefined) ?? 0)
    },
    async close() {
      active?.cancel.abort()
      await active?.settled
      failure.signal.throwIfAborted()
    },
  }
}
