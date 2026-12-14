import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import Fastify from 'fastify'
import type { Comparison, Run } from '../contract.ts'
import type { KnowledgeItem } from '../src/knowledge-contract.ts'
import { methodTables } from '../src/knowledge-state.ts'
import { closeKnowledge, knowledgeStore } from '../src/knowledge-store.ts'
import { knowledgeTools, registerKnowledge } from '../src/knowledge.ts'
import { memoryTool } from '../src/project-memory.ts'
import { Records } from '../src/records.ts'

const note = {
  kind: 'method' as const,
  title: '分组前检查',
  body: '先按时间排序，再按字段分组。',
  basis: '适用于事件时间已统一的场合。',
}

function task(id: string, extra: Partial<Run> = {}): Run {
  return {
    id,
    projectId: 'local',
    stage: 'unchanged',
    mode: 'offline',
    title: '客户分类',
    goal: '分类归档客户资料',
    harnessVersion: 'fixture',
    actor: 'stub',
    planner: 'stub',
    createdAt: 10,
    updatedAt: 11,
    activities: [],
    ...extra,
  }
}
function pair(prompt: string, original: 'pass' | 'fail', candidate: 'pass' | 'fail'): Comparison {
  const answer = { output: 'PRIVATE output', skillRead: true, durationMs: 1 }
  return {
    kind: 'development',
    source: 'user',
    check: { prompt, expected: 'PRIVATE answer', label: 'label', purpose: 'purpose', match: 'exact' },
    original: answer,
    candidate: answer,
    originalVerdict: { status: original, reason: 'PRIVATE reason' },
    candidateVerdict: { status: candidate, reason: 'PRIVATE reason' },
  }
}

function fixture(t: TestContext) {
  const old = process.env.HG_PREVIEW_DIR
  const dir = mkdtempSync(join(tmpdir(), 'hg-method-evidence-'))
  process.env.HG_PREVIEW_DIR = dir
  const records = new Records(':memory:')
  const first = task('first')
  const second = task('second')
  const other = task('other', { projectId: 'different' })
  for (const run of [first, second, other]) records.put(run)
  const app = Fastify()
  registerKnowledge(app, { records })
  t.after(async () => {
    await app.close()
    records.close()
    if (old === undefined) delete process.env.HG_PREVIEW_DIR
    else process.env.HG_PREVIEW_DIR = old
    rmSync(dir, { recursive: true, force: true })
  })
  async function http(path: string, payload?: object, status = 200) {
    const response = await app.inject({
      method: payload ? 'POST' : 'GET',
      url: '/api/preview/knowledge' + path,
      payload,
    })
    assert.equal(response.statusCode, status, response.body)
    assert.equal(response.headers['cache-control'], 'no-store')
    return response.json()
  }
  async function call(run: Run, name: string, args: Record<string, unknown> = {}) {
    const tool = knowledgeTools(run, records).find((entry) => entry.name === name)
    assert.ok(tool)
    return (await tool.execute(args)) as any
  }
  const get = async (id: string, run = first): Promise<KnowledgeItem> =>
    (await http('/project/' + run.id + '/' + id)).item
  return { records, first, second, other, http, call, get, dir }
}

test('user feedback is reversible per run, scoped to the visible version, and cannot change permissions', async (t) => {
  const { first, second, other, http, get, call, records } = fixture(t)
  const saved = await call(first, 'save_knowledge', note)
  const id = saved.id
  const url = '/' + id + '/feedback'
  const rate = (run: Run, result: string, status = 200) =>
    http(url, { version: 1, runId: run.id, result }, status)
  assert.ok(knowledgeTools(first, records).every((tool) => !tool.name.includes('feedback')))
  await rate(other, 'effective', 404)
  await rate(first, 'approved', 400)
  await http(url, { version: 1, runId: first.id, result: 'effective', comment: 'private' }, 400)
  await rate(first, 'effective')
  await rate(first, 'effective')
  await rate(second, 'not_applicable')
  const item = await get(id)
  assert.deepEqual(item.effectiveness!.feedback, { effective: 1, notApplicable: 1, current: 'effective' })
  assert.equal(item.state, 'active')
  assert.equal(item.shared, false)
  assert.equal(item.applications, 0)
  assert.ok(item.effectiveness!.findings.includes('mixed'))
  assert.equal(
    (await call(second, 'search_knowledge', { feedback: 'effective', finding: 'mixed' })).items[0].id,
    id,
  )
  assert.equal(
    (await call(second, 'read_knowledge', { id })).effectiveness.feedback.current,
    'not_applicable',
  )
  assert.equal((await call(second, 'apply_method', saved)).result, 'referenced')
  await rate(second, 'effective')
  assert.deepEqual((await get(id)).effectiveness!.feedback, {
    effective: 2,
    notApplicable: 0,
    current: 'effective',
  })
  await rate(second, 'clear')
  assert.deepEqual((await get(id, second)).effectiveness!.feedback, { effective: 1, notApplicable: 0 })
  await http('/' + id + '/share', { version: 1, shared: true })
  assert.deepEqual((await get(id, other)).effectiveness!.feedback, { effective: 0, notApplicable: 0 })
  await rate(other, 'not_applicable')
  const foreign = await call(other, 'read_knowledge', { id })
  assert.equal(foreign.effectiveness.feedback.effective, 0)
  assert.doesNotMatch(JSON.stringify(foreign), /first|second|local/)
  assert.equal((await get(id)).effectiveness!.feedback.notApplicable, 0)
  const updated = await call(first, 'revise_knowledge', {
    ...saved,
    title: note.title,
    body: '检查后再分组。',
    basis: note.basis,
  })
  assert.equal(updated.version, 2)
  await rate(first, 'effective', 409)
  await rate(other, 'effective', 404)
  const { versions } = await http('/project/first/' + id)
  assert.deepEqual(
    versions.map((it: KnowledgeItem) => it.effectiveness!.feedback.effective),
    [0, 1],
  )
  assert.equal(versions[0].effectiveness.uses.referenced, 0)
  assert.equal(versions[1].effectiveness.uses.referenced, 1)
})

test('task context aggregates all complete matching public runs without rating the method', async (t) => {
  const { first, second, records, get, call } = fixture(t)
  const saved = await call(first, 'save_knowledge', { ...note, appliesTo: 'general' })
  const gain = pair('visible one', 'fail', 'pass')
  const loss = pair('visible two', 'pass', 'fail')
  const disputed = pair('contradictory', 'fail', 'pass')
  const later = task('later')
  const changed = task('changed', { goal: 'Changed rules', comparisons: [gain] })
  const incomplete = task('incomplete', { stage: 'failed', comparisons: [gain] })
  for (const run of [later, changed, incomplete]) records.put(run)
  for (const run of [first, first, second, later, changed, incomplete])
    assert.equal((await call(run, 'apply_method', saved)).result, 'referenced')
  records.put({
    ...first,
    comparisons: [
      gain,
      gain,
      { ...gain, original: undefined },
      { ...pair('disallowed', 'pass', 'pass'), error: 'private' },
      { ...pair('uncertain', 'pass', 'pass'), candidateVerdict: { status: 'uncertain', reason: 'private' } },
      { ...pair('unaccepted', 'pass', 'pass'), review: { status: 'revise', reason: 'private' } },
      { ...pair('holdout', 'pass', 'pass'), kind: 'validation' },
      { ...pair('ablation', 'pass', 'pass'), kind: 'ablation' },
      disputed,
      pair('contradictory', 'pass', 'pass'),
    ],
  })
  records.put({ ...second, comparisons: [{ ...loss, kind: 'regression' }, pair('steady', 'pass', 'pass')] })
  const item = await get(saved.id, later)
  assert.deepEqual(item.publicResult, { runId: second.id, original: 2, candidate: 1, total: 2 })
  assert.deepEqual(item.effectiveness!.tasks, {
    runs: 2,
    total: 3,
    original: 2,
    candidate: 2,
    improved: 1,
    regressed: 1,
  })
  assert.deepEqual(item.effectiveness!.feedback, { effective: 0, notApplicable: 0 })
  assert.deepEqual(item.effectiveness!.findings, [])
  assert.equal(item.effectiveness!.uses.referenced, 5)
  assert.match(item.effectiveness!.reasons.join(''), /不能归因/)
  assert.doesNotMatch(JSON.stringify(item), /PRIVATE|holdout|visible one/)
  const recall = memoryTool(later, records)
  const history = (await recall.execute({ runId: second.id })) as any
  assert.deepEqual(history.records[0].publicPairs, {
    total: 2,
    original: 2,
    candidate: 1,
    improved: 0,
    regressed: 1,
  })
  const old = (await recall.execute({ runId: changed.id })) as any
  assert.equal(old.records[0].publicPairs, undefined)
  records.put(task('new-reservation', { validation: { prompt: 'visible one', expected: 'hidden' } }))
  assert.equal((await get(saved.id, later)).effectiveness!.tasks.runs, 1)
})

test('discovery names duplicate and competing active entries without exposing stale, foreign or masked material', async (t) => {
  const { records, first, second, other, call, http, get } = fixture(t)
  const own = await call(first, 'save_knowledge', note)
  const copy = await call(first, 'save_knowledge', {
    ...note,
    title: '再检查',
    body: '\n' + note.body + '  ',
  })
  const opposite = await call(first, 'save_knowledge', { ...note, body: '必须按字段分组之后再排序。' })
  await call(other, 'save_knowledge', { ...note, title: 'foreign-name' })
  await call(first, 'save_knowledge', { ...note, title: 'PRIVATE NOTE', kind: 'experience' })
  const filter = (finding: string) => call(second, 'search_knowledge', { finding })
  assert.deepEqual(
    new Set((await filter('duplicate')).items.map((x: KnowledgeItem) => x.id)),
    new Set([own.id, copy.id]),
  )
  assert.deepEqual(
    new Set((await filter('conflict')).items.map((x: KnowledgeItem) => x.id)),
    new Set([own.id, opposite.id]),
  )
  const item = await get(own.id)
  assert.equal(item.effectiveness!.related.length, 2)
  assert.doesNotMatch(JSON.stringify(item), /foreign-name|PRIVATE/)
  assert.ok((await filter('unknown')).error)
  assert.ok((await call(first, 'search_knowledge', { feedback: 'forged' })).error)
  const changed = task('changed', { reference: '新政策' })
  records.put(changed)
  const stale = await call(changed, 'search_knowledge', { finding: 'stale' })
  assert.equal(stale.items.length, 4)
  assert.equal(stale.items[0].effectiveness.related.length, 0)
  assert.ok((await call(changed, 'apply_method', own)).error)
  await http('/' + opposite.id + '/review', { runId: first.id, version: 1, enabled: false })
  assert.deepEqual((await filter('conflict')).items, [])
  assert.equal((await filter('inactive')).items[0].id, opposite.id)
  records.put(task('reserved', { validation: { prompt: '新保留题', expected: '再检查' } }))
  assert.deepEqual((await filter('duplicate')).items, [])
  assert.equal((await get(copy.id)).effectiveness, undefined)
  assert.equal((await get(own.id)).effectiveness!.related.length, 0)
  await http('/' + copy.id + '/feedback', { version: 1, runId: first.id, result: 'effective' }, 404)
})

test('version 2 migration retains the latest test gate and all distinct retry outcomes without counting replays', async (t) => {
  const { records, first, get, call, dir, http } = fixture(t)
  const saved = await call(first, 'save_knowledge', { ...note, script: 'print(123)' })
  const store = () => knowledgeStore(records)
  const testReceipt = (result: 'pass' | 'error' | 'mismatch', fingerprint = 'synthetic-fingerprint') =>
    store().finish(first, saved.id, saved.version, { operation: 'test', result, fingerprint })
  testReceipt('pass')
  closeKnowledge(records)
  const file = join(dir, 'knowledge.sqlite')
  const old = new DatabaseSync(file)
  try {
    old.exec('DROP TABLE method_feedback; ALTER TABLE method_observations RENAME TO fixture')
    methodTables(old)
    old.exec(
      'INSERT INTO method_observations SELECT * FROM fixture; DROP TABLE fixture; PRAGMA user_version=2',
    )
  } finally {
    old.close()
  }
  assert.equal((await get(saved.id)).lastTest?.result, 'pass')
  testReceipt('error')
  testReceipt('error')
  assert.throws(() => store().ready(first, saved.id, saved.version), /test_method/)
  testReceipt('mismatch', 'second-public-case')
  testReceipt('pass')
  for (const result of ['error', 'error', 'completed'] as const) {
    store().finish(first, saved.id, saved.version, {
      operation: 'apply',
      result,
      fingerprint: 'trial-fingerprint',
    })
  }
  closeKnowledge(records)
  const item = await get(saved.id)
  assert.deepEqual(item.effectiveness!.tests, { pass: 1, mismatch: 1, error: 1 })
  assert.deepEqual(item.effectiveness!.uses, { referenced: 0, completed: 1, error: 1 })
  assert.equal(item.lastTest?.result, 'pass')
  assert.equal(item.lastUse?.result, 'completed')
  assert.equal(item.applications, 1)
  assert.ok(item.effectiveness!.findings.includes('mixed'))
  assert.equal((await call(first, 'search_knowledge', { finding: 'failure' })).items[0].id, saved.id)
  assert.doesNotMatch(JSON.stringify(item), /fingerprint|second-public-case/)
  await http('/' + saved.id + '/feedback', { version: 1, runId: first.id, result: 'effective' })
  await http('/' + saved.id + '/delete', { version: 1 })
  closeKnowledge(records)
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    assert.equal(db.prepare('PRAGMA user_version').get()!.user_version, 3)
    assert.equal(db.prepare('SELECT count(*) AS n FROM method_observations').get()!.n, 0)
    assert.equal(db.prepare('SELECT count(*) AS n FROM method_feedback').get()!.n, 0)
  } finally {
    db.close()
  }
})
