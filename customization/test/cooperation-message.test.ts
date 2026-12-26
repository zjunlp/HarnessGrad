import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import type { Run } from '../contract.ts'
import type { Runtime } from '../src/config.ts'
import { continuation } from '../src/conversation.ts'
import { consoleSnapshot } from '../src/console-snapshot.ts'
import type { Exchange } from '../src/cooperation-contract.ts'
import { exchangeDigest, peerExchange, exchangeText, shareableReply } from '../src/cooperation-text.ts'
import { messageAllowed } from '../src/conversation.ts'
import { publicSupplements } from '../src/planner-notices.ts'
import { checkProbeInput } from '../src/field/probes-privacy.ts'
import { publicDailyRequest } from '../src/decision-material.ts'
import { currentKnowledgeGrants } from '../src/knowledge.ts'
import { knowledgeStore } from '../src/knowledge-store.ts'
import { Records } from '../src/records.ts'

const key = 'offline-credential'
const runtime = { actor: { apiKey: 'actor-credential' }, planner: { apiKey: key } } as Runtime
function fixture(t: TestContext) {
  const records = new Records(':memory:')
  t.after(() => records.close())
  const run: Run = {
    id: 'active', title: 'fixture', goal: 'Preserve identifiers', mode: 'offline', stage: 'planning',
    actor: 'offline', planner: 'offline', harnessVersion: '1', createdAt: 1, updatedAt: 1, activities: [],
    dailyRequest: '  Process these rows.\n', conversation: { revision: 1, messages: [] }, collaboration: { exchanges: [] },
  }
  records.put(run)
  return { run, records }
}

test('goal-authorized service names survive probes, advisories and delivery without releasing private fields', t => {
  const host = fixture(t)
  const { run, records } = host
  run.goal = 'Use the Archive item button at /archive-item.'
  const route = { method: 'POST' as const, path: '/archive-item', label: 'Archive item', response: 'hidden-reply' }
  const service = { browser: { title: 'Queue' }, routes: [route] }
  const fileTask = { inputs: {}, outputs: {}, service }
  run.validation = { prompt: 'hidden-request', expected: 'hidden-answer', fileTask }
  records.put(run)
  const advice = (text: string) => messageAllowed(text, key)
  assert.ok(advice('请按 /mnt/data/schema.json 里约定的列名输出。'))
  const visible = 'Please check Archive item at /archive-item.'
  const input = { prompt: visible, service: { browser: { title: 'Open project' }, routes: [{ ...route, response: 'new result' }] } }
  checkProbeInput(run, input)
  assert.ok(advice(visible))
  assert.ok(advice('联系人字段的 @ 符号属于内部别名。'))
  assert.equal(advice('Credential: ' + key), false)
  assert.equal(exchangeText(host, key, visible), visible)
  assert.equal(shareableReply(host, key, visible), visible)
  assert.throws(() => checkProbeInput(run, { ...input, prompt: visible + ' Bearer sk-secret-token' }))
  assert.equal(advice(visible + ' Bearer sk-secret-token'), false)
  assert.equal(exchangeText(host, key, visible + ' ' + key), undefined)
  assert.equal(shareableReply(host, key, visible + ' ' + key), undefined)
})

test('authorized discussion text survives alongside reserved inputs while rejecting credentials and host paths', t => {
  const host = fixture(t)
  const { run, records } = host
  const daily = run.dailyRequest!
  records.put({ ...run, id: 'earlier', projectId: run.id, validation: { prompt: daily, expected: 'reserved-answer' } })
  run.comparisons = [{
    kind: 'validation', source: 'agent', observeOnly: true,
    check: { prompt: daily, label: 'review', purpose: 'inspect', match: 'exact', expected: '',
      fileTask: { inputs: { 'data.txt': 'private-input' }, outputs: {} } },
  }]
  const raw = 'Checked delivery status and formatting.'
  assert.equal(exchangeText(host, key, raw), raw)
  assert.equal(shareableReply(host, key, raw), raw)
  assert.equal(exchangeText(host, key, raw + ' ' + key), undefined)
  assert.equal(exchangeText(host, key, raw + ' /home/private'), undefined)
  assert.deepEqual(publicDailyRequest(run, key), { dailyRequest: daily })
})

test('unsafe request fields are withheld even when the assistant response is safe', t => {
  const host = fixture(t)
  for (const daily of [key, '/home/private/file', '-----BEGIN PRIVATE KEY-----', 'Bearer abcdefghijk']) {
    host.run.dailyRequest = daily
    assert.deepEqual(publicDailyRequest(host.run, key), { dailyRequestStatus: 'withheld' })
  }
  for (const safe of ['<think>notes</think>', 'token: 512', 'password: required', '/tmp/out.csv']) {
    host.run.dailyRequest = safe
    assert.deepEqual(publicDailyRequest(host.run, key), { dailyRequest: safe })
  }
})

test('a revoked grant hides peer exchanges from Console without modifying the journal', t => {
  const host = fixture(t)
  const { run, records } = host
  const source = { ...run, id: 'source' }
  records.put(source)
  const store = knowledgeStore(records)
  const { id } = store.change(source, { kind: 'method',
    text: { title: 'Formatting', body: 'Method marker', basis: 'Read as strings' } }, 'user')
  store.share(id, 1, true, run.id)
  const grants = [...currentKnowledgeGrants(run, records)]
  assert.ok(grants.length)
  const item: Exchange = {
    id: 'exchange-grant',
    revision: 1,
    candidate: 0,
    question: 'Check method marker?',
    reply: 'Method marker applied.',
    grants,
    responseGrants: grants,
    requestedAt: 1,
    repliedAt: 2,
  }
  item.exchangeDigest = exchangeDigest(run, item)
  run.collaboration!.exchanges.push(item)
  const visible = () => consoleSnapshot(run, runtime, records)
  assert.equal(visible().collaboration!.exchanges.length, 1)
  assert.equal(peerExchange(host, key, item), true)
  store.share(id, 1, false, run.id)
  assert.equal(peerExchange(host, key, item), false)
  assert.equal(visible().collaboration!.exchanges.length, 0)
  assert.doesNotMatch(JSON.stringify(visible()), /Method marker/)
  // Original journal stays intact.
  assert.equal(run.collaboration!.exchanges[0].reply, 'Method marker applied.')
})

test('a bound public discussion seals focus, files, examples, findings and trialExecutions without leaking internal metadata', t => {
  const host = fixture(t)
  const { run, records } = host
  run.goal = 'Check customer records'
  run.validation = { prompt: 'Another input', expected: 'customer records' }
  const item: Exchange = {
    id: 'exchange',
    requestedAt: 1,
    repliedAt: 2,
    revision: 1,
    candidate: 0,
    grants: [],
    responseGrants: [],
    question: 'Were the customer records checked?',
    focus: 'Boundary formatting',
    files: [{ component: 'records-skill', path: 'SKILL.md' }],
    examples: [1],
    findings: [{ component: 'records-skill', path: 'SKILL.md', risk: 'Missing empty row guard.' }],
    trialExecutions: ['exec-1', 'exec-2'],
    reply: 'Reviewed customer records.',
  }
  item.exchangeDigest = exchangeDigest(run, item)
  run.collaboration!.exchanges.push(item)
  assert.equal(peerExchange(host, key, item), true)
  const published = consoleSnapshot(run, runtime, records).collaboration!.exchanges
  assert.equal(published.length, 1)
  assert.equal(published[0].focus, 'Boundary formatting')
  assert.deepEqual(published[0].files, [{ component: 'records-skill', path: 'SKILL.md' }])
  assert.deepEqual(published[0].examples, [1])
  assert.deepEqual(published[0].findings, item.findings)
  assert.deepEqual(published[0].trialExecutions, ['exec-1', 'exec-2'])
  assert.doesNotMatch(JSON.stringify(published), /exchangeDigest|grants/)
  // Tampering any sealed field must fail integrity check.
  assert.equal(peerExchange(host, key, { ...item, reply: 'Other reply' }), false)
  assert.equal(peerExchange(host, key, { ...item, focus: 'Altered focus' }), false)
  assert.equal(peerExchange(host, key, { ...item, findings: [] }), false)
  assert.equal(peerExchange(host, key, { ...item, trialExecutions: ['exec-1'] }), false)
  assert.equal(peerExchange(host, key, { ...item, responseGrants: ['forged'] }), false)
  assert.equal(peerExchange(host, key, { ...item, reply: key, exchangeDigest: exchangeDigest(run, { ...item, reply: key }) }), false)
  assert.equal(peerExchange(host, key, { ...item, grants: ['withdrawn'], exchangeDigest: exchangeDigest(run, { ...item, grants: ['withdrawn'] }) }), false)
})

test('confirmed background enters publicSupplements and remains context across revisions, pending notes do not', t => {
  const { run, records } = fixture(t)
  const message = (text: string) => ({ id: crypto.randomUUID(), revision: 1, runId: run.id, text, createdAt: 1, state: 'received' as const })
  const note = 'Use the internal alias list as background.'
  const pending = 'Unconfirmed note'
  run.conversation!.messages.push(
    { ...message(note), state: 'answered', delivery: 'delivered' },
    message(pending),
  )
  const next = continuation(run, [message('Preserve the original spelling.')])
  assert.ok(next.goal.includes(note) && next.goal.includes('Preserve the original spelling.'))
  assert.ok(!next.goal.includes(pending))
  assert.deepEqual(publicSupplements(run, records, { model: runtime.planner }), [note])
})

test('an earlier review reply becomes unauthorized when its responseGrant is withdrawn', t => {
  const host = fixture(t)
  const { run, records } = host
  const source = { ...run, id: 'source' }
  records.put(source)
  const store = knowledgeStore(records)
  const reply = 'Keep equal keys in input order.'
  const { id } = store.change(source, { kind: 'method', text: { title: 'Ordering', body: reply, basis: 'Specification' } }, 'user')
  store.share(id, 1, true, run.id)
  const item: Exchange = {
    id: 'discussion', revision: 1, candidate: 0, question: 'How are ties handled?', reply,
    grants: [], responseGrants: [...currentKnowledgeGrants(run, records)], requestedAt: 1,
  }
  item.exchangeDigest = exchangeDigest(run, item)
  run.collaboration!.exchanges.push(item)
  assert.equal(peerExchange(host, key, item), true)
  assert.equal(consoleSnapshot(run, runtime, records).collaboration!.exchanges.length, 1)
  store.share(id, 1, false, run.id)
  assert.equal(peerExchange(host, key, item), false)
  assert.equal(consoleSnapshot(run, runtime, records).collaboration!.exchanges.length, 0)
  assert.doesNotMatch(JSON.stringify(consoleSnapshot(run, runtime, records)), /Keep equal keys/)
})
