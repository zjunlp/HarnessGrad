import { isDeepStrictEqual } from 'node:util'
import { runtimeConfig, validName } from './catalog.ts'
import { interpreter, readRuntimeLock, runtimeLock, type RuntimeLock } from './runtime-component.ts'
import { bundleDigest, runtimeAuthorization } from './runtime-delivery.ts'
import { checksum, portablePath, publicText, requireRuntime, resourceHash, RuntimeIssue, runtimeTree } from './runtime-files.ts'

type Profile = {
  id: string
  digest: string
  components: { id: string; type: string }[]
  runtimes: RuntimeLock[]
}
type Member = { path: string; data: Uint8Array; executable: boolean }
type Reference = { profile: string; lock: RuntimeLock }
const invalid = '任务环境或工具锁无效，请核对完整轻量包。'
const conflict = '不同任务环境使用了同名但版本不同的工具，无法合并导出。'
const changed = '无法重现登记的任务工具，请核对运行时、依赖和版本。'
const corrupt = '任务工具的文件、摘要、解释器或目标平台与公开锁不符。'
const text = (bytes: Uint8Array) => new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
const json = (data: unknown) => Buffer.from(JSON.stringify(data, null, 2) + '\n')

// Decode only the public projection. An uploaded configuration cannot supply
// a host source, select an arbitrary provider, or authorize redistribution.
export function deliveryProfiles(value: unknown): Profile[] {
  if (value === undefined) return []
  requireRuntime(Array.isArray(value), invalid)
  const seen = new Set<string>()
  return value.map((row: Profile) => {
    requireRuntime(validName(row?.id) && !seen.has(row.id) && typeof row.digest === 'string' &&
      /^[a-f0-9]{64}$/.test(row.digest) && Array.isArray(row.components) && row.components.length &&
      Array.isArray(row.runtimes), invalid)
    seen.add(row.id)
    const names = new Set<string>()
    const components = row.components.map(part => {
      requireRuntime(validName(part?.id) && validName(part.type) && !names.has(part.id), invalid)
      names.add(part.id)
      return { id: part.id, type: part.type }
    })
    const ids = components.filter(c => c.type === 'runtime').map(c => c.id)
    const runtimes = row.runtimes.map(readRuntimeLock)
    const profile = { id: row.id, digest: row.digest, components, runtimes }
    requireRuntime(isDeepStrictEqual(ids, runtimes.map(r => r.id)) && isDeepStrictEqual(profile, row), invalid)
    return profile
  })
}

export function runtimeReferences(profiles: Profile[]) {
  const items = new Map<string, Reference>()
  for (const profile of profiles) {
    for (const lock of profile.runtimes) {
      const earlier = items.get(lock.id)
      requireRuntime(!earlier || earlier.lock.sha256 === lock.sha256, conflict)
      if (!earlier) items.set(lock.id, { profile: profile.id, lock })
    }
  }
  return [...items.values()]
}

export function registeredRuntime({ profile, lock }: Reference) {
  try {
    const config = runtimeConfig(profile, lock.id)
    requireRuntime(runtimeLock(lock.id, config).sha256 === lock.sha256, changed)
    const { source, dependencies } = config as { source: string; dependencies?: { name: string; source: string }[] }
    return { source, dependencies: (dependencies ?? []).map(({ name, source }) => ({ name, source })) }
  } catch {
    throw new RuntimeIssue(changed)
  }
}

export function runtimeAvailability(profiles: Profile[]) {
  try {
    const refs = runtimeReferences(profiles)
    for (const ref of refs) {
      runtimeAuthorization(ref.lock)
      registeredRuntime(ref)
    }
  } catch (error) {
    return error instanceof RuntimeIssue ? error.message : changed
  }
}

function sources(ref: Reference) {
  const config = registeredRuntime(ref)
  const files = new Map<string, Uint8Array>()
  const executable = new Set<string>()
  const collect = (name: string, source: string) => runtimeTree(source, undefined, (path, bytes, program) => {
    const key = name + (path ? '/' + path : '') + (bytes ? '' : '/')
    files.set(key, bytes ?? new Uint8Array())
    if (program) executable.add(key)
  })
  collect('payload', config.source)
  for (const dep of config.dependencies) collect('deps/' + dep.name, dep.source)
  return { files, executable }
}

function received(prefix: string, headers: Record<string, Uint8Array>) {
  const files = new Map<string, Uint8Array>()
  for (const [name, bytes] of Object.entries(headers)) {
    if (!name.startsWith(prefix)) continue
    const path = name.slice(prefix.length)
    if (path === 'payload' || path.startsWith('payload/') || path.startsWith('deps/')) files.set(path, bytes)
  }
  const list = JSON.parse(text(headers[prefix + 'executables.json']))
  requireRuntime(Array.isArray(list) && list.every(portablePath), corrupt)
  return { files, executable: new Set<string>(list) }
}

// Replay the canonical depth-first hash in memory. Directory entries and
// executable bits are covered by the lock even when there are zero file bytes.
function checkResource(name: string, resource: RuntimeLock['payload'], tree: ReturnType<typeof sources>) {
  const hash = resourceHash()
  const dirs = new Set<string>()
  const entries = [...tree.files.keys()].filter(key => key === name || key.startsWith(name + '/'))
  const order = (key: string) => key.replaceAll('/', '\0')
  entries.sort((a, b) => order(a) < order(b) ? -1 : 1)
  for (const key of entries) {
    const dir = key.endsWith('/')
    const path = key.slice(name.length + 1, dir ? -1 : undefined)
    const bytes = tree.files.get(key)!
    if (path) requireRuntime(portablePath(path) && dirs.has(path.split('/').slice(0, -1).join('/')), corrupt)
    else requireRuntime(dir === resource.directory && key === name + (dir ? '/' : ''), corrupt)
    if (dir) {
      requireRuntime(!bytes.length && !tree.executable.has(key), corrupt)
      dirs.add(path)
      hash.directory(path)
    } else hash.file(path, tree.executable.has(key), checksum(bytes), bytes.length)
  }
  requireRuntime(isDeepStrictEqual(hash.finish(resource.directory), {
    sha256: resource.sha256, directory: resource.directory, files: resource.files, bytes: resource.bytes,
  }), corrupt)
  return entries
}

// With headers, verify the received bytes without a local catalog, local
// redistribution grants, temporary extraction or running any received code.
export function archiveRuntime(ref: Reference, headers?: Record<string, Uint8Array>) {
  const { lock } = ref
  const prefix = 'runtime/tools/' + lock.id + '/'
  requireRuntime(lock.platform === process.platform && lock.arch === process.arch &&
    isDeepStrictEqual(interpreter(lock.runtime), lock.interpreter), corrupt)
  const notice = headers ? text(headers[prefix + 'LICENSE.txt']) : runtimeAuthorization(lock)
  requireRuntime(notice.trim() && publicText(notice), corrupt)
  const tree = headers ? received(prefix, headers) : sources(ref)
  const names = [
    ...checkResource('payload', lock.payload, tree),
    ...lock.dependencies.flatMap(d => checkResource('deps/' + d.name, d, tree)),
  ]
  requireRuntime(tree.files.size === names.length && [...tree.executable].every(k => tree.files.has(k)), corrupt)
  const members: Member[] = names.map(path => ({
    path: prefix + path, data: tree.files.get(path)!, executable: tree.executable.has(path),
  }))
  members.push(
    { path: prefix + 'executables.json', data: json([...tree.executable].sort()), executable: false },
    { path: prefix + 'manifest.json', data: json(lock), executable: false },
    { path: prefix + 'LICENSE.txt', data: Buffer.from(notice), executable: false },
  )
  return {
    members,
    manifest: { id: lock.id, path: prefix, sha256: lock.sha256, bundleSha256: bundleDigest(lock, notice) },
  }
}
