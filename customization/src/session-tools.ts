import type { DecisionInput, DecisionUsage } from './planner.ts'
import { modelJSON, privateContent } from './planner-data.ts'

export type AgentTool = DecisionInput['tool'] & {
  execute: (args: Record<string, unknown>) => Promise<unknown>
}

type ModelActivity = 'started' | 'completed' | 'failed'

export type SessionInput = Omit<DecisionInput, 'tool'> & {
  tools: AgentTool[]
  finish: string
  isDone: () => boolean
  onToolRejection?: (hint: string) => void
  onModelActivity?: (phase: ModelActivity) => void
}

export type WorkerEvent =
  | { kind: 'tool'; name: string; args: Record<string, unknown> }
  | { kind: 'usage'; usage: DecisionUsage }
  | { kind: 'rejected'; hint: string }
  | { kind: 'model'; phase: ModelActivity }

export type ToolResponse = { done: boolean; output: string }

// Business errors can be returned deliberately as public JSON. Thrown errors are
// fatal and propagate only to the host caller. Never send an exception to Pi.
export async function dispatchTool(
  input: SessionInput,
  call: Extract<WorkerEvent, { kind: 'tool' }>,
): Promise<ToolResponse> {
  input.signal.throwIfAborted()
  if (input.isDone()) return { done: true, output: 'null' }
  const tool = input.tools.find((tool) => tool.name === call.name)
  if (!tool || privateContent(call.args, input.model.apiKey)) throw new Error('Pi 提交了无效的工具请求。')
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
