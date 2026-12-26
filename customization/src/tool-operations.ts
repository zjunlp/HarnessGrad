import type { Run } from '../contract.ts'
import { argumentDigest } from './planner-batches.ts'
import type { PlannerCheckpoint } from './planner-checkpoint.ts'
import type { Records } from './records.ts'
import type { AgentTool, SessionInput } from './session-tools.ts'

export type State = 'pending' | 'withheld' | 'returned' | 'rejected'
type Ticket = { blocked: State; blocker: string } | { finish: (state: Exclude<State, 'pending'>) => void }
type Entry = { action: string; state: State; request?: string; call?: string; condition?: string }
type Journal = ReturnType<Records['plannerJournal']>

// Keep the dispatch lock separate from the identity of one Pi request. A
// replacement request ID does not resolve an uncertain write. No argument,
// exception, result body or model-supplied ID is stored in these entries.
export function toolOperations(journal?: Journal, evidence?: () => unknown) {
  const writes = new Map<string, Entry>()
  const answered = new Set<string>()
  const refused = new Set<string>()
  let sequence = 0
  function apply(entry: Entry) {
    const { action, call, state, condition } = entry
    if (state === 'pending' || state === 'withheld') writes.set(action, entry)
    else {
      writes.delete(action)
      if (state === 'rejected' && condition) refused.add(condition)
      if (state === 'returned' && call) answered.add(call)
    }
  }
  if (journal) {
    for (const row of journal.list(0)) {
      if (row.tool !== 'dispatch' || row.sequence !== ++sequence) throw new Error('工具派发记录不连续，已停止派发。')
      apply(JSON.parse(row.body))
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
    begin(tool: AgentTool, args: Record<string, unknown>, id: string | undefined, prerequisite: unknown): Ticket {
      const { name } = tool
      const request = argumentDigest([name, args])
      const target = tool.operationKey ? tool.operationKey(args) : args
      const action = target === args ? request : argumentDigest([name, target])
      const call = id ? argumentDigest([action, id]) : undefined
      // Only tools that know their own validation rules can equate two
      // differently worded submissions. null denotes a transient condition.
      const condition = prerequisite === null ? undefined : argumentDigest(prerequisite === undefined
        ? [request, action, evidence?.()] : [name, prerequisite])
      const prior = writes.get(action)
      if (prior && (prior.state !== 'pending' || !restored.has(action) ||
        tool.retrySafe?.(args, prior.request === request) !== true)) return { blocked: prior.state, blocker: action }
      if (call && answered.has(call)) return { blocked: 'returned', blocker: call }
      if (condition && refused.has(condition)) return { blocked: 'rejected', blocker: condition }
      commit({ action, request, state: 'pending' })
      restored.delete(action)
      return {
        finish(state: Exclude<State, 'pending'>) {
          commit({ action, state, call, ...(state === 'rejected' && { condition }) })
        },
      }
    },
  }
}

export function plannerOperations(run: Run, role: PlannerCheckpoint['role'], input: SessionInput, records?: Records) {
  const space = role === 'author' ? undefined : run.acceptance
  const { baseUrl, model, wireApi, thinkingLevel } = input.model
  const handoff = (input.context as { handoffId?: string } | undefined)?.handoffId
  // Public selection can change during the very operation being confirmed.
  // Its target belongs on the request, whereas review and handoff candidates
  // are fixed. A browser may also be pinned by the first public trial.
  const scope = argumentDigest([
    'dispatch-v1', run.projectId, run.id, run.parentId, run.conversation?.revision ?? 1,
    run.rounds?.length ?? 0, role, input.finish, handoff, space?.id, space?.candidate ?? (handoff && run.selectedAttempt),
    run.modelRoute, baseUrl, model, wireApi, thinkingLevel, run.actorRoute, run.harnessVersion,
    run.baselineId, run.executionEnvironment,
  ])
  // A different call ID, a clock tick, or an unrelated read does not
  // establish progress. Track committed facts, never the failed step counter.
  return toolOperations(records?.plannerJournal(run.id, scope), () => [
    run.conversation?.messages.map(m => [m.id, m.state, m.delivery]),
    run.selectedAttempt, run.attempts?.length, run.evidence?.map(item => item.id),
    run.executionHistory?.filter(e => space || e.scope === 'development').map(e => [e.id, e.status, e.grading]),
    run.trialJobs?.map(job => [job.id, job.status]),
    space && [space.conditions.length, space.cases.length, space.proofs.length, space.notes.length],
  ])
}
