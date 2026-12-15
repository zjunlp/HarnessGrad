import { randomUUID, createHash } from 'node:crypto'
import { constants, createWriteStream } from 'node:fs'
import { chmod, lstat, mkdir, open, realpath, rm, type FileHandle } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { getDefaultHighWaterMark } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { Source } from '../contract.ts'
import { firstSentence } from './research-evidence.ts'
import { researchSecret } from './research-privacy.ts'
import { documentResponse } from './research-client.ts'
import { extractSource } from './research-extract.ts'

type Part = 'original' | 'text.txt'

async function directory(runId: string, id?: string, create = false) {
  if (!/^[a-zA-Z0-9_-]+$/.test(runId) || !id || !/^[a-f0-9-]+$/.test(id)) throw new Error()
  let dir = resolve(process.env.HG_PREVIEW_DIR || join(homedir(), '.local/share/harnessgrad/preview'))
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
  for (const part of ['original', 'text.txt'] as const) {
    signal.throwIfAborted()
    const { file } = await openPart(runId, source, part, signal)
    await file.close()
  }
}

export async function sourceMounts(runId: string, sources: Source[], signal?: AbortSignal) {
  const args: string[] = []
  const handles: FileHandle[] = []
  const items = []
  try {
    for (const source of sources) {
      signal?.throwIfAborted()
      if (!source.id) continue
      const root = '/sources/' + source.id
      for (const part of ['original', 'text.txt'] as const) {
        const { file } = await openPart(runId, source, part, signal)
        // Child stdio slots 0–2 are reserved for the analysis worker.
        args.push('--ro-bind-fd', String(3 + handles.length), root + '/' + part)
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
        path: root + '/original',
        text_path: root + '/text.txt',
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
  const { file, size } = await openPart(runId, source, 'text.txt', signal)
  try {
    if (offset > size) throw new Error()
    const buffer = Buffer.alloc(Math.min(size - offset, length, getDefaultHighWaterMark(false)))
    const { bytesRead } = await file.read(buffer, 0, buffer.length, offset)
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
    const text = decoder.decode(buffer.subarray(0, bytesRead), { stream: offset + bytesRead < size })
    if ((!text && offset < size) || researchSecret(text)) throw new Error()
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

function format(url: URL, header = '') {
  const name = decodeURIComponent(url.pathname.split('/').pop() || '')
  const extension = name.split('.').pop()?.toLowerCase() ?? ''
  let mime = header.split(';')[0].trim().toLowerCase()
  if (!mime || mime === 'application/octet-stream' || (mime === 'text/plain' && extension in types))
    mime = types[extension]
  if (
    !mime ||
    !/^(?:text\/(?:plain|csv|tab-separated-values|markdown|html|xml|yaml)|application\/(?:pdf|csv|json|xml|yaml|x-ndjson|[\w.-]+\+(?:xml|json)))$/.test(
      mime,
    )
  )
    throw new Error()
  const suffix = Object.keys(types).find((key) => types[key] === mime) ?? 'txt'
  const base = name
    .replace(/\.[^.]*$/, '')
    .replace(/[^\p{L}\p{N}_-]+/gu, '-')
    .replace(/^[-_]+|[-_]+$/g, '')
  const filename = (base || 'source') + '.' + suffix
  const charset = /;\s*charset\s*=\s*["']?([\w.-]+)/i.exec(header)?.[1]
  return { filename, mime, type: charset ? mime + '; charset=' + charset : mime }
}

export async function download(
  runId: string,
  value: string,
  signal: AbortSignal,
  codexBin?: string,
  privateInput?: unknown,
  proxy?: URL,
  idPrefix = '',
): Promise<Source> {
  const limit = Number(process.env.HG_PREVIEW_DOWNLOAD_BYTES?.trim() || Number.MAX_SAFE_INTEGER)
  if (!Number.isSafeInteger(limit) || limit <= 0) throw new Error()
  const { response, url } = await documentResponse(value, signal, privateInput, proxy)
  const id = idPrefix + randomUUID()
  let dir: string | undefined
  try {
    const { filename, mime, type } = format(url, response.headers['content-type'])
    const declared = Number(response.headers['content-length'])
    if (declared > limit) throw new Error()
    dir = await directory(runId, id, true)
    const raw = join(dir, 'original')
    const text = join(dir, 'text.txt')
    const rawHash = createHash('sha256')
    let bytes = 0
    await pipeline(
      response,
      async function* count(chunks) {
        for await (const chunk of chunks) {
          bytes += chunk.length
          if (bytes > limit) throw new Error()
          rawHash.update(chunk)
          yield chunk
        }
      },
      createWriteStream(raw, { flags: 'wx', mode: 0o600 }),
      { signal },
    )
    if (!bytes || (Number.isFinite(declared) && bytes !== declared)) throw new Error()
    const metadata = await extractSource({ raw, text, mediaType: type, signal, codexBin })
    await chmod(raw, 0o400)
    await chmod(text, 0o400)
    const title = metadata.title?.replace(/\s+/g, ' ').trim() || filename
    if (researchSecret(title)) throw new Error()
    const extracted = await open(text, constants.O_RDONLY | constants.O_NOFOLLOW)
    const textSha256 = await digest(extracted, signal).finally(() => extracted.close())
    const source = {
      id,
      title,
      url: url.href,
      filename,
      mediaType: mime,
      bytes,
      excerpt: '',
      sha256: rawHash.digest('hex'),
      textSha256,
      accessedAt: Date.now(),
    }
    const first = await passage(runId, source, 0, undefined, signal)
    source.excerpt = firstSentence(first.text)
    signal.throwIfAborted()
    return source
  } catch (error) {
    if (dir) await rm(dir, { force: true, recursive: true })
    throw error
  } finally {
    response.destroy()
  }
}
