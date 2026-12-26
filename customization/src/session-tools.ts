import { stepState, type batchOwner, type Route } from './planner-batches.ts'
import { experimentTool, jobKind, plannerRole, scriptedRead } from './planner-tools.ts'
import type { ActivityTrace } from '../contract.ts'
import type { AuthorEvidence } from './planner-evidence.ts'
import type { PlannerCheckpoint, PlannerNotice } from './planner-checkpoint.ts'
import type { DecisionInput } from './planner.ts'
import { modelJSON, privateContent } from './planner-data.ts'
import { toolOperations, type State as OperationState } from './tool-operations.ts'

export type AgentTool = DecisionInput['tool'] & {
  execute: (args: Record<string, unknown>) => Promise<unknown>
  // Host-only. Key the effect by its target, not by presentation or waiting
  // options. A validator can identify the actual unmet requirement separately.
  operationKey?: (args: Record<string, unknown>) => unknown
  // Recompute a safe diagnostic under the current grant. Never replay a
  // stored response, which may have lost its authorization.
  refusalHint?: (args: Record<string, unknown>) => { code: string; field: string; error: string } | undefined
  precondition?: (args: Record<string, unknown>) => unknown
  // Only for a restored, unconfirmed operation. The domain must prove it
  // did not commit or guarantee idempotence with its own durable receipt.
  retrySafe?: (args: Record<string, unknown>, sameRequest: boolean) => boolean
}

type ModelActivity = 'started' | 'completed' | 'failed'

export type SessionInput = Omit<DecisionInput, 'tool'> & {
  tools: AgentTool[]
  finish: string
  checkpoint?: PlannerCheckpoint
  authorEvidence?: AuthorEvidence
  batchOwner?: ReturnType<typeof batchOwner>
  operations?: ReturnType<typeof toolOperations>
  blockedStep?: (route: Extract<Route, { action: 'step' }>, name: string, args: unknown) => void
  workspace?: (route: Route, name: string, args: Record<string, unknown>) => Promise<unknown>
  resumeDetails?: Record<string, unknown>
  subscribeNotices?: (send: (notice: PlannerNotice) => void) => () => void
  onNoticeDelivered?: (id: string) => void
  isDone: () => boolean
  checkAccess?: () => void
  onToolRejection?: (hint: string) => void
  onWorkspaceActivity?: (role: 'planner' | 'reviewer', text: string, trace: ActivityTrace) => void
  onModelActivity?: (phase: ModelActivity) => void
}

type ToolCall = { kind: 'tool'; id?: string; name: string; args: Record<string, unknown>; scripted?: boolean; experiment?: Route }
export type ToolResponse = { done: boolean; output: string; isError: boolean; blocked?: true; blocker?: string }

const done = { done: true, output: 'null', isError: false }
const sessions = new WeakMap<SessionInput, ReturnType<typeof toolOperations>>()
function operations(input: SessionInput) {
  if (input.operations) return input.operations
  let current = sessions.get(input)
  if (!current) sessions.set(input, current = toolOperations())
  return current
}

// Snapshot diagnosis and job polling do not dispatch new measurements.
// This does not grant scripts permission to call them.
const repeatable = new Set(['diagnose_trial', 'wait_trial_job', 'wait_research_job'])

function refuse(state: OperationState, batch: boolean, blocker: string, hint?: ReturnType<NonNullable<AgentTool['refusalHint']>>): ToolResponse {
  const error = {
    pending: '原操作已发出，是否生效尚未确认。请查原执行或作业记录，不能换编号重发。',
    withheld: '原操作已派发，回执未获准读取。请核对原执行、作业或已保存的状态，勿重新派发。',
    returned: '原调用已有回执。请核对已保存的结果或当前状态。',
    rejected: '前次提交被拒，阻塞条件未变。请按原提示修正相关字段、补充所需证据或选择其他可用操作。',
  }[state]
  const value = { error, ...hint, dispatched: false, previous: state }
  return { done: false, isError: true, blocked: true, blocker, output: modelJSON(batch ? { state: 'failed', value } : value) }
}

// Business errors can be returned deliberately as public JSON. Thrown errors are
// fatal and propagate only to the host caller. Never send an exception to Pi.
export async function dispatchTool(
  input: SessionInput,
  call: ToolCall,
): Promise<ToolResponse> {
  input.signal.throwIfAborted()
  if (input.isDone()) return done
  input.checkAccess?.()
  const tool = input.tools.find((tool) => tool.name === call.name)
  const route = call.experiment
  if (route && (call.scripted || !input.workspace || !plannerRole(input.tools, input.finish) ||
    (route.action === 'step' ? !tool || !experimentTool(call.name) : call.name !== 'run_experiment')))
    throw new Error('当前角色未获准提交此实验。')
  if ((!route && !tool) || (call.scripted && !scriptedRead(call.name, call.args)) || privateContent(call.args, input.model.apiKey))
    throw new Error('Pi 提交了无效的工具请求。')
  let finish
  if (tool && (!route || route.action === 'step') && !scriptedRead(call.name, call.args) && !repeatable.has(call.name)) {
    let prerequisite
    if (tool.precondition) {
      prerequisite = await tool.precondition(call.args)
      input.signal.throwIfAborted()
      if (input.isDone()) return done
      input.checkAccess?.()
    }
    // Even a previously blocked operation belongs to its original grant.
    // The normal workspace check inside execute will not run on this path.
    if (input.batchOwner?.current() === false || input.authorEvidence?.current() === false)
      throw new Error('当前会话的工作区已变更。')
    const ticket = operations(input).begin(tool, call.args, call.id, prerequisite)
    if ('blocked' in ticket) {
      if (route?.action === 'step') input.blockedStep?.(route, call.name, call.args)
      const hint = ticket.blocked === 'rejected' ? tool.refusalHint?.(call.args) : undefined
      return refuse(ticket.blocked, !!route, ticket.blocker,
        hint && !privateContent(hint, input.model.apiKey) ? hint : undefined)
    }
    finish = ticket.finish
  }
  // Reserve before crossing the execution boundary. Exceptions (including a
  // lost connection after a write) are fatal and leave the operation pending.
  const result = route ? await input.workspace!(route, call.name, call.args) : await tool!.execute(call.args)
  if (input.isDone()) {
    finish?.('returned')
    input.signal.throwIfAborted()
    return done
  }
  input.signal.throwIfAborted()
  input.checkAccess?.()
  let output: string
  let value
  try {
    output = modelJSON(result ?? null)
    value = JSON.parse(output)
    if (privateContent(value, input.model.apiKey)) throw new Error()
  } catch {
    throw new Error('工具返回的数据不适合发送给模型。')
  }
  const body = route?.action === 'step' ? value?.value : value
  const withheld = value?.withheld === true || value?.expired === true || body?.withheld === true || body?.expired === true
  const isError = withheld || stepState(value, !!jobKind(call.name)).state === 'failed' ||
    (route?.action === 'step' && value?.state === 'failed')
  // An unsuccessful measurement or a pending review may still have created
  // evidence. Do not treat it as a validation failure of the submission.
  const rejected = !!body?.error && !body.execution && !body.job && !value.job && !body.applied
  finish?.(withheld ? 'withheld' : rejected ? 'rejected' : 'returned')
  return { done: false, output, isError }
}
