import { lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { readRuntimeLock, runtimeLock, type RuntimeLock } from './runtime-component.ts'
import { checksum, publicText, requireRuntime, RuntimeIssue } from './runtime-files.ts'

const denied = '没有当前运行时摘要对应的再分发许可或许可说明不安全。'
const corrupt = '离线包不完整、摘要不符或目标平台与受测环境不同。'
const outputError = '请提供尚不存在的绝对目标目录，并检查父目录权限。'

// Authorization is local operator policy, never a field of the bundle or
// profile. A grant covers the whole runtime lock, including its dependencies.
export function runtimeAuthorization(lock: RuntimeLock) {
  try {
    const grants = JSON.parse(process.env.HG_CUSTOMIZATION_REDISTRIBUTION ?? '{}')
    const item = grants['runtime:' + lock.id]
    if (item?.sha256 === lock.sha256 && typeof item.notice === 'string' && item.notice.trim() &&
        item.notice.isWellFormed() && publicText(item.notice)) return item.notice as string
  } catch { /* fall through to the same non-sensitive diagnostic */ }
  throw new RuntimeIssue(denied)
}

export function bundleDigest(lock: RuntimeLock, notice: string) {
  return checksum(JSON.stringify([lock.sha256, notice]))
}

function publish(destination: string, lock: RuntimeLock, config: Record<string, unknown>, notice?: string) {
  try {
    requireRuntime(isAbsolute(destination), outputError)
    mkdirSync(destination, { mode: 0o700 })
  } catch {
    throw new RuntimeIssue(outputError)
  }
  try {
    requireRuntime(realpathSync.native(destination) === destination, outputError)
    if (notice) {
      const copied = runtimeLock(lock.id, config, destination)
      requireRuntime(copied.sha256 === lock.sha256, corrupt)
      writeFileSync(join(destination, 'LICENSE.txt'), notice, { mode: 0o400, flag: 'wx' })
    }
    writeFileSync(join(destination, 'manifest.json'), JSON.stringify(lock, null, 2) + '\n', { mode: 0o400, flag: 'wx' })
    return {
      lock,
      ...(notice && { bundleSha256: bundleDigest(lock, notice) }),
    }
  } catch (error) {
    rmSync(destination, { recursive: true, force: true })
    if (error instanceof RuntimeIssue) throw error
    throw new RuntimeIssue(outputError)
  }
}

export function exportRuntime(id: string, config: Record<string, unknown>, destination: string, include = false) {
  const lock = runtimeLock(id, config)
  return publish(destination, lock, config, include ? runtimeAuthorization(lock) : undefined)
}

function metadata(directory: string, name: string) {
  const path = join(directory, name)
  const info = lstatSync(path)
  requireRuntime(info.isFile() && info.nlink === 1 && realpathSync.native(path) === path, corrupt)
  return readFileSync(path, 'utf8')
}

// Paths are derived from the new directory and validated relative names.
// Callers can register this locally without copying host paths into the lock.
export function installedRuntime(directory: string, item: RuntimeLock) {
  const { runtime, version, entry, payload, dependencies } = readRuntimeLock(item)
  return {
    runtime, version, ...(entry && { entry }),
    source: join(directory, 'payload'), sha256: payload.sha256,
    dependencies: dependencies.map(({ name, sha256 }) => ({ name, sha256, source: join(directory, 'deps', name) })),
  }
}

export function installRuntime(source: string, destination: string, expected: string) {
  let lock: RuntimeLock
  let notice: string
  try {
    const manifest = metadata(source, 'manifest.json')
    lock = readRuntimeLock(JSON.parse(manifest))
    notice = metadata(source, 'LICENSE.txt')
    requireRuntime(manifest === JSON.stringify(lock, null, 2) + '\n' && publicText(notice) &&
      notice.trim() && bundleDigest(lock, notice) === expected, corrupt)
  } catch {
    throw new RuntimeIssue(corrupt)
  }
  // Materialize a new tree from verified members. Extra files, commands,
  // private probes and any untrusted configuration never cross this boundary.
  return publish(destination, lock, installedRuntime(source, lock), notice)
}
