import { createHash } from 'node:crypto'
import { unzipSync, zipSync } from 'fflate'
import type { BinaryReader, DiscoveryReader, DiscoverySource } from './discovery-contract.ts'
import type { ImportInput } from './registry-contract.ts'
import { asText, planFiles, sensitiveAttachment } from './import-files.ts'
import { parseMetadata } from './registry-manifest.ts'
import { checkBytes } from './registry-source.ts'

type Source = Extract<DiscoverySource, { kind: 'clawhub' }>
type FileInfo = { size: number; sha256: string }

const host = 'https://clawhub.ai'
const unsupported = '只支持 ClawHub 原生托管的 Skill，请从原始来源导入其他组件。'
const invalid = 'ClawHub 版本文件清单无效，请核对文件名、大小和 SHA-256。'
const mismatch = 'ClawHub 下载内容与所选版本的文件清单不符。'
const semver = /^\d+\.\d+\.\d+(?:-[\w-]+(?:\.[\w-]+)*)?(?:\+[\w-]+(?:\.[\w-]+)*)?$/

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

function identifier(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(value) &&
    !value.includes('..') &&
    !sensitiveAttachment('identifier', value)
  )
}

function fileList(raw: unknown) {
  if (!Array.isArray(raw)) throw new Error(invalid)
  const files = new Map<string, FileInfo>()
  let total = 0
  for (const item of raw) {
    const { path, size, sha256 } = object(item)
    if (
      typeof path !== 'string' ||
      !path ||
      files.has(path) ||
      typeof size !== 'number' ||
      !Number.isSafeInteger(size) ||
      size < 0 ||
      typeof sha256 !== 'string' ||
      !/^[a-f\d]{64}$/i.test(sha256)
    )
      throw new Error(invalid)
    total += size
    checkBytes(total)
    files.set(path, { size, sha256: sha256.toLowerCase() })
  }
  // Use the importer's path and collision checks before unzipping any file.
  if (!files.has('SKILL.md') || planFiles(files, '').length !== files.size) throw new Error(invalid)
  return files
}

function verifiedArchive(
  payload: Buffer,
  files: Map<string, FileInfo>,
  slug: string,
  version: string,
  createdAt: unknown,
) {
  checkBytes(payload.byteLength)
  // GitHub-backed search results may return a JSON handoff. Never follow an
  // upstream URL or treat that payload as a native hosted release.
  if (payload.length < 4 || payload.readUInt32LE(0) !== 0x04034b50) throw new Error(unsupported)
  const seen = new Set<string>()
  let total = 0
  try {
    const contents = unzipSync(payload, {
      filter({ name, originalSize, size, compression }) {
        const file = files.get(name)
        if (
          seen.has(name) ||
          (!file && name !== '_meta.json') ||
          (file && originalSize !== file.size) ||
          ![0, 8].includes(compression) ||
          (compression === 0 && size !== originalSize)
        )
          throw new Error(mismatch)
        seen.add(name)
        total += originalSize
        checkBytes(total)
        return true
      },
    })
    for (const [name, file] of files) {
      const data = contents[name]
      if (
        !seen.has(name) ||
        data.byteLength !== file.size ||
        createHash('sha256').update(data).digest('hex') !== file.sha256
      )
        throw new Error(mismatch)
    }
    // ClawHub adds a transport receipt when the author did not supply
    // _meta.json. Keep only the files bound by the version's digests.
    if (seen.has('_meta.json') && !files.has('_meta.json')) {
      const meta = parseMetadata(asText(contents['_meta.json']))
      if (meta.slug !== slug || meta.version !== version || meta.publishedAt !== createdAt)
        throw new Error(mismatch)
      delete contents['_meta.json']
    }
    return Buffer.from(zipSync(contents, { mtime: new Date(1980, 0, 1) }))
  } catch {
    throw new Error(mismatch)
  }
}

export async function fetchClawHub(source: Source, read: DiscoveryReader, bytes: BinaryReader) {
  if (source.kind !== 'clawhub' || !identifier(source.owner) || !identifier(source.slug))
    throw new Error('请核对 ClawHub 发布者和 Skill 标识。')
  const author = source.owner.toLowerCase()
  const slug = source.slug.toLowerCase()
  const api = (path: string) => {
    const url = new URL('/api/v1/' + path, host)
    url.searchParams.set('ownerHandle', author)
    return url
  }
  // A slug can belong to several publishers. Qualify every request, including
  // the archive download, and reject redirects to another skill or publisher.
  const details = object(await read(api('skills/' + slug)))
  const skill = object(details.skill)
  if (
    (details.source !== undefined && details.source !== 'clawhub') ||
    (skill.installKind !== undefined && skill.installKind !== 'clawhub') ||
    details.sourceRef === 'public-github'
  )
    throw new Error(unsupported)
  const handle = object(details.owner).handle
  if (skill.slug !== slug || typeof handle !== 'string' || handle.toLowerCase() !== author)
    throw new Error('ClawHub 组件不存在或发布者不匹配，请重新搜索。')
  const moderation = object(details.moderation)
  if (
    moderation.isMalwareBlocked ||
    moderation.isSuspicious ||
    moderation.verdict === 'malicious' ||
    moderation.verdict === 'suspicious'
  )
    throw new Error('ClawHub 已拦截该组件或标记了可疑内容。')
  const version = source.version ?? object(details.latestVersion).version
  if (typeof version !== 'string' || !semver.test(version) || sensitiveAttachment('version', version))
    throw new Error('ClawHub 没有可固定的公开版本。' + unsupported)
  const release = object(await read(api('skills/' + slug + '/versions/' + encodeURIComponent(version))))
  const pinned = object(release.version)
  const publisher = object(release.owner).handle
  if (
    object(release.skill).slug !== slug ||
    pinned.version !== version ||
    (publisher !== undefined && (typeof publisher !== 'string' || publisher.toLowerCase() !== author))
  )
    throw new Error('ClawHub 指定的组件版本不可用，请重新搜索。')
  const status = object(pinned.security).status
  if (status === 'malicious' || status === 'suspicious') throw new Error('ClawHub 已标记该版本的安全风险。')
  const license = pinned.license ?? undefined
  if (
    license !== undefined &&
    (typeof license !== 'string' ||
      !license.isWellFormed() ||
      !license.trim() ||
      /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]|\bbearer\s+\S+/iu.test(license) ||
      sensitiveAttachment('license', license))
  )
    throw new Error('请核对 ClawHub 所选版本的许可声明。')
  const files = fileList(pinned.files)
  const download = api('download')
  download.searchParams.set('slug', slug)
  download.searchParams.set('version', version)
  const archive = verifiedArchive(await bytes(download), files, slug, version, pinned.createdAt)
  const url = host + '/' + author + '/skills/' + slug
  const input: ImportInput = { kind: 'zip', source: url, ref: version, subdirs: [''] }
  return { input, archive, version, author, url, license }
}
