import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { request } from 'node:http'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import Fastify from 'fastify'
import type { Run } from '../contract.ts'
import { grade } from '../src/checks.ts'
import { knowledgeTools, registerKnowledge } from '../src/knowledge.ts'
import { memoryTool } from '../src/project-memory.ts'
import { Records } from '../src/records.ts'
import { citedDocuments } from './knowledge-rules-fixture.ts'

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
    executionEnvironment: 'fixture-environment',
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
  const previous = process.env.HG_CUSTOMIZATION_DIR
  const path = mkdtempSync(join(tmpdir(), 'knowledge-test-'))
  if (persist) process.env.HG_CUSTOMIZATION_DIR = path
  else delete process.env.HG_CUSTOMIZATION_DIR
  t.after(() => {
    if (previous === undefined) delete process.env.HG_CUSTOMIZATION_DIR
    else process.env.HG_CUSTOMIZATION_DIR = previous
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
    const tools = knowledgeTools(run, records, { signal: AbortSignal.timeout(20_000), onActivity: () => {} })
    return async (name: string, args: Record<string, unknown> = {}) => {
      const tool = tools.find((item) => item.name === name)
      assert.ok(tool, 'missing tool ' + name)
      return (await tool.execute(args)) as any
    }
  }
  async function http(path = '', payload?: object, status = 200) {
    const response = await app.inject({
      method: payload ? 'POST' : 'GET',
      url: '/api/customization/knowledge' + path,
      payload,
    })
    assert.equal(response.statusCode, status, response.body)
    assert.equal(response.headers['cache-control'], 'no-store')
    return response.json()
  }
  return { first, a: agent(first), b: agent(next), c: agent(other), app, http, records, agent }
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
  await http(url, { targetProjectId: 'other-project', version: 1, shared: true })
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
  await http(url, { targetProjectId: 'other-project', version: 1, shared: false })
  assert.ok((await c('apply_method', created)).error)
  assert.ok((await c('read_knowledge', { id })).error)
  await http(url, { targetProjectId: 'other-project', version: 1, shared: true })
  const revised = await b('revise_knowledge', { ...created, ...summary, body: '新版步骤' })
  assert.deepEqual(await c('search_knowledge'), { items: [] })
  await http(url, { targetProjectId: 'other-project', version: 1, shared: true }, 409)
  await http(url, { targetProjectId: 'other-project', version: 2, shared: true })
  assert.ok((await c('apply_method', created)).error)
  assert.equal((await c('apply_method', revised)).method.body, '新版步骤')
  const visible = await http('/project/other-task/' + id)
  assert.deepEqual(
    visible.versions.map((item: any) => item.version),
    [2],
  )
  assert.equal((await http('/project/original-task')).items[0].shared, true)
  assert.ok((await b('delete_knowledge', revised)).error)
  assert.equal((await c('read_knowledge', { id })).body, '新版步骤')
  await http('/' + id + '/delete', { version: 2 })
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
            review: {
              status: 'revise', reason: '审查内部细节',
              origins: [{
                requirement: '行顺序',
                method: 'original',
                records: [{ source: 'prompt', lines: [1], digest: 'fixture' }],
                contrast: {
                  criterion: 'Q1', positive: 1, negative: 2,
                  hypothesis: '隐藏错误假设甲', derivation: '未公开推导乙',
                },
                additionalContrasts: [{
                  riskId: 'H2', criterion: 'Q2', positive: 1, negative: 3,
                  hypothesis: '私有风险补证甲', derivation: '后续对照原文乙',
                }],
              }],
            },
            reassessment: { outcome: 'invalid', reason: '撤销隐私依据丙' },
            revisions: [{
              at: 5, reason: '旧版验收记录丁',
              dispute: { kind: 'grade', reason: '私有异议原文戊' },
            }],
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
    '隐藏错误假设甲',
    '未公开推导乙',
    '私有风险补证甲',
    '后续对照原文乙',
    '撤销隐私依据丙',
    '旧版验收记录丁',
    '私有异议原文戊',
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
  await http('/' + foreign.id + '/share', { targetProjectId: 'private-project', version: 1, shared: true }, 400)
  assert.deepEqual(await a('search_knowledge'), { items: [] })
})

test('private scoring controls and programs are excluded on save and checked again on read', async (t) => {
  directory(t)
  const { a, first, records } = fixture(t)
  const body = 'synthetic-control-answer'
  const saved = await a('save_knowledge', { ...method, body })
  const scoring = {
    criteria: [{ id: 'c1', kind: 'text' as const, requirement: 'correct result', expected: 'hidden-reference' }],
    tests: [{ name: 'first', output: body, expected: { c1: 'pass' as const } }],
    scripts: { judge: 'print("private verifier")' },
  }
  records.put({ ...first, validation: { prompt: 'reserved task', scoring } })
  assert.ok((await a('read_knowledge', { id: saved.id })).error)
  for (const secret of ['hidden-reference', body, scoring.scripts.judge])
    assert.ok((await a('save_knowledge', { ...method, body: 'raw ' + secret })).error)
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
  await http('/' + saved.id + '/share', { targetProjectId: 'other-project', version: 1, shared: 'yes' }, 400)
  assert.deepEqual(await c('search_knowledge'), { items: [] })
  await http('/' + saved.id + '/share', { targetProjectId: 'other-project', version: 1, shared: true })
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

test('without HG_CUSTOMIZATION_DIR each Records instance gets a separate ephemeral store', async (t) => {
  const path = directory(t)
  const { a, c } = fixture(t)
  assert.equal((await a('save_knowledge', method)).version, 1)
  assert.deepEqual(await fixture(t).a('search_knowledge'), { items: [] })
  assert.deepEqual(await c('search_knowledge'), { items: [] })
  assert.deepEqual(readdirSync(path), [])
})

test('in-progress checks, past reviews, installation answers and the search key stay out of memory', async (t) => {
  directory(t)
  const previous = process.env.HG_CUSTOMIZATION_SEARCH_API_KEY
  process.env.HG_CUSTOMIZATION_SEARCH_API_KEY = 'redacted-search-credential-fixture'
  t.after(() => {
    if (previous === undefined) delete process.env.HG_CUSTOMIZATION_SEARCH_API_KEY
    else process.env.HG_CUSTOMIZATION_SEARCH_API_KEY = previous
  })
  const row = (name: string) => ({
    kind: 'validation' as const,
    source: 'agent' as const,
    check: {
      prompt: name + '输入',
      expected: name + '答案',
      match: 'exact' as const,
      purpose: name + '目的',
      label: name + '标签',
    },
    candidate: {
      output: name + '候选',
      artifacts: { 'out.csv': name + '输出文件' },
      skillRead: true,
      durationMs: 3,
    },
  })
  const { a, b, http } = fixture(t, {
    reservedChecks: [row('暂存')],
    rounds: [{ candidate: 1, at: 1, feedback: '上次评审反馈', comparisons: [row('历史')] }],
    delivery: { trial: row('交付') },
  })
  for (const body of [
    '暂存输入',
    '暂存答案',
    '暂存输出文件',
    '历史候选',
    '历史输出文件',
    '上次评审反馈',
    '交付答案',
    '交付输出文件',
    'redacted-search-credential-fixture',
  ]) {
    assert.ok((await b('save_knowledge', { ...method, body })).error)
    await http('', { ...method, runId: 'other-task', body }, 400)
  }
  assert.deepEqual(await a('search_knowledge'), { items: [] })
})

test('rule-bound entries require a per-project review, while unrelated methods remain usable', async (t) => {
  directory(t)
  const { a, c, records, agent, http } = fixture(t)
  const scoped = await a('save_knowledge', { ...method, appliesTo: 'rules' })
  const other = await a('save_knowledge', { ...method, title: '独立方法', appliesTo: 'general' })
  await http('/' + scoped.id + '/share', { targetProjectId: 'other-project', version: 1, shared: true })
  const changed = run('revised', 'private-project', { reference: '新的处理要求' })
  records.put(changed)
  const next = agent(changed)
  const row = (await next('search_knowledge')).items.find((item: any) => item.id === scoped.id)
  assert.equal(row.state, 'review')
  assert.equal((await next('read_knowledge', { id: row.id })).body, undefined)
  assert.ok((await next('apply_method', scoped)).error)
  assert.equal((await next('apply_method', other)).result, 'referenced')
  await http('/' + scoped.id + '/review', { version: 2, runId: changed.id, enabled: true }, 409)
  await http('/' + scoped.id + '/review', { version: 1, runId: changed.id, enabled: true })
  assert.equal((await next('apply_method', scoped)).method.state, 'active')
  assert.equal((await http('/project/revised/' + scoped.id)).item.reviewedAt > 0, true)
  await http('/' + scoped.id + '/review', { version: 1, runId: 'other-task', enabled: false })
  assert.ok((await c('apply_method', scoped)).error)
  assert.equal((await next('apply_method', scoped)).result, 'referenced')
  await http('/' + scoped.id + '/review', { version: 1, runId: changed.id, enabled: false })
  assert.equal((await next('read_knowledge', { id: row.id })).state, 'inactive')
  assert.ok((await next('delete_knowledge', scoped)).error)
  assert.deepEqual((await c('search_knowledge')).items, [])
  await http('/' + scoped.id + '/review', { version: 1, runId: changed.id, enabled: true })
  assert.equal((await next('apply_method', scoped)).method.state, 'active')
})

test('a generic activity label does not hide a method, but command details and actual answers still do', async (t) => {
  directory(t)
  const { a, b, first, http, records } = fixture(t)
  const body = '使用 python3 调用脚本，先用 cat 读说明并用 ls 确认输入。'
  const saved = await a('save_knowledge', { ...method, body })
  const candidate = {
    output: '私有回复',
    skillRead: true,
    durationMs: 2,
    commands: ['python3', 'cat', 'ls', 'python3 order/scripts/private.py'].map(
      (command) => ({ command, exitCode: 0 }),
    ),
  }
  const trial = {
    kind: 'development' as const,
    source: 'user' as const,
    check: { prompt: '交付回放', expected: '所需结果', purpose: '验证回放', label: '记录', match: 'exact' as const },
    candidate,
  }
  records.put({ ...first, delivery: { trial } })
  assert.equal((await b('read_knowledge', { id: saved.id })).body, body)
  assert.equal((await http('/project/original-task')).items[0].title, method.title)
  assert.ok((await b('save_knowledge', { ...method, body: '尝试 python3 order/scripts/private.py' })).error)
  records.put({ ...first, validation: { prompt: '仅写解释器名称', expected: 'python3' } })
  assert.ok((await b('read_knowledge', { id: saved.id })).error)
  assert.doesNotMatch(JSON.stringify(await http('/project/original-task')), /python3/)
})

test('an existing note cannot be used as an alias for later reserved data', async (t) => {
  directory(t)
  const { a, first, http, records, agent } = fixture(t)
  const saved = await a('save_knowledge', { ...method, body: '后来独立验收的内容' })
  await http('/' + saved.id + '/share', { targetProjectId: 'other-project', shared: true, version: 1 })
  const row = {
    kind: 'validation' as const,
    source: 'agent' as const,
    check: {
      prompt: '隐藏输入',
      expected: '后来独立验收的内容',
      purpose: '内部依据',
      label: '内部标签',
      match: 'exact' as const,
    },
  }
  const other = run('private-two', 'other-project', { reservedChecks: [row] })
  records.put(other)
  const foreign = agent(other)
  assert.deepEqual(await foreign('search_knowledge'), { items: [] })
  assert.ok((await foreign('read_knowledge', { id: saved.id })).error)
  assert.ok((await foreign('apply_method', saved)).error)
  const project = await http('/project/private-two')
  assert.doesNotMatch(JSON.stringify(project), /后来独立验收的内容/)
  records.put({ ...first, reservedChecks: [row] })
  assert.ok((await a('apply_method', saved)).error)
})

const script = [
  'import os',
  'assert "expected" not in globals() and "validation" not in globals()',
  'assert not sources and "HG_CUSTOMIZATION_DIR" not in os.environ',
  'print(trial.upper())',
].join('\n')
const native = {
  skip:
    process.env.HG_BWRAP_BIN || process.env.HG_CODEX_BIN ? false : 'Configure Bubblewrap for sandbox checks',
}

test('only the target project can grant script usage, tied to the exact method version', async (t) => {
  directory(t)
  const { a, c, http } = fixture(t)
  const saved = await a('save_knowledge', { ...method, script })
  const url = '/' + saved.id
  const { id } = saved
  assert.equal((await a('read_knowledge', { id })).script, script)
  await http(url + '/authorize', { version: 1, runId: 'other-task', enabled: true }, 404)
  await http(url + '/share', { targetProjectId: 'other-project', version: 1, shared: true })
  assert.equal((await c('read_knowledge', { id })).script, undefined)
  assert.equal((await c('read_knowledge', { id })).authorized, false)
  const probe = { ...saved, trial: 'abc', expected: 'ABC' }
  assert.match((await c('test_method', probe)).error, /获准/)
  assert.ok((await c('test_method', { ...probe, authorized: true })).error)
  await http(url + '/authorize', { version: 1, runId: 'other-task', enabled: true })
  assert.equal((await c('read_knowledge', { id })).authorized, true)
  assert.match((await c('apply_method', saved)).error, /test_method/)
  await http(url + '/share', { targetProjectId: 'other-project', version: 1, shared: false })
  await http(url + '/share', { targetProjectId: 'other-project', version: 1, shared: true })
  assert.equal((await c('read_knowledge', { id })).authorized, false)
  await http(url + '/authorize', { version: 1, runId: 'other-task', enabled: true })
  await a('revise_knowledge', { ...saved, ...summary, script: 'print(123)' })
  assert.ok((await c('read_knowledge', { id })).error)
  await http(url + '/share', { targetProjectId: 'other-project', version: 2, shared: true })
  assert.equal((await c('read_knowledge', { id })).authorized, false)
  await http(url + '/authorize', { version: 1, runId: 'other-task', enabled: true }, 409)
  assert.ok((await a('save_knowledge', { ...method, script, kind: 'experience' })).error)
})

test(
  'synthetic method checks and live-input applications use the offline sandbox with separate evidence',
  native,
  async (t) => {
    directory(t)
    const { first, a, c, http } = fixture(t, {
      trial: 'private-public-test',
      validation: { prompt: '私有示例输入', expected: '私有示例答案' },
    })
    const saved = await a('save_knowledge', { ...method, script, appliesTo: 'general' })
    assert.equal(saved.version, 1)
    assert.match((await a('apply_method', saved)).error, /test_method/)
    assert.ok((await a('save_knowledge', { ...method, script: 'print("私有示例答案")' })).error)
    assert.ok((await a('test_method', { ...saved, trial: '私有示例输入', expected: 'expected' })).error)
    assert.ok((await a('test_method', { ...saved, trial: 'abc', expected: '私有示例答案' })).error)
    const probe = { ...saved, trial: 'synthetic', expected: 'SYNTHETIC' }
    const failed = await a('test_method', { ...probe, expected: 'different' })
    assert.equal(failed.result, 'mismatch', JSON.stringify(failed))
    assert.match((await a('apply_method', saved)).error, /test_method/)
    const tested = await a('test_method', probe)
    assert.equal(tested.result, 'pass', JSON.stringify(tested))
    for (let i = 0; i < 2; i++) {
      const result = await a('apply_method', saved)
      assert.equal(result.result, 'completed')
      assert.equal(result.stdout, 'PRIVATE-PUBLIC-TEST\n')
    }
    const url = '/' + saved.id
    const { item } = await http(url)
    assert.equal(item.applications, 1)
    assert.equal(item.lastTest.result, 'pass')
    assert.equal(item.lastUse.result, 'completed')
    assert.doesNotMatch(JSON.stringify(item), /synthetic|private-public-test|私有示例/i)
    assert.doesNotMatch(JSON.stringify(first), /trial\.upper/)
    await http(url + '/share', { targetProjectId: 'other-project', version: 1, shared: true })
    await http(url + '/authorize', { version: 1, runId: 'other-task', enabled: true })
    assert.match((await c('apply_method', saved)).error, /test_method/)
    assert.equal((await c('test_method', probe)).result, 'pass')
    const applied = await c('apply_method', saved)
    assert.equal(applied.result, 'completed')
    assert.doesNotMatch(JSON.stringify(applied), /trial\.upper|private-public-test|original-task/i)
    await http(url + '/authorize', { version: 1, runId: 'other-task', enabled: false })
    assert.match((await c('apply_method', saved)).error, /获准/)
  },
)

test(
  'a shared CSV method runs on the receiver input, loses its test gate on a counterexample and needs a new grant after revision',
  native,
  async (t) => {
    directory(t, true)
    const { a, records, http, agent } = fixture(t)
    const trial = '"alpha\nbeta",x\n"delta",y'
    const target = run('other-task', 'other-project', { trial, expected: '2', exact: true })
    records.put(target)
    const receive = agent(target)
    const method = {
      title: '统计记录',
      body: '用物理行数统计文本记录。',
      basis: '已核对每行一条的示例，尚未检验多行字段。',
      appliesTo: 'general',
    }
    const saved = await a('save_knowledge', { ...method, kind: 'method', script: 'print(len(trial.splitlines()))' })
    const { id } = saved
    const url = '/' + id
    const grant = (version: number) => http(url + '/authorize', { version, runId: target.id, enabled: true })
    const share = (version: number) => http(url + '/share', { version, targetProjectId: target.projectId, shared: true })
    const simple = { ...saved, trial: 'one,x\ntwo,y', expected: '2' }
    const multiline = { ...saved, trial: '"quoted\ntext",z', expected: '1' }
    assert.equal((await a('test_method', simple)).result, 'pass')
    await share(1)
    assert.match((await receive('apply_method', saved)).error, /获准/)
    await grant(1)
    assert.match((await receive('apply_method', saved)).error, /test_method/)
    assert.equal((await receive('test_method', simple)).result, 'pass')
    const result = await receive('apply_method', saved)
    assert.equal(result.stdout, '3\n')

    const check = { label: 'CSV', purpose: '记录数', match: 'exact' as const, prompt: trial, expected: '2' }
    const original = { output: '2', durationMs: 1, skillRead: null }
    const candidate = { ...original, output: result.stdout.trim() }
    const [originalVerdict, candidateVerdict] = await grade({
      check, outputs: [original.output, candidate.output], signal: AbortSignal.timeout(5000),
      model: { model: 'offline', baseUrl: 'https://fixture.invalid', apiKey: 'fixture' },
    }, async () => assert.fail('unexpected model call for exact match'))
    records.put({
      ...target,
      comparisons: [{ kind: 'development', source: 'user', check, original, candidate, originalVerdict, candidateVerdict }],
    })
    assert.equal((await receive('test_method', multiline)).result, 'mismatch')
    assert.match((await receive('apply_method', saved)).error, /test_method/)
    await http(url + '/feedback', { version: 1, runId: target.id, result: 'not_applicable' })
    const seen = (await receive('read_knowledge', { id })).effectiveness
    assert.equal(seen.uses.completed, 1)
    assert.equal(seen.tasks.regressed, 1)
    assert.deepEqual(seen.tests, { pass: 1, mismatch: 1, error: 0 })
    assert.equal(seen.feedback.notApplicable, 1)
    const source = (await a('read_knowledge', { id })).effectiveness
    assert.equal(source.tasks.total, 0)
    assert.equal(source.feedback.notApplicable, 0)
    await http(url + '/review', { version: 1, runId: target.id, enabled: false })
    assert.equal((await receive('read_knowledge', { id })).body, undefined)
    assert.ok((await receive('test_method', simple)).error)
    assert.equal((await a('read_knowledge', { id })).state, 'active')

    const revised = await a('revise_knowledge', {
      ...saved, ...method, body: '用 CSV 解析器逐条计数。', basis: '引号内换行使物理行计数过多。',
      script: 'import csv, io\nprint(sum(1 for _ in csv.reader(io.StringIO(trial))))',
    })
    assert.deepEqual(revised, { id, version: 2 })
    assert.deepEqual(await receive('search_knowledge'), { items: [] })
    const retry = { ...target, id: 'recheck', parentId: target.id }
    records.put(retry)
    const retryAgent = agent(retry)
    await share(2)
    assert.ok((await receive('apply_method', saved)).error)
    assert.match((await receive('test_method', { ...multiline, version: 2 })).error, /获准/)
    await grant(2)
    assert.match((await receive('apply_method', revised)).error, /test_method/)
    assert.equal((await receive('test_method', { ...multiline, version: 2 })).result, 'pass')
    assert.equal((await retryAgent('apply_method', revised)).stdout, '2\n')
    const project = await http('/project/' + target.id)
    assert.equal(project.items[0].effectiveness.feedback.notApplicable, 0)
    assert.equal(project.items[0].effectiveness.tasks.total, 0)
    assert.equal(project.items[0].effectiveness.uses.completed, 1)
    assert.deepEqual(project.retired, [{
      ...saved, applications: 1, observations: 3,
      feedback: { effective: 0, notApplicable: 1, current: 'not_applicable' },
    }])
  },
)

test(
  'the Console can try a saved script with an isolated example and no model request',
  native,
  async (t) => {
    directory(t)
    const { http } = fixture(t)
    const saved = await http('', { runId: 'original-task', ...method, script })
    const url = '/' + saved.id + '/test'
    const sample = { runId: 'next-task', version: 1, trial: 'public', expected: 'PUBLIC' }
    const outcome = await http(url, sample)
    assert.equal(outcome.result, 'pass', JSON.stringify(outcome))
    assert.equal((await http('/' + saved.id)).item.lastTest.result, 'pass')
    await http(url, { ...sample, script: 'print(123)' }, 400)
    await http(url, { ...sample, runId: 'other-task' }, 404)
    await http('/' + saved.id + '/share', { targetProjectId: 'other-project', version: 1, shared: true })
    await http(url, { ...sample, runId: 'other-task' }, 403)
    await http('/' + saved.id + '/authorize', { version: 1, enabled: false, runId: 'original-task' })
    await http(url, sample, 403)
  },
)

test('method evidence is a per-project count of complete public pairs only', async (t) => {
  directory(t)
  const { first, a, records, http } = fixture(t)
  const saved = await a('save_knowledge', method)
  await a('apply_method', saved)
  const sample = {
    kind: 'development' as const,
    source: 'agent' as const,
    check: {
      prompt: '示例货物编号',
      expected: '内部实际答案',
      label: '样本',
      purpose: '核实',
      match: 'exact' as const,
    },
    original: { output: '内部旧稿', durationMs: 1, skillRead: null },
    candidate: { output: '内部交付稿', durationMs: 1, skillRead: true },
    originalVerdict: { status: 'fail' as const, reason: '内部说明' },
    candidateVerdict: { status: 'pass' as const, reason: '内部说明' },
  }
  records.put({
    ...first,
    comparisons: [
      sample,
      { ...sample, original: undefined },
      { ...sample, kind: 'validation', check: { ...sample.check, prompt: '独立输入甲' } },
      { ...sample, candidateVerdict: { status: 'uncertain', reason: '无依据' } },
      { ...sample, review: { status: 'revise', reason: '有争议' } },
    ],
  })
  const item = (await http('/project/next-task/' + saved.id)).item
  assert.deepEqual(item.publicResult, { runId: first.id, original: 0, candidate: 1, total: 1 })
  assert.doesNotMatch(JSON.stringify(item), /内部|独立输入甲/)
  await http('/' + saved.id + '/share', { targetProjectId: 'other-project', version: 1, shared: true })
  assert.equal((await http('/project/other-task/' + saved.id)).item.publicResult, undefined)
})

test('the active candidate binds a method to cited versions, independent of browsing and reading offsets', async (t) => {
  directory(t)
  const { a, agent } = fixture(t, citedDocuments('unchanged'))
  const saved = await a('save_knowledge', method)
  const next = citedDocuments('unchanged', 'unchanged', 'correction')
  const passage = next.evidence[1]
  Object.assign(passage, { kind: 'passage', sha256: next.sources[1].textSha256, offset: 20, length: 5 })
  next.attempts[0].citations!.push(...next.attempts[1].citations!)
  const second = run('next-task', 'private-project', { ...next, stage: 'improving' })
  const apply = () => agent(second)('apply_method', saved)
  assert.equal((await apply()).result, 'referenced')
  second.selectedAttempt = 2
  assert.equal((await apply()).result, 'referenced')
  second.selectedAttempt = 3
  assert.match((await apply()).error, /重新确认/)
  second.pendingSelection = 1
  assert.equal((await apply()).result, 'referenced')
  second.pendingSelection = 0
  assert.match((await apply()).error, /重新确认/)
})

test('missing or mismatched citations cannot silently become an empty rule set or a valid review', async (t) => {
  directory(t)
  const { a, agent, records, http } = fixture(t)
  const saved = await a('save_knowledge', method)
  const next = run('changed', 'private-project', citedDocuments('current'))
  next.sources![0].sha256 = 'changed'
  records.put(next)
  assert.match((await agent(next)('apply_method', saved)).error, /重新确认/)
  await http('/' + saved.id + '/review', { runId: next.id, version: 1, enabled: true }, 409)
  next.evidence = []
  assert.match((await agent(next)('apply_method', saved)).error, /重新确认/)
  next.selectedAttempt = undefined
  assert.equal((await agent(next)('apply_method', saved)).result, 'referenced')
})

test(
  'closing the request body on a local socket does not cancel an ongoing method test',
  native,
  async (t) => {
    const path = directory(t)
    const { app, a } = fixture(t)
    const saved = await a('save_knowledge', { ...method, script })
    const socketPath = join(path, 'test.sock')
    await app.listen({ path: socketPath })
    const payload = JSON.stringify({
      version: 1,
      runId: 'original-task',
      trial: 'sample',
      expected: 'SAMPLE',
    })
    const result = await new Promise<string>((resolve, reject) => {
      const req = request(
        {
          method: 'POST',
          path: '/api/customization/knowledge/' + saved.id + '/test',
          socketPath,
          agent: false,
          signal: AbortSignal.timeout(5000),
          headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
        },
        (response) => {
          let body = ''
          response.setEncoding('utf8')
          response.on('data', (chunk) => {
            body += chunk
          })
          response.on('end', () => resolve(body))
          response.on('error', reject)
        },
      )
      req.on('error', reject)
      req.end(payload)
    })
    assert.equal(JSON.parse(result).result, 'pass')
    await app.close()
  },
)

test('a later private round on a third run blocks older shared text, including for other projects', async (t) => {
  directory(t)
  const { a, b, c, http, records } = fixture(t)
  const saved = await a('save_knowledge', { ...method, basis: '旧时公开的证据' })
  await http('/' + saved.id + '/share', { targetProjectId: 'other-project', version: 1, shared: true })
  assert.equal((await c('read_knowledge', { id: saved.id })).basis, '旧时公开的证据')
  records.put(
    run('future', 'private-project', {
      rounds: [{ candidate: 1, at: 1, feedback: '旧时公开的证据', comparisons: [] }],
    }),
  )
  assert.deepEqual(await b('search_knowledge'), { items: [] })
  assert.deepEqual(await c('search_knowledge'), { items: [] })
  assert.ok((await c('apply_method', saved)).error)
  assert.doesNotMatch(JSON.stringify(await http('/project/other-task')), /旧时公开的证据/)
})

test('unfinished and archived acceptance work cannot surface as project examples or shared methods', async (t) => {
  directory(t)
  const { a, b, c, first, http, records } = fixture(t)
  const saved = await a('save_knowledge', { ...method, body: 'earlier private output' })
  await http('/' + saved.id + '/share', { targetProjectId: 'other-project', version: 1, shared: true })
  assert.equal((await c('read_knowledge', { id: saved.id })).body, 'earlier private output')
  const space: NonNullable<Run['acceptance']> = {
    id: 'current-space',
    candidate: 2,
    startedAt: 1,
    updatedAt: 2,
    status: 'preparing',
    notes: ['private note'],
    proofs: [],
    conditions: [
      {
        id: 'condition-id',
        requirement: first.goal,
        description: 'private description',
        method: 'private method',
        status: 'missing',
      },
    ],
    cases: [
      {
        id: 'case-id',
        purpose: 'private purpose',
        conditionIds: ['condition-id'],
        draft: {
          input: { prompt: 'private prompt', inputs: { 'private.csv': 'private row' } },
          rejected: [{ stage: 'answer', reason: 'private issue', input: { prompt: 'discarded input' } }],
        },
      },
    ],
    resources: {
      projectId: 'private-project',
      runId: 'future',
      spaceId: 'current-space',
      sources: [],
      evidence: [],
      findings: [],
      jobs: [],
      applications: [],
      methods: [
        { id: 'm', version: 1, at: 1, title: 'preview', body: 'private body', basis: 'private basis' },
      ],
      files: [{ id: 'f', name: 'holdout.txt', content: 'private material' }],
    },
  }
  const prior: NonNullable<Run['acceptance']> = {
    ...space,
    id: 'prior-space',
    candidate: 1,
    status: 'completed',
    cases: [],
    notes: [],
    resources: undefined,
    proofs: [
      {
        id: 'proof-id',
        at: 1,
        kind: 'probe_script',
        status: 'pass',
        summary: 'proof summary',
        conditionIds: ['condition-id'],
        detail: JSON.stringify({ stdout: 'earlier private output' }),
      },
    ],
  }
  records.put(
    run('future', 'private-project', {
      stage: 'paused',
      acceptance: space,
      rounds: [{ candidate: 1, at: 1, feedback: 'history', comparisons: [], acceptance: prior }],
    }),
  )
  assert.deepEqual(await c('search_knowledge'), { items: [] })
  assert.ok((await b('apply_method', saved)).error)
  for (const body of [
    'private note',
    'private method',
    'private purpose',
    'private prompt',
    'private.csv',
    'private row',
    'private issue',
    'discarded input',
    'holdout.txt',
    'private material',
    'private body',
    'proof summary',
    'earlier PRIVATE output',
  ]) {
    assert.ok((await b('save_knowledge', { ...method, body })).error, body)
    await http('', { ...method, runId: 'other-task', body }, 400)
  }
  assert.ok((await b('save_knowledge', { ...method, body: 'pass or missing' })).id)
  const recall = memoryTool(first, records)
  records.put(
    run('older', 'private-project', {
      comparisons: ['PRIVATE  prompt', 'earlier private output', 'ordinary'].map((prompt) => ({
        kind: 'development',
        source: 'user',
        check: { prompt, expected: 'public', label: 'test', purpose: 'example', match: 'exact' },
      })),
    }),
  )
  const detail = await recall.execute({ runId: 'older' })
  assert.doesNotMatch(JSON.stringify(detail), /private/i)
  assert.match(JSON.stringify(detail), /工单按顺序分流/)
  assert.match(JSON.stringify(detail), /ordinary/)
})

test('revoking permission during an execution discards its output and result', native, async (t) => {
  directory(t)
  const { a, http, records } = fixture(t)
  const saved = await a('save_knowledge', {
    ...method,
    script: 'import time\ntime.sleep(0.3)\nprint("TRANSIENT-OUTPUT")',
  })
  const url = '/' + saved.id
  await http(url + '/share', { targetProjectId: 'other-project', shared: true, version: 1 })
  const target = { runId: 'other-task', version: 1 }
  await http(url + '/authorize', { ...target, enabled: true })
  const start = Promise.withResolvers<void>()
  const tool = knowledgeTools(records.get('other-task')!, records, {
    signal: AbortSignal.timeout(5000),
    onActivity: () => start.resolve(),
  }).find((item) => item.name === 'test_method')!
  const pending = tool.execute({ ...saved, trial: 'example', expected: 'TRANSIENT-OUTPUT' })
  await start.promise
  await http(url + '/authorize', { ...target, enabled: false })
  const result = await pending
  assert.match(JSON.stringify(result), /获准/)
  assert.doesNotMatch(JSON.stringify(result), /TRANSIENT-OUTPUT/)
  assert.equal((await http('/project/other-task' + url)).item.lastTest, undefined)
})
