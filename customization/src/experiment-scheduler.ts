import { availableParallelism } from 'node:os'
import { addAbortListener } from 'node:events'
import type { Check } from '../contract.ts'

export function experimentCapacity(env: NodeJS.ProcessEnv = process.env) {
  const slots = (kind: string, fallback: number) => {
    const name = 'HG_CUSTOMIZATION_' + kind + '_CONCURRENCY'
    const raw = env[name]?.trim()
    if (!raw) return fallback
    const n = Number(raw)
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(n) || n < 1)
      throw new Error(name + ' 需要正整数。')
    return n
  }
  const actors = slots('EXPERIMENT', availableParallelism())
  return { actors, browsers: slots('BROWSER', actors), reviews: slots('REVIEW', availableParallelism()) }
}

type Resource = 'actors' | 'browsers' | 'reviews' | 'shared'
type Request = { resources: Resource[]; grant: () => void }

// A local task service (including Chromium) is private to one execution. A
// registered environment may operate external resources shared across profiles.
// Never overlap these until the operator can declare their isolation explicitly.
export class ExperimentScheduler {
  readonly capacity: Record<Resource, number>
  private available: Record<Resource, number>
  private queue = new Set<Request>()
  constructor(limits = experimentCapacity()) {
    this.capacity = { ...limits, shared: 1 }
    this.available = { ...this.capacity }
  }

  private wake() {
    for (const job of this.queue) {
      if (job.resources.some(key => !this.available[key])) continue
      this.queue.delete(job)
      for (const key of job.resources) this.available[key]--
      job.grant()
    }
  }
  private async schedule<T>(resources: Resource[], signal: AbortSignal, execute: () => Promise<T>) {
    signal.throwIfAborted()
    const { promise, resolve, reject } = Promise.withResolvers<void>()
    const job = { resources, grant: resolve }
    this.queue.add(job)
    const onAbort = addAbortListener(signal, () => {
      if (this.queue.delete(job)) reject(signal.reason)
    })
    this.wake()
    try {
      await promise
    } finally {
      onAbort[Symbol.dispose]()
    }
    try {
      signal.throwIfAborted()
      return await execute()
    } finally {
      for (const key of resources) this.available[key]++
      this.wake()
    }
  }
  answer<T>(check: Pick<Check, 'fileTask'>, signal: AbortSignal, execute: () => Promise<T>) {
    const resources: Resource[] = ['actors']
    if (check.fileTask?.environment) resources.push('shared')
    if (check.fileTask?.service?.browser || check.fileTask?.environment) resources.push('browsers')
    return this.schedule(resources, signal, execute)
  }
  review<T>(signal: AbortSignal, execute: () => Promise<T>) {
    return this.schedule(['reviews'], signal, execute)
  }
}

// The store, rather than an individual run, owns the capacity. Separate
// workflows with independent temporary stores do not share a queue.
const schedulers = new WeakMap<object, ExperimentScheduler>()
export function experimentScheduler(store: object) {
  let scheduler = schedulers.get(store)
  if (!scheduler) {
    scheduler = new ExperimentScheduler()
    schedulers.set(store, scheduler)
  }
  return scheduler
}

// Only use on frozen, independently owned rows. Keep stable row numbers and
// let dispatched work settle before a failure is persisted or a run is resumed.
export async function runCases<T>(
  rows: readonly T[], signal: AbortSignal, processRow: (row: T, index: number) => Promise<void>,
  capacity = experimentCapacity().actors,
) {
  signal.throwIfAborted()
  let index = 0
  let failure: { cause: unknown } | undefined
  async function worker() {
    while (!failure && !signal.aborted && index < rows.length) {
      const i = index++
      try {
        await processRow(rows[i], i)
      } catch (cause) {
        failure ??= { cause }
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(rows.length, capacity) }, worker))
  signal.throwIfAborted()
  if (failure) throw failure.cause
}
