import type { PlannerRequest } from './planner.ts'

type Preparation = { firstKeptEntryId: string; tokensBefore: number }
type Api = { on: (type: string, callback: (event: { preparation: Preparation }) => unknown) => void }

// Pi chooses the cut point and retains recent turns. Summaries use approved
// inputs and typed progress markers only. The host checks permissions again on read.
export function plannerCompaction(request: PlannerRequest) {
  const completed = new Map<string, number>()
  const latest = new Map<string, Record<string, unknown>>()
  const supplements = new Map<string, string>()
  const history = request.tools.some((t) => t.name === 'read_session_history')
  return {
    completed(name: string, result: unknown) {
      if (name === 'read_session_history' || name === 'read_tool_result') return
      completed.set(name, (completed.get(name) ?? 0) + 1)
      latest.delete(name)
      if (!result || typeof result !== 'object') return
      const value = result as Record<string, unknown>
      const progress: Record<string, unknown> = {}
      // Retain identifiers and outcomes, never copy evidence or error text
      // into a summary that would bypass the host's retrieval checks.
      if (value.error) progress.failed = true
      if (Number.isSafeInteger(value.candidate)) progress.candidate = value.candidate
      if (typeof value.planId === 'string' && /^[PV]\d+$/.test(value.planId)) progress.planId = value.planId
      if (typeof value.resultRef === 'string' && /^[a-f0-9-]{36}$/.test(value.resultRef))
        progress.resultRef = value.resultRef
      const verdict = value.verdict as { status?: unknown } | undefined
      if (typeof verdict?.status === 'string' && ['pass', 'fail', 'uncertain'].includes(verdict.status))
        progress.verdict = verdict.status
      if (Array.isArray(value.remainingConditions)) progress.remainingConditions = value.remainingConditions.length
      if (Object.keys(progress).length) latest.set(name, progress)
    },
    delivered(id: string, text: string) {
      supplements.set(id, text)
    },
    extension(api: Api) {
      api.on('session_before_compact', ({ preparation: { firstKeptEntryId, tokensBefore } }) => ({
        compaction: {
          firstKeptEntryId,
          tokensBefore,
          summary: JSON.stringify({
            task: JSON.parse(request.prompt),
            checkpoint: request.checkpoint,
            supplements: [...supplements.values()],
            returnedToolCalls: Object.fromEntries(completed),
            latestResults: Object.fromEntries(latest),
            instructions: '次数只代表已返回，不能证明任务成功。请检查当前状态，避免重复执行。' +
              (history ? '用 read_session_history({}) 获取索引，按序号取回原结果。' : ''),
          }),
        },
      }))
    },
  }
}
