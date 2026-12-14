import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import Fastify from 'fastify'
import { zipSync, unzipSync, strToU8, strFromU8 } from 'fflate'
import type { Workflow } from '../src/workflow.ts'
import { createHash } from 'node:crypto'
import type { ReleaseReader } from '../src/registry-release.ts'
import type { GitReader } from '../src/registry-source.ts'
import { registerRegistry } from '../src/registry.ts'
import { readSkill, searchSkills } from '../src/catalog.ts'
import { componentDigest } from '../src/components.ts'
import { deliverBundle } from '../src/delivery.ts'

const base = '/api/preview/library'
const notice = readFileSync(resolve(import.meta.dirname, '../../LICENSE'), 'utf8')
const md = (name: string, content = 'Sort the records.') =>
  '---\nname: ' + name + '\ndescription: Sort records\n---\n\n' + content + '\n'
const zip = (files: Record<string, string>) =>
  Buffer.from(zipSync(Object.fromEntries(Object.entries(files).map(([key, value]) => [key, strToU8(value)]))))

function fixture(t: TestContext, github?: GitReader, remote?: ReleaseReader, archive?: Buffer) {
  const root = mkdtempSync(join(tmpdir(), 'hg-registry-'))
  const env = process.env
  process.env = {
    ...env,
    HG_PREVIEW_DIR: root,
    HG_PREVIEW_IMPORT_DIR: join(root, 'imports'),
    HG_PREVIEW_PROJECT_LIBRARY: join(root, 'shared'),
    HG_PLUGIN_LIBRARY: join(root, 'plugins'),
    HG_PREVIEW_IMPORT_BYTES: '1048576',
  }
  delete process.env.HG_PREVIEW_CATALOG_DIR
  delete process.env.HG_PREVIEW_LOCAL_CATALOG
  const start = () => {
    const app = Fastify()
    const records = {
      get: (id: string) =>
        ['completed', 'child', 'another'].includes(id)
          ? {
              id,
              projectId: id === 'child' ? 'completed' : id,
              stage: 'ready',
              restored: true,
              goal: 'private-goal',
            }
          : undefined,
      archive: () =>
        archive ??
        zip({
          'skills/one/SKILL.md': md('one'),
          'skills/two/SKILL.md': md('two'),
          'skills/one/scripts/math.py': 'raise Exception("not executed")',
          'manifest.json': JSON.stringify({
            privateNote: 'private-manifest',
            components: [
              { name: 'one', path: 'skills/one', files: ['SKILL.md', 'scripts/math.py'] },
              { name: 'two', path: 'skills/two', files: ['SKILL.md'] },
            ],
          }),
        }),
    }
    registerRegistry(
      app,
      { records, runtime: { status: {} } } as unknown as Workflow,
      github ?? (async () => assert.fail('unexpected network call')),
      remote ?? (async () => assert.fail('unexpected request')),
    )
    return app
  }
  const app = start()
  t.after(async () => {
    await app.close()
    process.env = env
    rmSync(root, { recursive: true, force: true })
  })
  const post = (path: string, payload: object = {}) =>
    app.inject({ method: 'POST', url: base + '/' + path, payload })
  const projectPost = (path: string, payload: object = {}) => post(path + '?runId=completed', payload)
  return { app, post, projectPost, root, start }
}

test('a private draft enters discovery after review, preserves historical revisions and rolls back on withdrawal', async (t) => {
  const { root, app, post, start } = fixture(t)
  const path = join(root, 'imports/collection/skills/order')
  mkdirSync(join(path, 'references'), { recursive: true })
  writeFileSync(join(root, 'imports/collection/LICENSE'), notice)
  writeFileSync(join(path, 'SKILL.md'), md('order'))
  writeFileSync(join(path, 'references/order.md'), 'Stable sort')
  const res = await post('import', { kind: 'local', source: 'collection', subdir: 'skills/order' })
  assert.equal(res.statusCode, 200, res.body)
  const [first] = res.json().entries
  assert.equal(first.state, 'draft')
  assert.equal(first.license, 'MIT')
  assert.throws(() => readSkill(first.id))
  assert.equal((await post(first.key + '/publish')).statusCode, 400)
  assert.equal((await app.inject(base + '/' + first.key + '/download')).statusCode, 409)
  const detail = (await app.inject(base + '/' + first.key)).json()
  assert.equal(detail.skill.files.LICENSE, notice)
  assert.equal(detail.skill.files['references/order.md'], 'Stable sort')
  assert.equal((await post(first.key + '/publish', { reviewed: true })).statusCode, 200)
  assert.equal(readSkill(first.id).markdown, md('order'))
  assert.equal((await post(first.key + '/publish', { reviewed: true })).statusCode, 409)
  assert.deepEqual((await post(first.key + '/update')).json().created, [])
  writeFileSync(join(path, 'references/order.md'), 'Reverse sort')
  const [second] = (await post(first.key + '/update')).json().entries
  assert.notEqual(first.id, second.id)
  assert.equal(second.state, 'draft')
  assert.equal((await post(second.key + '/publish', { reviewed: true })).statusCode, 200)
  assert.equal(searchSkills('order').find((s) => s.name === 'order')?.id, second.id)
  assert.equal(readSkill(first.id).files!['references/order.md'], 'Stable sort')
  const download = await app.inject(base + '/' + second.key + '/download')
  assert.equal(download.statusCode, 200)
  const archive = unzipSync(download.rawPayload)
  assert.equal(strFromU8(archive['skills/order/references/order.md']), 'Reverse sort')
  assert.doesNotMatch(strFromU8(archive['manifest.json']), /collection|imports/)
  await app.close()
  const resumed = start()
  try {
    assert.equal((await resumed.inject(base)).json().entries.length, 2)
    const result = await resumed.inject({
      method: 'POST',
      url: base + '/' + second.key + '/withdraw',
      payload: {},
    })
    assert.equal(result.statusCode, 200)
    assert.throws(() => readSkill(second.id))
    assert.equal(searchSkills('order').find((s) => s.name === 'order')?.id, first.id)
    assert.equal((await resumed.inject(base + '/' + second.key)).json().entry.state, 'withdrawn')
  } finally {
    await resumed.close()
  }
})

test('project drafts stay private, published versions are shared and never include run evidence', async (t) => {
  const { projectPost: post, root, start } = fixture(t)
  assert.equal((await post('import', { kind: 'run', source: 'pending' })).statusCode, 409)
  const response = await post('import', { kind: 'run', source: 'completed', scope: 'project', batch: true })
  const { entries } = response.json()
  assert.equal(entries.length, 2)
  const one = entries.find((row: { name: string }) => row.name === 'one')
  process.env.HG_PREVIEW_DIR = join(root, 'second-user')
  const peer = start()
  try {
    assert.deepEqual((await peer.inject(base + '?runId=completed')).json().entries, [])
    assert.equal((await post(one.key + '/publish', { reviewed: true })).statusCode, 200)
    assert.equal((await peer.inject(base + '?runId=completed')).json().entries.length, 1)
    assert.equal(readSkill(one.id, 'completed').files!['scripts/math.py'], 'raise Exception("not executed")')
    const detail = await peer.inject(base + '/' + one.key + '?runId=completed')
    assert.doesNotMatch(detail.body, /private-goal|private-manifest/)
  } finally {
    await peer.close()
  }
})

test('GitHub uses a pinned commit, retrieves selected blobs only and never accepts arbitrary URLs', async (t) => {
  const calls: string[] = []
  let revision = 'a'
  const { post } = fixture(t, async (path) => {
    calls.push(path)
    if (path.endsWith('/commits/feature%2Fsort')) return { sha: revision.repeat(40) }
    if (path.endsWith('/git/trees/' + revision.repeat(40) + '?recursive=1'))
      return {
        tree: [
          { path: 'skills/order/SKILL.md', type: 'blob', mode: '100644', sha: 'b'.repeat(40) },
          { path: 'skills/other/SKILL.md', type: 'blob', mode: '100644', sha: 'c'.repeat(40) },
        ],
      }
    if (path.endsWith('/git/blobs/' + 'b'.repeat(40)))
      return { encoding: 'base64', content: Buffer.from(md('order', revision)).toString('base64') }
    return assert.fail('unexpected path ' + path)
  })
  for (const source of [
    'https://user:token@github.com/test/project',
    'http://localhost/x',
    'https://github.com/../x',
    'https://github.com.fake/test/repo',
    'file:///tmp/input',
  ]) {
    assert.equal((await post('import', { kind: 'github', source })).statusCode, 400)
  }
  assert.equal(calls.length, 0)
  const initial = await post('import', {
    kind: 'github',
    source: 'https://github.com/test/project',
    ref: 'feature/sort',
    subdir: 'skills/order',
  })
  assert.equal(initial.statusCode, 200, initial.body)
  const [row] = initial.json().entries
  assert.equal(row.commit, 'a'.repeat(40))
  revision = 'd'
  const updated = (await post(row.key + '/update')).json()
  assert.equal(updated.entries[0].commit, 'd'.repeat(40))
  assert.equal(updated.entries[1].commit, 'a'.repeat(40))
  assert.equal(calls.length, 6)
})

test('ZIP selection is atomic, enforces expanded bytes and rejects traversal and local links', async (t) => {
  const { root, post, app } = fixture(t)
  const upload = (files: Record<string, string>, batch = false) =>
    post('import', { kind: 'zip', source: zip(files).toString('base64'), batch })
  const fields = { 'good/SKILL.md': md('good'), 'other/SKILL.md': md('other') }
  assert.equal((await upload(fields)).statusCode, 400)
  assert.equal((await upload({ ...fields, 'other/scripts/file.sh': 'echo bad' }, true)).statusCode, 400)
  assert.equal((await upload({ ...fields, '../escape': 'bad' }, true)).statusCode, 400)
  assert.equal((await upload({ 'SKILL.md': md('a', 'x'.repeat(1024 * 1024)) })).statusCode, 400)
  mkdirSync(join(root, 'imports'))
  symlinkSync(root, join(root, 'imports/link'))
  for (const source of ['..', root, 'link'])
    assert.equal((await post('import', { kind: 'local', source })).statusCode, 400)
  assert.deepEqual((await app.inject(base)).json().entries, [])
  const result = await upload(fields, true)
  assert.equal(result.statusCode, 200)
  assert.equal(result.json().entries.length, 2)
})

test('Pi and generated Python helpers round-trip without running the helper', async (t) => {
  const skill = {
    name: 'brief',
    summary: 'A brief.',
    markdown: md('brief'),
    files: { 'scripts/x.py': 'raise RuntimeError()' },
  }
  const output = await deliverBundle(
    [skill],
    'fixture',
    t.signal,
    async (input) => {
      assert.equal(input.harnessBin, '/test/pi')
      assert.equal(
        readFileSync(join(input.project, '.agents/skills/brief/scripts/x.py'), 'utf8'),
        skill.files['scripts/x.py'],
      )
    },
    { harness: 'pi', harnessBin: '/test/pi', decision: 'review', checked: 1, passed: 1, limitations: [] },
  )
  const files = unzipSync(output)
  assert.match(strFromU8(files['README.md']), /Pi/)
  assert.doesNotMatch(strFromU8(files['README.md']), /Codex/)
  assert.equal(JSON.parse(strFromU8(files['manifest.json'])).harnessVersion, 'fixture')
})

test('project peers can review matching versions concurrently without replacing another operator’s release', async (t) => {
  const { projectPost: post, root, start } = fixture(t)
  const draft = { kind: 'run', source: 'completed', scope: 'project', subdir: 'skills/one' }
  const [first] = (await post('import', draft)).json().entries
  process.env.HG_PREVIEW_DIR = join(root, 'peer')
  const peer = start()
  try {
    const [other] = (
      await peer.inject({ method: 'POST', url: base + '/import?runId=completed', payload: draft })
    ).json().entries
    assert.equal(other.id, first.id)
    assert.equal((await post(first.key + '/publish', { reviewed: true })).statusCode, 200)
    assert.equal(
      (
        await peer.inject({
          method: 'POST',
          url: base + '/' + other.key + '/publish?runId=completed',
          payload: { reviewed: true },
        })
      ).statusCode,
      200,
    )
    const secondId = first.id.replace('@1.0.0', '@1.0.1')
    assert.equal(readSkill(secondId, 'completed').origin!.id, secondId)
    assert.equal(readSkill(first.id, 'completed').origin!.id, first.id)
  } finally {
    await peer.close()
  }
})

test('release requires explicit public permission and metadata, strips private provenance and verifies digests on import and update', async (t) => {
  const source = 'https://downloads.example.org/catalog/index.json'
  const calls: string[] = []
  let files: Record<string, Uint8Array> = {}
  const { projectPost: post, app } = fixture(t, undefined, async (url) => {
    calls.push(url.href)
    assert.equal(url.origin, 'https://downloads.example.org')
    return files[url.pathname.slice('/catalog/'.length)]
  })
  const manual = {
    kind: 'zip',
    zipSource: 'publisher',
    source: zip({
      'one/SKILL.md': md('one'),
      'one/scripts/math.py': 'raise Exception("not executed")',
      'two/SKILL.md': md('two'),
    }).toString('base64'),
    batch: true,
  }
  const drafts = (await post('import', manual)).json().entries
  const selected = drafts.map(({ key }: { key: string }) => ({
    key,
    source: 'https://example.org/library',
    author: 'Author',
    license: 'CC0-1.0',
  }))
  const selection = { selected, confirmedPublic: true }
  assert.equal((await post('release', selection)).statusCode, 400)
  for (const { key } of drafts)
    assert.equal((await post(key + '/publish', { reviewed: true })).statusCode, 200)
  assert.equal((await post('release', { selected })).statusCode, 400)
  assert.equal((await post('release', { ...selection, selected: [] })).statusCode, 400)
  for (const bad of [
    { author: '' },
    { license: '' },
    { source: 'file:///private' },
    { source: 'https://localhost/private' },
  ])
    assert.equal(
      (await post('release', { ...selection, selected: [{ ...selected[0], ...bad }] })).statusCode,
      400,
    )

  const exported = await post('release', selection)
  assert.equal(exported.statusCode, 200, exported.body.slice(0, 100))
  assert.match(exported.headers['content-type']!, /application\/zip/)
  files = unzipSync(exported.rawPayload)
  const index = JSON.parse(strFromU8(files['index.json']))
  assert.equal(index.entries.length, 2)
  assert.deepEqual(Object.keys(files).sort(), ['index.json', 'one-1.0.0.zip', 'two-1.0.0.zip'])
  const row = index.entries.find((entry: { name: string }) => entry.name === 'one')
  assert.equal(row.sha256, createHash('sha256').update(files[row.file]).digest('hex'))
  assert.equal(row.author, 'Author')
  assert.equal(row.license, 'CC0-1.0')
  assert.equal(row.source, 'https://example.org/library')
  const manifest = strFromU8(unzipSync(files[row.file])['manifest.json'])
  assert.doesNotMatch(manifest + JSON.stringify(index), /hg-private|completed|private-manifest|private-goal/)
  assert.equal(calls.length, 0)

  for (const url of [
    'http://example.org/index.json',
    'https://localhost/index.json',
    'https://127.0.0.1/index.json',
    'https://0x7f000001/index.json',
    'https://user:pwd@example.org/index.json',
    'https://example.org/index.json?token=bad',
    'https://example.org/index.html',
    'https://a.internal/index.json',
  ]) {
    assert.equal((await post('index', { source: url })).statusCode, 400)
  }
  assert.equal(calls.length, 0)
  assert.deepEqual((await post('index', { source })).json(), index)
  const input = { kind: 'index', source, name: 'one', sha256: row.sha256, scope: 'project' }
  assert.equal((await post('import', { ...input, sha256: 'a'.repeat(64) })).statusCode, 400)
  assert.equal(calls.length, 2)
  const original = files[row.file]
  files[row.file] = files['two-1.0.0.zip']
  assert.equal((await post('import', input)).statusCode, 400)
  files[row.file] = original
  row.author = 'Different author'
  files['index.json'] = strToU8(JSON.stringify(index))
  assert.equal((await post('import', input)).statusCode, 400)
  row.author = 'Author'
  files['index.json'] = strToU8(JSON.stringify(index))
  const imported = await post('import', input)
  assert.equal(imported.statusCode, 200, imported.body)
  const [key] = imported.json().created
  const detail = (await app.inject(base + '/' + key + '?runId=completed')).json()
  assert.equal(detail.entry.state, 'draft')
  assert.equal(detail.entry.sha256, row.sha256)
  assert.equal(detail.skill.origin.source, row.source)
  assert.equal(detail.skill.files['scripts/math.py'], 'raise Exception("not executed")')
  assert.deepEqual((await post(key + '/update')).json().created, [])
  row.file = '../escape.zip'
  files['index.json'] = strToU8(JSON.stringify(index))
  assert.equal((await post(key + '/update')).statusCode, 400)
  assert.equal(calls.at(-1), source)
  const fresh = (
    await post('import', {
      kind: 'zip',
      zipSource: 'publisher',
      source: zip({ 'one/SKILL.md': md('one', 'Updated instructions') }).toString('base64'),
    })
  ).json()
  const [updated] = fresh.created
  await post(updated + '/publish', { reviewed: true })
  files = unzipSync(
    (await post('release', { ...selection, selected: [{ ...selected[0], key: updated }] })).rawPayload,
  )
  const newer = (await post(key + '/update')).json()
  assert.equal(newer.created.length, 1)
  const snapshot = (await app.inject(base + '/' + newer.created[0] + '?runId=completed')).json()
  assert.equal(snapshot.entry.upstreamVersion, '1.0.1')
  assert.equal(snapshot.entry.state, 'draft')
  assert.match(snapshot.skill.markdown, /Updated instructions/)
})

test('project context is mandatory for every project operation, including direct lookups and releases', async (t) => {
  const { app, post, projectPost } = fixture(t)
  const input = { kind: 'run', source: 'completed', scope: 'project', subdir: 'skills/one' }
  assert.equal((await post('import', input)).statusCode, 400)
  assert.equal((await post('import?runId=another', input)).statusCode, 404)
  assert.equal((await post('import?runId=child&projectId=another', input)).statusCode, 404)
  assert.equal((await app.inject(base + '?runId=absent')).statusCode, 404)
  const {
    entries: [entry],
  } = (await projectPost('import', input)).json()
  assert.equal(entry.projectId, 'completed')
  assert.deepEqual((await app.inject(base)).json().entries, [])
  assert.equal((await post(entry.key + '/publish?runId=another', { reviewed: true })).statusCode, 404)
  assert.equal(
    (await post(entry.key + '/publish?runId=child&projectId=completed', { reviewed: true })).statusCode,
    200,
  )
  assert.equal((await app.inject(base + '?projectId=completed')).json().entries[0].key, entry.key)
  assert.equal((await app.inject(base + '?runId=child')).json().entries[0].key, entry.key)
  assert.equal((await app.inject(base + '/' + entry.key + '/download?runId=child')).statusCode, 200)
  for (const query of ['', '?runId=another', '?projectId=another']) {
    assert.deepEqual((await app.inject(base + query)).json().entries, [])
    for (const suffix of ['', '/download'])
      assert.equal((await app.inject(base + '/' + entry.key + suffix + query)).statusCode, 404)
    for (const action of ['update', 'withdraw', 'publish'])
      assert.equal((await post(entry.key + '/' + action + query, { reviewed: true })).statusCode, 404)
    assert.equal(
      (
        await post('release' + query, {
          confirmedPublic: true,
          selected: [
            {
              key: entry.key,
              author: 'Example',
              source: 'https://example.org/one',
              license: 'MIT',
            },
          ],
        })
      ).statusCode,
      404,
    )
  }
  for (const project of [undefined, 'another']) {
    assert(!searchSkills('', project).some((r) => r.id === entry.id))
    assert.throws(() => readSkill(entry.id, project))
  }
  assert.equal(readSkill(entry.id, 'completed').name, 'one')
  assert(searchSkills('one', 'completed').some((r) => r.id === entry.id))
  assert.equal((await projectPost(entry.key + '/withdraw')).statusCode, 200)
  assert.throws(() => readSkill(entry.id, 'completed'))
})

test('one name can have several reviewed sources, independent upgrades and rollback', async (t) => {
  const { root, post } = fixture(t)
  for (const publisher of ['first', 'second']) {
    const path = join(root, 'imports', publisher)
    mkdirSync(path, { recursive: true })
    writeFileSync(join(path, 'SKILL.md'), md('same-name'))
  }
  const result = (await post('import', { kind: 'local', source: '.', batch: true })).json()
  assert.equal(result.entries.length, 2)
  const [first, second] = result.entries
  assert.notEqual(first.sourceId, second.sourceId)
  assert.notEqual(first.id, second.id)
  assert.equal(first.version, '1.0.0')
  assert.equal(second.version, '1.0.0')
  for (const key of result.created)
    assert.equal((await post(key + '/publish', { reviewed: true })).statusCode, 200)
  const live = () =>
    searchSkills('same-name')
      .filter((r) => r.name === 'same-name')
      .map((r) => r.id)
      .sort()
  assert.deepEqual(live(), [first.id, second.id].sort())
  writeFileSync(join(root, 'imports', first.subdir, 'SKILL.md'), md('same-name', 'New version'))
  const [updated] = (await post(first.key + '/update')).json().entries
  assert.equal(updated.sourceId, first.sourceId)
  assert.equal(updated.version, '1.0.1')
  assert.deepEqual(live(), [first.id, second.id].sort())
  assert.equal((await post(updated.key + '/publish', { reviewed: true })).statusCode, 200)
  assert.deepEqual(live(), [updated.id, second.id].sort())
  assert.match(readSkill(updated.id).markdown, /New version/)
  assert.equal(readSkill(first.id).markdown, md('same-name'))
  assert.equal((await post(updated.key + '/withdraw')).statusCode, 200)
  assert.deepEqual(live(), [first.id, second.id].sort())
})

test('delivery import retains upstream origin, derivation, dependency pins and tool metadata', async (t) => {
  const upstream = {
    id: 'fixture/order@2.0.0',
    version: '2.0.0',
    author: 'Author',
    license: 'MIT',
    source: 'https://example.org/order',
  }
  const tool = {
    name: 'sort-helper',
    kind: 'tool' as const,
    entry: 'scripts/sort.py',
    summary: 'Sort tools',
    markdown: md('sort-helper', 'Use scripts/sort.py'),
    runtime: { python: '3' },
    origin: upstream,
    files: { 'scripts/sort.py': 'raise RuntimeError("never run")', LICENSE: notice },
  }
  const derivedFrom = { ...upstream, id: 'fixture/report@3.0.0', version: '3.0.0' }
  const history = [{ name: 'report', sha256: 'a'.repeat(64), summary: 'private revision note' }]
  const skill = {
    name: 'sort-report',
    markdown: md('sort-report'),
    summary: 'Sort report',
    requires: [{ name: 'sort-helper' }],
    derivedFrom,
    history,
  }
  const archive = await deliverBundle([skill, tool], 'fixture', t.signal, async () => {}, {
    harness: 'codex',
    decision: 'review',
    checked: 1,
    passed: 1,
    limitations: ['private material'],
  })
  const { app, projectPost, post } = fixture(t, undefined, undefined, Buffer.from(archive))
  const result = await projectPost('import', {
    kind: 'run',
    source: 'completed',
    batch: true,
    scope: 'project',
  })
  assert.equal(result.statusCode, 200, result.body)
  const { entries } = result.json()
  for (const { key } of entries)
    assert.equal((await projectPost(key + '/publish', { reviewed: true })).statusCode, 200)
  const [consumer, provider] = ['sort-report', 'sort-helper'].map((name) =>
    entries.find((e: { name: string }) => e.name === name),
  )
  assert.deepEqual(provider.upstream, upstream)
  const restored = readSkill(provider.id, 'completed')
  assert.equal(restored.origin?.upstreamId, upstream.id)
  assert.equal(restored.origin?.author, upstream.author)
  assert.equal(restored.origin?.license, upstream.license)
  assert.equal(restored.origin?.source, upstream.source)
  assert.equal(restored.kind, 'tool')
  assert.equal(restored.entry, tool.entry)
  assert.deepEqual(restored.runtime, tool.runtime)
  assert.equal(provider.componentSha256, componentDigest(tool))
  const report = readSkill(consumer.id, 'completed')
  assert.deepEqual(report.requires, [{ name: tool.name, sha256: componentDigest(tool) }])
  assert.deepEqual(report.derivedFrom, derivedFrom)
  assert.deepEqual(report.history, [{ name: 'report', sha256: 'a'.repeat(64) }])
  assert.deepEqual(
    searchSkills('sort-report', 'completed').find((r) => r.id === consumer.id)?.component?.requires,
    report.requires,
  )
  const download = await app.inject(base + '/' + consumer.key + '/download?runId=completed')
  assert.equal(download.statusCode, 200)
  const manifest = strFromU8(unzipSync(download.rawPayload)['manifest.json'])
  assert.doesNotMatch(manifest, /private revision note|private material/)
  assert.deepEqual(JSON.parse(manifest).components[0].requires, report.requires)
  const bad = unzipSync(download.rawPayload)
  bad['skills/sort-report/SKILL.md'] = strToU8(md('sort-report', 'tampered'))
  const attempt = await post('import', { kind: 'zip', source: Buffer.from(zipSync(bad)).toString('base64') })
  assert.equal(attempt.statusCode, 400)
  assert.match(attempt.body, /摘要/)
})

test('old private receipts stay readable, shared versions without an owner are never exposed', async (t) => {
  const { app, root } = fixture(t)
  for (const scope of ['private', 'project']) {
    const folder = join(root, scope === 'private' ? 'library' : 'shared')
    mkdirSync(folder, { recursive: true })
    const db = new DatabaseSync(join(folder, 'library.sqlite'))
    try {
      db.exec(
        'CREATE TABLE entries(key TEXT PRIMARY KEY,id TEXT UNIQUE NOT NULL,name TEXT NOT NULL,revision INTEGER NOT NULL,state TEXT NOT NULL,metadata TEXT NOT NULL,skill TEXT NOT NULL) STRICT',
      )
      const id = 'hg-' + scope + '/legacy@1.0.0'
      const entry = {
        id,
        name: 'legacy',
        scope,
        version: '1.0.0',
        state: 'published',
        key: scope,
        kind: 'local',
        source: 'fixture',
        description: 'Sort records',
      }
      const skill = {
        name: entry.name,
        markdown: md('legacy'),
        summary: entry.description,
        origin: { id, version: entry.version },
      }
      db.prepare('INSERT INTO entries VALUES(?,?,?,?,?,?,?)').run(
        entry.key,
        id,
        entry.name,
        0,
        'published',
        JSON.stringify(entry),
        JSON.stringify(skill),
      )
    } finally {
      db.close()
    }
  }
  assert.equal(readSkill('hg-private/legacy@1.0.0').name, 'legacy')
  for (const project of [undefined, 'completed', 'another']) {
    assert.throws(() => readSkill('hg-project/legacy@1.0.0', project))
    assert.deepEqual(
      searchSkills('legacy', project)
        .filter((r) => r.name === 'legacy')
        .map((r) => r.id),
      ['hg-private/legacy@1.0.0'],
    )
  }
  assert.equal((await app.inject(base + '/project?runId=another')).statusCode, 404)
  assert.equal((await app.inject(base + '?runId=completed')).json().entries.length, 1)
})

test('public archives keep attribution and revision hashes without private identifiers', async (t) => {
  const original = {
    id: 'hg-private-aaaaaaaa/private-provider@1.0.0',
    source: 'library/hg-private-aaaaaaaa/private-provider@1.0.0',
    upstreamId: 'maintainers/original@3.0.0',
    version: '1.0.0',
    author: 'Upstream author',
    license: 'MIT',
  }
  const skill = {
    name: 'derived',
    markdown: md('derived'),
    summary: 'Order',
    derivedFrom: original,
    history: [{ name: 'private-provider', sha256: 'a'.repeat(64) }],
  }
  const archive = await deliverBundle([skill], 'fixture', t.signal, async () => {}, {
    harness: 'codex',
    decision: 'review',
    checked: 1,
    passed: 1,
    limitations: [],
  })
  const { projectPost } = fixture(t, undefined, undefined, Buffer.from(archive))
  const {
    created: [key],
  } = (await projectPost('import', { kind: 'run', source: 'completed' })).json()
  await projectPost(key + '/publish', { reviewed: true })
  const exported = await projectPost('release', {
    confirmedPublic: true,
    selected: [{ key, source: 'https://example.org/derived', author: 'New author', license: 'MIT' }],
  })
  assert.equal(exported.statusCode, 200)
  const released = unzipSync(exported.rawPayload)
  const text = strFromU8(unzipSync(released['derived-1.0.0.zip'])['manifest.json'])
  assert.doesNotMatch(text, /hg-private|library\//)
  const [item] = JSON.parse(text).components
  assert.equal(item.derivedFrom.author, original.author)
  assert.equal(item.derivedFrom.upstreamId, original.upstreamId)
  assert.deepEqual(item.history, skill.history)
})
