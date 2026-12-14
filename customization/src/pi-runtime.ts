import { execFileSync } from 'node:child_process'
import { accessSync, constants, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import { bubblewrap } from './codex.ts'

type PiInstallation = { version: string; bin: string }

export function piBubblewrap() {
  const code = process.env.HG_CODEX_BIN
  const bin = process.env.HG_BWRAP_BIN ?? (code ? bubblewrap(code) : '/usr/bin/bwrap')
  if (!isAbsolute(bin)) throw new Error('HG_BWRAP_BIN 需要绝对路径。')
  return bin
}

export function piFlags(instructions?: string) {
  return [
    '--offline', '--no-session', '--approve', '--no-extensions', '--no-mcp',
    '--no-prompt-templates', '--no-themes', ...(instructions ? [] : ['--no-context-files']),
  ]
}

export function piProjectFiles(root: string, instructions?: string) {
  return instructions ? ['--ro-bind', join(root, 'AGENTS.md'), '/work/AGENTS.md'] : []
}

// The isolated project includes only staged inputs and installed components.
// Pi reads project instructions natively with executable extensions disabled.
export function piSandbox(bin: string) {
  return [
    '--unshare-user', '--unshare-net', '--unshare-pid', '--unshare-ipc', '--unshare-uts',
    '--cap-drop', 'ALL', '--new-session', '--die-with-parent', '--clearenv',
    '--proc', '/proc', '--dev', '/dev', '--ro-bind', '/usr/lib', '/usr/lib',
    '--ro-bind', '/usr/lib64', '/usr/lib64', '--symlink', 'usr/lib', '/lib',
    '--symlink', 'usr/lib64', '/lib64', '--symlink', '../bin', '/usr/bin',
    '--ro-bind', dirname(bin), '/opt/pi',
    '--setenv', 'PATH', '/bin', '--setenv', 'SHELL', '/bin/bash',
    '--setenv', 'HOME', '/home/actor', '--setenv', 'LANG', 'C.UTF-8', '--setenv', 'PI_OFFLINE', '1',
  ]
}

// Recheck the host receipt and executables on each call. Avoid blocking every
// answer on another CLI startup if the same binaries already passed the probe.
const verified = new Map<string, string>()

function verifyVersion(bin: string, version: string) {
  const bwrap = piBubblewrap()
  const identity = [bin, bwrap].map(path => {
    accessSync(path, constants.X_OK)
    const stat = statSync(path, { bigint: true })
    return [path, stat.dev, stat.ino, stat.ctimeNs].join(':')
  }).join('|')
  if (verified.get(version) === identity) return true
  const advertised = execFileSync(bwrap, [
    ...piSandbox(bin), '--tmpfs', '/tmp', '--tmpfs', '/home', '--dir', '/home/actor',
    '--remount-ro', '/', '--', '/opt/pi/pi', '--version',
  ], { env: {}, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  if (advertised !== version) return false
  verified.set(version, identity)
  return true
}

// Unlike the npm SDK used by the planner, answer installations are native CLI
// distributions. Only the instance selected by the active host receipt counts.
export function piVersions(): PiInstallation[] {
  const root = process.env.HG_CONSOLE_HARNESS_INSTALL_ROOT
  if (!root || !isAbsolute(root) || process.platform !== 'linux') return []
  const arch = process.arch === 'arm64' ? 'aarch64' : 'x86_64'
  const results: PiInstallation[] = []
  let store: string
  let versions: string[]
  try {
    store = realpathSync(join(root, 'pi'))
    versions = readdirSync(store).sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))
  } catch {
    return []
  }
  for (const version of versions) {
    if (!/^\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9.+-]+)?$/.test(version)) continue
    try {
      const dir = join(store, version, arch)
      const receipt = join(dir, 'installation.json')
      if (realpathSync(receipt) !== receipt) continue
      const info = JSON.parse(readFileSync(receipt, 'utf8'))
      if (info.schema !== 1 || !/^install-[a-zA-Z0-9_-]+$/.test(info.instance)) continue
      const bin = join(dir, info.instance, 'pi/pi')
      if (realpathSync(bin) !== bin) continue
      if (verifyVersion(bin, version)) results.push({ version, bin })
    } catch {
      /* Ignore partial installations without hiding other versions. */
    }
  }
  return results
}

export function piInstallation(bin?: string, version?: string) {
  const found = piVersions().find(
    (entry) =>
      (bin === undefined || entry.bin === bin) && (version === undefined || entry.version === version),
  )
  if (!found) throw new Error('所选 Pi 版本未安装或无法启动 Bubblewrap 隔离环境。')
  return found
}
