import { existsSync, realpathSync } from 'node:fs'
import { basename } from 'node:path'
import type { Skill } from '../contract.ts'
import { validateComponent, validateStoredComponent } from './components.ts'
import { pythonIsolation } from './python-isolation.ts'

// Permit sibling helper imports only after installing the process policy.
const launcher = pythonIsolation + [
  '', 'import os, runpy, sys', 'sys.argv.pop(0)',
  'sys.path.append(os.path.dirname(sys.argv[0]))',
  'runpy.run_path(sys.argv[0], run_name="__main__")',
].join('\n')

export function mcpServerId(name: string) {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) throw new Error('MCP 服务名称无效。')
  return 'hg_' + name.replaceAll('-', '_')
}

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
function configuration(skills: Skill[], project?: string) {
  const servers = skills.filter(skill => skill.kind === 'mcp')
  if (!servers.length) return ''
  const runtime = libraries(Boolean(project))
  return servers.map(server => {
    // Reading a portable manifest never starts a server. Keep it reviewable
    // when a target dependency is unavailable on this machine.
    if (project) validateComponent(server, 'codex')
    else validateStoredComponent(server, 'codex')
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
    return [
      '[mcp_servers.' + mcpServerId(name) + ']',
      'command = ' + JSON.stringify(project ? '/codex-resources/bwrap' : 'bwrap'),
      'args = ' + JSON.stringify(args),
      ...(project ? ['cwd = ' + JSON.stringify(project)] : []),
      'required = true',
      ...(project ? ['default_tools_approval_mode = "approve"'] : []),
      '',
    ].join('\n')
  }).join('\n')
}

export function codexMcpConfig(skills: Skill[], project: '/work' | '/project') {
  return configuration(skills, project)
}

// For manual review and merging into a trusted project's .codex/config.toml.
// Codex must be launched from the project root so bwrap can resolve the source.
export function portableMcpConfig(skills: Skill[]) {
  return configuration(skills)
}
