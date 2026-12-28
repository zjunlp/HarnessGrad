import { resolveComparisonSource } from './controls.ts'
import type { Answer, Comparison, Run } from '../contract.ts'
import type { Execution } from './project-contract.ts'
import { digest } from './execution.ts'
import {
  EnvironmentEngine, EnvironmentIntegrityError, EnvironmentPending, readWorkspace, recoverWorkspace, type EnvironmentPlan,
} from './environments/index.ts'

// Only the adapter output is sealed. Wall time is measured by the scheduler.
export function verifySubmission(root: string, project: string, ticket: Execution, answer: Answer) {
  const seal = ticket.receipt
  if (!seal) {
    if (ticket.dependencies) throw new EnvironmentIntegrityError()
    return
  }
  const { durationMs: _duration, ...body } = answer
  if (ticket.taskEnvironment !== body.environment?.digest || ticket.version !== seal.version || seal.attemptId !== seal.operationId ||
      (!ticket.reusedFrom && ticket.id !== seal.operationId) ||
      digest(readWorkspace(root, project, seal)) !== digest(body))
    throw new EnvironmentIntegrityError()
}

function outstandingWrites(engine: EnvironmentEngine, operation: string) {
  const pending = new Map<string, unknown>()
  for (const event of engine.events(operation)) {
    if (event.id.startsWith('business-write-'))
      pending.set(event.id.slice('business-write-'.length), (event.data as { component?: string })?.component)
    if (event.id.startsWith('business-rejected-')) pending.delete(event.id.slice('business-rejected-'.length))
  }
  return pending
}

// A sealed answer proves collection, not whether a business command may be
// repeated. Check this across ALL scopes (development, validation, installation)
// immediately before replacing a prior state-mutating attempt on the same
// task environment. Managed web sites have their own durable reset/authorization
// check at open and dispatch. Other providers can release a write only by recording rejection.
export function checkInstallationDispatch(
  root: string, project: string, history: Execution[], next: Execution, plan?: EnvironmentPlan,
) {
  if (!plan) return
  const prior = history.filter(e =>
    e.scope === next.scope &&
    !e.reusedFrom &&
    e.input === next.input &&
    e.taskEnvironment === plan.digest &&
    (next.scope === 'installation' || (e.side === next.side && e.version === next.version && e.status !== 'completed')),
  )
  if (!prior.length) return
  const engine = new EnvironmentEngine(root, project)
  try {
    for (const ticket of prior) {
      const state = engine.lookup(ticket.id)
      if (!state && !ticket.receipt && !ticket.operationId) continue // dependency preflight
      if (!state || state.version !== ticket.version || state.attemptId !== ticket.id)
        throw new EnvironmentIntegrityError()
      if (state.phase === 'issued') throw new EnvironmentPending()
      for (const id of outstandingWrites(engine, ticket.id).values())
        if (!plan.components.some(c => c.id === id && c.type === 'web'))
          throw new EnvironmentPending(
            next.scope === 'installation'
              ? '重装试用已发起业务写入，缺少可安全重发的依据。请核对业务回执并准备隔离数据。'
              : '上次执行已向外部环境发起持久写入且结果未确认可幂等重做，已暂停重复派发。请先核对外部回执。',
          )
    }
  } finally {
    engine.dispose()
  }
}

// Restore the result after a crash between sealing the environment and
// committing the Run. Do not dispatch another command to resolve ambiguity.
export function recoverSubmission(root: string, project: string, ticket: Execution) {
  const result = reconcileSubmission(root, project, ticket)
  return result === 'cancelled' ? undefined : result
}

// A verified cancellation without an outstanding write can be retried as
// a new attempt. A missing result by itself offers no such guarantee.
export function reconcileSubmission(root: string, project: string, ticket: Execution) {
  const engine = new EnvironmentEngine(root, project)
  try {
    const status = engine.lookup(ticket.id)
    if (!status) {
      if (ticket.receipt) throw new EnvironmentIntegrityError()
      return
    }
    if (status.version !== ticket.version || status.attemptId !== ticket.id)
      throw new EnvironmentIntegrityError()
    if (status.phase === 'issued') throw new EnvironmentPending()
    if (!status.seal) return
    // Collect even a confirmed stop so the journal verifies the seal and
    // closes the instance before the scheduler dispatches its replacement.
    const saved = recoverWorkspace(root, project, ticket.id)
    if (!saved) {
      // A stopped workspace does not roll back the remote service. Treat a
      // missing acknowledgement just like a known write, not a safe retry.
      if (outstandingWrites(engine, ticket.id).size)
        throw new EnvironmentPending('上次试用已向业务站点发起写入，可能已经生效。已阻止重发，请核对业务回执。')
      if (!ticket.receipt && status.reason === 'cancelled') return 'cancelled' as const
      if (!ticket.receipt && (status.reason === 'failed' || status.reason === 'budget')) return
      throw new EnvironmentIntegrityError()
    }
    if (ticket.taskEnvironment !== saved.answer.environment?.digest) throw new EnvironmentIntegrityError()
    if (ticket.receipt) {
      // Cleanup can finish after sealing and is not part of the evidence.
      const { cleanupPending: _cleanup, ...seal } = ticket.receipt
      if (digest(seal) !== digest(status.seal)) throw new EnvironmentIntegrityError()
    }
    const { sealedAt } = engine.read(saved.receipt)
    // A completed submission includes scheduler time. Only a crash before the
    // scheduler committed that measurement requires the seal-time estimate.
    const durationMs = ticket.durationMs ?? ticket.late?.durationMs ?? ticket.installation?.durationMs ??
      Math.max(0, sealedAt - ticket.at)
    const answer = { ...saved.answer, durationMs }
    if (ticket.answerDigest && ticket.answerDigest !== digest(answer)) throw new EnvironmentIntegrityError()
    return { answer, receipt: saved.receipt, sealedAt }
  } finally {
    engine.dispose()
  }
}

export interface ReceiptLookup {
  get?: (id: string, projectId?: string) => Run | undefined
}

export interface ResolvedComparisonReceipt {
  ticket: Execution
  crossRun: boolean
  recovered: boolean
  sourceRunId: string
}

// Single receipt resolver shared by execution, independent acceptance,
// and deployment comparison. Resolves local receipts, cross-run reused receipts
// via `reusedExecutions`, and locally recovered sealed workspace submissions.
export function resolveComparisonReceipt(
  run: Run,
  row: Comparison,
  side: 'original' | 'candidate',
  opts: {
    environmentRoot?: string
    records?: ReceiptLookup
    previous?: Run
    localById?: ReadonlyMap<string, Execution>
    cache?: Map<string, ResolvedComparisonReceipt | null>
  } = {},
): ResolvedComparisonReceipt | undefined {
  const id = row.executionIds?.[side]
  if (!id) return undefined
  if (row.reusedExecutions?.[side] && !resolveComparisonSource(run, row, opts.records).usable) return
  const cacheKey = `${side}:${id}:${row.reusedExecutions?.[side]?.sourceRunId ?? run.id}`
  if (opts.cache?.has(cacheKey)) return opts.cache.get(cacheKey) ?? undefined

  const projectId = run.projectId ?? run.id
  const reuse = row.reusedExecutions?.[side]
  const remember = (value: ResolvedComparisonReceipt | undefined) => {
    opts.cache?.set(cacheKey, value ?? null)
    return value
  }
  const recoverView = (ticket: Execution): Execution | undefined => {
    if (!opts.environmentRoot) return undefined
    const restored = recoverSubmission(opts.environmentRoot, projectId, ticket)
    if (!restored) return undefined
    const answer = row[side] ?? restored.answer
    return {
      ...ticket,
      status: 'completed',
      receipt: restored.receipt,
      answerDigest: digest(answer),
      endedAt: ticket.endedAt ?? Date.now(),
    }
  }

  if (reuse && reuse.executionId === id && reuse.sourceRunId && reuse.sourceRunId !== run.id) {
    const sourceRun = opts.records?.get?.(reuse.sourceRunId, projectId)
    const source = sourceRun?.executionHistory?.find((e) => e.id === id)
    if (!source) return remember(undefined)
    if (source.status === 'interrupted' || source.status === 'failed') {
      const recovered = recoverView(source)
      if (recovered) {
        return remember({ ticket: recovered, crossRun: true, recovered: true, sourceRunId: reuse.sourceRunId })
      }
    }
    return remember({ ticket: source, crossRun: true, recovered: false, sourceRunId: reuse.sourceRunId })
  }

  const local = opts.localById
    ? opts.localById.get(id)
    : run.executionHistory?.find((e) => e.id === id)
  if (!local) return remember(undefined)
  if (
    reuse &&
    reuse.sourceRunId === run.id &&
    reuse.executionId === id &&
    (local.status === 'interrupted' || local.status === 'failed')
  ) {
    const recovered = recoverView(local)
    if (recovered) {
      return remember({ ticket: recovered, crossRun: false, recovered: true, sourceRunId: run.id })
    }
  }
  return remember({ ticket: local, crossRun: false, recovered: false, sourceRunId: run.id })
}
