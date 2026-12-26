import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import type { Run } from '../contract.ts'
import { Records } from '../src/records.ts'
import { dispatchTool, type AgentTool, type SessionInput } from '../src/session-tools.ts'
import { plannerOperations } from '../src/tool-operations.ts'

function session(tool: Pick<AgentTool, 'execute' | 'operationKey' | 'precondition' | 'retrySafe'>, name = 'write'): SessionInput {
  return {
    model: { model: 'fixture', baseUrl: 'https://fixture.invalid', apiKey: 'fixture-private' },
    instructions: 'offline', context: {}, finish: 'finish', signal: new AbortController().signal,
    tools: [{ name, parameters: { type: 'object' }, description: name, ...tool }], isDone: () => false,
  }
}

const send = (s: SessionInput, id: string, args: Record<string, unknown> = {}) =>
  dispatchTool(s, { kind: 'tool', id, name: s.tools[0].name, args })

test('rejected prerequisites suppress paraphrases and allow corrected fields or new relevant evidence', async () => {
  let writes = 0, evidence = 1
  const s = session({
    async precondition({ target }) { return { target, evidence } },
    async execute({ target }) {
      writes++
      return target === 2 && evidence === 2 ? { saved: true } : { error: 'missing', code: 'needs_proof', next: 'check target' }
    },
  })
  const first = await send(s, 'a', { target: 1, note: 'first' })
  assert.equal(first.isError, true)
  assert.deepEqual(JSON.parse(first.output), { error: 'missing', code: 'needs_proof', next: 'check target' })
  const repeat = await send(s, 'b', { note: 'rewritten', target: 1 })
  assert.ok(repeat.blocked && repeat.isError && !repeat.done)
  assert.equal(JSON.parse(repeat.output).previous, 'rejected')
  assert.equal((await send(s, 'c', { target: 2 })).blocked, undefined)
  evidence++
  const corrected = await send(s, 'c', { target: 2 })
  assert.equal(corrected.isError, false)
  assert.equal(writes, 3)
  assert.equal((await send(s, 'c', { target: 2 })).blocked, true)
  assert.equal(writes, 3)
})

test('recheck access before suppression and never treat a host error as a public rejection', async () => {
  let allowed = true
  const s = session({ async execute() { throw new Error('infrastructure failure') } })
  s.checkAccess = () => { if (!allowed) throw new Error('revoked') }
  await assert.rejects(send(s, 'a'), /infrastructure failure/)
  allowed = false
  await assert.rejects(send(s, 'b'), /revoked/)
  allowed = true
  await assert.rejects(send(s, 'b', { apiKey: 'sk-1234567890abcdef' }), /无效/)
  const repeat = await send(s, 'b')
  assert.ok(repeat.blocked)
  assert.equal(JSON.parse(repeat.output).previous, 'pending')
  assert.doesNotMatch(repeat.output, /infrastructure failure/)
})

function store(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'hg-operations-'))
  const path = join(dir, 'run.sqlite')
  const run: Run = {
    id: crypto.randomUUID(), goal: 'fixture', title: 'test', stage: 'planning', mode: 'offline',
    actor: 'fixture', planner: 'fixture', harnessVersion: '1', createdAt: 1, updatedAt: 1,
    conversation: { revision: 1, messages: [] }, activities: [],
  }
  let db = new Records(path)
  db.put(run)
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }) })
  return {
    run, path,
    open(input: SessionInput, role: 'author' | 'acceptance' = 'author') {
      db.close()
      db = new Records(path)
      return { ...input, operations: plannerOperations(run, role, input, db) }
    },
  }
}

test('the dispatch lock survives SQLite restart, a replacement ID, and changed presentation without storing content', async t => {
  const { run, path, open } = store(t)
  let attempts = 0
  const input = session({
    operationKey: ({ target }) => target,
    async execute({ target }) {
      attempts++
      if (target === 'interrupted') throw new Error('private connection failure')
      if (target === 'inaccessible') return { withheld: true, error: 'receipt withheld' }
      return { saved: true, text: 'fixture payload' }
    },
  })
  const submit = (id: string, target: string) => send(open(input), id, { target, text: 'private argument ' + id })
  await assert.rejects(submit('a', 'interrupted'), /connection failure/)
  assert.equal((await submit('b', 'interrupted')).blocked, true)
  assert.equal((await submit('c', 'inaccessible')).isError, true)
  run.selectedAttempt = 1
  assert.equal(JSON.parse((await submit('d', 'inaccessible')).output).previous, 'withheld')
  assert.equal((await submit('pi-generated-id', 'ordinary')).isError, false)
  assert.equal((await submit('pi-generated-id', 'ordinary')).blocked, true)
  assert.equal(attempts, 3)
  input.model.model = 'different'
  assert.equal((await submit('pi-generated-id', 'ordinary')).isError, false)
  input.model.model = 'fixture'
  run.conversation!.revision++
  assert.equal((await submit('pi-generated-id', 'ordinary')).isError, false)
  const sql = new DatabaseSync(path)
  try {
    const rows = sql.prepare('SELECT * FROM planner_results').all()
    assert.ok(rows.length)
    assert.doesNotMatch(JSON.stringify(rows), /fixture|argument|connection failure|inaccessible|pi-generated-id|receipt withheld/)
    sql.prepare('UPDATE planner_results SET body=? WHERE sequence=1').run('{}')
    assert.throws(() => open(input), /派发记录/)
  } finally { sql.close() }
})

test('unsafe results cannot be replayed, and read-only failures do not write-lock their source', async () => {
  const write = session({ async execute() { return { apiKey: 'sk-1234567890abcdef' } } })
  await assert.rejects(send(write, 'a'), /不适合/)
  assert.equal((await send(write, 'b')).blocked, true)
  let reads = 0
  const reader = session({ async execute() { return ++reads === 1 ? { error: 'unavailable' } : { score: 0 } } }, 'read_candidate')
  assert.equal((await send(reader, 'a')).isError, true)
  assert.equal((await send(reader, 'a')).isError, false)
})

test('a concurrent attempt waits for confirmation, and negative verdicts are successful observations', async () => {
  const complete = Promise.withResolvers<unknown>()
  const input = session({ async execute() { return complete.promise } })
  const first = send(input, 'a', { one: 1, two: 2 })
  const second = await send(input, 'b', { two: 2, one: 1 })
  assert.equal(second.blocked, true)
  complete.resolve({ verdict: { status: 'fail' } })
  assert.equal((await first).isError, false)
})

test('only verified recovery can release a restored pending dispatch, never a live call or a withheld result', async t => {
  const { open } = store(t)
  let confirmed = false, attempts = 0
  const input = session({
    retrySafe: () => confirmed,
    async execute() {
      if (++attempts === 1) throw new Error('interrupted before local commit')
      return { withheld: true }
    },
  })
  const first = open(input)
  await assert.rejects(send(first, 'a'), /interrupted/)
  confirmed = true
  assert.equal((await send(first, 'b')).blocked, true)
  confirmed = false
  assert.equal((await send(open(input), 'c')).blocked, true)
  confirmed = true
  assert.equal((await send(open(input), 'd')).blocked, undefined)
  assert.equal((await send(open(input), 'e')).blocked, true)
  assert.equal(attempts, 2)
})

test('failed jobs and unsaved submissions are errors, while a transient gate can clear without new arguments', async () => {
  const s = session({ async execute() {
    return { job: { id: crypto.randomUUID(), status: 'completed' }, result: { error: 'review failed' } }
  } }, 'wait_trial_job')
  assert.equal((await send(s, 'a')).isError, true)
  let count = 0
  const retry = session({
    precondition: () => null,
    async execute() { return ++count === 1 ? { error: 'busy' } : { saved: false, next: 'review' } },
  })
  assert.equal((await send(retry, 'a')).isError, true)
  const second = await send(retry, 'b')
  assert.equal(second.isError, true)
  assert.equal(second.blocked, undefined)
  assert.equal(JSON.parse(second.output).next, 'review')
})
