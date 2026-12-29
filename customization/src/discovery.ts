import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { fetchClawHub } from './discovery-clawhub.ts'
import { fetchOpenSauce, searchOpenSauce } from './discovery-opensauce.ts'
import { githubSource, searchMarketplace, defaultMarketplaces } from './discovery-marketplaces.ts'
import { searchProvider } from './discovery-providers.ts'
import { mergeListings, pinnedVersion, remoteCatalogId } from './discovery-listings.ts'
import {
  providers,
  type Provider,
  type DiscoveryHit,
  type DiscoveryCandidate,
  type DiscoverySearch,
  type DiscoveryInspection,
  type DiscoverySettings,
} from './discovery-contract.ts'
import { checkPublicTerms, researchSecret, safeOutbound } from './research-privacy.ts'
import { OutboundBlockedError, type OutboundGate } from './research-client.ts'
import { inspectSource, importSkills, importByteLimit, type GitReader } from './registry-source.ts'
import { checkOriginalPaths } from './import-related.ts'
import type { ImportInput } from './registry-contract.ts'
import { manualSkillNet, type DiscoveryTransport } from './discovery-http.ts'
import { requestFields, type RequestIssue } from './research-diagnostics.ts'

export function defaults(): DiscoverySettings {
  return {
    enabled: ['skills-sh', 'skillsmp', 'clawhub', 'marketplace', 'github'],
    marketplaces: structuredClone(defaultMarketplaces),
  }
}

function providerList(value: unknown): value is Provider[] {
  return (
    Array.isArray(value) && value.every((v) => providers.includes(v)) && new Set(value).size === value.length
  )
}

function searchTarget(query: string, selected: Provider[] | undefined) {
  const repo = githubSource(query)
  const normalized = query.normalize('NFKC')
  // A slash between words can denote either a repository or a pair of
  // keywords. Only an explicit platform choice permits sending the terms.
  const divided = /^[\p{L}\p{M}\p{N}_ -]+\/[\p{L}\p{M}\p{N}_ -]+$/u.test(normalized)
  if ((repo || divided) && !safeOutbound(query))
    throw new Error('已阻止外发，请移除凭据、密钥、令牌或控制字符。')
  if (divided && (!selected?.length || (selected.includes('github') && selected.length !== 1)))
    throw new Error(
      '斜杠可能表示仓库或关键词。请单选 GitHub 打开仓库，或选择其他平台搜索公开关键词。用空格分词可搜索全部平台。',
    )
  if (repo && (!divided || selected?.includes('github'))) return { query, direct: repo }
  const checked = checkPublicTerms(query)
  if (/^(?:[\\/]|[a-z]:[\\/])|(?:^|[\\/])\.\.(?:[\\/]|$)/iu.test(normalized))
    throw new Error('请提供公开关键词，不能传入本地路径。')
  if ('error' in checked) throw new Error(checked.error)
  return { query: checked.terms, direct: undefined }
}

export function validateSettings(value: DiscoverySettings): DiscoverySettings {
  if (!value || !providerList(value.enabled) || !Array.isArray(value.marketplaces))
    throw new Error('请核对插件来源。')
  const seen = new Set<string>()
  const marketplaces = value.marketplaces.map((m) => {
    const source = githubSource(m?.repo)
    if (
      !source ||
      source.subdir ||
      source.ref ||
      !['codex', 'claude'].includes(m.format) ||
      !safeOutbound(source.repo) ||
      (m.ref !== undefined &&
        (typeof m.ref !== 'string' ||
          !/^[\w.\/-]+$/.test(m.ref) ||
          m.ref.split('/').some((p) => !p || p === '.' || p === '..') ||
          !safeOutbound(m.ref)))
    )
      throw new Error('请填写 GitHub 仓库 owner/repo、有效的版本和市场格式。')
    const key = [m.format, source.repo.toLowerCase(), m.ref ?? 'HEAD'].join(':')
    if (seen.has(key)) throw new Error('插件市场重复。')
    seen.add(key)
    return { repo: source.repo, format: m.format, ...(m.ref && { ref: m.ref }) }
  })
  return { enabled: value.enabled, marketplaces }
}

export function publicError(error: unknown) {
  if (
    error instanceof Error &&
    /^[\p{Script=Han}]/u.test(error.message) &&
    !/[\r\n]/.test(error.message) &&
    !researchSecret(error.message)
  )
    return error.message
  if ((error as NodeJS.ErrnoException)?.code === 'ERR_TLS_CERT_ALTNAME_INVALID')
    return '服务的 HTTPS 证书与域名不匹配，已停止连接。'
  return '无法读取公开插件来源，请检查网络、访问额度和上游版本。'
}

function identity(hit: DiscoveryHit) {
  const s = hit.source
  switch (s.kind) {
    case 'github':
      return ['github', s.repo.toLowerCase(), s.ref ?? 'HEAD', s.subdir ?? '', s.skillName]
    case 'clawhub':
      return ['clawhub', s.owner, s.slug, s.version]
    case 'opensauce':
      return ['opensauce', s.id, s.version, s.sha256]
    default:
      return ['metadata', hit.listing.provider, hit.listing.id, hit.signals?.version]
  }
}

// Never merge unrelated forks or turn two different pins into one selection.
// A name-only result is resolved against SKILL.md during inspection.
export function combine(hits: DiscoveryHit[]) {
  const entries = new Map<string, DiscoveryCandidate>()
  for (const hit of hits) {
    if (researchSecret(hit)) continue
    const id = createHash('sha256')
      .update(JSON.stringify(identity(hit)))
      .digest('hex')
      .slice(0, 24)
    // Retain the actual declarations with the listing that supplied them.
    // Even two rows with the same marketplace ID can disagree.
    const { license, authentication, installation, permissions } = hit.signals ?? {}
    const listing = {
      ...hit.listing,
      ...(typeof license === 'string' && { license }),
      ...(typeof authentication === 'string' && { authentication }),
      ...(typeof installation === 'string' && { installation }),
      ...(Array.isArray(permissions) && { permissions }),
    }
    const prior = entries.get(id)
    const candidate = { ...hit, id, listing, listings: [listing] }
    entries.set(id, prior ? mergeListings(prior, candidate) : candidate)
  }
  return [...entries.values()]
}

type Remote = {
  input: ImportInput
  archive: Buffer
  version: string
  author: string
  url: string
  license?: string
}
type Ticket = { view: DiscoveryInspection; input: ImportInput; release?: Remote }
export type DiscoveryContext = {
  settings: () => DiscoverySettings
  io: DiscoveryTransport
  signal: AbortSignal
  checkOutbound?: OutboundGate
  observe?: (catalogId: string, candidate: DiscoveryCandidate) => DiscoveryCandidate | undefined
}

// Share immutable reads across inspection and import without retaining every
// Git tree and downloaded archive for the lifetime of the Console. Each cache
// can hold one import budget, or the newest result if it alone is larger.
class Recent<T> {
  #items = new Map<string, { data: T; bytes: number }>()
  #size = 0
  get(key: string) {
    return this.#items.get(key)?.data
  }
  *values() {
    for (const row of this.#items.values()) yield row.data
  }
  clear() {
    this.#items.clear()
    this.#size = 0
  }
  delete(key: string) {
    this.#size -= this.#items.get(key)?.bytes ?? 0
    this.#items.delete(key)
  }
  set(key: string, data: T, bytes = Buffer.byteLength(JSON.stringify(data))) {
    this.delete(key)
    const budget = importByteLimit()
    for (const oldest of this.#items.keys()) {
      if (this.#size + bytes <= budget) break
      this.delete(oldest)
    }
    this.#size += bytes
    this.#items.set(key, { data, bytes })
  }
}

// Both Console and Agent must first obtain a candidate, then inspect its
// contents before selecting subdirectories. No client-supplied local paths.
export class Discovery {
  #inspected: Pick<Recent<DiscoveryCandidate>, 'get' | 'set'>
  constructor(inspected: Pick<Recent<DiscoveryCandidate>, 'get' | 'set'> = new Recent()) {
    this.#inspected = inspected
  }

  #observe(ctx: DiscoveryContext, id: string, candidate: DiscoveryCandidate) {
    const prior = this.#inspected.get(id)
    const known = prior ? mergeListings(candidate, prior) : candidate
    const combined = ctx.observe?.(id, known) ?? known
    this.#inspected.set(id, combined)
    return combined
  }

  #results = new Recent<Map<string, DiscoveryCandidate>>()
  #tickets = new Recent<Ticket>()
  #settings?: DiscoverySettings
  #cache = new Recent<Awaited<ReturnType<GitReader>>>()

  #check(ctx: DiscoveryContext) {
    ctx.signal.throwIfAborted()
    const settings = ctx.settings()
    if (this.#settings && !isDeepStrictEqual(settings, this.#settings)) {
      this.#tickets.clear()
      this.#results.clear()
      this.#cache.clear()
    }
    this.#settings = settings
    return settings
  }

  #gate(ctx: DiscoveryContext) {
    const check = ctx.checkOutbound?.()
    if (check && !check.allowed) throw new OutboundBlockedError(check.reason)
  }

  #read(ctx: DiscoveryContext): DiscoveryTransport['read'] {
    return async (url) => {
      this.#gate(ctx)
      return ctx.io.read(url)
    }
  }

  #bytes(ctx: DiscoveryContext): DiscoveryTransport['bytes'] {
    return async (url) => {
      this.#gate(ctx)
      return ctx.io.bytes(url)
    }
  }

  #git(ctx: DiscoveryContext): GitReader {
    return async (path) => {
      this.#gate(ctx)
      // Cache only immutable Git objects. Refresh branch tips on every search.
      const cached = this.#cache.get(path)
      if (cached) return cached
      const data = await ctx.io.git(path)
      ctx.signal.throwIfAborted()
      if (!data.truncated && /\/git\/(trees|blobs)\/|\/contents\/.*\?ref=[a-f0-9]{40}$/.test(path)) this.#cache.set(path, data)
      return data
    }
  }

  async search(ctx: DiscoveryContext, raw: unknown, selected?: unknown): Promise<DiscoverySearch> {
    this.#gate(ctx)
    const settings = this.#check(ctx)
    const choices = selected ?? settings.enabled
    if (!providerList(choices) || choices.some((p) => !settings.enabled.includes(p)))
      throw new Error('请选择已启用的插件来源。')
    const { query, direct } = searchTarget(
      typeof raw === 'string' ? raw.trim() : '',
      selected == null ? undefined : choices,
    )
    // Sending a query over an unauthenticated channel requires an explicit
    // Console selection. Even enabled, this source is excluded from fan-out.
    const manualOnly =
      manualSkillNet() &&
      !(
        settings.manualSkillNet &&
        Array.isArray(selected) &&
        selected.length === 1 &&
        selected[0] === 'skillnet'
      )
    const sources = choices.filter((p) => (p === 'github') === !!direct && !(p === 'skillnet' && manualOnly))
    if (!sources.length && !direct && manualOnly && choices.includes('skillnet'))
      throw new Error('请在 Console 搜索来源中单独选择 SkillNet。')
    if (!sources.length)
      throw new Error(
        direct
          ? '请启用并选择 GitHub 来源打开仓库。'
          : '请启用并选择关键词搜索平台，或在 GitHub 来源中输入 owner/repo 或完整仓库地址。',
      )
    const read = this.#read(ctx)
    const groups = await Promise.all(
      sources.map(async (provider) => {
        let hits: DiscoveryHit[] = []
        let error: string | undefined
        let issue: RequestIssue | undefined
        try {
          if (provider === 'github' && direct) {
            hits.push({
              name: direct.subdir?.split('/').pop() || direct.repo,
              description: direct.subdir ?? direct.repo,
              source: direct,
              listing: {
                provider,
                id: query,
                url: /^https:\/\//i.test(query) ? query : 'https://github.com/' + query,
              },
            })
          } else if (provider === 'marketplace') {
            const results = await Promise.allSettled(
              settings.marketplaces.map((m) => searchMarketplace(m, query, this.#git(ctx))),
            )
            const errors: string[] = []
            results.forEach((result, i) => {
              if (result.status === 'fulfilled') hits.push(...result.value)
              else {
                if (result.reason instanceof OutboundBlockedError) throw result.reason
                errors.push(settings.marketplaces[i].repo + ' ' + publicError(result.reason))
              }
            })
            if (errors.length) error = errors.join(' ')
          } else if (provider === 'opensauce') hits = await searchOpenSauce(query, read)
          else if (provider !== 'github') hits = await searchProvider(provider, query, read)
        } catch (e) {
          if (e instanceof OutboundBlockedError) throw e
          error = publicError(e)
          issue = requestFields(e)
        }
        return { hits, status: { provider, count: hits.length, ...(error && { error }), ...issue } }
      }),
    )
    if (!isDeepStrictEqual(this.#check(ctx), settings)) throw new Error('来源设置已变更，请重新搜索。')
    // Interleave native rankings: a longer first page is not a quality signal.
    const hits: DiscoveryHit[] = []
    for (let i = 0; groups.some((g) => g.hits.length > i); i++)
      for (const group of groups) if (group.hits[i]) hits.push(group.hits[i])
    const candidates = combine(hits)
    if (candidates.length) {
      const page = new Map(candidates.map((c) => [c.id, c]))
      this.#results.set(randomUUID(), page, Buffer.byteLength(JSON.stringify(candidates)))
    }
    return { candidates, providers: groups.map((g) => g.status) }
  }

  #candidate(ctx: DiscoveryContext, id: string, inspected?: DiscoveryCandidate) {
    const settings = this.#check(ctx)
    const matches = [...this.#results.values()].flatMap(page => page.get(id) ?? [])
    const candidate = inspected ?? matches.pop()
    if (!candidate) throw new Error('请先搜索插件并使用结果中的 id。')
    // A narrower query or an older inspection ticket must not discard known
    // declarations for this exact release. Keep the inspected record intact.
    return { settings, candidate: pinnedVersion(candidate.source) ? matches.reduce(mergeListings, candidate) : candidate }
  }

  // Read-only listings have no archive or install ticket. Recheck the session
  // before using a search result, just as for an installable candidate.
  metadata(ctx: DiscoveryContext, id: string) {
    const { candidate } = this.#candidate(ctx, id)
    if (candidate.unavailable || candidate.source.kind === 'metadata') return candidate
  }

  async inspect(ctx: DiscoveryContext, id: string) {
    this.#gate(ctx)
    const { settings, candidate: hit } = this.#candidate(ctx, id)
    let candidate = hit
    const s = candidate.source
    if (candidate.unavailable || s.kind === 'metadata')
      throw new Error(candidate.unavailable || '当前来源仅支持检索。')
    let release: Remote | undefined
    let input: ImportInput
    if (s.kind === 'github')
      input = {
        kind: 'github',
        source: s.repo,
        ref: s.ref,
        subdir: s.subdir,
        expectedCommit: s.ref && /^[a-f0-9]{40}$/.test(s.ref) ? s.ref : undefined,
      }
    else {
      const read = this.#read(ctx)
      const bytes = this.#bytes(ctx)
      release =
        s.kind === 'clawhub' ? await fetchClawHub(s, read, bytes) : await fetchOpenSauce(s, read, bytes)
      // A local fingerprint can identify a normalized file set, but only
      // the upstream checksum binds the original download.
      input = { ...release.input, sha256: release.input.sha256 ?? createHash('sha256').update(release.archive).digest('hex') }
      // The verified release may declare terms absent from the search card.
      // Retain both when they differ and apply the normal per-use checks.
      if (release.license) candidate = mergeListings(hit, {
        ...hit, listings: [{ ...hit.listing, license: release.license }], signals: { license: release.license },
      })
    }
    const result = await inspectSource(
      input,
      '',
      this.#git(ctx),
      release?.archive,
      s.kind === 'github' ? s.skillName : undefined,
    )
    if (!isDeepStrictEqual(this.#check(ctx), settings)) throw new Error('来源设置已变更，请重新搜索。')
    const inspectionId = result.components.some(c => !c.problem) ? randomUUID() : ''
    const view = { ...result, candidate, inspectionId, ...(release && { ref: release.version }),
      ...(!inspectionId && { metadataOnly: true, unavailable: result.problem }),
      ...(result.commit && s.kind === 'github' && {
        rawBase: 'https://raw.githubusercontent.com/' + s.repo + '/' + result.commit + '/',
        next: '如不能自动导入，可在获准会话用 download_source 按 rawBase 和逐段编码的原路径单独查阅公开文件。'
      }) }
    if (researchSecret(view)) throw new Error('插件清单包含不宜展示的内容。')
    if (!inspectionId) return view
    const root = release?.url ?? result.source.toLowerCase()
    const version = result.commit ?? release?.version
    if (version) for (const { subdir, name } of result.components)
      this.#observe(ctx, remoteCatalogId(root, version, subdir, name, input.sha256), candidate)
    this.#tickets.set(
      inspectionId,
      { view, input, release },
      Buffer.byteLength(JSON.stringify(view)) + (release?.archive.length ?? 0),
    )
    return view
  }

  async load(ctx: DiscoveryContext, inspectionId: string, selection?: unknown, originalPaths?: unknown) {
    this.#gate(ctx)
    const settings = this.#check(ctx)
    const ticket = this.#tickets.get(inspectionId)
    if (!ticket) throw new Error('请先检查插件，使用当前 inspectionId 选择组件。')
    const { view, release } = ticket
    const paths = new Set(view.components.filter(c => !c.problem).map((c) => c.subdir))
    const subdirs = selection ?? (paths.size === 1 ? [...paths] : undefined)
    if (
      !Array.isArray(subdirs) ||
      !subdirs.length ||
      subdirs.some((p) => !paths.has(p)) ||
      new Set(subdirs).size !== subdirs.length
    )
      throw new Error('请选择检查结果中的组件 subdir，根目录用空字符串。')
    checkOriginalPaths(originalPaths)
    const input = { ...ticket.input, subdirs, expectedCommit: view.commit, ...(originalPaths && { originalPaths }) }
    const items = await importSkills({ ...input, sha256: release?.input.sha256 }, '', release?.archive, this.#git(ctx))
    if (!isDeepStrictEqual(this.#check(ctx), settings)) throw new Error('来源设置已变更，请重新检查。')
    if (release)
      for (const item of items) {
        item.sha256 = input.sha256
        item.upstreamSource = release.url
        item.upstreamVersion = release.version
        item.author = release.author
        item.license ??= release.license
        item.ref = release.version
      }
    const { candidate } = this.#candidate(ctx, view.candidate.id, view.candidate)
    if (candidate.unavailable) throw new Error(candidate.unavailable)
    for (const item of items) {
      const root = release?.url ?? item.source.toLowerCase()
      const version = item.commit ?? release?.version
      if (!version) throw new Error('无法核对组件的固定版本。')
      item.discovery = this.#observe(ctx, remoteCatalogId(root, version, item.subdir ?? '', item.skill.name, item.sha256), candidate)
    }
    this.#tickets.delete(inspectionId)
    return { input, items, candidate }
  }
}
