import { readOnlyTool } from './planner-tools.ts'
import type { PlannerMetrics } from '../contract.ts'
import type { AuthorEvidence } from './planner-evidence.ts'
import type { PlannerCheckpoint, PlannerNotice } from './planner-checkpoint.ts'
import type { DecisionInput, DecisionUsage } from './planner.ts'
import { modelJSON, privateContent } from './planner-data.ts'

export type AgentTool = DecisionInput['tool'] & {
  execute: (args: Record<string, unknown>) => Promise<unknown>
}

type ModelActivity = 'started' | 'completed' | 'failed'

export type SessionInput = Omit<DecisionInput, 'tool'> & {
  tools: AgentTool[]
  finish: string
  checkpoint?: PlannerCheckpoint
  authorEvidence?: AuthorEvidence
  resumeDetails?: Record<string, unknown>
  subscribeNotices?: (send: (notice: PlannerNotice) => void) => () => void
  onNoticeDelivered?: (id: string) => void
  isDone: () => boolean
  onToolRejection?: (hint: string) => void
  onModelActivity?: (phase: ModelActivity) => void
}

type ToolCall = { kind: 'tool'; name: string; args: Record<string, unknown>; scripted?: boolean }
export type HostEvent =
  | { kind: 'notice'; notice: PlannerNotice }
  | ({ kind: 'response'; id: number } & ToolResponse)
export type WorkerEvent =
  | (ToolCall & { id: number })
  | { kind: 'metrics'; update: Partial<PlannerMetrics> }
  | { kind: 'ready' }
  | { kind: 'delivered'; id: string }
  | { kind: 'usage'; usage: DecisionUsage }
  | { kind: 'rejected'; hint: string }
  | { kind: 'model'; phase: ModelActivity }

export type ToolResponse = { done: boolean; output: string }

// Business errors can be returned deliberately as public JSON. Thrown errors are
// fatal and propagate only to the host caller. Never send an exception to Pi.
export async function dispatchTool(
  input: SessionInput,
  call: ToolCall,
): Promise<ToolResponse> {
  input.signal.throwIfAborted()
  if (input.isDone()) return { done: true, output: 'null' }
  const tool = input.tools.find((tool) => tool.name === call.name)
  if (!tool || (call.scripted && !readOnlyTool(call.name)) || privateContent(call.args, input.model.apiKey)) throw new Error('Pi 提交了无效的工具请求。')
  const result = await tool.execute(call.args)
  input.signal.throwIfAborted()
  if (input.isDone()) return { done: true, output: 'null' }
  try {
    const output = modelJSON(result ?? null)
    if (privateContent(JSON.parse(output), input.model.apiKey)) throw new Error()
    return { done: false, output }
  } catch {
    throw new Error('工具返回的数据不适合发送给模型。')
  }
}
