import { randomUUID } from 'node:crypto'
import type { ResearchJob } from '../contract.ts'
import type { AgentTool } from './planner.ts'

export type CancellableTool = Omit<AgentTool, 'execute'> & {
  execute: (args: Record<string, unknown>, signal?: AbortSignal) => Promise<unknown>
}
// The listener can project a settled result onto the originating author step.
// The job itself never contains a query, parameters or tool output.
export type JobListener = (job: ResearchJob, result?: unknown, query?: unknown) => void
type Options = { signal: AbortSignal; idPrefix?: string; onJob?: JobListener }
type Pending = { job: ResearchJob; cancel: AbortController; settled: Promise<void>; result?: unknown }
const waitMs = {
  type: 'integer',
  minimum: 0,
  maximum: 2 ** 31 - 1,
  description: '最多等待的毫秒数。0 立即返回。',
}
const id = { type: 'string', description: '本次会话中的后台任务编号。' }

function invalidWait(value: unknown) {
  return (
    value !== undefined &&
    (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > waitMs.maximum)
  )
}

function failed(result: unknown) {
  return (
    result && typeof result === 'object' && ('error' in result || ('ok' in result && result.ok === false))
  )
}

// Each operation gets its own cancellation signal. Keep settled results local
// to this session so a quick poll cannot discard a late answer.
export function researchJobs(input: Options) {
  const jobs = new Map<string, Pending>()
  const foreground = new Set<Promise<unknown>>()
  const ending = new AbortController()
  const signal = AbortSignal.any([input.signal, ending.signal])

  async function report(item: Pending, ms?: number) {
    if (ms === undefined) await item.settled
    else if (ms > 0 && item.job.status === 'running') {
      let timer: NodeJS.Timeout | undefined
      try {
        await Promise.race([
          item.settled,
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, ms)
          }),
        ])
      } finally {
        clearTimeout(timer)
      }
    }
    signal.throwIfAborted()
    const { job, result } = item
    return { job: { ...job }, ...(result !== undefined && { result }) }
  }

  function schedule(tool: CancellableTool): AgentTool {
    return {
      ...tool,
      description:
        tool.description +
        ' 可用 background=true 启动后台任务，或用 waitMs 短等。未完成时用 wait_research_job 取回结果。',
      parameters: {
        ...tool.parameters,
        properties: { ...(tool.parameters.properties as object), background: { type: 'boolean' }, waitMs },
      },
      async execute({ background, waitMs: ms, ...args }) {
        signal.throwIfAborted()
        if ((background !== undefined && typeof background !== 'boolean') || invalidWait(ms))
          return { error: '请使用布尔值 background 和有效的非负整数 waitMs。' }
        if (!background && ms === undefined) {
          const active = tool.execute(args, signal)
          foreground.add(active)
          try {
            return await active
          } finally {
            foreground.delete(active)
          }
        }
        const cancel = new AbortController()
        const stop = AbortSignal.any([signal, cancel.signal])
        const job: ResearchJob = {
          id: (input.idPrefix ?? '') + randomUUID(),
          tool: tool.name,
          status: 'running',
          startedAt: Date.now(),
        }
        const item: Pending = { job, cancel, settled: Promise.resolve() }
        jobs.set(job.id, item)
        input.onJob?.({ ...job })
        item.settled = (async () => {
          try {
            const value = await tool.execute(args, stop)
            stop.throwIfAborted()
            item.result = value
            job.status = failed(value) ? 'error' : 'done'
          } catch {
            job.status = stop.aborted ? 'cancelled' : 'error'
            if (job.status === 'error') item.result = { error: '研究任务未完成，未获取可用结果。' }
          }
          job.endedAt = Date.now()
          input.onJob?.({ ...job }, item.result, args.query)
        })()
        return report(item, typeof ms === 'number' ? ms : 0)
      },
    }
  }

  const controls: AgentTool[] = [
    {
      name: 'list_research_jobs',
      description: '列出本会话全部后台检索、下载和计算任务的编号与状态。用 wait_research_job 读取结果。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      async execute() {
        signal.throwIfAborted()
        return { jobs: Array.from(jobs.values(), ({ job }) => ({ ...job })) }
      },
    },
    ...[false, true].map(
      (cancel): AgentTool => ({
        name: cancel ? 'cancel_research_job' : 'wait_research_job',
        description: cancel
          ? '取消指定的后台任务。已完成的结果不受影响。'
          : '读取后台任务的状态和结果。默认等到完成，waitMs=0 只检查当前状态。',
        parameters: {
          type: 'object',
          required: ['id'],
          properties: cancel ? { id } : { id, waitMs },
          additionalProperties: false,
        },
        async execute({ id, waitMs: ms }) {
          signal.throwIfAborted()
          const item = typeof id === 'string' && jobs.get(id)
          if (!item || invalidWait(ms)) return { error: '请检查本会话的任务编号和等待时间。' }
          if (cancel && item.job.status === 'running') item.cancel.abort()
          return report(item, !cancel && typeof ms === 'number' ? ms : undefined)
        },
      }),
    ),
  ]

  async function close() {
    ending.abort()
    await Promise.allSettled([...foreground, ...Array.from(jobs.values(), (item) => item.settled)])
    jobs.clear()
  }
  return { schedule, controls, close, signal }
}
