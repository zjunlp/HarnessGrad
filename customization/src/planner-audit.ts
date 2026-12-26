import type { ActivityTrace } from '../contract.ts'
import type { PlannerRequest } from './planner.ts'
import { scriptHint } from './planner-codemode.ts'
import { rejectionHint } from './tool-rejection.ts'

export type PiResult = {
  toolName: string
  isError: boolean
  durationMs?: number
  content: { type: string; text: string }[]
  details?: { loaded?: unknown; calls?: unknown; fullOutputPath?: unknown }
}

export type ToolAudit = {
  kind: 'audit'
  name?: string
  failure?: ActivityTrace['toolFailure']
  durationMs?: number
  loadedTools?: string[]
  hint?: string
}

// The beforeTool hook runs after lookup and argument validation. Only a
// dispatched call has a measured duration (including 0 ms).
// Do not forward Pi's raw name, call ID, details, code, arguments or error.
export function toolAudit(
  item: PiResult,
  tools: PlannerRequest['tools'],
  registered: string[],
  active: Set<string>,
  truncated: boolean,
): ToolAudit | undefined {
  const name = registered.find(n => n === item.toolName)
  const custom = tools.find(t => t.name === name)
  if (!item.isError) {
    // Custom tools already have domain receipts or a workspace activity.
    if (!name || custom || item.durationMs === undefined) return
    const loaded = item.details?.loaded
    const loadedTools = name === 'tool_search' && Array.isArray(loaded)
      ? tools.filter(t => loaded.includes(t.name)).map(t => t.name) : undefined
    return { kind: 'audit', name, durationMs: item.durationMs, loadedTools }
  }
  const failure = !name ? 'unknown_tool'
    : truncated ? 'truncated'
    : item.durationMs !== undefined ? 'execution'
    : !active.has(name) ? 'inactive_tool' : 'invalid_arguments'
  const hint = !name ? rejectionHint(undefined, '')
    : failure === 'truncated' ? name + ' 未执行，模型回复超过长度上限。'
    : failure === 'execution' && name === 'codemode' ? scriptHint(item, tools, active)
    : failure === 'execution' ? name + ' 执行失败，请检查调用内容。'
    : failure === 'inactive_tool' ? name + ' 尚未启用，请先用 tool_search 加载。'
    : name === 'codemode' ? 'codemode 未执行。请把 JavaScript 源码放进字符串字段 code，或直接调用需要的工具。'
    : custom ? rejectionHint(custom, item.content[0]?.text ?? '')
    : name + ' 未执行，请按工具定义检查参数格式。'
  return { kind: 'audit', name, failure, hint, durationMs: item.durationMs }
}
