import { execFileSync } from 'node:child_process'
import { dirname, isAbsolute, join } from 'node:path'
import { fixedInstallations } from './fixed-runtime.ts'

export function bubblewrap(bin: string) {
  const path = process.env.HG_BWRAP_BIN ?? join(dirname(bin), '../codex-resources/bwrap')
  if (!isAbsolute(path)) throw new Error('HG_BWRAP_BIN 需要绝对路径。')
  return path
}

function probe(bin: string, launcher: string) {
  return execFileSync(launcher, [
    '--unshare-user', '--unshare-pid', '--unshare-net', '--unshare-uts', '--unshare-ipc',
    '--disable-userns', '--cap-drop', 'ALL', '--clearenv', '--die-with-parent', '--new-session',
    '--ro-bind', bin, '/bin/codex', '--proc', '/proc', '--tmpfs', '/tmp',
    '--dir', '/home/actor', '--setenv', 'HOME', '/home/actor', '--', '/bin/codex', '--version',
  ], { env: {}, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
    .trim().match(/^codex-cli (\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9.+-]+)?)$/)?.[1]
}

export function installations(launcher = bubblewrap, onlyBin?: string) {
  return fixedInstallations({
    name: 'codex', launcher, probe, preferred: process.env.HG_CODEX_BIN,
  }, onlyBin)
}
