import dns from 'node:dns'
import type { IncomingMessage } from 'node:http'
import https from 'node:https'
import { BlockList, isIPv4, type LookupFunction } from 'node:net'
import { json } from 'node:stream/consumers'

const hostname = 'api.crossref.org'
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

// Validate the addresses in the socket lookup itself. The socket receives
// exactly the IP we checked, while TLS still verifies the Crossref hostname.
const publicAddress: LookupFunction = (host, _options, done) => {
  if (host !== hostname) return done(new Error(), '')
  dns.lookup(host, { family: 4, all: true }, (error, addresses) => {
    if (
      error ||
      !addresses.length ||
      addresses.some(({ address }) => !isIPv4(address) || excluded.check(address))
    ) {
      return done(new Error(), '')
    }
    done(null, addresses[0].address, 4)
  })
}

async function read<T>(path: string, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted()
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    https
      .get(
        {
          hostname,
          path,
          signal,
          agent: false,
          rejectUnauthorized: true,
          family: 4,
          lookup: publicAddress,
          headers: {
            Accept: 'application/json',
            'User-Agent': 'HarnessGrad/1.0 (Crossref literature search)',
          },
        },
        resolve,
      )
      .on('error', reject)
  })
  try {
    // node:https never follows Location. Do not return HTTP diagnostics,
    // response headers or unrelated metadata to the model.
    const mime = response.headers['content-type']?.split(';')[0].trim() ?? ''
    if (response.statusCode !== 200 || !/^application\/(?:[\w.-]+\+)?json$/i.test(mime)) throw new Error()
    const body = (await json(response)) as { status?: unknown; message?: T }
    signal.throwIfAborted()
    if (body?.status !== 'ok' || !body.message) throw new Error()
    return body.message
  } finally {
    response.destroy()
  }
}

export function search(query: string, offset: number, signal: AbortSignal) {
  const params = new URLSearchParams({
    'query.bibliographic': query,
    filter: 'has-abstract:true',
    select: 'DOI,title,published',
    offset: String(offset),
  })
  return read<Page>('/works?' + params, signal)
}

export function work(doi: string, signal: AbortSignal) {
  return read<Work>('/works/' + encodeURIComponent(doi), signal)
}
