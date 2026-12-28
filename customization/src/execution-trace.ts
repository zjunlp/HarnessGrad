import type { Answer, Skill } from '../contract.ts'
import type { ActorInput } from './actor.ts'
import { usageMeter } from './actor-stream.ts'
import { commandStatus, scriptExecution } from './command-label.ts'
import { traceGaps, type ExecutionTrace, type TraceGap, type TrialCall } from './diagnosis-contract.ts'
import { mcpUsage } from './mcp-usage.ts'
import { securityCleanText } from './knowledge-filter.ts'
import { privateContent } from './planner-data.ts'

// The structured failure label only names a recognized exception. Public
// executions may also supply a separately checked diagnostic excerpt.
const exceptions = new Set([
  'ZoneInfoNotFoundError', 'ModuleNotFoundError', 'ImportError', 'FileNotFoundError',
  'PermissionError', 'UnicodeDecodeError', 'UnicodeEncodeError', 'JSONDecodeError',
  'ValueError', 'AttributeError', 'NameError', 'KeyError', 'IndexError', 'TypeError',
  'SyntaxError', 'IndentationError', 'AssertionError', 'TimeoutError', 'MemoryError',
  'RuntimeError', 'OSError', 'ReferenceError', 'RangeError', 'ERR_MODULE_NOT_FOUND',
  'MODULE_NOT_FOUND', 'ENOENT', 'EACCES', 'EROFS', 'ENOSPC',
])

const maxExcerptChars = 1500

function sanitizeExcerpt(raw: string, apiKey?: string): string | undefined {
  const trimmed = raw.trim()
  if (!trimmed || privateContent(trimmed, apiKey) || !securityCleanText(trimmed, apiKey)) return
  const clipped = trimmed.slice(-maxExcerptChars).replace(/^[\udc00-\udfff]/, '')
  if (privateContent(clipped, apiKey) || !securityCleanText(clipped, apiKey)) return
  return clipped
}

function failureEvidence(call: TrialCall, output: unknown, skills: Skill[], apiKey?: string, captureExcerpt = false) {
  if (typeof output !== 'string' || call.status !== 'failed') return
  if (captureExcerpt) {
    const excerpt = sanitizeExcerpt(output, apiKey)
    if (excerpt) call.outputExcerpt = excerpt
  }
  const source = call.entry && skills.find(s => s.name === call.component)?.files?.[call.entry]
  const lines = source ? source.split('\n').length : 0
  const installed = '/work/.agents/skills/' + call.component + '/' + call.entry
  for (const line of output.split('\n')) {
    const name = /^\s*code: ['"]([A-Z_]+)['"]/.exec(line)?.[1]
      ?? /^\s*(?:[\w.]+\.)?([A-Za-z_]+)(?::|\s*$)/.exec(line)?.[1]
    if (name && exceptions.has(name)) call.issue = name
    if (!source) continue
    const frame = /^\s*File "([^"]+)", line (\d+)\b/.exec(line)
      ?? /^\s*(?:at .*?\(?)?(?:file:\/\/)?(\/work\/[^:]+):(\d+)\b/.exec(line)
    if (frame?.[1] === installed) {
      const n = Number(frame[2])
      if (n > 0 && n <= lines) call.line = n
    }
  }
  if (call.issue) return
  if (/\bcommand not found\b/i.test(output)) call.issue = 'command not found'
  else if (/\bpermission denied\b/i.test(output)) call.issue = 'permission denied'
  else if (/\bread-only file system\b/i.test(output)) call.issue = 'read-only file system'
  else if (/\bno such file or directory\b/i.test(output)) call.issue = 'no such file or directory'
  else if (/\btimed out\b/i.test(output)) call.issue = 'timeout'
}

type Execution = NonNullable<Answer['executions']>[number]
type ShellEvent = {
  command: string
  exitCode: number | null
  failed?: boolean
  cwd: TrialCall['cwd']
  relative?: string
}
type LocalTool = 'read' | 'write' | 'edit' | 'skill' | 'patch'

export function localTool(value: unknown): value is LocalTool {
  return value === 'read' || value === 'write' || value === 'edit' || value === 'skill' || value === 'patch'
}

// An attempt has one recorder. The legacy scoring evidence is projected in
// completion order. Diagnostic IDs instead preserve the first observed event.
export function executionRecorder(source: ExecutionTrace['source'], input: ActorInput, skills: Skill[]) {
  const meter = usageMeter(source, input.model.wireApi)
  const reads = new Set<string>()
  const mcp = mcpUsage(skills, input)
  const projectCommands = new Map<string, boolean>()
  const calls: TrialCall[] = []
  const open = new Map<string, TrialCall>()
  const finished = new Set<string>()
  const gaps = new Set<string>()
  const completed: (Execution | { call: TrialCall; relative?: string })[] = []
  let stderrBuffer = ''
  function stderr(chunk: string | Buffer) {
    const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
    if (!text) return
    stderrBuffer += text
    if (stderrBuffer.length > maxExcerptChars * 2) stderrBuffer = stderrBuffer.slice(-maxExcerptChars * 2)
  }
  function gap(reason: TraceGap = 'unparsed_event', key?: string) {
    gaps.add(traceGaps[reason])
    const call = key && open.get(key)
    if (call && !call.gaps?.includes(reason)) (call.gaps ??= []).push(reason)
  }
  function create(kind: TrialCall['kind']) {
    const call: TrialCall = { id: calls.length + 1, kind, status: 'unknown' }
    calls.push(call)
    return call
  }
  function start(key: string, kind: TrialCall['kind'], label?: string) {
    if (!key || open.has(key)) return gap()
    finished.delete(key)
    const call = create(kind)
    call.startedAt = Date.now()
    if (label) call.command = label
    open.set(key, call)
  }
  function finish(key: string, kind: TrialCall['kind'], status: TrialCall['status']) {
    // A repeated terminal event is not another call. A new start can reuse
    // the same native ID later in this attempt.
    if (key && finished.has(key)) return gap('unmatched_result')
    if (key) finished.add(key)
    const pending = open.get(key)
    if (pending && pending.kind !== kind) gap()
    const call = pending?.kind === kind ? pending : create(kind)
    open.delete(key)
    call.status = status
    call.endedAt = Date.now()
    return call
  }
  function shell(key: string, event: ShellEvent, output?: unknown) {
    const { command, exitCode, failed = false, relative, cwd } = event
    const call = finish(key, 'shell', commandStatus(exitCode, failed))
    if (!call) return
    Object.assign(call, { command, exitCode, cwd }, scriptExecution(command, exitCode, failed))
    failureEvidence(call, output, skills, input.model.apiKey, input.captureOutputExcerpt)
    completed.push({ call, relative })
    if (!relative) report(command, exitCode)
  }
  function report(command: string, exitCode: number | null) {
    if (!input.signal.aborted && !privateContent(command, input.model.apiKey))
      input.onActivity('已执行 ' + command + (exitCode === null ? '' : '，退出码 ' + exitCode))
  }
  function service(key: string, tool: string, status: TrialCall['status'], entry?: string, output?: unknown) {
    const call = finish(key, 'mcp', 'unknown')
    if (!call) return
    const execution = mcp.complete(tool, status, entry)
    if (!execution) return gap()
    Object.assign(call, execution)
    failureEvidence(call, output, skills, input.model.apiKey, input.captureOutputExcerpt)
    completed.push(execution)
  }
  function local(key: string, tool: LocalTool, status: TrialCall['status'], output?: unknown) {
    const call = finish(key, tool, status)
    if (call) failureEvidence(call, output, skills, input.model.apiKey, input.captureOutputExcerpt)
  }
  // Codex reports working directories later, in relay requests. Never credit
  // a relative operand until the complete history confirms the project root.
  function resolveDirectory(call: TrialCall, relative?: string) {
    if (!relative) return
    if (projectCommands.get(relative)) {
      call.cwd = '/work'
      return
    }
    call.kind = 'shell'
    call.command = call.command!.split(' ')[0]
    delete call.component
    delete call.entry
    delete call.line
  }
  function evidence() {
    const commands: NonNullable<Answer['commands']> = []
    const executions: Execution[] = []
    for (const event of completed) {
      if ('kind' in event) {
        executions.push(event)
        continue
      }
      resolveDirectory(event.call, event.relative)
      const { command, exitCode, kind, component, entry, status } = event.call
      if (event.relative) report(command!, exitCode!)
      commands.push({ command: command!, exitCode: exitCode! })
      if (kind === 'python' || kind === 'node') executions.push({ kind, component: component!, entry: entry!, status })
    }
    const usage = meter.summary()
    return { commands, ...(executions.length && { executions }), ...(usage && { usage }) }
  }
  function publish(started: boolean, complete: boolean) {
    if (!input.onTrace) return
    for (const event of completed) if ('call' in event) resolveDirectory(event.call, event.relative)
    if (!started) gap('request_unobserved')
    else if (!complete) gap('incomplete_turn')
    for (const [key, call] of open) {
      gap('missing_end', key)
      // Preserve the attempted entry for diagnosis. Only terminal events
      // contribute to the separate execution evidence used by grading.
      if (call.command) Object.assign(call, scriptExecution(call.command, null, false))
    }
    const capture = !started ? 'unavailable' : gaps.size ? 'partial' : 'complete'
    const usage = meter.summary()
    const stderrExcerpt = input.captureOutputExcerpt ? sanitizeExcerpt(stderrBuffer, input.model.apiKey) : undefined
    const trace: ExecutionTrace = {
      source, capture, gaps: [...gaps], calls, ...(usage && { usage }),
      ...(!usage && meter.requests && { requests: meter.requests }),
      ...(stderrExcerpt && { stderrExcerpt }),
      reads: skills.map(({ name: component }) => ({
        component,
        status: reads.has(component) ? 'confirmed' : capture === 'complete' ? 'notObserved' : 'unobservable',
      })),
    }
    if (input.signal.aborted)
      trace.interruption = input.signal.reason?.name === 'TimeoutError' ? 'timeout' : 'cancelled'
    if (privateContent(trace, input.model.apiKey)) {
      // Strip only sensitive excerpts first before falling back to full redaction.
      delete trace.stderrExcerpt
      for (const call of trace.calls) {
        if (call.outputExcerpt && privateContent(call.outputExcerpt, input.model.apiKey)) delete call.outputExcerpt
      }
      if (privateContent(trace, input.model.apiKey)) {
        input.onTrace({
          source, capture: 'unavailable', gaps: [traceGaps.withheld], reads: [], calls: [],
          ...(usage ? { usage } : meter.requests ? { requests: meter.requests } : {}),
        })
        return
      }
      if (!trace.gaps.includes(traceGaps.withheld)) trace.gaps.push(traceGaps.withheld)
    }
    input.onTrace(trace)
  }
  return { reads, mcp, meter, projectCommands, start, gap, shell, service, local, stderr, evidence, publish }
}

export type ExecutionRecorder = ReturnType<typeof executionRecorder>
