import { createHash } from 'node:crypto'
import type { Skill } from '../contract.ts'
import { mcpServerId, piDigestLength, piToolNameLimit, piToolPrefixLength } from './mcp-id.ts'
import type { RecordMcp } from './mcp-usage.ts'

export function piMcpServers(skills: Skill[]) {
  return skills.filter((skill) => skill.kind === 'mcp').map((skill) => mcpServerId(skill.name, 'pi'))
}

export function piMcpTool(name: string, skills: Skill[]) {
  if (!/^mcp__[A-Za-z0-9_]+$/.test(name) || name.length > piToolNameLimit) return
  for (const skill of skills) {
    if (skill.kind !== 'mcp') continue
    const prefix = 'mcp__' + mcpServerId(skill.name, 'pi') + '__'
    if (name.startsWith(prefix) && name.length > prefix.length)
      return { component: skill.name, entry: name.slice(prefix.length) }
  }
}

// Pi reports the original server and tool in its own result details. Long
// names and names that collide after sanitization have a SHA-256 suffix.
function matches(name: string, server: string, tool: string) {
  const plain = ('mcp__' + server + '__' + tool).replace(/[^A-Za-z0-9_]/g, '_')
  if (name === plain) return true
  const hash = createHash('sha256').update(server + '\0' + tool).digest('hex').slice(0, piDigestLength)
  return name === plain.slice(0, piToolPrefixLength) + '_' + hash
}

export type PiToolResult = {
  details?: { server?: string; tool?: string }
  structuredContent?: { exit_code?: number; isError?: boolean }
  isError?: boolean
}

export function recordPiMcp(
  name: string, result: PiToolResult | undefined, isError: boolean | undefined, skills: Skill[], record: RecordMcp,
) {
  const advertised = piMcpTool(name, skills)
  if (!advertised) return
  const { server, tool } = result?.details ?? {}
  const confirmed = server === mcpServerId(advertised.component, 'pi') &&
    typeof tool === 'string' && !!tool && matches(name, server, tool)
  // A closed transport can report an error without details. Never credit
  // success based solely on the model-supplied function name.
  const failed = isError || result?.isError || result?.structuredContent?.isError
  const status = failed ? 'failed' : confirmed && isError === false ? 'succeeded' : 'unknown'
  record(name, status, confirmed ? tool : undefined)
}
