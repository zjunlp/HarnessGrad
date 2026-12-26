import type { Skill } from '../contract.ts'
import { mcpPaths } from './harness.ts'
import { mcpServerId } from './mcp-id.ts'
import type { RecordMcp } from './mcp-usage.ts'

export function deepseekLaunchGuide() {
  const path = mcpPaths('deepseek-harness').project
  return 'DeepSeek Harness 不会自动加载这个补丁。请在受信任的项目根目录运行 `dsh --profile headless --patch ' +
    path + ' "你的任务"`，每次启动都需指定补丁。核对服务和工具列表，启动成功并不保证服务可用。'
}

export function deepseekMcpServers(skills: Skill[]) {
  return skills.filter(skill => skill.kind === 'mcp').map(({ name }) => ({
    component: name, prefix: 'mcp__' + mcpServerId(name, 'deepseek-harness') + '__',
  }))
}

// DSH reports the public tool name only. Its suffix can be normalized or
// shortened with a 12-hex hash, so never claim to have recovered a raw name.
export function deepseekMcpTool(name: string, skills: Skill[]) {
  if (typeof name !== 'string' || name.length > 64 || !/^mcp__[A-Za-z0-9_-]+$/.test(name)) return
  const server = deepseekMcpServers(skills).find(({ prefix }) => name.startsWith(prefix))
  if (server && name.length > server.prefix.length)
    return { component: server.component, entry: name.slice(server.prefix.length) }
}

export function recordDeepseekMcp(
  name: string, status: 'completed' | 'error' | undefined, skills: Skill[], record: RecordMcp,
) {
  if (deepseekMcpTool(name, skills))
    record(name, status === 'completed' ? 'succeeded' : status === 'error' ? 'failed' : 'unknown')
}
