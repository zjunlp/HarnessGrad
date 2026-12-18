import type { PlannerRequest } from './planner.ts'
import { jobKind } from './planner-tools.ts'

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i

type Preparation = { firstKeptEntryId: string; tokensBefore: number }
type Api = { on: (type: string, callback: (event: { preparation: Preparation }) => unknown) => void }

// Pi chooses the cut point and retains recent turns. Summaries use approved
// inputs and typed progress markers only. The host checks permissions again on read.
export function plannerCompaction(request: Pick<PlannerRequest, 'tools' | 'prompt' | 'checkpoint' | 'finish'>) {
  const completed = new Map<string, number>()
  const latest = new Map<string, Record<string, unknown>>()
  const supplements = new Map<string, string>()
  const tools = new Set(request.tools.map(t => t.name))
  const trials = request.finish === 'finish' && tools.has('inspect_trial_job')
  const research = tools.has('list_research_jobs')
  const history = tools.has('read_session_history')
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
      if (typeof value.resultRef === 'string' && uuid.test(value.resultRef)) progress.resultRef = value.resultRef
      const kind = tools.has(name) && jobKind(name)
      if (trials && (kind === 'trial' || name === 'inspect_trial_execution' || name === 'diagnose_trial') &&
          typeof value.execution === 'string' && uuid.test(value.execution)) progress.execution = value.execution
      const job = value.job as { id?: unknown; status?: unknown } | undefined
      if (typeof job?.id === 'string' && typeof job.status === 'string') {
        const { id, status } = job
        if (trials && kind === 'trial' && uuid.test(id) &&
            ['running', 'completed', 'failed', 'cancelled', 'interrupted'].includes(status))
          progress.job = { id, status }
        const owned = request.finish === 'finish' ? uuid.test(id) :
          request.finish === 'submit_assessment' && id.startsWith('ace-') && uuid.test(id.slice(4))
        if (research && kind === 'research' && owned && ['running', 'done', 'error', 'cancelled'].includes(status))
          progress.job = { id, status }
      }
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
              (history ? '用 read_session_history 获取索引，可按 tool 和 find 筛选，按序号取回原结果。' : '') +
              (trials ? '作业状态为历史观察。用 inspect_trial_job 按 id 刷新试用进度，避免重复派发。' : '') +
              (research ? '用 list_research_jobs 刷新研究进度。' : ''),
          }),
        },
      }))
    },
  }
}
