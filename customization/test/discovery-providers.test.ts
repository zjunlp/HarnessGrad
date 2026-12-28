import assert from 'node:assert/strict'
import { test } from 'node:test'
import { searchProvider } from '../src/discovery-providers.ts'

const term = 'csv & 数据?source=private'
const repo = 'example/reports'
const sha = 'd'.repeat(40)
const github = 'https://github.com/' + repo
const credential = 'secret=sk-must-stay-private'
const search = (provider: Parameters<typeof searchProvider>[0], body: unknown) =>
  searchProvider(provider, term, async () => body)

test('catalog queries are encoded as one parameter and only use their public endpoints', async (t) => {
  const env = process.env
  process.env = { ...env }
  delete process.env.HG_CUSTOMIZATION_SKILLNET_URL
  t.after(() => {
    process.env = env
  })
  const cases = [
    ['skills-sh', 'https://skills.sh/api/search', { skills: [] }],
    ['skillsmp', 'https://skillsmp.com/api/v1/skills/search', { success: true, data: { skills: [] } }],
    ['clawhub', 'https://clawhub.ai/api/v1/search', { results: [] }],
    ['skillnet', 'https://api-skillnet.openkg.cn/v1/search', { success: true, data: [] }],
    ['mcp', 'https://registry.modelcontextprotocol.io/v0.1/servers', { servers: [] }],
  ] as const
  for (const [provider, endpoint, body] of cases) {
    let calls = 0
    const hits = await searchProvider(provider, term, async (url) => {
      calls++
      assert.equal(url.origin + url.pathname, endpoint)
      assert.equal(url.searchParams.get(provider === 'mcp' ? 'search' : 'q'), term)
      assert.equal(url.searchParams.has('source'), false)
      assert.equal(url.searchParams.has('limit'), false)
      if (provider === 'clawhub') assert.equal(url.searchParams.get('nonSuspiciousOnly'), 'true')
      if (provider === 'mcp') assert.equal(url.searchParams.get('version'), 'latest')
      return body
    })
    assert.deepEqual(hits, [])
    assert.equal(calls, 1)
    await assert.rejects(search(provider, { error: credential }), /格式无效/)
    await assert.rejects(
      searchProvider(provider, credential, async () => assert.fail()),
      /公开关键词/,
    )
  }
  await assert.rejects(
    searchProvider('mcp', 'a文', async () => assert.fail()),
    /三个字符/,
  )
  await assert.rejects(
    searchProvider('skillsmp', '*', async () => assert.fail()),
    /文字或数字/,
  )
})

test('the provider page, full descriptions and all usable tags survive normalization', async () => {
  const description = 'Basic CSV reports. '.repeat(160).trim()
  const tags = Array.from({ length: 24 }, (_, i) => 'tag-' + i)
  const skills = Array.from({ length: 32 }, (_, i) => ({
    id: repo + '/csv-' + i,
    source: repo,
    name: '数据'.repeat(400) + i,
    tags,
    description,
  }))
  const hits = await search('skills-sh', { skills })
  assert.equal(hits.length, skills.length)
  assert.equal(hits[31].name, skills[31].name)
  assert.equal(hits[31].description, description)
  assert.deepEqual(hits[31].signals?.tags, tags)
})

test('skills.sh keeps the source name selector and does not turn websites into repository imports', async () => {
  const skill = { id: repo + '/csv', name: 'csv', source: repo, installs: 0, debug: credential }
  const site = { id: 'example.org/tools', name: 'tools', source: 'example.org' }
  const hits = await search('skills-sh', {
    skills: [null, skill, skill, { ...skill, id: 'evil/repo/csv' }, { ...skill, id: repo + '/../x' }, site],
  })
  assert.equal(hits.length, 2)
  assert.deepEqual(hits[0].source, { kind: 'github', repo, skillName: 'csv' })
  assert.equal(hits[0].listing.url, 'https://skills.sh/' + skill.id)
  assert.equal(hits[0].signals?.installs, 0)
  assert.equal(hits[1].source.kind, 'metadata')
  assert.ok(hits[1].unavailable)
  assert.ok(!JSON.stringify(hits).includes(credential))
})

test('SkillsMP preserves the indexed path, branch, date and language, rejecting false origins', async () => {
  const skill = {
    name: 'csv',
    id: 'example-reports-csv-skill-md',
    githubUrl: github + '/tree/main/skills/csv',
    skillUrl: 'https://skillsmp.com/creators/example/reports/skills-csv',
    description: 'Summarize\nCSV files',
    updatedAt: 1700000000,
    contentLanguage: 'en',
    stars: 42,
    tags: ['reports', { args: credential }],
  }
  const hits = await search('skillsmp', {
    success: true,
    data: {
      skills: [
        skill,
        { ...skill, id: 'bad', githubUrl: 'https://github.com.evil.example/o/r' },
        { ...skill, id: 'bad', skillUrl: 'https://skillsmp.com@evil.example/skills/csv' },
        { ...skill, id: 'bad', skillUrl: 'https://skillsmp.com/skills/../admin' },
      ],
    },
  })
  assert.equal(hits.length, 1)
  assert.deepEqual(hits[0].source, { kind: 'github', repo, ref: 'main', subdir: 'skills/csv' })
  assert.equal(hits[0].description, 'Summarize CSV files')
  assert.equal(hits[0].listing.url, skill.skillUrl)
  assert.deepEqual(hits[0].signals, {
    language: 'en',
    stars: 42,
    updatedAt: '2023-11-14T22:13:20.000Z',
    tags: ['reports'],
  })
})

test('ClawHub preserves publisher identity and routes external results separately', async () => {
  const skill = { slug: 'csv', displayName: 'CSV', ownerHandle: 'example', version: '1.0.0', score: 1.25 }
  const foreign = {
    ...skill,
    source: 'skills-sh',
    sourceIdentity: { owner: 'example', repo: 'reports', id: repo + '/csv' },
    trust: {
      sourceFreshness: 'observed-only',
      upstreamScanners: { socket: { status: 'pass', raw: credential } },
    },
    install: { sourceUrl: 'https://evil.example', code: credential },
  }
  const hits = await search('clawhub', {
    results: [
      skill,
      { ...skill, ownerHandle: 'different', version: null },
      foreign,
      { ...skill, slug: 'hidden', trust: { visibility: 'private' } },
      { ...skill, slug: 'blocked', trust: { installability: 'blocked' } },
      { ...skill, slug: 'suspicious', native: { skill: { isSuspicious: true } } },
      { ...skill, slug: 'malformed', version: '1.0.0+..' },
      { ...foreign, ownerHandle: 'other' },
      { ...skill, ownerHandle: '../credentials' },
    ],
  })
  assert.equal(hits.length, 3)
  assert.deepEqual(hits[0].source, { kind: 'clawhub', owner: 'example', slug: 'csv', version: '1.0.0' })
  assert.equal(hits[0].listing.url, 'https://clawhub.ai/example/skills/csv')
  assert.deepEqual(hits[1].source, { kind: 'clawhub', owner: 'different', slug: 'csv' })
  assert.deepEqual(hits[2].source, { kind: 'github', repo, skillName: 'csv' })
  assert.equal(hits[2].signals?.socket, 'pass')
  assert.doesNotMatch(JSON.stringify(hits), /must-stay-private|evil\.example/)
})

test('SkillNet keeps the pinned folder and rating levels only and never falls back to HTTP', async (t) => {
  const env = process.env
  process.env = { ...env, HG_CUSTOMIZATION_SKILLNET_URL: 'https://gateway.example/skillnet/' }
  t.after(() => {
    process.env = env
  })
  const entry = {
    skill_name: 'CSV formatter',
    skill_url: github + '/blob/' + sha + '/skills/csv',
    evaluation: { safety: { level: 'Good', reason: credential }, executability: { level: 'Unknown' } },
    skill_description: credential,
    relevance_score: 8.5,
  }
  const hits = await searchProvider('skillnet', term, async (url) => {
    assert.equal(url.origin + url.pathname, 'https://gateway.example/skillnet/v1/search')
    return { success: true, data: [entry, { ...entry, skill_url: 'https://evil.example/o/r' }] }
  })
  assert.equal(hits.length, 1)
  assert.deepEqual(hits[0].source, { kind: 'github', repo, ref: sha, subdir: 'skills/csv' })
  assert.deepEqual(hits[0].signals, { safety: 'Good', relevance_score: 8.5 })
  assert.ok(!JSON.stringify(hits).includes(credential))
  for (const base of [
    'http://other.example',
    'http://api-skillnet.openkg.cn/sub',
    'https://token@example.org',
    'invalid',
  ]) {
    process.env.HG_CUSTOMIZATION_SKILLNET_URL = base
    await assert.rejects(
      searchProvider('skillnet', term, async () => assert.fail()),
      /HTTPS/,
    )
  }
})

test('MCP Registry exposes only active latest server metadata and omits connection instructions', async () => {
  function server(name: string, status: string, isLatest: boolean) {
    return {
      server: {
        name,
        version: '1.2.3',
        title: 'CSV',
        remotes: [{ url: credential }],
        packages: [{ commands: [credential] }],
      },
      _meta: { 'io.modelcontextprotocol.registry/official': { status, isLatest } },
    }
  }
  const hits = await search('mcp', {
    servers: [
      server('io.github.example/csv', 'active', true),
      server('io.github.example/old', 'active', false),
      server('io.github.example/removed', 'deprecated', true),
    ],
  })
  assert.equal(hits.length, 1)
  assert.equal(hits[0].listing.url, 'https://registry.modelcontextprotocol.io/?q=io.github.example%2Fcsv')
  assert.ok(hits[0].unavailable)
  assert.equal(hits[0].source.kind, 'metadata')
  assert.equal(hits[0].signals?.version, '1.2.3')
  assert.ok(!JSON.stringify(hits).includes(credential))
})
