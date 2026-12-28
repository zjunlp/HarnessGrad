import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import Fastify from 'fastify'
import type { Comparison, Run, TaskService } from '../contract.ts'
import { checkOperations } from '../src/evaluation/service.ts'
import type { KnowledgeItem } from '../src/knowledge-contract.ts'
import { rules, sameRules } from '../src/knowledge-state.ts'
import { closeKnowledge, knowledgeStore } from '../src/knowledge-store.ts'
import { authorizedReview, knowledgeTools, registerKnowledge } from '../src/knowledge.ts'
import { memoryTool, recallProject } from '../src/project-memory.ts'
import { methodAccess } from '../src/planner-tools.ts'
import { caseKey, Records } from '../src/records.ts'
import { citedDocuments } from './knowledge-rules-fixture.ts'
import { formats } from '../src/store-schema.ts'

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
    executionEnvironment: 'fixture-environment',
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
  const answer = (status: string) => ({
    output: status === 'pass' ? 'PRIVATE answer' : 'PRIVATE incorrect output',
    skillRead: true,
    durationMs: 1,
  })
  return {
    kind: 'development',
    source: 'user',
    check: { prompt, expected: 'PRIVATE answer', label: 'label', purpose: 'purpose', match: 'exact' },
    original: answer(original),
    candidate: answer(candidate),
    originalVerdict: { status: original, reason: 'PRIVATE reason' },
    candidateVerdict: { status: candidate, reason: 'PRIVATE reason' },
  }
}

function fixture(t: TestContext) {
  const old = process.env.HG_CUSTOMIZATION_DIR
  const dir = mkdtempSync(join(tmpdir(), 'hg-method-evidence-'))
  process.env.HG_CUSTOMIZATION_DIR = dir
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
    if (old === undefined) delete process.env.HG_CUSTOMIZATION_DIR
    else process.env.HG_CUSTOMIZATION_DIR = old
    rmSync(dir, { recursive: true, force: true })
  })
  async function http(path: string, payload?: object, status = 200) {
    const response = await app.inject({
      method: payload ? 'POST' : 'GET',
      url: '/api/customization/knowledge' + path,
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

test('sharing checks each receiving session separately and rechecks changes before use', async t => {
  const { first, other, records, call, http } = fixture(t)
  const open = task('open', { projectId: other.projectId, goalAllowOutboundSearch: true })
  records.put(open)
  const saved = await call(first, 'save_knowledge', note)
  const { id, version } = saved
  await http('/' + id + '/share', { version, shared: true, targetProjectId: other.projectId })
  const reader = knowledgeTools(other, records).find(tool => tool.name === 'read_knowledge')!
  assert.ok(methodAccess in reader)
  const item = await reader.execute({ id })
  const permit = (reader[methodAccess] as import('../src/planner-tools.ts').MethodProvider)
    .permission(item, {}, 'read_knowledge')
  assert.ok(permit())
  assert.equal((await call(other, 'read_knowledge', { id })).body, note.body)
  assert.equal((await call(other, 'apply_method', saved)).result, 'referenced')
  assert.deepEqual((await call(open, 'search_knowledge')).items, [])
  assert.ok((await call(open, 'read_knowledge', { id })).error)
  assert.ok((await call(open, 'apply_method', saved)).error)
  records.put({ ...other, goalAllowOutboundSearch: true })
  assert.equal(permit(), false)
  assert.deepEqual((await call(other, 'search_knowledge')).items, [])
  assert.ok((await call(other, 'apply_method', saved)).error)
})

test('deactivation and revision preserve prior local observations until content is withdrawn', async t => {
  const { first, records, call, http } = fixture(t)
  const saved = await call(first, 'save_knowledge', note)
  await call(first, 'apply_method', saved)
  const reader = knowledgeTools(first, records).find(tool => tool.name === 'read_knowledge')!
  assert.ok(methodAccess in reader)
  const item = await reader.execute(saved)
  const permit = (reader[methodAccess] as import('../src/planner-tools.ts').MethodProvider)
    .permission(item, saved, 'read_knowledge')
  const { id, version } = saved
  await http('/' + id + '/review', { runId: first.id, version, enabled: false })
  assert.ok(permit())
  assert.ok((await call(first, 'apply_method', saved)).error)
  await http('/' + id + '/review', { runId: first.id, version, enabled: true })
  const { kind: _, ...text } = note
  const next = await call(first, 'revise_knowledge', { ...saved, ...text, body: '先明确输入时区，再排序。' })
  assert.equal(next.version, version + 1)
  assert.ok(permit())
  const old = await call(first, 'read_knowledge', saved)
  assert.equal(old.historical, true)
  assert.equal(old.editable, false)
  assert.deepEqual(old.effectiveness.references, [first.id])
  await http('/' + id + '/delete', { version: next.version })
  assert.equal(permit(), false)
})

test('recalling one authorized comparison survives an unrelated withdrawal and stops on its own withdrawal', async t => {
  const { first, second, records } = fixture(t)
  const group = (id: string) => ({
    id, label: id, purpose: 'development' as const,
    mandatory: true, caseCount: 1, allowOutboundSearch: true, allowDistribution: true,
  })
  first.materialGroups = [{ ...group('past'), revokedAt: 12 }, group('present')]
  first.comparisons = ['past', 'present'].map(materialGroupId => ({
    ...pair(materialGroupId, 'fail', 'pass'), materialGroupId,
  }))
  records.put(first)
  const args = { runId: first.id }
  const value = recallProject(second, records, args)
  assert.deepEqual(value.records[0]?.examples?.map(example => example.prompt), ['present'])
  assert.equal(value.records[0].goal, undefined)
  const reader = knowledgeTools(second, records).find(tool => tool.name === 'read_knowledge')!
  assert.ok(methodAccess in reader)
  const permit = (reader[methodAccess] as import('../src/planner-tools.ts').MethodProvider)
    .permission(value, args, 'recall_project')
  assert.ok(permit())
  assert.ok(authorizedReview(second, records, permit.grants))
  assert.doesNotMatch(JSON.stringify(value), /record\//)
  first.materialGroups[1].revokedAt = 13
  records.put(first)
  assert.equal(permit(), false)
  assert.equal(authorizedReview(second, records, permit.grants), false)
  assert.deepEqual(recallProject(second, records, args).records, [])
})

test('recall keeps the originating permissions for an opinion without binding independent public evidence to them', async t => {
  const { first, second, other, records, call, http } = fixture(t)
  const { id, version } = await call(other, 'save_knowledge', note)
  const share = (shared: boolean) => http('/' + id + '/share', { version, shared, targetProjectId: first.projectId })
  await share(true)
  function reader(run: Run) {
    const tool = knowledgeTools(run, records).find(tool => tool.name === 'read_knowledge')!
    assert.ok(methodAccess in tool)
    return tool[methodAccess] as import('../src/planner-tools.ts').MethodProvider
  }
  const read = await call(first, 'read_knowledge', { id })
  const opinion = reader(first).permission(read, { id }, 'read_knowledge')
  first.comparisons = [pair('independent example', 'fail', 'pass')]
  first.selectionRationale = {
    decision: 'keep', candidate: 0, revision: 1, reason: 'advice derived from shared material',
    reasonGrants: [...opinion.grants ?? []],
  }
  records.put(first)
  const args = { runId: first.id }
  const value = recallProject(second, records, args)
  assert.partialDeepStrictEqual(value.records[0].opinions?.[0], { text: first.selectionRationale.reason })
  const permit = reader(second).permission(value, args, 'recall_project')
  assert.ok(permit())
  await share(false)
  assert.equal(authorizedReview(second, records, permit.grants), false)
  const row = recallProject(second, records, args).records[0]
  assert.equal(row.examples?.[0].prompt, 'independent example')
  assert.ok(row.opinions?.[0].withheld)
  assert.doesNotMatch(JSON.stringify(row), /advice derived/)
})

test('withdrawing one application removes its measurements and feedback without hiding the shared method', async t => {
  const { first, second, records, call, http, get } = fixture(t)
  const saved = await call(first, 'save_knowledge', note)
  second.materialGroups = [{
    id: 'extra', label: 'extra', purpose: 'development',
    mandatory: true, caseCount: 1, allowOutboundSearch: true, allowDistribution: true,
  }]
  for (const run of [first, second]) {
    run.comparisons = [pair(run.id, 'fail', 'pass')]
    records.put(run)
    assert.equal((await call(run, 'apply_method', saved)).result, 'referenced')
    await http('/' + saved.id + '/feedback', { version: 1, runId: run.id, result: 'effective' })
  }
  const reader = knowledgeTools(first, records).find(tool => tool.name === 'read_knowledge')!
  assert.ok(methodAccess in reader)
  const value = await reader.execute({ id: saved.id })
  const permit = (reader[methodAccess] as import('../src/planner-tools.ts').MethodProvider).permission(value, {}, 'read_knowledge')
  assert.ok(permit())
  assert.deepEqual((await get(saved.id)).effectiveness!.references, [second.id, first.id])
  second.materialGroups[0].revokedAt = 12
  records.put(second)
  for (const item of [await get(saved.id), await call(first, 'read_knowledge', { id: saved.id })]) {
    assert.equal(item.body, note.body)
    assert.deepEqual(item.effectiveness.references, [first.id])
    assert.equal(permit(), false)
    assert.equal(authorizedReview(first, records, permit.grants), false)
    assert.equal(item.effectiveness.feedback.effective, 1)
    assert.equal(item.effectiveness.uses.referenced, 1)
  }
})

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
  await http(url, { version: 1, runId: second.id, result: 'effective', reason: 'Verified in the updated template' })
  assert.deepEqual((await get(id)).effectiveness!.feedback, {
    effective: 2,
    notApplicable: 0,
    current: 'effective',
  })
  await rate(second, 'clear')
  const corrections = (await get(id)).effectiveness!.feedbackHistory.filter(row => row.runId === second.id)
  assert.deepEqual(corrections.map(row => row.result), ['clear', 'effective', 'not_applicable'])
  assert.equal(corrections[1].reason, 'Verified in the updated template')
  await http(url, { version: 1, runId: first.id, result: 'effective', reason: 'Authorization: Bearer secret-token-123' }, 400)
  assert.deepEqual((await get(id, second)).effectiveness!.feedback, { effective: 1, notApplicable: 0 })
  await http('/' + id + '/share', { targetProjectId: 'different', version: 1, shared: true })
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
  const original = await call(first, 'read_knowledge', saved)
  assert.equal(original.body, note.body)
  assert.equal(original.historical, true)
  assert.equal(original.editable, false)
  assert.deepEqual(original.effectiveness.feedbackHistory, versions[1].effectiveness.feedbackHistory)
  assert.ok((await call(other, 'read_knowledge', saved)).error)
})

test('sharing targets a single recipient and deletion preserves each project’s own receipts without the content', async (t) => {
  const { first, other, records, call, http, get } = fixture(t)
  const third = task('third', { projectId: 'third-project' })
  records.put(third)
  const saved = await call(first, 'save_knowledge', { ...note, appliesTo: 'general' })
  const url = '/' + saved.id
  const request = { version: 1, shared: true }
  await http(url + '/share', request, 400)
  await http(url + '/share', { ...request, targetProjectId: first.projectId }, 400)
  await http(url + '/share', { ...request, targetProjectId: 'absent' }, 404)
  const share = (row: Run, shared: boolean) =>
    http(url + '/share', { version: 1, shared, targetProjectId: row.projectId })
  await share(other, true)
  assert.deepEqual((await get(saved.id)).sharedWith, [other.projectId])
  assert.deepEqual((await call(third, 'search_knowledge')).items, [])
  assert.ok((await call(third, 'apply_method', saved)).error)
  await http('/project/third' + url, undefined, 404)
  await share(third, true)
  assert.equal((await get(saved.id, other)).sharedWith, undefined)
  assert.doesNotMatch(JSON.stringify(await call(other, 'read_knowledge', { id: saved.id })), /third-project/)
  assert.equal((await call(other, 'apply_method', saved)).result, 'referenced')
  await http(url + '/feedback', { runId: other.id, version: 1, result: 'not_applicable' })
  await http(url + '/feedback', { runId: third.id, version: 1, result: 'effective' })
  assert.ok((await call(first, 'delete_knowledge', saved)).error)
  await share(other, false)
  assert.deepEqual((await get(saved.id)).sharedWith, [third.projectId])
  assert.ok((await call(other, 'read_knowledge', { id: saved.id })).error)
  assert.equal((await call(third, 'read_knowledge', { id: saved.id })).body, note.body)
  const before = await http('/project/other')
  assert.deepEqual(before.retired, [{
    ...saved, applications: 1, observations: 0,
    feedback: { effective: 0, notApplicable: 1, current: 'not_applicable' },
  }])
  assert.deepEqual((await http('/project/third')).retired, [])
  await share(other, true)
  assert.deepEqual((await http('/project/other')).retired, [])
  assert.equal((await get(saved.id, other)).effectiveness!.feedback.notApplicable, 1)
  await http(url + '/delete', { version: 1 })
  assert.deepEqual(await http('/project/other'), before)
  const thirdHistory = await http('/project/third')
  assert.equal(thirdHistory.retired[0].feedback.current, 'effective')
  assert.equal(thirdHistory.retired[0].feedback.notApplicable, 0)
  assert.equal(thirdHistory.retired[0].applications, 0)
  assert.doesNotMatch(JSON.stringify(thirdHistory), /分组前检查|事件时间|different|local/)
  assert.deepEqual((await http('/project/first')).retired, [])
  await http(url + '/feedback', { runId: other.id, version: 1, result: 'effective' }, 404)
  await http(url + '/feedback', { runId: other.id, version: 1, result: 'clear' })
  assert.equal((await http('/project/other')).retired[0].feedback.notApplicable, 0)
  assert.equal((await http('/project/third')).retired[0].feedback.effective, 1)
  assert.deepEqual(await call(other, 'search_knowledge'), { items: [] })
})

test('removing one session hides only its tests and leaves the other observations accessible', async t => {
  const { records, first, second, call, get } = fixture(t)
  const { id, version } = await call(first, 'save_knowledge', { ...note, script: 'print(123)' })
  const store = knowledgeStore(records)
  const sample = { operation: 'test' as const, result: 'pass' as const, receipt: { observationId: 'sample' } }
  store.finish(first, id, version, sample)
  store.finish(second, id, version, sample)
  assert.equal((await get(id)).lastTest?.runId, second.id)
  second.materialGroups = [{
    id: 'extra', label: 'extra', purpose: 'development',
    mandatory: true, caseCount: 1, allowOutboundSearch: true, allowDistribution: true, revokedAt: 12,
  }]
  records.put(second)
  const item = await get(id)
  assert.equal(item.effectiveness!.tests.pass, 1)
  assert.equal(item.lastTest?.runId, first.id)
  assert.deepEqual(item.effectiveness!.observations.map(row => row.runId), [first.id])
  assert.ok(store.ready(first, id, version).authorized)
})

test('reauthorization keeps prior outcomes without restoring access to earlier receipts or in-flight execution', async (t) => {
  const { first, other, records, call, http, get } = fixture(t)
  const saved = await call(first, 'save_knowledge', { ...note, script: 'print(123)' })
  const store = knowledgeStore(records)
  const { id, version } = saved
  const grant = () => http('/' + id + '/authorize', { runId: other.id, version, enabled: true })
  const share = (shared: boolean) => http('/' + id + '/share', { version, shared, targetProjectId: other.projectId })
  const sample = { operation: 'test' as const, result: 'pass' as const, receipt: { observationId: 'test' } }
  await share(true)
  await grant()
  const firstGrant = store.generation(other, id, version)
  store.finish(other, id, version, sample, firstGrant)
  await share(true)
  assert.equal((await get(id, other)).lastTest?.result, 'pass')
  await share(false)
  await share(true)
  assert.equal((await get(id, other)).authorized, false)
  await grant()
  assert.equal((await get(id, other)).effectiveness!.tests.pass, 1)
  assert.ok(store.ready(other, id, version).authorized)
  assert.equal((await get(id, other)).lastTest?.receipt, undefined)
  assert.throws(() => store.finish(other, id, version, sample, firstGrant), /授权发生变更/)
  store.finish(other, id, version, { ...sample, receipt: { observationId: 'new' } }, store.generation(other, id, version))
  assert.equal((await get(id, other)).lastTest?.receipt?.observationId, 'new')
  assert.equal((await get(id, other)).lastTest?.result, 'pass')
})

test('a development method database is left untouched', async t => {
  const { first, records, call, dir } = fixture(t)
  const saved = await call(first, 'save_knowledge', note)
  closeKnowledge(records)
  const db = new DatabaseSync(join(dir, 'knowledge.sqlite'))
  try {
    db.exec('PRAGMA user_version=6')
    assert.throws(() => knowledgeStore(records), /数据库版本/)
    assert.equal(db.prepare('PRAGMA user_version').get()!.user_version, 6)
    assert.equal(db.prepare('SELECT id FROM entries').get()!.id, saved.id)
  } finally {
    db.close()
  }
})

test('optional experience citations are self-reported once per run and never reveal other projects’ use', async (t) => {
  const { first, second, other, records, call, get, http } = fixture(t)
  const saved = await call(first, 'save_knowledge', { ...note, kind: 'experience' })
  const script = await call(first, 'save_knowledge', { ...note, script: 'print(1)' })
  const cite = (run: Run) => call(run, 'cite_knowledge', saved)
  assert.ok((await call(first, 'cite_knowledge', script)).error)
  assert.ok((await call(first, 'cite_knowledge', { ...saved, result: 'effective' })).error)
  assert.ok((await call(first, 'cite_knowledge', { ...saved, runId: other.id })).error)
  assert.ok((await call(first, 'cite_knowledge', { ...saved, version: 2 })).error)
  assert.ok((await cite(other)).error)
  await call(first, 'search_knowledge', { kind: 'experience' })
  await call(first, 'read_knowledge', { id: saved.id })
  assert.equal((await get(saved.id)).applications, 0)
  assert.equal((await cite(first)).result, 'referenced')
  assert.equal((await cite(first)).result, 'referenced')
  records.put({ ...first, comparisons: [pair('source public task', 'fail', 'pass')] })
  const share = (shared: boolean) => http('/' + saved.id + '/share', { version: 1, shared, targetProjectId: 'different' })
  await share(true)
  const empty = await get(saved.id, other)
  assert.equal(empty.applications, 0)
  assert.equal(empty.effectiveness!.uses.referenced, 0)
  assert.deepEqual(empty.effectiveness!.references, [])
  assert.equal((await cite(other)).result, 'referenced')
  records.put({ ...other, comparisons: [pair('target public task', 'pass', 'fail')] })
  const source = await get(saved.id, second)
  assert.equal(source.applications, 1)
  assert.deepEqual(source.effectiveness!.uses, { referenced: 1, completed: 0, error: 0 })
  assert.deepEqual(source.effectiveness!.references, [first.id])
  assert.match(source.effectiveness!.reasons.join(''), /自报引用该经验/)
  const target = await call(other, 'read_knowledge', { id: saved.id })
  assert.deepEqual(target.effectiveness.references, [other.id])
  assert.equal(target.effectiveness.tasks, undefined)
  assert.doesNotMatch(JSON.stringify(target), /first|second|local|source public task/)
  assert.equal((await get(saved.id, other)).applications, 1)
  assert.equal((await http('/' + saved.id)).item.applications, 2)
  assert.equal((await cite({ ...other, goal: 'new requirements' })).result, 'referenced')
  await http('/' + saved.id + '/review', { version: 1, runId: other.id, enabled: false })
  assert.ok((await cite(other)).error)
  await share(false)
  assert.deepEqual(await cite(other), await call(other, 'cite_knowledge', { id: 'missing', version: 1 }))
  assert.equal((await get(saved.id)).applications, 1)
})

test('a change to the same input remains visible on this branch without granting or blocking use', async (t) => {
  const { first, second, records, get, call } = fixture(t)
  const trial = 'priority support'
  const source = { ...first, trial, exact: true, expected: 'PRIVATE answer', comparisons: [pair(trial, 'fail', 'pass')] }
  records.put(source)
  const saved = await call(source, 'save_knowledge', { ...note, kind: 'experience' })
  const generic = await call(source, 'save_knowledge', { ...note, appliesTo: 'general' })
  await call(source, 'cite_knowledge', saved)
  const corrected = { ...second, parentId: source.id, trial, exact: true, expected: 'PRIVATE incorrect output' }
  const otherTrial = task('different-public-input', { trial: 'another issue', parentId: source.id })
  const child = task('later', { trial: 'another issue', parentId: corrected.id })
  for (const run of [corrected, child, otherTrial]) records.put(run)
  assert.equal((await get(saved.id, otherTrial)).contextChanged, undefined)
  for (const current of [corrected, child]) {
    const seen = await call(current, 'read_knowledge', { id: saved.id })
    assert.equal(seen.state, 'active')
    assert.equal(seen.body, note.body)
    assert.ok(seen.effectiveness.findings.includes('context_changed'))
    assert.equal((await call(current, 'cite_knowledge', saved)).result, 'referenced')
    assert.equal((await get(generic.id, current)).contextChanged, undefined)
    const result = recallProject(current, records, { runId: source.id }).records[0]
    assert.equal(result.publicCheckChanged, true)
    assert.equal(result.examples?.[0].expected, source.expected)
    assert.equal(result.publicPairs?.improved, 1)
    assert.equal(current.comparisons, undefined)
  }
})

test('public comparator identity includes the plan, exactness and file outputs without treating new inputs as edits', () => {
  const trial = 'public user example'
  const first = task('original', { trial, expected: 'answer', exact: true })
  const scoring = { criteria: [{ id: 'score', kind: 'text' as const, requirement: 'result', expected: 'abc' }] }
  const revised = { ...first, exact: false, scoring }
  assert.equal(sameRules(first, { ...first, exact: false }), false)
  assert.equal(sameRules(first, { ...first, expected: 'correction' }), false)
  assert.equal(sameRules(first, { ...first, expected: 'correction', trial: 'another task' }), true)
  const previous = task('prior', { trial, comparisons: [pair(trial, 'fail', 'pass')] })
  const modified = structuredClone(previous)
  modified.comparisons![0].check.expected = 'different user expectation'
  assert.equal(sameRules(previous, modified), false)
  assert.equal(sameRules(first, task('removed', { trial })), false)
  assert.equal(sameRules(first, revised), false)
  assert.equal(sameRules(revised, { ...revised, scoring: { criteria: [
    { expected: 'abc', requirement: 'result', id: 'score', kind: 'text' },
  ] } }), true)
  assert.equal(sameRules(revised, { ...revised, scoring: { criteria: [
    { ...scoring.criteria[0], expected: 'changed' },
  ] } }), false)
  const fileTask = { inputs: { 'data.txt': 'one' }, outputs: { 'out.csv': '1,2' } }
  const file = task('file', { trial, fileTask })
  assert.equal(sameRules(file, { ...file, fileTask: {
    ...fileTask, deliverables: ['out.csv'], reply: 'optional',
  } }), true)
  assert.equal(sameRules(file, { ...file, fileTask: { ...fileTask, reply: 'forbidden' } }), false)
  const withoutReference = { ...fileTask, outputs: {}, deliverables: ['out.csv', 'readme.txt'] }
  const declared = { ...file, fileTask: withoutReference }
  assert.equal(sameRules(declared, { ...file, fileTask: {
    ...withoutReference, deliverables: ['readme.txt', 'out.csv'],
  } }), true)
  assert.equal(sameRules(declared, { ...file, fileTask: {
    ...withoutReference, deliverables: ['renamed.csv', 'readme.txt'],
  } }), false)
  assert.equal(sameRules(file, { ...file, fileTask: { ...fileTask, outputs: { 'out.csv': '2,1' } } }), false)
  assert.equal(sameRules(file, { ...file, fileTask: {
    ...fileTask, evaluators: { 'out.csv': { kind: 'csv', absoluteTolerance: 1 } },
  } }), false)
  assert.equal(sameRules(file, { ...file, fileTask: {
    inputs: { 'data.txt': 'two' }, outputs: { 'out.csv': '2,1' },
  } }), true)
  assert.doesNotMatch(rules(revised), /public user example|abc|answer/)
})

test('a service grading reversal preserves input identity and marks the prior conditions', async t => {
  const { first, second, records, call, get } = fixture(t)
  const trial = '按当前流程处理订单'
  const service = (expect?: 'required' | 'forbidden'): TaskService => ({
    initial: 'draft',
    routes: [
      { method: 'POST', path: '/confirm', response: 'done', to: 'sent', expect },
      { method: 'GET', path: '/list', response: 'orders' },
    ],
  })
  const fileTask = { inputs: {}, outputs: {}, service: service('required') }
  const row = pair(trial, 'fail', 'pass')
  row.check.fileTask = fileTask
  row.original!.service = { calls: [], state: 'draft' }
  row.candidate!.service = { calls: [{ method: 'POST', path: '/confirm', status: 200 }], state: 'sent' }
  const source = { ...first, trial, fileTask, comparisons: [row] }
  const revised = (service: TaskService) => ({ ...second, trial, parentId: first.id, fileTask: { ...fileTask, service } })
  const next = revised(service('forbidden'))
  records.put(source)
  records.put(next)
  const saved = await call(source, 'save_knowledge', note)
  await call(source, 'apply_method', saved)
  const grades = (s: TaskService) => [row.original!, row.candidate!].map(answer => checkOperations(s, answer, true).status)
  assert.deepEqual(grades(fileTask.service), ['fail', 'pass'])
  assert.deepEqual(grades(next.fileTask.service), ['pass', 'fail'])
  assert.equal(caseKey(trial, fileTask), caseKey(trial, next.fileTask))
  assert.equal((await get(saved.id, next)).contextChanged, true)
  assert.equal((await call(next, 'apply_method', saved)).result, 'referenced')
  assert.equal(recallProject(next, records, { runId: first.id }).records[0].sameRules, false)
  assert.equal(sameRules(source, revised(service())), false)
  const extended = revised({ ...service(), checks: [
    { finalState: 'sent' }, { method: 'POST', path: '/confirm', from: 'draft', to: 'sent', count: 1 },
  ] })
  const changed = structuredClone(extended)
  changed.fileTask.service.routes.reverse()
  changed.fileTask.service.checks!.reverse()
  assert.equal(sameRules(extended, changed), true)
  changed.fileTask.service.checks![0] = { method: 'POST', path: '/confirm', count: 2 }
  assert.equal(sameRules(extended, changed), false)
  changed.fileTask.service.checks![0] = extended.fileTask.service.checks![1]
  changed.fileTask.service.checks![1] = { finalState: 'draft' }
  assert.equal(sameRules(extended, changed), false)
})

test('same daily prompt with distinct files preserves only the public comparison in project history', async t => {
  const { first, second, records, call, get } = fixture(t)
  const trial = '请按日常要求整理。'
  const file = (body: string) => ({ inputs: { 'a.txt': body }, outputs: { 'b.txt': body + '-result' } })
  const row = pair(trial, 'fail', 'pass')
  row.check.fileTask = file('public')
  const validation = { prompt: trial, fileTask: file('reserved-content'), expected: 'reserved-result' }
  const held = pair(trial, 'fail', 'pass')
  held.kind = 'validation'
  Object.assign(held.check, validation)
  row.candidate!.output = validation.expected
  const source = { ...first, trial, dailyRequest: trial, fileTask: row.check.fileTask, comparisons: [row, held] }
  const current = { ...second, trial, dailyRequest: trial, parentId: first.id, fileTask: row.check.fileTask }
  records.put(source)
  records.put(current)
  const saved = await call(source, 'save_knowledge', note)
  await call(source, 'apply_method', saved)
  const args = { runId: first.id }
  const result = recallProject(current, records, args)
  const item = result.records[0]
  assert.equal(item.examples?.length, 1)
  assert.equal(item.examples?.[0].prompt, trial)
  assert.doesNotMatch(JSON.stringify(result), /reserved-content/)
  assert.equal(item.publicPairs?.improved, 1)
  assert.deepEqual((await get(saved.id, current)).effectiveness!.references, [source.id])
  const reader = knowledgeTools(current, records).find(t => t.name === 'read_knowledge')!
  assert.ok(methodAccess in reader)
  const permit = (reader[methodAccess] as import('../src/planner-tools.ts').MethodProvider)
    .permission({ ...result, remainingSeconds: 42 }, args, 'recall_project')
  assert.equal(permit(), true)
})

test('an improved first answer retains failed and uncertain repeats only in project history', async t => {
  const { first, second, records, call, get } = fixture(t)
  const row = pair('公开算术', 'fail', 'pass')
  const repeat = (id: string, status: 'pass' | 'fail' | 'uncertain'): Comparison => ({
    kind: row.kind, source: row.source, check: row.check, executionIds: { candidate: id },
    candidate: { ...row.candidate!, output: 'repeat-only-' + id },
    candidateVerdict: { status, reason: 'hidden-repeat-reason' },
  })
  row.repetitions = [repeat('one', 'fail'), repeat('two', 'fail'), repeat('two', 'fail'),
    repeat('three', 'uncertain'), repeat('four', 'pass'),
    { ...repeat('other-kind', 'pass'), kind: 'validation' }]
  const privateRow = { ...pair('sealed probe', 'fail', 'pass'), kind: 'validation' as const,
    repetitions: [repeat('private', 'fail')] }
  const saved = await call(first, 'save_knowledge', note)
  await call(first, 'apply_method', saved)
  records.put({ ...first, comparisons: [row, privateRow] })
  const history = recallProject(second, records, { runId: first.id }).records[0]
  const counts = { candidate: { pass: 1, fail: 2, uncertain: 1 } }
  assert.equal(history.publicPairs?.improved, 1)
  assert.equal(history.publicPairs?.total, 1)
  assert.deepEqual(history.publicPairs?.repeats, counts)
  assert.deepEqual(history.examples?.[0].repeats, counts)
  assert.doesNotMatch(JSON.stringify(history), /hidden-repeat-reason|repeat-only-|sealed probe/)
  assert.deepEqual((await get(saved.id, second)).effectiveness!.references, [first.id])
  assert.doesNotMatch(JSON.stringify(await call(second, 'search_knowledge')), /repeat_issue|repeats|improved/)
  for (const baselineId of ['other', 'missing']) {
    records.put({ ...first, comparisons: [row], baselineId })
    assert.equal(recallProject(second, records, { runId: first.id }).records[0].publicPairs, undefined)
    assert.deepEqual((await get(saved.id, second)).effectiveness!.references, [first.id])
  }
  const identical = { name: 'sample', markdown: 'test', summary: 'same' }
  records.put(task('start', { skills: [identical] }))
  records.put({ ...first, comparisons: [row], baselineId: 'start', skills: [identical] })
  assert.equal(recallProject(second, records, { runId: first.id }).records[0].replay, true)
  assert.deepEqual((await get(saved.id, second)).effectiveness!.references, [first.id])
  const assessment: NonNullable<Run['assessment']> = { comparison: 'repeat', fulfillment: 'met',
    contribution: 'unchanged', gains: 0, losses: 0 }
  for (const summary of [assessment, { ...assessment, comparison: 'gain' as const, scope: 'sourceOnly' as const }]) {
    records.put({ ...first, comparisons: [row], assessment: summary })
    assert.equal(recallProject(second, records, { runId: first.id }).records[0].publicPairs, undefined)
    assert.deepEqual((await get(saved.id, second)).effectiveness!.references, [first.id])
  }
})

test('the same answer graded both ways on a public repeat invalidates its first pair', async (t) => {
  const { first, second, records, call, get } = fixture(t)
  const saved = await call(first, 'save_knowledge', note)
  await call(first, 'apply_method', saved)
  const row = pair('公开算术', 'fail', 'pass')
  const repeat: Comparison = {
    kind: row.kind, source: row.source, check: row.check, executionIds: { candidate: 'second-answer' },
    candidate: row.candidate, candidateVerdict: { status: 'fail', reason: 'private reason' },
  }
  const history = (attempt: Comparison) => {
    records.put({ ...first, comparisons: [{ ...row, repetitions: [attempt] }] })
    return recallProject(second, records, { runId: first.id }).records[0]
  }
  const disputed = history(repeat)
  assert.equal(disputed.examples?.[0].assessment, 'conflict')
  assert.equal(disputed.publicPairs, undefined)
  assert.deepEqual((await get(saved.id, second)).effectiveness!.references, [first.id])
  const changed = history({ ...repeat, candidate: { ...row.candidate!, output: 'different' } })
  assert.equal(changed.publicPairs?.improved, 1)
  assert.equal(changed.publicPairs?.repeats?.candidate?.fail, 1)
  assert.deepEqual((await get(saved.id, second)).effectiveness!.references, [first.id])
})

test('identical outcomes with contradictory public grading contracts never count as a gain', async (t) => {
  const { first, second, records, get, call } = fixture(t)
  const saved = await call(first, 'save_knowledge', note)
  await call(first, 'apply_method', saved)
  const a = pair('disputed contract', 'fail', 'pass')
  const b = { ...a, check: { ...a.check, expected: 'revised output' } }
  for (const comparisons of [[a, b], [b, a]]) {
    records.put({ ...first, comparisons })
    const item = await get(saved.id, second)
    assert.equal(item.applications, 1)
    assert.deepEqual(item.effectiveness!.references, [first.id])
    const recall = await memoryTool(second, records).execute({ runId: first.id }) as any
    const record = recall.records[0]
    assert.equal(record.publicPairs?.total ?? 0, 0)
    assert.deepEqual(record.examples.map((item: any) => item.assessment), ['conflict', 'conflict'])
  }
})

test('a new answering environment keeps original comparisons with explicit context differences', async (t) => {
  const { first, second, records, get, call } = fixture(t)
  const saved = await call(first, 'save_knowledge', note)
  await call(first, 'apply_method', saved)
  records.put({ ...first, comparisons: [pair('same task', 'fail', 'pass')] })
  const another = { ...second, harness: 'pi' as const, harnessVersion: 'other version' }
  records.put(another)
  const item = await get(saved.id, another)
  assert.equal(item.state, 'active')
  assert.deepEqual(item.effectiveness!.references, [first.id])
  assert.equal(item.applications, 1)
  const result = await memoryTool(another, records).execute({ runId: first.id }) as any
  assert.equal(result.records[0].executionChanged, true)
  assert.equal(result.records[0].publicPairs.improved, 1)
  assert.equal(result.records[0].examples[0].candidateStatus, 'pass')
  for (const executionEnvironment of ['different-installation', undefined]) {
    const moved = { ...second, executionEnvironment }
    records.put(moved)
    const old = await memoryTool(moved, records).execute({ runId: first.id }) as any
    assert.equal(old.records[0].executionChanged, true)
    assert.equal(old.records[0].publicPairs.improved, 1)
    assert.deepEqual((await get(saved.id, moved)).effectiveness!.references, [first.id])
  }
})

test('rule versions track the cited URL and bytes, without depending on the order or number of citations', () => {
  const left = { ...task('left'), ...citedDocuments('old', 'new') }
  const right = { ...task('right'), ...citedDocuments('new', 'old') }
  for (const run of [left, right]) run.attempts[0].citations!.push(...run.attempts[1].citations!)
  right.attempts[0].citations!.push(...right.attempts[1].citations!)
  assert.equal(sameRules(left, right), true)
  assert.equal(rules(left), rules(right))
  assert.equal(sameRules(left, right, 2, 2), false)
  right.sources[1].url = right.evidence[1].url = 'https://example.invalid/unrelated'
  assert.equal(sameRules(left, right), false)
  assert.notEqual(rules(left), rules(right))
  right.sources.length = 0
  assert.equal(sameRules(right, right), false)
})

test('a finding alone is exploratory, while a cited abstract follows its archived text', () => {
  const source = { title: 'Research note', url: 'https://example.invalid/abstract', excerpt: 'Original' }
  const material = {
    sources: [source],
    evidence: [{ ...source, id: 'evidence-0', at: 1, kind: 'abstract' as const }],
  }
  const current = task('reading', {
    ...material,
    selectedAttempt: 1,
    attempts: [{ skills: [], changes: [], reason: 'No research adopted' }],
    findings: [{ id: 'f', at: 3, relation: 'supports', claim: 'rule', rationale: 'text', evidenceId: 'evidence-0' }],
  })
  const version = task('version', { ...citedDocuments('original'), ...material })
  assert.equal(sameRules(task('empty'), current), true)
  assert.equal(sameRules(version, current), false)
  const newer = structuredClone(version)
  newer.sources![0].excerpt = newer.evidence![0].excerpt = 'Correction'
  assert.ok(rules(newer))
  assert.equal(sameRules(version, newer), false)
})

test('a cited calculation identifies its code and output without adopting every mounted document', () => {
  const code = 'print(1)'
  const original = { ...task('original'), ...citedDocuments('old') }
  original.evidence[0] = {
    id: 'evidence-0', kind: 'analysis', sourceIds: ['source-0'], title: 'Calculation', at: 1,
    code, sha256: createHash('sha256').update(code).digest('hex'), excerpt: '1',
  }
  const refreshed = structuredClone(original)
  refreshed.sources = citedDocuments('refreshed', 'other').sources
  refreshed.evidence[0].sourceIds!.push('source-1')
  assert.equal(sameRules(original, refreshed), true)
  refreshed.evidence[0].excerpt = '2'
  assert.equal(sameRules(original, refreshed), false)
  refreshed.evidence[0].code = 'print(2)'
  assert.equal(rules(refreshed), '')
})

test('method references identify related tasks while project comparisons stay separate', async (t) => {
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
      { ...pair('identical output', 'fail', 'pass'), candidate: gain.original },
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
  assert.deepEqual(new Set(item.effectiveness!.references),
    new Set([first.id, second.id, later.id, changed.id, incomplete.id]))
  assert.doesNotMatch(JSON.stringify(item), /improved|regressed|publicResult|tasks/)
  assert.deepEqual(item.effectiveness!.feedback, { effective: 0, notApplicable: 0 })
  assert.deepEqual(item.effectiveness!.findings, [])
  assert.equal(item.effectiveness!.uses.referenced, 5)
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
  assert.equal(old.records[0].publicPairs.improved, 1)
})

test('reinstallation neither suppresses a completed public pair nor contributes a second observation', async (t) => {
  const { first, second, records, call, get } = fixture(t)
  const saved = await call(first, 'save_knowledge', note)
  await call(first, 'apply_method', saved)
  const gain = pair('visible development', 'fail', 'pass')
  const replay = {
    ...gain,
    original: undefined,
    originalVerdict: undefined,
    candidate: { ...gain.candidate!, output: 'installation-only value' },
  }
  const extra = { ...replay, check: { ...gain.check, prompt: 'unmatched replay' } }
  records.put({
    ...first,
    stage: 'ready',
    comparisons: [gain],
    delivery: { trial: replay, trials: [replay, extra] },
  }, Uint8Array.of(1))
  const item = await get(saved.id, second)
  assert.deepEqual(item.effectiveness!.references, [first.id])
  assert.equal(recallProject(second, records, { runId: first.id }).records[0].publicPairs?.improved, 1)
  const recall = await memoryTool(second, records).execute({ runId: first.id })
  assert.match(JSON.stringify(recall), /visible development/)
  assert.doesNotMatch(JSON.stringify(recall), /installation-only value|unmatched replay/)
  assert.ok((await call(second, 'save_knowledge', { ...note, body: 'Authorization: Bearer sk-secret-token' })).error)
})

test('discovery names duplicate and competing active entries without exposing foreign or masked material', async (t) => {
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
  const different = await call(changed, 'search_knowledge', { finding: 'context_changed' })
  assert.equal(different.items.length, 4)
  assert.equal((await call(changed, 'apply_method', own)).result, 'referenced')
  await http('/' + opposite.id + '/review', { runId: first.id, version: 1, enabled: false })
  assert.deepEqual((await filter('conflict')).items, [])
  assert.equal((await filter('inactive')).items[0].id, opposite.id)
  assert.equal((await filter('duplicate')).items.length, 2)
  assert.ok((await get(copy.id)).effectiveness)
  await http('/' + copy.id + '/feedback', { version: 1, runId: first.id, result: 'effective' }, 200)
})

test('the method store preserves actual retries and deduplicates replayed receipts', async (t) => {
  const { records, first, get, call, dir, http } = fixture(t)
  const saved = await call(first, 'save_knowledge', { ...note, script: 'print(123)' })
  const store = () => knowledgeStore(records)
  const testReceipt = (result: 'pass' | 'error' | 'mismatch', sample = 'synthetic-fingerprint') =>
    store().finish(first, saved.id, saved.version, { operation: 'test', result, receipt: { observationId: sample + result } })
  testReceipt('pass')
  closeKnowledge(records)
  const file = join(dir, 'knowledge.sqlite')
  assert.equal((await get(saved.id)).lastTest?.result, 'pass')
  assert.equal((await get(saved.id)).lastTest?.receipt, undefined)
  testReceipt('error')
  testReceipt('error')
  assert.ok(store().ready(first, saved.id, saved.version).authorized)
  testReceipt('mismatch', 'second-public-case')
  testReceipt('pass')
  for (const result of ['error', 'error', 'completed'] as const) {
    store().finish(first, saved.id, saved.version, {
      operation: 'apply',
      result,
      receipt: { observationId: 'trial-' + result },
    })
  }
  closeKnowledge(records)
  const item = await get(saved.id)
  assert.deepEqual(item.effectiveness!.tests, { pass: 1, mismatch: 1, error: 1 })
  assert.deepEqual(item.effectiveness!.uses, { referenced: 0, completed: 1, error: 1 })
  assert.equal(item.lastTest?.result, 'mismatch')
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
    assert.equal(db.prepare('PRAGMA user_version').get()!.user_version, formats.knowledge)
    assert.equal(db.prepare('SELECT count(*) AS n FROM applications').get()!.n, 1)
    assert.equal(db.prepare('SELECT count(*) AS n FROM method_observations').get()!.n, 5)
    assert.equal(db.prepare('SELECT count(*) AS n FROM method_feedback').get()!.n, 1)
    assert.equal(db.prepare('SELECT script FROM method_specs').get()!.script, null)
    assert.equal(db.prepare('SELECT body FROM revisions').get()!.body, '')
  } finally {
    db.close()
  }
})
