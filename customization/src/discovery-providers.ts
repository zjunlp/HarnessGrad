import { manualQuery, manualSkillNet } from './discovery-http.ts'
import type { DiscoveryHit, DiscoveryReader, Provider } from './discovery-contract.ts'
import { cleanLabel, githubSource } from './discovery-marketplaces.ts'

type SearchProvider = Exclude<Provider, 'marketplace' | 'github' | 'opensauce'>
type Row = Record<string, unknown>
type Signals = NonNullable<DiscoveryHit['signals']>

function row(value: unknown): Row {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Row) : {}
}

function label(value: unknown) {
  const text = typeof value === 'string' ? value.trim() : undefined
  return cleanLabel(text) ? text : undefined
}

function description(value: unknown) {
  if (typeof value !== 'string') return ''
  return label(value.replace(/\s+/gu, ' ')) ?? ''
}

function slug(value: unknown) {
  const s = label(value)
  return s && !s.includes('..') && /^[a-z0-9][a-z0-9_.-]*$/i.test(s) ? s : undefined
}

// Keep only scalar catalog signals. Remote commands, credentials, evaluation
// narratives and executable server configuration do not belong to a search result.
function signals(item: Row, ...keys: string[]) {
  const result: Signals = {}
  for (const key of keys) {
    const n = item[key]
    if (typeof n === 'number' && Number.isFinite(n) && n >= 0) result[key] = n
  }
  for (const key of ['tags', 'categories']) {
    const values = item[key]
    if (Array.isArray(values)) {
      const items = values.flatMap((value) => label(value) ?? [])
      if (items.length) result[key] = items
    }
  }
  const time = item.updatedAt
  const ms =
    typeof time === 'string'
      ? Date.parse(time)
      : typeof time === 'number'
        ? time * (time < 1e11 ? 1000 : 1)
        : NaN
  if (ms > 0 && ms < 8.64e15) result.updatedAt = new Date(ms).toISOString()
  return result
}

function skillsSh(item: Row): DiscoveryHit | undefined {
  const id = label(item.id)
  const source = label(item.source)
  const name = label(item.name)
  if (!id || !source || !name || !id.startsWith(source + '/')) return
  const key = slug(id.slice(source.length + 1))
  if (!key || id !== source + '/' + key) return
  const hit = {
    name,
    description: description(item.description),
    listing: { provider: 'skills-sh' as const, id, url: 'https://skills.sh/' + id },
    signals: signals(item, 'installs'),
  }
  const github = githubSource(source)
  if (github && source === github.repo)
    return { ...hit, author: source.split('/')[0], source: { ...github, skillName: name } }
  // The catalog includes /.well-known/ providers as well as GitHub repositories.
  if (slug(source) && source.includes('.'))
    return {
      ...hit,
      author: source,
      source: { kind: 'metadata' },
      unavailable: '该来源仅提供网站目录，暂不支持导入。',
    }
}

function skillsMp(item: Row): DiscoveryHit | undefined {
  const name = label(item.name)
  const id = label(item.id)
  const url = label(item.skillUrl)
  const source = githubSource(item.githubUrl)
  if (
    !name ||
    !id ||
    !source ||
    !url ||
    !/^https:\/\/skillsmp\.com\/(?:creators|skills)\/[\w.\/-]+$/.test(url)
  )
    return
  if (new URL(url).href !== url) return
  const info = signals(item, 'stars')
  const language = slug(item.contentLanguage)
  if (language) info.language = language
  return {
    name,
    description: description(item.description),
    author: source.repo.split('/')[0],
    listing: { provider: 'skillsmp', id, url },
    source: source.subdir ? source : { ...source, skillName: name },
    signals: info,
  }
}

function clawHub(item: Row): DiscoveryHit | undefined {
  const owner = slug(item.ownerHandle ?? row(item.owner).handle)
  const key = slug(item.slug)
  const trust = row(item.trust)
  if (!owner || !key || (trust.visibility && trust.visibility !== 'public')) return
  if (trust.installability && trust.installability !== 'installable') return
  if (row(row(item.native).skill).isSuspicious === true) return
  const info = {
    ...signals(item, 'score', 'downloads'),
    ...signals(row(item.metrics), 'bookmarks', 'rolling60DayInstalls'),
    ...signals(row(item.sourceIdentity), 'lifetimeInstalls'),
  }
  const freshness = slug(trust.sourceFreshness)
  if (freshness) info.sourceFreshness = freshness
  const common = {
    name: label(item.displayName) ?? key,
    description: description(item.summary),
    author: owner,
    signals: info,
  }
  // ClawHub search mixes native skills and externally indexed skills.sh records.
  // External rows can lack a version or a ClawHub scan. Never route them to its ZIP endpoint.
  if (item.source === 'skills-sh') {
    const identity = row(item.sourceIdentity)
    const repo = slug(identity.repo)
    if (!repo || identity.owner !== owner || identity.id !== owner + '/' + repo + '/' + key) return
    const source = githubSource(owner + '/' + repo)
    if (!source) return
    const scans = row(trust.upstreamScanners)
    for (const provider of ['genAgentTrustHub', 'snyk', 'socket']) {
      const status = slug(row(scans[provider]).status)
      if (status) info[provider] = status
    }
    return {
      ...common,
      listing: {
        provider: 'clawhub',
        id: 'skills-sh:' + identity.id,
        url: 'https://clawhub.ai/skills-sh/' + identity.id,
      },
      source: { ...source, skillName: key },
    }
  }
  if (item.source !== undefined && item.source !== 'clawhub') return
  const version = label(item.version)
  if (
    item.version != null &&
    (!version || !/^\d+\.\d+\.\d+(?:-[\w-]+(?:\.[\w-]+)*)?(?:\+[\w-]+(?:\.[\w-]+)*)?$/.test(version))
  )
    return
  if (version) info.version = version
  return {
    ...common,
    listing: {
      provider: 'clawhub',
      id: owner + '/' + key,
      url: 'https://clawhub.ai/' + owner + '/skills/' + key,
    },
    source: { kind: 'clawhub', owner, slug: key, ...(version && { version }) },
  }
}

function skillNet(item: Row): DiscoveryHit | undefined {
  const name = label(item.skill_name)
  const url = label(item.skill_url)
  if (!name || !url) return
  const source = githubSource(url)
  if (!source || !url.startsWith('https://github.com/')) return
  const info = signals(item, 'stars', 'relevance_score')
  const category = label(item.category)
  if (category) info.category = category
  const ratings = row(item.evaluation)
  for (const key of ['safety', 'completeness', 'executability', 'maintainability', 'cost_awareness']) {
    const level = row(ratings[key]).level
    if (level === 'Good' || level === 'Average' || level === 'Poor') info[key] = level
  }
  return {
    name,
    description: description(item.skill_description),
    author: source.repo.split('/')[0],
    listing: { provider: 'skillnet', id: url.slice('https://github.com/'.length), url },
    source: source.subdir ? source : { ...source, skillName: name },
    signals: info,
  }
}

function mcp(item: Row): DiscoveryHit | undefined {
  const server = row(item.server)
  const status = row(row(item._meta)['io.modelcontextprotocol.registry/official'])
  if (status.status !== 'active' || status.isLatest !== true) return
  const id = label(server.name)
  const version = label(server.version)
  if (!id || !/^[a-z0-9][a-z0-9.-]*\/[a-z0-9][a-z0-9_.-]*$/i.test(id) || !version) return
  return {
    name: label(server.title) ?? id,
    description: description(server.description),
    author: id.split('/')[0],
    listing: {
      provider: 'mcp',
      id,
      url: 'https://registry.modelcontextprotocol.io/?q=' + encodeURIComponent(id),
    },
    source: { kind: 'metadata' },
    signals: { ...signals(status), version },
    unavailable: '仅展示 MCP 服务元数据，不能直接接入第三方服务或执行安装命令。',
  }
}

function results(items: unknown, normalize: (item: Row) => DiscoveryHit | undefined) {
  if (!Array.isArray(items)) throw new Error('插件目录返回的结果格式无效。')
  const hits = new Map<string, DiscoveryHit>()
  for (const item of items) {
    const hit = normalize(row(item))
    if (hit && !hits.has(hit.listing.id)) hits.set(hit.listing.id, hit)
  }
  return [...hits.values()]
}

export async function searchProvider(
  provider: SearchProvider,
  query: string,
  read: DiscoveryReader,
): Promise<DiscoveryHit[]> {
  const q = query.trim()
  if (!label(q)) throw new Error('请填写要搜索的公开关键词。')
  async function get(endpoint: string, params: Record<string, string>) {
    const url = URL.parse(endpoint)
    if (
      !url ||
      (url.protocol !== 'https:' && !(provider === 'skillnet' && manualQuery(url))) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    )
      throw new Error('请使用有效的 HTTPS 插件目录地址。')
    url.search = new URLSearchParams(params).toString()
    return row(await read(url))
  }
  switch (provider) {
    case 'skills-sh':
      if ([...q].length < 2) throw new Error('在 skills.sh 搜索至少需要两个字符。')
      return results((await get('https://skills.sh/api/search', { q })).skills, skillsSh)
    case 'skillsmp': {
      if (!/[\p{L}\p{N}]/u.test(q)) throw new Error('在 SkillsMP 搜索需要至少一个文字或数字。')
      const data = await get('https://skillsmp.com/api/v1/skills/search', { q })
      return results(data.success === true && row(data.data).skills, skillsMp)
    }
    case 'clawhub':
      return results(
        (await get('https://clawhub.ai/api/v1/search', { q, nonSuspiciousOnly: 'true' })).results,
        clawHub,
      )
    case 'skillnet': {
      const base = process.env.HG_CUSTOMIZATION_SKILLNET_URL || 'https://api-skillnet.openkg.cn'
      const data = await get(base.replace(/\/+$/, '') + '/v1/search', { q, mode: 'keyword' })
      const hits = results(data.success === true && data.data, skillNet)
      if (manualSkillNet()) for (const hit of hits) hit.signals = { ...hit.signals, transport: 'HTTP' }
      return hits
    }
    case 'mcp': {
      if ([...q].length < 3) throw new Error('在 MCP Registry 搜索至少需要三个字符。')
      const data = await get('https://registry.modelcontextprotocol.io/v0.1/servers', {
        search: q,
        version: 'latest',
      })
      return results(data.servers, mcp)
    }
  }
}
