import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Skill } from '../contract.ts'
import { localMcpConfig, mcpServerId } from './mcp.ts'

// OpenCode flattens a local server and its tool into one function name.
// Retaining hyphens in the server ID keeps the underscore boundary exact.
export function openCodeMcpServers(skills: Skill[]) {
  return skills.filter(skill => skill.kind === 'mcp').map(({ name }) => ({
    component: name, prefix: mcpServerId(name, 'opencode') + '_',
  }))
}

export function openCodeMcpTool(name: string, skills: Skill[]) {
  if (typeof name !== 'string' || !name.startsWith('hg_')) return
  const server = openCodeMcpServers(skills).find(({ prefix }) => name.startsWith(prefix))
  if (!server) return
  const entry = name.slice(server.prefix.length)
  if (/^[a-zA-Z0-9_-]+$/.test(entry)) return { component: server.component, entry }
}

// Use an explicit read-only config outside /work. Project discovery remains
// disabled, and the command arrays do not have to fit in one environment variable.
export async function openCodeMcpSettings(root: string, skills: Skill[], installed?: string) {
  const path = installed ?? join(root, 'opencode-mcp.json')
  if (!installed) {
    const config = localMcpConfig(skills, 'opencode')
    if (!config) return []
    await writeFile(path, config, { flag: 'wx', mode: 0o400 })
  }
  return ['--ro-bind', path, '/run/opencode-mcp.json', '--setenv', 'OPENCODE_CONFIG', '/run/opencode-mcp.json']
}
