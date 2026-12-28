import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import type { Comparison, Run } from '../contract.ts'
import { NeedsClarification } from '../src/checks.ts'
import { coordinate } from '../src/coordinator.ts'
import { currentKnowledgeGrants } from '../src/knowledge.ts'
import { plannerAccess } from '../src/planner-tools.ts'
import { isolatedKnowledge } from './knowledge-rules-fixture.ts'
import { designTool } from '../src/designer.ts'
import { Records } from '../src/records.ts'
import { dispatchTool, type SessionInput } from '../src/session-tools.ts'
import { TrialFailure } from '../src/trial-failure.ts'
import { CheckIssue } from '../src/trials.ts'

const choice = { candidate: 1, reason: '保留已核对的改动' }
const unexpected = async (): Promise<never> => assert.fail('unexpected call')

function fixture(t: TestContext) {
  const records = new Records(':memory:')
  t.after(() => records.close())
  const calls: string[] = []
  const purposes: (string | undefined)[] = []
  function row(prompt: string): Comparison {
    return {
      kind: 'development',
      source: 'agent',
      check: { label: '工单', purpose: '核对', prompt, expected: 'A', match: 'exact' },
    }
  }
  const run: Run = {
    id: 'planned-run',
    title: '分流',
    policy: 'independent',
    goal: '处理工单并保留编号。', goalAllowOutboundSearch: true,
    stage: 'planning',
    mode: 'offline',
    harness: 'codex',
    harnessVersion: 'fixture',
    createdAt: 1,
    updatedAt: 1,
    activities: [],
    planner: 'fixture',
    actor: 'fixture',
    attempts: ['route', 'audit'].map((name) => ({
      reason: '已有草稿',
      changes: [name],
      skills: [
        {
          name,
          summary: name,
          markdown: '---\nname: ' + name + '\ndescription: 处理工单\n---\n保留编号。\n',
        },
      ],
    })),
  }
  const ctx: Parameters<typeof coordinate>[0] = {
    run,
    records,
    log() {},
    request: {
      signal: t.signal,
      model: { apiKey: 'test-fixture-key', model: 'fixture', baseUrl: 'https://fixture.invalid' },
    },
    engines: {
      session: unexpected,
      designTool,
      designChecks: unexpected,
      grade: unexpected,
      createTask: unexpected,
      reviewTask: unexpected,
      actors: {},
      acceptanceSession: unexpected,
    },
    tasks: {
      history: [],
      async trial(_ids, purpose) {
        purposes.push(purpose)
        return row('example-1')
      },
      async probe(purpose, prior) {
        purposes.push(purpose)
        return row('example-' + (prior.length + 1))
      },
    },
    async original(c) {
      calls.push('baseline-' + c.check.prompt)
      c.original = { output: 'B', skillRead: null, durationMs: 1 }
      c.originalVerdict = { status: 'fail', reason: '核对失败' }
    },
    async candidate(c, skills) {
      calls.push(skills[0].name + '-' + c.check.prompt)
      c.candidate = { output: 'A', skillRead: true, durationMs: 1 }
      c.candidateVerdict = { status: 'pass', reason: '符合预期' }
    },
  }
  return { ctx, calls, purposes }
}

function tools(session: SessionInput) {
  return async (name: string, args: Record<string, unknown> = {}) => {
    const { output } = await dispatchTool(session, { kind: 'tool', name, args })
    return JSON.parse(output)
  }
}

test('online and offline author sessions expose only the configured research tools', async (t) => {
  const fields = ['HG_CUSTOMIZATION_SEARCH_PROVIDER', 'HG_CUSTOMIZATION_RESEARCH']
  const before = new Map(fields.map(name => [name, process.env[name]]))
  t.after(() => {
    for (const [name, value] of before) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  })
  process.env.HG_CUSTOMIZATION_SEARCH_PROVIDER = 'native'
  for (const mode of ['durable', 'offline', 'in-memory', 'no-adapter', 'mixed']) {
    const { ctx } = fixture(t)
    if (mode !== 'no-adapter') Object.assign(ctx.request.model, { model: 'gpt-5.4', wireApi: 'openai-responses' })
    if (mode === 'mixed') ctx.run.sessionOutboundTainted = true
    if (mode === 'offline') process.env.HG_CUSTOMIZATION_RESEARCH = 'off'
    else delete process.env.HG_CUSTOMIZATION_RESEARCH
    if (mode !== 'in-memory') ctx.run.collaboration = { exchanges: [] }
    const encoded = Buffer.from([0, 2, 250, 255]).toString('base64')
    ctx.run.fileTask = { inputs: { 'raw.bin': encoded }, encodings: { 'raw.bin': 'base64' }, outputs: {} }
    const stop = new Error('checked capabilities')
    ctx.engines.session = async session => {
      assert.equal(session.hostedSearch, mode === 'durable' || mode === 'in-memory')
      assert.equal(session.tools.some(tool => tool.name === 'run_public_research'), mode !== 'offline')
      const { fileTask } = session.context as { fileTask: { inputs: { 'raw.bin': { id: string } } } }
      assert.ok(!JSON.stringify(session.context).includes(encoded))
      const result = await session.tools.find(tool => tool.name === 'list_research_files')!.execute({}) as { files: { id: string }[] }
      assert.ok(result.files.some(file => file.id === fileTask.inputs['raw.bin'].id))
      assert.equal(ctx.run.fileTask!.inputs['raw.bin'], encoded)
      if (mode === 'mixed') {
        assert.doesNotMatch(session.instructions, /联网研究已关闭/)
        const clean = session.tools.find(tool => tool.name === 'run_public_research')
        assert.match(clean!.description, /模型原生搜索/)
        assert.equal(session.tools.some(tool => tool.name === 'download_source'), false)
      }
      const { search } = session.context as { search: { provider: string; state: string } }
      assert.equal(search.provider, mode === 'offline' ? 'disabled' : 'native')
      assert.equal(search.state, mode === 'offline' ? 'off' : mode === 'no-adapter' ? 'unadapted' : 'unverified')
      for (const name of mode === 'mixed' ? ['read_source', 'list_sources'] : ['download_source', 'read_source', 'list_sources']) {
        assert.equal(session.tools.some(tool => tool.name === name), mode !== 'offline')
      }
      throw stop
    }
    await assert.rejects(coordinate(ctx), error => error === stop)
  }
})

test('knowledge used at selection stays bound to the reason', async t => {
  const { ctx } = fixture(t)
  const { run, records } = ctx
  const store = isolatedKnowledge(t, records)
  const source = { ...run, id: 'source' }
  records.put(source)
  records.put(run)
  const marker = 'format-method-1739'
  const { id } = store.change(source, { kind: 'experience',
    text: { title: 'Format', body: marker, basis: 'Counting tokens' } }, 'user')
  store.share(id, 1, true, run.id)
  const grants = currentKnowledgeGrants(run, records)
  assert.ok(grants.size)
  ctx.engines.session = async session => {
    const call = tools(plannerAccess(session, session.reviewGrants!, () => true))
    await call('prepare_trial', { baseline: true })
    const item = await call('read_knowledge', { id })
    assert.ok(JSON.stringify(item).includes(marker))
    await call('finish', { candidate: 0, reason: 'Based on ' + marker })
  }
  run.comparisons = await coordinate(ctx)
  assert.deepEqual(run.selectionRationale?.reasonGrants, [...grants])
})

test('a stop reason remains consistent with the selection', async t => {
  const { ctx } = fixture(t)
  const name = '普通单行工单'
  ctx.run.goal += name
  const reason = '目前只核对了' + name
  ctx.engines.session = async session => {
    const call = tools(session)
    const first = await call('prepare_trial', { baseline: true })
    assert.ok(!first.error, first.error)
    await call('finish', { candidate: 0, reason, stopReason: reason })
  }
  await coordinate(ctx)
  assert.equal(ctx.run.stopReason, reason)
  assert.equal(ctx.run.selectionRationale?.reason, reason)
})

test('a separate diagnostic can be requested independently', async t => {
  const { ctx } = fixture(t)
  ctx.engines.session = async session => {
    const call = tools(session)
    await call('prepare_trial', { baseline: true })
    await call('check_candidate', { candidate: 1 })
    const extra = await call('add_probe', { purpose: '另一种输入方式', candidate: 1 })
    await call('check_candidate', { candidate: 1 })
    assert.equal(extra.error, undefined)
    await call('finish', choice)
  }
  const rows = await coordinate(ctx)
  assert.equal(rows.length, 2)
  assert.ok(rows[1].candidate)
})

test('an interrupted supplemental case resumes in its existing slot and never creates a second input', async (t) => {
  const { ctx, purposes } = fixture(t)
  const measure = ctx.candidate
  let fail = true
  ctx.candidate = async (c, skills) => {
    if (c.check.prompt === 'example-2' && fail) {
      fail = false
      throw new TrialFailure('offline interruption', 'fixture-1')
    }
    return measure(c, skills)
  }
  ctx.engines.session = async (session) => {
    const call = tools(session)
    await call('prepare_trial', { baseline: true })
    await call('check_candidate', { candidate: 1 })
    await call('add_probe', { purpose: '检查多条输入' })
    await call('ask_user', { question: '确认继续？' })
  }
  await assert.rejects(coordinate(ctx), NeedsClarification)
  ctx.records.put(ctx.run)
  ctx.run = ctx.records.get(ctx.run.id)!
  ctx.engines.session = async (session) => {
    const call = tools(session)
    await call('check_candidate', { candidate: 1 })
    await call('add_probe', { purpose: '复查处理顺序' })
    await call('finish', choice)
  }
  await coordinate(ctx)
  assert.equal(purposes.length, 3)
})

test('sessions without independent acceptance can continue without introducing a plan', async (t) => {
  const { ctx } = fixture(t)
  delete ctx.engines.acceptanceSession
  ctx.engines.session = async (session) => {
    const call = tools(session)
    await call('prepare_trial')
    await call('finish', { candidate: 0, reason: '保留原版' })
  }
  await coordinate(ctx)
})

test('one inline public trial does not require a plan', async t => {
  const { ctx, calls } = fixture(t)
  ctx.engines.session = async session => {
    const call = tools(session)
    await call('prepare_trial', { baseline: true })
    await call('finish', { candidate: 0, reason: '保留原版' })
  }
  await coordinate(ctx)
  assert.deepEqual(calls, ['baseline-example-1'])
})

test('out-of-order candidate answers keep their own public slots and preserve earlier results', async t => {
  const { ctx } = fixture(t)
  const original = process.env.HG_CUSTOMIZATION_EXPERIMENT_CONCURRENCY
  process.env.HG_CUSTOMIZATION_EXPERIMENT_CONCURRENCY = '2'
  t.after(() => {
    if (original === undefined) delete process.env.HG_CUSTOMIZATION_EXPERIMENT_CONCURRENCY
    else process.env.HG_CUSTOMIZATION_EXPERIMENT_CONCURRENCY = original
  })
  const order: string[] = []
  const measure = ctx.candidate
  ctx.candidate = async (row, skills) => {
    if (skills[0].name === 'audit') {
      const results = ctx.run.attempts![1].comparisons!
      assert.deepEqual(results.map(r => r.check.prompt), ['example-1', 'example-2', 'example-3'])
      if (row.check.prompt === 'example-1')
        await new Promise(resolve => setImmediate(resolve))
      order.push(row.check.prompt)
    }
    await measure(row, skills)
    row.candidate!.output = row.check.prompt
  }
  ctx.engines.session = async (session) => {
    const call = tools(session)
    await call('prepare_trial', { baseline: true })
    await call('check_candidate', { candidate: 1 })
    for (const _ of [1, 2]) await call('add_probe', { purpose: '检查多条输入' })
    await call('check_candidate', { candidate: 2 })
    await call('check_candidate', { candidate: 2 })
    await call('finish', { candidate: 2, reason: '核对顺序' })
  }
  const rows = await coordinate(ctx)
  assert.deepEqual(order, ['example-2', 'example-3', 'example-1'])
  assert.deepEqual(rows.map(row => row.candidate?.output), ['example-1', 'example-2', 'example-3'])
  assert.equal(ctx.run.attempts![1].answer?.output, 'example-1')
})
