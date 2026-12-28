import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { nativeProject, type Reinstall } from './delivery.ts'
import { mcpMounts } from './mcp.ts'
import { openCodeMcpServers } from './opencode-mcp.ts'
import { nativeBubblewrap } from './sandbox-launcher.ts'
import { opencodeInstallation, opencodeSandbox } from './opencode-runtime.ts'

type Install = Parameters<Reinstall>[0]

// Exercise default project discovery on a clean reinstallation. Unlike an
// answer workspace, this one has no task files, user config or model socket.
async function inspect(input: Install, phase: 'installed' | 'removed') {
  const { project, harnessBin, version, signal } = input
  const { names, instructions, skills } = await nativeProject(input, phase, 'opencode')
  const prefixes = openCodeMcpServers(input.skills ?? []).map(({ prefix }) => prefix)
  const expected = { names, prefixes, installed: phase === 'installed', rules: !!instructions }
  const launcher = input.launcher ?? nativeBubblewrap()
  const { bin } = opencodeInstallation(harnessBin, version, launcher)
  const probe = fileURLToPath(new URL('./opencode-verify-probe.ts', import.meta.url))
  const child = spawn(launcher, [
    ...opencodeSandbox(bin), '--tmpfs', '/home', '--tmpfs', '/tmp', '--dir', '/home/actor',
    '--ro-bind', process.execPath, '/bin/node',
    '--ro-bind', probe, '/run/verify.ts',
    '--ro-bind', project, '/work',
    ...mcpMounts(skills, launcher),
    '--remount-ro', '/', '--chdir', '/work',
    '--', '/bin/node', '--experimental-strip-types', '/run/verify.ts', JSON.stringify(expected),
  ], { env: {}, cwd: project, signal, killSignal: 'SIGKILL', stdio: 'ignore' })
  const closed = new Promise<number | null>((resolve) => child.once('close', resolve))
  const stop = () => child.kill('SIGKILL')
  child.once('error', stop)
  const code = await closed
  signal.throwIfAborted()
  if (code !== 0) {
    if (phase === 'removed') throw new Error('OpenCode 未能确认技能、项目指令和 MCP 服务已卸载。')
    if (prefixes.length && code === 2)
      throw new Error('OpenCode 未能确认 MCP 工具注册，请检查脚本入口、初始化和 tools/list。')
    throw new Error('OpenCode 未能读取重装后的技能或项目指令，请核对 SKILL.md、AGENTS.md 和同名技能。')
  }
}

export const verifyOpenCodeInstall = Object.assign(
  (input: Install) => inspect(input, 'installed'),
  { verifyRemoved: (input: Install) => inspect(input, 'removed'), checksInstructionContext: true },
) satisfies Reinstall
