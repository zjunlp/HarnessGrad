import type { PlannerMetrics } from '../contract.ts'
import type { PlannerCheckpoint } from './planner-checkpoint.ts'
import { piVersion } from './planner-sdk.ts'
import type { Model } from './config.ts'
import type { SessionInput as BaseSession } from './session-tools.ts'
import { modelJSON, privateContent } from './planner-data.ts'
import { type RelayAttempt } from './planner-relay.ts'
import { PlannerProtocolError, probeFunction } from './planner-model.ts'
import type { ModelBody } from './native-search.ts'
import type { NativeSearchEvent } from './native-events.ts'

export type { AgentTool } from './session-tools.ts'
export type { NativeSearchEvent } from './native-events.ts'
export type SessionInput = BaseSession & {
  getMessages?: () => import('./project-contract.ts').ProjectMessage[]
  // Host-only dependencies of restored review history and newly read discussion.
  // Never add these access stamps to the model context.
  reviewGrants?: Set<string>
  reviewAllowed?: (grants: Set<string>) => boolean
  beforeSend?: () => void
  hostedSearch?: boolean
  onNativeSearch?: (event: NativeSearchEvent) => void
}

let serviceDecisionGuard: ((baseUrl: string) => void) | undefined
export function setDecisionGuard(guard?: (baseUrl: string) => void) {
  serviceDecisionGuard = guard
}

export type DecisionUsage = { input: number; output: number }
export type DecisionInput = {
  model: Model
  signal: AbortSignal
  instructions: string
  context: unknown
  tool: { name: string; description: string; parameters: Record<string, unknown> }
  // A decision with read-only aids may inspect its own materials before submitting.
  aids?: import('./session-tools.ts').AgentTool[]
  beforeSend?: () => void
  onMetrics?: (update: Partial<PlannerMetrics>) => void
  onUsage?: (usage: DecisionUsage) => void
}

export type PlannerRequest = {
  getMessages?: SessionInput['getMessages']
  tools: DecisionInput['tool'][]
  finish?: string
  checkpoint?: PlannerCheckpoint
  prompt: string
}

export const failures = {
  unfinished: 'Pi 连续两次未调用工具，会话未完成。',
  startup: 'Pi 启动失败，请检查 Pi ' + piVersion + ' 安装和模型配置。',
  provider: 'Pi 未收到完整的模型回复，请检查模型连接和配置。',
  length: '模型输出达到长度上限，结果未提交。请精简需求后重试。',
  submission: 'Pi 未提交一份完整、有效的结果，请重试。',
  repeated: 'Pi 重复提交相同的无效工具请求，已停止重复调用。请核对工具参数后继续。',
  schema: 'Pi 提交的参数未通过格式检查，请重试。',
}

// Only rejected submissions can be repaired by changing a task. Infrastructure
// failures must never be presented to the coordinator as evidence about it.
export class SubmissionIssue extends Error {}

export class PlannerStalled extends Error {
  constructor() { super('同一操作的阻塞条件未变，重复请求没有取得进展，已暂停。继续时请根据工具提示修正请求或补充证据。') }
}

// Let a private reviewer distinguish a stopped SDK submission from a provider
// failure without parsing an error message or forwarding raw rejected arguments.
export class SessionSubmissionError extends Error {
  readonly repeated: boolean
  constructor(failure: 'repeated' | 'submission' | 'unfinished') {
    super(failures[failure])
    this.repeated = failure === 'repeated'
  }
}

export function prepare(input: Omit<DecisionInput, 'tool'>, definitions: DecisionInput['tool'][]) {
  const { instructions, context, model } = input
  // Expose only JSON schemas. Tool implementations and their captured state
  // remain in this process.
  try {
    const tools: DecisionInput['tool'][] = JSON.parse(
      JSON.stringify(
        definitions.map(({ name, description, parameters }) => ({ name, description, parameters })),
      ),
    )
    const prompt = modelJSON(context)
    if (
      !tools.length ||
      new Set(tools.map((t) => t.name)).size !== tools.length ||
      tools.some(
        (t) =>
          !/^[a-zA-Z0-9_-]+$/.test(t.name) ||
          /^(?:read|bash|powershell|edit|write|grep|find|ls)$/.test(t.name) ||
          t.parameters.type !== 'object',
      ) ||
      !instructions.trim() ||
      !model.apiKey ||
      privateContent([JSON.parse(prompt), instructions, tools], model.apiKey)
    )
      throw new Error()
    return { tools, prompt }
  } catch {
    throw new Error('请检查提交工具的名称、参数和输入内容。')
  }
}

export function attempts(input: DecisionInput | SessionInput) {
  return ({ attempt, requestBytes, failure }: RelayAttempt) => input.onMetrics?.({
    requests: 1,
    requestBytes,
    retries: Number(attempt > 1),
    failures: Number(!!failure),
  })
}

export async function runSession(input: SessionInput) {
  const { runDurable } = await import('./cooperation.ts')
  await runDurable(input)
}

async function submitOnce(input: DecisionInput, capture?: (body: ModelBody) => void) {
  const { runDurable } = await import('./cooperation.ts')
  const { aids, ...request } = input
  let answer: Record<string, unknown> | undefined
  const beforeSend = capture
    ? input.beforeSend
    : () => {
        serviceDecisionGuard?.(input.model.baseUrl)
        input.beforeSend?.()
      }
  await runDurable({
    ...request, beforeSend, finish: input.tool.name, isDone: () => !!answer,
    hostedSearch: false,
    tools: [...(aids ?? []), { ...input.tool, async execute(args) { answer = args } }],
  }, capture ? { kind: 'probe', capture } : aids?.length ? { kind: 'session' } : { kind: 'decision' })
  return answer
}

export class InvalidArguments extends SubmissionIssue {}

export async function requestDecision(input: DecisionInput): Promise<Record<string, unknown>> {
  try {
    return (await submitOnce(input))!
  } catch (error) {
    if (!(error instanceof InvalidArguments)) throw error
    input.onMetrics?.({ corrections: 1 })
    // Only a sanitized format hint enters the fresh context.
    return (await submitOnce({
      ...input, instructions: input.instructions +
        '\n上次提交的参数格式有误。' + error.message + '请核对必填字段、类型、取值和数组长度后，只调用一次指定工具。',
    }))!
  }
}

// Capture the request locally. Only the connection tester contacts the provider.
export async function buildPlannerProbe(model: Model, prompt: string, signal: AbortSignal): Promise<ModelBody> {
  let observed: ModelBody | undefined
  await submitOnce({
    model, signal, context: prompt,
    instructions: 'Follow the user’s public connection test instructions.',
    tool: {
      name: probeFunction, description: 'Check function calling without executing an action.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
    },
  }, body => { observed = body })
  if (!observed) throw new Error(failures.startup)
  const names = observed.tools?.map(tool => tool.name ?? (tool.function as { name?: string })?.name)
  if (!names?.includes(probeFunction))
    throw new PlannerProtocolError('tools')
  return observed
}
