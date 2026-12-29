import { discoveryTransport } from '../src/discovery-http.ts'
import { EventEmitter } from 'node:events'
import https from 'node:https'
import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import Fastify from 'fastify'
import { strFromU8, unzipSync } from 'fflate'
import { fromIndex } from '../src/registry-release.ts'
import type { Workflow } from '../src/workflow.ts'
import type { Run } from '../contract.ts'
import { withholdComponentText } from '../src/component-license.ts'
import { authorComponent } from '../src/designer-components.ts'
import { prepareCandidatePackages } from '../src/candidate-packages.ts'
import { canSelfDownload, canShareOrRelease, canRunIsolatedUse, canSelectForProject } from '../src/controls.ts'
import { Discovery, defaults, combine, validateSettings } from '../src/discovery.ts'
import { discoveryTools } from '../src/discovery-tools.ts'
import { modelJSON } from '../src/planner-data.ts'
import { dispatchTool } from '../src/session-tools.ts'
import { Records } from '../src/records.ts'
import { registerRegistry } from '../src/registry.ts'
import { validateComponent } from '../src/components.ts'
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
  await assert.rejects(session.search(input, 'Authorization: Bearer secret-token'), /阻止外发/)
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

function agentImport(records: Records, run: Run, origin: ReturnType<typeof fixtureOrigin>,
  catalog = new RunCatalog([], run.id, 'codex')) {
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
  const session = {
    tools, signal: new AbortController().signal, context: {}, instructions: 'offline',
    finish: 'finish', isDone: () => false,
    model: { apiKey: 'fixture-private', model: 'fixture', baseUrl: 'https://fixture.invalid' },
  }
  return { call, catalog, session }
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
    assert.match(limited.error, retryAt === undefined ? /读取插件目录/ : /未发送请求/)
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

test('isolated discovery preserves required capabilities and distinguishes unresolved from restricted licenses', async (t) => {
  const records = recordsFor(t)
  // A receipt can be inspected without allowing its requested capabilities.
  for (const issue of ['network', 'tools', 'service', 'app']) {
    const run = { id: 'blocked-' + issue, stage: 'planning', goalAllowOutboundSearch: true, goal: 'transform public records' } as Run
    records.put(run)
    const origin = fixtureOrigin()
    const file = 'skills/sample-table/SKILL.md'
    if (issue === 'service') origin.files.set('skills/sample-table/.mcp.json', 'must not be read')
    if (issue === 'app') origin.files.set('skills/sample-table/.app.json', 'must not be read')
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
    assert.equal(result.error, undefined, issue + JSON.stringify(result))
    const [entry] = result.components
    if (issue === 'service' || issue === 'app') {
      assert.equal(entry.availability.status, 'unverified')
      validateComponent(catalog.read(entry.catalogId))
    } else {
      assert.equal(entry.availability.status, 'blocked')
      assert.throws(() => validateComponent(catalog.read(entry.catalogId)), /联网|工具/)
    }
  }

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
      assert.equal(imported.licensePending, undefined)
      assert.equal(receipt.licensePending, undefined)
      assert.equal(skill.kind, 'instruction')
      assert.equal(canSelfDownload({ ...run, skills: [skill] }, records).allowed, true)
    } else {
      assert.equal(imported.licensePending, true)
      assert.deepEqual(imported.allowedUses, ['trial'])
      assert.equal(receipt.licensePending, true)
      assert.ok(canRunIsolatedUse({ ...run, skills: [skill] }, records).allowed)
      const selectedCheck = canSelfDownload({ ...run, skills: [skill] }, records)
      assert.equal(selectedCheck.allowed, false)
      const edited = authorComponent({
        deriveFrom: imported.catalogId, name: 'local-table', summary: 'Adapt the table',
        changes: [{ path: 'SKILL.md', before: 'supplied table', after: 'supplied table in order' }],
      }, new Map(), id => catalog.read(id))
      for (const selected of [skill, edited]) {
        const reused = { ...run, id: 'another', discoveries: [], skills: [structuredClone(selected)] }
        assert.equal(canSelfDownload(reused, records).allowed, false)
        assert.equal(canShareOrRelease(reused, records, 'project').allowed, false)
        assert.equal(canShareOrRelease(reused, records, 'public').allowed, false)
      }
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
    assert.deepEqual(row.listings, hits.map(hit => ({ ...hit.listing, ...hit.signals })))
  }
  const different = { ...a, signals: { license: 'MIT' } }
  const [equivalent] = combine([different, { ...a, signals: { license: 'MIT License' } }])
  assert.equal(equivalent.signals?.license, 'MIT')
  assert.deepEqual(equivalent.listings.map(item => item.license), ['MIT', 'MIT License'])
  const restricted = { ...a, signals: { license: 'No-Trial' } }
  const [row] = combine([different, different, restricted])
  assert.deepEqual(row.listings.map(item => item.license), ['MIT', 'No-Trial'])
})

function market(licenses: string[]) {
  const remote = fixtureOrigin()
  const path = '.agents/plugins/marketplace.json'
  const plugins = licenses.map((license, i) => ({ name: 'tools-' + i, source: './skills/sample-table', license }))
  const content = Buffer.from(JSON.stringify({ plugins }))
  const git = remote.io.git
  remote.io.git = async url => url.includes('/contents/' + path)
    ? { type: 'file', path, size: content.length, encoding: 'base64', content: content.toString('base64') }
    : git(url)
  return remote
}

test('a narrower query or an older ticket cannot drop known restrictions on the same pin', async () => {
  const { session, ctx, settings } = demo()
  const remote = market(['MIT', 'No-Trial'])
  ctx.io = remote.io
  settings.marketplaces = [{ repo: 'team/rules', format: 'codex' }]
  async function inspect(query: string) {
    const { candidates } = await session.search(ctx, query, ['marketplace'])
    return session.inspect(ctx, candidates[0].id)
  }
  const first = await inspect('tools-0')
  assert.equal(first.candidate.signals?.license, 'MIT')
  await inspect('tools-1')
  const second = await inspect('tools-0')
  for (const { inspectionId } of [first, second]) {
    const { candidate } = await session.load(ctx, inspectionId)
    assert.deepEqual(candidate.listings.map(l => l.license), ['MIT', 'No-Trial'])
    assert.equal(candidate.signals?.license, 'CONFLICT')
  }
  assert.equal(first.candidate.signals?.license, 'MIT')
  remote.rev = 'b'.repeat(40)
  assert.equal((await inspect('tools-0')).candidate.signals?.license, 'MIT')
})

test('a second agent inspecting the same release affects only its actual component before and after import', async t => {
  const records = recordsFor(t)
  records.saveDiscoverySettings({ enabled: ['github', 'marketplace'], marketplaces: [{ repo: 'team/rules', format: 'codex' }] })
  for (const before of [true, false]) {
    const run = { id: 'alias-' + before, stage: 'planning', goalAllowOutboundSearch: true, goal: 'lookup' } as Run
    records.put(run)
    const remote = market(['Trial-Only'])
    const author = agentImport(records, run, remote)
    const peer = agentImport(records, run, remote, author.catalog)
    const inspect = async (actor: typeof author, query: string) => {
      const { candidates } = await actor.call('search_plugins', { query })
      return actor.call('inspect_plugin', { id: candidates[0].id })
    }
    const ticket = await inspect(author, 'https://github.com/team/rules')
    const subdirs = ['skills/sample-table', 'skills/other']
    if (before) await inspect(peer, 'tools-0')
    const { components } = await author.call('import_plugin', { inspectionId: ticket.inspectionId, subdirs })
    const id = components[0].catalogId
    const chosen = author.catalog.read(id)
    if (!before) {
      assert.equal(canSelfDownload({ ...run, skills: [chosen] }, records).allowed, true)
      await inspect(peer, 'tools-0')
      assert.equal(chosen.origin?.license, 'MIT')
    }
    run.skills = [chosen]
    assert.equal(withholdComponentText(chosen, run), true)
    assert.equal(withholdComponentText(chosen, { ...run, trialOnly: true }), false)
    assert.equal(canRunIsolatedUse(run, records).allowed, true)
    assert.equal(canSelfDownload(run, records).allowed, false)
    assert.equal(canSelfDownload({ ...run, skills: [author.catalog.read(components[1].catalogId)] }, records).allowed, true)
    assert.deepEqual(run.discoveries![0].candidate.listings.map(row => row.provider), ['github', 'marketplace'])
    assert.equal(run.discoveries![1].candidate.listings.length, 1)
    records.put(run)
    const restored = records.get(run.id)!
    const catalog = RunCatalog.forRun(restored, records)
    assert.equal(catalog.read(id).origin?.trialOnly, true)
    const restarted = agentImport(records, restored, remote, catalog)
    const load = async (query: string) => {
      const { inspectionId } = await inspect(restarted, query)
      const result = await restarted.call('import_plugin', { inspectionId })
      assert.equal(result.error, undefined)
      return result.components[0]
    }
    const repeated = await load(repo)
    assert.equal(repeated.catalogId, id)
    assert.equal(repeated.trialOnly, true)
    assert.equal((await load(repo.replace('team/rules', 'Team/Rules'))).catalogId, id)
    assert.equal((await load(repo.replace('/team/', '/fork/'))).license, 'MIT')
    remote.rev = 'b'.repeat(40)
    assert.equal((await load(repo)).license, 'MIT')
  }
})

test('one review of the pinned terms resolves conflicting listings per use in the run and library', async t => {
  const records = recordsFor(t)
  records.saveDiscoverySettings({ enabled: ['marketplace'], marketplaces: [{ repo: 'team/rules', format: 'codex' }] })
  const run = { id: 'conflict', stage: 'planning', goalAllowOutboundSearch: true, goal: 'lookup' } as Run
  records.put(run)
  const remote = market(['MIT', 'Apache-2.0'])
  const { call, catalog } = agentImport(records, run, remote)
  const { candidates } = await call('search_plugins', { query: 'tools' })
  const { inspectionId } = await call('inspect_plugin', { id: candidates[0].id })
  const { components: [entry] } = await call('import_plugin', { inspectionId })
  const chosen = catalog.read(entry.catalogId)
  run.skills = [chosen]
  records.put(run)
  assert.equal(chosen.origin?.license, 'CONFLICT')
  assert.equal(chosen.origin?.trialOnly, undefined)
  assert.equal(withholdComponentText(chosen, run), false)
  assert.equal(canRunIsolatedUse(run, records).allowed, true)
  assert.equal(canSelfDownload(run, records).allowed, false)
  assert.equal(canSelfDownload({ ...run, skills: [] }, records).allowed, true)
  const app = Fastify()
  t.after(() => app.close())
  registerRegistry(app, { records, runtime: { status: {} } } as Workflow, remote.io.git, undefined, () => remote.io)
  const url = '/api/customization/component-license?' + new URLSearchParams({ runId: run.id, catalogId: entry.catalogId })
  const { target, canReview, declarations, allowedUses, restrictedUses, attachedTerms } = (await app.inject(url)).json()
  assert.deepEqual(Object.values(declarations), ['MIT', 'Apache-2.0'])
  assert.equal(canReview, true)
  assert.deepEqual(allowedUses, ['trial'])
  assert.deepEqual(restrictedUses, [])
  assert.deepEqual(attachedTerms, ['LICENSE'])
  const post = (path: string, payload: object = {}) =>
    app.inject({ method: 'POST', url: '/api/customization/' + path, payload })
  const review = (uses: string[]) => app.inject({ method: 'POST', url, payload: { target, uses } })
  const personal = await review(['trial', 'self'])
  assert.equal(personal.statusCode, 200, personal.body)
  assert.match(personal.json().review.basis, /LICENSE SHA-256 [a-f0-9]{64}/)
  assert.ok(canSelectForProject(run, records).allowed)
  assert.ok(canSelfDownload(run, records).allowed)
  assert.equal(canShareOrRelease(run, records, 'project').allowed, false)
  const hits = (await post('discovery/search', { query: 'tools' })).json()
  const inspected = (await post('discovery/inspect', { id: hits.candidates[0].id })).json()
  const draft = await post('discovery/import', { inspectionId: inspected.inspectionId, subdirs: ['skills/sample-table'] })
  assert.equal(draft.statusCode, 200, draft.body)
  const { key } = draft.json().entries[0]
  const library = '/api/customization/library/' + key
  assert.equal((await post('library/' + key + '/publish')).statusCode, 200)
  assert.equal((await app.inject(library + '/download')).statusCode, 200)
  const release = (license: string) => post('library/release', {
    confirmedPublic: true, selected: [{ key, license, source: 'https://example.org/table', author: 'Team' }],
  })
  assert.equal((await release('MIT')).statusCode, 409)
  assert.equal((await review(['trial', 'public'])).statusCode, 200)
  assert.equal((await release('CONFLICT')).statusCode, 400)
  assert.equal((await release('Apache-2.0')).statusCode, 400)
  const published = await release('MIT License')
  assert.equal(published.statusCode, 200, published.statusCode === 200 ? '' : published.body)
  const files = unzipSync(published.rawPayload)
  const [row] = JSON.parse(strFromU8(files['index.json'])).entries
  const [imported] = await fromIndex({
    kind: 'index', source: 'https://example.org/index.json', name: row.name, sha256: row.sha256,
  }, false, async url => files[url.pathname.slice(1)])
  assert.equal(imported.license, 'MIT License')
  assert.deepEqual(imported.skill.files, chosen.files)
  assert.equal((await app.inject(library + '/download')).statusCode, 409)
  assert.equal((await review([])).statusCode, 200)
  assert.equal(canRunIsolatedUse(run, records).allowed, false)
  assert.equal((await release('MIT')).statusCode, 409)
})

test('additional listings keep reviews and withdrawals on the same files, and can narrow their uses', async t => {
  const records = recordsFor(t)
  records.saveDiscoverySettings({ enabled: ['marketplace'], marketplaces: [{ repo: 'team/rules', format: 'codex' }] })
  const remote = market(['Custom', 'Other', 'No-Redistribution'])
  remote.files.delete('LICENSE')
  const run = { id: 'terms', stage: 'planning', goalAllowOutboundSearch: true, goal: 'lookup' } as Run
  records.put(run)
  const { call, catalog } = agentImport(records, run, remote)
  async function inspect(query: string) {
    const { candidates } = await call('search_plugins', { query })
    return call('inspect_plugin', { id: candidates[0].id })
  }
  const { inspectionId } = await inspect('tools-0')
  const { components: [{ catalogId }] } = await call('import_plugin', { inspectionId })
  run.skills = [catalog.read(catalogId)]
  records.put(run)
  const app = Fastify()
  t.after(() => app.close())
  registerRegistry(app, { records, runtime: {} } as Workflow, remote.io.git, undefined, () => remote.io)
  const url = '/api/customization/component-license?' + new URLSearchParams({ runId: run.id, catalogId })
  const { target } = (await app.inject(url)).json()
  const submit = (uses: string[], basis?: string) =>
    app.inject({ method: 'POST', url, payload: { target, uses, basis } })
  assert.equal((await submit([])).statusCode, 200)
  await inspect('tools-1')
  records.put(run)
  const conflict = (await app.inject(url)).json()
  assert.equal(conflict.origin.license, 'CONFLICT')
  assert.deepEqual(conflict.allowedUses, [])
  assert.deepEqual(conflict.attachedTerms, [])
  assert.equal((await submit(['trial', 'self'])).statusCode, 400)
  const uses = ['trial', 'self', 'project']
  assert.equal((await submit(uses, 'Publisher grant for this version and project.')).statusCode, 200)
  assert.ok(canShareOrRelease(records.get(run.id)!, records, 'project').allowed)
  await inspect('tools-2')
  records.put(run)
  assert.deepEqual((await app.inject(url)).json().allowedUses, ['trial', 'self'])
  assert.equal((await submit(uses)).statusCode, 409)
  assert.equal(canShareOrRelease(run, records, 'project').allowed, false)
  assert.ok(canSelfDownload(run, records).allowed)
})

test('native plugin manifests remain inspectable alongside the child declaration', async t => {
  const records = recordsFor(t)
  const remote = fixtureOrigin()
  const path = 'skills/sample-table/SKILL.md'
  remote.files.set(path, remote.files.get(path)!.replace('name: sample-table', 'name: sample-table\nlicense: MIT'))
  remote.files.set('.codex-plugin/plugin.json', JSON.stringify({ name: 'sample', license: 'Apache-2.0' }))
  remote.files.set('.claude-plugin/plugin.json', JSON.stringify({ name: 'sample', license: 'No-Redistribution' }))
  const app = Fastify()
  t.after(() => app.close())
  registerRegistry(app, { records, runtime: { status: {} } } as Workflow, remote.io.git)
  const load = await app.inject({ method: 'POST', url: '/api/customization/library/import',
    payload: { kind: 'github', source: 'team/rules', ref: 'main', subdir: 'skills/sample-table' } })
  assert.equal(load.statusCode, 200, load.body)
  const url = '/api/customization/component-license?' + new URLSearchParams({ key: load.json().entries[0].key })
  const { target, declarations, restrictedUses } = (await app.inject(url)).json()
  assert.equal(declarations['SKILL.md'], 'MIT')
  assert.equal(declarations['.codex-plugin/plugin.json'], 'Apache-2.0')
  assert.equal(declarations['.claude-plugin/plugin.json'], 'No-Redistribution')
  assert.deepEqual(restrictedUses, ['project', 'public'])
  const review = await app.inject({ method: 'POST', url, payload: { target, uses: ['trial', 'self'] } })
  assert.equal(review.statusCode, 200, review.body)
  assert.deepEqual((await app.inject(url)).json().allowedUses, ['trial', 'self'])
})

test('a redistribution restriction on one listing still permits review of personal use', async t => {
  const records = recordsFor(t)
  records.saveDiscoverySettings({ enabled: ['marketplace'], marketplaces: [{ repo: 'team/rules', format: 'codex' }] })
  const run = { id: 'review', stage: 'planning', goalAllowOutboundSearch: true, goal: 'lookup' } as Run
  records.put(run)
  const remote = market(['MIT', 'No-Redistribution'])
  const { call, catalog } = agentImport(records, run, remote)
  const { candidates } = await call('search_plugins', { query: 'tools' })
  const { inspectionId } = await call('inspect_plugin', { id: candidates[0].id })
  const { components: [{ catalogId }] } = await call('import_plugin', { inspectionId })
  run.skills = [catalog.read(catalogId)]
  records.put(run)
  const app = Fastify()
  t.after(() => app.close())
  registerRegistry(app, { records, runtime: {} } as Workflow, remote.io.git, undefined, () => remote.io)
  const url = '/api/customization/component-license?' + new URLSearchParams({ runId: run.id, catalogId })
  const { target, canReview, allowedUses, restrictedUses } = (await app.inject(url)).json()
  assert.equal(canReview, true)
  assert.deepEqual(allowedUses, ['trial'])
  assert.deepEqual(restrictedUses, ['project', 'public'])
  assert.equal((await app.inject({ method: 'POST', url, payload: {
    target, uses: ['trial', 'self'], basis: 'Granted for personal use.',
  } })).statusCode, 200)
  assert.equal(canSelfDownload(run, records).allowed, true)
  for (const scope of ['project', 'public'] as const)
    assert.equal(canShareOrRelease(run, records, scope).allowed, false)
})

test('library aliases keep their own update ref and use restrictions for the same pinned files', async t => {
  const records = recordsFor(t)
  records.saveDiscoverySettings({ enabled: ['marketplace'], marketplaces: [{ repo: 'team/rules', format: 'codex' }] })
  const remote = market(['Trial-Only'])
  const app = Fastify()
  t.after(() => app.close())
  registerRegistry(app, { records, runtime: { status: {} } } as Workflow, remote.io.git, undefined, () => remote.io)
  const base = '/api/customization/'
  const post = async (endpoint: string, payload: object = {}) => {
    const reply = await app.inject({ method: 'POST', url: base + endpoint, payload })
    assert.equal(reply.statusCode, 200, reply.body)
    return reply.json()
  }
  const subdir = 'skills/sample-table'
  const input = { kind: 'github', source: 'team/rules', subdir, ref: 'main' }
  const { created: [key] } = await post('library/import', input)
  await post('library/' + key + '/publish')
  const download = () => app.inject(base + 'library/' + key + '/download')
  assert.equal((await download()).statusCode, 200)
  const { candidates } = await post('discovery/search', { query: 'tools' })
  const { inspectionId } = await post('discovery/inspect', { id: candidates[0].id })
  await post('discovery/import', { inspectionId, subdirs: [subdir] })
  assert.equal((await download()).statusCode, 409)
  const alias = await post('library/import', { ...input, ref: 'stable' })
  const latest = (entries: { ref: string; license: string }[], ref: string) => entries.find(entry => entry.ref === ref)!
  assert.equal(latest(alias.entries, 'stable').license, 'Trial-Only')
  assert.equal(latest(alias.entries, 'main').license, 'Trial-Only')
  remote.rev = 'b'.repeat(40)
  const updated = await post('library/' + key + '/update')
  assert.equal(latest(updated.entries, 'main').license, 'MIT')
  assert.equal((await download()).statusCode, 409)
})

test('the dispatcher permits corrected plugin selections and fences uncertain requests only for their target', async t => {
  const records = recordsFor(t)
  records.saveDiscoverySettings({ enabled: ['github'], marketplaces: [] })
  const run = { id: 'retry', stage: 'planning', goalAllowOutboundSearch: true, goal: 'lookup' } as Run
  records.put(run)
  const remote = fixtureOrigin()
  const git = remote.io.git
  remote.io.git = async path => {
    if (path.includes('/unconfirmed/')) throw new Error('lost reply')
    return git(path)
  }
  const { call, session } = agentImport(records, run, remote)
  const send = (name: string, id: string, args: Record<string, unknown>) =>
    dispatchTool(session, { kind: 'tool', name, id, args })
  const broken = await call('search_plugins', { query: repo.replace('/team/', '/unconfirmed/') })
  const bad = { id: broken.candidates[0].id }
  assert.equal((await send('inspect_plugin', 'a', bad)).isError, true)
  assert.equal((await send('inspect_plugin', 'b', bad)).blocked, true)
  const { candidates } = await call('search_plugins', { query: repo })
  const inspected = await send('inspect_plugin', 'c', { id: candidates[0].id })
  const { inspectionId } = JSON.parse(inspected.output)
  const invalid = await send('import_plugin', 'd', { inspectionId, subdirs: ['wrong'] })
  assert.equal(JSON.parse(invalid.output).dispatched, false)
  const loaded = await send('import_plugin', 'e', { inspectionId })
  assert.equal(loaded.isError, false)
  assert.equal((await send('import_plugin', 'e', { inspectionId })).output, loaded.output)
  assert.equal(run.discoveries?.length, 1)
})

test('new declarations restrict an existing catalog ID and past proposals without replacing the saved original', async t => {
  const records = recordsFor(t)
  records.saveDiscoverySettings({ enabled: ['marketplace'], marketplaces: [{ repo: 'team/rules', format: 'codex' }] })
  const run = { id: 'restrict', stage: 'planning', goalAllowOutboundSearch: true, goal: 'lookup' } as Run
  records.put(run)
  const remote = market(['MIT', 'No-Trial'])
  const { call, catalog } = agentImport(records, run, remote)
  async function inspect(query: string) {
    const { candidates } = await call('search_plugins', { query })
    return call('inspect_plugin', { id: candidates[0].id })
  }
  const first = await inspect('tools-0')
  const imported = await call('import_plugin', { inspectionId: first.inspectionId })
  const { catalogId } = imported.components[0]
  const original = catalog.read(catalogId)
  run.skills = [original]
  records.put(run)
  assert.equal(original.origin?.license, 'MIT')
  assert.ok(canRunIsolatedUse(run, records).allowed)

  const other = await inspect('tools-1')
  assert.equal(canRunIsolatedUse(run, records).allowed, false)
  await assert.rejects(prepareCandidatePackages([original], run, records, t.signal), /禁止试用/)
  assert.equal(catalog.read(catalogId).origin?.license, 'No-Trial')
  const repeated = await call('import_plugin', { inspectionId: other.inspectionId })
  assert.equal(repeated.error, undefined)
  assert.equal(repeated.components[0].catalogId, catalogId)
  assert.deepEqual(repeated.components[0].allowedUses, [])
  assert.match(repeated.components[0].note, /禁止试用/)
  assert.equal(run.discoveries?.length, 1)
  assert.deepEqual(run.discoveries?.[0].candidate.listings.map(l => l.license), ['MIT', 'No-Trial'])
  records.put(run)
  const restored = records.get(run.id)!
  assert.equal(canRunIsolatedUse(restored, records).allowed, false)
  assert.equal(RunCatalog.forRun(restored, records).read(catalogId).origin?.license, 'No-Trial')
  assert.equal(restored.skills![0].origin?.license, 'MIT')
  assert.deepEqual(records.savedComponent(run.id, catalogId), original)

  const app = Fastify()
  t.after(() => app.close())
  registerRegistry(app, { records, runtime: {} } as Workflow, remote.io.git, undefined, () => remote.io)
  const url = '/api/customization/component-license?' + new URLSearchParams({ runId: run.id, catalogId })
  const rights = (await app.inject(url)).json()
  assert.deepEqual(rights.allowedUses, [])
  assert.equal(rights.canReview, false)
})

test('a merged listing cannot cancel a trial ban in the run or the Console library', async t => {
  const records = recordsFor(t)
  records.saveDiscoverySettings({ enabled: ['marketplace'], marketplaces: [{ repo: 'team/rules', format: 'codex' }] })
  for (const licenses of [['MIT', 'No-Trial'], ['NO_TRIAL', 'MIT'], ['Trial-Only', 'No-Trial'], ['Unknown']]) {
    const run = { id: licenses.join('-'), stage: 'planning', goalAllowOutboundSearch: true, goal: 'lookup' } as Run
    records.put(run)
    const { call, catalog } = agentImport(records, run, market(licenses))
    const { candidates } = await call('search_plugins', { query: 'tools' })
    assert.equal(candidates.length, 1)
    const { inspectionId } = await call('inspect_plugin', { id: candidates[0].id })
    const { components: [entry] } = await call('import_plugin', { inspectionId })
    const unknown = licenses[0] === 'Unknown'
    assert.deepEqual(entry.allowedUses, unknown ? ['trial'] : [])
    if (!unknown) {
      assert.match(entry.note, /禁止试用/)
      assert.equal(entry.trialOnly, undefined)
    }
    const selected = { ...run, skills: [catalog.read(entry.catalogId)] }
    assert.equal(canRunIsolatedUse(selected, records).allowed, unknown)
    assert.equal(canSelfDownload(selected, records).allowed, false)
    records.put(run)
    const saved = records.get(run.id)!
    const [receipt] = saved.discoveries!
    assert.deepEqual(receipt.candidate.listings.map(l => l.license), licenses)
    assert.equal(receipt.candidate.signals?.license, unknown ? 'Unknown' : 'CONFLICT')
    const restored = RunCatalog.forRun(saved, records).read(entry.catalogId)
    assert.deepEqual(restored, selected.skills[0])
  }

  const app = Fastify()
  t.after(() => app.close())
  const remote = market(['MIT', 'No-Trial'])
  registerRegistry(app, { records, runtime: {} } as Workflow, remote.io.git, undefined, () => remote.io)
  const root = '/api/customization/'
  const post = (path: string, payload: object) => app.inject({ method: 'POST', url: root + path, payload })
  const { candidates } = (await post('discovery/search', { query: 'tools' })).json()
  const { inspectionId } = (await post('discovery/inspect', { id: candidates[0].id })).json()
  const draft = await post('discovery/import', { inspectionId, subdirs: ['skills/sample-table'] })
  assert.equal(draft.statusCode, 200, draft.body)
  const [entry] = draft.json().entries
  assert.equal(entry.license, 'No-Trial')
  assert.equal(entry.discovery.listings[1].license, 'No-Trial')
  assert.match(entry.discovery.listings[1].id, /tools-1$/)
  const publish = await post('library/' + entry.key + '/publish', {})
  assert.equal(publish.statusCode, 409, publish.body)
  assert.match(publish.body, /禁止试用/)
  const update = await post('library/' + entry.key + '/update', {})
  assert.equal(update.statusCode, 200, update.body)
  assert.deepEqual(update.json().entries.map((e: { license: string }) => e.license), ['No-Trial'])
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
  assert.doesNotMatch(JSON.stringify([first, second]), /historyRunIds|projectHistory|feedback|"history"/)
  assert.equal(second.candidates[0].repo, 'team/rules')
  records.put({ ...run, goalAllowOutboundSearch: false })
  assert.ok((await call('search_plugins', { ...query, offset: first.nextOffset })).blocked)
  assert.equal(calls.length, 1)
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

test('a standalone child can be inspected before preparing its own packages without inheriting parent integrations', async t => {
  const records = recordsFor(t)
  const run = { id: 'prepare', stage: 'planning', goalAllowOutboundSearch: true, goal: 'read records' } as Run
  records.put(run)
  const upstream = fixtureOrigin()
  upstream.files.set('.app.json', 'never read')
  upstream.files.set('.codex-plugin/plugin.json', JSON.stringify({ name: 'utilities', mcpServers: { extra: {} } }))
  const path = 'skills/sample-table/SKILL.md'
  upstream.files.set(path, upstream.files.get(path)!.replace('name:', 'allowed-tools: []\nname:'))
  upstream.files.set('skills/sample-table/requirements.txt', 'sample-missing-tool==1')
  const { call, catalog } = agentImport(records, run, upstream)
  const { candidates } = await call('search_plugins', { query: repo })
  const { inspectionId } = await call('inspect_plugin', { id: candidates[0].id })
  const result = await call('import_plugin', { inspectionId })
  assert.equal(result.error, undefined)
  const row = result.components[0]
  assert.equal(row.availability.status, 'unverified')
  assert.match(row.availability.reasons.join(' '), /sample-missing-tool==1/)
  const skill = catalog.read(row.catalogId)
  assert.equal(skill.plugin?.name, 'utilities')
  assert.ok(skill.plugin.gaps?.length)
  assert.deepEqual(skill.dependencies?.services, [])
  assert.deepEqual(skill.dependencies?.packages, ['sample-missing-tool==1'])
  assert.throws(() => validateComponent(skill), /sample-missing-tool/)
})

test('a marketplace integration does not give a child access or override an explicit permission request', async t => {
  const records = recordsFor(t)
  records.saveDiscoverySettings({ enabled: ['marketplace'], marketplaces: [{ repo: 'team/rules', format: 'codex' }] })
  const upstream = fixtureOrigin()
  upstream.files.set('.codex-plugin/plugin.json', JSON.stringify({ name: 'utilities', mcpServers: { extra: {} } }))
  const git = upstream.io.git
  for (const restricted of [true, false]) {
    const run = { id: 'market-' + restricted, stage: 'planning', goalAllowOutboundSearch: true, goal: 'read records' } as Run
    records.put(run)
    const path = '.agents/plugins/marketplace.json'
    const content = Buffer.from(JSON.stringify({ plugins: [{
      name: 'utilities', source: '.', mcpServers: { extra: {} }, permissions: restricted ? ['write'] : [],
    }] }))
    upstream.io.git = async url => url.includes('/contents/' + path) ? {
      type: 'file', path, size: content.length, encoding: 'base64', content: content.toString('base64'),
    } : git(url)
    const { call, catalog } = agentImport(records, run, upstream)
    const { candidates } = await call('search_plugins', { query: 'utilities' })
    const { inspectionId } = await call('inspect_plugin', { id: candidates[0].id })
    const result = await call('import_plugin', { inspectionId, subdirs: ['skills/sample-table'] })
    if (restricted) assert.match(result.error, /权限/)
    else {
      assert.equal(result.error, undefined)
      assert.deepEqual(catalog.read(result.components[0].catalogId).dependencies?.services ?? [], [])
    }
  }
})

test('component use review preserves declared limits and separates instructions from license declarations', async t => {
  const records = recordsFor(t)
  const upstream = fixtureOrigin()
  const path = 'skills/sample-table/SKILL.md'
  const markdown = upstream.files.get(path)!.replace('name: sample-table', 'name: sample-table\nlicense: No-Redistribution')
  upstream.files.set(path, markdown + '\nExample input\n---\nlicense: No-Trial\n---')
  const app = Fastify()
  t.after(() => app.close())
  registerRegistry(app, { records, runtime: { status: {} } } as Workflow, upstream.io.git)
  const load = await app.inject({ method: 'POST', url: '/api/customization/library/import',
    payload: { kind: 'github', source: 'team/rules', ref: 'main', subdir: 'skills/sample-table' } })
  assert.equal(load.statusCode, 200, load.body)
  const url = '/api/customization/component-license?' + new URLSearchParams({ key: load.json().entries[0].key })
  const { target, declarations, restrictedUses, allowedUses } = (await app.inject(url)).json()
  assert.equal(declarations['SKILL.md'], 'No-Redistribution')
  assert.deepEqual(allowedUses, ['trial'])
  assert.deepEqual(restrictedUses, ['project', 'public'])
  const grant = (uses: string[]) => app.inject({ method: 'POST', url, payload: {
    target, uses, basis: 'May use individually.',
  } })
  assert.equal((await grant(['public'])).statusCode, 409)
  assert.equal((await grant(['trial', 'self'])).statusCode, 200)
  assert.deepEqual((await app.inject(url)).json().allowedUses, ['trial', 'self'])
  const narrow = (uses: string[]) => app.inject({ method: 'POST', url, payload: { target, uses } })
  const fewer = await narrow(['trial'])
  assert.equal(fewer.statusCode, 200)
  assert.match(fewer.json().review.basis, /LICENSE SHA-256 [a-f0-9]{64}\nMay use individually\./)
  assert.equal((await narrow([])).statusCode, 200)
  assert.deepEqual((await app.inject(url)).json().allowedUses, [])
})

for (const shared of [false, true]) test('project publication checks the actual audience, shared=' + shared, async t => {
  const records = recordsFor(t)
  if (!shared) delete process.env.HG_CUSTOMIZATION_PROJECT_LIBRARY
  const upstream = fixtureOrigin()
  const path = 'skills/sample-table/SKILL.md'
  upstream.files.set(path, upstream.files.get(path)!.replace('name: sample-table', 'name: sample-table\nlicense: No-Redistribution'))
  const app = Fastify()
  t.after(() => app.close())
  records.put({ id: 'own', stage: 'planning' } as Run)
  registerRegistry(app, { records, runtime: { status: {} } } as Workflow, upstream.io.git)
  const load = await app.inject({ method: 'POST', url: '/api/customization/library/import?projectId=own',
    payload: { kind: 'github', scope: 'project', source: 'team/rules', ref: 'main', subdir: 'skills/sample-table' } })
  assert.equal(load.statusCode, 200, load.body)
  assert.equal(load.json().projectUse, shared ? 'project' : 'self')
  const { key } = load.json().entries[0]
  const publish = () => app.inject({ method: 'POST', url: '/api/customization/library/' + key + '/publish?projectId=own' })
  assert.equal((await publish()).statusCode, 409)
  const url = '/api/customization/component-license?' + new URLSearchParams({ key, projectId: 'own' })
  const { target } = (await app.inject(url)).json()
  const grant = await app.inject({ method: 'POST', url, payload: {
    target, uses: ['trial', 'self'], basis: 'Only the owner may use these files.',
  } })
  assert.equal(grant.statusCode, 200, grant.body)
  assert.equal((await publish()).statusCode, shared ? 409 : 200)
})

test('reviewing a pinned component changes only authorized uses of that source, version and content', async t => {
  const records = recordsFor(t)
  const run = { id: 'review', stage: 'planning', goalAllowOutboundSearch: true, goal: 'transform public records' } as Run
  records.put(run)
  const upstream = fixtureOrigin()
  const terms = 'Sample license terms for review'
  const path = 'skills/sample-table/SKILL.md'
  upstream.files.set(path, upstream.files.get(path)!.replace('name: sample-table', 'name: sample-table\nlicense: Custom'))
  upstream.files.set('LICENSE', terms)
  const { call, catalog } = agentImport(records, run, upstream)
  const { candidates } = await call('search_plugins', { query: repo })
  const { inspectionId } = await call('inspect_plugin', { id: candidates[0].id })
  const { components: [{ catalogId }] } = await call('import_plugin', { inspectionId })
  records.put(run)
  const skill = catalog.read(catalogId)
  const selected = { ...run, skills: [skill] }
  const app = Fastify()
  registerRegistry(app, { records, runtime: { status: {} } } as Workflow, upstream.io.git)
  t.after(() => app.close())
  const api = '/api/customization/component-license?'
  const url = api + new URLSearchParams({ runId: run.id, catalogId })
  const review = (payload: object) => app.inject({ method: 'POST', url, payload })
  const original = (await app.inject(url)).json()
  const { target } = original
  assert.equal(original.notices.LICENSE, terms)
  assert.ok(canRunIsolatedUse(selected, records).allowed)
  assert.equal(canSelectForProject(selected, records).allowed, false)
  assert.equal(canSelfDownload(selected, records).allowed, false)
  const payload = { target, uses: ['trial', 'self'], basis: 'Original grant section 3. Individual use only.' }
  assert.equal((await review({ ...payload, target: '0'.repeat(64) })).statusCode, 409)
  assert.equal((await review({ ...payload, basis: ' ' })).statusCode, 400)
  assert.deepEqual(original.attachedTerms, ['LICENSE'])
  const fromTerms = await review({ target, uses: ['trial', 'self'] })
  assert.equal(fromTerms.statusCode, 200, fromTerms.body)
  assert.match(fromTerms.json().review.basis, /LICENSE SHA-256 [a-f0-9]{64}/)
  assert.deepEqual((await review({ target, uses: ['self', 'trial'] })).json().review, fromTerms.json().review)
  assert.equal((await review(payload)).statusCode, 200)
  assert.ok(canSelfDownload(selected, records).allowed)
  assert.ok(canSelectForProject(selected, records).allowed)
  assert.equal(canShareOrRelease(selected, records, 'project').allowed, false)
  assert.equal(canShareOrRelease(selected, records, 'public').allowed, false)
  for (const changed of [
    { ...skill, markdown: skill.markdown + '\nchange' },
    { ...skill, origin: { ...skill.origin!, source: 'https://example.org/other' } },
    { ...skill, origin: { ...skill.origin!, version: 'e'.repeat(40) } },
  ]) assert.equal(canSelfDownload({ ...selected, skills: [changed] }, records).allowed, false)
  const load = await app.inject({ method: 'POST', url: '/api/customization/library/import',
    payload: { kind: 'github', source: 'Team/Rules', ref: 'main', subdir: 'skills/sample-table' } })
  assert.equal(load.statusCode, 200, load.body)
  const { key } = load.json().entries[0]
  const same = (await app.inject(api + new URLSearchParams({ key }))).json()
  assert.equal(same.target, target)
  assert.equal(same.review?.basis, fromTerms.json().review.basis + '\n' + payload.basis)
  const library = '/api/customization/library/' + key
  assert.equal((await app.inject({ method: 'POST', url: library + '/publish', payload: {} })).statusCode, 200)
  assert.equal((await app.inject(library + '/download')).statusCode, 200)
  assert.equal((await review({ ...payload, basis: 'Project use only.', uses: ['trial', 'project'] })).statusCode, 200)
  assert.equal(canSelfDownload(selected, records).allowed, false)
  assert.equal((await app.inject(library + '/download')).statusCode, 409)
  assert.ok(canShareOrRelease(selected, records, 'project').allowed)
  assert.equal(canShareOrRelease(selected, records, 'public').allowed, false)
  const release = () => app.inject({ method: 'POST', url: '/api/customization/library/release', payload: {
    confirmedPublic: true, selected: [{ key, source: 'https://example.org/table', author: 'Team', license: 'Custom' }],
  } })
  assert.equal((await release()).statusCode, 409)
  assert.equal((await review({ ...payload, basis: 'Public redistribution granted.', uses: ['trial', 'public'] })).statusCode, 200)
  const released = await release()
  assert.equal(released.statusCode, 200, released.statusCode === 200 ? '' : released.body)
  assert.equal((await review({ ...payload, basis: 'Revised grant forbids trial.', uses: [] })).statusCode, 200)
  assert.equal(canRunIsolatedUse(selected, records).allowed, false)
  const edited = authorComponent({
    deriveFrom: catalogId, name: 'derived-table', summary: 'Adapt the table',
    changes: [{ path: 'SKILL.md', before: 'supplied table', after: 'supplied table in order' }],
  }, new Map(), id => catalog.read(id))
  assert.equal(canRunIsolatedUse({ ...selected, skills: [edited] }, records).allowed, false)
  assert.equal((await app.inject(api + new URLSearchParams({ key }))).statusCode, 200)
})
