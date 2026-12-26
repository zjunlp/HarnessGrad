import type { Answer, Skill } from '../../contract.ts'
import { isGenericCommandLabel, scriptKind } from '../command-label.ts'
import { traceGaps, type TraceGap, type TrialCall } from '../diagnosis-contract.ts'
import { isHarness, type Harness } from '../harness.ts'
import type { Execution } from '../project-contract.ts'

type Invocation = NonNullable<Answer['executions']>[number]
type Gap = TraceGap | 'unspecified' | 'unknown_kind' | 'unknown_status' | 'missing_start' | 'invalid_interval' |
  'entry_unverified' | 'invocation_mismatch' | 'not_recorded' | 'reused' | 'invalid_trace' | 'interrupted'
type Event = {
  kind: TrialCall['kind']
  status: TrialCall['status']
  observedMs?: number
  program?: string
  component?: string
  entry?: string
  gaps?: Gap[]
}

const kinds = new Set<TrialCall['kind']>(['shell', 'python', 'node', 'mcp', 'read', 'write', 'edit', 'skill', 'patch'])
const reasons = new Map<string, TraceGap>(
  (Object.keys(traceGaps) as TraceGap[]).map(key => [traceGaps[key], key]),
)

// Only an exact entry from the installed component can be named. Never
// derive identity from a read, a command fragment, a filename or tool output.
function installed({ kind, component, entry, status }: Invocation, skills: Skill[]) {
  if (typeof component !== 'string' || !/^[a-z0-9-]+$/.test(component) || typeof entry !== 'string' ||
      !['succeeded', 'failed', 'unknown'].includes(status)) return false
  const skill = skills.find(s => s.name === component)
  if (!skill) return false
  if (kind === 'mcp') return skill.kind === 'mcp' && /^[a-zA-Z0-9_.-]+$/.test(entry)
  return (kind === 'python' || kind === 'node') && Object.hasOwn(skill.files ?? {}, entry) &&
    scriptKind(kind === 'python' ? 'python3' : 'node', entry) === kind
}

function instant(n: unknown): n is number {
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0
}

// Called only after the journal identity, answer digest and sealed workspace
// have all been checked. Times are adapter event intervals, not CPU time.
// Neither a failed capture nor a missing start is a zero-duration action.
export function observedTools(
  ticket: Pick<Execution, 'status' | 'reusedFrom' | 'trace' | 'at' | 'endedAt'>,
  answer: Pick<Answer, 'executions' | 'durationMs'>, skills: Skill[], harness: Harness,
) {
  const calls: Event[] = []
  const reused = ticket.status === 'reused' || !!ticket.reusedFrom
  const unavailable = (...gaps: Gap[]) => ({ capture: 'unavailable', calls, gaps, timeSource: reused ? 'reused' : 'measured' })
  if (!isHarness(harness) || (ticket.status !== 'completed' && ticket.status !== 'reused')) return unavailable('invalid_trace')
  const trace = ticket.trace
  if (trace && (trace.source !== harness || !Array.isArray(trace.calls))) return unavailable('invalid_trace')
  if (trace?.interruption) return unavailable('interrupted')
  // Never expose raw gap text from a journal, even for an otherwise valid
  // receipt. The event and its missing details are independent observations.
  const gaps = new Set<Gap>()
  if (Array.isArray(trace?.gaps)) for (const message of trace.gaps) gaps.add(reasons.get(message) ?? 'unspecified')
  if (trace?.capture === 'unavailable') return gaps.size ? unavailable(...gaps) : unavailable('not_recorded')
  if (trace && trace.capture !== 'complete' && trace.capture !== 'partial') return unavailable('invalid_trace')

  const entries = (answer.executions ?? []).filter(item => installed(item, skills))
  if (reused || !trace) {
    // The bound answer can establish terminal calls even if its event stream
    // is absent. In particular, a reuse ticket does not measure a fresh run.
    for (const { kind, status, component, entry } of entries) calls.push({ kind, status, component, entry })
    return { ...unavailable(reused ? 'reused' : 'not_recorded'), basis: 'answer' }
  }

  const difference = new Map<string, number>()
  const identity = (event: TrialCall | Invocation) =>
    JSON.stringify([event.kind, event.component, event.entry, event.status])
  for (const entry of entries) {
    const key = identity(entry)
    difference.set(key, (difference.get(key) ?? 0) + 1)
  }
  // Two timings for only one attested invocation cannot identify which one
  // belongs to that invocation. Check multiplicity before exposing any name.
  for (const event of trace.calls) {
    if (event?.kind !== 'python' && event?.kind !== 'node' && event?.kind !== 'mcp') continue
    const key = identity(event)
    difference.set(key, (difference.get(key) ?? 0) - 1)
  }
  if ([...difference.values()].some(count => count !== 0)) gaps.add('invocation_mismatch')
  for (const event of trace.calls) {
    if (!kinds.has(event?.kind)) {
      gaps.add('unknown_kind')
      continue
    }
    const { kind, startedAt, endedAt } = event
    const terminal = instant(endedAt) && instant(ticket.at) && instant(ticket.endedAt) &&
      endedAt >= ticket.at && endedAt <= ticket.endedAt
    const status = terminal && (event.status === 'succeeded' || event.status === 'failed') ? event.status : 'unknown'
    const call: Event = { kind, status }
    const missing = new Set<Gap>()
    if (Array.isArray(event.gaps)) for (const key of event.gaps)
      missing.add(typeof key === 'string' && Object.hasOwn(traceGaps, key) ? key : 'unspecified')
    if (terminal && instant(startedAt) && startedAt >= ticket.at && endedAt >= startedAt &&
        endedAt - startedAt <= answer.durationMs) call.observedMs = endedAt - startedAt
    if (call.observedMs === undefined) {
      if (startedAt === undefined) missing.add('missing_start')
      if (endedAt === undefined) missing.add('missing_end')
      if (endedAt !== undefined && (!terminal || startedAt !== undefined))
        missing.add('invalid_interval')
    }
    if (status === 'unknown') missing.add('unknown_status')
    if (kind === 'shell' && event.command && isGenericCommandLabel(event.command) && event.command !== 'shell')
      call.program = event.command
    if (kind === 'python' || kind === 'node' || kind === 'mcp') {
      if (terminal && difference.get(identity(event)) === 0) {
        call.component = event.component
        call.entry = event.entry
      } else {
        missing.add('entry_unverified')
        if (kind !== 'mcp') call.kind = 'shell'
      }
    }
    if (missing.size) {
      call.gaps = [...missing]
      for (const reason of missing) gaps.add(reason)
    }
    calls.push(call)
  }
  if (trace.capture === 'partial' && !gaps.size) gaps.add('unspecified')
  return { basis: 'events', timeSource: 'measured', capture: gaps.size ? 'partial' : 'complete', calls,
    ...(gaps.size && { gaps: [...gaps] }) }
}
