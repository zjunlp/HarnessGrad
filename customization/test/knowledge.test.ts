import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import Fastify from 'fastify'
import type { Run } from '../contract.ts'
import { knowledgeTools, registerKnowledge } from '../src/knowledge.ts'
import { Records } from '../src/records.ts'

const summary = {
  title: '优先级检查',
  body: '存在冲突时，先验证更高优先级的条件，再检查默认规则。',
  basis: '来自公开试用的前后对照，仅适用于优先级明确的流程。',
}
const method = { ...summary, kind: 'method' }

function run(id: string, projectId: string, extra: Partial<Run> = {}): Run {
  return {
    id,
    projectId,
    stage: 'unchanged',
    mode: 'offline',
    title: '原始项目标题',
    createdAt: 1,
    updatedAt: 2,
    goal: '工单按顺序分流',
    harnessVersion: 'fixture',
    actor: 'mock',
    planner: 'mock',
    activities: [],
    ...extra,
  }
}

function directory(t: TestContext, persist = false) {
  const previous = process.env.HG_PREVIEW_DIR
  const path = mkdtempSync(join(tmpdir(), 'knowledge-test-'))
  if (persist) process.env.HG_PREVIEW_DIR = path
  else delete process.env.HG_PREVIEW_DIR
  t.after(() => {
    if (previous === undefined) delete process.env.HG_PREVIEW_DIR
    else process.env.HG_PREVIEW_DIR = previous
    rmSync(path, { force: true, recursive: true })
  })
  return path
}

function fixture(t: TestContext, extra: Partial<Run> = {}) {
  const records = new Records(':memory:')
  const first = run('original-task', 'private-project', extra)
  const next = run('next-task', 'private-project')
  const other = run('other-task', 'other-project')
  for (const row of [first, next, other]) records.put(row)
  const app = Fastify()
  registerKnowledge(app, { records })
  t.after(async () => {
    await app.close()
    records.close()
  })
  function agent(run: Run) {
    const tools = knowledgeTools(run, records)
    return async (name: string, args: Record<string, unknown> = {}) => {
      const tool = tools.find((item) => item.name === name)
      assert.ok(tool, 'missing tool ' + name)
      return (await tool.execute(args)) as any
    }
  }
  async function http(path = '', payload?: object, status = 200) {
    const response = await app.inject({
      method: payload ? 'POST' : 'GET',
      url: '/api/preview/knowledge' + path,
      payload,
    })
    assert.equal(response.statusCode, status, response.body)
    assert.equal(response.headers['cache-control'], 'no-store')
    return response.json()
  }
  return { first, a: agent(first), b: agent(next), c: agent(other), app, http, records }
}

test('scoped agent CRUD, provenance, optimistic updates and private user-authored revisions', async (t) => {
  directory(t)
  const { a, b, c, http, first } = fixture(t)
  const saved = await a('save_knowledge', method)
  assert.equal(saved.version, 1)
  const { id } = saved
  assert.equal((await b('read_knowledge', { id })).sourceRunId, first.id)
  assert.deepEqual(await c('search_knowledge'), { items: [] })
  assert.deepEqual(await c('read_knowledge', { id }), await c('read_knowledge', { id: 'guessed' }))
  assert.ok((await c('delete_knowledge', saved)).error)
  assert.ok((await a('save_knowledge', { ...method, shared: true })).error)
  assert.ok((await c('search_knowledge', { projectId: first.projectId })).error)
  const updated = await b('revise_knowledge', { ...saved, ...summary, body: '增加例外条件核对' })
  assert.deepEqual(updated, { id, version: 2 })
  assert.ok((await a('delete_knowledge', saved)).error)
  await http('/' + id + '/update', { ...summary, runId: 'other-task', version: 2 }, 404)
  await http('/' + id + '/update', { ...summary, body: '手工确认的步骤', version: 2 })
  const detail = await http('/' + id)
  assert.equal(detail.item.author, 'user')
  assert.deepEqual(
    detail.versions.map((r: any) => [r.version, r.runId]),
    [
      [3, 'next-task'],
      [2, 'next-task'],
      [1, 'original-task'],
    ],
  )
  assert.equal((await a('read_knowledge', { id })).editable, false)
  assert.ok((await b('delete_knowledge', { id, version: 3 })).error)
  assert.ok((await a('revise_knowledge', { id, version: 3, ...summary })).error)
  await http('/' + id + '/delete', { version: 3 })
  assert.deepEqual(await a('search_knowledge'), { items: [] })
  await http('/' + id, undefined, 404)
})

test('explicit sharing, recheck on every use, revision invalidation and history isolation', async (t) => {
  directory(t)
  const { a, b, c, http, first } = fixture(t)
  const created = await a('save_knowledge', method)
  const { id } = created
  const url = '/' + id + '/share'
  assert.ok((await c('apply_method', created)).error)
  assert.deepEqual((await http('/project/other-task')).items, [])
  await http('/project/other-task/' + id, undefined, 404)
  await http('/project/missing', undefined, 404)
  await http(url, { version: 1, shared: true })
  const shared = await c('read_knowledge', { id })
  assert.equal(shared.body, summary.body)
  assert.equal(shared.scope, 'shared')
  assert.equal(shared.editable, false)
  assert.doesNotMatch(JSON.stringify(shared), /original-task|private-project|原始项目标题/)
  assert.ok((await c('revise_knowledge', { ...created, ...summary })).error)
  assert.ok((await c('delete_knowledge', created)).error)
  assert.equal((await c('apply_method', created)).method.basis, summary.basis)
  assert.equal((await c('apply_method', created)).method.title, summary.title)
  assert.equal((await http('/' + id)).item.applications, 1)
  assert.ok(!JSON.stringify(first).includes(summary.body))
  await http(url, { version: 1, shared: false })
  assert.ok((await c('apply_method', created)).error)
  assert.ok((await c('read_knowledge', { id })).error)
  await http(url, { version: 1, shared: true })
  const revised = await b('revise_knowledge', { ...created, ...summary, body: '新版步骤' })
  assert.deepEqual(await c('search_knowledge'), { items: [] })
  await http(url, { version: 1, shared: true }, 409)
  await http(url, { version: 2, shared: true })
  assert.ok((await c('apply_method', created)).error)
  assert.equal((await c('apply_method', revised)).method.body, '新版步骤')
  const visible = await http('/project/other-task/' + id)
  assert.deepEqual(
    visible.versions.map((item: any) => item.version),
    [2],
  )
  assert.equal((await http('/project/original-task')).items[0].shared, true)
  await b('delete_knowledge', revised)
  assert.deepEqual(await c('search_knowledge'), { items: [] })
})

test('rejects secrets, raw trials, private checks, file contents and raw answers in all fields', async (t) => {
  directory(t)
  const { a, b, http, records } = fixture(t, {
    trial: '原始任务输入',
    original: { output: 'A7', skillRead: null, durationMs: 1 },
    reference: '公司资料原文',
    expected: '预期原始文本',
    validation: { prompt: '私密验收甲', expected: '保留答案甲' },
    additionalValidations: [
      {
        prompt: '私密验收乙',
        expected: '保留答案乙',
        fileTask: { inputs: { 'a.md': '保留附件甲' }, outputs: { 'b.md': '保留附件乙' } },
      },
    ],
    candidate: {
      output: '完整答卷正文',
      skillRead: true,
      durationMs: 1,
      artifacts: { 'c.md': '候选附件内容' },
    },
    attempts: [
      {
        reason: 'probe',
        changes: [],
        skills: [],
        comparisons: [
          {
            kind: 'validation',
            source: 'agent',
            check: {
              prompt: '独立生成的保留题',
              expected: '独立匹配答案',
              match: 'exact',
              purpose: '检查覆盖率',
              label: '保留类别',
            },
            original: { output: '原版输出正文', skillRead: null, durationMs: 3 },
            review: { status: 'revise', reason: '审查内部细节' },
          },
        ],
      },
    ],
  })
  const original = process.env.HG_CUSTOMIZATION_ACTOR_API_KEY
  process.env.HG_CUSTOMIZATION_ACTOR_API_KEY = 'fixture-credential-redacted'
  t.after(() => {
    if (original === undefined) delete process.env.HG_CUSTOMIZATION_ACTOR_API_KEY
    else process.env.HG_CUSTOMIZATION_ACTOR_API_KEY = original
  })
  for (const value of [
    '原始任务输入',
    '公司资料原文',
    '预期原始文本',
    '私密验收甲',
    '保留答案甲',
    '私密验收乙',
    '保留答案乙',
    '保留附件甲',
    '保留附件乙',
    '完整答卷正文',
    '候选附件内容',
    '独立生成的保留题',
    '独立匹配答案',
    '原版输出正文',
    '审查内部细节',
    '答案为 A7',
    '独 立 匹 配 答 案',
    'Bearer abc12345',
    'password: sample',
    'fixture-credential-redacted',
    '-----BEGIN PRIVATE KEY-----',
    '<think>internal</think>',
  ]) {
    for (const field of ['title', 'body', 'basis']) {
      const reply = await b('save_knowledge', { ...method, [field]: '内容 ' + value + '。' })
      assert.ok(reply.error)
      assert.ok(!JSON.stringify(reply).includes(value))
    }
  }
  assert.ok((await a('save_knowledge', { ...method, title: '保留', body: '答案甲' })).error)
  await http('', { runId: 'original-task', ...method, basis: '完整答卷正文' }, 400)
  await http('', { runId: 'other-task', ...method, basis: '保留答案乙' }, 400)
  const foreign = await http('', { runId: 'other-task', ...method, basis: '后来受保护的内容' })
  records.put(
    run('later', 'private-project', { validation: { prompt: '后续材料', expected: '后来受保护的内容' } }),
  )
  await http('/' + foreign.id + '/share', { version: 1, shared: true }, 400)
  assert.deepEqual(await a('search_knowledge'), { items: [] })
})

test('experience retrieval, normalized index, paging, strict input types and valid user creation', async (t) => {
  directory(t)
  const { http, a, b, c } = fixture(t)
  for (let index = 0; index < 8; index++) {
    await a('save_knowledge', {
      ...summary,
      kind: 'experience',
      title: '经验 ' + index,
      basis: '依据   CASE' + index,
    })
  }
  const page = await b('search_knowledge', { query: '依据 case', kind: 'experience' })
  const rest = await a('search_knowledge', { offset: page.nextOffset })
  assert.equal(new Set([...page.items, ...rest.items].map((item) => item.id)).size, 8)
  assert.equal(page.items[0].body, undefined)
  assert.equal((await a('search_knowledge', { kind: 'method' })).items.length, 0)
  const { id, version } = page.items[0]
  assert.ok((await a('apply_method', { id, version })).error)
  await http('', { ...method, runId: 'original-task', shared: true }, 400)
  await http('', { ...method, runId: 'missing' }, 404)
  const saved = await http('', { ...method, runId: 'original-task' })
  await http('/' + saved.id + '/share', { version: 1, shared: 'yes' }, 400)
  assert.deepEqual(await c('search_knowledge'), { items: [] })
  await http('/' + saved.id + '/share', { version: 1, shared: true })
  assert.equal((await c('search_knowledge')).items[0].title, summary.title)
  assert.ok((await b('search_knowledge', { offset: -1 })).error)
  assert.ok((await b('save_knowledge', { ...method, basis: '  ' })).error)
})

test('durable replay receipts prevent duplicate saves, stale overwrites and resurrection after deletion', async (t) => {
  const dir = directory(t, true)
  const initial = fixture(t)
  const created = await initial.a('save_knowledge', method)
  const revision = { ...created, ...summary, body: '经核对修订' }
  const updated = await initial.a('revise_knowledge', revision)
  await initial.app.close()
  assert.equal(statSync(join(dir, 'knowledge.sqlite')).mode & 0o777, 0o600)
  const second = fixture(t)
  assert.deepEqual(await second.a('save_knowledge', method), created)
  assert.deepEqual(await second.a('revise_knowledge', revision), updated)
  assert.equal((await second.http('/' + created.id)).versions.length, 2)
  assert.deepEqual(await second.a('delete_knowledge', updated), updated)
  await second.app.close()
  const third = fixture(t)
  assert.deepEqual(await third.a('delete_knowledge', updated), updated)
  assert.deepEqual(await third.a('save_knowledge', method), created)
  assert.deepEqual(await third.a('revise_knowledge', revision), updated)
  assert.deepEqual(await third.a('search_knowledge'), { items: [] })
})

test('without HG_PREVIEW_DIR each Records instance gets a separate ephemeral store', async (t) => {
  const path = directory(t)
  const { a, c } = fixture(t)
  assert.equal((await a('save_knowledge', method)).version, 1)
  assert.deepEqual(await fixture(t).a('search_knowledge'), { items: [] })
  assert.deepEqual(await c('search_knowledge'), { items: [] })
  assert.deepEqual(readdirSync(path), [])
})
