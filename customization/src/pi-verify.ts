import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { text } from 'node:stream/consumers'
import type { Reinstall } from './delivery.ts'
import { piBubblewrap, piFlags, piInstallation, piSandbox } from './pi-runtime.ts'

export const verifyPiInstall: Reinstall = async ({
  project,
  name,
  names = [name],
  harnessBin,
  version,
  signal,
}) => {
  signal.throwIfAborted()
  const remaining = new Set(names)
  if (!remaining.has(name) || remaining.size !== names.length) throw new Error('请检查重装清单中的技能名称。')
  const { bin } = piInstallation(harnessBin, version)
  const child = spawn(
    piBubblewrap(),
    [
      ...piSandbox(bin), '--tmpfs', '/home', '--tmpfs', '/tmp', '--dir', '/home/actor',
      '--ro-bind', join(project, '.agents'), '/work/.agents', '--remount-ro', '/', '--chdir', '/work',
      '--', '/opt/pi/pi', ...piFlags, '--mode', 'rpc', '--no-tools',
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
    if (code !== 0 || message.id !== 'inspect' || !message.success || message.command !== 'get_commands')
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
    throw new Error('Pi 重装后的技能与清单不符，请检查所有 SKILL.md 的名称、描述和安装目录。')
  }
}
