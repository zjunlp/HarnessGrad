import { isDeepStrictEqual } from 'node:util'
import { createHash } from 'node:crypto'
import type { DiscoveryCandidate, DiscoverySource } from './discovery-contract.ts'

// Search IDs identify a query result. Only a resolved release and its actual
// component path and name identify the same installation across entry points.
export function remoteCatalogId(root: string, version: string, subdir: string, name: string, archive?: string) {
  const pin = archive ? [root, version, archive] : [root, version]
  const namespace = createHash('sha256').update(JSON.stringify(pin)).digest('hex').slice(0, 24)
  return 'remote-' + namespace + '/' + encodeURIComponent(subdir || '.') + '/' + name + '@' + version
}

// A moving branch or a catalog's latest release can change between searches.
export function pinnedVersion(source: DiscoverySource) {
  switch (source.kind) {
    case 'github': return source.ref && /^[a-f0-9]{40}$/.test(source.ref) ? source.ref : undefined
    case 'clawhub': return source.version
    case 'opensauce': return source.sha256 && /^[a-f0-9]{64}$/i.test(source.sha256) ? source.version : undefined
  }
}

export function canonicalLabel(value: string) {
  return value.trim()
    .replace(/^MIT License$/i, 'MIT')
    .replace(/^Apache(?: License)?[ -](?:Version )?2\.0$/i, 'Apache-2.0')
    .toLowerCase()
}

export function mergeListings(first: DiscoveryCandidate, next: DiscoveryCandidate): DiscoveryCandidate {
  const listings = [...first.listings]
  for (const listing of next.listings) {
    if (!listings.some(x => isDeepStrictEqual(x, listing))) listings.push(listing)
  }
  const left = first.signals ?? {}
  const right = next.signals ?? {}
  const signals = { ...right, ...left }
  if (right.authentication && right.authentication !== 'NONE') signals.authentication = right.authentication
  const permissions = [left.permissions, right.permissions].flatMap(p => Array.isArray(p) ? p : [])
  if (permissions.length) signals.permissions = [...new Set(permissions)]
  if (typeof left.license === 'string' && typeof right.license === 'string' &&
    canonicalLabel(left.license) !== canonicalLabel(right.license)) signals.license = 'CONFLICT'
  const unavailable = first.unavailable ?? next.unavailable
  return { ...first, description: first.description || next.description, listings, signals, ...(unavailable && { unavailable }) }
}
