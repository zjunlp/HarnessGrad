import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { GitReader } from '../src/registry-source.ts'
import { defaultMarketplaces, githubSource, searchMarketplace } from '../src/discovery-marketplaces.ts'

const commit = 'a'.repeat(40)
const blob = 'b'.repeat(40)
const pinned = 'c'.repeat(40)
const codex = '.agents/plugins/marketplace.json'
const claude = '.claude-plugin/marketplace.json'

function fixture(path: string, manifest: unknown, overrides: Awaited<ReturnType<GitReader>> = {}) {
  const requests: string[] = []
  const bytes = Buffer.from(typeof manifest === 'string' ? manifest : JSON.stringify(manifest))
  const body = { encoding: 'base64', content: bytes.toString('base64').replace(/.{60}/g, '$&\n') }
  const read: GitReader = async (url) => {
    requests.push(url)
    if (url.includes('/commits/')) return { sha: commit }
    if (url.endsWith('/git/blobs/' + blob)) return body
    assert.ok(url.includes('/contents/') && url.endsWith('?ref=' + commit))
    return { path, type: 'file', size: bytes.length, sha: blob, ...body, ...overrides }
  }
  return { requests, read }
}

test('GitHub URL parsing preserves ref, directory and SKILL.md semantics for provider hits', () => {
  const repo = 'my-org/tool.kit'
  const source = { kind: 'github', repo }
  const url = 'https://github.com/' + repo
  assert.deepEqual(githubSource(repo), source)
  assert.deepEqual(githubSource(url + '.git/'), source)
  assert.deepEqual(githubSource(url + '/tree/main/'), { ...source, ref: 'main' })
  assert.deepEqual(githubSource(url + '/blob/main/SKILL.md'), { ...source, ref: 'main' })
  for (const suffix of ['/tree/', '/blob/'])
    assert.deepEqual(githubSource(url + suffix + pinned + '/skills/pdf'), {
      ...source,
      ref: pinned,
      subdir: 'skills/pdf',
    })
  assert.deepEqual(githubSource(url + '/blob/release%2Fnext/tools/Easy%20Read/SKILL.md'), {
    ...source,
    ref: 'release/next',
    subdir: 'tools/Easy Read',
  })
  assert.deepEqual(githubSource(url + '/blob/v4/plugins/docs/.claude-plugin/plugin.json'), {
    ...source,
    ref: 'v4',
    subdir: 'plugins/docs',
  })
})

test('unsafe repository addresses, ref names, credentials and ambiguous paths cannot become targets', () => {
  for (const input of [
    null,
    {},
    'file:///thing',
    'https://github.com.evil.invalid/org/x',
    'http://github.com/org/x',
    'https://user:password@github.com/org/x',
    'https://github.com/org/x?token=secret',
    'https://github.com/org/x#v1',
    'git@github.com:org/x',
    'org/..',
    'org/.git',
    'org/x.git.git',
    'org/x/tree/../tool',
    'org/x/tree/v/./docs',
    'org/x/tree/main/../secret',
    'org/x/tree/v/a%2Fb',
    'org/x/tree/main/a/%2e%2e/secret',
    'org/x/tree/v/a%5Cb',
    'org/x/tree/v/api_key%3Dsk-0123456789abcdef',
    'org/x/tree/main/%00',
    'org/x/blob/v/%xx',
    'org/x/tree/ghp_12345678123456781234/demo',
    'org/x/tree/v/abc\u202Edef',
  ])
    assert.equal(githubSource(input), undefined, String(input))
})

test('built-in Codex search reads one index at its commit and keeps only inert metadata', async () => {
  assert.deepEqual(defaultMarketplaces, [
    { format: 'codex', repo: 'openai/plugins' },
    { format: 'claude', repo: 'anthropics/claude-plugins-official' },
  ])
  const { requests, read } = fixture(codex, {
    plugins: [
      {
        name: 'tools',
        source: { source: 'local', path: './plugins/tools/' },
        category: 'Office',
        author: { name: 'Editor', email: 'ignored@example.invalid' },
        version: '1.0',
        license: 'MIT',
        keywords: ['PDF'],
        policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL', products: ['CODEX', 'ignored'] },
        permissions: { allow: ['sensitive access'] },
        agents: [],
        lspServers: {},
        hooks: { command: 'run.sh' },
        mcpServers: { server: { url: 'https://private.invalid/' } },
        description: 'Authorization: Bearer token',
      },
      { name: 'unrelated', source: { source: 'local', path: './plugins/other' } },
    ],
  })
  const hits = await searchMarketplace(defaultMarketplaces[0], ' office  pdf ', read)
  assert.equal(hits.length, 1)
  const [hit] = hits
  assert.equal(hit.name, 'tools')
  assert.equal(hit.author, 'Editor')
  assert.equal(hit.description, '')
  assert.deepEqual(hit.source, {
    kind: 'github',
    repo: 'openai/plugins',
    ref: commit,
    subdir: 'plugins/tools',
  })
  assert.equal(hit.listing.url, 'https://github.com/openai/plugins/blob/' + commit + '/' + codex)
  assert.equal(hit.signals?.marketplaceCommit, commit)
  assert.equal(hit.signals?.marketplaceRef, 'HEAD')
  assert.equal(hit.signals?.authentication, 'ON_INSTALL')
  assert.deepEqual(hit.signals?.products, ['CODEX'])
  assert.equal(hit.signals?.version, '1.0')
  assert.equal(hit.signals?.license, 'MIT')
  assert.deepEqual(hit.signals?.permissions, ['permissions', 'mcpServers', 'hooks'])
  assert.doesNotMatch(JSON.stringify(hits), /ignored|sensitive access|run\.sh|private\.invalid|Bearer/)
  assert.deepEqual(requests, [
    '/repos/openai/plugins/commits/HEAD',
    '/repos/openai/plugins/contents/' + codex + '?ref=' + commit,
  ])
})

test('Claude relative paths resolve from the catalog root, with pluginRoot only for bare names', async () => {
  const { requests, read } = fixture(claude, {
    metadata: { pluginRoot: './nested/plugins' },
    plugins: [
      { name: 'root', source: '.' },
      { name: 'bare', source: 'docs' },
      { name: 'absolute-to-market', source: './extra/finance/tools' },
      { name: 'bad', source: 'malformed/path' },
    ],
  })
  const repo = 'team/custom-market'
  const hits = await searchMarketplace({ repo, format: 'claude', ref: 'release/stable' }, '', read)
  const root = { kind: 'github', repo, ref: commit }
  assert.deepEqual(
    hits.map((item) => item.source),
    [
      root,
      { ...root, subdir: 'nested/plugins/docs' },
      { ...root, subdir: 'extra/finance/tools' },
      { kind: 'metadata' },
    ],
  )
  assert.ok(hits[3].unavailable)
  assert.equal(requests[0], '/repos/team/custom-market/commits/release%2Fstable')
  assert.equal(hits[0].signals?.marketplaceRef, 'release/stable')
})

test('external sources keep their own revision, prefer a declared SHA and never trigger a fetch', async () => {
  const repo = 'team/tools'
  const { requests, read } = fixture(claude, {
    plugins: [
      { name: 'full', source: { source: 'github', repo, ref: 'v1', sha: pinned } },
      { name: 'dir', source: { source: 'git-subdir', url: repo, path: 'one/two', ref: 'release/v1' } },
      {
        name: 'ext',
        source: {
          source: 'git-subdir',
          url: 'https://github.com/team/tools.git',
          path: './pdf',
          sha: pinned,
        },
      },
      { name: 'url', source: { source: 'url', url: 'https://github.com/team/tools' } },
    ],
  })
  const hits = await searchMarketplace(defaultMarketplaces[1], '', read)
  const root = { kind: 'github', repo }
  assert.deepEqual(
    hits.map((item) => item.source),
    [
      { ...root, ref: pinned },
      { ...root, ref: 'release/v1', subdir: 'one/two' },
      { ...root, ref: pinned, subdir: 'pdf' },
      root,
    ],
  )
  assert.ok(hits.every((item) => item.signals?.marketplaceCommit === commit))
  assert.ok(requests.every((path) => path.startsWith('/repos/anthropics/claude-plugins-official/')))
  assert.equal(requests.length, 2)
})

test('unavailable policies, unsafe paths, unsupported sources and malformed pins remain metadata only', async () => {
  const invalid = [
    './a/../b',
    './a\\b',
    './%2e%2e/docs',
    './api_key=sk-0123456789abcdef',
    '/absolute',
    { source: 'local', path: 'C:/secret' },
    { source: 'github', repo: 'org/repo', ref: 'v1', sha: 'partial' },
    { source: 'github', repo: 'org/repo', ref: '../v1' },
    { source: 'git-subdir', url: 'org/repo' },
    { source: 'url', url: 'https://user:secret@github.com/org/repo' },
    { source: 'url', url: 'https://other.invalid/org/repo' },
    { source: 'npm', package: 'secret' },
    { source: 'command', command: 'secret' },
  ]
  const { read } = fixture(claude, {
    plugins: [
      { name: 'blocked', source: './tools', policy: { installation: 'NOT_AVAILABLE' } },
      ...invalid.map((source, i) => ({ name: 'bad-' + i, source })),
    ],
  })
  const hits = await searchMarketplace(defaultMarketplaces[1], '', read)
  assert.equal(hits.length, invalid.length + 1)
  assert.ok(hits.every((hit) => hit.source.kind === 'metadata' && hit.unavailable))
  assert.match(hits[0].unavailable!, /未开放/)
  assert.match(hits.at(-1)!.unavailable!, /命令/)
  assert.doesNotMatch(JSON.stringify(hits), /secret|other\.invalid/)
})

test('reject invalid settings before lookup, and malformed or incomplete catalogs before listing', async () => {
  const market = defaultMarketplaces[0]
  const { requests, read } = fixture(claude, {})
  await assert.rejects(searchMarketplace({ ...market, ref: '../x' }, '', read), /版本/)
  await assert.rejects(
    searchMarketplace({ ...market, repo: 'https://user:pw@github.com/a/b' }, '', read),
    /仓库/,
  )
  assert.deepEqual(requests, [])
  await assert.rejects(searchMarketplace({ ...market, ref: pinned }, '', read), /提交/)
  await assert.rejects(searchMarketplace(market, '', read), /未找到/)
  await assert.rejects(searchMarketplace(market, '', fixture(codex, {}).read), /plugins/)
  await assert.rejects(
    searchMarketplace(market, '', fixture(codex, '{"plugins":[],"plugins":[]}').read),
    /重复/,
  )
  for (const bad of [
    { type: 'symlink' },
    { type: 'dir' },
    { submodule_git_url: 'https://other.invalid/repo' },
    { size: 0 },
    { encoding: 'none', sha: '../escape' },
    { content: 'bad base64' },
  ]) {
    const discovery = fixture(codex, { plugins: [] }, bad)
    await assert.rejects(searchMarketplace(market, '', discovery.read), /未找到|不完整/)
    assert.equal(discovery.requests.length, 2)
  }
})

test('a file without inline bytes can use only its immutable blob within the marketplace repository', async () => {
  const { requests, read } = fixture(
    codex,
    {
      plugins: [{ name: 'docs', source: './plugins/文档' }],
    },
    { encoding: 'none', content: '' },
  )
  const [hit] = await searchMarketplace(defaultMarketplaces[0], 'docs', read)
  assert.deepEqual(hit.source, {
    kind: 'github',
    repo: 'openai/plugins',
    ref: commit,
    subdir: 'plugins/文档',
  })
  assert.deepEqual(requests, [
    '/repos/openai/plugins/commits/HEAD',
    '/repos/openai/plugins/contents/' + codex + '?ref=' + commit,
    '/repos/openai/plugins/git/blobs/' + blob,
  ])
})

test('the configured import budget applies before requesting the blob fallback', async (t) => {
  const old = process.env.HG_CUSTOMIZATION_IMPORT_BYTES
  t.after(() => {
    if (old === undefined) delete process.env.HG_CUSTOMIZATION_IMPORT_BYTES
    else process.env.HG_CUSTOMIZATION_IMPORT_BYTES = old
  })
  process.env.HG_CUSTOMIZATION_IMPORT_BYTES = '8'
  const { requests, read } = fixture(codex, { plugins: [] }, { encoding: 'none', content: '' })
  await assert.rejects(searchMarketplace(defaultMarketplaces[0], '', read), /HG_CUSTOMIZATION_IMPORT_BYTES/)
  assert.equal(requests.length, 2)
})

test('unknown market authentication values require review instead of being lost', async () => {
  const { read } = fixture(codex, {
    plugins: [{ name: 'login', source: './login', policy: { authentication: 'future-method' } }],
  })
  const [entry] = await searchMarketplace(defaultMarketplaces[0], 'login', read)
  assert.equal(entry.signals?.authentication, 'UNKNOWN')
})
