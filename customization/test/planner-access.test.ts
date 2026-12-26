import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { json } from 'node:stream/consumers'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import type { Run } from '../contract.ts'
import { currentKnowledgeGrants, knowledgeTools } from '../src/knowledge.ts'
import { isolatedKnowledge } from './knowledge-rules-fixture.ts'
import { plannerSession } from '../src/planner-checkpoint.ts'
import { runSession } from '../src/planner.ts'
import { Records } from '../src/records.ts'

const local = { skip: !process.env.HG_CUSTOMIZATION_PI_BIN, timeout: 30_000 }
const marker = 'grant-marker-1739'

type Action = [string, object]
async function fixture(t: TestContext, reply: (turn: number, id: string) => Action | Action[],
  kind: 'method' | 'experience' = 'experience') {
  const dir = await mkdtemp(join(tmpdir(), 'hg-planner-access-'))
  const records = new Records(join(dir, 'runs.sqlite'))
  const run: Run = {
    id: 'reader', title: 'Example', goal: 'Preserve IDs', stage: 'planning', phase: 'agent', mode: 'offline',
    createdAt: 1, updatedAt: 1, harnessVersion: '1', planner: 'fixture', actor: 'fixture', activities: [],
  }
  const source = { ...run, id: 'writer' }
  records.put(run)
  records.put(source)
  const store = isolatedKnowledge(t, records)
  const { id } = store.change(source, { kind,
    text: { title: 'Format', body: marker, basis: 'Counting tokens' } }, 'user')
  store.share(id, 1, true, run.id)
  const grants = currentKnowledgeGrants(run, records)
  assert.ok(grants.size)
  const requests: string[] = []
  const server = createServer(async (req, res) => {
    const body = await json(req) as { model: string; messages: unknown[] }
    const turn = requests.push(JSON.stringify(body.messages))
    const next = reply(turn, id)
    const actions: Action[] = typeof next[0] === 'string' ? [next as Action] : next as Action[]
    const event = (delta: object, finish_reason: string | null = null) =>
      'data: ' + JSON.stringify({ id: 'fixture_' + turn, model: body.model, object: 'chat.completion.chunk',
        choices: [{ index: 0, delta, finish_reason }] }) + '\n\n'
    const action = { tool_calls: actions.map(([name, args], index) => ({
      id: 'call_' + turn + '_' + index, index, type: 'function', function: { name, arguments: JSON.stringify(args) },
    })) }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.end(event({ role: 'assistant' }) + event(action) + event({}, 'tool_calls') + 'data: [DONE]\n\n')
  })
  t.after(async () => {
    server.closeAllConnections()
    server.close()
    records.close()
    await rm(dir, { recursive: true, force: true })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const model = { model: 'glm-demo', apiKey: 'fixture-credential', wireApi: 'openai-completions' as const,
    baseUrl: 'http://127.0.0.1:' + address.port + '/v1' }
  return { records, run, model, requests, grants, revoke: () => store.share(id, 1, false, run.id) }
}

for (const when of ['before request', 'before finish', 'inherited', 'in method directory'] as const)
test('ordinary Pi session stops on revoked knowledge ' + when, local, async t => {
  const { run, records, model, requests, grants, revoke } = await fixture(t, (turn, id) => {
    if (when === 'in method directory') {
      if (turn === 1) revoke()
    } else if (when !== 'inherited') {
      if (turn === 1) return ['tool_search', { query: 'read_knowledge', limit: 1 }]
      if (turn === 2) return ['read_knowledge', { id }]
      if (turn === 3) {
        revoke()
        if (when === 'before request') return ['tool_search', { query: 'prepare_trial' }]
      }
    }
    return ['finish', {}]
  }, when === 'in method directory' ? 'method' : 'experience')
  let done = false
  const tool = (name: string) => ({ name, description: name, parameters: { type: 'object', properties: {} },
    async execute() { if (name === 'finish') done = true } })
  const session = plannerSession(run, records, 'author', runSession, { log() {} })
  const plan = (reviewGrants: Set<string>) => session({
    model, signal: t.signal, instructions: 'Format an ID', finish: 'finish', reviewGrants,
    context: reviewGrants.size ? { previous: marker } : {},
    tools: [tool('prepare_trial'), tool('propose_candidate'), ...knowledgeTools(run, records), tool('finish')],
    isDone: () => done,
  })
  if (when === 'inherited') revoke()
  await assert.rejects(plan(when === 'inherited' ? grants : new Set()), /知识权限/)
  assert.equal(done, false)
  if (when === 'inherited') assert.equal(requests.length, 0)
  else if (when === 'in method directory') {
    assert.equal(requests.length, 1)
    assert.match(requests[0], /hg-method:/)
  } else {
    assert.equal(requests.length, 3)
    assert.ok(requests[2].includes(marker))
  }
  await plan(new Set())
  assert.ok(done)
  assert.ok(!requests.at(-1)!.includes(marker))
})

for (const withdrawn of [true, false])
test('durable recovery checks unstarted calls in the interrupted reply, withdrawn=' + withdrawn, local, async t => {
  const { run, records, model, requests, grants, revoke } = await fixture(t, (turn, id) => {
    if (turn === 1) return ['tool_search', { query: 'read_knowledge', limit: 1 }]
    if (turn === 2) return ['read_knowledge', { id }]
    if (turn === 3) return [['prepare_trial', {}], ['propose_candidate', { reason: marker }]]
    return ['finish', {}]
  })
  run.collaboration = { exchanges: [] }
  const pause = new AbortController()
  let done = false
  const calls: string[] = []
  const tool = (name: string) => ({
    name, description: name, parameters: { type: 'object', properties: { reason: { type: 'string' } } },
    async execute(args: Record<string, unknown>) {
      calls.push(name)
      if (name === 'prepare_trial') {
        pause.abort(new DOMException('pause', 'PauseError'))
        await delay(80)
      }
      if (name === 'propose_candidate') assert.equal(args.reason, marker)
      if (name === 'finish') done = true
      return {}
    },
  })
  const start = (signal: AbortSignal, reviewGrants: Set<string>) =>
    plannerSession(run, records, 'author', runSession, { log() {} })({
      model, signal, instructions: 'Format an ID', finish: 'finish', context: {}, reviewGrants,
      tools: [tool('prepare_trial'), tool('propose_candidate'), ...knowledgeTools(run, records), tool('finish')],
      isDone: () => done,
    })
  await assert.rejects(start(pause.signal, new Set()), /pause/)
  assert.deepEqual(calls, ['prepare_trial'])
  assert.ok(requests[2].includes(marker))
  if (withdrawn) revoke()
  const restored = new Set<string>()
  await start(t.signal, restored)
  assert.ok(done)
  assert.deepEqual(calls, withdrawn ? ['prepare_trial', 'finish'] : ['prepare_trial', 'propose_candidate', 'finish'])
  assert.deepEqual(restored, withdrawn ? new Set() : grants)
  if (withdrawn) assert.ok(requests.slice(3).every(r => !r.includes(marker)))
})

test('a review interrupted before registration cannot replay a withdrawn question', local, async t => {
  const { run, records, model, requests, revoke } = await fixture(t, (turn, id) => {
    if (turn === 1) return ['tool_search', { query: 'read_knowledge', limit: 1 }]
    if (turn === 2) return ['read_knowledge', { id }]
    if (turn === 3) {
      pause.abort(new DOMException('pause', 'PauseError'))
      return ['request_review', { candidate: 0, question: 'Check ' + marker }]
    }
    return ['finish', {}]
  })
  run.collaboration = { exchanges: [] }
  const pause = new AbortController()
  const log: string[] = []
  let done = false
  const tool = (name: string) => ({ name, description: name, parameters: { type: 'object', properties: {} },
    async execute() { if (name === 'finish') done = true } })
  const start = (signal: AbortSignal) => plannerSession(run, records, 'author', runSession, {
    log(_role, text) { log.push(text) },
  })({
    model, signal, instructions: 'Check format', finish: 'finish', context: {}, isDone: () => done,
    tools: [tool('prepare_trial'), tool('propose_candidate'), ...knowledgeTools(run, records), tool('finish')],
  })
  await assert.rejects(start(pause.signal), /pause/)
  assert.deepEqual(run.collaboration.exchanges, [])
  revoke()
  await start(t.signal)
  assert.ok(done)
  assert.deepEqual(run.collaboration.exchanges, [])
  assert.ok([...requests.slice(3), ...log].every(text => !text.includes(marker)))
})
