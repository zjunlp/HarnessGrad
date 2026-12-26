import { AsyncLocalStorage } from 'node:async_hooks'
import { currentActivity, observe, type Progress } from '../activity.ts'
import type { FieldState } from './types.ts'

const tools = ['probe_locked_script', 'probe_criterion', 'recompute_records', 'read_calculation'] as const
type Tool = typeof tools[number]
function tracked(name: unknown): name is Tool {
  return tools.some(t => t === name)
}

// The public activity gets only a coarse phase. Never log a citation, batch,
// path, argument, generated text, filter match or exception.
const stages = {
  dispatch: '调用校验', access: '验收状态', request: '请求参数', source: '输入选择',
  generate: '生成输入', validate: '输入校验', execute: '隔离执行', read: '记录回读', result: '结果核验',
}
const hints = {
  invalid_arguments: '请按工具定义核对字段、类型及组合。',
  invalid_timeout: '请用有效的正秒数指定 timeout。',
  invalid_files: '请核对 inputs 和 outputs 的相对路径、文本格式及重名问题。',
  inactive_tool: '请先用 tool_search 加载工具。',
  truncated: '请缩短调用内容。',
  unavailable: '请查看 acceptance_state 并核对当前可用范围。',
  changed: '请重新核对当前版本和证据目录。',
  entry: '请按 scriptProbes 中相应版本的入口选择 component 和 path。',
  public_input: '请仅从 scriptProbes.publicInputs 选择，不要同时生成或重放。',
  replay: '请核对 scriptProbes.batches。复用时不要修改输入、参数或时限。',
  records: '请核对可用答卷、封存回执及所选判项。',
  invalid_read: '请核对当前目录中的编号及回读参数。',
  sandbox: '离线环境不可用，请确认隔离配置后再试。',
  timeout: '本次计算超时，请缩小规模。',
  execution: '请检查 Python 代码和资源使用。',
  encoding: '请输出完整的 UTF-8 文本。',
  output_limit: '输出已截断，请减少输出。',
  empty: '请用 print 输出所需数据。',
  json: '请只输出一个非空 JSON 数组，字段名不能重复。',
  variants: '请核对各项的名称、字段、文件路径和参数要求。',
  input: '请使用工具允许的独立输入。',
  interrupted: '调用中断。请先核对已有记录，未取得结果的部分不能当作已完成。',
  failed: '操作未完成，请核对现有记录。',
}
type Stage = keyof typeof stages
type Reason = keyof typeof hints
export type ToolDiagnostic = { at: number; operationId: string; tool: Tool; stage: Stage; kind: Reason }

// Each call has its own progress. The nested generator in probe_criterion
// updates its parent's progress. Never infer a cause from reply text.
type ProgressMark = { stage: Stage; reason?: Reason }
const progress = new AsyncLocalStorage<ProgressMark>()

export function probeStage(stage: Stage, reason?: Reason) {
  const call = progress.getStore()
  if (call) {
    call.stage = stage
    call.reason = reason
  }
}

export function probeFailure(reason: Reason) {
  const call = progress.getStore()
  if (call) call.reason = reason
  return hints[reason]
}

export function reviewerDiagnostics(field: FieldState, log: Progress, signal: AbortSignal, current: () => boolean) {
  function save(tool: Tool, stage: Stage, reason: Reason) {
    const operationId = currentActivity()?.operationId
    if (!current() || !operationId) return
    const rows = (field.toolDiagnostics ??= [])
    if (!Array.isArray(rows)) return
    rows.push({ at: Date.now(), operationId, tool, stage, kind: reason })
  }
  function recent() {
    // Rebuild from closed vocabularies, including on resume. Never forward
    // the raw stored row to the model.
    const rows = field.toolDiagnostics
    if (!Array.isArray(rows) || !rows.length) return
    const grouped = new Map<string, { index: number; count: number; tool: Tool; stage: Stage; reason: Reason; hint: string }>()
    rows.forEach((row, i) => {
      if (!row || !tracked(row.tool) || typeof row.stage !== 'string' || !Object.hasOwn(stages, row.stage) ||
          typeof row.kind !== 'string' || !Object.hasOwn(hints, row.kind)) return
      const { tool, stage, kind: reason } = row
      const key = [tool, stage, reason].join('/')
      const count = (grouped.get(key)?.count ?? 0) + 1
      grouped.set(key, { index: i + 1, count, tool, stage, reason, hint: hints[reason] })
    })
    return [...grouped.values()].sort((a, b) => a.index - b.index)
  }
  function rejected(hint: string) {
    const { tool, toolFailure } = currentActivity() ?? {}
    if (!tracked(tool)) return log('验收工具 ' + hint)
    const reason = toolFailure === 'invalid_arguments' || toolFailure === 'inactive_tool' || toolFailure === 'truncated'
      ? toolFailure : 'failed'
    save(tool, 'dispatch', reason)
    log('验收工具 ' + tool + '（需处理）' + stages.dispatch)
  }
  function run(tool: string, action: () => Promise<unknown>) {
    // A saved computation may itself have failed. Reading it back succeeded.
    const invoke = (notify: Progress) => observe(notify, { work: 'acceptance', tool }, '验收工具 ' + tool, action,
      value => !!value && typeof value === 'object' && 'error' in value && !!value.error &&
        !(tool === 'read_calculation' && 'index' in value))
    if (!tracked(tool)) return invoke(log)
    const call: ProgressMark = { stage: 'request', reason: 'invalid_arguments' }
    return progress.run(call, () => invoke((text, trace) => {
      if (trace?.state === 'rejected' || trace?.state === 'failed') {
        const reason = signal.aborted ? 'interrupted' : trace.state === 'failed' ? 'failed' : call.reason ?? 'unavailable'
        save(tool, call.stage, reason)
        text += stages[call.stage]
      }
      log(text, trace)
    }))
  }
  return { recent, rejected, run }
}
