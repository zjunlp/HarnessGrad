import type { PlannerMetrics } from '../contract.ts'
import type { PlannerProfile } from './planner-model.ts'
import type { PlannerCheckpoint } from './planner-checkpoint.ts'
import { plannerSkills, withPlannerResults, type PlannerSkill } from './planner-tools.ts'
import { fork } from 'node:child_process'
import { constants } from 'node:fs'
import { access, mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Model } from './config.ts'
import { dispatchTool, type SessionInput as BaseSession, type WorkerEvent } from './session-tools.ts'
import { modelJSON, privateContent } from './planner-data.ts'
import { modelEndpoint, openRelay, plannerWire, type RelayAttempt } from './planner-relay.ts'
import { createSubmissionTool, instructions } from './planner-skill.ts'
import type { NativeProvider, WireApi, ModelBody } from './native-search.ts'
import type { NativeSearchEvent } from './native-events.ts'

export type { AgentTool } from './session-tools.ts'
export type { NativeSearchEvent } from './native-events.ts'
export type SessionInput = BaseSession & {
  hostedSearch?: boolean
  onNativeSearch?: (event: NativeSearchEvent) => void
}

export type SkillPlan = { name: string; markdown: string; trial: string; summary: string }
export type PlannerInput = {
  goal: string
  trial?: string
  previous?: { name: string; markdown: string }
  signal: AbortSignal
  model: Model
  onActivity: (text: string) => void
}

export type DecisionUsage = { input: number; output: number }
export type DecisionInput = {
  model: Model
  signal: AbortSignal
  instructions: string
  context: unknown
  tool: { name: string; description: string; parameters: Record<string, unknown> }
  onMetrics?: (update: Partial<PlannerMetrics>) => void
  onUsage?: (usage: DecisionUsage) => void
}

export type PlannerRequest = Pick<DecisionInput, 'instructions' | 'model'> & {
  tools: DecisionInput['tool'][]
  finish?: string
  watchModel?: boolean
  wire: WireApi
  profile: PlannerProfile
  checkpoint?: PlannerCheckpoint
  skills?: PlannerSkill[]
  hosted?: NativeProvider
  sdk: string
  prompt: string
}

const failures = {
  unfinished: 'Pi 连续两次未调用工具，会话未完成。',
  startup: 'Pi 启动失败，请检查 Pi 1.10.0 安装和模型配置。',
  provider: 'Pi 未收到完整的模型回复，请检查模型连接和配置。',
  length: '模型输出达到长度上限，结果未提交。请精简需求后重试。',
  submission: 'Pi 未提交一份完整、有效的结果，请重试。',
  repeated: 'Pi 重复提交相同的无效工具请求，已停止重复调用。请核对工具参数后继续。',
  schema: 'Pi 提交的参数未通过格式检查，请重试。',
}

// Only rejected submissions can be repaired by changing a task. Infrastructure
// failures must never be presented to the coordinator as evidence about it.
export class SubmissionIssue extends Error {}

// Let a private reviewer distinguish a stopped SDK submission from a provider
// failure without parsing an error message or forwarding raw rejected arguments.
export class SessionSubmissionError extends Error {
  readonly repeated: boolean
  constructor(failure: 'repeated' | 'submission' | 'unfinished') {
    super(failures[failure])
    this.repeated = failure === 'repeated'
  }
}

export type PlannerReply = { usage?: DecisionUsage; hint?: string } & (
  { result: Record<string, unknown> } | { failure: keyof typeof failures }
)

async function resolveSdk(): Promise<string> {
  const bin = process.env.HG_CUSTOMIZATION_PI_BIN
  try {
    if (!bin || !isAbsolute(bin)) throw new Error()
    const executable = await realpath(bin)
    await access(executable, constants.X_OK)
    const root = resolve(dirname(executable), '../..')
    const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
    if (
      pkg.name !== '@earendil-works/pi-coding-agent' ||
      pkg.version !== '1.10.0' ||
      join(root, pkg.bin.pi) !== executable
    )
      throw new Error()
    return pathToFileURL(join(root, 'dist/index.js')).href
  } catch {
    throw new Error('请将 HG_CUSTOMIZATION_PI_BIN 设为 Pi 1.10.0 可执行文件的绝对路径。')
  }
}

async function runWorker(
  cwd: string,
  request: PlannerRequest,
  signal: AbortSignal,
  onMetrics?: DecisionInput['onMetrics'],
  session?: SessionInput,
): Promise<PlannerReply> {
  signal.throwIfAborted()
  const worker = fork(new URL('./planner-worker.ts', import.meta.url), {
    cwd,
    signal,
    killSignal: 'SIGKILL',
    execArgv: [],
    env: { HOME: cwd, TMPDIR: cwd, PI_OFFLINE: '1' },
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  })
  let reply: PlannerReply | undefined
  let fatal: { error: unknown } | undefined
  const hosts = new Set<Promise<unknown>>()
  let unsubscribe: (() => void) | undefined
  const code = await new Promise<number | null>((done) => {
    // One listener per worker. Concurrent reads complete in any order.
    // Only the matching numbered reply can resume a waiting tool.
    worker.on(
      'message',
      async (message: PlannerReply | WorkerEvent | { kind: 'native'; event: NativeSearchEvent }) => {
        if (fatal || signal.aborted) return
        try {
          if (!('kind' in message)) reply = message
          else if (message.kind === 'metrics') onMetrics?.(message.update)
          else if (!session) throw new Error(failures.startup)
          else if (message.kind === 'ready') {
            unsubscribe = session.subscribeNotices?.((notice) => {
              if (!worker.connected || signal.aborted || session.isDone() || privateContent(notice, session.model.apiKey)) return
              worker.send({ kind: 'notice', notice }, (error) => {
                if (error) worker.kill('SIGKILL')
              })
            })
          } else if (message.kind === 'delivered') session.onNoticeDelivered?.(message.id)
          else if (message.kind === 'native') session.onNativeSearch?.(message.event)
          else if (message.kind === 'usage') session.onUsage?.(message.usage)
          else if (message.kind === 'rejected') session.onToolRejection?.(message.hint)
          else if (message.kind === 'model') session.onModelActivity?.(message.phase)
          else {
            const flight = dispatchTool(session, message)
            hosts.add(flight)
            const response = await flight.finally(() => hosts.delete(flight))
            if (worker.connected && !signal.aborted)
              worker.send({ kind: 'response', id: message.id, ...response }, (error) => {
                if (error) worker.kill('SIGKILL')
              })
          }
        } catch (error) {
          fatal = { error }
          worker.kill('SIGKILL')
        }
      },
    )
    worker.once('error', () => worker.kill('SIGKILL'))
    worker.once('close', done)
    worker.send(request, (error) => {
      if (error) worker.kill('SIGKILL')
    })
  })
  unsubscribe?.()
  // Do not release a paused run while an old tool can still write its state.
  if (!signal.aborted || signal.reason?.name === 'PauseError') await Promise.allSettled(hosts)
  signal.throwIfAborted()
  if (fatal) throw fatal.error
  if (code !== 0 || !reply) throw new Error(failures.startup)
  return reply
}

function prepare(input: Omit<DecisionInput, 'tool'>, definitions: DecisionInput['tool'][]) {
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

function attempts(input: DecisionInput | SessionInput) {
  return ({ attempt, requestBytes, failure }: RelayAttempt) => input.onMetrics?.({
    requests: 1,
    requestBytes,
    retries: Number(attempt > 1),
    failures: Number(!!failure),
  })
}

export async function runSession(input: SessionInput): Promise<void> {
  const { model, signal, instructions, finish, isDone } = input
  signal.throwIfAborted()
  if (isDone()) return
  input = withPlannerResults(input)
  if (privateContent(input.checkpoint, model.apiKey)) throw new Error(failures.startup)
  const endpoint = modelEndpoint(model.baseUrl, plannerWire(model))
  const { tools, prompt } = prepare(input, input.tools)
  if (!tools.some((t) => t.name === finish)) throw new Error('请指定可用的收尾工具。')
  const sdk = await resolveSdk()
  const cwd = await mkdtemp(join(tmpdir(), 'hg-session-'))
  try {
    const relay = await openRelay(model, endpoint, signal, {
      kind: 'session', sdk, isDone, hostedSearch: input.hostedSearch, onAttempt: attempts(input),
    })
    try {
      const reply = await runWorker(
        cwd,
        {
          sdk,
          tools,
          finish,
          checkpoint: input.checkpoint,
          skills: plannerSkills(input.tools, model.apiKey),
          watchModel: !!input.onModelActivity,
          prompt,
          wire: relay.wire,
          profile: relay.profile,
          hosted: relay.hosted,
          model: relay.model,
          instructions,
        },
        signal,
        input.onMetrics,
        input,
      )
      if (isDone()) return
      if ('failure' in reply &&
          (reply.failure === 'repeated' || reply.failure === 'submission' || reply.failure === 'unfinished'))
        throw new SessionSubmissionError(reply.failure)
      if ('failure' in reply) throw new Error(failures[reply.failure] +
        (reply.failure === 'provider' ? relay.failureDetail() : ''))
      throw new Error(failures.submission)
    } finally {
      relay.close()
    }
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
}

export async function requestDecision(input: DecisionInput): Promise<Record<string, unknown>> {
  const { model, signal, instructions, onUsage } = input
  signal.throwIfAborted()
  const endpoint = modelEndpoint(model.baseUrl, plannerWire(model))
  const { tools, prompt } = prepare(input, [input.tool])
  const sdk = await resolveSdk()
  const cwd = await mkdtemp(join(tmpdir(), 'hg-planner-'))
  async function submit(role: string) {
    signal.throwIfAborted()
    const relay = await openRelay(model, endpoint, signal, { kind: 'decision', sdk, onAttempt: attempts(input) })
    try {
      const reply = await runWorker(
        cwd,
        {
          sdk,
          tools,
          prompt,
          wire: relay.wire,
          profile: relay.profile,
          model: relay.model,
          instructions: role,
        },
        signal,
        input.onMetrics,
      )
      if (reply.usage) onUsage?.(reply.usage)
      if ('failure' in reply && reply.failure === 'provider')
        throw new Error(failures.provider + relay.failureDetail())
      return reply
    } finally {
      relay.close()
    }
  }

  try {
    // Give a schema-invalid call one fresh submission. The malformed arguments,
    // previous reasoning and raw diagnostics stay out of the repair prompt.
    let reply = await submit(instructions)
    if ('failure' in reply && reply.failure === 'schema') {
      input.onMetrics?.({ corrections: 1 })
      reply = await submit(
        instructions +
          '\n上次提交的参数格式有误。' + (reply.hint ?? '') + '请核对必填字段、类型、取值和数组长度后，只调用一次指定工具。',
      )
    }
    if ('failure' in reply) {
      if (reply.failure === 'schema' || reply.failure === 'submission')
        throw new SubmissionIssue(failures[reply.failure])
      throw new Error(failures[reply.failure])
    }
    if (privateContent(reply.result, model.apiKey)) throw new Error(failures.submission)
    return reply.result
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
}

// Build the probe with the same SDK and transport transformations as a real
// decision. The relay captures the request locally, before opening any socket
// to the provider. The connection tester owns the only upstream request.
export async function buildPlannerProbe(model: Model, prompt: string, signal: AbortSignal): Promise<ModelBody> {
  signal.throwIfAborted()
  const sdk = await resolveSdk()
  const endpoint = modelEndpoint(model.baseUrl, plannerWire(model))
  let observed: ModelBody | undefined
  const cwd = await mkdtemp(join(tmpdir(), 'hg-probe-'))
  try {
    const relay = await openRelay(model, endpoint, signal, {
      kind: 'probe', sdk, capture(body) { observed = body },
    })
    try {
      await runWorker(cwd, {
        sdk, prompt, wire: relay.wire, profile: relay.profile, model: relay.model,
        instructions: 'Follow the user’s public connection test instructions.',
        tools: [{
          name: 'local_test_function', description: 'Check function calling without executing an action.',
          parameters: { type: 'object', properties: {}, additionalProperties: false },
        }],
      }, signal)
      if (!observed) throw new Error(failures.startup)
      return observed
    } finally {
      relay.close()
    }
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
}

export async function planSkill(input: PlannerInput): Promise<SkillPlan> {
  const { goal, previous, model, trial, signal, onActivity } = input
  signal.throwIfAborted()
  modelEndpoint(model.baseUrl, plannerWire(model))
  onActivity(previous ? 'Pi 正在根据你的更正修改技能。' : 'Pi 正在根据需求编写技能。')
  // Keep supplied trial data out of the planner and the resulting reusable skill.
  const supplied = trial?.trim() ? trial : undefined
  const generateTrial = supplied === undefined
  const submission = createSubmissionTool(generateTrial, model.apiKey)
  const result = await requestDecision({
    model,
    signal,
    instructions,
    tool: submission.tool,
    context: {
      goal,
      generateTrial,
      previous: previous && { name: previous.name, markdown: previous.markdown },
    },
  })
  await submission.tool.execute('submit_skill', result as Record<string, string>)
  if (!submission.plan) throw new Error(failures.submission)
  onActivity('Pi 已提交技能，SKILL.md 格式检查通过。')
  return { ...submission.plan, trial: supplied ?? submission.plan.trial }
}
