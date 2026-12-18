import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { runtimeLock, runtimeProvider } from '../src/environments/runtime-component.ts'
import { exportRuntime, installRuntime } from '../src/environments/runtime-delivery.ts'
import { RuntimeIssue, runtimeTree } from '../src/environments/runtime-files.ts'

async function main(args: string[]) {
  const [action, id, input, output, include] = args
  if (action === 'hash' && args.length === 2) return runtimeTree(resolve(id))
  if (action === 'install' && args.length === 4) return installRuntime(resolve(id), resolve(input), output)
  if ((action === 'lock' || action === 'verify') && args.length === 3 ||
      action === 'export' && (args.length === 4 || (args.length === 5 && include === '--include'))) {
    const config = JSON.parse(readFileSync(input, 'utf8'))
    if (action === 'lock') return runtimeLock(id, config)
    if (action === 'export') return exportRuntime(id, config, resolve(output), include === '--include')
    // A production requirement belongs to a task with a delivered file.
    // Validate the complete configuration but only attest the offline probe.
    if (config?.produce !== undefined) {
      runtimeLock(id, config)
      delete config.produce
    }
    const live = await runtimeProvider(config).open({
      id, root: '', projectId: 'offline', attemptId: 'verify', operationId: 'verify', version: '1', mounts: [],
    })
    try {
      return await live.finish({ output: '', skillRead: null, durationMs: 0 })
    } finally {
      await live.close()
    }
  }
  throw new RuntimeIssue('hash PATH | lock ID CONFIG | verify ID CONFIG | export ID CONFIG DEST [--include] | install SOURCE DEST BUNDLE_SHA256')
}

try {
  console.log(JSON.stringify(await main(process.argv.slice(2)), null, 2))
} catch (error) {
  const cause = error instanceof Error && error.cause instanceof RuntimeIssue ? error.cause : error
  console.error(cause instanceof RuntimeIssue ? cause.message : '无法读取或验证运行时配置。')
  process.exitCode = 1
}
