import type { SearchConfig } from './search-config.ts'

type Row = Record<string, unknown>
type Request = { url: URL; headers: Record<string, string>; body?: string }
type Results = { hits: Row[]; related?: string[] }

// Config validation owns endpoint and credential policy. Only SearXNG and the
// selected Aliyun workspace have configurable endpoints.
export function searchRequest(config: SearchConfig, query: string, offset: number): Request {
  const { provider, engine, key } = config
  if (
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    (offset !== 0 && !['searxng', 'brave'].includes(provider))
  )
    throw new Error('当前搜索服务不支持此页码。')
  const headers: Record<string, string> = { Accept: 'application/json' }
  if (provider === 'brave' || provider === 'brave-context') headers['X-Subscription-Token'] = key
  else if (key) headers.Authorization = 'Bearer ' + key
  function post(endpoint: string, payload: Row): Request {
    headers['Content-Type'] =
      provider === 'aliyun' || provider === 'tencent' ? 'application/json; charset=UTF-8' : 'application/json'
    return { url: new URL(endpoint), headers, body: JSON.stringify(payload) }
  }
  switch (provider) {
    case 'searxng': {
      if (!Number.isSafeInteger(offset + 1)) throw new Error('请使用有效的搜索页码。')
      const url = new URL(config.url)
      const path = url.pathname.replace(/\/+$/, '')
      url.pathname = path.endsWith('/search') ? path : path + '/search'
      url.searchParams.set('q', query)
      url.searchParams.set('format', 'json')
      url.searchParams.set('pageno', String(offset + 1))
      return { url, headers }
    }
    case 'brave': {
      const url = new URL('https://api.search.brave.com/res/v1/web/search')
      url.search = new URLSearchParams({
        q: query,
        offset: String(offset),
        result_filter: 'web',
        text_decorations: 'false',
        extra_snippets: 'true',
      }).toString()
      return { url, headers }
    }
    case 'brave-context':
      return post('https://api.search.brave.com/res/v1/llm/context', {
        q: query,
        enable_source_metadata: true,
      })
    case 'tavily':
      return post('https://api.tavily.com/search', {
        query,
        search_depth: 'basic',
        include_published_date: true,
      })
    case 'zhipu':
      return post('https://open.bigmodel.cn/api/paas/v4/web_search', {
        search_query: query,
        search_engine: engine,
        search_intent: false,
      })
    case 'deepseek':
      return post('https://api.deepseek.com/v1/tools/search', { query })
    case 'kimi':
      return post('https://api.moonshot.cn/v1/tools/' + (engine === 'pro' ? 'search_pro' : 'search'), {
        text_query: query,
      })
    case 'aliyun': {
      // Treat the workspace as one RFC 3986 path segment, as in urllib.quote.
      const workspace = encodeURIComponent(config.workspace).replace(
        /[!'()*]/g,
        (char) => '%' + char.charCodeAt(0).toString(16).toUpperCase(),
      )
      return post(
        new URL('/v3/openapi/workspaces/' + workspace + '/web-search/ops-web-search-001', config.url).href,
        { query },
      )
    }
    case 'tencent':
      return post('https://api.wsa.cloud.tencent.com/SearchPro', { Query: query })
    case 'minimax':
      return post(
        (engine === 'global' ? 'https://api.minimax.io' : 'https://api.minimax.cn') +
          '/v1/coding_plan/search',
        { q: query },
      )
    case 'stepfun':
      return post('https://api.stepfun.com/v1/search', { query })
    case 'doubao-custom':
      return post('https://open.feedcoopapi.com/search_api/web_search', {
        Query: query,
        SearchType: 'web',
        Filter: { NeedUrl: true },
      })
    case 'doubao-global':
      return post('https://open.feedcoopapi.com/search_api/global_search', {
        Query: query,
        SearchType: 'web',
      })
    case 'baidu':
      return post('https://qianfan.baidubce.com/v2/ai_search/web_search', {
        messages: [{ role: 'user', content: query }],
        search_source: 'baidu_search_v2',
        edition: engine,
      })
    default:
      throw new Error('不支持该搜索服务。')
  }
}

function invalid(): never {
  throw new Error('搜索服务返回错误或结果格式无效。')
}

function object(value: unknown): value is Row {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function text(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim()
}

// Scalars are copied only under known field names. Structured metadata gets
// its own projection, so nested request dumps never travel through a hit.
function scalar(value: unknown) {
  return text(value) || Number.isFinite(value) || typeof value === 'boolean' ? value : undefined
}

function fields(row: unknown, ...names: string[]): Row {
  const out: Row = {}
  if (object(row)) {
    for (const key of names) {
      const value = scalar(row[key])
      if (value !== undefined) out[key] = value
    }
  }
  return out
}
function strings(values: unknown) {
  return Array.isArray(values) ? values.filter(text) : undefined
}
function objects(values: unknown, ...names: string[]) {
  if (!Array.isArray(values)) return
  const entries: (string | Row)[] = []
  for (const value of values) {
    if (text(value)) entries.push(value)
    else {
      const entry = fields(value, ...names)
      if (Object.keys(entry).length) entries.push(entry)
    }
  }
  return entries
}
function images(value: unknown) {
  return objects(value, 'url', 'src', 'title', 'description', 'width', 'height')
}

function results(rows: unknown, map: (hit: Row) => Row | undefined): Results {
  if (!Array.isArray(rows)) invalid()
  const hits: Row[] = []
  for (const row of rows) {
    if (!object(row)) continue
    const mapped = map(row)
    if (!mapped) continue
    const { url, title, snippet, ...metadata }: Row = { url: row.url, title: row.title, ...mapped }
    if (
      !text(url) ||
      !/^https?:\/\/[^/?#]+/i.test(url) ||
      /^https?:\/\/[^/?#]*@/i.test(url) ||
      !URL.canParse(url)
    )
      continue
    const hit: Row = { url, title: text(title) ? title : url, snippet: text(snippet) ? snippet : '' }
    for (const [key, value] of Object.entries(metadata)) {
      if (value != null && (!Array.isArray(value) || value.length)) hit[key] = value
    }
    hits.push(hit)
  }
  return { hits }
}

function braveContext(hit: Row, sources: unknown) {
  const candidate = text(hit.url) && object(sources) ? sources[hit.url] : undefined
  const source = object(candidate) ? candidate : {}
  const snippets = strings(hit.snippets)
  return {
    title: text(hit.title) ? hit.title : source.title,
    snippet: text(source.snippet) ? source.snippet : snippets?.[0],
    snippets,
    ...fields(
      source,
      'hostname',
      'age',
      'site_name',
      'favicon',
      'description',
      'fetched_content_timestamp',
      'thumbnail',
    ),
    ...(Array.isArray(source.age) && { age: strings(source.age) }),
    ...(object(source.thumbnail) && {
      thumbnail: fields(source.thumbnail, 'src', 'original', 'width', 'height'),
    }),
  }
}

// Some services expose both an extended summary and a shorter page excerpt.
function summary(primary: unknown, secondary: unknown, fallback?: unknown) {
  if (!text(primary)) return { snippet: text(secondary) ? secondary : fallback }
  return { snippet: primary, source_snippet: text(secondary) ? secondary : undefined }
}

function tencent(response: unknown) {
  if (!object(response) || 'Error' in response || !Array.isArray(response.Pages)) invalid()
  const pages: Row[] = []
  for (const raw of response.Pages) {
    try {
      const page = typeof raw === 'string' ? JSON.parse(raw) : raw
      if (object(page)) pages.push(page)
    } catch {
      // Some responses mix separately encoded pages with malformed entries.
    }
  }
  if (response.Pages.length && !pages.length) invalid()
  return results(pages, (hit) => ({
    ...summary(hit.content, hit.passage),
    ...fields(hit, 'site', 'score', 'authority_level', 'favicon'),
    publishedDate: scalar(hit.date),
    pics: images(hit.pics),
    images: images(hit.images),
    deeplinks: objects(hit.deeplinks, 'url', 'title', 'snippet', 'description'),
  }))
}

function doubaoGlobal(hit: Row) {
  const snippets = (Array.isArray(hit.Snippet) ? hit.Snippet : []).filter(object).map((part): Row => ({
    ...fields(part, 'Type', 'Text'),
    ...(object(part.Image) && { Image: fields(part.Image, 'ImageUrl', 'Width', 'Height') }),
  }))
  const doc = fields(hit.DocumentInfo, 'PublishTime', 'Filetype')
  const host = fields(hit.HostInfo, 'Hostname', 'IconUrl', 'AuthorityLevel')
  return {
    url: hit.Url,
    title: hit.Title,
    snippet: snippets
      .filter((part) => part.Type === 'text')
      .map((part) => part.Text)
      .filter(text)
      .join('\n'),
    snippets,
    rank: scalar(hit.Rank),
    publishedDate: doc.PublishTime,
    filetype: doc.Filetype,
    site: host.Hostname,
    favicon: host.IconUrl,
    authority_level: host.AuthorityLevel,
  }
}

function excerpt(hit: Row) {
  return {
    snippet: text(hit.snippet) ? hit.snippet : hit.content,
    raw_content:
      text(hit.snippet) && text(hit.content) && hit.content !== hit.snippet ? hit.content : undefined,
  }
}

export function parseSearch(config: SearchConfig, body: unknown): Results {
  if (!object(body) || body.error) invalid()
  switch (config.provider) {
    case 'searxng':
      return results(body.results, (hit) => ({
        ...fields(hit, 'engine', 'score', 'publishedDate'),
        engines: strings(hit.engines),
        snippet: hit.content,
      }))
    case 'brave':
      if (body.web == null && body.type === 'search') return { hits: [] }
      if (!object(body.web)) invalid()
      return results(body.web.results, (hit) => ({
        ...fields(hit, 'age', 'page_age', 'language'),
        extra_snippets: strings(hit.extra_snippets),
        snippet: hit.description,
      }))
    case 'brave-context':
      if (!object(body.grounding)) invalid()
      return results(body.grounding.generic, (hit) => braveContext(hit, body.sources))
    case 'tavily':
      return results(body.results, (hit) => ({
        ...fields(hit, 'raw_content', 'score', 'favicon'),
        images: images(hit.images),
        snippet: hit.content,
        publishedDate: scalar(hit.published_date),
      }))
    case 'zhipu':
      return results(body.search_result, (hit) => ({
        ...fields(hit, 'media', 'icon', 'refer'),
        url: hit.link,
        snippet: hit.content,
        publishedDate: scalar(hit.publish_date),
      }))
    case 'deepseek':
      return results(body.results, (hit) => ({
        ...fields(hit, 'site_name', 'site_icon', 'authority', 'rerank_score'),
        ...summary(hit.summary, hit.snippet),
        raw_content: scalar(hit.content),
        publishedDate: scalar(hit.date),
      }))
    case 'kimi':
      return results(body.search_results, (hit) => ({
        ...fields(hit, 'site_name', 'icon', 'mime', 'authority'),
        snippet: hit.snippet,
        chunks: objects(hit.chunks, 'text', 'score'),
        raw_content: scalar(hit.text),
        publishedDate: scalar(hit.date),
      }))
    case 'aliyun':
      if (body.code || !object(body.result)) invalid()
      return results(body.result.search_result, (hit) => ({
        ...excerpt(hit),
        url: hit.link,
        publishedDate: object(hit.meta_info) ? scalar(hit.meta_info.publishedTime) : undefined,
      }))
    case 'tencent':
      return tencent(body.Response)
    case 'minimax': {
      if ('base_resp' in body && (!object(body.base_resp) || body.base_resp.status_code !== 0)) invalid()
      const output = results(body.organic, (hit) => ({
        url: hit.link,
        snippet: hit.snippet,
        publishedDate: scalar(hit.date),
      }))
      if (Array.isArray(body.related_searches))
        output.related = body.related_searches
          .filter(object)
          .map((entry) => entry.query)
          .filter(text)
      return output
    }
    case 'stepfun':
      return results(body.results, (hit) => ({
        ...fields(hit, 'position'),
        snippet: text(hit.snippet) ? hit.snippet : hit.content,
        raw_content: scalar(hit.content),
        indexedAt: scalar(hit.time),
      }))
    case 'doubao-custom':
    case 'doubao-global': {
      if (object(body.ResponseMetadata) && body.ResponseMetadata.Error != null) invalid()
      const result = body.Result
      if (!object(result)) invalid()
      if (config.provider === 'doubao-global') {
        if (result.ErrorCode != null && result.ErrorCode !== 0) invalid()
        if (result.Documents == null && result.TotalDocCount === 0) return { hits: [] }
        return results(result.Documents, doubaoGlobal)
      }
      if (result.WebResults == null && result.ResultCount === 0) return { hits: [] }
      return results(result.WebResults, (hit) => ({
        url: hit.Url,
        title: hit.Title,
        ...summary(hit.Summary, hit.Snippet, hit.Content),
        raw_content: scalar(hit.Content),
        publishedDate: scalar(hit.PublishTime),
        site: scalar(hit.SiteName),
        favicon: scalar(hit.LogoUrl),
        rank: scalar(hit.SortId),
        score: scalar(hit.RankScore),
        authority: scalar(hit.AuthInfoDes),
        authority_level: scalar(hit.AuthInfoLevel),
      }))
    }
    case 'baidu':
      if (body.code) invalid()
      if (body.references == null && text(body.request_id)) return { hits: [] }
      return results(body.references, (hit) => {
        if (hit.type != null && hit.type !== 'web') return
        return {
          ...excerpt(hit),
          ...fields(hit, 'type', 'web_anchor', 'rerank_score', 'authority_score'),
          publishedDate: scalar(hit.date),
          site: scalar(hit.website),
          favicon: scalar(hit.icon),
        }
      })
    default:
      invalid()
  }
}
