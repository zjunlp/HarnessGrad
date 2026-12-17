import { createHash } from 'node:crypto'
import type { Harness } from './harness.ts'

// Pi keeps the beginning of the function name and appends "_" and a digest
// if the complete identifier would exceed the native tool-name limit.
export const piToolNameLimit = 64
export const piDigestLength = 8
export const piToolPrefixLength = piToolNameLimit - 1 - piDigestLength
const piServerLimit = piToolPrefixLength - 'mcp__'.length - '__'.length

export function mcpServerId(name: string, harness: Harness = 'codex') {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) throw new Error('MCP 服务名称无效。')
  // OpenCode joins the server and tool with a single underscore. Retain
  // hyphens there so that "rates" and "rates-us" cannot share a prefix.
  const id = 'hg_' + (harness === 'opencode' ? name : name.replaceAll('-', '_'))
  // Pi must retain mcp__<id>__ after tool shortening. DSH independently
  // restricts the serverName field to 32 characters.
  const limit = harness === 'pi' ? piServerLimit : harness === 'deepseek-harness' ? 32 : undefined
  if (limit && id.length > limit)
    return 'hg_' + createHash('sha256').update(name).digest('hex').slice(0, limit - 'hg_'.length)
  return id
}
