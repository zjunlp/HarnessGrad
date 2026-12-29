import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { zipSync } from 'fflate'
import { Discovery, type DiscoveryContext } from '../src/discovery.ts'
import { importLicense } from '../src/component-license.ts'
import { portableOrigin } from '../src/delivery.ts'
import { originalIndex } from '../src/component-originals.ts'
import { fetchOpenSauce, searchOpenSauce } from '../src/discovery-opensauce.ts'

const host = 'https://robot-opensauce.com'
const id = 'OS-000123'
const version = '1.2.0'
const path = '/api/skills/' + id
const page = host + '/skill.html?id=' + id + '&v=' + version

function fixture(palette = 'Blue, green.') {
  const contents = {
    'SKILL.md': Buffer.from('---\nname: sort-blocks\ndescription: Sort blocks\n---\nSort by color.\n'),
    'references/palette.md': Buffer.from(palette),
  }
  const archive = Buffer.from(zipSync(contents))
  const sha256 = createHash('sha256').update(archive).digest('hex')
  const checksum = 'sha256:' + sha256
  const source = { kind: 'opensauce' as const, id, version, sha256 }
  const skill = {
    id,
    name: 'sort-blocks',
    goal: 'Sort blocks by color.',
    visibility: 'public',
    author: { handle: 'example', bio: 'not-for-results' },
    license: 'Apache-2.0',
    env: 'Simulation',
    tags: {
      capability: ['Sorting'],
      embodiment: ['Demo arm'],
      transfer: 'sim-to-sim',
      inferenceMode: 'offline',
      benchmarkPairs: [{ sourceBenchmark: 'Demo', evaluationBenchmark: 'Lab', result: 'not-for-results' }],
    },
    downloads: 42,
    videos: 2,
    reproductions: 0,
    versions: [{ v: version, status: 'active', checksum }],
    selectedVersion: version,
    package: {
      url: path + '/versions/' + version + '/archive',
      files: Object.entries(contents).map(([path, file]) => ({ path, size: file.byteLength })),
      size: archive.byteLength,
      checksum,
      missingReferences: [] as string[],
    },
    reuse: { steps: ['not-for-results'] },
  }
  return { source, skill, archive }
}

test('ordinary authentication instructions are visible while a supplied authorization header stays out of search', async () => {
  const { skill } = fixture()
  const goal = 'Use Bearer tokens for API auth.'
  const [normal, sensitive] = await searchOpenSauce('sorting', async () => ({ skills: [
    { ...skill, goal },
    { ...skill, id: 'OS-000456', goal: 'Authorization: Bearer secret' },
  ] }))
  assert.equal(normal.description, goal)
  assert.equal(sensitive.description, '')
})

test('local search preserves distinct release IDs, version pins and registry evidence for matching robot tasks', async () => {
  const { source, skill } = fixture()
  const read = async (url: URL) => {
    assert.equal(url.href, host + '/api/skills')
    return {
      skills: [
        null,
        { ...skill, id: 'OS-000001', visibility: 'private' },
        { ...skill, id: 'OS-000002', versions: [{ v: version, status: 'withdrawn' }] },
        { ...skill, id: 'OS-000003/../../other' },
        skill,
        { ...skill, id: 'OS-000004', author: { handle: 'another' }, hasPackage: false },
      ],
    }
  }
  const hits = await searchOpenSauce('Demo arm LAB sort blocks', read)
  assert.equal(hits.length, 2)
  assert.deepEqual(hits[0].listing, { provider: 'opensauce', id: id + '@' + version, url: page })
  assert.deepEqual(hits[0].source, source)
  assert.equal(hits[0].author, 'example')
  assert.deepEqual(hits[0].signals?.evaluationBenchmark, ['Lab'])
  assert.equal(hits[0].signals?.inferenceMode, 'offline')
  assert.equal(hits[0].signals?.reproductions, 0)
  assert.equal(hits[0].signals?.videos, 2)
  assert.doesNotMatch(JSON.stringify(hits), /not-for-results/)
  assert.match(hits[1].unavailable!, /发布包/)
  assert.equal((await searchOpenSauce(id + '@' + version, read)).length, 1)
  assert.deepEqual(await searchOpenSauce('no match', read), [])
})

test('catalog results preserve all matching releases, version history and full descriptions', async () => {
  const { skill } = fixture()
  const versions = Array.from({ length: 16 }, (_, i) => ({ ...skill.versions[0], v: '1.0.' + (15 - i) }))
  const goal = 'Long description. '.repeat(50) + 'Calibration assumption.'
  const skills = versions.map((_, i) => ({ ...skill, id: 'OS-' + String(200000 + i), versions, goal }))
  const hits = await searchOpenSauce('calibration', async () => ({ skills }))
  assert.equal(hits.length, skills.length)
  assert.deepEqual(
    hits.at(-1)?.signals?.versions,
    versions.map((r) => r.v),
  )
  assert.equal(hits.at(-1)?.description, goal)
})

test('a public ZIP must match the selected version, archive digest and root Skill inventory', async () => {
  const { source, skill, archive } = fixture()
  const registry = new Discovery()
  let downloads = 0
  const ctx: DiscoveryContext = {
    settings: () => ({ enabled: ['opensauce'], marketplaces: [] }),
    signal: new AbortController().signal,
    io: {
      async read(url) {
        if (url.href === host + '/api/skills') return { skills: [skill] }
        assert.equal(url.href, host + path + '?v=' + version)
        return { skill }
      },
      async bytes(url) {
        downloads++
        assert.equal(url.href, host + skill.package.url)
        return archive
      },
      async git() {
        throw new Error('unexpected GitHub request')
      },
    },
  }
  const [candidate] = (await registry.search(ctx, id)).candidates
  assert.equal(downloads, 0)
  const view = await registry.inspect(ctx, candidate.id)
  assert.equal(view.components[0].name, skill.name)
  const { input, items } = await registry.load(ctx, view.inspectionId)
  assert.equal(downloads, 1)
  assert.equal(input.sha256, source.sha256)
  assert.equal(items.length, 1)
  assert.equal(items[0].source, page)
  assert.equal(items[0].upstreamVersion, version)
  assert.equal(items[0].author, 'example')
  assert.equal(items[0].license, skill.license)
  const origin = portableOrigin({ id, version, source: items[0].upstreamSource })
  assert.equal(origin.source, host + skill.package.url)
  assert.equal(items[0].skill.name, 'sort-blocks')
  assert.equal(items[0].skill.files?.['references/palette.md'], 'Blue, green.')
  const index = originalIndex(items[0].skill, { inventory: items[0].inventory!, subdir: '', archive: items[0].archive })
  assert.deepEqual(index.read('/').bytes, archive)
})

test('restrictions on an inspected release survive an earlier ticket but stay with the verified archive', async () => {
  const registry = new Discovery()
  let current = fixture()
  const ctx: DiscoveryContext = {
    settings: () => ({ enabled: ['opensauce'], marketplaces: [] }),
    signal: new AbortController().signal,
    io: {
      read: async url => url.pathname === '/api/skills'
        ? { skills: [{ ...current.skill, license: 'Apache-2.0' }] } : { skill: current.skill },
      bytes: async () => current.archive,
      git: async () => assert.fail('unexpected git'),
    },
  }
  const inspect = async () => registry.inspect(ctx, (await registry.search(ctx, id)).candidates[0].id)
  const first = await inspect()
  current.skill.license = 'Trial-Only'
  await inspect()
  const { items: [original] } = await registry.load(ctx, first.inspectionId)
  assert.deepEqual(original.discovery?.listings.map(row => row.license), ['Apache-2.0', 'Trial-Only'])
  assert.equal(importLicense(original, true).trialOnly, true)
  current = fixture('Different palette.')
  const { items: [other] } = await registry.load(ctx, (await inspect()).inspectionId)
  assert.notEqual(original.sha256, other.sha256)
  assert.equal(importLicense(other, true).trialOnly, undefined)

  current = fixture('Authorization: Bearer sample-credential-not-for-retention')
  const { items: [filtered] } = await registry.load(ctx, (await inspect()).inspectionId)
  assert.equal(filtered.inventory?.files.find(f => f.path === 'references/palette.md')?.action, 'exclude')
  assert.equal(filtered.archive, undefined)
})

test('reject a changed release, withdrawn card or external download before requesting bytes', async () => {
  const { source, skill } = fixture()
  const pkg = skill.package
  let downloads = 0
  const download = async () => {
    downloads++
    return Buffer.alloc(0)
  }
  for (const changes of [
    { id: 'OS-000321' },
    { selectedVersion: '1.2.1' },
    { visibility: 'private' },
    { hasSnapshot: false },
    { versions: [{ ...skill.versions[0], status: 'withdrawn' }] },
    { package: { ...pkg, url: 'https://example.invalid/archive' } },
    { package: { ...pkg, missingReferences: ['missing.py'] } },
    { package: { ...pkg, files: [...pkg.files, { path: 'nested/SKILL.md', size: 30 }] } },
    { package: { ...pkg, checksum: 'sha256:' + '0'.repeat(64) } },
  ]) {
    const read = async () => ({ skill: { ...skill, ...changes } })
    await assert.rejects(fetchOpenSauce(source, read, download), /不一致/)
  }
  const changed = { ...source, sha256: '0'.repeat(64) }
  await assert.rejects(
    fetchOpenSauce(changed, async () => ({ skill }), download),
    /不一致/,
  )
  assert.equal(downloads, 0)
})

test('restricted packages direct users to ZIP import and tampered contents are rejected', async () => {
  const { source, skill, archive } = fixture()
  const read = async () => ({ skill })
  const restricted = async () => {
    throw new Error('来源需要授权，无法匿名下载。可在获得授权后手动导入 ZIP。')
  }
  await assert.rejects(fetchOpenSauce(source, read, restricted), /匿名下载.*导入 ZIP。$/)
  const aborted = new DOMException('Stopped', 'AbortError')
  await assert.rejects(
    fetchOpenSauce(source, read, async () => {
      throw aborted
    }),
    { name: 'AbortError' },
  )
  const altered = Buffer.from(archive)
  altered[20] ^= 1
  await assert.rejects(
    fetchOpenSauce(source, read, async () => altered),
    /不一致/,
  )
  skill.package.files.pop()
  await assert.rejects(
    fetchOpenSauce(source, read, async () => archive),
    /不一致/,
  )
})
