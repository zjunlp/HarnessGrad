import { argumentDigest, stepState, type batchOwner, type Route } from './planner-batches.ts'
import { experimentTool, jobKind, plannerRole, readOnlyTool, scriptedInspectionSections, scriptedRead } from './planner-tools.ts'
import type { ActivityTrace } from '../contract.ts'
import type { AuthorEvidence } from './planner-evidence.ts'
import type { PlannerCheckpoint, PlannerNotice } from './planner-checkpoint.ts'
import { PlannerStalled, type DecisionInput } from './planner.ts'
import { modelJSON, privateContent, protectedContent } from './planner-data.ts'
import { operationState, operationTargets, outcome, toolOperations, type Receipt, type State as OperationState } from './tool-operations.ts'
import { protectedToolResult } from './planner-results.ts'

export type AgentTool = DecisionInput['tool'] & {
  execute: (args: Record<string, unknown>) => Promise<unknown>
  // Host-only. Key the effect by its target, not by presentation or waiting
  // options. A validator can identify the actual unmet requirement separately.
  // A Set reserves all affected targets together. Arrays are composite keys.
  operationKey?: (args: Record<string, unknown>) => unknown
  // Effective request, excluding scheduling controls such as a short wait.
  operationInput?: (args: Record<string, unknown>) => Record<string, unknown>
  // Even an interrupted attempt is safe to repeat. This grants no script access.
  repeatable?: (args: Record<string, unknown>) => boolean
  // For a restored dispatch or a settled job, verify the original attempt
  // against the owner's durable receipt before another explicit request.
  retrySafe?: (args: Record<string, unknown>, sameRequest: boolean, jobId?: string) => boolean
}

type ModelActivity = 'started' | 'completed' | 'failed'

export type SessionInput = Omit<DecisionInput, 'tool'> & {
  tools: AgentTool[]
  finish: string
  checkpoint?: PlannerCheckpoint
  authorEvidence?: AuthorEvidence
  batchOwner?: ReturnType<typeof batchOwner>
  operations?: ReturnType<typeof toolOperations>
  readReceipt?: (receipt: Receipt) => string | undefined
  validateStep?: (route: Extract<Route, { action: 'step' }>, name: string, args: unknown) => void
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
export type ToolResponse = { done: boolean; output: string; isError: boolean; blocked?: true; blocker?: string; progressKey?: string }

// This check precedes workspace access, finish handlers and operation tickets.
// Only a structural refusal with no sensitive arguments may stay in the
// current conversation. Pi retains the original call as well as the reply.
export function checkToolArguments(args: unknown, apiKey: string) {
  const issue = protectedContent(args, apiKey)
  if (issue === 'credential') return { sensitive: true, hint: 'Pi 提交了无效的工具请求。参数含受保护凭据，未提交结果。' }
  if (issue === 'invalid') return { sensitive: false, hint: '未执行。请移除参数中的空字符或保留属性名，再提交修正后的请求。' }
}

// Compare the last unmet condition on this operation. A successful
// correction clears it. Unrelated reads and transport replays do not.
export function trackToolProgress() {
  const seen = new Map<string, string>()
  return ({ blocker, progressKey, isError }: ToolResponse) => {
    if (blocker) {
      const key = progressKey ?? blocker
      if (seen.get(key) === blocker) throw new PlannerStalled()
      seen.set(key, blocker)
    } else if (progressKey && !isError) seen.delete(progressKey)
  }
}

const done = { done: true, output: 'null', isError: false }
const sessions = new WeakMap<SessionInput, ReturnType<typeof toolOperations>>()
function operations(input: SessionInput) {
  if (input.operations) return input.operations
  let current = sessions.get(input)
  if (!current) sessions.set(input, current = toolOperations())
  return current
}

function refuse(state: OperationState, batch: boolean, target: string, progressKey: string): ToolResponse {
  const error = {
    pending: '原操作已发出，是否生效尚未确认。请查原执行或作业记录，不能换编号重发。',
    unconfirmed: '原操作可能已部分生效。请核实原执行或作业记录，不能改写参数重发。',
    withheld: '原操作已派发，回执未获准读取。请核对原执行、作业或已保存的状态，勿重新派发。',
    returned: '原调用已有回执。请核对已保存的结果或当前状态。',
    rejected: '该调用编号已用于其他提交。请核对原请求和回执。',
  }[state]
  const value = { error, dispatched: false, previous: state, ...(state === 'withheld' && { withheld: true }) }
  return { done: false, isError: true, blocked: true, blocker: argumentDigest([state, target]), progressKey,
    output: modelJSON(batch ? { state: 'failed', value } : value) }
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
  if ((!route && !tool) || (call.scripted && !scriptedRead(call.name, call.args)))
    throw new Error('Pi 提交了无效的工具请求。')
  const issue = checkToolArguments(call.args, input.model.apiKey)
  if (issue) {
    if (issue.sensitive) throw new Error(issue.hint)
    const value = { error: issue.hint, dispatched: false }
    return { done: false, isError: true, blocked: true, blocker: argumentDigest([call.name, call.args]),
      output: modelJSON(route ? { state: 'failed', value } : value) }
  }
  // Account for the effective request before lookup. A script cannot replay
  // a direct inspection whose default included grading and references.
  const args = call.scripted && call.name === 'inspect_records' && call.args.cites !== undefined && call.args.sections === undefined
    ? { ...call.args, sections: [...scriptedInspectionSections] }
    : call.args
  let finish
  let progressKey
  const tracked = tool && (!route || route.action === 'step') && !readOnlyTool(tool.name) && !tool.repeatable?.(args)
  if (tracked || route?.action === 'step') {
    // Even a previously blocked operation belongs to its original grant.
    // The normal workspace check inside execute will not run on this path.
    if (input.batchOwner?.current() === false || input.authorEvidence?.current() === false)
      throw new Error('当前会话的工作区已变更。')
    if (route?.action === 'step') input.validateStep?.(route, call.name, args)
  }
  if (tracked) {
    const targets = operationTargets(tool, args)
    progressKey = argumentDigest(targets)
    const ticket = operations(input).begin(tool, args, call.id, targets)
    if ('blocked' in ticket) {
      if (route?.action === 'step') input.blockedStep?.(route, call.name, args)
      return refuse(ticket.blocked, !!route, ticket.blocker, progressKey)
    }
    if ('replay' in ticket) {
      const { receipt, state, targets, isError } = ticket.replay
      const output = receipt ? input.readReceipt?.(receipt) : ticket.local?.output
      if (!output || privateContent(JSON.parse(output), input.model.apiKey)) {
        return refuse(receipt ? 'withheld' : state, !!route, argumentDigest(targets), progressKey)
      }
      return { done: false, output, isError: !!isError }
    }
    finish = ticket.finish
  }
  // Reserve before crossing the execution boundary. Exceptions (including a
  // lost connection after a write) are fatal and leave the operation pending.
  const result = route ? await input.workspace!(route, call.name, args) : await tool!.execute(args)
  if (input.isDone()) {
    finish?.({ state: 'returned' })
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
    const invalid = protectedContent(value, input.model.apiKey)
    if (invalid) {
      value = protectedToolResult(call.name, invalid)
      output = modelJSON(value)
    }
  } catch {
    throw new Error('工具返回的数据不适合发送给模型。')
  }
  const body = route?.action === 'step' ? value?.value : value
  const withheld = value?.withheld === true || value?.expired === true || body?.withheld === true || body?.expired === true
  const isError = withheld || stepState(value, !!jobKind(call.name)).state === 'failed' ||
    (route?.action === 'step' && value?.state === 'failed')
  const resolution = outcome(result)
  const gap = !withheld && resolution?.gap
  const blocker = gap && progressKey ? argumentDigest([progressKey, gap.target,
    ...(!tool?.operationKey && gap.target === call.name ? [args] : []), [...new Set(gap.missing)].sort()]) : undefined
  const reply = { done: false, output, isError: !!gap || isError, ...(blocker && { blocker }), ...(progressKey && { progressKey }) }
  // A returned error alone proves neither rejection nor rollback. A failed
  // measurement, partial save or ambiguous reply stays protected unless the
  // tool itself verifies what was committed.
  const state = operationState(result, isError)
  const unresolved = state === 'unconfirmed' && !resolution?.job && resolution?.unresolvedItem && tool?.operationKey
    ? operationTargets(tool, resolution.unresolvedItem) : undefined
  finish?.({ state, unresolved, receipt: resolution?.receipt, isError: reply.isError, ...(withheld && { withheld }) },
    input.readReceipt ? undefined : reply, resolution?.job)
  return reply
}
