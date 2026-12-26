import { join } from 'node:path'
import {
  deepseekEntry, deepseekPaths, deepseekProtocolVersions, fixedInstallations, nativeSandbox, nativeVersion,
} from './fixed-runtime.ts'
import { nativeBubblewrap } from './sandbox-launcher.ts'

const root = '/opt/deepseek-harness'
export const deepseekCommand = [join(root, 'node'), join(root, 'package', deepseekEntry)] as const

// The fixed CLI uses its own admitted Node. The bridge and any project
// helpers keep their independently pinned /bin/node.
export function deepseekSandbox(bin: string) {
  const { node, pkg } = deepseekPaths(bin)
  return [
    ...nativeSandbox(),
    '--ro-bind', node, deepseekCommand[0],
    '--ro-bind', pkg, join(root, 'package'),
  ]
}

function probe(bin: string, launcher: string) {
  const sandbox = deepseekSandbox(bin)
  if (nativeVersion(launcher, sandbox, deepseekCommand[0]) !== 'v' + deepseekPaths(bin).nodeVersion) return
  return nativeVersion(launcher, sandbox, deepseekCommand)
}

export function deepseekVersions(launcher: (bin: string) => string = () => nativeBubblewrap(), onlyBin?: string) {
  return fixedInstallations({ name: 'deepseek-harness', launcher, probe }, onlyBin)
}

export function deepseekInstallation(bin?: string, version?: string, launcher = nativeBubblewrap()) {
  if (version && !deepseekProtocolVersions.includes(version))
    throw new Error('DeepSeek Harness 的工具权限与隔离协议仅在 ' + deepseekProtocolVersions.join('、') + ' 上通过验证。')
  const found = deepseekVersions(() => launcher, bin).find(entry =>
    (bin === undefined || entry.bin === bin) && (version === undefined || entry.version === version))
  if (!found) throw new Error('所选 DeepSeek Harness 版本未安装、校验失败或无法启动 Bubblewrap 隔离环境。')
  return found
}
