import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { nativeProject, type Reinstall } from './delivery.ts'
import { nativeProjectFiles } from './fixed-runtime.ts'
import { mcpMounts, mcpPaths } from './mcp.ts'
import { openCodeMcpServers } from './opencode-mcp.ts'
import { nativeBubblewrap } from './sandbox-launcher.ts'
import { opencodeInstallation, opencodeSandbox } from './opencode-runtime.ts'

type Install = Parameters<Reinstall>[0]

// Exercise default project discovery on a clean reinstallation. Unlike an
// answer workspace, this one has no task files, user config or model socket.
async function inspect(input: Install, phase: 'installed' | 'removed') {
  const { project, harnessBin, version, signal } = input
  const mcpConfig = input.mcpConfig && Buffer.from(input.mcpConfig)
  const { names, instructions, skills } = await nativeProject({ ...input, mcpConfig }, phase, 'opencode')
  const prefixes = openCodeMcpServers(input.skills ?? []).map(({ prefix }) => prefix)
  const expected = { names, prefixes, installed: phase === 'installed', rules: !!instructions }
  const launcher = input.launcher ?? nativeBubblewrap()
  const { bin } = opencodeInstallation(harnessBin, version, launcher)
  const probe = fileURLToPath(new URL('./opencode-verify-probe.ts', import.meta.url))
  const child = spawn(launcher, [
    ...opencodeSandbox(bin), '--tmpfs', '/home', '--tmpfs', '/tmp', '--dir', '/home/actor',
    '--ro-bind', process.execPath, '/bin/node',
    '--ro-bind', probe, '/run/verify.ts',
    '--ro-bind', join(project, '.agents/skills'), '/work/.agents/skills',
    ...nativeProjectFiles(project, instructions),
    ...mcpMounts(skills, launcher),
    // Feed the exact verified ZIP bytes to Bubblewrap on stdin. OpenCode
    // discovers this file through the same project path used at deployment.
    ...(mcpConfig ? ['--ro-bind-data', '0', '/work/' + mcpPaths('opencode').project] : []),
    '--remount-ro', '/', '--chdir', '/work',
    '--', '/bin/node', '--experimental-strip-types', '/run/verify.ts', JSON.stringify(expected),
  ], { env: {}, cwd: project, signal, killSignal: 'SIGKILL', stdio: ['pipe', 'ignore', 'ignore'] })
  const closed = new Promise<number | null>((resolve) => child.once('close', resolve))
  const stop = () => child.kill('SIGKILL')
  child.once('error', stop)
  child.stdin.once('error', stop)
  child.stdin.end(mcpConfig)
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
  { verifyRemoved: (input: Install) => inspect(input, 'removed') },
) satisfies Reinstall
