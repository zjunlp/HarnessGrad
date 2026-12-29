import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Run } from '../contract.ts'
import { discoveryTools } from '../src/discovery-tools.ts'
import { Records } from '../src/records.ts'
import { RunCatalog } from '../src/run-catalog.ts'
import { stepItems } from '../src/step-items.ts'
import { fixtureOrigin } from './discovery-fixture.ts'

test('discovery steps link the actual listing, inspection and pinned import', async (t) => {
  const run: Run = {
    id: 'demo',
    title: 'demo',
    stage: 'planning',
    goal: '客户：hidden-3751', goalAllowOutboundSearch: true,
    reference: 'csv',
    materialGroups: [{
      id: 'development-inputs', label: 'Goal', purpose: 'development',
      mandatory: false, allowOutboundSearch: false, allowDistribution: false, caseCount: 0,
    }],
    activities: [],
    mode: 'offline',
    actor: 'fixture',
    planner: 'fixture',
    harnessVersion: 'fixture',
    createdAt: 0,
    updatedAt: 0,
  }
  const records = new Records(':memory:')
  t.after(() => records.close())
  records.put(run)
  const remote = fixtureOrigin()
  const tools = discoveryTools({
    run,
    records,
    catalog: new RunCatalog([], run.id, 'codex'),
    signal: t.signal,
    apiKey: 'fixture-key',
    transport: () => remote.io,
  })
  async function call(name: string, args: Record<string, unknown>) {
    const result = await tools.find((tool) => tool.name === name)!.execute(args)
    return { details: stepItems(name, args, result), result: result as Record<string, unknown> }
  }
  const blocked = await call('search_plugins', { query: 'csv', providers: ['skills-sh'] })
  assert.deepEqual(blocked.details, {})
  assert.equal(remote.calls.length, 0)
  run.materialGroups![0].allowOutboundSearch = true
  records.put(run)
  const { details, result } = await call('search_plugins', { query: 'csv', providers: ['skills-sh'] })
  assert.doesNotMatch(JSON.stringify(result), /https:|"url"/)
  assert.equal(details.query, 'csv')
  assert.equal(details.total, 1)
  const candidate = details.items![0]
  assert.equal(candidate.provider, 'skills-sh')
  assert.equal(candidate.url, 'https://skills.sh/team/rules/sample-table')
  const inspection = await call('inspect_plugin', { id: candidate.id })
  assert.equal(inspection.details.items?.[0].version, remote.rev)
  assert.equal(inspection.details.items?.[0].title, 'sample-table')
  assert.equal(inspection.details.items?.[0].url, candidate.url)
  const imported = await call('import_plugin', { inspectionId: inspection.result.inspectionId })
  assert.equal(imported.details.items?.[0].id, run.discoveries![0].catalogId)
  assert.equal(imported.details.items?.[0].version, remote.rev)
  assert.match(imported.details.items![0].url!, /^https:\/\/github.com\/team\/rules\/tree\//)
  const { catalogId, version, source } = run.discoveries![0]
  const ref = { catalogId, path: 'shared/private.csv' }
  const opened = stepItems('read_plugin_source', ref, {
    origin: { id: catalogId, version, source }, ref, text: 'private table',
  })
  const fetched = stepItems('fetch_plugin_source', {}, { catalogId, version, source, files: [ref] })
  for (const event of [opened, fetched]) {
    assert.equal(event.items?.[0]?.id, catalogId)
    assert.doesNotMatch(JSON.stringify(event), /private/)
  }
  assert.doesNotMatch(JSON.stringify(inspection.details), /inspectionId|inventory|table\.csv|hidden-3751/)
})

test('catalog lookups retain every safe result and no arbitrary query or file contents', () => {
  const entry = {
    name: 'csv-data',
    version: '1.0.0',
    id: 'bundle/csv-data@1.0.0',
    tags: ['csv'],
    description: 'CSV conversion '.repeat(50) + 'in Python',
    source: '/home/private/library',
  }
  const rows = Array(10).fill(entry)
  const details = stepItems('search_skills', { query: 'csv' }, rows)
  assert.equal(details.query, 'csv')
  assert.equal(details.total, 10)
  assert.equal(details.items?.length, rows.length)
  assert.deepEqual(details.items?.[0], {
    title: entry.name,
    summary: entry.description,
    id: entry.id,
    version: entry.version,
  })
  assert.equal(stepItems('search_skills', { query: 'csv private material' }, rows).query, undefined)
  const choice = { plugin: entry, components: [{ available: true }, { available: false }] }
  assert.equal(stepItems('list_plugins', {}, [choice]).items?.[0].summary, '可用组件 1/2')
  for (const name of ['inspect_skill', 'read_candidate', 'read_skill_file']) {
    const item = stepItems(
      name,
      { id: entry.id },
      { name: entry.name, origin: entry, path: 'private', markdown: 'private', content: 'private' },
    )
    assert.equal(item.items?.[0].id, entry.id)
    assert.doesNotMatch(JSON.stringify(item), /private/)
  }
})

test('no links with credentials, private locations, untrusted schemes, or sensitive descriptions', () => {
  for (const url of [
    'http://example.org',
    'file:///tmp/origin',
    'https://localhost/test',
    'https://127.0.0.1',
    'https://a:b@example.org',
    'https://example.org?token=abc',
    'https://example.org/fixture-key',
  ]) {
    const candidates = [
      { name: 'CSV', url, description: 'Authorization: Bearer secret-token-123456' },
      { name: 'fixture-key' },
      { name: 'b'.repeat(1024) + ' token=sk_live_abc123def456' },
      { name: 'sk-live-secret1234567890' },
      { name: 'private', error: 'failed' },
    ]
    const result = stepItems('search_plugins', { query: 'password=fixture-key' }, { candidates }, 'fixture-key')
    assert.deepEqual(result, { total: 5, items: [{ title: 'CSV' }] })
  }
})

test('knowledge, method and project history steps retain only anonymous version references', () => {
  const id = 'df1b5e43-93bf-4b08-8f5f-73e5b2694c24'
  const row = {
    id,
    version: 3,
    kind: 'method',
    query: 'hidden',
    title: 'hidden',
    script: 'hidden',
    body: 'hidden',
    basis: 'hidden',
    stdout: 'hidden',
    trial: 'hidden',
    expected: 'hidden',
  }
  const items = [{ title: '方法', id, version: '3' }]
  assert.deepEqual(stepItems('search_knowledge', row, { items: [row] }), { total: 1, items })
  for (const name of ['save_knowledge', 'read_knowledge', 'revise_knowledge', 'delete_knowledge'])
    assert.deepEqual(stepItems(name, row, row), { items })
  for (const name of ['test_method', 'apply_method']) {
    assert.deepEqual(stepItems(name, row, { ...row, ok: true }), { items })
    assert.deepEqual(stepItems(name, row, { ...row, ok: false }), {})
  }
  assert.deepEqual(stepItems('cite_knowledge', row, { id, version: 3, result: 'referenced' }), {
    items: [{ title: '知识条目', id, version: '3' }],
  })
  assert.deepEqual(stepItems('recall_project', row, { records: [{ ...row, runId: id }] }), {
    total: 1,
    items: [{ title: '历史运行', id }],
  })
  assert.deepEqual(stepItems('read_knowledge', row, { error: 'hidden' }), {})
  assert.deepEqual(stepItems('read_knowledge', row, { ...row, id: 'hidden' }), {})
  assert.deepEqual(stepItems('unknown', row, row), {})
})
