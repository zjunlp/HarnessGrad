import assert from 'node:assert/strict'
import { defineExtension } from '@earendil-works/pi-durable'
import { piThinking } from '../src/thinking.ts'
import { reviewChannel } from '../src/cooperation-review.ts'
import { test, type TestContext } from 'node:test'
import type { Run } from '../contract.ts'
import type { Runtime } from '../src/config.ts'
import { addConditions } from '../src/acceptance/requirements/register.ts'
import { readMeasurements } from '../src/case-obligations.ts'
import { answerMessage, continuedMessages, messageAllowed, recipientMessages } from '../src/conversation.ts'
import { consoleSnapshot } from '../src/console-snapshot.ts'
import type { Exchange } from '../src/cooperation-contract.ts'
import { exchangeDigest, exchangeMaterials, peerExchange, exchangeText, shareableReply } from '../src/cooperation-text.ts'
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

test('goal-authorized service names survive probes, advisories and delivery while credentials stay hidden', t => {
  const host = fixture(t)
  const { run, records } = host
  run.goal = 'Use the Archive item button at /archive-item.'
  const route = { method: 'POST' as const, path: '/archive-item', label: 'Archive item', response: 'new result' }
  records.put(run)
  const advice = (text: string) => messageAllowed(text, key)
  assert.ok(advice('请按 /mnt/data/schema.json 里约定的列名输出。'))
  const visible = 'Please check Archive item at /archive-item.'
  const input = { prompt: visible, service: { browser: { title: 'Open project' }, routes: [route] } }
  checkProbeInput(input)
  assert.ok(advice(visible))
  assert.ok(advice('联系人字段的 @ 符号属于内部别名。'))
  assert.equal(advice('Credential: ' + key), false)
  assert.equal(exchangeText(host, key, visible), visible)
  assert.equal(shareableReply(host, key, visible), visible)
  assert.throws(() => checkProbeInput({ ...input, prompt: visible + ' Authorization: Bearer sk-secret-token' }))
  assert.equal(advice(visible + ' Authorization: Bearer sk-secret-token'), false)
  assert.equal(exchangeText(host, key, visible + ' ' + key), undefined)
  assert.equal(shareableReply(host, key, visible + ' ' + key), undefined)
})

test('authorized discussion text survives alongside independent checks while rejecting credentials and host paths', t => {
  const host = fixture(t)
  const { run } = host
  const daily = run.dailyRequest!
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
  for (const daily of [key, '/home/private/file', '-----BEGIN PRIVATE KEY-----', 'Authorization: Bearer abcdefghijk']) {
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
  run.stage = 'waiting'
  const successor = { ...run, id: 'next', conversation: { revision: 2, messages: continuedMessages(run, 'next', 2) } }
  assert.deepEqual(publicSupplements(successor, records, { model: runtime.planner }), [note])
  assert.ok(!successor.goal.includes(pending))
  assert.deepEqual(publicSupplements(run, records, { model: runtime.planner }), [note])
})

test('undeliverable mail remains pending with an explanation and cannot expose current credentials', t => {
  const { run, records } = fixture(t)
  run.conversation!.messages.push({ id: crypto.randomUUID(), runId: run.id, sequence: 1,
    text: key, createdAt: 1, state: 'received' })
  records.put(run)
  assert.deepEqual(publicSupplements(run, records, { model: runtime.planner }), [])
  const view = consoleSnapshot(run, runtime, records, { reader: 'user' })
  assert.match(view.conversation!.messages[0].pendingReason!, /无法送达/)
  assert.equal(view.conversation!.messages[0].text, '')
  assert.equal(records.get(run.id)?.conversation?.messages[0].state, 'received')
})

test('only an explicit development continuation takes up post-cutoff follow-ups', t => {
  const { run } = fixture(t)
  run.stage = 'unchanged'
  run.conversation!.closingCutoffSequence = 0
  const followUp = { id: crypto.randomUUID(), runId: run.id, revision: 1, sequence: 1,
    text: 'Please check more formats.', createdAt: 2, state: 'received' as const, afterClosingCutoff: true }
  run.conversation!.messages.push(followUp)
  assert.deepEqual(recipientMessages(run).pendingMessageIds, [])
  assert.deepEqual(continuedMessages(run, 'fixed', 2, true), [])
  const child = { ...run, id: 'new', conversation: { revision: 2, messages: continuedMessages(run, 'new', 2) } }
  assert.deepEqual(recipientMessages(child).pendingMessageIds, [followUp.id])
  assert.equal(child.conversation.messages[0].originRunId, run.id)
  assert.equal(followUp.afterClosingCutoff, true)
  assert.equal(run.conversation!.closingCutoffSequence, 0)
})

test('a repeated correction survives headings, blank lines and conflicting substrings in a commission', t => {
  const { run } = fixture(t)
  run.goal = '不要改成 CSV\n\n用户更正\n保留这行'
  const first = { id: crypto.randomUUID(), text: '改成 CSV', runId: run.id, sequence: 1,
    state: 'read' as const, delivery: 'delivered' as const, createdAt: 1 }
  const second = { ...first, id: crypto.randomUUID(), sequence: 2, inReplyTo: '再次确认格式？' }
  run.conversation!.messages.push(first, second)
  run.stage = 'waiting'
  const continued = continuedMessages(run, 'next', 2)
  assert.deepEqual(continued.map(m => [m.id, m.text]), [[first.id, first.text], [second.id, second.text]])
  assert.equal(continued[1].inReplyTo, '再次确认格式？')
  assert.equal(continued[1].text, '改成 CSV')
})

test('editing an unanswered question preserves pending mail, replies and admissible sources by message id', t => {
  const { run } = fixture(t)
  run.stage = 'waiting'
  const text = '所有编号保留前导零。\n必须检查一个空表。'
  const first = { id: crypto.randomUUID(), text, runId: run.id, sequence: 1,
    state: 'received' as const, createdAt: 1 }
  const second = { ...first, id: crypto.randomUUID(), sequence: 2 }
  const updated = answerMessage(answerMessage(first, '已收到', 2, '核对编号'), '会保留前导零', 3)
  assert.equal(updated.influencedDecision, undefined)
  assert.deepEqual(updated.previousReplies, [{ reply: '已收到', repliedAt: 2, influencedDecision: '核对编号' }])
  run.conversation!.messages.push(updated, second,
    { ...first, id: crypto.randomUUID(), sequence: 3, afterClosingCutoff: true })
  const id = 'edited'
  const next = { ...run, id, conversation: { revision: 2, messages: continuedMessages(run, id, 2) } }
  const inbox = recipientMessages(next)
  assert.deepEqual(inbox.pendingMessageIds, [second.id])
  assert.equal(inbox.pendingConfirmation[0].originRunId, run.id)
  assert.equal(inbox.delivered[0].reply, updated.reply)
  assert.equal(inbox.delivered[0].originRunId, run.id)
  const space = { conditions: [], notes: [] } as unknown as NonNullable<Run['acceptance']>
  const cite = (messageId: string) => addConditions(next, space, [{
    messageId, scope: 'required', kind: 'behavior', description: '保留前导零', method: '检查输出',
    passages: [{ source: 'goal', first: 1, last: 1 }],
  }])
  const measure = (messageId: string) => readMeasurements(next, [
    { messageId, lines: { first: 2, last: 2 }, count: 1, side: 'selected', scope: 'all', unit: 'inputs' },
  ])!
  assert.throws(() => cite(second.id), /已送达/)
  assert.throws(() => measure(second.id), /已送达/)
  const [condition] = cite(first.id)
  assert.equal(condition.messageId, first.id)
  assert.equal(condition.requirement, text.split('\n')[0])
  const [test] = measure(first.id)
  assert.equal(test.messageId, first.id)
  assert.equal(test.quote, text.split('\n')[1])
  next.conversation.messages[0].afterClosingCutoff = true
  assert.throws(() => cite(first.id), /已送达/)
})

test('discussion replay rechecks only the development material used by the session', t => {
  const host = fixture(t)
  const { run, records } = host
  const group = { id: 'development-inputs', label: 'work', purpose: 'development' as const,
    mandatory: false, allowDistribution: false, allowOutboundSearch: false, caseCount: 1 }
  run.materialGroups = [group, { ...group, id: 'unused' }]
  run.sessionReadMaterials = [group.id]
  const item: Exchange = { id: 'peer', candidate: 0, revision: 1, question: '保留编号？', reply: '保留。',
    grants: [], requestedAt: 1, materialGroupIds: exchangeMaterials(host) }
  assert.deepEqual(item.materialGroupIds, [group.id])
  item.exchangeDigest = exchangeDigest(run, item)
  const current = structuredClone(run)
  current.materialGroups![1].revokedAt = 10
  records.put(current)
  assert.equal(peerExchange(host, key, item), true)
  current.materialGroups![0].revokedAt = 20
  records.put(current)
  assert.equal(peerExchange(host, key, item), false)
  assert.equal(peerExchange(host, key, { ...item, materialGroupIds: [] }), false)
})

test('a follow-up inherits the grant of a retrieved reply and loses access on withdrawal', async t => {
  const host = fixture(t)
  const { run, records } = host
  const source = { ...run, id: 'source' }
  records.put(source)
  const store = knowledgeStore(records)
  const reply = 'Keep equal keys in input order.'
  const { id } = store.change(source, { kind: 'method', text: { title: 'Ordering', body: reply, basis: 'Specification' } }, 'user')
  store.share(id, 1, true, run.id)
  const item: Exchange = {
    id: '1/discussion', revision: 1, candidate: 0, question: 'How are ties handled?', reply,
    grants: [], responseGrants: [...currentKnowledgeGrants(run, records)], requestedAt: 1,
  }
  item.exchangeDigest = exchangeDigest(run, item)
  run.collaboration!.exchanges.push(item)
  assert.equal(peerExchange(host, key, item), true)
  const follow: Exchange = {
    id: '1/follow', revision: 1, candidate: 0, question: 'What about duplicate rows?', grants: [], requestedAt: 2,
  }
  follow.exchangeDigest = exchangeDigest(run, follow)
  run.collaboration!.exchanges.push(follow)
  const channel = reviewChannel({ ...host, directory: records.cooperationRoot, log() {} }, key, 'offline',
    defineExtension({ name: 'meter' }), piThinking('default'), undefined, new Set(), t.signal)
  t.after(() => channel.close())
  const reader = channel.reviewer.tools!.find(tool => tool.name === 'read_review_material')!
  const api = {
    conversationId: 1,
    commit: (fn: Function) => fn({
      doc: async () => ({ run: { inputs: [1] } }),
      submission: async () => ({ type: 'input', status: 'placed', requestId: follow.id }),
    }),
  }
  const read = (digest?: string) => (reader.execute as Function)({ reviewId: item.id, digest }, api, {})
  assert.equal((await read('invalid')).isError, true)
  assert.equal(follow.responseGrants, undefined)
  assert.equal((await read()).isError, false)
  assert.deepEqual(follow.grants, [])
  assert.deepEqual(follow.responseGrants, item.responseGrants)
  assert.ok(channel.saveReply(follow, 'Duplicate rows keep the original order.'))
  assert.equal(consoleSnapshot(run, runtime, records).collaboration!.exchanges.length, 2)
  store.share(id, 1, false, run.id)
  assert.equal(peerExchange(host, key, item), false)
  assert.equal(peerExchange(host, key, follow), false)
  assert.equal(consoleSnapshot(run, runtime, records).collaboration!.exchanges.length, 0)
  assert.doesNotMatch(JSON.stringify(consoleSnapshot(run, runtime, records)), /Keep equal keys|Duplicate rows keep/)
})
