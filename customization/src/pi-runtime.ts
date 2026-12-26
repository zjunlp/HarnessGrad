import { dirname, join } from 'node:path'
import { nativeBubblewrap } from './sandbox-launcher.ts'
import { fixedInstallations, nativeSandbox, nativeVersion } from './fixed-runtime.ts'

export function piFlags(instructions?: string, mcp = false) {
  return [
    '--offline', '--no-session', '--approve', '--no-extensions',
    // Pi treats its native MCP client as a built-in extension. Load only
    // that extension and only for sessions with selected local services.
    ...(mcp ? ['--extension', 'builtin:mcp'] : ['--no-mcp']),
    '--no-prompt-templates', '--no-themes', ...(instructions ? [] : ['--no-context-files']),
  ]
}

// In offline CLI mode Pi needs package.json for its version, and no other
// files from the release's documentation, examples or extension directories.
export function piSandbox(bin: string) {
  return [
    ...nativeSandbox(),
    '--ro-bind', bin, '/opt/pi/pi',
    '--ro-bind', join(dirname(bin), 'package.json'), '/opt/pi/package.json',
    '--setenv', 'PI_OFFLINE', '1',
  ]
}

function probe(bin: string, launcher: string) {
  return nativeVersion(launcher, piSandbox(bin), '/opt/pi/pi')
}

// Planner SDKs and editable sources cannot serve as native answer CLIs.
export function piVersions(launcher: (bin: string) => string = () => nativeBubblewrap(), onlyBin?: string) {
  return fixedInstallations({ name: 'pi', launcher, probe }, onlyBin)
}

export function piInstallation(bin?: string, version?: string, launcher = nativeBubblewrap()) {
  const found = piVersions(() => launcher, bin).find(
    (entry) =>
      (bin === undefined || entry.bin === bin) && (version === undefined || entry.version === version),
  )
  if (!found) throw new Error('所选 Pi 版本未安装或无法启动 Bubblewrap 隔离环境。')
  return found
}
