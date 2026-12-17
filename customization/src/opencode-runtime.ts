import { fixedInstallations, nativeSandbox, nativeVersion } from './fixed-runtime.ts'
import { nativeBubblewrap } from './sandbox-launcher.ts'

export function opencodeSandbox(bin: string) {
  return [
    ...nativeSandbox(),
    '--ro-bind', bin, '/opt/opencode',
    '--setenv', 'CI', 'true',
    '--setenv', 'XDG_CONFIG_HOME', '/home/actor/.config',
    '--setenv', 'XDG_CACHE_HOME', '/home/actor/.cache',
    '--setenv', 'XDG_DATA_HOME', '/home/actor/.local/share',
    '--setenv', 'XDG_STATE_HOME', '/home/actor/.local/state',
    '--setenv', 'OPENCODE_DISABLE_AUTOUPDATE', '1',
    '--setenv', 'OPENCODE_DISABLE_MODELS_FETCH', '1',
    '--setenv', 'OPENCODE_DISABLE_DEFAULT_PLUGINS', '1',
    '--setenv', 'OPENCODE_DISABLE_CLAUDE_CODE', '1',
    '--setenv', 'OPENCODE_DISABLE_FILEWATCHER', '1',
    '--setenv', 'OPENCODE_DISABLE_FFF', '1',
  ]
}

function probe(bin: string, launcher: string) {
  return nativeVersion(launcher, opencodeSandbox(bin), '/opt/opencode')
    .match(/^(?:opencode v)?(2\.\d+\.\d+)$/)?.[1]
}

export function opencodeVersions() {
  return fixedInstallations({ name: 'opencode', launcher: nativeBubblewrap, probe })
}

export function opencodeInstallation(bin?: string, version?: string) {
  const found = opencodeVersions().find((item) =>
    (bin === undefined || bin === item.bin) && (version === undefined || version === item.version),
  )
  if (!found) throw new Error('所选 OpenCode 版本未安装或无法启动 Bubblewrap 隔离环境。')
  return found
}
