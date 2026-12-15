import https from 'node:https'
import http, { type IncomingMessage } from 'node:http'
import { publicAddress, publicUrl } from './research-client.ts'
import { checkBytes, github, type GitReader } from './registry-source.ts'
import type { BinaryReader, DiscoveryReader } from './discovery-contract.ts'

export type DiscoveryTransport = { read: DiscoveryReader; bytes: BinaryReader; git: GitReader }
const hosts = new Set([
  'skills.sh',
  'skillsmp.com',
  'clawhub.ai',
  'api-skillnet.openkg.cn',
  'registry.modelcontextprotocol.io',
  'robot-opensauce.com',
])
const publishedHttpOrigin = 'http://api-skillnet.openkg.cn'
// A deployment can allow this single directory lookup from Console. Never
// retry a failed TLS request over HTTP or use plain HTTP for component files.
export function manualSkillNet() {
  return process.env.HG_CUSTOMIZATION_SKILLNET_URL?.replace(/\/+$/, '') === publishedHttpOrigin
}

export function manualQuery(url: URL) {
  return manualSkillNet() && url.origin === publishedHttpOrigin && url.pathname === '/v1/search'
}

const retry = new Map<string, number>()

// Only fixed catalog hosts. A listing never chooses a download endpoint,
// and credentials or cookies from the Console aren't forwarded.
export function discoveryTransport(signal: AbortSignal): DiscoveryTransport {
  const request = async (url: URL, lookup = false) => {
    signal.throwIfAborted()
    const manual = lookup && manualQuery(url)
    const mirror = URL.parse(process.env.HG_CUSTOMIZATION_SKILLNET_URL || '')
    if (
      (!manual && url.protocol !== 'https:') ||
      url.username ||
      url.password ||
      url.port ||
      (!hosts.has(url.hostname) && (!mirror || publicUrl(mirror.href).origin !== url.origin))
    )
      throw new Error('插件服务地址不可用。')
    if ((retry.get(url.hostname) ?? 0) > Date.now()) throw new Error('插件平台要求稍后再试。')
    const res = await new Promise<IncomingMessage>((resolve, reject) => {
      const client = manual ? http : https
      client
        .get(
          url,
          {
            signal,
            agent: false,
            family: 4,
            lookup: publicAddress,
            headers: { 'User-Agent': 'HarnessGrad/1.0 (plugin discovery)', 'Accept-Encoding': 'identity' },
          },
          resolve,
        )
        .on('error', reject)
    })
    if (res.statusCode !== 200) {
      res.destroy()
      const after = res.headers['retry-after']
      if (after && (res.statusCode === 429 || res.statusCode === 503)) {
        const until = /^\d+$/.test(after) ? Date.now() + Number(after) * 1000 : Date.parse(after)
        if (Number.isFinite(until)) retry.set(url.hostname, until)
      }
      if (res.statusCode === 429) throw new Error('插件平台限流，请稍后重试。')
      if (res.statusCode === 401 || res.statusCode === 403)
        throw new Error('来源需要授权，无法匿名下载。可在获得授权后手动导入 ZIP。')
      throw new Error('插件平台返回 HTTP ' + res.statusCode + '。')
    }
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of res) {
      size += chunk.length
      checkBytes(size)
      chunks.push(chunk)
    }
    return Buffer.concat(chunks)
  }
  return {
    read: async (url) => JSON.parse((await request(url, true)).toString('utf8')),
    bytes: (url) => request(url),
    git: (path) => github(path, signal),
  }
}
