import type { Run } from '../contract.ts'
import { hash } from 'node:crypto'
import { AsyncLocalStorage } from 'node:async_hooks'
import type { PlannerCheckpoint } from './planner-checkpoint.ts'
import type { Records } from './records.ts'
import type { AgentTool, SessionInput, ToolResponse } from './session-tools.ts'

export function argumentDigest(args: unknown) {
  return hash('sha256', JSON.stringify(args, (_, v) =>
    !v || typeof v !== 'object' || Array.isArray(v) ? v
      : Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]]))))
}

type Effect = 'pending' | 'returned' | 'rejected' | 'unconfirmed'
export type State = Effect | 'withheld'
export type Receipt = { sequence: number; digest: string }
type Resolution = {
  state: Effect
  unresolved?: string[]
  receipt?: Receipt
  isError?: boolean
  withheld?: boolean
  jobId?: string
}
type Entry = Resolution & { targets: string[]; request: string; call?: string }
type Ticket =
  | { blocked: State; blocker: string }
  | { replay: Entry; local?: ToolResponse }
  | { finish: (result: Resolution, reply?: ToolResponse, job?: Job) => void }
type Journal = ReturnType<Records['plannerJournal']>

// Only the host which performed the check can attest to a refusal. Neither
// untrusted JSON nor the output of a script can create this marker.
export type Gap = { target: string; missing: string[] }
const resolution = Symbol('tool resolution')
type Job = { id: string; state?: Effect; notify?: (state: Effect) => void }
type Outcome = { gap?: Gap; confirmed?: true; receipt?: Receipt; job?: Job; unresolvedItem?: Record<string, unknown> }
export function outcome(value: unknown): Outcome | undefined {
  if (value && typeof value === 'object' && resolution in value) return value[resolution] as Outcome
}
export function refused<T extends object>(value: T, target: string, missing: string[]) {
  const gap = { target, missing: [...new Set(missing)].sort() }
  return { ...value, dispatched: false, blockedBy: gap, [resolution]: { gap } }
}

// Keep advance checks separate from measurement and save errors, including
// nested calls in a batch. Only the code that owns a side effect can mark it.
const validation = new AsyncLocalStorage<{ started: boolean }>()
export function withToolValidation<T>(action: () => T) {
  return validation.run({ started: false }, action)
}
export function startEffect() {
  const call = validation.getStore()
  if (call) call.started = true
}
export function validationFailure<T extends { error: string }>(value: T, target: string, gap?: Gap) {
  if (validation.getStore()?.started !== false) return value
  return refused(value, gap?.target ?? target, gap?.missing ?? [value.error])
}

// For a tool which checked its own durable effects and allows a subsequent
// action, e.g. a correction to an explicitly identified assessment.
export function confirmed<T extends object>(value: T, gap?: Gap) {
  return Object.defineProperty(value, resolution, { value: { confirmed: true, gap }, configurable: true })
}

// The batch owner has verified the completed prefix and never started the
// suffix. Only the unresolved item's target digests may enter the journal.
export function unresolvedItem<T extends object>(value: T, item: Record<string, unknown>) {
  return Object.defineProperty(value, resolution, { value: { unresolvedItem: item }, configurable: true })
}

export function operationState(value: unknown, failed: boolean): Effect {
  const status = outcome(value)
  if (status?.confirmed) return 'returned'
  if (status?.gap) return 'rejected'
  return failed ? 'unconfirmed' : 'returned'
}

export function failedOperation(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false
  const result = value as Record<string, unknown>
  return !!result.error || result.ok === false || result.saved === false || result.accepted === false ||
    result.interrupted === true || result.withheld === true || result.expired === true
}

// A scheduler can return before its work settles. Attach the actual job to
// the submitting call, so waiting or polling never decides the write status.
// Keep the owner's private markers outside the serialized job result.
export function jobOperation(id: string) {
  const job: Job = { id }
  let status: Outcome | undefined
  return {
    complete(value: unknown, failed: boolean) {
      status = outcome(value)
      job.state = operationState(value, failed || failedOperation(value))
      job.notify?.(job.state)
      delete job.notify
    },
    report<T extends object>(value: T, submission: boolean): T {
      return Object.defineProperty(value, resolution, {
        value: { ...status, ...(submission && { job }) }, configurable: true,
      })
    },
  }
}

export function operationTargets(tool: AgentTool, args: Record<string, unknown>) {
  const key = tool.operationKey?.(args)
  const targets = key instanceof Set ? [...key] : [key]
  if (!targets.length) targets.push(undefined)
  return [...new Set(targets.map(target => argumentDigest([tool.name, target])))].sort()
}

// The response may have been paginated, redacted, or wrapped as a batch step.
// Keep its host receipt separate from the model-facing JSON.
export function bindReceipt<T>(visible: T, original: unknown, sequence?: number, digest?: string): T {
  if (visible && typeof visible === 'object' && (digest || outcome(original)))
    Object.defineProperty(visible, resolution, {
      value: { ...outcome(original), ...(digest && { receipt: { sequence, digest } }) }, configurable: true,
    })
  return visible
}

// The effect stays fenced even across a fresh Pi request or a changed model
// route. Only an explicit target supplied by the tool can narrow the fence.
// The dispatch journal contains digests and references, never response bytes.
export function toolOperations(journal?: Journal) {
  const writes = new Map<string, Entry>()
  const answered = new Map<string, Entry>()
  const rejectedJobs = new Set<string>()
  const local = new Map<string, ToolResponse>()
  let sequence = 0
  function apply(entry: Entry) {
    const { targets, call, state } = entry
    const unresolved = entry.unresolved
    if (unresolved !== undefined && (state !== 'unconfirmed' || !Array.isArray(unresolved) ||
        !unresolved.length || !unresolved.every(key => targets.includes(key))))
      throw new Error('无法核对未确认操作的范围，已停止派发。')
    for (const action of targets) {
      if (state === 'pending' || (state === 'unconfirmed' && (!unresolved || unresolved.includes(action)))) writes.set(action, entry)
      else writes.delete(action)
    }
    if (call) answered.set(call, entry)
    if (state === 'rejected' && entry.jobId) rejectedJobs.add(entry.jobId)
  }
  if (journal) {
    for (const row of journal.list(0)) {
      if (row.tool !== 'dispatch' || row.sequence !== ++sequence) throw new Error('工具派发记录不连续，已停止派发。')
      let entry: Entry | undefined
      try { entry = JSON.parse(row.body) } catch { /* reject malformed rows below */ }
      if (!Array.isArray(entry?.targets) || !entry.targets.length ||
          !entry.targets.every(key => typeof key === 'string' && /^[0-9a-f]{64}$/.test(key)) ||
          !['pending', 'returned', 'rejected', 'unconfirmed'].includes(entry.state))
        throw new Error('当前会话派发记录格式无法核对，已停止派发。')
      apply(entry)
    }
    if (sequence !== journal.last) throw new Error('工具派发记录校验失败，已停止派发。')
  }
  const restored = new Set(writes.keys())
  function commit(entry: Entry) {
    journal?.append({ sequence: sequence + 1, tool: 'dispatch', body: JSON.stringify(entry) })
    sequence++
    apply(entry)
  }
  return {
    rejectedJob: (id: string) => rejectedJobs.has(id),
    begin(tool: AgentTool, args: Record<string, unknown>, id?: string, targets = operationTargets(tool, args)): Ticket {
      const { name } = tool
      const request = argumentDigest([name, tool.operationInput?.(args) ?? args])
      const call = id ? argumentDigest([name, id]) : undefined
      const previous = call && answered.get(call)
      if (previous) {
        if (previous.request !== request || previous.withheld || (previous.state === 'pending' && !previous.jobId))
          return { blocked: previous.withheld ? 'withheld' : previous.state, blocker: argumentDigest(previous.targets) }
        return { replay: previous, local: local.get(previous.call!) }
      }
      for (const key of targets) {
        const prior = writes.get(key)
        if (!prior) continue
        // Never let an overlapping call race a running job. An interrupted
        // job can also settle in this session, before the next explicit call.
        const recoverable = prior.state === 'pending' ? restored.has(key) : !!prior.jobId
        if (prior.withheld || !recoverable || tool.retrySafe?.(args, prior.request === request, prior.jobId) !== true)
          return { blocked: prior.withheld ? 'withheld' : prior.state, blocker: key }
      }
      commit({ targets, request, call, state: 'pending' })
      for (const key of targets) restored.delete(key)
      return {
        finish(result, reply, job) {
          const entry = { targets, request, call, ...result }
          // If the effective target changed, keep the entire reservation.
          if (job || entry.unresolved?.some(key => !targets.includes(key))) delete entry.unresolved
          if (job) {
            entry.jobId = job.id
            entry.state = job.state ?? 'pending'
            if (!job.state) job.notify = state => {
              if (targets.every(key => writes.get(key) === entry)) commit({ ...entry, state })
            }
          }
          commit(entry)
          if (call && reply && !entry.receipt && !entry.withheld) local.set(call, reply)
        },
      }
    },
  }
}

export function plannerOperations(run: Run, role: PlannerCheckpoint['role'] | 'peer', input: SessionInput, records?: Records) {
  const space = role === 'author' || role === 'peer' ? undefined : run.acceptance
  const scope = argumentDigest([
    'dispatch-v2', run.projectId, run.id, run.parentId, run.conversation?.revision ?? 1,
    role, input.finish, space?.id, space?.candidate,
  ])
  return toolOperations(records?.plannerJournal(run.id, scope))
}
