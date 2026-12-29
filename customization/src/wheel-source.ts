// The resolver is a subprocess with no service settings, credentials or direct
// upstream URLs. The host checks each actual external request, including those
// for indirect dependencies. Local preparation does not start a server.
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { lstat, readFile, realpath, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage } from 'node:http'
import https from 'node:https'
import { isAbsolute, join, resolve } from 'node:path'
import { buffer } from 'node:stream/consumers'
import { promisify } from 'node:util'
import { unzipSync } from 'fflate'
import type { WheelSet } from './project-contract.ts'
import { sha256 } from './dependency-files.ts'
import { publicAddress } from './research-client.ts'
import { researchSecret, safeOutbound } from './research-privacy.ts'

export type PackageDiagnostic = {
  component?: string
  source: 'wheelhouse' | 'pypi' | 'analysis-profile'
  argv: string[]
  exitCode: number | null
  signal?: string
  errorCode?: string
  stdout?: string
  stderr?: string
  unavailable?: string[]
}

export type PackageAccess = {
  component?: string
  diagnostics?: PackageDiagnostic[]
  signal?: AbortSignal
  authorize?: (url: URL) => void
  // Standalone install/verify uses its own explicit choice, independent of the service.
  allowDownload?: boolean
}
export class DependencyError extends Error {}
const index = 'https://pypi.org/simple'
const wheelHost = 'https://files.pythonhosted.org'
const wheelName = /^[A-Za-z0-9][A-Za-z0-9.!+_-]*\.whl$/
const downloadFailure = '无法取得或核实 PyPI 的二进制包，请核对来源、网络和版本。'
const run = promisify(execFile)

// Keep the resolver's actual output, including successful warnings. Scratch
// paths, the operator's wheelhouse and the one-use proxy URL are host-only.
export async function runResolver(
  argv: string[], root: string, access: PackageAccess, source: PackageDiagnostic['source'],
) {
  const { component, signal, diagnostics } = access
  const record = (exitCode: number | null, result: {
    stdout?: string; stderr?: string; signal?: string; code?: unknown
  }) => {
    if (!diagnostics) return
    const replacements = new Map([[root, '<scratch>']])
    for (const [key, label] of [['--find-links', '<wheelhouse>'], ['--python', '<python>'], ['--default-index', '<index>']]) {
      const i = argv.indexOf(key)
      if (i < 0) continue
      const value = argv[i + 1]
      replacements.set(value, label)
      if (key === '--default-index') replacements.set(new URL(value).pathname.split('/')[1], '<session>')
    }
    const project = (value: string) => {
      for (const [actual, label] of replacements) {
        value = value.replaceAll(actual, label).replaceAll(encodeURI(actual), label)
      }
      return value
    }
    const item: PackageDiagnostic = {
      ...(component && { component }), source, argv: ['uv', ...argv.map(project)], exitCode,
      ...(result.signal && { signal: result.signal }),
      ...(typeof result.code === 'string' && { errorCode: result.code }),
    }
    for (const key of ['stdout', 'stderr'] as const) {
      const text = result[key]
      if (typeof text !== 'string') (item.unavailable ??= []).push(key + ' 未取得。')
      else if (researchSecret(text)) (item.unavailable ??= []).push(key + ' 含受保护内容。')
      else item[key] = project(text)
    }
    if (result.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER')
      (item.unavailable ??= []).push('解析器输出超过接收上限，结果已截断。')
    diagnostics.push(item)
  }
  try {
    const result = await run('uv', argv, {
      cwd: root, signal,
      env: {
        PATH: process.env.PATH, HOME: root, TMPDIR: root,
        HTTP_PROXY: 'http://127.0.0.1:0', HTTPS_PROXY: 'http://127.0.0.1:0', NO_PROXY: '127.0.0.1',
      },
    })
    record(0, result)
  } catch (error) {
    const failure = error as { code?: unknown; stdout?: string; stderr?: string }
    record(typeof failure.code === 'number' ? failure.code : null, failure)
    throw error
  }
}

function wheelSources(access: PackageAccess = {}) {
  const local = process.env.HG_CUSTOMIZATION_WHEELHOUSE?.trim()
  const enabled = access.allowDownload ?? (process.env.HG_CUSTOMIZATION_ONLINE_PACKAGES?.trim() === '1')
  return { local, online: !local && enabled }
}

export function wheelHosts() {
  return wheelSources().online ? [new URL(index).host, new URL(wheelHost).host] : []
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
    throw new DependencyError('未能从 ' + url.host + ' 取得完整响应，请核对连接后重试。')
  }
}

type Wheel = { url: URL; checksum: string; download?: string }

async function downloadWheel(file: Wheel, root: string, signal: AbortSignal, access: PackageAccess) {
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
  const path = join(root, randomUUID())
  await writeFile(path, content, { flag: 'wx', mode: 0o400, signal })
  return path
}

// A private loopback Simple API keeps URLs and redirect handling under host
// control. Only previously advertised wheels can be requested by the resolver.
// No sdist, script, metadata side channel, credential, redirect or extra index.
async function withIndex(root: string, access: PackageAccess, install: (indexUrl: string, signal: AbortSignal) => Promise<void>) {
  const stop = new AbortController()
  const signal = access.signal ? AbortSignal.any([access.signal, stop.signal]) : stop.signal
  const prefix = '/' + randomUUID() + '/'
  const files = new Map<string, Wheel>()
  const service = createServer(async (req, res) => {
    const path = req.url ?? ''
    if (req.method !== 'GET' || !path.startsWith(prefix)) return res.writeHead(404).end()
    // If uv abandons a request, stop that transfer. A retry must not wait
    // on the same stalled connection. Only completed downloads can be reused.
    const client = new AbortController()
    res.once('close', () => { if (!res.writableEnded) client.abort() })
    const active = AbortSignal.any([signal, client.signal])
    try {
      const file = files.get(path)
      if (file) {
        // uv can fetch a wheel separately for resolution and installation.
        // Both requests see the same verified file in this operation's scratch directory.
        file.download ??= await downloadWheel(file, root, active, access)
        const content = await readFile(file.download)
        res.writeHead(200, { 'Content-Length': content.length }).end(content)
        return
      }
      const name = /^([a-z0-9]+(?:-[a-z0-9]+)*)\/$/.exec(path.slice(prefix.length))?.[1]
      if (!name) return res.writeHead(404).end()
      const data = await request(new URL(index + '/' + name + '/'), active, access)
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
        if (!files.has(local)) files.set(local, { url, checksum })
        choices.push({ filename, url: local, hashes: { sha256: checksum }, 'requires-python': item['requires-python'] })
      }
      res.writeHead(200, { 'Content-Type': 'application/vnd.pypi.simple.v1+json' })
        .end(JSON.stringify({ meta: { 'api-version': '1.0' }, name, files: choices }))
    } catch (error) {
      if (client.signal.aborted) return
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
  const { local, online } = wheelSources(access)
  if (lock) await writeFile(constraints, lock.pins.join('\n') + '\n', { mode: 0o600, flag: 'wx' })
  const install = async (options: string[], signal = access.signal) => {
    signal?.throwIfAborted()
    try {
      // Keep the staged RECORD independent of the resolver's cache and local wheel paths.
      await runResolver(['pip', 'install', '--no-config', '--no-python-downloads', '--no-cache', '--no-sources',
        '--no-installer-metadata', '--only-binary', ':all:', '--link-mode', 'copy', '--python', python,
        '--target', destination, ...options, ...(lock ? ['--constraints', constraints] : []), '--', ...requests],
        root, { ...access, signal }, local ? 'wheelhouse' : 'pypi')
    } catch (error) {
      signal?.throwIfAborted()
      if ((error as NodeJS.ErrnoException).code === 'ENOENT')
        throw new DependencyError('找不到 uv，请在受信宿主机安装 uv 后重试。')
      throw new DependencyError('无法为当前 Python 解析或取得兼容的 wheel 和间接依赖。请核对声明、包源连接和平台。')
    }
  }
  // A trusted offline mirror may reproduce a PyPI lock. Never take names
  // from a local wheelhouse or its lock to a public server as a fallback.
  if (local) {
    const dir = isAbsolute(local) && await lstat(local).catch(() => undefined)
    if (!dir || !dir.isDirectory() || dir.mode & 0o002 || await realpath(local).catch(() => '') !== resolve(local))
      throw new DependencyError('无法读取 HG_CUSTOMIZATION_WHEELHOUSE。请提供本机受信 wheel 目录的绝对路径。')
    await install(['--offline', '--no-index', '--find-links', local])
    return { destination, source: lock?.source ?? 'wheelhouse' as const }
  }
  if (lock?.source === 'wheelhouse')
    throw new DependencyError('此依赖来自本地目录。请设置 HG_CUSTOMIZATION_WHEELHOUSE，不能从 PyPI 恢复。')
  if (!online) throw new DependencyError(access.allowDownload === false
    ? '本机缺少所需包。请提供本地 wheel 目录，或在 install 或 verify 时加 --allow-package-download 允许从 PyPI 下载。'
    : '本机缺少所需包。请配置本地 wheel 目录，或由部署者设置 HG_CUSTOMIZATION_ONLINE_PACKAGES=1 启用 PyPI。')
  if (!access.authorize) throw new DependencyError('本地缺少所需包，未授权联网查包。可使用本地 wheel 目录。')
  await withIndex(root, access, (url, signal) => install(['--default-index', url], signal))
  return { destination, source: 'pypi' as const }
}
