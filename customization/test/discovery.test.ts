import { discoveryTransport } from '../src/discovery-http.ts'
import { EventEmitter } from 'node:events'
import https from 'node:https'
import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import Fastify from 'fastify'
import type { Workflow } from '../src/workflow.ts'
import type { Run } from '../contract.ts'
import { editComponent } from '../src/component-edit.ts'
import { canSelfDownload, canShareOrRelease } from '../src/controls.ts'
import { Discovery, defaults, combine, validateSettings } from '../src/discovery.ts'
import { discoveryTools } from '../src/discovery-tools.ts'
import { modelJSON } from '../src/planner-data.ts'
import { Records } from '../src/records.ts'
import { registerRegistry } from '../src/registry.ts'
import { RunCatalog } from '../src/run-catalog.ts'
import { fixtureOrigin } from './discovery-fixture.ts'

const repo = 'https://github.com/team/rules/tree/main/skills/sample-table'
function demo() {
  const remote = fixtureOrigin()
  const settings = defaults()
  const session = new Discovery()
  const ctx = {
    io: remote.io,
    signal: new AbortController().signal,
    settings: () => structuredClone(settings),
  }
  return { remote, settings, session, ctx }
}

test('direct GitHub links do not fan out to providers and uninspected paths cannot be imported', async () => {
  const { remote, session, ctx } = demo()
  const results = await session.search(ctx, repo)
  assert.deepEqual(results.providers, [{ provider: 'github', count: 1 }])
  assert.equal(remote.calls.length, 0)
  await assert.rejects(session.inspect(ctx, 'https://example.org'), /先搜索/)
  const view = await session.inspect(ctx, results.candidates[0].id)
  assert.equal(view.components.length, 1)
  const n = remote.calls.length
  await assert.rejects(session.load(ctx, view.inspectionId, ['skills/other']), /subdir/)
  assert.equal(remote.calls.length, n)
  remote.rev = 'b'.repeat(40)
  await assert.rejects(session.load(ctx, view.inspectionId), /已更改/)
  const pin = await session.search(ctx, repo.replace('/main/', '/' + 'a'.repeat(40) + '/'))
  await assert.rejects(session.inspect(ctx, pin.candidates[0].id), /已更改/)
})

test('a provider failure stays local, and source, credential and outbound checks precede outbound reads', async () => {
  const { remote, session, settings, ctx } = demo()
  let allowed = true
  const input = {
    ...ctx,
    checkOutbound: () => (allowed ? { allowed: true as const } : { allowed: false as const, reason: '已停用外发' }),
  }
  await assert.rejects(session.search(input, 'Bearer secret-token'), /阻止外发/)
  await assert.rejects(session.search(input, 'https://example.invalid/foo'), /公开/)
  await assert.rejects(session.search(input, 'csv', ['mcp']), /启用/)
  allowed = false
  await assert.rejects(session.search(input, 'csv', ['skillsmp']), /已停用外发/)
  allowed = true
  assert.equal(remote.calls.length, 0)
  const result = await session.search(input, 'csv', ['clawhub', 'skillsmp'])
  assert.equal(result.candidates.length, 1)
  assert.ok(result.providers[0].error)
  assert.doesNotMatch(JSON.stringify(result), /private system/)
  const view = await session.inspect(ctx, result.candidates[0].id)
  settings.enabled = []
  await assert.rejects(session.load(ctx, view.inspectionId), /先检查/)
  await assert.rejects(session.inspect(ctx, result.candidates[0].id), /先搜索/)
  assert.throws(() =>
    validateSettings({
      enabled: ['marketplace'],
      marketplaces: [{ repo: 'owner/../repo', format: 'codex' }],
    }),
  )
})

test('deduplicate exact sources across platforms, keeping forks and revisions distinct', () => {
  const source = { kind: 'github' as const, repo: 'team/rules', subdir: 'skills/sample-table', ref: 'main' }
  const entry = {
    name: 'sample-table',
    description: '',
    source,
    listing: { provider: 'skillsmp' as const, id: 'sample', url: repo },
  }
  const result = combine([
    entry,
    { ...entry, name: 'other-name', listing: { provider: 'skillnet', id: 'other', url: repo } },
    { ...entry, source: { ...source, repo: 'contributor/rules' } },
    { ...entry, source: { ...source, ref: 'dev' } },
  ])
  assert.equal(result.length, 3)
  assert.equal(result[0].listings.length, 2)
})

function recordsFor(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), 'hg-discovery-'))
  const env = process.env
  process.env = {
    ...env,
    HG_CUSTOMIZATION_DIR: home,
    HG_CUSTOMIZATION_PROJECT_LIBRARY: join(home, 'projects'),
    HG_CUSTOMIZATION_RESEARCH: 'on',
  }
  const records = new Records(join(home, 'db'))
  t.after(() => {
    records.close()
    process.env = env
    rmSync(home, { recursive: true, force: true })
  })
  return records
}

test('Console inspects a real-format listing and creates only a private draft', async (t) => {
  const records = recordsFor(t)
  const root = '/api/customization/discovery/'
  const { remote } = demo()
  const app = Fastify()
  registerRegistry(app, { records, runtime: {} } as Workflow, undefined, undefined, () => remote.io)
  t.after(() => app.close())
  const post = (path: string, payload: Record<string, unknown>) =>
    app.inject({ url: root + path, method: 'POST', payload })
  const settings = { ...defaults(), enabled: ['skills-sh'] }
  assert.deepEqual((await post('settings', settings)).json(), settings)
  assert.deepEqual((await app.inject({ url: root + 'settings' })).json(), settings)
  const results = (await post('search', { query: 'csv' })).json()
  assert.equal(results.candidates.length, 1)
  const view = (await post('inspect', { id: results.candidates[0].id })).json()
  const selection = { inspectionId: view.inspectionId, subdirs: ['skills/sample-table'] }
  assert.equal((await post('import', { ...selection, scope: 'project' })).statusCode, 400)
  const loaded = await post('import', selection)
  assert.equal(loaded.statusCode, 200, loaded.body)
  const entry = loaded.json().entries[0]
  assert.equal(entry.scope, 'private')
  assert.equal(entry.state, 'draft')
  assert.equal(entry.discovery.listing.provider, 'skills-sh')
  assert.equal(entry.commit, remote.rev)
  assert.equal(entry.subdir, 'skills/sample-table')
  assert.equal(entry.license, 'MIT')
  assert.doesNotMatch((await app.inject({ url: '/api/customization/catalog' })).body, /sample-table/)
  assert.equal((await post('settings', { enabled: [], marketplaces: [] })).statusCode, 200)
  assert.equal((await post('import', selection)).statusCode, 400)
})

function agentImport(records: Records, run: Run, origin: ReturnType<typeof fixtureOrigin>) {
  const catalog = new RunCatalog([], run.id, 'codex')
  const tools = discoveryTools({
    run,
    records,
    catalog,
    apiKey: 'test',
    transport: () => origin.io,
    signal: new AbortController().signal,
  })
  const call = async (name: string, args: Record<string, unknown>) =>
    (await tools.find((t) => t.name === name)!.execute(args)) as any
  return { call, catalog }
}

test('Agent can distinguish and inspect same-title MCP listings without receiving an install ticket', async (t) => {
  const records = recordsFor(t)
  records.saveDiscoverySettings({ enabled: ['mcp'], marketplaces: [] })
  const remote = fixtureOrigin()
  const run = { id: 'offline', stage: 'planning', goalAllowOutboundSearch: true, goal: 'inspect public utility' } as Run
  records.put(run)
  const ids = ['io.github.example/sort', 'io.github.example/check']
  let calls = 0
  remote.io.read = async () => {
    calls++
    return {
      servers: ids.map((name, index) => ({
        server: {
          name, title: 'Table', description: 'Public utility', version: '1.' + (calls - 1) + '.' + index,
          remotes: [{ url: 'hidden-address' }], packages: [{ command: 'hidden-command' }],
        },
        _meta: { 'io.modelcontextprotocol.registry/official': {
          isLatest: true, status: 'active', updatedAt: '2026-01-01T00:00:00Z',
        } },
      })),
    }
  }
  const { call, catalog } = agentImport(records, run, remote)
  const page = modelJSON(await call('search_plugins', { query: 'table' }))
  assert.doesNotMatch(page, /https:|hidden-/)
  const { candidates } = JSON.parse(page)
  assert.equal(candidates.length, 2)
  for (const row of candidates) {
    const index = ids.indexOf(row.upstreamId)
    assert.notEqual(index, -1)
    assert.equal(row.version, '1.0.' + index)
    assert.equal(row.metadataOnly, true)
    const raw = modelJSON(await call('inspect_plugin', { id: row.id }))
    assert.doesNotMatch(raw, /https:|hidden-|inspectionId/)
    const view = JSON.parse(raw)
    assert.equal(view.upstreamId, row.upstreamId)
    assert.equal(view.version, row.version)
    assert.equal(view.metadataOnly, true)
    assert.equal(view.signals.updatedAt, '2026-01-01T00:00:00.000Z')
    assert.ok((await call('import_plugin', { inspectionId: view.id })).error)
  }
  const refreshed = await call('search_plugins', { query: 'table' })
  const previous = candidates[0]
  const latest = refreshed.candidates.find((row: { upstreamId: string }) => row.upstreamId === previous.upstreamId)
  assert.notEqual(previous.id, latest.id)
  assert.equal((await call('inspect_plugin', { id: previous.id })).version, previous.version)
  assert.equal((await call('inspect_plugin', { id: latest.id })).version, latest.version)
  records.saveDiscoverySettings({ enabled: [], marketplaces: [] })
  assert.ok((await call('inspect_plugin', { id: candidates[0].id })).error)
  assert.equal(calls, 2)
  assert.deepEqual(catalog.entries(), [])
})

test('catalog throttling returns the retry window even while a second request is held locally', async (t) => {
  const records = recordsFor(t)
  records.saveDiscoverySettings({ enabled: ['mcp', 'skills-sh'], marketplaces: [] })
  const remote = fixtureOrigin()
  const transport = discoveryTransport(t.signal)
  const fakeRead = remote.io.read
  remote.io.read = (url) => url.hostname === 'skills.sh' ? fakeRead(url) : transport.read(url)
  const run = { id: 'offline', stage: 'planning', goalAllowOutboundSearch: true, goal: 'inspect public utility' } as Run
  records.put(run)
  let calls = 0
  t.mock.method(https, 'get', (_url: URL, _options: unknown, receive: Function) => {
    calls++
    receive({ statusCode: 429, headers: { 'retry-after': '120', location: 'hidden' }, destroy() {} })
    return new EventEmitter()
  })
  const { call } = agentImport(records, run, remote)
  let retryAt
  for (const query of ['table', 'csv']) {
    const page = modelJSON(await call('search_plugins', { query }))
    assert.doesNotMatch(page, /hidden/)
    const { providers, candidates } = JSON.parse(page)
    const limited = providers.find((row: { provider: string }) => row.provider === 'mcp')
    assert.equal(limited.httpStatus, 429)
    assert.equal(limited.reason, 'rate_limit')
    assert.ok(limited.retryAfterSeconds > 0 && limited.retryAfterSeconds <= 120)
    retryAt ??= limited.retryAt
    assert.equal(limited.retryAt, retryAt)
    assert.match(limited.next, /再试/)
    assert.equal(candidates.length, 1)
  }
  assert.equal(calls, 1)
})

test('inspect_plugin prompts a review of the original instructions without assuming required services', async (t) => {
  const records = recordsFor(t)
  const run = { id: 'offline', stage: 'planning', goalAllowOutboundSearch: true, goal: 'check public events' } as Run
  records.put(run)
  const origin = fixtureOrigin()
  const file = 'skills/sample-table/SKILL.md'
  const markdown =
    origin.files.get(file) +
    '\nNo network access is needed. Validate events tagged "com.example.invoice.v1". Never run uv run.'
  origin.files.set(file, markdown)
  const { call, catalog } = agentImport(records, run, origin)
  const { candidates } = await call('search_plugins', { query: repo })
  const view = await call('inspect_plugin', { id: candidates[0].id })
  assert.equal(view.components[0].availability.status, 'unverified')
  assert.match(view.components[0].availability.reasons.join(' '), /SKILL\.md.*离线/)
  const result = await call('import_plugin', { inspectionId: view.inspectionId })
  const skill = catalog.read(result.components[0].catalogId)
  assert.equal(skill.markdown, markdown)
  assert.equal(skill.dependencies, undefined)
})

test('incompatible or permission-bearing components are blocked while unverified-license or instruction plugins enter isolated trial as trialOnly', async (t) => {
  const records = recordsFor(t)
  // Structurally unsafe / runtime-incompatible plugins stay blocked even from isolated trial
  for (const issue of ['network', 'tools', 'app']) {
    const run = { id: 'blocked-' + issue, stage: 'planning', goalAllowOutboundSearch: true, goal: 'transform public records' } as Run
    records.put(run)
    const origin = fixtureOrigin()
    const file = 'skills/sample-table/SKILL.md'
    if (issue === 'app') {
      origin.files.set('.app.json', '{}')
      origin.files.set('.codex-plugin/plugin.json', JSON.stringify({ name: 'demo' }))
    }
    if (issue === 'network')
      origin.files.set(
        'skills/sample-table/component.json',
        JSON.stringify({
          kind: 'skill',
          dependencies: { python: [], packages: [], services: [], commands: [], network: true, notes: [] },
        }),
      )
    if (issue === 'tools')
      origin.files.set(file, origin.files.get(file)!.replace('name:', 'allowed-tools: Bash\nname:'))
    const { call, catalog } = agentImport(records, run, origin)
    const { candidates } = await call('search_plugins', { query: repo })
    const { inspectionId } = await call('inspect_plugin', { id: candidates[0].id })
    const result = await call('import_plugin', { inspectionId })
    assert.ok(result.error, issue + JSON.stringify(result))
    assert.deepEqual(catalog.entries(), [])
  }

  // Unverified license / non-MIT/Apache-2.0 plugins enter isolated trial marked trialOnly: true.
  // Selecting them blocks self-download; discarding them leaves compliant candidates downloadable.
  for (const issue of ['license', 'MIT', 'Apache', 'instruction']) {
    const run = { id: 'trial-' + issue, stage: 'planning', goalAllowOutboundSearch: true, goal: 'transform public records' } as Run
    records.put(run)
    const origin = fixtureOrigin()
    if (issue === 'license') origin.files.delete('LICENSE')
    if (issue === 'MIT') {
      origin.files.set('LICENSE', origin.files.get('LICENSE') + '\nAdditional conditions.')
      origin.files.set('.codex-plugin/plugin.json', JSON.stringify({ name: 'demo', license: 'MIT' }))
    }
    if (issue === 'Apache')
      origin.files.set('LICENSE', 'Apache License Version 2.0, January 2004\nEND OF TERMS AND CONDITIONS')
    if (issue === 'instruction') {
      origin.files.set(
        'skills/sample-table/component.json',
        JSON.stringify({ kind: 'instruction' }),
      )
    }
    const { call, catalog } = agentImport(records, run, origin)
    const { candidates } = await call('search_plugins', { query: repo })
    const { inspectionId } = await call('inspect_plugin', { id: candidates[0].id })
    const result = await call('import_plugin', { inspectionId })
    assert.equal(result.error, undefined, issue + ': ' + JSON.stringify(result))
    assert.equal(result.components.length, 1)
    const imported = result.components[0]
    const receipt = run.discoveries?.find((d) => d.catalogId === imported.catalogId)
    assert.ok(receipt)
    const skill = catalog.read(imported.catalogId)
    if (issue === 'instruction') {
      // Valid MIT instruction plugin is eligible for both trial and delivery
      assert.equal(imported.trialOnly, undefined)
      assert.equal(receipt.trialOnly, undefined)
      assert.equal(skill.kind, 'instruction')
      assert.equal(canSelfDownload({ ...run, skills: [skill] }, records).allowed, true)
    } else {
      assert.equal(imported.trialOnly, true)
      assert.equal(imported.license, undefined)
      assert.equal(receipt.trialOnly, true)
      assert.equal(skill.origin?.license, undefined)
      // Selecting trialOnly plugin triggers controls.ts distribution block
      const selectedCheck = canSelfDownload({ ...run, skills: [skill] }, records)
      assert.equal(selectedCheck.allowed, false)
      const edited = editComponent({
        from: imported.catalogId, name: 'local-table', summary: 'Adapt the table',
        changes: [{ path: 'SKILL.md', before: 'supplied table', after: 'supplied table in order' }],
      }, new Map(), new Set(), id => catalog.read(id))
      for (const selected of [skill, edited]) {
        const reused = { ...run, id: 'another', discoveries: [], skills: [structuredClone(selected)] }
        assert.equal(canSelfDownload(reused, records).allowed, false)
        assert.equal(canShareOrRelease(reused, records, 'project').allowed, false)
        assert.equal(canShareOrRelease(reused, records, 'public').allowed, false)
      }
      // Discarding trialOnly plugin leaves compliant candidate fully downloadable
      const discardedCheck = canSelfDownload(
        { ...run, skills: [{ name: 'own-skill', summary: 'ok', markdown: '# ok' }] },
        records,
      )
      assert.equal(discardedCheck.allowed, true)
    }
  }
})

test('combining sources preserves restrictions in both directions', () => {
  const source = { kind: 'github' as const, repo: 'team/rules' }
  const a = {
    name: 'demo',
    description: '',
    source,
    listing: { provider: 'marketplace' as const, id: 'demo', url: repo },
    signals: { authentication: 'NONE', permissions: ['hooks'] },
  }
  const b = {
    ...a,
    listing: { ...a.listing, id: 'other' },
    signals: { authentication: 'ON_INSTALL', permissions: ['mcpServers'] },
  }
  for (const hits of [
    [a, b],
    [b, a],
  ]) {
    const [row] = combine(hits)
    assert.equal(row.signals?.authentication, 'ON_INSTALL')
    assert.deepEqual(new Set(row.signals?.permissions as string[]), new Set(['hooks', 'mcpServers']))
  }
})

test('paging interleaved providers reuses the read and multiple inspections remain independent', async (t) => {
  const records = recordsFor(t)
  const run = { id: 'one', stage: 'planning', goalAllowOutboundSearch: true, goal: 'transform public records' } as Run
  const { io, calls } = fixtureOrigin()
  const read = io.read
  io.read = async (url) =>
    url.host === 'skills.sh'
      ? { skills: ['a', 'b'].map((name) => ({ name, id: 'org/repo/' + name, source: 'org/repo' })) }
      : read(url)
  const tools = discoveryTools({
    run,
    records,
    catalog: new RunCatalog([], run.id, 'pi'),
    apiKey: 'test',
    transport: () => io,
    signal: new AbortController().signal,
  })
  const call = async (name: string, args: Record<string, unknown>) =>
    (await tools.find((t) => t.name === name)!.execute(args)) as any
  const query = { query: 'csv', providers: ['skills-sh', 'skillsmp'], limit: 1 }
  const first = await call('search_plugins', query)
  assert.equal(first.candidates[0].name, 'a')
  const second = await call('search_plugins', { ...query, offset: first.nextOffset })
  assert.equal(second.candidates[0].name, 'sample-table')
  assert.equal(calls.length, 1)
  assert.equal(run.pluginSearches?.skillsmp?.searches, 1)
  const { session, ctx } = demo()
  const { candidates } = await session.search(ctx, repo)
  const one = await session.inspect(ctx, candidates[0].id)
  const two = await session.inspect(ctx, candidates[0].id)
  await session.load(ctx, one.inspectionId)
  await session.load(ctx, two.inspectionId)
  await assert.rejects(session.load(ctx, one.inspectionId), /先检查/)
})

test('empty source settings or disabled research remove remote tools without disabling local lookup', (t) => {
  const records = recordsFor(t)
  const run = { id: 'one', stage: 'planning' } as Run
  const { remote } = demo()
  const options = {
    run,
    records,
    catalog: new RunCatalog([], run.id, 'codex'),
    apiKey: 'test',
    transport: () => remote.io,
    signal: new AbortController().signal,
  }
  process.env.HG_CUSTOMIZATION_RESEARCH = 'off'
  assert.deepEqual(discoveryTools(options), [])
  process.env.HG_CUSTOMIZATION_RESEARCH = 'on'
  records.saveDiscoverySettings({ enabled: [], marketplaces: [] })
  assert.deepEqual(discoveryTools(options), [])
  assert.equal(remote.calls.length, 0)
})

test('HTTP SkillNet stays out of agent calls and combined queries and is never used for file reads', async (t) => {
  const records = recordsFor(t)
  process.env.HG_CUSTOMIZATION_SKILLNET_URL = 'http://api-skillnet.openkg.cn'
  const run = { id: 'http', stage: 'planning' } as Run
  records.saveDiscoverySettings({ enabled: ['skillnet'], marketplaces: [] })
  const { remote, session, ctx, settings } = demo()
  const options = {
    run,
    records,
    catalog: new RunCatalog([], run.id, 'codex'),
    apiKey: 'test',
    transport: () => remote.io,
    signal: ctx.signal,
  }
  assert.deepEqual(discoveryTools(options), [])
  settings.enabled = ['skillnet', 'skills-sh']
  settings.manualSkillNet = true
  let queries = 0
  ctx.io.read = async (url) => {
    if (url.host === 'skills.sh') return { skills: [] }
    queries++
    assert.equal(url.origin, 'http://api-skillnet.openkg.cn')
    return { success: true, data: [{ skill_name: 'sample-table', skill_url: repo }] }
  }
  await session.search(ctx, 'csv')
  assert.equal(queries, 0)
  const { candidates } = await session.search(ctx, 'csv', ['skillnet'])
  assert.equal(queries, 1)
  assert.equal(candidates[0].signals?.transport, 'HTTP')
  assert.equal(candidates[0].source.kind, 'github')
  const net = discoveryTransport(ctx.signal)
  await assert.rejects(net.bytes(new URL('http://api-skillnet.openkg.cn/v1/search')), /地址不可用/)
  await assert.rejects(net.read(new URL('http://api-skillnet.openkg.cn/download')), /地址不可用/)
  await assert.rejects(net.read(new URL('http://other.example/v1/search')), /地址不可用/)
})
