import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { strToU8, zipSync } from 'fflate'
import type { ResearchEvidence, Run } from '../contract.ts'
import { acceptanceChecks } from '../src/acceptance-checks.ts'
import { canReadResearch } from '../src/public-research.ts'
import { discoveryTools } from '../src/discovery-tools.ts'
import { originalTool } from '../src/original-tool.ts'
import { Registry } from '../src/registry-store.ts'
import { importSkills } from '../src/registry-source.ts'
import { Records } from '../src/records.ts'
import { researchSession } from '../src/research.ts'
import { RunCatalog } from '../src/run-catalog.ts'
import { fixtureOrigin } from './discovery-fixture.ts'

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'hg-originals-'))
  const env = process.env
  process.env = { ...env, HG_CUSTOMIZATION_DIR: dir, HG_CUSTOMIZATION_PROJECT_LIBRARY: join(dir, 'project'),
    HG_CUSTOMIZATION_RESEARCH: 'on' }
  const records = new Records(join(dir, 'runs.db'))
  t.after(() => {
    records.close()
    process.env = env
    rmSync(dir, { force: true, recursive: true })
  })
  const run = { id: 'offline', stage: 'planning', goalAllowOutboundSearch: true, goal: 'lookup' } as Run
  records.put(run)
  const remote = fixtureOrigin()
  remote.files.set('README.md', 'Tables and rates')
  remote.files.set('shared/rates.csv', 'k,rate\nA,42\n')
  remote.files.set('shared/LICENSE', 'Additional data license')
  remote.files.set('skills/sample-table/tests/golden.md', 'Expected 42.')
  remote.files.set('other-tables/extra.csv', 'B,17')
  remote.files.set('shared/renamed.csv', '\x7fELFfake')
  remote.files.set('.env', 'NEVER')
  const catalog = RunCatalog.forRun(run, records)
  const tools = discoveryTools({ run, records, catalog, apiKey: 'fixture-key', transport: () => remote.io, signal: t.signal })
  tools.push(originalTool(catalog, 'fixture-key'))
  const call = async (name: string, args: Record<string, unknown>) =>
    await tools.find(tool => tool.name === name)!.execute(args) as any
  const inspect = async () => {
    const result = await call('search_plugins', { query: 'table', providers: ['skills-sh'] })
    return call('inspect_plugin', { id: result.candidates[0].id })
  }
  return { remote, catalog, inspect, call, run, records, dir }
}

test('one pinned source supplies installed, archived and shared bytes across a disconnected restart', async t => {
  const { remote, catalog, inspect, call, run, records } = fixture(t)
  const { inspectionId, components, commit } = await inspect()
  const shared = 'shared/rates.csv'
  const other = 'other-tables/extra.csv'
  assert.equal(commit, remote.rev)
  assert.equal(components[0].inventory.related.find((f: any) => f.path === shared).sha256, undefined)
  const result = await call('import_plugin', { inspectionId })
  assert.equal(result.error, undefined)
  const [{ catalogId, inventory }] = result.components
  assert.equal(inventory.phase, 'imported')
  assert.equal(inventory.related.find((f: any) => f.path === other).missing, true)
  assert.equal(inventory.related.find((f: any) => f.path === 'shared/renamed.csv').action, 'exclude')
  const skill = catalog.read(catalogId)
  assert.deepEqual(Object.keys(skill.files!).sort(), ['LICENSE', 'references/table.csv'])
  const listed = catalog.originals(catalogId)
  assert.equal(listed.files.find(f => f.target === 'LICENSE')?.path, 'LICENSE')
  assert.ok(!listed.files.some(f => f.path.includes('skills/other')))
  assert.throws(() => catalog.original({ catalogId, path: '.env' }))
  const ref = { catalogId, path: shared }
  const doc = await call('read_plugin_source', ref)
  assert.equal(doc.text, remote.files.get(shared))
  assert.equal(doc.origin.version, commit)
  assert.equal(doc.separateTerms, true)
  assert.deepEqual(doc.notices.map((f: any) => f.path), ['shared/LICENSE'])
  const calls = remote.calls.length
  const bad = await call('fetch_plugin_source', { catalogId, paths: ['unlisted.csv'] })
  assert.ok(bad.error)
  const pin = run.discoveries![0].candidate.source
  assert.equal(pin.kind, 'github')
  pin.repo = 'other/repo'
  assert.match((await call('fetch_plugin_source', { catalogId, paths: [other] })).error, /核对/)
  pin.repo = 'team/rules'
  assert.equal(remote.calls.length, calls)
  remote.rev = 'b'.repeat(40)
  const args = { catalogId, paths: [other] }
  assert.match((await call('fetch_plugin_source', args)).error, /已更改/)
  assert.throws(() => catalog.original({ catalogId, path: other }))
  remote.rev = commit
  const extra = await call('fetch_plugin_source', args)
  assert.equal(extra.error, undefined)
  assert.ok(extra.files[0].sha256)
  assert.equal(remote.calls.some(p => p.endsWith('/commits/' + commit)), true)
  records.put(run)
  records.saveDiscoverySettings({ enabled: [], marketplaces: [] })
  const restored = RunCatalog.forRun(records.get(run.id)!, records)
  assert.equal(restored.original(ref).sha256, doc.sha256)
  for (const path of [shared, other, 'README.md', 'skills/sample-table/tests/golden.md', 'LICENSE'])
    assert.equal(restored.original({ catalogId, path }).bytes.toString(), remote.files.get(path))
  const evidence: ResearchEvidence[] = []
  const session = researchSession({ actor: 'planner', runId: run.id, evidence, sources: [], onActivity() {}, onSource() {},
    originalReader: restored, signal: t.signal })
  t.after(() => session.close())
  const analysis = session.tools.find(tool => tool.name === 'analyze_python')!
  const code = "print(workspace['shared/rates.csv'].decode().strip())"
  const output = await analysis.execute({ code, pluginFiles: [ref], saveAs: 'rates.csv' }) as any
  assert.match(JSON.stringify(output), /A,42/)
  assert.deepEqual(evidence[0].pluginFiles, [{ ...ref, sha256: doc.sha256 }])
  const derived = await analysis.execute({ code: "print(len(workspace['rates.csv']))", fileIds: [output.file.id] }) as any
  assert.equal(derived.error, undefined)
  assert.deepEqual(evidence[1].pluginFiles, evidence[0].pluginFiles)
  const canRead = canReadResearch(run, records)
  assert.ok(canRead(evidence[1]))
  run.discoveries![0].trialOnly = true
  records.put(run)
  assert.equal(canRead(evidence[1]), false)
  const denied = await analysis.execute({ code, pluginFiles: [ref, ref] }) as any
  assert.match(denied.error, /原件/)
})

test('reviewers can open an archived example independently of the author', async t => {
  const { catalog, inspect, call, run, records, remote } = fixture(t)
  const { inspectionId } = await inspect()
  const [{ catalogId }] = (await call('import_plugin', { inspectionId })).components
  const tools = acceptanceChecks({
    run, records, catalog, log() {},
    request: { signal: t.signal, model: { apiKey: 'fixture-key', model: 'offline', baseUrl: '' } },
    space: { id: 'review', startedAt: 0, updatedAt: 0, candidate: 0, status: 'running',
      notes: [], cases: [], conditions: [], proofs: [] },
  })
  const path = 'skills/sample-table/tests/golden.md'
  const reviewer = tools.find(tool => tool.name === 'inspect_component')!
  const value = await reviewer.execute({ catalogId, path }) as any
  assert.equal(value.text, remote.files.get(path))
  assert.equal(value.proof.authorActivity, undefined)
  assert.equal(value.sha256, catalog.original({ catalogId, path }).sha256)
  assert.equal(run.steps?.length ?? 0, 0)
})

for (const mode of ['missing', 'truncated', 'quota']) {
  test('preview keeps the pinned listing when automatic import is unavailable: ' + mode, async t => {
    const { remote, inspect, call } = fixture(t)
    if (mode === 'missing') remote.files.delete('skills/sample-table/SKILL.md')
    else if (mode === 'truncated') {
      const git = remote.io.git
      remote.io.git = async p => ({ ...await git(p), truncated: true })
    } else process.env.HG_CUSTOMIZATION_IMPORT_BYTES = '10'
    const view = await inspect()
    assert.equal(view.commit, remote.rev)
    assert.match(view.rawBase, new RegExp(remote.rev + '/$'))
    assert.match(view.next, /download_source/)
    if (mode === 'quota') {
      assert.match(view.components[0].problem, /HG_CUSTOMIZATION_IMPORT_BYTES/)
      assert.ok(view.metadataOnly && view.sourceFiles.includes('README.md'))
      return
    }
    assert.equal(view.metadataOnly, true)
    assert.equal(Boolean(view.incomplete), mode === 'truncated')
    assert.ok(view.sourceFiles.includes('README.md'))
    assert.ok(!view.sourceFiles.includes('.env'))
    assert.ok((await call('import_plugin', { inspectionId: view.inspectionId })).error)
  })
}

test('obtaining some optional files preserves earlier bytes and the reasons for remaining gaps', async t => {
  const { remote, inspect, call, catalog } = fixture(t)
  process.env.HG_CUSTOMIZATION_IMPORT_BYTES = '2500'
  remote.files.set('shared/oversize.csv', 'x'.repeat(4000))
  const archived = 'skills/sample-table/tests/large.md'
  remote.files.set(archived, 'a'.repeat(4500))
  remote.files.set('shared/later.csv', 'k,rate\nZ,23\n')
  const { inspectionId } = await inspect()
  const result = await call('import_plugin', { inspectionId })
  assert.equal(result.error, undefined)
  const [{ catalogId }] = result.components
  const files = catalog.originals(catalogId).files
  const missing = files.find(f => f.path === 'shared/oversize.csv')!
  assert.equal(missing.missing, true)
  assert.match(missing.reason!, /HG_CUSTOMIZATION_IMPORT_BYTES/)
  assert.equal(missing.sha256, undefined)
  for (const path of ['shared/rates.csv', 'shared/later.csv'])
    assert.equal(catalog.original({ catalogId, path }).bytes.toString(), remote.files.get(path))
  assert.equal(files.find(f => f.path === archived)?.missing, true)
  process.env.HG_CUSTOMIZATION_IMPORT_BYTES = '7500'
  const extra = await call('fetch_plugin_source', { catalogId, paths: [archived] })
  assert.equal(extra.files[0].path, archived)
  assert.equal(catalog.original({ catalogId, path: archived }).bytes.toString(), remote.files.get(archived))
})

test('a required file exceeding the remaining budget is named and never fetched', async t => {
  const { remote, inspect, call } = fixture(t)
  process.env.HG_CUSTOMIZATION_IMPORT_BYTES = '2000'
  const target = 'skills/sample-table/references/table.csv'
  const git = remote.io.git
  let blob = ''
  remote.io.git = async path => {
    const data = await git(path)
    const row = data.tree?.find(file => file.path === target)
    if (row) {
      row.size = 1900
      blob = '/git/blobs/' + row.sha
    }
    return data
  }
  const view = await inspect()
  const result = await call('import_plugin', { inspectionId: view.inspectionId })
  assert.match(result.error, /references\/table\.csv.*HG_CUSTOMIZATION_IMPORT_BYTES/)
  assert.ok(blob && !remote.calls.some(path => path.endsWith(blob)))
  assert.ok(view.components[0].inventory.files.some((file: any) => file.path === 'references/table.csv'))
})

test('manual ZIP preserves private originals while project peers see only published files', async t => {
  const { remote, run, records, dir } = fixture(t)
  const zip = zipSync(Object.fromEntries([...remote.files].map(([path, value]) => [path, strToU8(value)])))
  const input = { source: Buffer.from(zip).toString('base64'), kind: 'zip' as const,
    scope: 'project' as const, subdir: 'skills/sample-table' }
  const items = await importSkills(input, '')
  const registry = new Registry(records)
  t.after(() => registry.close())
  const [draft] = registry.draft(input, items, run.id)
  assert.equal(registry.change(draft, 'published', run.id), true)
  const owner = RunCatalog.forRun(run, records)
  const catalogId = owner.entries().find(e => e.name === 'sample-table')!.id
  const ref = { catalogId, path: 'shared/rates.csv' }
  assert.equal(owner.original(ref).bytes.toString(), remote.files.get(ref.path))
  process.env.HG_CUSTOMIZATION_DIR = join(dir, 'peer')
  const peerRun = { ...run, projectId: run.id, id: 'peer' }
  const peerRecords = new Records(join(dir, 'peer.db'))
  t.after(() => peerRecords.close())
  peerRecords.put(peerRun)
  const peer = RunCatalog.forRun(peerRun, peerRecords)
  assert.equal(peer.original({ catalogId, path: 'LICENSE' }).bytes.toString(), remote.files.get('LICENSE'))
  assert.throws(() => peer.original(ref))
  assert.equal(peer.originals(catalogId).scope, 'installed')
  assert.equal(peer.originals(catalogId).files.some(f => f.path === ref.path), false)
  process.env.HG_CUSTOMIZATION_DIR = dir
  assert.equal(registry.change(draft, 'withdrawn', run.id), true)
  assert.throws(() => owner.original(ref))
})
