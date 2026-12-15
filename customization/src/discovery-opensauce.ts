import { createHash } from 'node:crypto'
import { unzipSync } from 'fflate'
import type { BinaryReader, DiscoveryHit, DiscoveryReader, DiscoverySource } from './discovery-contract.ts'
import { planFiles, sensitiveAttachment } from './import-files.ts'
import type { ImportInput } from './registry-contract.ts'
import { checkBytes } from './registry-source.ts'

type Source = Extract<DiscoverySource, { kind: 'opensauce' }>
type Row = Record<string, unknown>
const host = 'https://robot-opensauce.com'
const mismatch = '所选 OpenSauce 发布版本、文件或 SHA-256 不一致，请重新搜索。'

function row(value: unknown): Row {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Row) : {}
}

function label(value: unknown) {
  if (
    typeof value !== 'string' ||
    !value.isWellFormed() ||
    /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]|\bbearer\s+\S+/iu.test(value) ||
    sensitiveAttachment('metadata', value)
  )
    return
  return value.trim() || undefined
}

function validId(id: unknown): id is string {
  return typeof id === 'string' && /^OS-\d{6,}$/.test(id)
}

function validVersion(v: unknown): v is string {
  return typeof v === 'string' && /^\d+\.\d+\.\d+(?:-[\w-]+(?:\.[\w-]+)*)?$/.test(v)
}

function checksum(value: unknown) {
  return typeof value === 'string' ? /^sha256:([a-f0-9]{64})$/i.exec(value)?.[1].toLowerCase() : undefined
}

function releases(skill: Row) {
  return Array.isArray(skill.versions)
    ? skill.versions.map(row).filter((r) => r.status === 'active' && validVersion(r.v))
    : []
}

function authorOf(skill: Row) {
  const author = row(skill.author)
  return label(author.handle) ?? label(author.name)
}

const releaseURL = (id: string, version: string) => host + '/skill.html?id=' + id + '&v=' + version

// These fields are supplied by the registry. Keep the benchmark contexts and
// counts separate from local measurements, without copying reuse instructions.
function metadata(skill: Row, version: string) {
  const tags = row(skill.tags)
  const pairs = Array.isArray(tags.benchmarkPairs) ? tags.benchmarkPairs.map(row) : []
  const signals: NonNullable<DiscoveryHit['signals']> = { version }
  for (const key of ['downloads', 'stars', 'reproductions', 'videos']) {
    const count = skill[key]
    if (typeof count === 'number' && Number.isSafeInteger(count) && count >= 0) signals[key] = count
  }
  for (const key of ['license', 'env', 'transfer', 'inferenceMode']) {
    const value = label(skill[key] ?? tags[key])
    if (value) signals[key] = value
  }
  for (const key of ['capability', 'embodiment']) {
    const values = Array.isArray(tags[key]) ? tags[key] : [skill[key]]
    const names = values.flatMap((v) => label(v) ?? [])
    if (names.length) signals[key] = names
  }
  for (const key of ['sourceBenchmark', 'evaluationBenchmark', 'sourceModel', 'evaluationModel']) {
    const names = pairs.flatMap((p) => label(key.endsWith('Model') ? row(p[key]).id : p[key]) ?? [])
    if (names.length) signals[key] = [...new Set(names)]
  }
  return signals
}

export async function searchOpenSauce(query: string, read: DiscoveryReader): Promise<DiscoveryHit[]> {
  // /api/skills includes the archive digest and version history. Match locally
  // so the registry never receives the search text, even for exact IDs.
  const catalog = row(await read(new URL('/api/skills', host)))
  if (!Array.isArray(catalog.skills)) throw new Error('无法读取 OpenSauce 技能目录。')
  const normalize = (s: string) => s.normalize('NFKC').toLowerCase().replace(/[-_]/g, ' ')
  const terms = normalize(query).trim().split(/\s+/u)
  const hits: DiscoveryHit[] = []
  for (const item of catalog.skills) {
    const skill = row(item)
    const id = skill.id
    const name = label(skill.name)
    const author = authorOf(skill)
    if (
      !validId(id) ||
      !name ||
      !author ||
      skill.visibility !== 'public' ||
      (skill.status !== undefined && skill.status !== 'active')
    )
      continue
    const versions = releases(skill)
    const latest = versions[0]
    const version = latest?.v
    if (!validVersion(version)) continue
    const sha256 = checksum(latest.checksum)
    const description = typeof skill.goal === 'string' ? (label(skill.goal.replace(/\s+/gu, ' ')) ?? '') : ''
    const signals = metadata(skill, version)
    if (versions.length > 1) signals.versions = versions.map((r) => String(r.v))
    const searchable = normalize(
      ['OpenSauce robotics 机器人', id + '@' + version, name, description, author, ...Object.values(signals)]
        .flat()
        .join(' '),
    )
    if (!terms.every((t) => searchable.includes(t))) continue
    hits.push({
      name,
      description,
      author,
      listing: { provider: 'opensauce', id: id + '@' + version, url: releaseURL(id, version) },
      source: { kind: 'opensauce', id, version, sha256 },
      signals,
      ...((skill.hasPackage === false || !sha256) && { unavailable: '没有可核验的 OpenSauce 发布包。' }),
    })
  }
  return hits
}

// Verify the advertised root and directory before the normal library import
// handles decompression, attachment policy, dependencies and draft review.
function inventory(files: unknown) {
  if (!Array.isArray(files)) throw new Error(mismatch)
  const expected = new Map<string, number>()
  let total = 0
  for (const entry of files) {
    const { path, size } = row(entry)
    if (
      typeof path !== 'string' ||
      expected.has(path) ||
      typeof size !== 'number' ||
      !Number.isSafeInteger(size) ||
      size < 0
    )
      throw new Error(mismatch)
    total += size
    checkBytes(total)
    expected.set(path, size)
  }
  if (!expected.has('SKILL.md') || planFiles(expected, '').length !== expected.size) throw new Error(mismatch)
  return expected
}

export async function fetchOpenSauce(source: Source, read: DiscoveryReader, bytes: BinaryReader) {
  const { id, version, sha256 } = source
  if (source.kind !== 'opensauce' || !validId(id) || !validVersion(version)) throw new Error(mismatch)
  const path = '/api/skills/' + id
  const skill = row(row(await read(new URL(path + '?v=' + version, host))).skill)
  const matches = releases(skill).filter((r) => r.v === version)
  const author = authorOf(skill)
  const license = label(skill.license)
  if (
    skill.id !== id ||
    skill.visibility !== 'public' ||
    skill.selectedVersion !== version ||
    skill.hasSnapshot === false ||
    matches.length !== 1 ||
    !author ||
    (skill.license && !license)
  )
    throw new Error(mismatch)
  const pkg = row(skill.package)
  const digest = checksum(pkg.checksum)
  const download = path + '/versions/' + version + '/archive'
  if (
    !digest ||
    digest !== checksum(matches[0].checksum) ||
    (sha256 !== undefined && sha256 !== digest) ||
    pkg.url !== download ||
    (Array.isArray(pkg.missingReferences) && pkg.missingReferences.length)
  )
    throw new Error(mismatch)
  if (typeof pkg.size !== 'number' || pkg.size <= 0) throw new Error(mismatch)
  checkBytes(pkg.size)
  const expected = inventory(pkg.files)
  // Never use a supplied origin, attach a token or reconstruct a gated archive
  // from individual document previews. The transport handles authorization
  // errors and directs the user to manual ZIP import.
  const url = new URL(download, host)
  const archive = await bytes(url)
  if (archive.byteLength !== pkg.size || createHash('sha256').update(archive).digest('hex') !== digest)
    throw new Error(mismatch)
  unzipSync(archive, {
    filter({ name, originalSize }) {
      if (!name.endsWith('/')) {
        if (expected.get(name) !== originalSize) throw new Error(mismatch)
        expected.delete(name)
      }
      return false
    },
  })
  if (expected.size) throw new Error(mismatch)
  // The discovery receipt links to the reader-facing page. Portable origins
  // identify the same release with a query-free, versioned URL.
  const input: ImportInput = {
    kind: 'zip',
    source: releaseURL(id, version),
    ref: version,
    subdirs: [''],
    sha256: digest,
  }
  return { input, archive, version, author, url: url.href, license }
}
