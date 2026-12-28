import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs'
import { basename, join } from 'node:path'
import type { Skill } from '../contract.ts'
import { validateComponent, validateStoredComponent } from './components.ts'
import { mcpPaths, type Harness } from './harness.ts'
import { mcpServerId } from './mcp-id.ts'
import { pythonIsolation } from './python-isolation.ts'

export { mcpServerId } from './mcp-id.ts'
export { mcpPaths } from './harness.ts'

type Service = { id: string; command: string; args: string[] }
type Project = '/work' | '/project'

// Permit sibling helper imports only after installing the process policy.
const launcher = pythonIsolation + [
  '', 'import os, runpy, sys', 'sys.argv.pop(0)',
  'sys.path.append(os.path.dirname(sys.argv[0]))',
  'runpy.run_path(sys.argv[0], run_name="__main__")',
].join('\n')

function libraries(local: boolean) {
  // Exported setup must work across Python minor releases. For the controlled
  // actor we know the exact interpreter and can expose a smaller runtime.
  if (!local) return ['--ro-bind', '/usr/lib', '/usr/lib']
  const name = basename(realpathSync('/usr/bin/python3'))
  if (!/^python3\.\d+$/.test(name)) throw new Error('无法确认 MCP 隔离环境的 Python 版本。')
  const stdlib = '/usr/lib/' + name
  const shared = '/usr/lib/' + (process.arch === 'arm64' ? 'aarch64' : 'x86_64') + '-linux-gnu'
  const mounts = ['--ro-bind', stdlib, stdlib, '--ro-bind', shared, shared]
  for (const path of [stdlib + '/site-packages', stdlib + '/dist-packages']) {
    if (existsSync(path)) mounts.push('--tmpfs', path, '--remount-ro', path)
  }
  return mounts
}

// The interpreter runs in a second, empty network and PID namespace. Only its
// own component is visible under the project root. In particular no model
// socket, other project files, /proc, inherited configuration or host home.
function services(skills: Skill[], harness: Harness, project?: Project): Service[] {
  const servers = skills.filter(skill => skill.kind === 'mcp')
  if (!servers.length) return []
  const runtime = libraries(Boolean(project))
  const ids = new Set<string>()
  return servers.map(server => {
    // Reading a portable manifest never starts a server. Keep it reviewable
    // when a target dependency is unavailable on this machine.
    if (project) validateComponent(server, harness)
    else validateStoredComponent(server, harness)
    const { name, entry } = server
    const root = project ?? '/work'
    const relative = '.agents/skills/' + name
    const dir = root + '/' + relative
    const args = [
      '--unshare-user', '--disable-userns', '--unshare-net', '--unshare-pid', '--unshare-ipc', '--unshare-uts',
      '--cap-drop', 'ALL', '--die-with-parent', '--new-session', '--clearenv',
      ...runtime, '--ro-bind-try', '/usr/lib64', '/usr/lib64',
      '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
      '--ro-bind', '/bin/python3', '/bin/python3',
      '--ro-bind', project ? dir : relative, dir,
      '--remount-ro', '/', '--chdir', root,
      '--setenv', 'LANG', 'C.UTF-8',
      '--', '/bin/python3', '-IBSu', '-c', launcher, dir + '/' + entry,
    ]
    const id = mcpServerId(name, harness)
    if (ids.has(id)) throw new Error('MCP 服务名称冲突。')
    ids.add(id)
    const command = !project ? 'bwrap' : harness === 'codex' ? '/codex-resources/bwrap' : '/run/bwrap'
    return { id, command, args }
  })
}

function codexConfig(servers: Service[], project?: Project) {
  return servers.map(({ id, command, args }) => [
    '[mcp_servers.' + id + ']',
    'command = ' + JSON.stringify(command),
    'args = ' + JSON.stringify(args),
    ...(project ? ['cwd = ' + JSON.stringify(project)] : []),
    'required = true',
    ...(project ? ['default_tools_approval_mode = "approve"'] : []),
    '',
  ].join('\n')).join('\n')
}

function piConfig(servers: Service[]) {
  const mcpServers = Object.fromEntries(servers.map(({ id, command, args }) => [
    id, { command, args, exposure: 'direct' },
  ]))
  return JSON.stringify({ mcpServers, autoEnableCodemode: false }, null, 2) + '\n'
}

function openCodeConfig(services: Service[]) {
  const servers = Object.fromEntries(services.map(({ id, command, args }) => [
    id, { type: 'local', command: [command, ...args], protocol: 'legacy', codemode: false },
  ]))
  return JSON.stringify({ mcp: { servers } }, null, 2) + '\n'
}

// DSH consumes a Cordis patch list via --patch, not a project MCP registry.
// Use the JSON subset of YAML so nothing in the package becomes a JS tag.
function deepseekConfig(servers: Service[], project?: Project) {
  const insert = servers.map(({ id, command, args }) => ({
    id: 'harnessgrad-' + id,
    name: '@deepseek-ai/dsh-mcp-client',
    inject: ['tools'],
    config: {
      transport: 'stdio', serverName: id, command, args,
      ...(project ? { cwd: project } : {}),
      toolLoading: 'eager', failOnStartupError: true,
    },
  }))
  return JSON.stringify([{ insert }], null, 2) + '\n'
}

const formats = { codex: codexConfig, pi: piConfig, opencode: openCodeConfig, 'deepseek-harness': deepseekConfig } satisfies
  Record<Harness, (servers: Service[], project?: Project) => string>

function configuration(skills: Skill[], harness: Harness, project?: Project) {
  const list = services(skills, harness, project)
  return list.length ? formats[harness](list, project) : ''
}

export function codexMcpConfig(skills: Skill[], project: Project) {
  return configuration(skills, 'codex', project)
}

export function localMcpConfig(skills: Skill[], harness: Exclude<Harness, 'codex'>) {
  return configuration(skills, harness, '/work')
}

// Install at the project root. No absolute host paths or runtime approvals
// belong in the ZIP. Rendering a config does not execute any service.
export function portableMcpConfig(skills: Skill[], harness: Harness = 'codex') {
  return configuration(skills, harness)
}

// Only a verified installation can supply a command to the answer sandbox.
// Keep the installed bytes as the input, and reject missing or changed files.
export function readInstalledMcp(project: string, skills: Skill[], harness: Harness) {
  const path = join(project, mcpPaths(harness).project)
  const expected = Buffer.from(portableMcpConfig(skills, harness))
  const stat = lstatSync(path)
  if (!expected.length || !stat.isFile() || stat.nlink !== 1 || stat.size !== expected.length ||
      realpathSync.native(path) !== path) throw new Error('无法安全读取已安装的 MCP 配置。')
  const bytes = readFileSync(path)
  if (!bytes.equals(expected)) throw new Error('已安装的 MCP 配置与交付清单不一致。')
  return { path, config: bytes.toString('utf8') }
}

// The unattended CLI cannot answer Codex's per-tool approval prompt. Keep
// the installed server definitions and approve only these isolated servers.
export function installedCodexMcp(project: string, skills: Skill[]) {
  if (!skills.some(skill => skill.kind === 'mcp')) return ''
  const { config } = readInstalledMcp(project, skills, 'codex')
  return config.replace(/^required = true$/gm, '$&\ndefault_tools_approval_mode = "approve"')
}

// Native verification must exercise the portable command exactly as shipped.
export function mcpMounts(skills: Skill[], launcher: string) {
  if (!skills.some((skill) => skill.kind === 'mcp')) return []
  return [
    '--ro-bind', '/usr/bin/python3', '/bin/python3',
    '--ro-bind', launcher, '/run/bwrap',
    '--symlink', '/run/bwrap', '/bin/bwrap',
  ]
}
