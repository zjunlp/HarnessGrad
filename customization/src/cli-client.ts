import { readFileFrame } from './file-values.ts'
import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { link, lstat, open, unlink } from 'node:fs/promises'
import { request, type IncomingMessage } from 'node:http'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { json } from 'node:stream/consumers'
import { pipeline } from 'node:stream/promises'
import type { Run } from '../contract.ts'
import { customizationHome } from './state-paths.ts'
import { formats } from './store-schema.ts'

export class CliError extends Error {
  selectionReview?: Run['selectionReview']
}

export const home = customizationHome()
export const descriptor = join(home, 'service.json')

export async function privateDirectory(path: string) {
  const dir = await lstat(path)
  if (!dir.isDirectory() || dir.uid !== process.getuid?.() || dir.mode & 0o077)
    throw new CliError('请使用当前用户独占的服务目录，权限应为 0700。')
}

type ServiceEndpoint = {
  socket: string
  viewSource?: string
}

let retainedViewSource: string | undefined

export function serviceViewSource(): string | undefined {
  return retainedViewSource
}

async function serviceEndpoint(): Promise<ServiceEndpoint> {
  try {
    await privateDirectory(home)
    const file = await open(descriptor, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const info = await file.stat()
      if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid?.() || info.mode & 0o077)
        throw new CliError('service.json 必须为当前用户独占的普通文件，权限应为 0600。')
      const { socket, pid, formatVersion, viewSource } = JSON.parse(await file.readFile('utf8'))
      if (
        typeof socket !== 'string' ||
        !isAbsolute(socket) ||
        socket !== resolve(socket) ||
        !Number.isSafeInteger(pid) ||
        pid <= 0
      )
        throw new Error()
      if (viewSource !== undefined && (typeof viewSource !== 'string' || !viewSource.trim()))
        throw new Error()
      if (formatVersion !== undefined && formatVersion !== formats.runs) {
        throw new CliError(
          `运行中的本地服务数据格式版本为 ${formatVersion}，当前客户端需要版本 ${formats.runs}。请使用匹配版本的客户端或数据目录。`,
        )
      }
      await privateDirectory(dirname(socket))
      const target = await lstat(socket)
      if (!target.isSocket() || target.uid !== process.getuid?.()) throw new Error()
      process.kill(pid, 0) // Probe liveness without sending a signal.
      retainedViewSource = viewSource
      return { socket, ...(viewSource !== undefined && { viewSource }) }
    } finally {
      await file.close()
    }
  } catch (error) {
    if (error instanceof CliError) throw error
    throw new CliError('无法确认本地服务，请检查 HG_CUSTOMIZATION_DIR 和 service.json，确认服务已启动。')
  }
}

export function runPath(id: string) {
  if (!/^[a-zA-Z0-9_-]+$/.test(id)) throw new CliError('运行编号无效。')
  return '/runs/' + id
}

async function response(path: string, body?: object, extraHeaders?: Record<string, string>) {
  const { socket: socketPath } = await serviceEndpoint()
  const payload = body === undefined ? undefined : JSON.stringify(body)
  const headers: Record<string, string | number> = {
    ...(extraHeaders ?? {}),
    ...(payload
      ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
      : {}),
  }
  const res = await new Promise<IncomingMessage>((done, reject) => {
    const req = request(
      {
        socketPath,
        agent: false,
        method: payload ? 'POST' : 'GET',
        path: '/api/customization' + path,
        headers,
      },
      done,
    )
    req.on('error', () => reject(new CliError('本地服务连接失败，请先运行 doctor。')))
    req.end(payload)
  })
  const code = res.statusCode ?? 0
  if (code >= 200 && code < 300) return res
  const problem = (await json(res).catch(() => null)) as {
    message?: string; conflict?: boolean; selectionReview?: Run['selectionReview']
  } | null
  const reason =
    ((code >= 400 && code < 500) || code === 503) && typeof problem?.message === 'string'
      ? problem.message
      : '本地服务请求失败。'
  const error = new CliError('HTTP ' + code + ' ' + reason)
  if (code === 409 && path.endsWith('/activate') && problem?.conflict === true)
    error.selectionReview = problem.selectionReview
  throw error
}

export async function query<T>(path: string, body?: object): Promise<T> {
  const res = await response(path, body)
  return (await json(res)) as T
}

// The service sends one complete persisted snapshot per SSE event and ends
// the stream at a terminal stage. An interrupted stream can be reopened by ID.
// Enforces a monotonic (authGeneration, sequence) floor per source; on
// auth_changed or viewMeta.source discontinuity, re-fetches an authoritative
// snapshot from /runs/:id and discards any stale lower-generation responses.
export async function* events(id: string, lastEventId?: string): AsyncGenerator<Run> {
  const res = await response(
    runPath(id) + '/events?files=1',
    undefined,
    lastEventId ? { 'Last-Event-ID': lastEventId } : undefined,
  )
  const floorBySource = new Map<string, { authGeneration: number; sequence: number }>()
  let lastSource: string | undefined = retainedViewSource
  const isStale = (meta?: { source: string; sequence: number; authGeneration: number }) => {
    if (!meta) return false
    const floor = floorBySource.get(meta.source)
    if (!floor) return false
    return (
      meta.authGeneration < floor.authGeneration ||
      (meta.authGeneration === floor.authGeneration && meta.sequence < floor.sequence)
    )
  }
  const advanceFloor = (meta?: { source: string; sequence: number; authGeneration: number }) => {
    if (!meta) return
    const prev = floorBySource.get(meta.source)
    if (
      !prev ||
      meta.authGeneration > prev.authGeneration ||
      (meta.authGeneration === prev.authGeneration && meta.sequence > prev.sequence)
    ) {
      floorBySource.set(meta.source, {
        authGeneration: meta.authGeneration,
        sequence: meta.sequence,
      })
    }
  }
  try {
    if (res.headers['content-type']?.split(';')[0] !== 'text/event-stream') throw new Error()
    for await (const line of createInterface({ input: res })) {
      if (!line.startsWith('data:')) continue
      const frame = readFileFrame(line.slice(5).trimStart()) as
        | Run
        | { kind: 'auth_changed'; id: string; viewMeta?: { source: string; sequence: number; authGeneration: number } }
      if ('kind' in frame && frame.kind === 'auth_changed') {
        if (frame.viewMeta) advanceFloor(frame.viewMeta)
        const refreshed = await query<Run>(runPath(id))
        if (refreshed.id !== id) throw new Error()
        if (refreshed.viewMeta) {
          if (isStale(refreshed.viewMeta)) continue
          advanceFloor(refreshed.viewMeta)
          lastSource = refreshed.viewMeta.source
        }
        yield refreshed
        continue
      }
      const run = frame as Run
      if (run.id !== id) throw new Error()
      if (run.viewMeta) {
        if (lastSource !== undefined && run.viewMeta.source !== lastSource) {
          // Source discontinuity: fetch a full authoritative snapshot before yielding.
          const authoritative = await query<Run>(runPath(id))
          if (authoritative.id !== id) throw new Error()
          if (authoritative.viewMeta) {
            if (isStale(authoritative.viewMeta)) continue
            advanceFloor(authoritative.viewMeta)
            lastSource = authoritative.viewMeta.source
          } else {
            lastSource = run.viewMeta.source
          }
          yield authoritative
          continue
        }
        if (isStale(run.viewMeta)) continue
        advanceFloor(run.viewMeta)
        lastSource = run.viewMeta.source
      }
      yield run
    }
    if (!res.complete) throw new Error()
  } catch {
    throw new CliError('事件流中断，请用 events ' + id + ' 重新连接。')
  } finally {
    res.destroy()
  }
}

export type DownloadScope = {
  verification?: 'integrity-only'
  lightweightSha256?: string
  restricted?: boolean
  operationPermissions?: Record<string, boolean>
  opinions?: {
    id: string
    author: string
    purpose: string
    at?: number
    supersedes?: string
    supersededBy?: string
    rebuts?: string
    rebuttedBy?: string[]
    notices?: string[]
    target?: { kind: string; candidate?: number }
    assessment?: string
    action?: string
    decision?: string
    condition?: string
  }[]
  limitations?: string[]
}

export type DownloadReceipt = {
  sha256: string
  format: string
  authGeneration?: number
  scope?: DownloadScope
}

export async function download(
  id: string,
  destination: string,
  target: 'lightweight' | 'environment' | 'standalone' | 'report' | { execution: string; artifact: string } = 'lightweight',
): Promise<DownloadReceipt> {
  const format = typeof target === 'string' ? target : 'artifact'
  const path = typeof target === 'string'
    ? '/download' + (format === 'lightweight' ? '' : '?format=' + encodeURIComponent(format))
    : '/executions/' + encodeURIComponent(target.execution) + '/file?' + new URLSearchParams({ path: target.artifact })
  const res = await response(runPath(id) + path)
  const tmp = join(dirname(destination), '.hg-' + randomUUID())
  const headerHash = typeof res.headers['x-harnessgrad-sha256'] === 'string'
    ? res.headers['x-harnessgrad-sha256'].trim().toLowerCase()
    : undefined
  const authGenRaw = typeof res.headers['x-harnessgrad-auth-generation'] === 'string'
    ? res.headers['x-harnessgrad-auth-generation'].trim()
    : undefined
  const authGeneration = authGenRaw && /^\d+$/.test(authGenRaw) ? Number(authGenRaw) : undefined
  const scopeRaw = typeof res.headers['x-harnessgrad-scope'] === 'string'
    ? res.headers['x-harnessgrad-scope']
    : undefined
  let scope: DownloadScope | undefined
  if (scopeRaw) {
    try {
      scope = JSON.parse(decodeURIComponent(scopeRaw)) as DownloadScope
    } catch {
      /* Ignore malformed optional scope metadata */
    }
  }
  try {
    const contentType = res.headers['content-type']?.split(';')[0]
    if (!headerHash || !/^[a-f0-9]{64}$/.test(headerHash))
      throw new CliError('服务端未返回有效的 X-HarnessGrad-SHA256 摘要，已拒绝保存未核验的交付文件。')
    const type = format === 'artifact' ? 'application/octet-stream' : format === 'report' ? 'application/json' : 'application/zip'
    if (res.headers['x-harnessgrad-delivery-format'] !== format || contentType !== type)
      throw new CliError('返回的交付格式与请求不符，已拒绝保存。')
    if ((format === 'environment' || format === 'standalone') &&
        (scope?.verification !== 'integrity-only' || !/^[a-f0-9]{64}$/.test(scope.lightweightSha256 ?? '')))
      throw new CliError('缺少扩展包的原包摘要或核验范围，已拒绝保存。')
    const hash = createHash('sha256')
    const file = await open(tmp, 'wx+', 0o600)
    try {
      await pipeline(res, async (chunks: AsyncIterable<Buffer>) => {
        for await (const chunk of chunks) {
          hash.update(chunk)
          await file.writeFile(chunk)
        }
      })
      const actualSha256 = hash.digest('hex')
      if (!res.complete) throw new Error()
      if (format !== 'report' && format !== 'artifact') {
        const magic = Buffer.alloc(4)
        await file.read(magic, 0, magic.length, 0)
        if (magic.readUInt32LE() !== 0x04034b50) throw new Error()
      }
      if (actualSha256 !== headerHash) {
        throw new CliError(`交付文件 SHA-256 校验失败：期望 ${headerHash}，实际 ${actualSha256}，已放弃保存。`)
      }
      // Publish in the destination directory only after a complete, digest-verified response.
      // A hard link never replaces a pre-existing file or symbolic link.
      await link(tmp, destination)
      return {
        sha256: actualSha256,
        format,
        ...(authGeneration !== undefined && { authGeneration }),
        ...(scope && { scope }),
      }
    } finally {
      await file.close()
      await unlink(tmp)
    }
  } catch (error) {
    if (error instanceof CliError) throw error
    if ((error as NodeJS.ErrnoException).code === 'EEXIST')
      throw new CliError('目标文件已存在，请另选文件名。')
    throw new CliError('无法保存完整交付文件，请检查服务、摘要、目标目录和写入权限。')
  } finally {
    res.destroy()
  }
}
