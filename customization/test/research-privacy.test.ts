import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { defaults, Discovery } from '../src/discovery.ts'
import { publicUrl } from '../src/research-client.ts'
import { checkPublicTerms, publicTerms, safeOutbound } from '../src/research-privacy.ts'
import { fixtureOrigin } from './discovery-fixture.ts'

function envWithSecret(t: TestContext) {
  const before = process.env
  process.env = {
    HG_CUSTOMIZATION_API_KEY: 'syntheticPlannerKey',
  }
  t.after(() => {
    process.env = before
  })
}

test('business words and ordinary topic phrases are never blocked by keyword heuristics', (t) => {
  envWithSecret(t)
  for (const query of [
    '标识符格式设计',
    '订单号格式设计',
    '工单号解析',
    '客户编号 Schema',
    '内部排序算法',
    '客户姓名脱敏规范',
    'intranet proxy architecture',
    'JWT refresh token rotation',
    'token: 512',
    'password: required',
  ]) {
    assert.deepEqual(checkPublicTerms(query), { terms: query })
    assert.equal(publicTerms(query), query)
    assert.equal(safeOutbound(query), true)
    assert.equal(publicUrl('https://docs.example.org/' + encodeURIComponent(query)).hostname, 'docs.example.org')
  }
  assert.equal(safeOutbound('<think>reasoning</think>'), true)
  assert.equal(safeOutbound('/tmp/out.csv'), true)
})

test('credentials, tokens, auth headers, control characters and malformed escapes are still strictly blocked', (t) => {
  envWithSecret(t)
  const forbidden = [
    'query syntheticPlannerKey',
    'Bearer abc123',
    'authorization: Bearer sk-1234567890abcdef',
    'api_key=sk-1234567890abcdef',
    'ＡＰＩ＿ＫＥＹ：sk-1234567890abcdef',
    'password=RealP@ssw0rd2026!',
    'token=ghp_1234567890abcdef1234567890',
    'sk-1234567890abcdef',
    'ghp_1234567890abcdef1234567890',
    'AKIAIOSFODNN7EXAMPLE',
    'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig',
    '-----BEGIN PRIVATE KEY-----',
    'https://user:pass@example.org/doc',
    'https://example.org/path',
    'line1\nline2',
    'hidden\u200bchar',
    'bad%ZZescape',
  ]
  for (const query of forbidden) {
    const result = checkPublicTerms(query)
    assert.ok('error' in result, query)
    assert.ok(!result.error.includes(query))
  }
  process.env.HG_CUSTOMIZATION_ACTOR_API_KEY = 'actorSecretValue99'
  assert.equal(publicTerms(' actorSecretValue99 '), '')
  assert.equal(safeOutbound('https://docs.example.org/' + encodeURIComponent(encodeURIComponent('actorSecretValue99'))), false)
  assert.throws(() => publicUrl('https://docs.example.org/?token=abc'))
  assert.throws(() => publicUrl('https://127.0.0.1/doc'))
  assert.throws(() => publicUrl('https://service.internal/doc'))
  assert.throws(() => publicUrl('http://docs.example.org/doc'))
  assert.throws(() => publicUrl('https://user:pass@docs.example.org/doc'))
})

test('plugin search checks current access before transmitting authorized terms', async (t) => {
  envWithSecret(t)
  const service = new Discovery()
  const remote = fixtureOrigin()
  let allowed = true
  const context = {
    settings: defaults,
    signal: t.signal,
    io: remote.io,
    checkOutbound: () => (allowed ? { allowed: true as const } : { allowed: false as const, reason: '已停用外发检索' }),
  }
  const search = (query: string) => service.search(context, query, ['skills-sh'])
  await assert.rejects(search('Bearer secret-token'), /阻止外发/)
  await assert.rejects(search('syntheticPlannerKey'), /阻止外发/)
  assert.equal(remote.calls.length, 0)
  await search('订单号格式设计')
  assert.equal(new URL(remote.calls[0]).searchParams.get('q'), '订单号格式设计')
  allowed = false
  await assert.rejects(search('订单号格式设计'), /已停用外发检索/)
  assert.equal(remote.calls.length, 1)
})
