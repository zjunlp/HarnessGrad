import { execFileSync } from 'node:child_process'
import { accessSync, constants, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'

type Installation = { version: string; bin: string }

export function bubblewrap(bin: string) {
  const path = process.env.HG_BWRAP_BIN ?? join(dirname(bin), '../codex-resources/bwrap')
  if (!isAbsolute(path)) throw new Error('HG_BWRAP_BIN 需要绝对路径。')
  return path
}

function probe(bin: string): Installation {
  const vendor = dirname(dirname(bin))
  for (const file of ['bin/codex-code-mode-host', 'codex-path/rg']) {
    accessSync(join(vendor, file), constants.X_OK)
  }
  const version = execFileSync(bubblewrap(bin), [
    '--unshare-user', '--unshare-pid', '--unshare-net', '--unshare-uts', '--unshare-ipc',
    '--disable-userns', '--cap-drop', 'ALL', '--clearenv', '--die-with-parent', '--new-session',
    '--ro-bind', bin, '/bin/codex', '--proc', '/proc', '--tmpfs', '/tmp',
    '--dir', '/home/actor', '--setenv', 'HOME', '/home/actor', '--', '/bin/codex', '--version',
  ], { env: {}, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
    .trim().match(/^codex-cli (\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9.+-]+)?)$/)?.[1]
  if (!version) throw new Error('无法确认 Codex 版本。')
  return { version, bin }
}

// The API exposes version strings only. Resolve paths from the operator's
// environment and the active install receipts, never from request parameters.
export function installations(): Installation[] {
  if (process.platform !== 'linux') return []
  const result: Installation[] = []
  const preferred = process.env.HG_CODEX_BIN
  if (preferred && isAbsolute(preferred)) {
    try { result.push(probe(preferred)) } catch { /* Unavailable runtime. */ }
  }
  const root = process.env.HG_CONSOLE_HARNESS_INSTALL_ROOT
  if (!root || !isAbsolute(root)) return result
  let store: string
  let versions: string[]
  try {
    store = realpathSync(join(root, 'codex'))
    versions = readdirSync(store).sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))
  } catch {
    return result
  }
  const target = process.arch === 'arm64' ? 'aarch64' : 'x86_64'
  for (const version of versions) {
    if (!/^\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9.+-]+)?$/.test(version) ||
        result.some(item => item.version === version)) continue
    try {
      const dir = join(store, version)
      const receipt = join(dir, 'installation.json')
      if (realpathSync(receipt) !== receipt) continue
      const info = JSON.parse(readFileSync(receipt, 'utf8'))
      if (info.version !== version || !/^install-[a-zA-Z0-9_-]+$/.test(info.instance)) continue
      const bin = join(dir, info.instance, 'package/node_modules/@openai', 'codex-linux-' + process.arch,
        'vendor', target + '-unknown-linux-musl', 'bin/codex')
      if (realpathSync(bin) !== bin) continue
      const installed = probe(bin)
      if (installed.version === version) result.push(installed)
    } catch {
      // One missing or partly installed version must not hide the others.
    }
  }
  return result
}
