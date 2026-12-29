import https from 'node:https'
import http, { type IncomingMessage } from 'node:http'
import { OutboundBlockedError, publicAddress, publicUrl, type OutboundGate } from './research-client.ts'
import { RequestFailure } from './research-diagnostics.ts'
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

const retry = new Map<string, { status: number; until: number }>()

// Only fixed catalog hosts. A listing never chooses a download endpoint,
// and credentials or cookies from the Console aren't forwarded.
export function discoveryTransport(signal: AbortSignal, checkOutbound?: OutboundGate): DiscoveryTransport {
  const gate = () => {
    const perm = checkOutbound?.()
    if (perm && !perm.allowed) throw new OutboundBlockedError(perm.reason)
  }
  const request = async (url: URL, lookup = false) => {
    signal.throwIfAborted()
    gate()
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
    const operation = lookup ? '读取插件目录' : '下载插件发布包'
    const wait = retry.get(url.hostname)
    if (wait && wait.until > Date.now())
      throw new RequestFailure(wait.status === 429 ? 'rate_limit' : 'upstream', wait.status, wait.until)
        .during('请求', true)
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
        .on('error', (error) => reject(RequestFailure.transport(error).during(operation)))
    })
    if (res.statusCode !== 200) {
      res.destroy()
      const failure = RequestFailure.http(res.statusCode, res.headers['retry-after'])
      const until = failure.issue.retryAt
      if (until && (res.statusCode === 429 || res.statusCode === 503))
        retry.set(url.hostname, { status: res.statusCode, until })
      throw failure.during(operation)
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
    read: async (url) => {
      const data = await request(url, true)
      try {
        return JSON.parse(data.toString('utf8'))
      } catch {
        throw new RequestFailure('invalid_response', 200).during('解析插件目录')
      }
    },
    bytes: (url) => request(url),
    git: async (path) => {
      gate()
      return github(path, signal)
    },
  }
}
