import { spawn } from 'node:child_process'
import { lstat, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { createInterface } from 'node:readline'
import { temporaryDirectory } from './temporary.ts'
import { mcpServerId, readInstalledMcp } from './mcp.ts'
import { bubblewrap } from './codex.ts'
import type { Reinstall } from './delivery.ts'
import { projectInstructions } from './project-instructions.ts'

type Install = Parameters<Reinstall>[0]
type Skill = { name: string; path: string; scope: string; enabled: boolean }

const cwd = '/project'
const home = '/home/probe/.codex'
const failed = '无法完成安装检查，请检查 Codex 和 bubblewrap 的配置。'
const mcpFailed = 'Codex 未能确认 MCP 服务与工具清单，请检查脚本入口、初始化和 tools/list。'

// Every invocation has its own PID and network namespaces and an empty home.
// The only host files in the guest are the runtime and the unpacked project.
function sandbox(input: Install, codex: string, bwrap: string, instructions: boolean, config?: string) {
  const { project } = input
  return [
    '--unshare-user',
    '--unshare-net',
    '--unshare-pid',
    '--unshare-ipc',
    '--unshare-uts',
    '--cap-drop',
    'ALL',
    '--new-session',
    '--die-with-parent',
    '--clearenv',
    '--proc',
    '/proc',
    '--dev',
    '/dev',
    '--tmpfs',
    '/tmp',
    '--tmpfs',
    '/home',
    '--dir',
    home,
    '--ro-bind',
    codex,
    '/bin/codex',
    '--ro-bind',
    bwrap,
    '/bin/bwrap',
    ...(config ? [
      '--ro-bind', '/usr/bin/python3', '/bin/python3',
      '--ro-bind', '/usr/lib', '/usr/lib',
      '--ro-bind-try', '/usr/lib64', '/usr/lib64',
      // The portable MCP command starts bwrap in this namespace before
      // it can create library links for the inner Python process.
      '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
      '--ro-bind', join(config, 'trust.toml'), home + '/config.toml',
    ] : []),
    // Only the installer owns and checks the entire disposable project.
    // A direct probe may have unrelated files beside its components.
    ...(input.deployment ? ['--ro-bind', project, cwd] : [
      '--ro-bind', join(project, '.agents'), cwd + '/.agents',
      ...(config ? ['--ro-bind', join(project, '.codex/config.toml'), cwd + '/.codex/config.toml'] : []),
      ...(instructions ? ['--ro-bind', join(project, 'AGENTS.md'), cwd + '/AGENTS.md'] : []),
    ]),
    '--chdir',
    cwd,
    '--remount-ro',
    '/',
    '--setenv',
    'HOME',
    '/home/probe',
    '--setenv',
    'CODEX_HOME',
    home,
    '--setenv',
    'PATH',
    '/bin',
    '--setenv',
    'TOKIO_WORKER_THREADS',
    '2',
    '--',
    '/bin/codex',
    'app-server',
    '--listen',
    'stdio://',
    '--disable',
    'apps',
  ]
}

function enabledExactly(skills: Skill[], manifest: Set<string>, phase: 'installed' | 'removed') {
  // Ignore bundled system skills, except collisions with a selected name.
  const visible = skills.filter(skill => skill.scope === 'repo' || manifest.has(skill.name))
  const remaining = phase === 'installed' ? new Set(manifest) : new Set<string>()
  for (const skill of visible) {
    if (skill.scope !== 'repo' || skill.enabled !== true || !remaining.delete(skill.name) ||
        skill.path !== `${cwd}/.agents/skills/${skill.name}/SKILL.md`) return false
  }
  return remaining.size === 0
}

async function inspect(input: Install, phase: 'installed' | 'removed') {
  const { project, signal, skills = [] } = input
  signal.throwIfAborted()
  const rules = projectInstructions(skills)
  if (rules) {
    const path = join(project, 'AGENTS.md')
    const file = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw new Error(failed)
    })
    if (phase === 'removed') {
      if (file) throw new Error('项目指令卸载后仍残留 AGENTS.md。')
    } else if (!file?.isFile() || await readFile(path, 'utf8') !== rules) {
      throw new Error('重装后的 AGENTS.md 与项目指令不一致。')
    }
  }
  const mcp = skills.some(skill => skill.kind === 'mcp')
  if (phase === 'installed' && mcp) {
    try {
      const { config } = readInstalledMcp(project, skills, 'codex')
      if (input.mcpConfig && !Buffer.from(config).equals(input.mcpConfig)) throw new Error()
    } catch {
      throw new Error('已安装的 MCP 配置与交付清单不一致。')
    }
  } else if (phase === 'removed' && mcp) {
    const config = join(project, '.codex/config.toml')
    if (await lstat(config).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw new Error(failed)
    })) throw new Error('卸载后仍残留 Codex MCP 配置。')
  }
  const root = phase === 'installed' && mcp ? await temporaryDirectory('hg-probe-') : undefined
  try {
    if (root) {
      // Trust only this disposable project. Load its installed MCP file.
      const trust = '[projects."/project"]\ntrust_level = "trusted"\n'
      await writeFile(join(root, 'trust.toml'), trust, { flag: 'wx', mode: 0o400 })
    }
    await list(input, phase, Boolean(rules && phase === 'installed'), root)
  } finally {
    if (root) await rm(root, { recursive: true, force: true })
  }
}

async function list(input: Install, phase: 'installed' | 'removed', instructions: boolean, config?: string) {
  const { project, name, names = [name], version, harnessBin, signal, skills = [] } = input
  signal.throwIfAborted()
  const expected = new Set(names)
  if (!expected.has(name) || expected.size !== names.length) throw new Error('请检查重装清单中的技能名称。')
  const codex = harnessBin ?? process.env.HG_CODEX_BIN
  if (!codex || !isAbsolute(codex)) throw new Error('请设置 HG_CODEX_BIN 的绝对路径。')
  const bwrap = input.launcher ?? bubblewrap(codex)
  const servers = skills.filter(s => s.kind === 'mcp').map(s => mcpServerId(s.name))
  const remaining = new Set(phase === 'installed' ? servers : [])
  const child = spawn(bwrap, sandbox(input, codex, bwrap, instructions, config), {
    env: {},
    cwd: project,
    stdio: ['pipe', 'pipe', 'ignore'],
    signal,
    killSignal: 'SIGKILL',
  })
  const closed = new Promise<number | null>((resolve) => child.once('close', resolve))
  const lines = createInterface({ input: child.stdout })
  const stop = () => {
    // Cancellation can race the launch of the sandbox. An inherited pipe
    // may outlive its parent even when the child has already been killed.
    lines.close()
    child.stdin.destroy()
    child.stdout.destroy()
    child.kill('SIGKILL')
  }
  child.once('error', stop)
  child.stdin.once('error', stop)
  const send = (message: object) => child.stdin.write(JSON.stringify(message) + '\n')
  let threadId: string | undefined
  let stopped = false
  const listTools = (cursor?: string) => send({
    id: 4, method: 'mcpServerStatus/list', params: { threadId, detail: 'toolsAndAuthOnly', cursor },
  })
  let initialized = false
  let found: boolean | undefined
  let toolsChecked = servers.length === 0
  try {
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'harnessgrad', version: '1' } } })
    for await (const line of lines) {
      const message = JSON.parse(line)
      if (message.id === undefined) continue // app-server notifications
      if (message.error || message.method) throw new Error(failed)
      if (message.id === 1 && !initialized && message.result.codexHome === home) {
        if (version && message.result.userAgent.split(' ')[0] !== 'harnessgrad/' + version)
          throw new Error(failed)
        initialized = true
        send({ method: 'initialized', params: {} })
        send({ id: 2, method: 'skills/list', params: { cwds: [cwd], forceReload: true } })
      } else if (message.id === 2 && initialized && found === undefined) {
        const rows = message.result.data
        if (rows.length !== 1 || rows[0].cwd !== cwd) throw new Error(failed)
        found = Array.isArray(rows[0].errors) && rows[0].errors.length === 0 &&
          enabledExactly(rows[0].skills, expected, phase)
        if (toolsChecked) child.stdin.end()
        else {
          // An unscoped status request only sees user configuration. A fresh
          // ephemeral thread loads the trusted project's own TOML. Never start a turn.
          send({ id: 3, method: 'thread/start',
            params: { cwd, ephemeral: true, approvalPolicy: 'never', sandbox: 'read-only' } })
        }
      } else if (message.id === 3 && found !== undefined && !toolsChecked && !threadId) {
        threadId = message.result.thread.id
        if (!threadId || typeof threadId !== 'string') throw new Error(mcpFailed)
        listTools()
      } else if (message.id === 4 && threadId && !toolsChecked) {
        for (const server of message.result.data) {
          if (!remaining.delete(server.name) || server.toolsError || !Object.keys(server.tools ?? {}).length)
            throw new Error(mcpFailed)
        }
        if (message.result.nextCursor) listTools(message.result.nextCursor)
        else {
          toolsChecked = remaining.size === 0
          // Codex keeps the thread and its servers alive on stdin EOF.
          // End this disposable PID namespace only after the final reply.
          stopped = child.kill('SIGTERM')
          child.stdin.end()
        }
      } else {
        throw new Error(failed)
      }
    }
  } catch {
    stop()
    found = undefined
  }
  const code = await closed
  signal.throwIfAborted()
  if (!toolsChecked) throw new Error(mcpFailed)
  if ((code !== 0 && !(stopped && child.signalCode === 'SIGTERM')) || found === undefined) throw new Error(failed)
  if (phase === 'removed') {
    if (!found || (await readdir(input.deployment ? project : join(project, '.agents/skills'))).length)
      throw new Error('Codex 未能确认技能已卸载，请检查项目技能目录是否有残留文件。')
    signal.throwIfAborted()
  } else if (!found) throw new Error('Codex 重装后的技能与清单不符，请检查所有 SKILL.md 的名称、描述和安装目录。')
}

export const verifyInstall = Object.assign(
  (input: Install) => inspect(input, 'installed'),
  { verifyRemoved: (input: Install) => inspect(input, 'removed') },
) satisfies Reinstall
