import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { test, type TestContext } from 'node:test'
import Fastify from 'fastify'
import { zipSync, unzipSync, strToU8, strFromU8 } from 'fflate'
import type { Workflow } from '../src/workflow.ts'
import { createHash } from 'node:crypto'
import type { ReleaseReader } from '../src/registry-release.ts'
import type { GitReader } from '../src/registry-source.ts'
import { registerRegistry } from '../src/registry.ts'
import { readSkill, searchSkills } from '../src/catalog.ts'
import { deliverBundle } from '../src/delivery.ts'

const base = '/api/preview/library'
const notice = readFileSync(resolve(import.meta.dirname, '../../LICENSE'), 'utf8')
const md = (name: string, content = 'Sort the records.') =>
  '---\nname: ' + name + '\ndescription: Sort records\n---\n\n' + content + '\n'
const zip = (files: Record<string, string>) =>
  Buffer.from(zipSync(Object.fromEntries(Object.entries(files).map(([key, value]) => [key, strToU8(value)]))))

function fixture(t: TestContext, github?: GitReader, remote?: ReleaseReader) {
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
        id === 'completed' ? { id, stage: 'ready', restored: true, goal: 'private-goal' } : undefined,
      archive: () =>
        zip({
          'skills/one/SKILL.md': md('one'),
          'skills/two/SKILL.md': md('two'),
          'skills/one/scripts/math.py': 'raise Exception("not executed")',
          'manifest.json': 'private-manifest',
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
  return { app, post, root, start }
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
  const { post, root, start } = fixture(t)
  assert.equal((await post('import', { kind: 'run', source: 'pending' })).statusCode, 409)
  const response = await post('import', { kind: 'run', source: 'completed', scope: 'project', batch: true })
  const { entries } = response.json()
  assert.equal(entries.length, 2)
  const one = entries.find((row: { name: string }) => row.name === 'one')
  process.env.HG_PREVIEW_DIR = join(root, 'second-user')
  const peer = start()
  try {
    assert.deepEqual((await peer.inject(base)).json().entries, [])
    assert.equal((await post(one.key + '/publish', { reviewed: true })).statusCode, 200)
    assert.equal((await peer.inject(base)).json().entries.length, 1)
    assert.equal(readSkill(one.id).files!['scripts/math.py'], 'raise Exception("not executed")')
    const detail = await peer.inject(base + '/' + one.key)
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
  const { post, root, start } = fixture(t)
  const draft = { kind: 'run', source: 'completed', scope: 'project', subdir: 'skills/one' }
  const [first] = (await post('import', draft)).json().entries
  process.env.HG_PREVIEW_DIR = join(root, 'peer')
  const peer = start()
  try {
    const [other] = (await peer.inject({ method: 'POST', url: base + '/import', payload: draft })).json()
      .entries
    assert.equal(other.id, first.id)
    assert.equal((await post(first.key + '/publish', { reviewed: true })).statusCode, 200)
    assert.equal(
      (
        await peer.inject({
          method: 'POST',
          url: base + '/' + other.key + '/publish',
          payload: { reviewed: true },
        })
      ).statusCode,
      200,
    )
    assert.equal(readSkill('hg-project/one@1.0.1').origin!.id, 'hg-project/one@1.0.1')
    assert.equal(readSkill(first.id).origin!.id, first.id)
  } finally {
    await peer.close()
  }
})

test('release requires explicit public permission and metadata, strips private provenance and verifies digests on import and update', async (t) => {
  const source = 'https://downloads.example.org/catalog/index.json'
  const calls: string[] = []
  let files: Record<string, Uint8Array> = {}
  const { post, app } = fixture(t, undefined, async (url) => {
    calls.push(url.href)
    assert.equal(url.origin, 'https://downloads.example.org')
    return files[url.pathname.slice('/catalog/'.length)]
  })
  const manual = { kind: 'run', source: 'completed', batch: true }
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
  const detail = (await app.inject(base + '/' + key)).json()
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
      source: zip({ 'SKILL.md': md('one', 'Updated instructions') }).toString('base64'),
    })
  ).json()
  const [updated] = fresh.created
  await post(updated + '/publish', { reviewed: true })
  files = unzipSync(
    (await post('release', { ...selection, selected: [{ ...selected[0], key: updated }] })).rawPayload,
  )
  const newer = (await post(key + '/update')).json()
  assert.equal(newer.created.length, 1)
  const snapshot = (await app.inject(base + '/' + newer.created[0])).json()
  assert.equal(snapshot.entry.upstreamVersion, '1.0.1')
  assert.equal(snapshot.entry.state, 'draft')
  assert.match(snapshot.skill.markdown, /Updated instructions/)
})
