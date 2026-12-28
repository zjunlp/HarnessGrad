import { randomUUID, createHash } from 'node:crypto'
import { closeSync, constants, createWriteStream, fstatSync, openSync, readFileSync, realpathSync } from 'node:fs'
import { chmod, lstat, mkdir, open, realpath, rm, writeFile, type FileHandle } from 'node:fs/promises'
import { join } from 'node:path'
import { getDefaultHighWaterMark } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { AnalysisOutput, ResearchAccess, Source } from '../contract.ts'
import { firstSentence } from './research-evidence.ts'
import { researchSecret } from './research-privacy.ts'
import { documentResponse, type OutboundGate } from './research-client.ts'
import { extractSource } from './research-extract.ts'
import { customizationHome } from './state-paths.ts'

type Part = 'original' | 'text.txt'
export class SensitiveSource extends Error {}
export class IncompleteCleanup extends Error {}

export class SourceRangeError extends Error {
  totalBytes: number
  reason: 'offset' | 'boundary' | 'length'

  constructor(reason: SourceRangeError['reason'], totalBytes: number) {
    super({
      offset: 'offset 超出正文长度。请从 0 或上次返回的 nextOffset 开始。',
      boundary: 'offset 位于 UTF-8 字符中间。请使用返回的 nextOffset，或用 find 定位原文字串。',
      length: 'length 不足以读取一个完整的 UTF-8 字符。请扩大长度或省略 length。',
    }[reason])
    this.reason = reason
    this.totalBytes = totalBytes
  }
}

// Legacy downloads always included text.txt. Only explicitly raw snapshots
// can omit it. A disappearing projection must never look like a raw download.
export function hasProjection(source: Source) {
  return !!source.textSha256 || !source.extraction || ['ready', 'empty'].includes(source.extraction)
}

function parts(source: Source): Part[] {
  return hasProjection(source) ? ['original', 'text.txt'] : ['original']
}

// These are virtual paths in the analysis sandbox, never host paths.
export function analysisPaths(source: Source) {
  const root = '/sources/' + source.id
  return { path: root + '/original', ...(hasProjection(source) && { text_path: root + '/text.txt' }) }
}

async function directory(runId: string, id?: string, create = false) {
  if (!/^[a-zA-Z0-9_-]+$/.test(runId) || !id || !/^[a-f0-9-]+$/.test(id)) throw new Error()
  let dir = customizationHome()
  if (create) await mkdir(dir, { recursive: true, mode: 0o700 })
  dir = await realpath(dir)
  for (const segment of ['sources', runId, id]) {
    dir = join(dir, segment)
    if (create) {
      try {
        await mkdir(dir, { mode: 0o700 })
      } catch (error) {
        if (segment === id || (error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      }
    }
    if (!(await lstat(dir)).isDirectory()) throw new Error()
  }
  return dir
}

async function digest(file: FileHandle, signal?: AbortSignal) {
  const hash = createHash('sha256')
  const buffer = Buffer.alloc(getDefaultHighWaterMark(false))
  let position = 0
  for (;;) {
    signal?.throwIfAborted()
    const { bytesRead } = await file.read(buffer, 0, buffer.length, position)
    if (!bytesRead) break
    hash.update(buffer.subarray(0, bytesRead))
    position += bytesRead
  }
  return hash.digest('hex')
}

// Trial assembly is synchronous. Pin the same immutable original used for
// research and validate its bytes before making an in-memory FileTask.
export function readSelectedOriginal(runId: string, item: Pick<AnalysisOutput, 'id' | 'bytes' | 'sha256'>) {
  if (!/^[a-zA-Z0-9_-]+$/.test(runId) || !/^[a-f0-9-]+$/.test(item.id)) throw new Error()
  const path = join(realpathSync(customizationHome()), 'sources', runId, item.id, 'original')
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.nlink !== 1 || stat.size !== item.bytes ||
      realpathSync('/proc/self/fd/' + fd) !== path) throw new Error()
    const data = readFileSync(fd)
    if (data.length !== item.bytes || createHash('sha256').update(data).digest('hex') !== item.sha256) throw new Error()
    return data
  } finally {
    closeSync(fd)
  }
}

// Publish only when every explicitly selected file has been written. The
// untrusted name is metadata, never a host path.
export async function retainAnalysisFiles(
  runId: string, files: { output: AnalysisOutput; data: Buffer }[], signal: AbortSignal, permitted: () => boolean,
) {
  const dirs: string[] = []
  try {
    for (const { output, data } of files) {
      signal.throwIfAborted()
      if (!permitted()) throw new Error()
      const dir = await directory(runId, output.id, true)
      dirs.push(dir)
      await writeFile(join(dir, 'original'), data, { flag: 'wx', mode: 0o400, signal })
    }
    signal.throwIfAborted()
    if (!permitted()) throw new Error()
  } catch (error) {
    const cleaned = await Promise.allSettled(dirs.map(dir => rm(dir, { recursive: true, force: true })))
    if (cleaned.some(result => result.status === 'rejected')) throw new IncompleteCleanup()
    throw error
  }
}

// Recheck changed files from their open descriptors. A paged read of the same
// immutable file should not have to hash the whole document on every call.
const checked = new WeakMap<Source, Partial<Record<Part, string>>>()

async function openPart(runId: string, source: Source, part: Part, signal?: AbortSignal) {
  const path = join(await directory(runId, source.id), part)
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stats = await file.stat()
    if (
      !stats.isFile() ||
      stats.nlink !== 1 ||
      (part === 'original' && stats.size !== source.bytes) ||
      (await realpath('/proc/self/fd/' + file.fd)) !== path
    )
      throw new Error()
    const expected = part === 'original' ? source.sha256 : source.textSha256
    if (expected) {
      const key = [stats.dev, stats.ino, stats.ctimeMs, expected].join(':')
      const seen = checked.get(source) ?? {}
      if (seen[part] !== key && (await digest(file, signal)) !== expected) throw new Error()
      seen[part] = key
      checked.set(source, seen)
    }
    return { file, size: stats.size }
  } catch (error) {
    await file.close()
    throw error
  }
}

// The caller first looks up the Source in the requested run's own records.
// Never use a remote filename, request path or URL as a filesystem path.
export async function openResearchFile(runId: string, source: Source) {
  const { file } = await openPart(runId, source, 'original')
  return file.createReadStream()
}

// Reuse the same descriptor, identity and digest checks as a download, without
// streaming file contents to the caller or mounting a whole set at once.
export async function checkResearchFile(runId: string, source: Source, signal: AbortSignal) {
  for (const part of parts(source)) {
    signal.throwIfAborted()
    const { file } = await openPart(runId, source, part, signal)
    await file.close()
  }
}

export async function sourceMounts(runId: string, sources: Source[], signal?: AbortSignal, firstFd = 3) {
  const args: string[] = []
  const handles: FileHandle[] = []
  const items = []
  try {
    for (const source of sources) {
      signal?.throwIfAborted()
      if (!source.id) continue
      const root = '/sources/' + source.id
      for (const part of parts(source)) {
        const { file } = await openPart(runId, source, part, signal)
        // Named outputs reserve a separate pipe before source descriptors.
        args.push('--ro-bind-fd', String(firstFd + handles.length), root + '/' + part)
        handles.push(file)
      }
      const { id, title, url, filename, mediaType, bytes } = source
      items.push({
        id,
        title,
        url,
        filename,
        mediaType,
        bytes,
        ...analysisPaths(source),
        extraction: source.extraction,
        sha256: source.sha256,
      })
    }
    return { args, items, handles }
  } catch (error) {
    await Promise.allSettled(handles.map((file) => file.close()))
    throw error
  }
}

// Offsets are UTF-8 byte positions. One ordinary stream buffer per read keeps
// memory independent of document length. An incomplete codepoint stays for
// the next request. No data is silently discarded between reads.
export async function passage(
  runId: string,
  source: Source,
  offset = 0,
  length = getDefaultHighWaterMark(false),
  signal?: AbortSignal,
) {
  if (!hasProjection(source)) throw new Error()
  const { file, size } = await openPart(runId, source, 'text.txt', signal)
  try {
    if (offset > size) throw new SourceRangeError('offset', size)
    const buffer = Buffer.alloc(Math.min(size - offset, length, getDefaultHighWaterMark(false)))
    const { bytesRead } = await file.read(buffer, 0, buffer.length, offset)
    if (bytesRead && (buffer[0] & 0xc0) === 0x80) throw new SourceRangeError('boundary', size)
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
    const text = decoder.decode(buffer.subarray(0, bytesRead), { stream: offset + bytesRead < size })
    if (researchSecret(text)) throw new SensitiveSource()
    if (!text && offset < size) throw new SourceRangeError('length', size)
    const next = offset + Buffer.byteLength(text)
    return {
      id: source.id,
      title: source.title,
      url: source.url,
      text,
      offset,
      nextOffset: next < size ? next : undefined,
      totalBytes: size,
    }
  } finally {
    await file.close()
  }
}

const types: Record<string, string> = {
  pdf: 'application/pdf',
  csv: 'text/csv',
  tsv: 'text/tab-separated-values',
  json: 'application/json',
  jsonl: 'application/x-ndjson',
  html: 'text/html',
  htm: 'text/html',
  md: 'text/markdown',
  txt: 'text/plain',
  xml: 'application/xml',
  yaml: 'application/yaml',
  yml: 'application/yaml',
}

function supportsText(mime: string) {
  return /^(?:text\/(?:plain|csv|tab-separated-values|markdown|html|xml|yaml)|application\/(?:pdf|csv|json|xml|yaml|x-ndjson|[\w.-]+\+(?:xml|json)))$/.test(
    mime,
  )
}

function format(url: URL, header = '') {
  const name = decodeURIComponent(url.pathname.split('/').pop() || '')
  const extension = name.includes('.') ? name.split('.').pop()!.toLowerCase() : ''
  let mime = header.split(';')[0].trim().toLowerCase()
  if (!mime || mime === 'application/octet-stream' || mime === 'text/plain')
    mime = Object.hasOwn(types, extension) ? types[extension] : mime || 'application/octet-stream'
  // A downloaded filename is metadata only. Never expose active program
  // formats as a binary data file or install or unpack an attachment.
  if (
    !/^[\w.+-]+\/[\w.+-]+$/.test(mime) ||
    /(?:executable|javascript|x-sharedlib|x-msdownload|x-shellscript|x-dosexec|x-python|x-sh$|wasm)/.test(
      mime,
    ) ||
    /^(exe|com|bat|cmd|dll|so|msi|scr|sh|bash|ps1|vbs|js|mjs|cjs|py|pyc|jar|wasm)$/.test(extension)
  )
    throw new Error()
  const suffix =
    Object.keys(types).find((key) => types[key] === mime) ??
    (/^[a-z0-9]{1,16}$/.test(extension) ? extension : 'bin')
  const base = name
    .replace(/\.[^.]*$/, '')
    .replace(/[^\p{L}\p{N}_-]+/gu, '-')
    .replace(/^[-_]+|[-_]+$/g, '')
  const filename = (base || 'source') + '.' + suffix
  const charset = /;\s*charset\s*=\s*["']?([\w.-]+)/i.exec(header)?.[1]
  return { filename, mime, charset }
}

// Extract only from a complete original. Never overwrite a recorded
// projection or publish an incomplete one. A retry may follow a parser
// installation or an interrupted extraction without contacting the origin.
export async function projectText(
  runId: string,
  source: Source,
  signal: AbortSignal,
  charset = source.charset,
  initial = false,
) {
  if (hasProjection(source)) return
  if (!supportsText(source.mediaType ?? '')) {
    source.extraction = 'unsupported'
    return
  }
  if (!initial) await checkResearchFile(runId, source, signal)
  const dir = await directory(runId, source.id)
  const raw = join(dir, 'original')
  const text = join(dir, 'text.txt')
  const mediaType = source.mediaType! + (charset ? '; charset=' + charset : '')
  let created = false
  try {
    const metadata = await extractSource({ raw, text, mediaType, signal })
    created = true
    await chmod(text, 0o400)
    const extracted = await open(text, constants.O_RDONLY | constants.O_NOFOLLOW)
    const textSha256 = await digest(extracted, signal).finally(() => extracted.close())
    const projected: Source = { ...source, textSha256 }
    const first = await passage(runId, projected, 0, undefined, signal)
    signal.throwIfAborted()
    // Download receipts retain the original title and excerpt on later reads.
    if (initial) {
      const title = metadata.title?.replace(/\s+/g, ' ').trim()
      if (title && !researchSecret(title)) source.title = title
      source.excerpt = firstSentence(first.text)
    }
    source.textSha256 = textSha256
    if (charset) source.charset = charset
    source.extraction = first.totalBytes ? 'ready' : 'empty'
  } catch (error) {
    if (created) await rm(text, { force: true }).catch(() => { throw new IncompleteCleanup() })
    signal.throwIfAborted()
    if (error instanceof SensitiveSource) throw error
    source.extraction = 'failed'
  }
}

// Streaming literal search with byte coordinates. Keep only enough overlap
// to find matches split across reads, including multi-byte characters.
export async function locate(
  runId: string,
  source: Source,
  needle: string,
  offset: number,
  signal: AbortSignal,
) {
  if (!hasProjection(source)) throw new Error()
  const target = Buffer.from(needle)
  const { file, size } = await openPart(runId, source, 'text.txt', signal)
  try {
    if (offset > size) throw new SourceRangeError('offset', size)
    const buffer = Buffer.alloc(getDefaultHighWaterMark(false))
    let tail = Buffer.alloc(0)
    for (;;) {
      signal.throwIfAborted()
      const { bytesRead } = await file.read(buffer, 0, buffer.length, offset)
      if (!bytesRead) return
      const next = Buffer.concat([tail, buffer.subarray(0, bytesRead)])
      const index = next.indexOf(target)
      if (index !== -1) return offset - tail.length + index
      offset += bytesRead
      tail = next.subarray(Math.max(0, next.length - target.length + 1))
    }
  } finally {
    await file.close()
  }
}

export async function download(
  runId: string,
  value: string,
  signal: AbortSignal,
  proxy?: URL,
  idPrefix = '',
  attempt?: ResearchAccess,
  extract = true,
  checkOutbound?: OutboundGate,
): Promise<Source> {
  const access: ResearchAccess = attempt ?? {
    host: new URL(value).hostname,
    route: proxy ? 'proxy' : 'direct',
    stage: 'configuration',
    at: Date.now(),
  }
  const limit = Number(process.env.HG_CUSTOMIZATION_DOWNLOAD_BYTES?.trim() || Number.MAX_SAFE_INTEGER)
  if (!Number.isSafeInteger(limit) || limit <= 0) throw new Error()
  const { response, url } = await documentResponse(value, signal, proxy, access, checkOutbound)
  const id = idPrefix + randomUUID()
  let dir: string | undefined
  try {
    access.stage = 'format'
    const { filename, mime, charset } = format(url, response.headers['content-type'])
    if (researchSecret([filename, mime, charset])) throw new SensitiveSource()
    const declared = Number(response.headers['content-length'])
    if (Number.isSafeInteger(declared) && declared >= 0) access.totalBytes = declared
    access.stage = 'quota'
    if (declared > limit) throw new Error()
    access.stage = 'storage'
    dir = await directory(runId, id, true)
    const raw = join(dir, 'original')
    const rawHash = createHash('sha256')
    let bytes = 0
    let prefix = Buffer.alloc(0)
    access.stage = 'transfer'
    access.bytesReceived = 0
    await pipeline(
      response,
      async function* count(chunks) {
        for await (const chunk of chunks) {
          bytes += chunk.length
          access.bytesReceived = bytes
          if (bytes > limit) {
            access.stage = 'quota'
            throw new Error()
          }
          if (prefix.length < 4) prefix = Buffer.concat([prefix, chunk.subarray(0, 4 - prefix.length)])
          rawHash.update(chunk)
          yield chunk
        }
      },
      createWriteStream(raw, { flags: 'wx', mode: 0o600 }),
      { signal },
    )
    if (!bytes || (Number.isFinite(declared) && bytes !== declared)) throw new Error()
    access.stage = 'format'
    if (/^(7f454c46|0061736d|feedfa(?:ce|cf)|cffaedfe|cefaedfe|4d5a|2321)/.test(prefix.toString('hex')))
      throw new Error()
    access.stage = 'storage'
    await chmod(raw, 0o400)
    const source: Source = {
      id,
      title: filename,
      url: url.href,
      filename,
      mediaType: mime,
      ...(charset && { charset }),
      bytes,
      excerpt: '',
      sha256: rawHash.digest('hex'),
      extraction: 'skipped',
      accessedAt: Date.now(),
      access,
    }
    if (extract) await projectText(runId, source, signal, charset, true)
    signal.throwIfAborted()
    access.stage = 'complete'
    return source
  } catch (error) {
    if (dir) await rm(dir, { force: true, recursive: true }).catch(() => {
      access.stage = 'storage'
      throw new IncompleteCleanup()
    })
    if (error instanceof SensitiveSource) access.stage = 'sensitive'
    throw error
  } finally {
    response.destroy()
  }
}
