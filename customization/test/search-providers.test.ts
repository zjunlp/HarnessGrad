import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { SearchConfig } from '../src/search-config.ts'
import { parseSearch, searchRequest } from '../src/search-providers.ts'

const key = 'offline-test-credential'
const query = '潮位 & sea level / ?q=station'
const link = 'https://example.org/tides'
const title = 'Tides'
const summary = 'Gauge summary'
const excerpt = 'Published excerpt'
const published = '2026-04-02'
const hidden = { request: key, debug: { authorization: key } }

function config(provider: string, engine = ''): SearchConfig {
  return {
    provider,
    engine,
    key,
    label: 'fixture',
    url:
      provider === 'aliyun'
        ? 'https://tenant.platform-cn-shanghai.opensearch.aliyuncs.com'
        : 'https://fixture.invalid/private',
    workspace: 'ocean archives',
  }
}

type RequestExample = [provider: string, engine: string, endpoint: string, payload: object]
const posts: RequestExample[] = [
  [
    'brave-context',
    '',
    'https://api.search.brave.com/res/v1/llm/context',
    { q: query, enable_source_metadata: true },
  ],
  [
    'tavily',
    '',
    'https://api.tavily.com/search',
    { query, search_depth: 'basic', include_published_date: true },
  ],
  ['deepseek', '', 'https://api.deepseek.com/v1/tools/search', { query }],
  ['kimi', 'basic', 'https://api.moonshot.cn/v1/tools/search', { text_query: query }],
  ['kimi', 'pro', 'https://api.moonshot.cn/v1/tools/search_pro', { text_query: query }],
  [
    'aliyun',
    '',
    'https://tenant.platform-cn-shanghai.opensearch.aliyuncs.com/v3/openapi/workspaces/ocean%20archives/web-search/ops-web-search-001',
    { query },
  ],
  ['tencent', '', 'https://api.wsa.cloud.tencent.com/SearchPro', { Query: query }],
  ['minimax', 'cn', 'https://api.minimax.cn/v1/coding_plan/search', { q: query }],
  ['minimax', 'global', 'https://api.minimax.io/v1/coding_plan/search', { q: query }],
  ['stepfun', '', 'https://api.stepfun.com/v1/search', { query }],
  [
    'doubao-custom',
    '',
    'https://open.feedcoopapi.com/search_api/web_search',
    { Query: query, SearchType: 'web', Filter: { NeedUrl: true } },
  ],
  [
    'doubao-global',
    '',
    'https://open.feedcoopapi.com/search_api/global_search',
    { Query: query, SearchType: 'web' },
  ],
]
for (const engine of ['search_std', 'search_pro', 'search_pro_sogou', 'search_pro_quark'])
  posts.push([
    'zhipu',
    engine,
    'https://open.bigmodel.cn/api/paas/v4/web_search',
    { search_query: query, search_engine: engine, search_intent: false },
  ])
for (const edition of ['standard', 'turbo', 'pro'])
  posts.push([
    'baidu',
    edition,
    'https://qianfan.baidubce.com/v2/ai_search/web_search',
    { messages: [{ role: 'user', content: query }], search_source: 'baidu_search_v2', edition },
  ])

test('all POST routes use only the selected origin, authentication header, JSON body and supported first page', () => {
  assert.equal(new Set(posts.map(([provider]) => provider)).size, 12)
  for (const [provider, engine, endpoint, payload] of posts) {
    const settings = config(provider, engine)
    const request = searchRequest(settings, query, 0)
    assert.equal(request.url.href, endpoint)
    assert.deepEqual(JSON.parse(request.body!), payload, provider)
    assert.deepEqual(request.headers, {
      Accept: 'application/json',
      'Content-Type': ['aliyun', 'tencent'].includes(provider)
        ? 'application/json; charset=UTF-8'
        : 'application/json',
      ...(provider === 'brave-context'
        ? { 'X-Subscription-Token': key }
        : { Authorization: 'Bearer ' + key }),
    })
    assert.throws(() => searchRequest(settings, query, 1), /页码/)
  }
})

test('Brave uses zero-based offsets, SearXNG keeps endpoint options and replaces reserved parameters exactly once', () => {
  for (const offset of [0, 3]) {
    const brave = searchRequest(config('brave'), query, offset)
    assert.equal(brave.body, undefined)
    assert.equal(brave.url.origin + brave.url.pathname, 'https://api.search.brave.com/res/v1/web/search')
    assert.deepEqual(Object.fromEntries(brave.url.searchParams), {
      q: query,
      offset: String(offset),
      result_filter: 'web',
      extra_snippets: 'true',
      text_decorations: 'false',
    })
    assert.deepEqual(brave.headers, { Accept: 'application/json', 'X-Subscription-Token': key })
    for (const path of ['/base', '/base/', '/base/search/', '/base/search']) {
      const url = 'https://fixture.invalid' + path + '?lang=zh&q=old&q=dup&format=html&pageno=33&lang=en'
      const request = searchRequest({ ...config('searxng'), url }, query, offset)
      assert.equal(request.body, undefined)
      assert.deepEqual(request.headers, { Accept: 'application/json', Authorization: 'Bearer ' + key })
      assert.equal(request.url.pathname, '/base/search')
      assert.deepEqual(request.url.searchParams.getAll('q'), [query])
      assert.deepEqual(request.url.searchParams.getAll('pageno'), [String(offset + 1)])
      assert.deepEqual(request.url.searchParams.getAll('format'), ['json'])
      assert.deepEqual(request.url.searchParams.getAll('lang'), ['zh', 'en'])
    }
  }
  const anonymous = searchRequest({ ...config('searxng'), url: 'http://fixture.invalid', key: '' }, query, 0)
  assert.deepEqual(anonymous.headers, { Accept: 'application/json' })
  assert.equal(anonymous.url.pathname, '/search')
  for (const offset of [-1, 0.1, Number.NaN, Infinity, Number.MAX_SAFE_INTEGER])
    assert.throws(() => searchRequest(config('searxng'), query, offset))
  assert.throws(() => searchRequest(config('unconfigured'), query, 0))
})

test('fourteen services preserve ranked excerpts and whitelisted scalar and structured source metadata', () => {
  const basic = { url: link, title, ...hidden }
  const content = { ...basic, content: excerpt }
  const expected = { url: link, title, snippet: excerpt }
  const date = { publishedDate: published }
  const pages = [
    JSON.stringify({
      ...content,
      passage: summary,
      date: published,
      score: 0,
      deeplinks: [{ url: link, ...hidden }],
    }),
    'malformed',
  ]
  const portions = [
    { Type: 'text', Text: 'One' },
    { Type: 'image', Image: { ImageUrl: link } },
    { Type: 'text', Text: 'Two' },
  ]
  const examples: [string, object, object][] = [
    [
      'searxng',
      { results: [{ ...content, ...date, score: 0.5, engine: 'A', engines: ['B', hidden] }] },
      { ...date, score: 0.5, engine: 'A', engines: ['B'] },
    ],
    [
      'brave',
      {
        web: {
          results: [
            {
              ...basic,
              description: excerpt,
              language: 'en',
              age: 'today',
              page_age: published,
              extra_snippets: [summary, hidden],
            },
          ],
        },
      },
      { language: 'en', age: 'today', page_age: published, extra_snippets: [summary] },
    ],
    [
      'brave-context',
      {
        grounding: { generic: [{ url: link, snippets: [summary, null, ''] }] },
        sources: {
          [link]: {
            ...basic,
            snippet: excerpt,
            age: [published],
            thumbnail: { src: link, ...hidden },
            fetched_content_timestamp: 42,
          },
        },
      },
      { snippets: [summary], age: [published], thumbnail: { src: link }, fetched_content_timestamp: 42 },
    ],
    [
      'tavily',
      {
        results: [
          {
            ...content,
            score: 0.9,
            raw_content: 'document',
            published_date: published,
            images: [{ url: link, ...hidden }],
          },
        ],
      },
      { score: 0.9, raw_content: 'document', ...date, images: [{ url: link }] },
    ],
    [
      'zhipu',
      {
        search_result: [
          { link, title, content: excerpt, publish_date: published, media: 'press', ...hidden },
        ],
      },
      { ...date, media: 'press' },
    ],
    [
      'deepseek',
      {
        results: [
          {
            ...basic,
            summary: excerpt,
            snippet: summary,
            date: published,
            content: 'page',
            authority: 3,
            rerank_score: 1.5,
          },
        ],
      },
      { source_snippet: summary, raw_content: 'page', ...date, authority: 3, rerank_score: 1.5 },
    ],
    [
      'kimi',
      {
        search_results: [
          { ...basic, snippet: excerpt, text: 'article', chunks: [{ text: summary, score: 0.7, ...hidden }] },
        ],
      },
      { raw_content: 'article', chunks: [{ text: summary, score: 0.7 }] },
    ],
    [
      'aliyun',
      {
        result: {
          search_result: [
            {
              link,
              title,
              snippet: excerpt,
              content: 'page',
              meta_info: { publishedTime: published, ...hidden },
            },
          ],
        },
      },
      { ...date, raw_content: 'page' },
    ],
    [
      'tencent',
      { Response: { Pages: pages } },
      { ...date, score: 0, source_snippet: summary, deeplinks: [{ url: link }] },
    ],
    [
      'minimax',
      { base_resp: { status_code: 0 }, organic: [{ title, link, snippet: excerpt, date: published }] },
      date,
    ],
    [
      'stepfun',
      { results: [{ ...content, position: 1, time: published }] },
      { position: 1, indexedAt: published, raw_content: excerpt },
    ],
    [
      'doubao-custom',
      {
        Result: {
          WebResults: [
            {
              Url: link,
              Title: title,
              Summary: excerpt,
              Snippet: summary,
              Content: 'page',
              SortId: 1,
              SiteName: 'Tidal',
              AuthInfoLevel: 2,
              ...hidden,
            },
          ],
        },
      },
      { source_snippet: summary, raw_content: 'page', rank: 1, site: 'Tidal', authority_level: 2 },
    ],
    [
      'doubao-global',
      {
        Result: {
          ErrorCode: 0,
          Documents: [
            {
              Url: link,
              Title: title,
              Rank: 0,
              DocumentInfo: { PublishTime: published, Filetype: 'pdf' },
              HostInfo: { Hostname: 'example.org', AuthorityLevel: 1 },
              Snippet: portions.map((item) => ({ ...item, ...hidden })),
            },
          ],
        },
      },
      {
        snippet: 'One\nTwo',
        snippets: portions,
        rank: 0,
        site: 'example.org',
        filetype: 'pdf',
        authority_level: 1,
        ...date,
      },
    ],
    [
      'baidu',
      {
        references: [
          { ...content, type: 'image' },
          {
            ...basic,
            type: 'web',
            website: 'site',
            snippet: excerpt,
            content: 'article',
            authority_score: 0.8,
          },
        ],
      },
      { type: 'web', site: 'site', raw_content: 'article', authority_score: 0.8 },
    ],
  ]
  assert.equal(new Set(examples.map(([provider]) => provider)).size, 14)
  for (const [provider, body, metadata] of examples) {
    assert.deepEqual(
      parseSearch(config(provider), { ...hidden, ...body }),
      { hits: [{ ...expected, ...metadata }] },
      provider,
    )
  }
})

test('fallback excerpts preserve service order, source joins and related queries while discarding malformed records', () => {
  assert.deepEqual(
    parseSearch(config('doubao-custom'), {
      Result: {
        WebResults: [
          { Url: link, Title: title, Snippet: summary, Content: 'document' },
          { Url: link, Title: title, Content: 'document' },
        ],
      },
    }),
    {
      hits: [
        { url: link, title, snippet: summary, raw_content: 'document' },
        { url: link, title, snippet: 'document', raw_content: 'document' },
      ],
    },
  )
  const other = 'https://example.org/other'
  assert.deepEqual(
    parseSearch(config('brave-context'), {
      grounding: {
        generic: [
          { url: other, snippets: [null, summary, excerpt] },
          { url: link, title, snippets: [] },
        ],
      },
      sources: { [link]: { title: 'not preferred', snippet: excerpt }, [other]: { title: 'Other' } },
    }),
    {
      hits: [
        { url: other, title: 'Other', snippet: summary, snippets: [summary, excerpt] },
        { url: link, title, snippet: excerpt },
      ],
    },
  )
  assert.deepEqual(
    parseSearch(config('minimax'), {
      organic: [null, { link: 'data:bad' }, { link, title }, { link: other, snippet: summary }],
      related_searches: [
        { query: 'tide station' },
        { query: ' ' },
        { query: hidden },
        null,
        { query: 'tide times' },
      ],
    }),
    {
      hits: [
        { url: link, title, snippet: '' },
        { url: other, title: other, snippet: summary },
      ],
      related: ['tide station', 'tide times'],
    },
  )
  const urls = [
    'javascript:alert(1)',
    '/reference',
    'https://@example.org',
    'https://user:pass@example.org',
    'https://example.org:bad',
    null,
    hidden,
  ]
  assert.deepEqual(
    parseSearch(config('tavily'), {
      results: [...urls.map((url) => ({ url })), { url: link, content: hidden, score: hidden }],
    }),
    { hits: [{ url: link, title: link, snippet: '' }] },
  )
})

test('documented empty responses are distinct from malformed results and rejected requests never echo details', () => {
  const empty: [string, object][] = [
    ['brave', { type: 'search', web: null }],
    ['brave-context', { grounding: { generic: [] } }],
    ['doubao-custom', { Result: { ResultCount: 0, WebResults: null } }],
    ['doubao-global', { Result: { TotalDocCount: 0 } }],
    ['baidu', { request_id: 'completed' }],
    ['tencent', { Response: { Pages: [] } }],
  ]
  for (const [provider, body] of empty) assert.deepEqual(parseSearch(config(provider), body), { hits: [] })
  const errors: [string, unknown][] = [
    ['brave', { web: { results: null } }],
    ['brave-context', { grounding: { generic: {} } }],
    ['minimax', { base_resp: { status_code: 1004, status_msg: key }, organic: [] }],
    ['aliyun', { code: 'Rejected', message: key, result: { search_result: [] } }],
    ['tencent', { Response: { Error: { Message: key }, Pages: [] } }],
    ['tencent', { Response: { Pages: ['{' + key, 0] } }],
    ['doubao-custom', { ResponseMetadata: { Error: hidden }, Result: { WebResults: [] } }],
    ['doubao-custom', { Result: { ResultCount: 1 } }],
    ['doubao-global', { Result: { ErrorCode: 12, ErrorMsg: key, Documents: [] } }],
    ['baidu', { code: 'Failed', request_id: key }],
    ['baidu', { request_id: key, references: {} }],
    ['unknown', null],
  ]
  for (const provider of new Set(['searxng', 'brave', ...posts.map(([provider]) => provider)])) {
    errors.push([provider, { error: hidden }], [provider, { message: key }])
  }
  for (const [provider, body] of errors) {
    assert.throws(() => parseSearch(config(provider), body), { message: '搜索服务返回错误或结果格式无效。' })
  }
})
