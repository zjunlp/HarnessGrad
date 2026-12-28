import dns from 'node:dns'
import http, { type IncomingMessage } from 'node:http'
import { searchRequest, parseSearch } from './search-providers.ts'
import type { SearchConfig } from './search-config.ts'
import https from 'node:https'
import { BlockList, isIP, isIPv4, type LookupFunction } from 'node:net'
import { json } from 'node:stream/consumers'
import { domainToUnicode } from 'node:url'
import { publicTerms, safeOutbound } from './research-privacy.ts'
import { proxyDocument } from './web-proxy.ts'
import { RequestFailure } from './research-diagnostics.ts'
import type { ResearchAccess } from '../contract.ts'

const userAgent = 'HarnessGrad/1.0 (public research)'

export type OutboundGate = () => { allowed: true } | { allowed: false; reason: string }

export class OutboundBlockedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'OutboundBlockedError'
  }
}

type Work = {
  DOI?: unknown
  title?: unknown[]
  abstract?: unknown
  published?: { 'date-parts'?: unknown[][] }
}
type Page = { items: Work[]; 'total-results': number }

const excluded = new BlockList()
for (const [network, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 3],
] as const)
  excluded.addSubnet(network, prefix)
excluded.addAddress('168.63.129.16') // Azure host services

// Validate within socket lookup, avoiding a second resolution before connect.
// Force IPv4 so IPv6 aliases and non-public IPv6 ranges cannot bypass the check.
export const publicAddress: LookupFunction = (host, _options, done) => {
  dns.lookup(host, { family: 4, all: true }, (error, addresses) => {
    if (
      error ||
      !addresses.length ||
      addresses.some(({ address }) => !isIPv4(address) || excluded.check(address))
    ) {
      return done(new RequestFailure('dns'), '')
    }
    done(null, addresses[0].address, 4)
  })
}

export function publicUrl(value: string, base?: URL) {
  const address = value.split('#')[0]
  if (/%(?![a-f\d]{2})/iu.test(address) || !safeOutbound(address)) throw new Error()
  const url = new URL(value, base)
  // IP literals bypass https.request's lookup hook. The URL parser has
  // already normalized decimal, octal and hexadecimal IPv4 spellings.
  if (
    url.protocol !== 'https:' ||
    url.port ||
    url.username ||
    url.password ||
    isIP(url.hostname) ||
    !url.hostname.includes('.') ||
    url.hostname.startsWith('[') ||
    /\.(localhost|local|internal|lan|home\.arpa)\.?$/i.test(url.hostname)
  )
    throw new Error()
  url.hash = ''
  if (!safeOutbound(domainToUnicode(url.hostname) + url.pathname + url.search))
    throw new Error()
  for (const name of url.searchParams.keys()) {
    const field = name.replace(/[-_.]/g, '')
    if (
      /(token|secret|authorization|cookie|password|signature|credential|sessionid|apikey|accesskey|bearer)/i.test(
        field,
      ) ||
      /^(auth|key|sig|session|jwt|pwd)$/i.test(field)
    )
      throw new Error()
  }
  return url
}

async function request(
  url: URL,
  signal: AbortSignal,
  headers: Record<string, string>,
  body?: string,
  configuredServer = false,
  attempt?: ResearchAccess,
) {
  signal.throwIfAborted()
  const client = url.protocol === 'https:' ? https : http
  if (client === http && !configuredServer) throw new Error()
  const lookup: LookupFunction = (host, options, done) => {
    if (attempt) attempt.stage = 'dns'
    publicAddress(host, options, (error, address, family) => {
      if (attempt && !error && !signal.aborted) attempt.stage = 'connect'
      done(error, address, family)
    })
  }
  const options = {
    hostname: url.hostname.replace(/^\[|\]$/g, ''),
    port: url.port || undefined,
    path: url.pathname + url.search,
    signal,
    agent: false as const,
    rejectUnauthorized: true,
    // Only a server-configured SearXNG instance can be private. A URL from
    // the model or a search result never opts into this exception.
    ...(!configuredServer && { family: 4, lookup }),
    headers: {
      ...headers,
      'User-Agent': userAgent,
      ...(body !== undefined && { 'Content-Length': String(Buffer.byteLength(body)) }),
    },
  }
  return new Promise<IncomingMessage>((resolve, reject) => {
    if (body === undefined) client.get(options, resolve).on('error', reject)
    else
      client
        .request({ ...options, method: 'POST' }, resolve)
        .on('error', reject)
        .end(body)
  })
}

// CONNECT needs the checked address before opening the proxy connection.
// A late system DNS callback after cancellation must never initiate a request.
function publicDestination(host: string, signal: AbortSignal) {
  signal.throwIfAborted()
  return new Promise<string>((resolve, reject) => {
    const abort = () => reject(new Error())
    signal.addEventListener('abort', abort, { once: true })
    publicAddress(host, { family: 4 }, (error, address) => {
      signal.removeEventListener('abort', abort)
      if (error || typeof address !== 'string') reject(new RequestFailure('dns'))
      else resolve(address)
    })
  })
}

// Every redirect gets a fresh outbound policy check, URL check, DNS check and
// TLS connection. Neither cookies nor search credentials are ever attached.
export async function documentResponse(
  value: string,
  signal: AbortSignal,
  proxy?: URL,
  attempt?: ResearchAccess,
  checkOutbound?: OutboundGate,
) {
  let url = publicUrl(value)
  const visited = new Set<string>()
  // Same redirect limit as the Fetch standard, including changing redirect loops.
  while (!visited.has(url.href) && visited.size <= 20) {
    const gate = checkOutbound?.()
    if (gate && !gate.allowed) throw new OutboundBlockedError(gate.reason)
    visited.add(url.href)
    const headers = { Accept: '*/*', 'Accept-Encoding': 'identity', 'User-Agent': userAgent }
    if (attempt) {
      attempt.host = url.hostname
      delete attempt.httpStatus
      attempt.stage = proxy ? 'dns' : 'connect'
    }
    let response: IncomingMessage
    if (proxy) {
      const address = await publicDestination(url.hostname, signal)
      if (attempt) attempt.stage = 'connect'
      response = await proxyDocument(proxy, url, address, signal, headers).catch((e) => {
        throw RequestFailure.transport(e)
      })
    } else {
      response = await request(url, signal, headers, undefined, false, attempt).catch((e) => {
        throw RequestFailure.transport(e)
      })
    }
    if (attempt) {
      attempt.httpStatus = response.statusCode
      attempt.stage = response.statusCode === 200 ? 'encoding' : 'http'
    }
    if (response.statusCode === 200 && (response.headers['content-encoding'] ?? 'identity') === 'identity')
      return { response, url }
    response.destroy()
    if (response.statusCode === 200) throw new Error()
    if (![301, 302, 303, 307, 308].includes(response.statusCode ?? 0) || !response.headers.location)
      throw RequestFailure.http(response.statusCode, response.headers['retry-after'])
    if (attempt) {
      attempt.stage = 'redirect'
      ;(attempt.redirects ??= []).push({ host: url.hostname, status: response.statusCode! })
    }
    url = publicUrl(response.headers.location, url)
  }
  throw new Error()
}

// Never follow redirects from a search API or forward raw HTTP diagnostics.
async function read<T>(
  url: URL,
  signal: AbortSignal,
  headers: Record<string, string> = {},
  payload?: string,
  configuredServer = false,
) {
  const response = await request(
    url,
    signal,
    { Accept: 'application/json', ...headers },
    payload,
    configuredServer,
  ).catch((e) => {
    signal.throwIfAborted()
    throw RequestFailure.transport(e)
  })
  try {
    const mime = response.headers['content-type']?.split(';')[0].trim() ?? ''
    if (response.statusCode !== 200)
      throw RequestFailure.http(response.statusCode, response.headers['retry-after'])
    if (!/^application\/(?:[\w.-]+\+)?json$/i.test(mime))
      throw new RequestFailure('invalid_response', response.statusCode)
    const body = await json(response).catch((e) => {
      signal.throwIfAborted()
      if (e instanceof SyntaxError) throw new RequestFailure('invalid_response', response.statusCode)
      throw RequestFailure.transport(e)
    })
    signal.throwIfAborted()
    return body as T
  } finally {
    response.destroy()
  }
}

async function crossref<T>(path: string, signal: AbortSignal): Promise<T> {
  const url = new URL('https://api.crossref.org/works' + path)
  const body = await read<{ status?: unknown; message?: T }>(url, signal)
  if (body?.status !== 'ok' || !body.message) throw new RequestFailure('invalid_response', 200)
  return body.message
}

export function search(query: string, offset: number, signal: AbortSignal) {
  if (!publicTerms(query)) throw new Error()
  const params = new URLSearchParams({
    'query.bibliographic': query,
    filter: 'has-abstract:true',
    select: 'DOI,title,published',
    offset: String(offset),
  })
  return crossref<Page>('?' + params, signal)
}

export function work(doi: string, signal: AbortSignal) {
  if (!safeOutbound(doi)) throw new Error()
  return crossref<Work>('/' + encodeURIComponent(doi), signal)
}

export async function webSearch(config: SearchConfig, query: string, offset: number, signal: AbortSignal) {
  if (!publicTerms(query)) throw new Error()
  const { url, headers, body } = searchRequest(config, query, offset)
  const data = await read(url, signal, headers, body, config.provider === 'searxng')
  try {
    return parseSearch(config, data)
  } catch {
    throw new RequestFailure('invalid_response', 200)
  }
}
