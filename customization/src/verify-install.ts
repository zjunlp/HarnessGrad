import { spawn } from 'node:child_process'
import { readdir } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { createInterface } from 'node:readline'
import { bubblewrap } from './codex.ts'
import type { Reinstall } from './delivery.ts'

type Install = Parameters<Reinstall>[0]
type Skill = { name: string; path: string; scope: string; enabled: boolean }

const cwd = '/project'
const home = '/home/probe/.codex'
const failed = '无法完成安装检查，请检查 Codex 和 bubblewrap 的配置。'

// Every invocation has its own PID and network namespaces and an empty home.
// The only host files in the guest are the runtime and the unpacked project.
function sandbox(project: string, codex: string, bwrap: string) {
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
    '--ro-bind',
    project,
    cwd,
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
  const { project, name, names = [name], version, harnessBin, signal } = input
  signal.throwIfAborted()
  const expected = new Set(names)
  if (!expected.has(name) || expected.size !== names.length) throw new Error('请检查重装清单中的技能名称。')
  const codex = harnessBin ?? process.env.HG_CODEX_BIN
  if (!codex || !isAbsolute(codex)) throw new Error('请设置 HG_CODEX_BIN 的绝对路径。')
  const bwrap = bubblewrap(codex)
  const child = spawn(bwrap, sandbox(project, codex, bwrap), {
    env: {},
    cwd: project,
    stdio: ['pipe', 'pipe', 'ignore'],
    signal,
    killSignal: 'SIGKILL',
  })
  const closed = new Promise<number | null>((resolve) => child.once('close', resolve))
  const stop = () => child.kill('SIGKILL')
  child.once('error', stop)
  child.stdin.once('error', stop)
  const lines = createInterface({ input: child.stdout })
  const send = (message: object) => child.stdin.write(JSON.stringify(message) + '\n')
  let initialized = false
  let found: boolean | undefined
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
        child.stdin.end()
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
  if (code !== 0 || found === undefined) throw new Error(failed)
  if (phase === 'removed') {
    if (!found || (await readdir(join(project, '.agents/skills'))).length)
      throw new Error('Codex 未能确认技能已卸载，请检查项目技能目录是否有残留文件。')
    signal.throwIfAborted()
  } else if (!found) throw new Error('Codex 重装后的技能与清单不符，请检查所有 SKILL.md 的名称、描述和安装目录。')
}

export const verifyInstall = Object.assign(
  (input: Install) => inspect(input, 'installed'),
  { verifyRemoved: (input: Install) => inspect(input, 'removed') },
) satisfies Reinstall
