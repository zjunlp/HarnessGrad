import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { link, lstat, open, unlink } from 'node:fs/promises'
import { request, type IncomingMessage } from 'node:http'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { json } from 'node:stream/consumers'
import { pipeline } from 'node:stream/promises'
import type { Run } from '../contract.ts'

export class CliError extends Error {}

export const home = resolve(process.env.HG_PREVIEW_DIR || join(homedir(), '.local/share/harnessgrad/preview'))
export const descriptor = join(home, 'service.json')

export async function privateDirectory(path: string) {
  const dir = await lstat(path)
  if (!dir.isDirectory() || dir.uid !== process.getuid?.() || dir.mode & 0o077)
    throw new CliError('请使用当前用户独占的服务目录，权限应为 0700。')
}

async function serviceSocket(): Promise<string> {
  try {
    await privateDirectory(home)
    const file = await open(descriptor, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const info = await file.stat()
      if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid?.() || info.mode & 0o077)
        throw new CliError('service.json 必须为当前用户独占的普通文件，权限应为 0600。')
      const { socket, pid } = JSON.parse(await file.readFile('utf8'))
      if (
        typeof socket !== 'string' ||
        !isAbsolute(socket) ||
        socket !== resolve(socket) ||
        !Number.isSafeInteger(pid) ||
        pid <= 0
      )
        throw new Error()
      await privateDirectory(dirname(socket))
      const target = await lstat(socket)
      if (!target.isSocket() || target.uid !== process.getuid?.()) throw new Error()
      process.kill(pid, 0) // Probe liveness without sending a signal.
      return socket
    } finally {
      await file.close()
    }
  } catch (error) {
    if (error instanceof CliError) throw error
    throw new CliError('无法确认本地服务，请检查 HG_PREVIEW_DIR 和 service.json，确认服务已启动。')
  }
}

export function runPath(id: string) {
  if (!/^[a-zA-Z0-9_-]+$/.test(id)) throw new CliError('运行编号无效。')
  return '/runs/' + id
}

async function response(path: string, body?: object) {
  const socketPath = await serviceSocket()
  const payload = body === undefined ? undefined : JSON.stringify(body)
  const res = await new Promise<IncomingMessage>((done, reject) => {
    const req = request(
      {
        socketPath,
        agent: false,
        method: payload ? 'POST' : 'GET',
        path: '/api/preview' + path,
        headers: payload
          ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
          : {},
      },
      done,
    )
    req.on('error', () => reject(new CliError('本地服务连接失败，请先运行 doctor。')))
    req.end(payload)
  })
  const code = res.statusCode ?? 0
  if (code >= 200 && code < 300) return res
  const problem = (await json(res).catch(() => null)) as { message?: string } | null
  const reason =
    code >= 400 && code < 500 && typeof problem?.message === 'string' ? problem.message : '本地服务请求失败。'
  throw new CliError('HTTP ' + code + ' ' + reason)
}

export async function query<T>(path: string, body?: object): Promise<T> {
  const res = await response(path, body)
  return (await json(res)) as T
}

// The service sends one complete persisted snapshot per SSE event and ends
// the stream at a terminal stage. An interrupted stream can be reopened by ID.
export async function* events(id: string): AsyncGenerator<Run> {
  const res = await response(runPath(id) + '/events')
  try {
    if (res.headers['content-type']?.split(';')[0] !== 'text/event-stream') throw new Error()
    for await (const line of createInterface({ input: res })) {
      if (!line.startsWith('data:')) continue
      const run: Run = JSON.parse(line.slice(5))
      if (run.id !== id) throw new Error()
      yield run
    }
    if (!res.complete) throw new Error()
  } catch {
    throw new CliError('事件流中断，请用 events ' + id + ' 重新连接。')
  } finally {
    res.destroy()
  }
}

export async function download(id: string, destination: string) {
  const res = await response(runPath(id) + '/download')
  const tmp = join(dirname(destination), '.hg-' + randomUUID())
  try {
    if (res.headers['content-type']?.split(';')[0] !== 'application/zip') throw new Error()
    const file = await open(tmp, 'wx+', 0o600)
    try {
      await pipeline(res, async (chunks: AsyncIterable<Buffer>) => {
        for await (const chunk of chunks) await file.writeFile(chunk)
      })
      const magic = Buffer.alloc(4)
      await file.read(magic, 0, magic.length, 0)
      if (!res.complete || magic.readUInt32LE() !== 0x04034b50) throw new Error()
      // Publish in the destination directory only after a complete response.
      // A hard link never replaces a pre-existing file or symbolic link.
      await link(tmp, destination)
    } finally {
      await file.close()
      await unlink(tmp)
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST')
      throw new CliError('目标文件已存在，请另选文件名。')
    throw new CliError('无法保存完整 ZIP，请检查服务、目标目录和写入权限。')
  } finally {
    res.destroy()
  }
}
