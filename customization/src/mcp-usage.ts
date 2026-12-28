import type { Answer, Skill } from '../contract.ts'
import type { ActorInput } from './actor.ts'
import { privateContent } from './planner-data.ts'

type Tool = { component: string; entry: string }
type Status = NonNullable<Answer['executions']>[number]['status']
export type RecordMcp = (toolName: string, status: Status, originalEntry?: string) => void

// A tool in a CLI's catalog only establishes availability. A read of SKILL.md,
// the server's Python file, or a name invented by the model isn't a call.
export function mcpUsage(skills: Skill[], input: ActorInput) {
  const services = new Set(skills.filter((s) => s.kind === 'mcp').map((s) => s.name))
  const announced = new Set<string>()
  const tools = new Map<string, Tool>()
  const pending = new Set(services)
  const valid = (name: string) => typeof name === 'string' && /^[a-zA-Z0-9_.-]+$/.test(name) &&
    !privateContent(name, input.model.apiKey)
  return {
    advertise(name: string, tool: Tool | undefined) {
      if (!tool || !services.has(tool.component) || !valid(tool.entry) || !valid(tool.component)) return false
      const existing = tools.get(name)
      if (existing && (existing.component !== tool.component || existing.entry !== tool.entry)) return false
      tools.set(name, tool)
      pending.delete(tool.component)
      return true
    },
    missing() {
      if (pending.size) return '未发现已配置的 MCP 服务工具，请检查服务启动和 tools/list。'
    },
    complete(name: string, status: Status, originalEntry?: string) {
      const tool = tools.get(name)
      if (!tool || (originalEntry !== undefined && !valid(originalEntry))) return
      const { component } = tool
      if (status === 'succeeded' && !announced.has(component)) {
        announced.add(component)
        if (!input.signal.aborted) input.onActivity('已成功调用 MCP 服务 ' + component + '。')
      }
      return { kind: 'mcp' as const, component, entry: originalEntry ?? tool.entry, status }
    },
  }
}
