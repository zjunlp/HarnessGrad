import { researchSecret } from '../research-privacy.ts'
import { observe, type Progress } from '../activity.ts'
import { once } from 'node:events'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { json } from 'node:stream/consumers'
import type { ActivityTrace, Answer, OperationFacts, TaskComponentReport, TaskReport } from '../../contract.ts'
import type { ActorFiles } from '../file-task.ts'
import { ActorUnavailable } from '../trial-failure.ts'
import { validName, type EnvironmentPlan } from './catalog.ts'
import {
  ComponentInputError, publicOperationFacts, type ComponentMount, type LiveComponent, type ObservedOperation,
} from './component.ts'
import type { ExecutionSession } from './engine.ts'
import { webJournal } from './interaction-journal.ts'
import type { Attempt } from './runner.ts'
import { EnvironmentIntegrityError, EnvironmentPending, type EnvironmentEvent } from './protocol.ts'
import { encode, sha256 } from './store.ts'

const rejected = (value: unknown) => !!value && typeof value === 'object' && 'error' in value

type Active = Pick<TaskComponentReport, 'id' | 'type' | 'calls' | 'verifies'> & { live: LiveComponent; web?: ReturnType<typeof webJournal> }
type ToolCall = TaskComponentReport['calls'][number]
type Body = Omit<Answer, 'durationMs'>
type Guest = Pick<ActorFiles, 'components' | 'componentSocket' | 'mounts'>
const hash = (value: unknown) => sha256(encode(value))

// Keep the sequence global across components. The journal binds both ends of
// each operation without persisting login fields, terminal content or frames.
async function transport(active: Active[], session: ExecutionSession, history: ObservedOperation[], signal?: AbortSignal, notify?: Progress) {
  let stopped = false
  let failure = false
  let sequence = 0
  let pending: Promise<void> | undefined
  const server = createServer((request, response) => {
    const send = (status: number, body: unknown) => {
      response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      response.end(encode(body))
    }
    const match = request.method === 'POST' && /^\/([a-z][a-z0-9_-]*)\/([a-z][a-z0-9_-]*)$/.exec(request.url ?? '')
    // Unknown tools and malformed RPC targets can still be attributed
    // to an exact registered component prefix. Never store the raw suffix.
    const component = match ? match[1] : /^\/([a-z][a-z0-9_-]*)(?:[/?]|$)/.exec(request.url ?? '')?.[1]
    const item = active.find(x => x.id === component)
    const known = match && item && item.live.invoke && Object.hasOwn(item.live.tools ?? {}, match[2])
    let attempt
    try {
      attempt = item ? item.web?.attempt(known ? match[2] : undefined) : undefined
      if (!match || !item || !item.live.invoke || !known) {
        attempt?.reject(404, 'unknown_tool')
        return send(404, { error: '未知任务工具。' })
      }
      if (failure || stopped || signal?.aborted) {
        attempt?.reject(503, 'unavailable')
        return send(503, { error: '任务工具已停止。' })
      }
      if (pending) {
        attempt?.reject(409, 'busy')
        return send(409, { error: '请先等当前操作完成。' })
      }
    } catch {
      failure = true
      return send(503, { error: '环境工具执行结果无法核实。' })
    }
    const tool = match[2]
    const invoke = item.live.invoke.bind(item.live)
    const perform = async () => {
      let input
      try { input = await json(request) } catch {
        attempt?.reject(400, 'invalid_input')
        return send(400, { error: '请提供有效的 JSON 参数。' })
      }
      if (stopped || signal?.aborted) return
      const id = ++sequence
      const start = { id: item.id, tool, input: hash(input), ...attempt?.start(id, input) }
      session.record('component-request-' + id, start)
      const started = Date.now()
      const elapsed = () => Math.max(0, Date.now() - started)
      let operation: ActivityTrace['operation']
      const progress: Progress = (text, trace) => {
        // A dispatched operation with no acknowledgement cannot be replayed.
        // Keep its failure visible even when no final report can be sealed.
        if (trace?.state === 'failed') operation = {
          sequence: id, ok: false, durationMs: elapsed(), facts: { effect: 'unknown', reason: 'response_lost' },
        }
        notify?.(text, operation ? { ...trace, operation } : trace)
      }
      const handle = async () => {
        let result: unknown
        let supplied: OperationFacts | undefined
        try {
          result = await invoke(tool, input)
        } catch (err) {
          if (!(err instanceof ComponentInputError)) throw err
          result = { error: err.message }
          supplied = err.facts ?? { effect: 'blocked', reason: 'invalid_input' }
        }
        const ok = !rejected(result)
        // Never infer a business effect from an HTTP status, successful tool
        // invocation, or a facts object echoed from the request.
        const observed = publicOperationFacts(supplied ?? item.live.facts?.(tool, result), item.live.tools)
        if (observed && item.type === 'web' && result && typeof result === 'object' && 'controls' in result) {
          const target = input && typeof input === 'object' && 'id' in input ? input.id : undefined
          Object.assign(observed, publicOperationFacts({ controls: result.controls, target }))
        }
        const facts = !ok && !observed?.reason ? { ...observed, reason: 'tool_error' } : observed
        // The top-level facts field is reserved. Drop unverified values from
        // the actor's view as well as the journal, preserving other fields.
        if (result && typeof result === 'object' && !Array.isArray(result) && (facts || Object.hasOwn(result, 'facts')))
          result = { ...result, facts }
        operation = { sequence: id, durationMs: elapsed(), ok, ...(facts && { facts }) }
        const call = { ...operation, tool, digest: hash([start, result]) }
        session.record('component-response-' + id, call)
        item.web?.finish(facts)
        item.calls.push(call)
        history.push({ component: item.id, tool, ok, ...(facts && { facts: structuredClone(facts) }) })
        return result
      }
      const name = item.id + '.' + tool
      const result = notify
        ? await observe(progress, { tool: name }, '执行任务环境操作 ' + name, handle, rejected)
        : await handle()
      send(rejected(result) ? 400 : 200, result)
    }
    pending = perform().catch(() => {
      failure = true
      if (!response.headersSent) send(503, { error: '环境工具执行结果无法核实。' })
      else response.destroy()
    }).finally(() => { pending = undefined })
  })
  const directory = await mkdtemp(join(await realpath(tmpdir()), 'hg-env-'))
  const socket = join(directory, 'rpc.sock')
  try {
    server.listen({ path: socket })
    await once(server, 'listening')
  } catch (cause) {
    server.close()
    await rm(directory, { recursive: true, force: true })
    throw cause
  }
  server.on('error', () => { failure = true })
  return {
    socket,
    async stop() {
      stopped = true
      const closed = once(server, 'close')
      server.close()
      server.closeAllConnections()
      try {
        await pending
        await closed
        if (failure) throw new EnvironmentIntegrityError()
      } finally {
        await rm(directory, { recursive: true, force: true })
      }
    },
  }
}

function signature(report: TaskReport) {
  return { id: report.id, digest: report.digest, components: report.components.map(({ id, type }) => ({ id, type })) }
}

export async function withComponents(
  attempt: Attempt & { onComponent?: Progress }, plan: EnvironmentPlan, session: ExecutionSession, answer: (guest: Guest) => Promise<Body>,
): Promise<Body> {
  const active: Active[] = []
  const mounts: ComponentMount[] = []
  const components: NonNullable<Guest['components']> = []
  let stage: 'opening' | 'acting' | 'checking' = 'opening'
  try {
    session.record('component-open', { id: plan.id, digest: plan.digest,
      components: plan.components.map(({ id, type }) => ({ id, type })) })
    let writes = 0
    for (const { id, type, open, verifies = 'unspecified' } of plan.components) {
      attempt.signal?.throwIfAborted()
      const { root, projectId, attemptId, operationId, signal, version } = attempt
      const beforeWrite = (claim?: () => void) => {
        signal?.throwIfAborted()
        if (attempt.canWrite?.() === false)
          throw new ComponentInputError('当前未获准执行写入。', { effect: 'blocked', reason: 'policy_denied' })
        claim?.()
        const n = ++writes
        session.record('business-write-' + n, { component: id })
        return () => { session.record('business-rejected-' + n, { component: id }) }
      }
      const web = type === 'web' ? webJournal(session, id) : undefined
      const live = await open({
        root, projectId, attemptId, operationId, signal, version, id, beforeWrite, mounts: structuredClone(mounts),
        ...(web && { observeWeb: web.observe }),
      })
      active.push({ id, type, verifies, live, calls: [], web })
      const { instructions, tools } = live
      if (tools && (typeof live.invoke !== 'function' ||
          Object.entries(tools).some(([key, doc]) => !validName(key) || typeof doc !== 'string')))
        throw new Error('环境组件没有提供有效的工具。')
      components.push({ id, ...(instructions && { instructions }), ...(tools && { tools: structuredClone(tools) }) })
      for (const mount of live.mounts ?? []) {
        const path = mount.target
        if (mounts.some(m => path === m.target || path.startsWith(m.target + '/') || m.target.startsWith(path + '/')))
          throw new Error('任务组件挂载路径冲突。')
        mounts.push(mount)
      }
    }
    attempt.signal?.throwIfAborted()
    const available = new Set(active.flatMap(x => Object.keys(x.live.tools ?? {}).map(tool => x.id + '.' + tool)))
    for (const component of plan.components) component.checkTools?.(available)
    const history: ObservedOperation[] = []
    const rpc = await transport(active, session, history, attempt.signal, attempt.onComponent)
    const started = Date.now()
    let body
    try {
      stage = 'acting'
      body = await answer({ components, componentSocket: rpc.socket, mounts })
    } finally {
      await rpc.stop()
    }
    stage = 'checking'
    const durationMs = Date.now() - started
    const report: TaskReport = { id: plan.id, digest: plan.digest, components: [] }
    for (const { id, type, calls, live, verifies } of active.toReversed()) {
      attempt.signal?.throwIfAborted()
      const result = await live.finish({ ...body, durationMs }, history)
      if (!result || !['pass', 'fail', 'uncertain'].includes(result.status) || typeof result.reason !== 'string')
        throw new EnvironmentIntegrityError()
      const { instructions, tools } = components.find(component => component.id === id)!
      const builtin = ['repository', 'runtime', 'simulation', 'web'].includes(type)
      const guide = builtin && !researchSecret({ instructions, tools }) ? { instructions, tools } : undefined
      report.components.unshift({ ...result, id, type, verifies, calls, offered: Object.keys(tools ?? {}), guide })
    }
    session.record('component-result', hash(report))
    return { ...body, environment: report }
  } catch (error) {
    attempt.signal?.throwIfAborted()
    // A pre-existing fence is a pre-dispatch refusal for this new
    // attempt. Seal it as a failed open so a later resume can recheck.
    if (stage === 'opening' && error instanceof EnvironmentPending) throw new ActorUnavailable(error)
    if (stage === 'acting' || error instanceof EnvironmentIntegrityError) throw error
    throw new ActorUnavailable(new Error(stage === 'opening' ? '任务组件启动失败，请检查已登记的环境。' :
      '任务组件未完成验收。', { cause: error }))
  } finally {
    let failed = false
    for (const { live } of active.toReversed()) {
      try { await live.close() } catch { failed = true }
    }
    if (failed || active.some(item => item.web?.failed)) throw new EnvironmentIntegrityError()
  }
}

export function checkComponentHistory(events: EnvironmentEvent[], report: TaskReport) {
  const journal = events.filter(e => e.id.startsWith('component-'))
  if (!report.components.length || journal[0]?.id !== 'component-open' ||
      hash(journal[0].data) !== hash(signature(report)) ||
      journal.at(-1)?.id !== 'component-result' || journal.at(-1)?.data !== hash(report))
    throw new EnvironmentIntegrityError()
  const calls = new Map(report.components.map(c => [c.id, c.calls.values()]))
  if (calls.size !== report.components.length) throw new EnvironmentIntegrityError()
  for (let i = 1; i < journal.length - 1; i += 2) {
    const request = journal[i]
    const response = journal[i+1]
    const n = (i+1)/2
    const data = request.data as { id: string; tool: string }
    const call: ToolCall | undefined = calls.get(data?.id)?.next().value
    if (request.id !== 'component-request-' + n || response?.id !== 'component-response-' + n ||
        !call || (call.sequence !== undefined && call.sequence !== n) || call.tool !== data.tool || hash(call) !== hash(response.data))
      throw new EnvironmentIntegrityError()
  }
  for (const remaining of calls.values()) if (!remaining.next().done) throw new EnvironmentIntegrityError()
  const pending = new Map<number, string>()
  let count = 0
  return events.filter(event => {
    if (event.id.startsWith('component-')) return false
    const match = /^business-(write|rejected)-([1-9][0-9]*)$/.exec(event.id)
    if (!match) return true
    const component = (event.data as { component?: string })?.component
    const id = Number(match[2])
    if (!component || !calls.has(component)) throw new EnvironmentIntegrityError()
    if (match[1] === 'write') {
      if (id !== ++count) throw new EnvironmentIntegrityError()
      pending.set(id, component)
    } else if (pending.get(id) !== component || !pending.delete(id)) throw new EnvironmentIntegrityError()
    return false
  })
}
