import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { deepseekArgs, deepseekEnv, deepseekPatch } from './deepseek-config.ts'
import { deepseekMcpServers } from './deepseek-mcp.ts'
import { deepseekCommand, deepseekInstallation, deepseekSandbox } from './deepseek-runtime.ts'
import { nativeProject, type Install, type Reinstall } from './delivery.ts'
import { nativeProjectFiles } from './fixed-runtime.ts'
import { mcpMounts, mcpPaths } from './mcp.ts'
import { nativeBubblewrap } from './sandbox-launcher.ts'

async function inspect(input: Install, phase: 'installed' | 'removed') {
  const { project, harnessBin, version, signal } = input
  const mcpConfig = input.mcpConfig && Buffer.from(input.mcpConfig)
  const { names, instructions, skills } = await nativeProject({ ...input, mcpConfig }, phase, 'deepseek-harness')
  const launcher = input.launcher ?? nativeBubblewrap()
  const { bin } = deepseekInstallation(harnessBin, version, launcher)
  const probe = fileURLToPath(new URL('./deepseek-verify-probe.ts', import.meta.url))
  const path = mcpPaths('deepseek-harness').project
  // Only the offline provider belongs in the supervisor's patch. DSH must
  // load the actual ZIP overlay from the documented project path.
  const expected = {
    command: [...deepseekCommand, ...deepseekArgs('/tmp/provider.yml', mcpConfig ? path : undefined)],
    provider: deepseekPatch({ model: 'probe', wireApi: 'openai-completions' }),
    prefixes: deepseekMcpServers(input.skills ?? []).map(({ prefix }) => prefix),
    names, installed: phase === 'installed', rules: !!instructions,
  }
  const child = spawn(launcher, [
    ...deepseekSandbox(bin), '--tmpfs', '/home', '--tmpfs', '/tmp', '--dir', '/home/actor',
    ...Object.entries(deepseekEnv).flatMap(([key, value]) => ['--setenv', key, value]),
    '--ro-bind', probe, '/run/verify.ts',
    '--ro-bind', join(project, '.agents/skills'), '/work/.agents/skills',
    ...nativeProjectFiles(project, instructions),
    ...mcpMounts(skills, launcher),
    ...(mcpConfig ? ['--ro-bind-data', '0', '/work/' + path] : []),
    '--remount-ro', '/', '--chdir', '/work',
    '--', deepseekCommand[0], '/run/verify.ts', JSON.stringify(expected),
  ], { env: {}, cwd: project, signal, killSignal: 'SIGKILL', stdio: ['pipe', 'ignore', 'ignore'] })
  const closed = new Promise<number | null>((resolve) => child.once('close', resolve))
  const stop = () => child.kill('SIGKILL')
  child.once('error', stop)
  child.stdin.once('error', stop)
  child.stdin.end(mcpConfig)
  const code = await closed
  signal.throwIfAborted()
  if (code !== 0) {
    if (phase === 'removed') throw new Error('DeepSeek Harness 未能确认技能、项目指令和 MCP 服务已卸载。')
    if (code === 2 && expected.prefixes.length)
      throw new Error('DeepSeek Harness 未能确认 MCP 工具注册，请检查脚本入口、初始化和 tools/list。')
    throw new Error('DeepSeek Harness 未能读取重装后的技能或项目指令，请核对 SKILL.md、AGENTS.md 和同名技能。')
  }
}

export const verifyDeepSeekInstall = Object.assign(
  (input: Install) => inspect(input, 'installed'),
  { verifyRemoved: (input: Install) => inspect(input, 'removed') },
) satisfies Reinstall
