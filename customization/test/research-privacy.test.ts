import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { defaults, Discovery } from '../src/discovery.ts'
import { publicUrl } from '../src/research-client.ts'
import { checkPublicTerms, publicTerms, safeOutbound } from '../src/research-privacy.ts'
import { fixtureOrigin } from './discovery-fixture.ts'

const topic = '订单号格式设计'
function policy(t: TestContext, approved = '') {
  const before = process.env
  process.env = {
    HG_CUSTOMIZATION_RESEARCH_PUBLIC_TERMS: approved,
    HG_CUSTOMIZATION_API_KEY: 'syntheticPlannerKey',
  }
  t.after(() => {
    process.env = before
  })
}

test('a field label needs an exact operator-approved search phrase and never authorizes an address', (t) => {
  policy(t)
  assert.equal(publicTerms('标识符格式设计'), '标识符格式设计')
  assert.equal(publicTerms(topic), '')
  assert.match(JSON.stringify(checkPublicTerms(topic)), /移除字段名/)
  process.env.HG_CUSTOMIZATION_RESEARCH_PUBLIC_TERMS = topic + '，工单号解析\n客户编号 Schema'
  for (const query of [topic, '工单号解析', '客户编号 Schema']) {
    assert.deepEqual(checkPublicTerms(query), { terms: query })
    assert.equal(publicTerms(query), query)
    assert.equal(safeOutbound(query), false)
    const encoded = encodeURIComponent(encodeURIComponent(query))
    assert.throws(() => publicUrl('https://docs.example.org/' + encoded))
    assert.throws(() => publicUrl(encoded, new URL('https://docs.example.org/')))
  }
  for (const query of [
    '订单号',
    '订 单 号格式设计',
    '新' + topic,
    topic + '方案',
    '客户编号 schema',
    '客户编号  Schema',
    '客户编号+Schema',
  ])
    assert.equal(publicTerms(query), '')
})

test('exact topic approval cannot override explicit values, credentials, private inputs or blocked terms', (t) => {
  const forbidden = [
    '订单号 AB12345',
    '工单号００７',
    '客户编号：墨蓝',
    '手机号 138 9876 4321',
    '员工工号 457',
    '身份证 123456789012345678',
    '订单号 syntheticPlannerKey',
    '订单号 Bearer abc',
    '订单号 内部资料',
    '客户姓名张三',
    '订单号 设备密钥',
    '订单号 user%2540example.org',
    'https://example.org/' + topic,
  ]
  policy(t, [topic, ...forbidden].join(','))
  for (const query of forbidden) {
    const result = checkPublicTerms(query)
    assert.ok('error' in result)
    assert.ok(!result.error.includes(query))
  }
  assert.equal(publicTerms(topic, { trial: topic }), '')
  assert.equal(publicTerms(topic, { trial: '归档字段 订单号：格式，样例' }), '')
  assert.equal(publicTerms(topic, { example: { 工号: '设计' } }), '')
  assert.equal(publicTerms(topic), topic)
  process.env.HG_CUSTOMIZATION_ACTOR_API_KEY = topic
  assert.equal(publicTerms(' ' + topic + ' '), '')
  delete process.env.HG_CUSTOMIZATION_ACTOR_API_KEY
  process.env.HG_CUSTOMIZATION_RESEARCH_BLOCKLIST = '格-式'
  assert.equal(publicTerms(topic), '')
})

test('plugin search checks the whole approved phrase before contacting the chosen provider', async (t) => {
  policy(t, topic)
  const service = new Discovery()
  const remote = fixtureOrigin()
  const context = { settings: defaults, signal: t.signal, io: remote.io, privateInput: [] as string[] }
  const search = (query: string) => service.search(context, query, ['skills-sh'])
  await assert.rejects(search(topic + ' AB12345'), /阻止外发/)
  await assert.rejects(search('工单号格式设计'), /移除字段名/)
  assert.equal(remote.calls.length, 0)
  await search(topic)
  assert.equal(new URL(remote.calls[0]).searchParams.get('q'), topic)
  context.privateInput.push(topic)
  await assert.rejects(search(topic), /阻止外发/)
  assert.equal(remote.calls.length, 1)
})
