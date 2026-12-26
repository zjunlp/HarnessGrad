import type { ActivityTrace, Skill } from '../contract.ts'
import type { ExecutionTrace, TrialCall } from './diagnosis-contract.ts'

// Persist a bounded aggregate, never the trace itself. Commands, identifiers,
// filenames, tool arguments, diagnostic text and output are not journal fields.
const kinds = new Set<TrialCall['kind']>(['shell', 'python', 'node', 'mcp', 'read', 'write', 'edit', 'skill', 'patch'])
type Kind = TrialCall['kind'] | 'other'
type Counts = { kind: Kind; succeeded: number; failed: number; unknown: number }

function operations(trace: ExecutionTrace, skills: Skill[]) {
  if (trace.capture !== 'complete' && trace.capture !== 'partial') return
  const tools = new Map<Kind, Counts>()
  for (const call of trace.calls) {
    const kind = kinds.has(call.kind) ? call.kind : 'other'
    const counts = tools.get(kind) ?? { kind, succeeded: 0, failed: 0, unknown: 0 }
    if (call.status === 'succeeded') counts.succeeded++
    else if (call.status === 'failed') counts.failed++
    else counts.unknown++
    tools.set(kind, counts)
  }
  const confirmed = new Set(trace.reads.filter(read => read.status === 'confirmed').map(read => read.component))
  let instructions = 0, resources = 0
  for (const skill of skills) {
    if (skill.kind === 'mcp' || !confirmed.has(skill.name)) continue
    if (skill.kind === 'instruction') instructions++
    else resources++
  }
  return { capture: trace.capture, tools: [...tools.values()], instructions, resources }
}

export function workbenchActivity(skills: Skill[], startedAt: number, checkpoint: (requests: number) => void) {
  let requests = 0
  let summary: ReturnType<typeof operations>
  let activity = '正在准备独立工作目录。'
  return {
    // The host allocates a consecutive index for each relay request. A single
    // request can emit several events, even after a later request has begun.
    onActivity(_text: string, event?: ActivityTrace) {
      const index = event?.request
      if (!index || !Number.isSafeInteger(index) || index < requests) return
      if (index > requests) {
        requests = index
        checkpoint(requests)
      }
      const status = event.state === 'started' ? '等待响应' : event.state === 'receiving' ? '正在接收'
        : event.state === 'failed' ? '请求失败' : '响应已结束，正在处理'
      activity = '答题模型请求 ' + requests + '，' + status
    },
    onTrace(trace: ExecutionTrace) {
      // The recorder publishes one complete snapshot in its finally block,
      // including on cancellation. Never add a replay to an earlier snapshot.
      summary = operations(trace, skills)
    },
    get activity() { return activity },
    finish() {
      return { requests, durationMs: Math.max(0, Date.now() - startedAt), ...summary }
    },
  }
}

// Old rows have no observation. An abrupt shutdown may leave just the relay
// checkpoint. Do not turn either into evidence for zero tool usage.
export function savedActivity(raw: unknown) {
  if (typeof raw !== 'string') return
  const count = (v: number) => Number.isSafeInteger(v) && v >= 0
  try {
    const { requests, durationMs, capture, tools, instructions, resources } = JSON.parse(raw)
    if (!count(requests)) return
    if (!count(durationMs)) return { requests }
    const base = { requests, durationMs }
    if ((capture !== 'complete' && capture !== 'partial') || !Array.isArray(tools) ||
        !count(instructions) || !count(resources) || tools.length > kinds.size + 1) return base
    const checked: Counts[] = []
    for (const { kind, succeeded, failed, unknown } of tools) {
      if ((!kinds.has(kind) && kind !== 'other') || ![succeeded, failed, unknown].every(count)) return base
      checked.push({ kind, succeeded, failed, unknown })
    }
    return { ...base, capture, tools: checked, instructions, resources }
  } catch { return }
}
