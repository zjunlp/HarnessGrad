import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { unzipSync, zipSync } from 'fflate'
import { fetchClawHub } from '../src/discovery-clawhub.ts'
import { importSkills, inspectSource } from '../src/registry-source.ts'

const source = { kind: 'clawhub', owner: 'Example', slug: 'route', version: '1.0.0' } as const
const skill = { slug: source.slug }
const details = {
  owner: { handle: 'example' },
  skill,
  latestVersion: { version: '2.0.0', license: 'Apache-2.0' },
}
const contents = {
  'SKILL.md': Buffer.from('---\nname: route\ndescription: Route packages\n---\nUse the route table.\n'),
  'references/routes.csv': Buffer.from('label,zone\nA,N\n'),
}
const files = Object.entries(contents).map(([path, data]) => ({
  path,
  sha256: createHash('sha256').update(data).digest('hex'),
  size: data.byteLength,
}))
const version = { version: source.version, createdAt: 1, license: 'MIT', files }
const release = { skill, version }
const meta = { ownerId: 'internal-user', slug: source.slug, version: source.version, publishedAt: 1 }
const zip = (entries: Record<string, Buffer>) => Buffer.from(zipSync(entries))
const archive = zip({ ...contents, '_meta.json': Buffer.from(JSON.stringify(meta)) })
const read = async (url: URL) => (url.pathname.includes('/versions/') ? release : details)
const unexpected = async (): Promise<never> => assert.fail('Unexpected download')

test('ClawHub qualifies every read by publisher and uses only the pinned version and its license', async () => {
  const requests: string[] = []
  const result = await fetchClawHub(
    source,
    async (url) => {
      requests.push(url.href)
      return read(url)
    },
    async (url) => {
      requests.push(url.href)
      return archive
    },
  )
  assert.deepEqual(requests, [
    'https://clawhub.ai/api/v1/skills/route?ownerHandle=example',
    'https://clawhub.ai/api/v1/skills/route/versions/1.0.0?ownerHandle=example',
    'https://clawhub.ai/api/v1/download?ownerHandle=example&slug=route&version=1.0.0',
  ])
  assert.equal(result.author, 'example')
  assert.equal(result.url, 'https://clawhub.ai/example/skills/route')
  assert.equal(result.version, source.version)
  assert.equal(result.license, 'MIT')
  assert.deepEqual(Object.keys(unzipSync(result.archive)).sort(), Object.keys(contents))
  const preview = await inspectSource(result.input, '', undefined, result.archive)
  assert.equal(preview.source, result.url)
  assert.deepEqual(
    preview.components.map((item) => item.name),
    ['route'],
  )
  const [item] = await importSkills(result.input, '', result.archive)
  assert.equal(item.source, result.url)
  assert.equal(item.skill.markdown, contents['SKILL.md'].toString())
  assert.deepEqual(item.skill.files, {
    'references/routes.csv': contents['references/routes.csv'].toString(),
  })
})

test('unversioned search hits resolve once and preserve authored _meta.json and missing license', async () => {
  const text = Buffer.from('{"example":true}')
  const extra = {
    path: '_meta.json',
    size: text.length,
    sha256: createHash('sha256').update(text).digest('hex'),
  }
  const current = { version: '2.0.0', files: [...files, extra], license: null }
  const result = await fetchClawHub(
    { ...source, version: undefined },
    async (url) => {
      if (url.pathname.endsWith('/route')) return details
      assert.equal(url.pathname, '/api/v1/skills/route/versions/2.0.0')
      return { skill, version: current }
    },
    async (url) => {
      assert.equal(url.searchParams.get('version'), '2.0.0')
      return zip({ ...contents, '_meta.json': text })
    },
  )
  assert.equal(result.version, current.version)
  assert.equal(result.license, undefined)
  assert.deepEqual(Buffer.from(unzipSync(result.archive)['_meta.json']), text)
})

test('ordinary authentication instructions in the license field survive inspection', async () => {
  const license = 'Use Bearer tokens for API auth.'
  const result = await fetchClawHub(source, async url =>
    url.pathname.endsWith('/route') ? details : { ...release, version: { ...version, license } }, async () => archive)
  assert.equal(result.license, license)
})

test('rejects invalid identities, foreign listings, missing releases and moderation blocks before download', async () => {
  await assert.rejects(fetchClawHub({ ...source, slug: '../other' }, unexpected, unexpected), /标识/)
  await assert.rejects(fetchClawHub({ ...source, owner: 'x?x=y' }, unexpected, unexpected), /标识/)
  for (const response of [
    { ...details, owner: { handle: 'other' } },
    { ...details, skill: { slug: 'renamed' } },
    { ...details, source: 'skills-sh' },
    { ...details, latestVersion: null },
    { ...details, moderation: { isMalwareBlocked: true } },
    { ...details, moderation: { isSuspicious: true } },
  ]) {
    await assert.rejects(
      fetchClawHub({ ...source, version: undefined }, async () => response, unexpected),
      /ClawHub/,
    )
  }
  for (const response of [
    { ...release, skill: { slug: 'other' } },
    { ...release, owner: { handle: 'other' } },
    { ...release, version: { ...version, version: '2.0.0' } },
    { ...release, version: { ...version, security: { status: 'malicious' } } },
    { ...release, version: { ...version, license: 'MIT\nunknown' } },
    { ...release, version: { ...version, license: 'Authorization: Bearer secret' } },
  ]) {
    await assert.rejects(
      fetchClawHub(source, async (url) => (url.pathname.endsWith('/route') ? details : response), unexpected),
      /ClawHub/,
    )
  }
})

test('validates file paths, declared sizes, duplicates and SHA-256 before fetching an archive', async () => {
  for (const list of [
    [],
    files.slice(1),
    [...files, files[0]],
    [...files, { ...files[1], path: '../etc' }],
    [...files, { ...files[1], path: 'skill.md' }],
    [{ ...files[0], size: -1 }],
    [{ ...files[0], size: Number.MAX_SAFE_INTEGER + 1 }],
    [{ ...files[0], sha256: 'bad' }],
  ]) {
    const bad = { skill, version: { ...version, files: list } }
    await assert.rejects(
      fetchClawHub(source, async (url) => (url.pathname.endsWith('/route') ? details : bad), unexpected),
      /清单|文件/,
    )
  }
})

test('rejects GitHub handoffs and mismatched, truncated or undeclared archive contents', async () => {
  for (const payload of [
    Buffer.alloc(0),
    Buffer.from('{"sourceRef":"public-github","archiveUrl":"https://example.invalid"}'),
    archive.subarray(0, 50),
    zip({ 'SKILL.md': contents['SKILL.md'] }),
    zip({ ...contents, 'scripts/extra.py': Buffer.from('pass') }),
    zip({ ...contents, 'references/routes.csv': Buffer.from('label,zone\nA,S\n') }),
    zip({ ...contents, 'references/routes.csv': Buffer.alloc(1) }),
    zip({ ...contents, '_meta.json': Buffer.from(JSON.stringify({ ...meta, version: '2.0.0' })) }),
  ]) {
    await assert.rejects(
      fetchClawHub(source, read, async () => payload),
      /ClawHub/,
    )
  }
})
