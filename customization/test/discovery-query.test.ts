import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Run } from '../contract.ts'
import { matchSkills } from '../src/catalog.ts'
import { Discovery, defaults } from '../src/discovery.ts'
import { discoveryTools } from '../src/discovery-tools.ts'
import { Records } from '../src/records.ts'
import { RunCatalog } from '../src/run-catalog.ts'
import { fixtureOrigin } from './discovery-fixture.ts'

test('local searches retain kana, accented words, non-Latin scripts and mixed-language terms', () => {
  const entries = ['ひらがなを変換', 'ひとつ', 'ファイルの検索', 'Résumé', 'مستندات', 'ПОИСК', '데이터'].map(
    (description, i) => ({ name: 'demo-' + i, id: 'test/' + i, version: '1', description }),
  )
  for (const [i, query] of [
    'ひらがな',
    'ひとつ',
    'ﾌｧｲﾙ',
    're\u0301sume\u0301',
    'مستندات',
    'поиск',
    '데이터',
  ].entries())
    assert.deepEqual(matchSkills(query, entries), [entries[i]])
  assert.deepEqual(matchSkills('CSV変換', entries), [entries[0]])
})

test('a slash between terms needs an explicit destination, including when just one platform is enabled', async () => {
  const { io, calls } = fixtureOrigin()
  const ctx = { io, settings: defaults, signal: new AbortController().signal }
  const session = new Discovery()
  for (const query of ['team/rules', 'CSV/JSON', 'ＣＳＶ／ＪＳＯＮ', 'ひらがな/カタカナ']) {
    await assert.rejects(session.search(ctx, query), /斜杠/)
    await assert.rejects(session.search(ctx, query, ['github', 'skills-sh']), /斜杠/)
  }
  await assert.rejects(
    session.search({ ...ctx, settings: () => ({ ...defaults(), enabled: ['skills-sh'] }) }, 'team/rules'),
    /斜杠/,
  )
  for (const query of ['https://github.com/team/rules', 'team/rules.git', 'team/rules/tree/main']) {
    const direct = await session.search(ctx, query)
    assert.deepEqual(direct.providers, [{ provider: 'github', count: 1 }])
    await assert.rejects(session.search(ctx, query, ['skills-sh']), /GitHub/)
  }
  const result = await session.search(ctx, 'team/rules', ['github'])
  assert.deepEqual(result.candidates[0].source, { kind: 'github', repo: 'team/rules' })
  assert.deepEqual(calls, [])
  for (const query of ['CSV/JSON', 'ひらがな/カタカナ', 'a/b/c', 'T[K] = x % 2']) {
    const results = await session.search(ctx, query, ['skills-sh'])
    assert.deepEqual(results.providers, [{ provider: 'skills-sh', count: 1 }])
    const url = new URL(calls.at(-1)!)
    assert.equal(url.hostname, 'skills.sh')
    assert.equal(url.searchParams.get('q'), query)
  }
})

test('explicit platform choices do not bypass checks on credentials, paths or schemes', async () => {
  const { io, calls } = fixtureOrigin()
  const session = new Discovery()
  let allowed = true
  const ctx = {
    io,
    settings: defaults,
    signal: new AbortController().signal,
    checkOutbound: () => (allowed ? { allowed: true as const } : { allowed: false as const, reason: '已停用外发' }),
  }
  for (const query of [
    'Authorization: Bearer secret-token',
    'api_key=sk-0123456789abcdef/team',
    '/tmp/file',
    'team/../private',
    'file:///etc/passwd',
  ])
    await assert.rejects(session.search(ctx, query, ['skills-sh']), /公开关键词|阻止外发/)
  allowed = false
  await assert.rejects(session.search(ctx, 'team/rules', ['github']), /已停用外发/)
  assert.deepEqual(calls, [])
})

test('agent defaults cannot accidentally supply explicit consent to forward a bare repository name', async (t) => {
  const env = process.env
  process.env = { ...env, HG_CUSTOMIZATION_RESEARCH: 'on' }
  const records = new Records(':memory:')
  t.after(() => {
    records.close()
    process.env = env
  })
  records.saveDiscoverySettings({ enabled: ['skills-sh'], marketplaces: [] })
  const { io, calls } = fixtureOrigin()
  const tools = discoveryTools({
    run: { id: 'test', stage: 'planning', goalAllowOutboundSearch: true, goal: 'route tickets' } as Run,
    records,
    catalog: new RunCatalog([], 'test', 'codex'),
    signal: new AbortController().signal,
    apiKey: 'test',
    transport: () => io,
  })
  const search = tools.find((t) => t.name === 'search_plugins')!
  const result = await search.execute({ query: 'team/rules' })
  assert.match(JSON.stringify(result), /斜杠/)
  assert.deepEqual(calls, [])
  await search.execute({ query: 'CSV/JSON', providers: ['skills-sh'] })
  assert.equal(calls.length, 1)
  assert.equal(new URL(calls[0]).searchParams.get('q'), 'CSV/JSON')
})
