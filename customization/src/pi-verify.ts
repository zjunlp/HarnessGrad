import { spawn } from 'node:child_process'
import { lstat, readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { text } from 'node:stream/consumers'
import { validateComponents } from './components.ts'
import { projectInstructions } from './project-instructions.ts'
import type { Reinstall } from './delivery.ts'
import { piBubblewrap, piFlags, piInstallation, piProjectFiles, piSandbox } from './pi-runtime.ts'

type Install = Parameters<Reinstall>[0]

// Both checks use the original manifest and start a new offline Pi process.
async function inspect(input: Install, phase: 'installed' | 'removed') {
  const { project, name, names = [name], harnessBin, version, signal } = input
  signal.throwIfAborted()
  const manifest = new Set(names)
  if (!manifest.has(name) || manifest.size !== names.length) throw new Error('请检查重装清单中的技能名称。')
  const remaining = phase === 'installed' ? manifest : new Set<string>()
  if (input.skills?.length) validateComponents(input.skills, 'pi')
  const instructions = phase === 'installed' ? projectInstructions(input.skills ?? []) : undefined
  const agents = join(project, 'AGENTS.md')
  if (instructions) {
    const info = await lstat(agents).catch(() => undefined)
    if (!info?.isFile() || info.nlink !== 1 || !(await readFile(agents)).equals(Buffer.from(instructions)))
      throw new Error('Pi 重装后的 AGENTS.md 与项目指令不一致。')
  } else if ((await readdir(project)).includes('AGENTS.md')) {
    throw new Error('Pi 项目目录中存在未清理的 AGENTS.md。')
  }
  signal.throwIfAborted()
  const { bin } = piInstallation(harnessBin, version)
  const child = spawn(
    piBubblewrap(),
    [
      ...piSandbox(bin), '--tmpfs', '/home', '--tmpfs', '/tmp', '--dir', '/home/actor',
      '--ro-bind', join(project, '.agents'), '/work/.agents', ...piProjectFiles(project, instructions),
      '--remount-ro', '/', '--chdir', '/work',
      '--', '/opt/pi/pi', ...piFlags(instructions), '--mode', 'rpc', '--no-tools',
    ],
    { env: {}, cwd: project, signal, killSignal: 'SIGKILL', stdio: ['pipe', 'pipe', 'ignore'] },
  )
  const closed = new Promise<number | null>((resolve) => child.once('close', resolve))
  const stop = () => child.kill('SIGKILL')
  child.once('error', stop)
  child.stdin.once('error', stop)
  // A native RPC lookup needs no model, prompt, terminal or script execution.
  child.stdin.end('{"type":"get_commands","id":"inspect"}\n')
  const result = await text(child.stdout).catch(() => '')
  const code = await closed
  signal.throwIfAborted()
  try {
    const message = JSON.parse(result)
    if (code !== 0 || message.type !== 'response' || message.id !== 'inspect' || message.success !== true ||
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
    // A leftover helper or malformed Skill may not appear in get_commands.
    if (phase === 'removed' && (await readdir(join(project, '.agents/skills'))).length) throw new Error()
  } catch {
    signal.throwIfAborted()
    if (phase === 'removed') throw new Error('Pi 未能确认技能已卸载，请检查项目技能目录是否有残留文件。')
    throw new Error('Pi 重装后的技能与清单不符，请检查所有 SKILL.md 的名称、描述和安装目录。')
  }
  signal.throwIfAborted()
}

export const verifyPiInstall = Object.assign(
  (input: Install) => inspect(input, 'installed'),
  { verifyRemoved: (input: Install) => inspect(input, 'removed') },
) satisfies Reinstall
