import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import type { AgentStep, Run } from '../contract.ts'
import { workspace } from '../src/acceptance-evidence.ts'
import { fieldSession } from '../src/field/session.ts'
import { PlannerStalled } from '../src/planner.ts'
import { plannerSession } from '../src/planner-checkpoint.ts'
import { plannerAccess } from '../src/planner-tools.ts'
import { Records } from '../src/records.ts'
import { dispatchTool, trackToolProgress, type AgentTool, type SessionInput } from '../src/session-tools.ts'
import { confirmed, plannerOperations, refused, toolOperations } from '../src/tool-operations.ts'
import { researchJobs } from '../src/research-jobs.ts'
import { trialJobs } from '../src/trial-jobs.ts'
import { sealReviewAnswers } from './review-receipt-fixture.ts'

function session(tool: Pick<AgentTool, 'execute' | 'operationKey' | 'retrySafe' | 'repeatable'>, name = 'write'): SessionInput {
  return {
    model: { model: 'fixture', baseUrl: 'https://fixture.invalid', apiKey: 'fixture-private' },
    instructions: 'offline', context: {}, finish: 'finish', signal: new AbortController().signal,
    tools: [{ name, parameters: { type: 'object' }, description: name, ...tool }], isDone: () => false,
  }
}

const send = (s: SessionInput, id: string, args: Record<string, unknown> = {}) =>
  dispatchTool(s, { kind: 'tool', id, name: s.tools[0].name, args })

test('invalid structure is correctable before dispatch and cannot mask a credential', async () => {
  let writes = 0
  const s = session({ async execute() { writes++; return { ok: true } } })
  for (const args of [{ value: 'a\0b' }, { nested: { prototype: 1 } }]) {
    const result = await send(s, 'a', args)
    assert.equal(result.blocked, true)
    assert.equal(JSON.parse(result.output).dispatched, false)
    assert.match(result.output, /未执行/)
  }
  for (const secret of [s.model.apiKey, 'Authorization: Bearer private-value']) {
    await assert.rejects(send(s, 'a', { prototype: 1, value: secret }), /受保护凭据/)
    await assert.rejects(send(s, 'a', { value: secret.split('').join('\0') }), /受保护凭据/)
  }
  assert.equal(writes, 0)
  const reply = await send(s, 'a', { code: 'token = line.strip()' })
  assert.equal(reply.isError, false)
  assert.equal(writes, 1)
})

test('repeat transport retrieves the receipt while new submissions revalidate the actual gaps', async () => {
  let validations = 0, writes = 0
  const missing = ['input', 'answer']
  const s = session({
    async execute({ target }) {
      validations++
      if (missing.length) return refused({ error: 'missing evidence' }, String(target), missing)
      return { saved: ++writes }
    },
  })
  const args = { target: 1, note: 'first' }
  const first = await send(s, 'a', args)
  const progress = trackToolProgress()
  progress(first)
  assert.equal(first.isError, true)
  assert.deepEqual(JSON.parse(first.output), {
    error: 'missing evidence', dispatched: false, blockedBy: { target: '1', missing: ['answer', 'input'] },
  })
  assert.equal((await send(s, 'a', args)).output, first.output)
  assert.equal(validations, 1)
  missing.reverse()
  const repeated = await send(s, 'b', { note: 'rewritten', target: 1 })
  assert.equal(repeated.blocker, first.blocker)
  assert.throws(() => progress(repeated), PlannerStalled)
  assert.notEqual((await send(s, 'c', { target: 2 })).blocker, first.blocker)
  missing.pop()
  const partial = await send(s, 'd', args)
  progress(partial)
  assert.ok(partial.blocker && partial.blocker !== first.blocker)
  missing.pop()
  const corrected = await send(s, 'e', args)
  assert.equal(corrected.isError, false)
  assert.equal((await send(s, 'e', args)).output, corrected.output)
  assert.equal(validations, 5)
  assert.equal(writes, 1)
})

test('assessment checks the receipt identity without making the reviewer inspect or quote it', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'hg-assessment-retry-'))
  const records = new Records(join(dir, 'run.sqlite'))
  t.after(() => { records.close(); rmSync(dir, { recursive: true, force: true }) })
  const run: Run = {
    id: crypto.randomUUID(), title: 'retry', goal: '核对编号', stage: 'validating', mode: 'offline',
    deliveryReview: true, skills: [], selectedAttempt: 1,
    attempts: [{ skills: [], changes: [], reason: 'demo' }], planner: 'offline', actor: 'offline',
    harnessVersion: 'fixture', activities: [], createdAt: 1, updatedAt: 1, executionHistory: [],
    comparisons: [{
      kind: 'validation', source: 'user', candidateOnly: true,
      check: { label: 'job', purpose: 'verify', prompt: '编号 007', expected: '007', match: 'exact' },
      candidate: { output: '007', durationMs: 1, skillRead: null },
      candidateVerdict: { status: 'pass', reason: 'ok' },
    }],
  }
  workspace(run).field = {}
  const root = await sealReviewAnswers(t, run)
  records.put(run)
  const model = { apiKey: 'offline-key', model: 'fixture', baseUrl: 'https://fixture.invalid' }
  const session = plannerSession(run, records, 'acceptance', async original => {
    const input = plannerAccess(original, new Set(), () => true)
    const submit = (id: string, cite: string) => {
      const args = { findings: [{ area: 'batch', text: 'The result looks plausible.', evidence: [cite] }] }
      return dispatchTool(input, { kind: 'tool', name: 'submit_assessment', args, id })
    }
    const invalid = await submit('incorrect', 'E2C')
    assert.equal(invalid.isError, true)
    assert.match(JSON.parse(invalid.output).error, /E2C/)
    assert.equal(workspace(run).field?.report, undefined)
    assert.equal((await submit('corrected', 'E1C')).done, true)
  })
  const unexpected = async () => assert.fail('unexpected measurement')
  await fieldSession({ run, records, request: { model, signal: t.signal }, environmentRoot: root,
    baseline: [], log() {}, session }, { checkIndependent: unexpected, execute: unexpected })
  assert.equal(workspace(run).field?.report?.findings[0].links[0].executionId, run.executionHistory![0].id)
  assert.equal(run.executionHistory!.length, 1)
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

test('a corrected finding permits a rejected submission again and preserves its confirmed receipt', async t => {
  const { run, open } = store(t)
  let calls = 0
  const gap = { id: 'initial', at: 1, claim: 'rates', rationale: 'no reference', relation: 'gap' as const }
  run.findings = [gap]
  const input = session({
    async execute() {
      calls++
      return run.findings?.length === 1 ? refused({ error: 'missing evidence' }, 'rate', ['reference']) : { saved: true }
    },
  }, 'propose_candidate')
  const submit = (id = 'resubmit') => send(open(input), id, { citation: 'rate' })
  assert.equal((await submit('first')).isError, true)
  assert.equal((await submit('first')).blocked, true)
  run.findings.push({ ...gap, id: 'correction', at: 2, relation: 'supports', supersedes: gap.id, evidenceId: 'rate' })
  assert.equal((await submit()).isError, false)
  run.findings.push({ ...gap, id: 'another', at: 3 })
  assert.equal(JSON.parse((await submit()).output).previous, 'returned')
  assert.equal(calls, 2)
})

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
  assert.equal((await submit('pi-generated-id', 'ordinary')).blocked, true)
  assert.equal((await submit('reworded', 'interrupted')).blocked, true)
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

test('unreadable dispatch targets stop recovery even when the persisted row checksum is valid', t => {
  const { run, path } = store(t)
  const records = new Records(path)
  t.after(() => records.close())
  const digest = 'a'.repeat(64)
  for (const body of ['{', ...[undefined, digest, [], [digest, 'invalid'], [42]].map(targets =>
    JSON.stringify({ state: 'pending', request: digest, targets }))]) {
    const journal = () => records.plannerJournal(run.id, body)
    journal().append({ sequence: 1, tool: 'dispatch', body })
    assert.throws(() => toolOperations(journal()), /当前会话派发记录格式无法核对，已停止派发/)
  }
})

test('unsafe results cannot be replayed, and read-only failures do not write-lock their source', async () => {
  const write = session({ async execute() { return { apiKey: 'sk-1234567890abcdef' } } })
  const first = await send(write, 'a')
  assert.ok(first.isError && JSON.parse(first.output).withheld)
  assert.doesNotMatch(first.output, /sk-1234567890abcdef/)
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
  assert.equal((await send(open(input), 'a')).blocked, true)
  assert.equal(attempts, 1)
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
    async execute() { return ++count === 1 ? refused({ error: 'busy' }, 'job', ['running']) : { saved: false, next: 'review' } },
  })
  assert.equal((await send(retry, 'a')).isError, true)
  const second = await send(retry, 'b')
  assert.equal(second.isError, true)
  assert.equal(second.blocked, undefined)
  assert.equal(JSON.parse(second.output).next, 'review')
})

test('unknown effects and partially saved results survive restart even with different arguments', async t => {
  const { open } = store(t)
  for (const [index, value] of [
    { error: 'unknown effect' },
    { error: 'partially applied', saved: ['one'], pending: ['two'] },
    { error: 'failed', dispatched: false, blockedBy: { target: 'spoof', missing: ['x'] } },
    { error: 'job failed', job: { id: crypto.randomUUID(), status: 'failed' } },
    { saved: false, next: 'look up result' },
  ].entries()) {
    let writes = 0
    const input = session({ async execute() { writes++; return value } }, 'write_' + index)
    const first = open(input)
    const response = await send(first, 'a')
    assert.equal(response.isError, true)
    assert.equal((await send(first, 'a')).output, response.output)
    assert.equal(JSON.parse((await send(open(input), 'b', { label: 'new' })).output).previous, 'unconfirmed')
    assert.equal(writes, 1)
  }
})

test('overlapping cases share protection with a batch, while unrelated composite targets remain usable', async t => {
  const { open } = store(t)
  let attempts = 0
  const input = session({
    operationKey: ({ cases, prompt, version }) => Array.isArray(cases)
      ? new Set(cases.map(item => [version, item])) : [version, prompt],
    async execute() {
      if (++attempts === 1) throw new Error('interrupted')
      return { saved: true }
    },
  }, 'add_probe')
  await assert.rejects(send(open(input), 'first', { version: 1, cases: ['A', 'B'] }))
  const restored = open(input)
  assert.ok((await send(restored, 'single', { version: 1, prompt: 'B', waitMs: 1 })).blocked)
  assert.ok((await send(restored, 'other batch', { version: 1, cases: ['C', 'A'] })).blocked)
  assert.ok(!(await send(restored, 'other', { version: 1, prompt: 'C' })).isError)
  assert.ok(!(await send(restored, 'version', { version: 2, prompt: 'B' })).isError)
  assert.equal(attempts, 3)
})

test('a protected result keeps the original call private without overriding its owner’s confirmation', async t => {
  const { open } = store(t)
  let attempts = 0
  const input = session({
    async execute() {
      return ++attempts === 1 ? confirmed({ error: 'private', apiKey: 'sk-1234567890abcdef' }) : { saved: true }
    },
  })
  const first = await send(open(input), 'same')
  assert.ok(first.isError && JSON.parse(first.output).withheld)
  assert.doesNotMatch(first.output, /sk-1234567890abcdef/)
  assert.ok((await send(open(input), 'same')).blocked)
  assert.ok(!(await send(open(input), 'different')).isError)
  assert.equal(attempts, 2)
})

test('script eligibility neither enables a fresh write nor replays the broader direct inspection', async () => {
  const safe = session({ repeatable: () => true, async execute() { return { ok: false } } }, 'local')
  await assert.rejects(dispatchTool(safe, { kind: 'tool', name: 'local', args: {}, scripted: true }))
  assert.ok(!(await send(safe, 'a')).blocked)
  assert.ok(!(await send(safe, 'b')).blocked)
  const inspect = session({
    async execute({ sections }) { return { sections: sections ?? ['private-reference'] } },
  }, 'inspect_records')
  const args = { cites: ['E1'] }
  assert.match((await send(inspect, 'same', args)).output, /private-reference/)
  const scripted = (id: string) => dispatchTool(inspect, { kind: 'tool', name: 'inspect_records', args, id, scripted: true })
  assert.ok((await scripted('same')).blocked)
  assert.deepEqual(JSON.parse((await scripted('new')).output).sections, ['input', 'answer', 'actions'])
})

test('a correction advances the corresponding target without erasing another target’s missing condition', async () => {
  const progress = trackToolProgress()
  const input = session({
    operationKey: ({ prompt }) => prompt,
    async execute({ valid }) { return valid ? { measured: true } : refused({ error: 'select candidate' }, 'add_probe', ['candidate']) },
  }, 'add_probe')
  progress(await send(input, 'a', { prompt: 'A' }))
  progress(await send(input, 'b', { prompt: 'B' }))
  progress(await send(input, 'corrected', { prompt: 'A', valid: true }))
  progress(await send(input, 'a-again', { prompt: 'A' }))
  const repeated = await send(input, 'b-again', { prompt: 'B' })
  assert.throws(() => progress(repeated), PlannerStalled)
})

test('a trial refusal is correctable immediately, after a short wait and after polling a job', async t => {
  const { run } = store(t)
  const jobs = trialJobs(run, t.signal, () => {})
  t.after(() => jobs.close())
  for (const mode of [{}, { waitMs: 1000 }, { background: true }]) {
    let attempts = 0
    const input = session({
      async execute(args) {
        const step: AgentStep = { tool: 'add_probe', startedAt: Date.now(), summary: 'probe', id: crypto.randomUUID() }
        return jobs.start(step, args, async () => {
          step.outcome = args.valid ? 'done' : 'error'
          if (!args.valid) return refused({ error: 'select candidate' }, 'example', ['candidate'])
          attempts++
          return { measured: true }
        })
      },
    }, 'add_probe')
    input.tools.push(...jobs.tools)
    const first = await send(input, 'first', mode)
    const { job } = JSON.parse(first.output)
    if (job?.status === 'running') {
      const result = await dispatchTool(input, { kind: 'tool', name: 'wait_trial_job', args: { id: job.id } })
      assert.ok(result.isError)
    } else assert.ok(first.blocker)
    assert.ok(!(await send(input, 'correction', { valid: true })).isError)
    assert.equal(attempts, 1)
  }
})

test('a pending or unconfirmed charge stays protected across scheduling, polling and SQLite restart', async t => {
  const { open } = store(t)
  const jobs = researchJobs({ signal: t.signal })
  t.after(() => jobs.close())
  const charges: unknown[] = []
  const held = Promise.withResolvers<void>()
  const lookup = jobs.schedule({
    name: 'search_web', description: 'offline counter', parameters: { type: 'object' },
    operationKey: ({ query }) => query,
    async execute({ query }) {
      charges.push(query)
      if (query === 'delayed') await held.promise
      return query === 'complete' ? confirmed({ error: 'no results' }) : { error: 'receipt missing' }
    },
  })
  const input = session(lookup, lookup.name)
  input.tools.push(...jobs.controls)
  const first = open(input)
  const pending = await send(first, 'background', { query: 'delayed', background: true })
  const { job } = JSON.parse(pending.output)
  assert.equal(job.status, 'running')
  assert.ok((await send(first, 'while-active', { query: 'delayed' })).blocked)
  held.resolve()
  const wait = (id: string) => dispatchTool(first, { kind: 'tool', name: 'wait_research_job', args: { id } })
  assert.ok((await wait(job.id)).isError)
  assert.equal(JSON.parse((await send(first, 'after', { query: 'delayed' })).output).previous, 'unconfirmed')
  assert.ok((await send(first, 'short', { query: 'short', waitMs: 1000 })).isError)
  assert.ok((await send(first, 'foreground', { query: 'direct' })).isError)
  const clean = await send(first, 'confirmed', { query: 'complete', background: true })
  await wait(JSON.parse(clean.output).job.id)
  const restored = open(input)
  for (const query of ['delayed', 'short', 'direct']) {
    assert.equal(JSON.parse((await send(restored, 'retry-' + query, { query })).output).previous, 'unconfirmed')
  }
  assert.ok(!(await send(restored, 'next', { query: 'complete' })).blocked)
  assert.deepEqual(charges, ['delayed', 'short', 'direct', 'complete', 'complete'])
})

test('a short research wait cannot publish a refusal before its owner records it', async t => {
  const saving = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<void>()
  const jobs = researchJobs({
    signal: t.signal,
    async onJob(job) {
      if (job.status !== 'error') return
      saving.resolve()
      await finish.promise
    },
  })
  t.after(() => { finish.resolve(); return jobs.close() })
  const lookup = jobs.schedule({
    name: 'search_web', description: 'offline refusal', parameters: { type: 'object' },
    async execute() { return refused({ error: 'no input' }, 'query', ['input']) },
  })
  const input = session(lookup, lookup.name)
  input.tools.push(...jobs.controls)
  const first = send(input, 'short', { waitMs: 1 })
  await saving.promise
  const receipt = JSON.parse((await first).output)
  assert.equal(receipt.job.status, 'running')
  assert.equal(receipt.result, undefined)
  assert.ok((await send(input, 'during-save')).blocked)
  finish.resolve()
  const wait = await dispatchTool(input, { kind: 'tool', name: 'wait_research_job', args: { id: receipt.job.id } })
  assert.equal(JSON.parse(wait.output).result.dispatched, false)
  assert.ok(!(await send(input, 'corrected')).blocked)
})
