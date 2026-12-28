import { randomUUID } from 'node:crypto'
import { jobOperation, refused } from './tool-operations.ts'
import type { AgentStep, Run, TrialJob } from '../contract.ts'
import type { AgentTool } from './session-tools.ts'
import { publicTrialExecutions } from './trial-files.ts'
import { trialOutcomes } from './trial-outcomes.ts'
import { publicProbeReview } from './probe-feedback.ts'
import { executionOperations, publicOperationIds, withTrial } from './trial-control.ts'
import { modelJSON } from './planner-data.ts'

const experiments = new Set([
  'prepare_trial', 'add_probe', 'check_candidate', 'propose_candidate', 'compare_variant',
])
// One mutable public roster. Research, candidate inspection and analysis of
// previously submitted files may proceed while an experiment is in flight.
const exclusive = new Set([...experiments, 'repeat_probe', 'attach_criterion', 'record_requirements', 'ask_user', 'finish', 'request_revision', 'bind_delivery_probe', 'import_plugin'])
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

type Live = { watchers: Set<() => void>; job: TrialJob; cancel: AbortController; settled: Promise<void> }

export function trialJobSnapshot(run: Run, job: TrialJob) {
  const now = Date.now()
  const receipts = new Map(publicTrialExecutions(run).map(item => [item.id, item]))
  const attempts = job.executions.flatMap(id => receipts.get(id) ?? [])
  const spans = publicOperationIds(run, attempts)
  const last = run.activities?.findLast(({ trace }) => trace?.stepId === job.stepId && trace.state &&
    (trace.work === 'grading' || trace.work === 'authoring' ||
      (trace.work === 'answer' && (spans.has(trace.operationId ?? '') || spans.has(trace.parentId ?? '')))))
  // A later case may finish before an earlier one. Match the most recent
  // activity to its own public execution rather than the last started row.
  const trace = last?.trace
  const owner = trace?.work === 'answer' && attempts.find(item => item.operationId &&
    spans.has(item.operationId) && (item.operationId === trace.parentId || item.operationId === trace.operationId))
  const latest = owner || attempts.at(-1)
  const operations = latest && executionOperations(run, latest)
  const running = attempts.filter(item => item.status === 'running').map(item => item.id)
  const step = run.steps?.find(s => s.id === job.stepId)
  const executions = attempts.map(item => item.id)
  const { probeReview, ...state } = job
  return {
    ...state, cursor: job.cursor ?? 0, executions,
    ...(job.tool === 'add_probe' && job.status === 'failed' && probeReview && { probeReview: publicProbeReview(probeReview) }),
    ...(job.status !== 'running' && executions.length && { outcomes: trialOutcomes(run, { executions, includeRepeats: true }) }),
    elapsedMs: Math.max(0, (job.endedAt ?? now) - job.startedAt),
    progress: {
      running,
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
      ? { wait: { tool: 'wait_trial_job', args: { id: job.id } },
          next: '等待期间可研究、诊断或取消。无并行工作时只传 id 等到结束。需要进度变化时传 after=cursor。' }
      : { next: '用 inspect_trial_execution 按执行编号核对已提交的答卷和操作。中断的外部写入可能已经生效，重试前请核实，重新执行可能再次计费。' }),
  }
}

// No second store of answers. The short-lived response is only used to
// complete a wait in this session. Durable IDs resolve through the normal
// public receipt and submission checks after a restart.
export function trialJobs(run: Run, parent: AbortSignal, publish: (text: string) => void) {
  let active: Live | undefined
  const responses = new Map<string, { operation: ReturnType<typeof jobOperation>; body?: string }>()
  const failure = new AbortController()
  const signal = AbortSignal.any([parent, failure.signal])
  const jobs = () => run.trialJobs ?? []

  async function report(job: TrialJob, ms?: number, after?: number, submission = false) {
    const pending = active
    if (pending?.job === job && ms !== 0 && (after === undefined || after === (job.cursor ?? 0))) {
      if (ms === undefined && after === undefined) await pending.settled
      else {
        let timer: NodeJS.Timeout | undefined
        const { promise, resolve } = Promise.withResolvers<void>()
        pending.watchers.add(resolve)
        if (ms !== undefined) timer = setTimeout(resolve, ms)
        try { await promise } finally {
          clearTimeout(timer)
          pending.watchers.delete(resolve)
        }
      }
    }
    signal.throwIfAborted()
    const result = responses.get(job.id)
    const state = trialJobSnapshot(run, job)
    if (result && (result.body !== undefined || job.status === 'running'))
      return result.operation.report({ job: state, ...(result.body !== undefined && { result: JSON.parse(result.body) }) }, submission)
    if (job.status === 'running') return { job: state }
    const ids = new Set(state.executions)
    const recovered = { job: state, recovered: true,
      ...(state.probeReview && { result: { error: job.summary ?? '补测未通过审题。', probeReview: state.probeReview } }),
      receipts: publicTrialExecutions(run).filter(e => ids.has(e.id))
      .map(({ id, status, side, task }) => ({ execution: id, status, side, task })) }
    return result?.operation.report(recovered, submission) ?? recovered
  }

  const tools: AgentTool[] = [
    {
      name: 'inspect_trial_job',
      description: '立即查看公开试用进度和执行编号。结束后 outcomes 给出逐例评分与组件调用。等待完成用 wait_trial_job。省略 id 列出本次全部作业。',
      parameters: { type: 'object', additionalProperties: false, properties: { id } },
      async execute(args) {
        if (args.id === undefined) return { jobs: jobs().map(job => trialJobSnapshot(run, job)) }
        const job = jobs().find(item => item.id === args.id)
        return job ? { job: trialJobSnapshot(run, job) } : { error: '没有该公开试用作业。请用 inspect_trial_job 列出可查作业。' }
      },
    },
    {
      name: 'wait_trial_job',
      repeatable: () => true,
      description: '只传 id 等到结束。需要在环境操作或评分完成时提前唤醒，传 after=上次 job.cursor。仅在有明确时间预算时传 waitMs。重启后用执行编号查阅已保存的结果。',
      parameters: { type: 'object', additionalProperties: false, properties: { id, waitMs, after: { type: 'integer', minimum: 0 } }, required: ['id'] },
      async execute(args) {
        const job = jobs().find(item => item.id === args.id)
        if (!job || !validWait(args.waitMs)) return { error: '请从 inspect_trial_job 选择作业，等待毫秒数须为有效非负整数。' }
        const after = args.after
        if (after !== undefined && (typeof after !== 'number' || !Number.isSafeInteger(after) || after < 0 || after > (job.cursor ?? 0)))
          return { error: '请使用该作业返回的 cursor。' }
        return report(job, args.waitMs as number | undefined, after)
      },
    },
    {
      name: 'cancel_trial_job',
      operationKey: ({ id }) => id,
      description: '只终止指定公开作业并等待资源回收，保留已完成的案例和操作记录。无法撤销已发生的外部动作。',
      parameters: { type: 'object', additionalProperties: false, properties: { id }, required: ['id'] },
      async execute(args) {
        const job = jobs().find(item => item.id === args.id)
        if (!job) return refused({ error: '没有该公开试用作业。请用 inspect_trial_job 核对编号。' }, 'job', ['id'])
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
        job: trialJobSnapshot(run, active.job),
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
      const operation = jobOperation(job.id)
      responses.set(job.id, { operation })
      const cancel = new AbortController()
      const stop = AbortSignal.any([signal, cancel.signal])
      const watchers = new Set<() => void>()
      const notify = () => { for (const wake of watchers) wake() }
      const settle = async () => {
        let value: unknown
        try {
          value = await withTrial(job, stop, execute, notify)
          if (step.outcome === 'done' || step.outcome === 'error') {
            job.status = step.outcome === 'done' ? 'completed' : 'failed'
            if (job.tool === 'add_probe' && job.status === 'failed' && value && typeof value === 'object' &&
                'probeReview' in value) job.probeReview = publicProbeReview(value.probeReview)
            responses.set(job.id, { operation, body: modelJSON(value ?? null) })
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
          notify()
          if (!parent.aborted) publish('公开试用作业' + ({
            completed: '已完成', failed: '未完成', interrupted: '已中断', cancelled: '已终止', running: '进行中',
          }[job.status]))
        }
        if (!signal.aborted) operation.complete(value, job.status !== 'completed')
      }
      active = { watchers, job, cancel, settled: Promise.resolve().then(settle).catch(e => failure.abort(e)) }
      return report(job, (input.waitMs as number | undefined) ?? 0, undefined, true)
    },
    async close() {
      active?.cancel.abort()
      await active?.settled
      failure.signal.throwIfAborted()
    },
  }
}
