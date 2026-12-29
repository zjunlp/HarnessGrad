import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import https from 'node:https'
import type { IncomingMessage } from 'node:http'
import { strToU8, zipSync } from 'fflate'
import type { Skill } from '../contract.ts'
import { checkReceiptLicense, componentLicenseIssue, fileLicense, needsLicenseReview, type LicenseReader } from './component-license.ts'
import { sourceSharingIssue } from './controls.ts'
import { exportSkill } from './delivery.ts'
import { sensitiveAttachment } from './import-files.ts'
import { skillFileBytes } from './skill-files.ts'
import { privateContent as sensitive } from './planner-data.ts'
import { publicAddress, publicUrl } from './research-client.ts'
import { isLicenseConflict } from './registry-contract.ts'
import type {
  RegistryDetail,
  ReleaseInput,
  ReleasedSkill,
  ReleaseIndex,
  ImportInput,
} from './registry-contract.ts'
import { checkedPlugin, componentInfo, declaration, parseMetadata } from './registry-manifest.ts'
import { checkBytes, importSkills, type Imported } from './registry-source.ts'

const format = 'harnessgrad-skill-index-v1'
const digest = (file: Uint8Array) => createHash('sha256').update(file).digest('hex')
export type ReleaseReader = (url: URL) => Promise<Uint8Array>

function link(source: string) {
  if (
    typeof source !== 'string' ||
    !source.startsWith('https://') ||
    /[?#\\\s]/.test(source) ||
    sensitive(decodeURIComponent(source))
  )
    throw new Error()
  return publicUrl(source)
}

// Only GitHub may redirect from its own release URLs to its own signed
// asset host. Never persist these transient locations or send local tokens.
function fetchFile(url: URL): Promise<IncomingMessage> {
  return new Promise((done, fail) => {
    https
      .get(
        {
          hostname: url.hostname,
          path: url.pathname + url.search,
          family: 4,
          agent: false,
          headers: { 'User-Agent': 'HarnessGrad-local-library', 'Accept-Encoding': 'identity' },
          rejectUnauthorized: true,
          lookup: publicAddress,
        },
        done,
      )
      .on('error', fail)
  })
}

async function read(url: URL, checkOutbound?: () => void): Promise<Uint8Array> {
  checkOutbound?.()
  let response = await fetchFile(url)
  if (
    url.hostname === 'github.com' &&
    /^\/[^/]+\/[^/]+\/releases\/(?:latest\/)?download\//.test(url.pathname)
  ) {
    const visited = new Set<string>()
    while ([301, 302, 303, 307, 308].includes(response.statusCode ?? 0) && response.headers.location) {
      response.destroy()
      const next = new URL(response.headers.location, url)
      if (
        next.protocol !== 'https:' ||
        next.username ||
        next.password ||
        next.port ||
        next.hash ||
        visited.has(next.href) ||
        sensitive(decodeURIComponent(next.href))
      )
        throw new Error()
      checkOutbound?.()
      if (next.hostname === 'release-assets.githubusercontent.com') {
        response = await fetchFile(next)
        break
      }
      if (
        next.hostname !== 'github.com' ||
        !next.pathname.startsWith(url.pathname.split('/releases/')[0] + '/releases/download/')
      )
        throw new Error()
      visited.add(next.href)
      response = await fetchFile(link(next.href))
    }
  }
  try {
    if (response.statusCode !== 200 || (response.headers['content-encoding'] ?? 'identity') !== 'identity')
      throw new Error()
    const chunks: Buffer[] = []
    let bytes = 0
    for await (const chunk of response) {
      bytes += chunk.length
      checkBytes(bytes)
      chunks.push(chunk)
    }
    return Buffer.concat(chunks)
  } finally {
    response.destroy()
  }
}

function checked(item: ReleasedSkill): ReleasedSkill {
  const { name, version, description, source, author, license, file, sha256 } = item
  if (
    ![name, version, description, author, license, file, sha256].every(
      (s) => typeof s === 'string' && s.trim(),
    ) ||
    /[\r\n]/.test(author + license) ||
    !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) ||
    !/^\d+\.\d+\.\d+$/.test(version) ||
    file !== name + '-' + version + '.zip' ||
    !/^[a-f\d]{64}$/.test(sha256) ||
    sensitive([author, license, description])
  )
    throw new Error('请核对公开版本的名称、版本号、文件、摘要、作者及许可。')
  link(source)
  return {
    name,
    version,
    description,
    source,
    author,
    license,
    file,
    sha256,
    ...(item.plugin !== undefined && { plugin: checkedPlugin(item.plugin) }),
    ...(item.component !== undefined && { component: declaration(item.component, name) }),
  }
}

// A derivative can refer to an internal registry version. Preserve its
// attribution and content history without exposing a private catalog ID.
const internal = (id?: string) => id && /^hg-(?:private|project)(?:-|\/)/.test(id)
function publicParent(skill: Skill, parent = skill.derivedFrom) {
  if (!parent) return
  if (sensitive(parent)) throw new Error('请核对派生组件的公开来源。')
  const { version } = parent
  const source = parent.source?.startsWith('library/') ? undefined : parent.source
  const upstreamId = internal(parent.upstreamId) ? undefined : parent.upstreamId
  const id = internal(parent.id) ? 'public/' + (skill.history?.[0]?.name ?? skill.name) + '@' + version : parent.id
  return { ...parent, id, source, upstreamId: upstreamId !== id ? upstreamId : undefined }
}

export function release(input: ReleaseInput, get: (key: string) => RegistryDetail, records?: LicenseReader) {
  if (input?.confirmedPublic !== true || !Array.isArray(input.selected) || !input.selected.length)
    throw new Error('请逐项选择并确认有权公开发布所选版本。')
  const archive: Record<string, Uint8Array> = {}
  const entries: ReleasedSkill[] = []
  const seen = new Set<string>()
  for (const { key, source, author, license } of input.selected) {
    const { entry, skill } = get(key)
    if (entry.state !== 'published' || seen.has(entry.name))
      throw new Error('每个组件只能选择一个已发布版本。')
    if (entry.availability && entry.availability.status !== 'ready')
      throw new Error('请先处理运行依赖。' + entry.availability.reasons.join(' '))
    seen.add(entry.name)
    const issue = componentLicenseIssue([skill], records, 'public')
    if (issue) throw new Error(issue)
    if (isLicenseConflict(license)) throw new Error('请填写核实后的公开许可名称。')
    checkReceiptLicense(fileLicense(skill), license)
    // A recorded grant applies to this exact release. Do not treat its label
    // as an independent decision once the original terms have been reviewed.
    const declaration = entry.licensePending && entry.license === license
      ? undefined : { license, trialOnly: entry.trialOnly ?? skill.origin?.trialOnly }
    for (const grant of [entry.upstream, skill.derivedFrom, ...(skill.reuse ?? []).map(s => s.origin), declaration]) {
      if (!grant || needsLicenseReview(grant)) continue
      const issue = sourceSharingIssue(grant, entry.name, 'public')
      if (issue) throw new Error(issue)
    }
    if (entry.license && !isLicenseConflict(entry.license) && entry.license !== license)
      throw new Error('公开许可与原始许可不符。')
    const { name, version, description } = entry
    const file = name + '-' + version + '.zip'
    if (
      sensitive([skill.markdown, skill.runtime, skill.dependencies, skill.reuse]) ||
      Object.keys(skill.files ?? {}).some(
        path => sensitive(path) || sensitiveAttachment(path, skillFileBytes(skill, path).toString().replaceAll('\0', '')),
      )
    )
      throw new Error('请先移除疑似敏感内容。')
    const ancestor = entry.upstream?.upstreamId ?? entry.upstream?.id
    const origin = {
      id: 'public/' + name + '@' + version,
      version,
      source,
      author,
      license,
      ...(ancestor && !internal(ancestor) && { upstreamId: ancestor }),
    }
    const reuse = skill.reuse?.map(source => ({ ...source, origin: publicParent(skill, source.origin)! }))
    const blob = exportSkill({ ...skill, origin, derivedFrom: publicParent(skill), reuse })
    archive[file] = blob
    entries.push(
      checked({
        name,
        version,
        description,
        source,
        author,
        license,
        file,
        sha256: digest(blob),
        plugin: skill.plugin,
        component: componentInfo(skill),
      }),
    )
  }
  archive['index.json'] = strToU8(JSON.stringify({ format, entries }, null, 2) + '\n')
  return zipSync(archive, { mtime: new Date(2000, 0, 1) })
}

export async function readIndex(
  source: string,
  download?: ReleaseReader,
  checkOutbound?: () => void,
): Promise<ReleaseIndex> {
  const url = link(source)
  if (!url.pathname.endsWith('/index.json'))
    throw new Error('请输入公开 HTTPS 目录中 index.json 的完整链接。')
  checkOutbound?.()
  const data = download ? await download(url) : await read(url, checkOutbound)
  checkBytes(data.byteLength)
  const index = parseMetadata(new TextDecoder('utf-8', { fatal: true }).decode(data))
  if (index?.format !== format || !Array.isArray(index.entries)) throw new Error('无法识别此公开索引。')
  const entries: ReleasedSkill[] = index.entries.map(checked)
  if (new Set(entries.map((row) => row.name)).size !== entries.length) throw new Error('索引中的组件名重复。')
  return { format, entries }
}

export async function fromIndex(
  input: ImportInput,
  updating: boolean,
  download?: ReleaseReader,
  checkOutbound?: () => void,
): Promise<Imported[]> {
  if (!input.name || (!updating && !input.sha256)) throw new Error('请先选择索引中的组件并核对摘要。')
  const { entries } = await readIndex(input.source, download, checkOutbound)
  const row = entries.find((item) => item.name === input.name)
  if (!row || (!updating && row.sha256 !== input.sha256))
    throw new Error('公开索引发生变化，请刷新后重新选择。')
  const url = new URL(row.file, link(input.source))
  checkOutbound?.()
  const blob = download ? await download(url) : await read(url, checkOutbound)
  checkBytes(blob.byteLength)
  if (digest(blob) !== row.sha256) throw new Error('ZIP 文件的 SHA-256 摘要与索引不符。')
  const [item] = await importSkills({ kind: 'zip', source: '' }, '', blob, undefined, row)
  if (
    item.skill.name !== row.name ||
    !isDeepStrictEqual(row.plugin, item.skill.plugin) ||
    (row.component && !isDeepStrictEqual(row.component, componentInfo(item.skill))) ||
    item.skill.summary !== row.description ||
    (item.license && item.license !== row.license)
  )
    throw new Error('索引与组件内容不一致。')
  return [
    {
      skill: item.skill,
      inventory: item.inventory,
      subdir: item.subdir,
      archive: item.archive,
      upstream: item.upstream,
      componentSha256: item.componentSha256,
      source: input.source,
      author: row.author,
      license: row.license,
      upstreamVersion: row.version,
      upstreamSource: row.source,
      sha256: row.sha256,
    },
  ]
}
