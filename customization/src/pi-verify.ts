import { spawn } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { text } from 'node:stream/consumers'
import type { Skill } from '../contract.ts'
import { nativeProject, type Reinstall } from './delivery.ts'
import { nativeProjectFiles } from './fixed-runtime.ts'
import { mcpMounts, mcpPaths } from './mcp.ts'
import { piMcpServers } from './pi-mcp.ts'
import { nativeBubblewrap } from './sandbox-launcher.ts'
import { piFlags, piInstallation, piSandbox } from './pi-runtime.ts'

type Install = Parameters<Reinstall>[0]
type Selected = Install & { harnessBin: string; launcher: string }

// Each lookup gets a fresh offline Pi process, with no provider or task.
async function probe({ project, signal, harnessBin, launcher }: Selected, mounts: string[], args: string[], request?: string) {
  signal.throwIfAborted()
  const child = spawn(
    launcher,
    [
      ...piSandbox(harnessBin), '--tmpfs', '/home', '--tmpfs', '/tmp', '--dir', '/home/actor',
      '--ro-bind', join(project, '.agents/skills'), '/work/.agents/skills', ...mounts,
      '--remount-ro', '/', '--chdir', '/work', '--', '/opt/pi/pi', ...args,
    ],
    { env: {}, cwd: project, signal, killSignal: 'SIGKILL', stdio: ['pipe', 'pipe', 'ignore'] },
  )
  const closed = new Promise<number | null>((resolve) => child.once('close', resolve))
  const stop = () => child.kill('SIGKILL')
  child.once('error', stop)
  child.stdin.once('error', stop)
  child.stdin.end(request)
  const result = await text(child.stdout).catch(() => '')
  const code = await closed
  signal.throwIfAborted()
  if (code !== 0) throw new Error()
  return JSON.parse(result)
}

async function inspectMcp(input: Selected, skills: Skill[]) {
  const remaining = new Set(piMcpServers(skills))
  const root = await mkdtemp('/tmp/hg-pi-mcp-')
  const source = join('/work', mcpPaths('pi').project)
  try {
    // Only trust the disposable project. Mount the exact ZIP bytes already
    // checked by nativeProject, so Pi starts the portable command itself.
    const mounts = [...mcpMounts(skills, input.launcher), '--ro-bind', join(root, 'trust.json'), '/home/actor/.pi/agent/trust.json']
    await writeFile(join(root, 'trust.json'), '{"/work":true}', { flag: 'wx', mode: 0o400 })
    if (input.mcpConfig) {
      await writeFile(join(root, 'mcp.json'), input.mcpConfig, { flag: 'wx', mode: 0o400 })
      mounts.push('--ro-bind', join(root, 'mcp.json'), source)
    }
    const report = await probe(input, mounts, ['mcp', 'list', '--json'])
    if (!Array.isArray(report.servers) || !Array.isArray(report.errors) || report.errors.length) throw new Error()
    for (const server of report.servers) {
      if (!remaining.delete(server.name) || server.scope !== 'project' || server.source !== source ||
          server.enabled !== true || server.state !== 'connected' || server.exposure !== 'direct' ||
          !Array.isArray(server.tools) || !server.tools.length ||
          !server.tools.every((name: unknown) => typeof name === 'string' && name.trim()))
        throw new Error()
    }
    if (remaining.size) throw new Error()
  } catch {
    input.signal.throwIfAborted()
    throw new Error('Pi 未能确认 MCP 服务与工具清单，请检查脚本入口、初始化和 tools/list。')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

async function inspect(input: Install, phase: 'installed' | 'removed') {
  // Keep the bytes checked by nativeProject stable across both CLI lookups.
  input = { ...input, mcpConfig: input.mcpConfig && Buffer.from(input.mcpConfig) }
  const { project, harnessBin, version, signal } = input
  const { names, instructions, skills } = await nativeProject(input, phase, 'pi')
  const remaining = new Set(phase === 'installed' ? names : [])
  const launcher = input.launcher ?? nativeBubblewrap()
  const { bin } = piInstallation(harnessBin, version, launcher)
  const selected = { ...input, harnessBin: bin, launcher }
  try {
    const message = await probe(selected, nativeProjectFiles(project, instructions),
      [...piFlags(instructions), '--mode', 'rpc', '--no-tools'], '{"type":"get_commands","id":"inspect"}\n')
    if (message.type !== 'response' || message.id !== 'inspect' || message.success !== true ||
        message.command !== 'get_commands' || !Array.isArray(message.data.commands))
      throw new Error()
    for (const item of message.data.commands) {
      if (item.source !== 'skill') continue
      const id = item.name.replace(/^skill:/, '')
      if (
        item.name !== 'skill:' + id ||
        !remaining.delete(id) ||
        item.sourceInfo.scope !== 'project' ||
        item.sourceInfo.path !== '/work/.agents/skills/' + id + '/SKILL.md'
      )
        throw new Error()
    }
    if (remaining.size) throw new Error()
  } catch {
    signal.throwIfAborted()
    if (phase === 'removed') throw new Error('Pi 未能确认技能已卸载，请检查项目技能目录是否有残留文件。')
    throw new Error('Pi 重装后的技能与清单不符，请检查所有 SKILL.md 的名称、描述和安装目录。')
  }
  if (input.skills?.some((skill) => skill.kind === 'mcp')) await inspectMcp(selected, skills)
  signal.throwIfAborted()
}

export const verifyPiInstall = Object.assign(
  (input: Install) => inspect(input, 'installed'),
  { verifyRemoved: (input: Install) => inspect(input, 'removed') },
) satisfies Reinstall
