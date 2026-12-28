// The resolver is a subprocess with no service settings, credentials or direct
// upstream URLs. The host checks each actual external request, including those
// for indirect dependencies. Local preparation does not start a server.
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { lstat, realpath, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage } from 'node:http'
import https from 'node:https'
import { isAbsolute, join, resolve } from 'node:path'
import { buffer } from 'node:stream/consumers'
import { promisify } from 'node:util'
import { unzipSync } from 'fflate'
import type { WheelSet } from './project-contract.ts'
import { sha256 } from './dependency-files.ts'
import { publicAddress } from './research-client.ts'
import { safeOutbound } from './research-privacy.ts'

export type PackageAccess = { signal?: AbortSignal; authorize?: (url: URL) => void }
export class DependencyError extends Error {}
const index = 'https://pypi.org/simple'
const wheelHost = 'https://files.pythonhosted.org'
const wheelName = /^[A-Za-z0-9][A-Za-z0-9.!+_-]*\.whl$/
const downloadFailure = '无法取得或核实 PyPI 的二进制包，请核对来源、网络和版本。'
const unsupported = '当前仅支持部署方提供的本地 wheel 目录及 https://pypi.org/simple。'
const run = promisify(execFile)

export function wheelSources() {
  return {
    local: process.env.HG_CUSTOMIZATION_WHEELHOUSE?.trim(),
    online: process.env.HG_CUSTOMIZATION_WHEEL_INDEX?.trim().replace(/\/$/, ''),
  }
}

// Display only the supported recipients. Operator configuration may include
// invalid addresses, credentials and private local paths.
export function wheelHosts() {
  return wheelSources().online === index ? [new URL(index).host, new URL(wheelHost).host] : []
}

async function request(url: URL, signal: AbortSignal, access: PackageAccess) {
  signal.throwIfAborted()
  if (!access.authorize || !safeOutbound(url.href)) throw new DependencyError('未获准向包源发送请求。')
  access.authorize(new URL(url))
  signal.throwIfAborted()
  try {
    const res = await new Promise<IncomingMessage>((accept, reject) =>
      https.get(url, {
        agent: false, family: 4, lookup: publicAddress, signal,
        headers: {
          'Accept-Encoding': 'identity', 'User-Agent': 'HarnessGrad/1.0 (wheel preparation)',
          Accept: url.origin === wheelHost ? 'application/octet-stream' : 'application/vnd.pypi.simple.v1+json',
        },
      }, accept).on('error', reject),
    )
    if (res.statusCode !== 200 || (res.headers['content-encoding'] ?? 'identity') !== 'identity') {
      res.destroy()
      throw new DependencyError('包源请求失败，HTTP ' + res.statusCode + '。请核对包名、版本和下载条件。')
    }
    return await buffer(res)
  } catch (error) {
    signal.throwIfAborted()
    if (error instanceof DependencyError) throw error
    throw new DependencyError(downloadFailure)
  }
}

// A private loopback Simple API keeps URLs and redirect handling under host
// control. Only previously advertised wheels can be requested by the resolver.
// No sdist, script, metadata side channel, credential, redirect or extra index.
async function withIndex(access: PackageAccess, install: (indexUrl: string, signal: AbortSignal) => Promise<void>) {
  const stop = new AbortController()
  const signal = access.signal ? AbortSignal.any([access.signal, stop.signal]) : stop.signal
  const prefix = '/' + randomUUID() + '/'
  const files = new Map<string, { url: URL; checksum: string }>()
  const service = createServer(async (req, res) => {
    const path = req.url ?? ''
    if (req.method !== 'GET' || !path.startsWith(prefix)) return res.writeHead(404).end()
    try {
      const file = files.get(path)
      if (file) {
        const content = await request(file.url, signal, access)
        if (sha256(content) !== file.checksum) throw new DependencyError(downloadFailure)
        // Never hand a resolver direct URL requirements from a third party.
        let headers: string
        try {
          const metadata = unzipSync(content, { filter: item => {
            if (!/^[^/]+\.dist-info\/METADATA$/.test(item.name)) return false
            if (item.originalSize > content.length * 1000) throw new Error()
            return true
          } })
          const values = Object.values(metadata)
          if (values.length !== 1) throw new Error()
          headers = Buffer.from(values[0]).toString().split(/\r?\n\r?\n/, 1)[0].replace(/\r?\n[ \t]+/g, ' ')
        } catch { throw new DependencyError(downloadFailure) }
        if (/^Requires-Dist:[^\r\n]*(@|:\/\/)/im.test(headers))
          throw new DependencyError('不支持由第三方组件指定下载地址的间接依赖。')
        res.writeHead(200, { 'Content-Length': content.length }).end(content)
        return
      }
      const name = /^([a-z0-9]+(?:-[a-z0-9]+)*)\/$/.exec(path.slice(prefix.length))?.[1]
      if (!name) return res.writeHead(404).end()
      const data = await request(new URL(index + '/' + name + '/'), signal, access)
      let result
      try { result = JSON.parse(data.toString()) } catch { throw new DependencyError(downloadFailure) }
      if (!Array.isArray(result?.files)) throw new DependencyError(downloadFailure)
      const choices = []
      for (const item of result.files) {
        if (!item || typeof item.filename !== 'string' || typeof item.url !== 'string') continue
        const checksum = item.hashes?.sha256
        const filename = item.filename
        if (!wheelName.test(filename) || !/^[0-9a-f]{64}$/.test(checksum) || item.yanked) continue
        const url = URL.parse(item.url)
        if (!url) continue
        if (url.origin !== wheelHost || url.username || url.password || url.search || url.hash ||
          !url.pathname.startsWith('/packages/') || url.pathname.split('/').at(-1)!.replace(/%2B/ig, '+') !== filename) continue
        const local = prefix + checksum + '/' + filename
        files.set(local, { url, checksum })
        choices.push({ filename, url: local, hashes: { sha256: checksum }, 'requires-python': item['requires-python'] })
      }
      res.writeHead(200, { 'Content-Type': 'application/vnd.pypi.simple.v1+json' })
        .end(JSON.stringify({ meta: { 'api-version': '1.0' }, name, files: choices }))
    } catch (error) {
      res.writeHead(502).end()
      stop.abort(error)
    }
  })
  try {
    service.listen(0, '127.0.0.1')
    await once(service, 'listening')
    const address = service.address()
    if (!address || typeof address === 'string') throw new DependencyError(downloadFailure)
    await install('http://127.0.0.1:' + address.port + prefix, signal)
    signal.throwIfAborted()
  } finally {
    stop.abort()
    service.close()
    service.closeAllConnections()
  }
}

export async function installWheels(
  requests: string[], python: string, root: string, access: PackageAccess, lock?: WheelSet,
) {
  const destination = join(root, 'packages')
  const constraints = join(root, 'constraints.txt')
  const { local, online } = wheelSources()
  if (lock) await writeFile(constraints, lock.pins.join('\n') + '\n', { mode: 0o600, flag: 'wx' })
  const install = async (indexUrl?: string, signal = access.signal) => {
    signal?.throwIfAborted()
    if (!indexUrl) {
      const dir = local && isAbsolute(local) && await lstat(local).catch(() => undefined)
      if (!dir || !dir.isDirectory() || dir.mode & 0o002 || await realpath(local!).catch(() => '') !== resolve(local!))
        throw new DependencyError('无法读取 HG_CUSTOMIZATION_WHEELHOUSE。请提供本机受信 wheel 目录的绝对路径。')
    }
    const options = indexUrl ? ['--default-index', indexUrl] : ['--offline', '--no-index', '--find-links', local!]
    try {
      await run('uv', ['pip', 'install', '--no-config', '--no-python-downloads', '--no-cache', '--no-sources',
        '--only-binary', ':all:', '--link-mode', 'copy', '--python', python, '--target', destination,
        ...options, ...(lock ? ['--constraints', constraints] : []), '--', ...requests],
      {
        cwd: root, signal,
        env: {
          PATH: process.env.PATH, HOME: root, TMPDIR: root,
          // Any connection outside the private index must fail closed.
          HTTP_PROXY: 'http://127.0.0.1:0', HTTPS_PROXY: 'http://127.0.0.1:0', NO_PROXY: '127.0.0.1',
        },
      })
    } catch (error) {
      signal?.throwIfAborted()
      if ((error as NodeJS.ErrnoException).code === 'ENOENT')
        throw new DependencyError('找不到 uv，请在受信宿主机安装 uv 后重试。')
      throw new DependencyError('无法为当前 Python 解析兼容的 wheel 和间接依赖。请核对声明、包源和平台。')
    }
  }
  // A trusted offline mirror may reproduce a PyPI lock. Never take names
  // from a local wheelhouse or its lock to a public server as a fallback.
  if (local || lock?.source === 'wheelhouse') {
    await install()
    return { destination, source: lock?.source ?? 'wheelhouse' as const }
  }
  if (!online) throw new DependencyError('未配置所需的 wheel 来源。')
  if (online !== index) throw new DependencyError(unsupported)
  if (!access.authorize) throw new DependencyError('本地缺少所需包，未授权联网查包。可使用本地 wheel 目录。')
  await withIndex(access, install)
  return { destination, source: 'pypi' as const }
}
