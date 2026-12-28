import { randomUUID } from 'node:crypto'
import { failedOperation, jobOperation, refused } from './tool-operations.ts'
import type { ResearchAccess, ResearchCache, ResearchJob } from '../contract.ts'
import type { AgentTool } from './planner.ts'
import { researchSecret } from './research-privacy.ts'

export type CancellableTool = Omit<AgentTool, 'execute'> & {
  execute: (
    args: Record<string, unknown>,
    signal?: AbortSignal,
    progress?: (access: ResearchAccess) => void,
  ) => Promise<unknown>
}
// The listener can project a settled result onto the originating author step.
// The job itself never contains a query, parameters or tool output.
export type JobListener = (job: ResearchJob, result?: unknown, query?: unknown) => unknown
type Options = {
  signal: AbortSignal
  idPrefix?: string
  onJob?: JobListener
  onError?: (error: unknown) => void
  cache?: ResearchCache
  runId?: string
  canReadResult?: (value: unknown) => boolean
  restore?: (job: ResearchJob, value: unknown) => unknown
}
type Pending = {
  job: ResearchJob
  cancel: AbortController
  settled: Promise<void>
  result?: unknown
  progress?: ResearchAccess
  operation?: ReturnType<typeof jobOperation>
}

// A live request is visible to the owning session only. Job events and the
// historical cache never store a reference to a mutable in-flight transfer.
function snapshot({ job, progress }: Pending) {
  return { ...job, ...(job.status === 'running' && progress && { progress: structuredClone(progress) }) }
}
const waitMs = {
  type: 'integer',
  minimum: 0,
  maximum: 2 ** 31 - 1,
  description: '最多等待的毫秒数。0 立即返回。',
}
const id = { type: 'string', description: '本次工作区中的后台任务编号。' }

function invalidWait(value: unknown) {
  return (
    value !== undefined &&
    (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > waitMs.maximum)
  )
}

// Save only tool results, never request arguments, stderr or incomplete output.
// The private cache is written before onJob persists the terminal job status.
function retain(job: ResearchJob, value: unknown) {
  if (!value || typeof value !== 'object' || researchSecret(value)) return
  if (job.status === 'error' && !('error' in value)) return { error: '上次计算未完成，未保存部分输出。' }
  const fields =
    job.status === 'error'
      ? ['error', 'access', 'routes', 'provider', 'reason', 'httpStatus', 'retryAfterSeconds', 'retryAt', 'next', 'detailsWithheld']
      : job.tool === 'analyze_python'
        ? ['ok', 'stdout', 'evidenceId', 'file', 'files', 'packages', 'analysisInputs']
        : job.tool === 'search_web' || job.tool === 'search_public_web'
          ? ['provider', 'results', 'nextOffset', 'related', 'omitted', 'notice']
          : [
              'id',
              'title',
              'url',
              'filename',
              'mediaType',
              'charset',
              'bytes',
              'excerpt',
              'accessedAt',
              'sha256',
              'textSha256',
              'access',
              'extraction',
              'path',
              'text_path',
              'evidenceId',
              'note',
            ]
  return structuredClone(Object.fromEntries(Object.entries(value).filter(([k]) => fields.includes(k))))
}

export function researchJobs(input: Options) {
  const jobs = new Map<string, Pending>()
  const archive = input.cache
  if (archive && (!input.runId || input.runId !== archive.owner)) throw new Error('研究任务不属于本工作区。')
  for (const { job, result } of archive?.results ?? []) {
    if (job.status !== 'done' && job.status !== 'error') continue
    const saved = retain(job, result)
    if (!saved || !!input.idPrefix !== job.id.startsWith('ace-')) continue
    jobs.set(job.id, {
      job: { ...job },
      cancel: new AbortController(),
      settled: Promise.resolve(),
      result: input.restore ? input.restore(job, saved) : saved,
    })
  }
  const foreground = new Set<Promise<unknown>>()
  const ending = new AbortController()
  const signal = AbortSignal.any([input.signal, ending.signal])
  let fatalError: unknown
  let hasFatalError = false

  function failBackground(error: unknown) {
    if (!hasFatalError) {
      hasFatalError = true
      fatalError = error
    }
    if (!ending.signal.aborted) ending.abort(error)
    input.onError?.(error)
  }

  async function report(item: Pending, ms?: number, submission = false) {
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
    if (hasFatalError) throw fatalError
    signal.throwIfAborted()
    const result = input.canReadResult && !input.canReadResult(item.result)
      ? { withheld: true, error: '该计算的输入已不可用，不能取回原结果。' }
      : item.result
    const envelope = { job: snapshot(item), ...(result !== undefined && { result }) }
    return item.operation?.report(envelope, submission) ?? envelope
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
        if (hasFatalError) throw fatalError
        signal.throwIfAborted()
        if ((background !== undefined && typeof background !== 'boolean') || invalidWait(ms))
          return refused({ error: '请使用布尔值 background 和有效的非负整数 waitMs。' }, 'job',
            [invalidWait(ms) ? 'waitMs' : 'background'])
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
        const operation = jobOperation(job.id)
        const item: Pending = { job, cancel, settled: Promise.resolve(), operation }
        jobs.set(job.id, item)
        try {
          await input.onJob?.({ ...job })
        } catch (error) {
          jobs.delete(job.id)
          failBackground(error)
          throw error
        }
        item.settled = (async () => {
          let value: unknown
          let status: ResearchJob['status']
          try {
            value = await tool.execute(args, stop, (access) => { item.progress = access })
            stop.throwIfAborted()
            status = failedOperation(value) ? 'error' : 'done'
          } catch {
            status = stop.aborted ? 'cancelled' : 'error'
            value = status === 'error' ? { error: '研究任务未完成，未获取可用结果。' } : undefined
          }
          // A short wait may expire while the owner is still saving the job.
          // Publish the final result and its dispatch decision together.
          const completed = { ...job, status, endedAt: Date.now() }
          if (archive && status !== 'cancelled') {
            const result = retain(completed, value)
            if (result) (archive.results ??= []).push({ job: { ...completed }, result })
          }
          try {
            await input.onJob?.({ ...completed }, value, args.query)
            Object.assign(job, completed)
            item.result = value
            if (!signal.aborted) operation.complete(value, status !== 'done')
          } catch (error) {
            failBackground(error)
            throw error
          }
        })()
        // Keep rejections observable via report()/onError/signal without crashing Node as unhandledRejection.
        void item.settled.catch(() => {})
        return report(item, typeof ms === 'number' ? ms : 0, true)
      },
    }
  }

  const controls: AgentTool[] = [
    {
      name: 'list_research_jobs',
      description:
        '列出本工作区的后台检索、下载和计算任务，含下载进度和恢复后的已完成记录。用 wait_research_job 读取结果。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      async execute() {
        if (hasFatalError) throw fatalError
        signal.throwIfAborted()
        return { jobs: Array.from(jobs.values(), snapshot) }
      },
    },
    ...[false, true].map((cancel): AgentTool => ({
      name: cancel ? 'cancel_research_job' : 'wait_research_job',
      operationKey: ({ id }) => id,
      repeatable: () => !cancel,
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
        if (hasFatalError) throw fatalError
        signal.throwIfAborted()
        const item = typeof id === 'string' && jobs.get(id)
        if (!item || invalidWait(ms))
          return refused({ error: '请检查本会话的任务编号和等待时间。' }, 'job', [!item ? 'id' : 'waitMs'])
        if (cancel && item.job.status === 'running') item.cancel.abort()
        return report(item, !cancel && typeof ms === 'number' ? ms : undefined)
      },
    })),
  ]

  async function close() {
    ending.abort()
    await Promise.allSettled([...foreground, ...Array.from(jobs.values(), (item) => item.settled)])
    jobs.clear()
  }
  return { schedule, controls, close, signal }
}
