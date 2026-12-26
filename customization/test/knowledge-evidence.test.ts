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
import { knowledgeTools, registerKnowledge } from '../src/knowledge.ts'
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

test('a revoked script cannot reuse a test or return an old execution after reauthorization', async (t) => {
  const { first, other, records, call, http, get } = fixture(t)
  const saved = await call(first, 'save_knowledge', { ...note, script: 'print(123)' })
  const store = knowledgeStore(records)
  const { id, version } = saved
  const grant = () => http('/' + id + '/authorize', { runId: other.id, version, enabled: true })
  const share = (shared: boolean) => http('/' + id + '/share', { version, shared, targetProjectId: other.projectId })
  const sample = { operation: 'test' as const, result: 'pass' as const, fingerprint: 'test' }
  await share(true)
  await grant()
  const firstGrant = store.generation(other, id, version)
  store.finish(other, id, version, sample, firstGrant)
  await share(true)
  assert.equal(store.ready(other, id, version).lastTest?.result, 'pass')
  await share(false)
  await share(true)
  assert.equal((await get(id, other)).authorized, false)
  await grant()
  assert.equal((await get(id, other)).effectiveness!.tests.pass, 1)
  assert.throws(() => store.ready(other, id, version), /test_method/)
  assert.throws(() => store.finish(other, id, version, sample, firstGrant), /授权发生变更/)
  store.finish(other, id, version, sample, store.generation(other, id, version))
  assert.equal(store.ready(other, id, version).lastTest?.result, 'pass')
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
  assert.equal(empty.effectiveness!.tasks.total, 0)
  assert.equal(empty.publicResult, undefined)
  assert.equal((await cite(other)).result, 'referenced')
  records.put({ ...other, comparisons: [pair('target public task', 'pass', 'fail')] })
  const source = await get(saved.id, second)
  assert.equal(source.applications, 1)
  assert.deepEqual(source.effectiveness!.uses, { referenced: 1, completed: 0, error: 0 })
  assert.equal(source.effectiveness!.tasks.improved, 1)
  assert.equal(source.effectiveness!.tasks.regressed, 0)
  assert.match(source.effectiveness!.reasons.join(''), /自报引用该经验/)
  const target = await call(other, 'read_knowledge', { id: saved.id })
  assert.equal(target.effectiveness.tasks.improved, 0)
  assert.equal(target.effectiveness.tasks.regressed, 1)
  assert.match(target.effectiveness.reasons.join(''), /退步/)
  assert.doesNotMatch(JSON.stringify(target), /first|second|local|source public task/)
  assert.equal((await get(saved.id, other)).applications, 1)
  assert.equal((await http('/' + saved.id)).item.applications, 2)
  assert.ok((await cite({ ...other, goal: 'new requirements' })).error)
  await http('/' + saved.id + '/review', { version: 1, runId: other.id, enabled: false })
  assert.ok((await cite(other)).error)
  await share(false)
  assert.deepEqual(await cite(other), await call(other, 'cite_knowledge', { id: 'missing', version: 1 }))
  assert.equal((await get(saved.id)).applications, 1)
})

test('only adopting a new citation separates earlier method use from the final results', async (t) => {
  const { first, records, call, get } = fixture(t)
  const saved = await call(first, 'save_knowledge', { ...note, appliesTo: 'general' })
  const apply = (run: Run) => call(run, 'apply_method', saved)
  assert.equal((await apply(first)).result, 'referenced')
  const changed = { ...first, ...citedDocuments('updated'), comparisons: [pair('case', 'fail', 'pass')] }
  const browsed = { ...changed, selectedAttempt: undefined }
  records.put(browsed)
  assert.equal((await get(saved.id, browsed)).effectiveness!.tasks.improved, 1)
  records.put(changed)
  const unverified = await get(saved.id, changed)
  assert.equal(unverified.applications, 1)
  assert.equal(unverified.effectiveness!.tasks.total, 0)
  assert.equal(unverified.publicResult, undefined)
  assert.match(unverified.effectiveness!.reasons.join(''), /规则或资料版本不匹配/)
  assert.equal((await apply(changed)).result, 'referenced')
  const matched = await get(saved.id, changed)
  assert.equal(matched.applications, 1)
  assert.equal(matched.effectiveness!.uses.referenced, 1)
  assert.equal(matched.effectiveness!.tasks.improved, 1)
  assert.equal((await call(first, 'read_knowledge', { id: saved.id })).effectiveness.tasks.total, 0)
})

test('a changed public answer needs review, stays changed on descendants and never inherits the old gain', async (t) => {
  const { first, second, records, get, call, http } = fixture(t)
  const trial = 'priority support'
  const source = { ...first, trial, exact: true, expected: 'PRIVATE answer', comparisons: [pair(trial, 'fail', 'pass')] }
  records.put(source)
  const saved = await call(source, 'save_knowledge', { ...note, kind: 'experience' })
  const generic = await call(source, 'save_knowledge', { ...note, appliesTo: 'general' })
  await call(source, 'cite_knowledge', saved)
  await call(source, 'apply_method', generic)
  assert.equal((await get(saved.id)).effectiveness!.tasks.improved, 1)
  const corrected = { ...second, parentId: source.id, trial, exact: true, expected: 'PRIVATE incorrect output' }
  const otherTrial = task('different-public-input', { trial: 'another issue', parentId: source.id })
  const child = task('later', { trial: 'another issue', parentId: corrected.id })
  for (const run of [corrected, child, otherTrial]) records.put(run)
  assert.equal((await get(saved.id, otherTrial)).state, 'active')
  assert.equal((await get(saved.id, otherTrial)).effectiveness!.tasks.improved, 1)
  for (const current of [corrected, child]) {
    const seen = await call(current, 'read_knowledge', { id: saved.id })
    assert.equal(seen.state, 'review')
    assert.equal(seen.body, undefined)
    assert.equal(seen.editable, false)
    assert.equal(seen.deletable, false)
    assert.equal(seen.effectiveness.tasks.total, 0)
    assert.ok((await call(current, 'cite_knowledge', saved)).error)
    const { kind: _, ...fields } = note
    assert.ok((await call(current, 'revise_knowledge', { ...saved, ...fields })).error)
    assert.ok((await call(current, 'revise_knowledge', { ...saved, ...fields, appliesTo: 'general' })).error)
    assert.ok((await call(current, 'delete_knowledge', saved)).error)
    assert.equal((await get(generic.id, current)).state, 'active')
    assert.equal((await get(generic.id, current)).effectiveness!.tasks.total, 0)
    const result = await memoryTool(current, records).execute({ runId: source.id }) as any
    assert.equal(result.records[0].publicCheckChanged, true)
    assert.equal(result.records[0].examples, undefined)
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE|improved/)
  }
  await http('/' + saved.id + '/review', { runId: corrected.id, version: 1, enabled: true })
  assert.equal((await call(child, 'cite_knowledge', saved)).result, 'referenced')
  assert.equal((await get(saved.id, corrected)).effectiveness!.tasks.total, 0)
  assert.equal((await get(saved.id, source)).state, 'review')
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
  assert.equal(rules(first), rules({ ...first, validation: { prompt: trial, expected: 'private key' } }))
  assert.doesNotMatch(rules(revised), /public user example|abc|answer/)
})

test('a service grading reversal does not change the input but retires prior method gains', async t => {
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
  assert.equal((await get(saved.id, source)).effectiveness!.tasks.improved, 1)
  assert.equal((await get(saved.id, next)).state, 'review')
  assert.equal((await get(saved.id, next)).effectiveness!.tasks.total, 0)
  assert.match((await call(next, 'apply_method', saved)).error, /重新确认/)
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

test('same daily prompt with distinct files preserves only the public comparison and rechecks its history grant', async t => {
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
  const source = { ...first, trial, dailyRequest: trial, fileTask: row.check.fileTask, validation, comparisons: [row, held] }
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
  assert.equal((await get(saved.id, current)).effectiveness!.tasks.improved, 1)
  const reader = knowledgeTools(current, records).find(t => t.name === 'read_knowledge')!
  assert.ok(methodAccess in reader)
  const permit = (reader[methodAccess] as import('../src/planner-tools.ts').MethodProvider)
    .permission({ ...result, remainingSeconds: 42 }, args, 'recall_project')
  assert.equal(permit(), true)
  // Per Plan Section 4.2, a later run's holdout does not retroactively censor
  // completed public trials or project memory by word similarity.
  records.put({ ...current, validation: { prompt: trial, fileTask: row.check.fileTask } })
  assert.equal(permit(), true)
  assert.equal(recallProject(current, records, args).records[0].examples?.length, 1)
})

test('an improved first answer keeps its failed, uncertain and invalid repeats in recall and method history', async t => {
  const { first, second, records, call, get } = fixture(t)
  const row = pair('公开算术', 'fail', 'pass')
  const repeat = (id: string, status: 'pass' | 'fail' | 'uncertain'): Comparison => ({
    kind: row.kind, source: row.source, check: row.check, executionIds: { candidate: id },
    candidate: { ...row.candidate!, output: 'repeat-only-' + id },
    candidateVerdict: { status, reason: 'hidden-repeat-reason' },
  })
  const invalid = repeat('invalid', 'fail')
  invalid.reassessment = { outcome: 'invalid', reason: 'invalid criterion' }
  row.repetitions = [repeat('one', 'fail'), repeat('two', 'fail'), repeat('two', 'fail'),
    repeat('three', 'uncertain'), repeat('four', 'pass'), invalid,
    { ...repeat('other-kind', 'pass'), kind: 'validation' }]
  const privateRow = { ...pair('sealed probe', 'fail', 'pass'), kind: 'validation' as const,
    repetitions: [repeat('private', 'fail')] }
  const saved = await call(first, 'save_knowledge', note)
  await call(first, 'apply_method', saved)
  records.put({ ...first, comparisons: [row, privateRow] })
  const history = recallProject(second, records, { runId: first.id }).records[0]
  const counts = { candidate: { pass: 1, fail: 2, uncertain: 1, invalid: 1 } }
  assert.equal(history.publicPairs?.improved, 1)
  assert.equal(history.publicPairs?.total, 1)
  assert.deepEqual(history.publicPairs?.repeats, counts)
  assert.deepEqual(history.examples?.[0].repeats, counts)
  assert.doesNotMatch(JSON.stringify(history), /hidden-repeat-reason|repeat-only-|sealed probe/)
  const methods = (await call(second, 'search_knowledge', { finding: 'repeat_issue' })).items
  assert.equal(methods[0].id, saved.id)
  assert.equal(methods[0].effectiveness.tasks.total, 1)
  assert.deepEqual(methods[0].effectiveness.tasks.repeats, counts)
  for (const baselineId of ['other', 'missing']) {
    records.put({ ...first, comparisons: [row], baselineId })
    assert.equal(recallProject(second, records, { runId: first.id }).records[0].publicPairs, undefined)
    assert.equal((await get(saved.id, second)).effectiveness!.tasks.total, 0)
  }
  const identical = { name: 'sample', markdown: 'test', summary: 'same' }
  records.put(task('start', { skills: [identical] }))
  records.put({ ...first, comparisons: [row], baselineId: 'start', skills: [identical] })
  assert.equal(recallProject(second, records, { runId: first.id }).records[0].replay, true)
  assert.equal((await get(saved.id, second)).effectiveness!.tasks.total, 0)
  const assessment: NonNullable<Run['assessment']> = { comparison: 'repeat', fulfillment: 'met',
    contribution: 'unchanged', gains: 0, losses: 0, independentGains: 0 }
  for (const summary of [assessment, { ...assessment, comparison: 'gain' as const, scope: 'sourceOnly' as const }]) {
    records.put({ ...first, comparisons: [row], assessment: summary })
    assert.equal(recallProject(second, records, { runId: first.id }).records[0].publicPairs, undefined)
    assert.equal((await get(saved.id, second)).effectiveness!.tasks.total, 0)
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
  assert.equal((await get(saved.id, second)).effectiveness!.tasks.total, 0)
  const changed = history({ ...repeat, candidate: { ...row.candidate!, output: 'different' } })
  assert.equal(changed.publicPairs?.improved, 1)
  assert.equal(changed.publicPairs?.repeats?.candidate?.fail, 1)
  assert.equal((await get(saved.id, second)).effectiveness!.tasks.total, 1)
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
    assert.equal(item.effectiveness!.tasks.total, 0)
    const recall = await memoryTool(second, records).execute({ runId: first.id }) as any
    const record = recall.records[0]
    assert.equal(record.publicPairs?.total ?? 0, 0)
    assert.deepEqual(record.examples.map((item: any) => item.assessment), ['conflict', 'conflict'])
  }
})

test('a new answering environment keeps methods available but excludes earlier comparisons', async (t) => {
  const { first, second, records, get, call } = fixture(t)
  const saved = await call(first, 'save_knowledge', note)
  await call(first, 'apply_method', saved)
  records.put({ ...first, comparisons: [pair('same task', 'fail', 'pass')] })
  const another = { ...second, harness: 'pi' as const, harnessVersion: 'other version' }
  records.put(another)
  const item = await get(saved.id, another)
  assert.equal(item.state, 'active')
  assert.equal(item.effectiveness!.tasks.total, 0)
  assert.equal(item.applications, 1)
  const result = await memoryTool(another, records).execute({ runId: first.id }) as any
  assert.equal(result.records[0].executionChanged, true)
  assert.equal(result.records[0].publicPairs, undefined)
  assert.equal(result.records[0].examples[0].assessment, 'unmeasured')
  for (const executionEnvironment of ['different-installation', undefined]) {
    const moved = { ...second, executionEnvironment }
    records.put(moved)
    const old = await memoryTool(moved, records).execute({ runId: first.id }) as any
    assert.equal(old.records[0].executionChanged, true)
    assert.equal(old.records[0].publicPairs, undefined)
    assert.equal((await get(saved.id, moved)).effectiveness!.tasks.total, 0)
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
  // a later run's holdout does not retroactively censor completed public effectiveness by word match.
  assert.equal((await get(saved.id, later)).effectiveness!.tasks.runs, 2)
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
  assert.equal(item.effectiveness!.tasks.total, 1)
  assert.equal(item.effectiveness!.tasks.improved, 1)
  const recall = await memoryTool(second, records).execute({ runId: first.id })
  assert.match(JSON.stringify(recall), /visible development/)
  assert.doesNotMatch(JSON.stringify(recall), /installation-only value|unmatched replay/)
  assert.ok((await call(second, 'save_knowledge', { ...note, body: 'Authorization: Bearer sk-secret-token' })).error)
  // Holdouts in another run do not retroactively wipe out completed public effectiveness metrics (Plan Section 4.2).
  records.put(task('reservation', { validation: { prompt: gain.check.prompt, expected: 'hidden answer' } }))
  assert.equal((await get(saved.id, second)).effectiveness!.tasks.total, 1)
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
  // A later run's validation text does not retroactively hide or break feedback on an existing method (Plan Section 4.2).
  records.put(task('reserved', { validation: { prompt: '新保留题', expected: '再检查' } }))
  assert.equal((await filter('duplicate')).items.length, 2)
  assert.ok((await get(copy.id)).effectiveness)
  await http('/' + copy.id + '/feedback', { version: 1, runId: first.id, result: 'effective' }, 200)
})

test('a stored rule digest that counted an uncited download needs review and cannot be reattributed', async (t) => {
  const { records, first, get, call, dir, http } = fixture(t)
  const { sources } = citedDocuments('downloaded')
  const current = { ...first, sources, comparisons: [pair('public', 'fail', 'pass')] }
  records.put(current)
  const saved = await call(current, 'save_knowledge', note)
  await call(current, 'apply_method', saved)
  closeKnowledge(records)
  const db = new DatabaseSync(join(dir, 'knowledge.sqlite'))
  try {
    const before = createHash('sha256')
      .update(JSON.stringify([first.goal, first.reference, [JSON.stringify([sources[0].url, 'downloaded'])]]))
      .digest('hex')
    db.prepare('UPDATE method_specs SET rules=? WHERE id=?').run(before, saved.id)
    db.prepare('UPDATE application_context SET rules=? WHERE id=?').run(before, saved.id)
  } finally {
    db.close()
  }
  assert.equal((await get(saved.id)).state, 'review')
  await http('/' + saved.id + '/review', { version: 1, runId: current.id, enabled: true })
  const reviewed = await get(saved.id)
  assert.equal(reviewed.state, 'active')
  assert.equal(reviewed.applications, 1)
  assert.equal(reviewed.effectiveness!.tasks.total, 0)
})

test('reopening the method store retains the latest test gate and all distinct retry outcomes without counting replays', async (t) => {
  const { records, first, get, call, dir, http } = fixture(t)
  const saved = await call(first, 'save_knowledge', { ...note, script: 'print(123)' })
  const store = () => knowledgeStore(records)
  const testReceipt = (result: 'pass' | 'error' | 'mismatch', fingerprint = 'synthetic-fingerprint') =>
    store().finish(first, saved.id, saved.version, { operation: 'test', result, fingerprint })
  testReceipt('pass')
  closeKnowledge(records)
  const file = join(dir, 'knowledge.sqlite')
  assert.equal((await get(saved.id)).lastTest?.result, 'pass')
  assert.equal((await get(saved.id)).lastTest?.receipt, undefined)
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
    assert.equal(db.prepare('PRAGMA user_version').get()!.user_version, formats.knowledge)
    assert.equal(db.prepare('SELECT count(*) AS n FROM application_context').get()!.n, 1)
    assert.equal(db.prepare('SELECT count(*) AS n FROM method_observations').get()!.n, 5)
    assert.equal(db.prepare('SELECT count(*) AS n FROM method_feedback').get()!.n, 1)
    assert.equal(db.prepare('SELECT script FROM method_specs').get()!.script, null)
    assert.equal(db.prepare('SELECT body FROM revisions').get()!.body, '')
  } finally {
    db.close()
  }
})
