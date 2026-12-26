import { accessSync, constants, readFileSync, realpathSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

// The SDK supplies workspace tools and the model catalog. Its release must
// match the provider libraries used by the Durable execution engine.
export const piVersion: string = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  .dependencies['@earendil-works/pi-ai']

export function resolveSdk(): string {
  const bin = process.env.HG_CUSTOMIZATION_PI_BIN
  try {
    if (!bin || !isAbsolute(bin)) throw new Error()
    const cli = realpathSync(bin)
    accessSync(cli, constants.X_OK)
    const root = resolve(dirname(cli), '../..')
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
    if (pkg.name !== '@earendil-works/pi-coding-agent' || pkg.version !== piVersion ||
        join(root, pkg.bin.pi) !== cli || !statSync(cli).isFile()) throw new Error()
    const sdk = join(root, 'dist/index.js')
    if (!statSync(sdk).isFile()) throw new Error()
    accessSync(sdk, constants.R_OK)
    return pathToFileURL(sdk).href
  } catch {
    throw new Error('请将 HG_CUSTOMIZATION_PI_BIN 设为 Pi ' + piVersion + ' 可执行文件的绝对路径。')
  }
}
