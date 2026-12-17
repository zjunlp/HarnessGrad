import type { Answer, Skill } from '../contract.ts'
import type { ActorInput } from './actor.ts'
import { usageMeter } from './actor-stream.ts'
import { scriptExecution } from './command-label.ts'
import type { ExecutionTrace, TrialCall } from './diagnosis-contract.ts'
import { mcpUsage } from './mcp-usage.ts'
import { privateContent } from './planner-data.ts'

// An error line can contain the full input, credentials or instructions.
// Keep only known diagnostic names, never substrings of arbitrary messages.
const exceptions = new Set([
  'ZoneInfoNotFoundError', 'ModuleNotFoundError', 'ImportError', 'FileNotFoundError',
  'PermissionError', 'UnicodeDecodeError', 'UnicodeEncodeError', 'JSONDecodeError',
  'ValueError', 'AttributeError', 'NameError', 'KeyError', 'IndexError', 'TypeError',
  'SyntaxError', 'IndentationError', 'AssertionError', 'TimeoutError', 'MemoryError',
  'RuntimeError', 'OSError', 'ReferenceError', 'RangeError', 'ERR_MODULE_NOT_FOUND',
  'MODULE_NOT_FOUND', 'ENOENT', 'EACCES', 'EROFS', 'ENOSPC',
])

function failureEvidence(call: TrialCall, output: unknown, skills: Skill[]) {
  if (typeof output !== 'string' || call.status !== 'failed') return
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
  const mcp = mcpUsage(skills, reads, input)
  const projectCommands = new Map<string, boolean>()
  const calls: TrialCall[] = []
  const open = new Map<string, TrialCall>()
  const gaps = new Set<string>()
  const completed: (Execution | { call: TrialCall; relative?: string })[] = []
  function gap() {
    gaps.add('无法解析或关联部分底座事件。')
  }
  function create(kind: TrialCall['kind']) {
    const call: TrialCall = { id: calls.length + 1, kind, status: 'unknown' }
    calls.push(call)
    return call
  }
  function start(key: string, kind: TrialCall['kind'], label?: string) {
    if (!key || open.has(key)) return gap()
    const call = create(kind)
    call.startedAt = Date.now()
    if (label) call.command = label
    open.set(key, call)
  }
  function finish(key: string, kind: TrialCall['kind'], status: TrialCall['status']) {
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
    const status = failed ? 'failed' : exitCode === null ? 'unknown' : exitCode === 0 ? 'succeeded' : 'failed'
    const call = finish(key, 'shell', status)
    Object.assign(call, { command, exitCode, cwd }, scriptExecution(command, exitCode, failed))
    failureEvidence(call, output, skills)
    completed.push({ call, relative })
    if (!relative) report(command, exitCode)
  }
  function report(command: string, exitCode: number | null) {
    if (!input.signal.aborted && !privateContent(command, input.model.apiKey))
      input.onActivity('已执行 ' + command + (exitCode === null ? '' : '，退出码 ' + exitCode))
  }
  function service(key: string, tool: string, status: TrialCall['status'], entry?: string, output?: unknown) {
    const execution = mcp.complete(tool, status, entry)
    const call = finish(key, 'mcp', execution?.status ?? 'unknown')
    if (!execution) return gap()
    Object.assign(call, execution)
    failureEvidence(call, output, skills)
    completed.push(execution)
  }
  function local(key: string, tool: LocalTool, status: TrialCall['status'], output?: unknown) {
    failureEvidence(finish(key, tool, status), output, skills)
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
    if (!started) gaps.add('未观察到底座请求。')
    else if (!complete) gaps.add('未确认完整的答题过程。')
    if (open.size) gaps.add('部分工具只有开始事件，未收到结束事件。')
    for (const call of open.values()) {
      // Preserve the attempted entry for diagnosis. Only terminal events
      // contribute to the separate execution evidence used by grading.
      if (call.command) Object.assign(call, scriptExecution(call.command, null, false))
    }
    const capture = !started ? 'unavailable' : gaps.size ? 'partial' : 'complete'
    const usage = meter.summary()
    const trace: ExecutionTrace = {
      source, capture, gaps: [...gaps], calls, ...(usage && { usage }),
      reads: skills.filter(s => s.kind !== 'mcp').map(({ name: component }) => ({
        component,
        status: reads.has(component) ? 'confirmed' : capture === 'complete' ? 'notObserved' : 'unobservable',
      })),
    }
    if (input.signal.aborted)
      trace.interruption = input.signal.reason?.name === 'TimeoutError' ? 'timeout' : 'cancelled'
    if (privateContent(trace, input.model.apiKey)) {
      input.onTrace({ source, capture: 'unavailable', gaps: ['执行记录包含敏感信息，已隔离。'], reads: [], calls: [] })
      return
    }
    input.onTrace(trace)
  }
  return { reads, mcp, meter, projectCommands, start, gap, shell, service, local, evidence, publish }
}

export type ExecutionRecorder = ReturnType<typeof executionRecorder>
