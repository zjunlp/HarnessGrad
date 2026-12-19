import { AsyncLocalStorage } from 'node:async_hooks'
import type { ActivityTrace, Run, TrialJob } from '../contract.ts'
import type { Execution } from './project-contract.ts'
import { publicOperationFacts } from './environments/component.ts'

// A cancellation belongs to a single public experiment, never to an
// independently running reviewer, research job or the parent Pi session.
const context = new AsyncLocalStorage<{ job: TrialJob; signal: AbortSignal; notify: () => void }>()
export function withTrial<T>(job: TrialJob, signal: AbortSignal, execute: () => T, notify: () => void) {
  return context.run({ job, signal, notify }, execute)
}
export function trialProgress() {
  const state = context.getStore()
  if (!state || state.job.status !== 'running') return
  state.job.cursor = (state.job.cursor ?? 0) + 1
  state.notify()
}
export function outsideTrial<T>(execute: () => T) {
  return context.exit(execute)
}
export function trialSignal(parent: AbortSignal) {
  return context.getStore()?.signal ?? parent
}
export function attachTrialExecution(item: Execution) {
  if (item.scope === 'development') context.getStore()?.job.executions.push(item.id)
}

export function publicActivityOperation(operation: NonNullable<ActivityTrace['operation']>) {
  const { sequence, ok, durationMs } = operation
  const facts = publicOperationFacts(operation.facts)
  return { sequence, ok, durationMs, ...(facts && { facts }) }
}

// A parent span can identify one answer only, across public and private work.
export function publicOperationIds(run: Run, trials: Execution[]): Set<string> {
  const ids = new Set<string>()
  const seen = new Set<string>()
  for (const entry of trials) if (entry.operationId) ids.add(entry.operationId)
  for (const { operationId } of run.executionHistory ?? []) {
    if (!operationId) continue
    if (seen.has(operationId)) ids.delete(operationId)
    seen.add(operationId)
  }
  return ids
}

// Observations during a failed/unfinished submission are diagnostic only.
// Join the parent answer span, never neighboring operations or private cases.
export function executionOperations(run: Run, item: Execution) {
  if (item.scope !== 'development' || !item.operationId || !publicOperationIds(run, [item]).has(item.operationId)) return []
  return (run.activities ?? []).flatMap(({ trace }) => {
    if (trace?.parentId !== item.operationId || !trace?.operation || !trace.tool) return []
    return [{ tool: trace.tool, ...publicActivityOperation(trace.operation) }]
  })
}

export function interruptTrialJobs(run: Run, at: number) {
  for (const job of run.trialJobs ?? []) {
    if (job.status !== 'running') continue
    job.status = 'interrupted'
    job.endedAt = at
    job.summary = '作业已中断。请先核对已有执行记录，未确认的外部操作可能已生效。'
  }
}
