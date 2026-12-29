import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import https, { type RequestOptions } from 'node:https'
import { Readable } from 'node:stream'
import { gzipSync } from 'node:zlib'
import { test, type TestContext } from 'node:test'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import Fastify from 'fastify'
import { strToU8, strFromU8, zipSync, unzipSync } from 'fflate'
import { registerRegistry } from '../src/registry.ts'
import type { RegistryInspection, RegistryList } from '../src/registry-contract.ts'
import type { Workflow } from '../src/workflow.ts'
import { importSkills, inspectSource, type GitReader } from '../src/registry-source.ts'
import { readPublished, registryCatalog } from '../src/registry-store.ts'
import { designTool } from '../src/designer.ts'
import { packageChoices } from '../src/plugins.ts'
import { deliverBundle } from '../src/delivery.ts'

const md = (name: string) =>
  '---\nname: ' + name + '\ndescription: Read ' + name + '\n---\nUse the provided notes.\n'
const zip = (files: Record<string, string>) =>
  Buffer.from(zipSync(Object.fromEntries(Object.entries(files).map(([k, v]) => [k, strToU8(v)])))).toString(
    'base64',
  )
const root = '/api/customization/library'

function fixture(t: TestContext, github?: GitReader) {
  const temp = mkdtempSync(join(tmpdir(), 'hg-native-registry-'))
  const env = process.env
  process.env = {
    ...env,
    HG_CUSTOMIZATION_DIR: temp,
    HG_CUSTOMIZATION_IMPORT_DIR: join(temp, 'imports'),
    HG_CUSTOMIZATION_PROJECT_LIBRARY: join(temp, 'shared'),
    HG_CUSTOMIZATION_IMPORT_BYTES: '1048576',
  }
  delete process.env.HG_CUSTOMIZATION_CATALOG_DIR
  const app = Fastify()
  const remote: Record<string, Uint8Array> = {}
  registerRegistry(
    app,
    { runtime: { status: {} } } as unknown as Workflow,
    github ?? (async () => assert.fail('unexpected network request')),
    async (url) => remote[url.pathname.slice(1)],
  )
  t.after(async () => {
    await app.close()
    process.env = env
    rmSync(temp, { recursive: true, force: true })
  })
  const post = (path: string, payload: object = {}) =>
    app.inject({ method: 'POST', url: root + '/' + path, payload })
  return { app, post, remote, temp }
}

test('preview groups native packages without importing or enabling hooks, MCP services or extensions', async (t) => {
  const { app, post } = fixture(t)
  const source = zip({
    'plugins/a/.codex-plugin/plugin.json': JSON.stringify({
      name: 'report',
      version: '1.1.0',
      author: { name: 'Writer' },
      license: 'MIT',
      hooks: {},
      skills: './custom/',
    }),
    'plugins/a/.claude-plugin/plugin.json': JSON.stringify({
      name: 'report',
      hooks: { Start: [{ command: 'hidden-command' }] },
    }),
    'plugins/a/custom/fields/SKILL.md': md('fields'),
    'plugins/a/custom/steps/SKILL.md': md('steps'),
    'plugins/a/custom/extra/SKILL.md': md('extra'),
    'plugins/b/.mcp.json': 'sensitive-config',
    'plugins/b/.claude-plugin/plugin.json': JSON.stringify({ name: 'report', version: '1.1.0' }),
    'plugins/b/skills/fields/SKILL.md': md('fields'),
    'plugins/b/commands/other.md': 'private command body',
    'plugins/only/plugin.json': JSON.stringify({
      name: 'service',
      mcpServers: { example: { command: 'hidden-command', env: { KEY: 'sensitive-value' } } },
    }),
    'notes/SKILL.md': md('notes'),
  })
  const input = { kind: 'zip', source, zipSource: 'team' }
  const preview = await post('inspect', input)
  assert.equal(preview.statusCode, 200, preview.body)
  assert.doesNotMatch(preview.body, /hidden-command|sensitive|private command/)
  const { plugins, components } = preview.json<RegistryInspection>()
  assert.equal(plugins.length, 3)
  const a = plugins.find((p) => p.format === 'codex')!,
    b = plugins.find((p) => p.format === 'claude')!
  assert.equal(a.name, b.name)
  assert.notEqual(a.id, b.id)
  assert.match(a.gaps!.join(' '), /Hooks/)
  assert.match(b.gaps!.join(' '), /MCP/)
  assert.deepEqual(components.find((c) => c.pluginId === b.id)?.inventory?.dependencies.services, [])
  assert.match(b.gaps!.join(' '), /commands/)
  assert.match(plugins.find((p) => p.name === 'service')!.gaps!.join(' '), /MCP/)
  assert.equal(components.length, 5)
  assert.equal(components.find((c) => c.name === 'notes')!.pluginId, undefined)
  assert.equal(components.filter((c) => c.pluginId === a.id).length, 3)
  assert.deepEqual((await app.inject(root)).json().entries, [])
  const subdirs = ['plugins/a/custom/fields', 'plugins/a/custom/steps']
  for (const invalid of [[], ['../outside'], ['plugins/b/skills/fields'], [subdirs[0], subdirs[0]]])
    assert.equal((await post('import', { ...input, subdir: 'plugins/a', subdirs: invalid })).statusCode, 400)
  const result = await post('import', { ...input, subdir: 'plugins/a', subdirs })
  assert.equal(result.statusCode, 200, result.body)
  const { entries } = result.json<RegistryList>()
  assert.equal(entries.length, 2)
  assert.deepEqual(registryCatalog(), [])
  for (const row of entries) {
    assert.deepEqual(row.plugin, a)
    assert.equal(row.author, 'Writer')
    assert.equal(row.license, 'MIT')
    assert.equal((await post(row.key + '/publish', { reviewed: true })).statusCode, 200)
    assert.deepEqual(readPublished(row.id)?.plugin, a)
  }
  const choices = [...packageChoices(registryCatalog()).values()]
  assert.equal(choices.length, 1)
  assert.deepEqual(choices[0].map((s) => s.name).sort(), ['fields', 'steps'])
  const writer = designTool({
    model: { model: 'test', apiKey: 'test-only-secret', baseUrl: 'https://test.invalid' },
    previous: [],
    examples: [],
  })
  const key = packageChoices(registryCatalog()).keys().next().value
  const resultAll = await writer.parse({ reason: 'Use the published group', pluginIds: [key] })
  assert.equal(resultAll.action, 'candidate')
  if (resultAll.action !== 'candidate') assert.fail()
  assert.deepEqual(resultAll.skills.map((c) => c.name).sort(), ['fields', 'steps'])
  assert.deepEqual(
    resultAll.skills.map((c) => c.plugin),
    [a, a],
  )
  const subset = await writer.parse({ reason: 'Use only one', catalogIds: [choices[0][0].id] })
  assert.equal(subset.action, 'candidate')
  if (subset.action !== 'candidate') assert.fail()
  assert.deepEqual(
    subset.skills.map((c) => c.name),
    [choices[0][0].name],
  )
  await assert.rejects(writer.parse({ reason: 'Invalid', pluginIds: ['missing'] }), /插件版本/)
})

test('local package version and capability-only changes create new drafts while drops require explicit reimport', async (t) => {
  const { temp, post } = fixture(t)
  const path = join(temp, 'imports', 'private-label')
  mkdirSync(join(path, 'skills', 'ocean-events'), { recursive: true })
  writeFileSync(join(path, 'skills', 'ocean-events', 'SKILL.md'), md('ocean-events'))
  const manifest = join(path, 'plugin.json')
  const write = (version: string, extra = {}) =>
    writeFileSync(
      manifest,
      JSON.stringify({
        $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
        name: 'ocean',
        version,
        author: { name: 'Team' },
        license: 'BSD-3-Clause',
        extensions: { 'ai.iowarp.clio': { requires: ['grids'], connections: { ocean: 'do-not-copy' } } },
        ...extra,
      }),
    )
  write('1.1.0')
  const first = await post('import', { kind: 'local', source: 'private-label' })
  assert.equal(first.statusCode, 200, first.body)
  const [row] = first.json<RegistryList>().entries
  assert.equal(row.upstreamVersion, '1.1.0')
  assert.equal(row.plugin?.format, 'native')
  assert.match(row.plugin!.gaps!.join(' '), /ai.iowarp.clio.*grids.*ocean/)
  assert.doesNotMatch(first.body, /do-not-copy/)
  assert.deepEqual(row.inventory?.dependencies.services, [])
  assert.equal(row.availability?.status, 'ready')
  assert.equal((await post(row.key + '/publish', { reviewed: true })).statusCode, 200)
  assert.deepEqual((await post(row.key + '/update')).json().created, [])
  write('1.1.0', { requires: ['tools'] })
  const update = await post(row.key + '/update')
  const [changed] = update.json<RegistryList>().entries
  assert.equal(changed.state, 'draft')
  assert.equal(changed.sourceId, row.sourceId)
  assert.equal(changed.plugin!.id, row.plugin!.id)
  assert.notEqual(changed.plugin!.revision, row.plugin!.revision)
  assert.match(changed.plugin!.gaps!.join(' '), /tools/)
  assert.deepEqual(changed.inventory!.dependencies.notes, [])
  assert.equal(changed.availability?.status, 'ready')
  write('2.0.0')
  const next = await post(row.key + '/update')
  assert.equal(next.json<RegistryList>().entries[0].plugin!.version, '2.0.0')
  rmSync(manifest)
  assert.equal((await post(row.key + '/update')).statusCode, 409)
  assert.equal(readPublished(row.id)?.name, 'ocean-events')
})

test('GitHub selection verifies the inspected commit and only opens selected attachments and ancestors', async (t) => {
  const blobs: Record<string, string> = {
    '.codex-plugin/plugin.json': JSON.stringify({ name: 'helper', version: '1.0', hooks: {} }),
    'skills/a/SKILL.md': md('a'),
    'skills/b/SKILL.md': md('b'),
    'skills/a/references/file.md': 'a',
    'skills/b/scripts/other.py': 'never read',
    'hooks/hooks.json': 'never read',
    '.mcp.json': 'never read',
  }
  const requested: string[] = []
  let commit = 'a'.repeat(40)
  const { post } = fixture(t, async (path) => {
    if (path.endsWith('/commits/main')) return { sha: commit }
    if (path.endsWith('/git/trees/' + commit + '?recursive=1'))
      return {
        tree: Object.keys(blobs).map((name, i) => ({
          path: name,
          type: 'blob',
          mode: '100644',
          sha: String(i).repeat(40),
        })),
      }
    assert.ok(path.includes('/git/blobs/'))
    const file = Object.keys(blobs)[Number(path.at(-1))]
    requested.push(file)
    return { encoding: 'base64', content: Buffer.from(blobs[file]).toString('base64') }
  })
  const input = { kind: 'github', source: 'example/sample', ref: 'main' }
  const preview = (await post('inspect', input)).json<RegistryInspection>()
  assert.equal(preview.commit, commit)
  assert.doesNotMatch(preview.plugins[0].gaps!.join(' '), /Hooks/)
  assert.deepEqual(requested, ['.codex-plugin/plugin.json', 'skills/a/SKILL.md', 'skills/b/SKILL.md'])
  requested.length = 0
  const selection = { ...input, expectedCommit: commit, subdirs: ['skills/a'] }
  commit = 'b'.repeat(40)
  assert.equal((await post('import', selection)).statusCode, 400)
  assert.deepEqual(requested, [])
  commit = selection.expectedCommit
  const result = await post('import', selection)
  assert.equal(result.statusCode, 200, result.body)
  assert.deepEqual(requested, [
    '.codex-plugin/plugin.json',
    'skills/a/SKILL.md',
    'skills/a/references/file.md',
  ])
  const [row] = result.json<RegistryList>().entries
  assert.deepEqual(row.plugin, preview.plugins[0])
  assert.equal(row.plugin?.revision, commit)
  assert.equal(row.subdir, 'skills/a')
  commit = 'c'.repeat(40)
  const next = (await post(row.key + '/update')).json<RegistryList>().entries[0]
  assert.equal(next.plugin?.revision, commit)
  assert.equal(next.plugin?.id, row.plugin?.id)
})

test('the whole delivery, individual ZIP and public index retain the same attribution and reject conflicts', async (t) => {
  const { post, app, remote } = fixture(t)
  const input = {
    kind: 'zip',
    batch: true,
    zipSource: 'internal-label',
    source: zip({
      '.claude-plugin/plugin.json': JSON.stringify({
        name: 'report',
        version: '3.2.1',
        author: 'Author',
        license: 'MIT',
        hooks: { start: { env: { SECRET: 'do-not-copy' } } },
      }),
      'skills/a/SKILL.md': md('a'),
      'skills/b/SKILL.md': md('b'),
    }),
  }
  const entries = (await post('import', input)).json<RegistryList>().entries
  for (const row of entries) await post(row.key + '/publish', { reviewed: true })
  const restored = entries.map((row) => readPublished(row.id)!)
  const delivered = await deliverBundle(restored, 'fixture', t.signal, async () => {}, {
    harness: 'codex',
  })
  const all = await importSkills({ kind: 'run', source: 'completed', batch: true }, '', delivered)
  assert.deepEqual(
    all.map((i) => i.skill.plugin),
    entries.map((e) => e.plugin),
  )
  const files = unzipSync(delivered)
  const manifest = JSON.parse(strFromU8(files['manifest.json']))
  assert.equal(manifest.plugins.length, 1)
  manifest.plugins[0].plugin.version = 'forged'
  files['manifest.json'] = strToU8(JSON.stringify(manifest))
  await assert.rejects(
    importSkills({ kind: 'run', source: 'archive', batch: true }, '', zipSync(files)),
    /插件/,
  )
  const [row] = entries
  const single = await app.inject(root + '/' + row.key + '/download')
  const [fromSingle] = await importSkills({ kind: 'zip', source: single.rawPayload.toString('base64') }, '')
  assert.deepEqual(fromSingle.skill.plugin, row.plugin)
  const exported = await post('release', {
    confirmedPublic: true,
    selected: [{ key: row.key, source: 'https://example.org/package', author: 'Author', license: 'MIT' }],
  })
  assert.equal(exported.statusCode, 200)
  Object.assign(remote, unzipSync(exported.rawPayload))
  const index = JSON.parse(strFromU8(remote['index.json']))
  const [released] = index.entries
  assert.deepEqual(released.plugin, row.plugin)
  const text = strFromU8(unzipSync(remote[released.file])['manifest.json'])
  assert.doesNotMatch(text + JSON.stringify(index), /internal-label|do-not-copy|hg-private/)
  const download = () =>
    post('import', {
      kind: 'index',
      source: 'https://example.org/index.json',
      name: row.name,
      sha256: released.sha256,
    })
  const imported = await download()
  assert.equal(imported.statusCode, 200, imported.body)
  assert.deepEqual(
    imported.json().entries.find((entry: { kind: string }) => entry.kind === 'index').plugin,
    row.plugin,
  )
  released.plugin.version = 'different'
  remote['index.json'] = strToU8(JSON.stringify(index))
  assert.equal((await download()).statusCode, 400)
  delete released.plugin
  remote['index.json'] = strToU8(JSON.stringify(index))
  assert.equal((await download()).statusCode, 400)
})

test('native declaration paths never change the read root and duplicate keys or forged credentials fail', async () => {
  for (const manifest of [
    '{"name":"one","n\\u0061me":"two"}',
    '{"name":"one","skills":"../secret"}',
    '{"name":"one","skills":"https://example.org/secret"}',
    '{"name":"/private/home"}',
    '{"name":"token=sk-not-portable-1234"}',
  ]) {
    const source = zip({ 'plugin.json': manifest, 'skills/a/SKILL.md': md('a') })
    await assert.rejects(inspectSource({ kind: 'zip', source }, ''))
    await assert.rejects(importSkills({ kind: 'zip', source }, ''))
  }
})

test('preview marks unsupported members, ignores example manifests and imports just a usable sibling', async () => {
  const source = zip({
    'plugin.json': JSON.stringify({ name: 'manual' }),
    'AGENTS.md': 'repository instructions that must stay outside the selected Skill',
    'skills/manual/SKILL.md': md('manual'),
    'skills/manual/assets/plugin.json': '{"example": true}',
    'skills/manual/extra.vl.json': '{"example": true}',
    'skills/wrong/SKILL.md': md('wrong').replace('name: wrong', 'name: wrong\nhooks: shell'),
    'skills/extra/SKILL.md': md('extra'),
    'skills/extra/scripts/run.sh': 'must not run',
  })
  const input = { kind: 'zip' as const, source }
  const inspection = await inspectSource(input, '')
  assert.equal(inspection.plugins.length, 1)
  assert.doesNotMatch(inspection.plugins[0].gaps?.join(' ') ?? '', /额外文件/)
  const valid = inspection.components.filter((c) => !c.problem)
  assert.deepEqual(
    valid.map((c) => c.name),
    ['manual', 'extra'],
  )
  assert.match(valid[1].inventory!.files.find((f) => f.path === 'scripts/run.sh')!.reason!, /Shell/)
  for (const { subdir } of inspection.components.filter((c) => c.problem)) {
    await assert.rejects(importSkills({ ...input, subdirs: [subdir] }, ''))
  }
  const [item] = await importSkills({ ...input, subdirs: [valid[0].subdir] }, '')
  assert.deepEqual(item.skill.plugin, inspection.plugins[0])
  assert.deepEqual(item.skill.files, {
    'assets/plugin.json': '{"example": true}',
    'extra.vl.json': '{"example": true}',
  })
})

test('GitHub requests a lightweight commit ID, accepts compressed trees and rejects partial data', async (t) => {
  const sha = 'a'.repeat(40)
  const calls: string[] = []
  let corrupt = false
  t.mock.method(https, 'get', (request: RequestOptions, receive: Function) => {
    assert.equal(request.hostname, 'api.github.com')
    assert.equal(request.rejectUnauthorized, true)
    assert.equal(typeof request.lookup, 'function')
    const { path } = request
    const commit = path === '/repos/team/reports/commits/release%2F2026'
    calls.push(path!)
    assert.deepEqual(request.headers, {
      Accept: commit ? 'application/vnd.github.sha' : 'application/vnd.github+json',
      'Accept-Encoding': 'gzip',
      'User-Agent': 'HarnessGrad-local-library',
    })
    const tree = path === '/repos/team/reports/git/trees/' + sha + '?recursive=1'
    const raw = commit
      ? sha
      : JSON.stringify(
          tree
            ? { tree: [{ path: 'sample/SKILL.md', mode: '100644', type: 'blob', sha: 'b'.repeat(40) }] }
            : { content: Buffer.from(md('sample')).toString('base64'), encoding: 'base64' },
        )
    const data = tree ? gzipSync(raw) : Buffer.from(raw)
    receive(
      Object.assign(Readable.from([tree && corrupt ? data.subarray(0, -1) : data]), {
        headers: tree ? { 'content-encoding': 'gzip' } : {},
        statusCode: 200,
      }),
    )
    return new EventEmitter()
  })
  const input = { kind: 'github' as const, source: 'team/reports', ref: 'release/2026' }
  const preview = await inspectSource(input, '')
  assert.equal(preview.commit, sha)
  assert.equal(preview.components[0].name, 'sample')
  assert.deepEqual(calls, [
    '/repos/team/reports/commits/release%2F2026',
    '/repos/team/reports/git/trees/' + sha + '?recursive=1',
    '/repos/team/reports/git/blobs/' + 'b'.repeat(40),
  ])
  corrupt = true
  await assert.rejects(importSkills(input, ''), /GitHub 目录.*HTTP 200.*未保留/)
  assert.equal(calls.length, 5)
})

test('unsupported helpers remain private and are reported separately from tests', async (t) => {
  const { app, post } = fixture(t)
  const input = {
    kind: 'zip',
    batch: true,
    source: zip({
      'shell/SKILL.md': md('shell'),
      'shell/scripts/prepare.sh': 'never execute',
      'docs/SKILL.md': md('docs'),
      'docs/tests/check.sh': 'test fixture',
      'docs/tests/requirements.txt': 'not-a-runtime-dependency',
    }),
  }
  const result = await post('import', input)
  assert.equal(result.statusCode, 200, result.body)
  const { entries } = result.json<RegistryList>()
  const shell = entries.find((row) => row.name === 'shell')!
  assert.equal(shell.availability?.status, 'unverified')
  assert.match(shell.availability!.reasons.join(' '), /Shell/)
  const docs = entries.find((row) => row.name === 'docs')!
  assert.equal(docs.availability?.status, 'ready')
  assert.equal((await post(shell.key + '/publish', { reviewed: true })).statusCode, 200)
  assert.equal((await post(docs.key + '/publish', { reviewed: true })).statusCode, 200)
  assert.equal(readPublished(shell.id)?.files?.['scripts/prepare.sh'], undefined)
  assert.deepEqual(
    registryCatalog().map((item) => item.name).sort(),
    ['docs', 'shell'],
  )
  for (const row of [shell, docs]) {
    assert.equal(row.hasOriginals, true)
    const detail = await app.inject(root + '/' + row.key)
    assert.deepEqual(detail.json().skill.files, {})
    const original = await app.inject(root + '/' + row.key + '/originals')
    assert.equal(original.statusCode, 200)
    const files = unzipSync(original.rawPayload)
    const index = JSON.parse(strFromU8(files['index.json']))
    assert.equal(strFromU8(files[index.files[0].stored]), row === shell ? 'never execute' : 'test fixture')
  }
})

test('GitHub honors the anonymous reset window and keeps the last successful response', async (t) => {
  const { github } = await import('../src/registry-source.ts')
  const { publicError } = await import('../src/discovery.ts')
  let clock = Date.parse('2024-01-01T00:00:00Z')
  t.mock.method(Date, 'now', () => clock)
  let calls = 0
  t.mock.method(https, 'get', (_: RequestOptions, receive: Function) => {
    calls++
    const headers = calls === 1
      ? { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(clock / 1000 + 60) }
      : calls === 2 ? { 'retry-after': '30' } : {}
    receive(Object.assign(Readable.from(['{}']), { headers, statusCode: calls === 2 ? 403 : 200 }))
    return new EventEmitter()
  })
  const read = () => github('/repos/team/rules/git/trees/release')
  assert.deepEqual(await read(), {})
  await assert.rejects(read(), (error) => publicError(error).includes('2024-01-01 00:01:00 UTC'))
  assert.equal(calls, 1)
  clock += 60000
  await assert.rejects(read(), /00:01:30 UTC/)
  await assert.rejects(read(), /GitHub 匿名请求限额/)
  assert.equal(calls, 2)
  clock += 30000
  assert.deepEqual(await read(), {})
  assert.equal(calls, 3)
})
