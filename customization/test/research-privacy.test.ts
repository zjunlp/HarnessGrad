import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import type { Run } from '../contract.ts'
import { outboundAuthorizedContext } from '../src/controls.ts'
import { defaultOutboundPolicy } from '../src/material-groups.ts'
import { defaults, Discovery } from '../src/discovery.ts'
import { publicUrl } from '../src/research-client.ts'
import { protectedContent } from '../src/planner-data.ts'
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

test('isolated research uses the submitted trial and rechecks each direct supplier independently', () => {
  const upstream: Run = {
    id: 'supplier', title: 'test', goal: 'public topic', stage: 'ready', mode: 'offline',
    createdAt: 1, updatedAt: 1, activities: [], actor: 'fixture', planner: 'fixture', harnessVersion: 'fixture',
    goalAllowOutboundSearch: true,
    materialGroups: ['development-inputs', 'extra'].map(id => ({
      id, label: id, purpose: 'development',
      mandatory: true, caseCount: 1, allowOutboundSearch: true, allowDistribution: true,
    })),
  }
  const current: Run = {
    ...upstream, id: 'later', goal: 'private combined request', researchGoalRunId: upstream.id,
    trial: 'generated from private data', reference: 'submitted background',
    materialGroups: [
      ...upstream.materialGroups!.map(group => ({ ...group, sourceRunId: upstream.id })),
      { ...upstream.materialGroups![1], id: 'local' },
    ],
    developmentCases: ['local', 'extra'].map(groupId => ({
      id: groupId, groupId, case: { prompt: groupId, expected: 'fixture' },
    })),
  }
  let trial: string | undefined
  function view() {
    const result = outboundAuthorizedContext(current, {
      get: id => id === upstream.id ? upstream : undefined,
      requirements: () => ({ goal: current.goal, trial, reference: 'submitted background',
        materialGroups: current.developmentCases!.map(entry => ({
          id: entry.groupId, purpose: 'development', cases: [{ id: entry.id, ...entry.case }],
        })) }),
    }, {})
    assert.ok(result.allowed)
    return result
  }
  assert.equal(view().goal, upstream.goal)
  assert.equal(view().trial, undefined)
  trial = 'submitted trial'
  assert.equal(view().trial, trial)
  assert.deepEqual(view().cases.map(c => c.id).sort(), ['extra', 'local'])
  upstream.materialGroups![1].allowOutboundSearch = false
  assert.deepEqual(view().cases.map(c => c.id), ['local'])
  upstream.materialGroups![1].allowOutboundSearch = true
  upstream.outboundPolicy = { ...defaultOutboundPolicy({}), research: false }
  assert.deepEqual(view().cases.map(c => c.id), ['local'])
  upstream.outboundPolicy = defaultOutboundPolicy({})
  upstream.materialGroups![1].revokedAt = 10
  assert.deepEqual(view().cases.map(c => c.id), ['local'])
  assert.equal(view().reference, current.reference)
  upstream.outboundPolicy = { ...defaultOutboundPolicy({}), toolNetwork: false }
  assert.deepEqual(view(), { allowed: true, messages: [], cases: [
    { id: 'local', groupId: 'local', prompt: 'local', expected: 'fixture', scoring: { exact: false } },
  ] })
  upstream.outboundPolicy = defaultOutboundPolicy({})
  upstream.materialGroups![0].revokedAt = 11
  assert.equal(view().trial, undefined)
  assert.equal(view().goal, undefined)
  const mail = { text: 'public clue', state: 'received' as const, createdAt: 1, allowOutboundSearch: true }
  current.conversation = {
    revision: 2,
    messages: [
      { ...mail, id: 'local', runId: current.id },
      // Kept in the thread as history only. Only forwarded messages belong to this commission.
      { ...mail, id: 'prior', runId: upstream.id, state: 'answered', reply: 'acknowledged' },
      { ...mail, id: 'forwarded', runId: current.id, originRunId: upstream.id },
      { ...mail, id: 'missing', runId: current.id, originRunId: 'missing' },
    ],
  }
  assert.deepEqual(view().messages.map(m => m.id), ['local'])
  upstream.conversation = { revision: 1, messages: [{ ...mail, id: 'forwarded', runId: upstream.id }] }
  assert.deepEqual(view().messages.map(m => m.id), ['local', 'forwarded'])
  upstream.conversation.messages[0].withdrawnAt = 11
  assert.deepEqual(view().messages.map(m => m.id), ['local'])
  delete upstream.conversation.messages[0].withdrawnAt
  upstream.outboundPolicy.toolNetwork = false
  assert.deepEqual(view().messages.map(m => m.id), ['local'])
})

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
    'Basic responsibilities of the team',
    'Bearer authentication',
    'Use Bearer tokens for API auth',
    'token: 512',
    'password: required',
    'token = line.strip()',
    'password = hash_input[index]',
    'secret="sample label"',
    'api_key = data.get("column")',
    'p[i] = {} / 2',
    'ＣＳＶ／ＪＳＯＮ',
    'σ = 20% ± 0.5%',
    'C++ std::optional<T> [x, y]',
    String.raw`\frac{1}{2} x % y`,
  ]) {
    assert.deepEqual(checkPublicTerms(query), { terms: query })
    assert.equal(publicTerms(query), query)
    assert.equal(safeOutbound(query), true)
    assert.equal(publicUrl('https://docs.example.org/' + encodeURIComponent(query)).hostname, 'docs.example.org')
  }
  assert.equal(safeOutbound('<think>reasoning</think>'), true)
  assert.equal(safeOutbound('/tmp/out.csv'), true)
})

test('bearer prose is public, while actual credentials and explicit auth fields remain protected', t => {
  envWithSecret(t)
  for (const text of ['Bearer authentication', 'Use Bearer tokens for API auth', 'Bearer tokens', 'Bearer abc123'])
    assert.equal(protectedContent({ text }), undefined)
  for (const item of [
    'Bearer syntheticPlannerKey', 'Bearer sk-0123456789abcdef', 'Authorization: Bearer abc123',
    { 'Proxy-Authorization': 'Bearer abc123' }, { authorization: ['Bearer abc123'] },
    '{"Authorization":"Bearer abc123"}', 'https://docs.example.org?access_token=demo',
  ]) assert.equal(protectedContent(item), 'credential')
})

test('credentials, tokens, auth headers, control characters and unsafe URLs are still strictly blocked', (t) => {
  envWithSecret(t)
  const forbidden = [
    'query syntheticPlannerKey',
    'Authorization: Bearer abc123',
    'authorization: Bearer sk-1234567890abcdef',
    'api_key=sk-1234567890abcdef',
    'ＡＰＩ＿ＫＥＹ：sk-1234567890abcdef',
    'password=syntheticPlannerKey',
    'token=ghp_1234567890abcdef1234567890',
    'sk-1234567890abcdef',
    'ghp_1234567890abcdef1234567890',
    'AKIAIOSFODNN7EXAMPLE',
    'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig',
    '-----BEGIN PRIVATE KEY-----',
    'https://user:pass@example.org/doc',
    'Authorization: Basic abc',
    'Basic ' + btoa('reader:synthetic'),
    'https://example.org/path',
    'line1\nline2',
    'hidden\u200bchar',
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
  assert.throws(() => publicUrl('https://docs.example.org/bad%ZZescape'))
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
  await assert.rejects(search('Authorization: Bearer secret-token'), /阻止外发/)
  await assert.rejects(search('syntheticPlannerKey'), /阻止外发/)
  assert.equal(remote.calls.length, 0)
  await search('订单号格式设计')
  assert.equal(new URL(remote.calls[0]).searchParams.get('q'), '订单号格式设计')
  allowed = false
  await assert.rejects(search('订单号格式设计'), /已停用外发检索/)
  assert.equal(remote.calls.length, 1)
})
